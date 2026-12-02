import { ClickHouse } from "@internal/clickhouse";
import {
  createRedisClient,
  createRedisClusterClient,
  type RedisClient,
  type RedisOptions,
} from "@internal/redis";
import {
  ClickhouseFeedStore,
  feedLeaseKey,
  partitionTag,
  pendingChangeIndexKeyForRun,
  pendingChangeKey,
  runToPartition,
  type ActiveRunFeedRead,
  type ActiveRunFeedReader,
} from "@internal/run-store";
import {
  hasLocalRedisServer,
  replicationContainerTest,
  startLocalRedisCluster,
} from "@internal/testcontainers";
import { Logger } from "@trigger.dev/core/logger";
import type { PrismaClient, TaskRun } from "@trigger.dev/database";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { ClickhouseFactory, type ClientType } from "~/services/clickhouse/clickhouseFactory.server";
import type { OrganizationDataStoresRegistry } from "~/services/dataStores/organizationDataStoresRegistry.server";
import {
  RunsReplicationService,
  type FlushedRunOutcome,
  type RunsReplicationServiceEvents,
  type RunsReplicationServiceOptions,
  type RunsReplicationServiceSource,
} from "~/services/runsReplicationService.server";
import { StandInRunWriter } from "./utils/standInRunWriter";
import { TestReplicationClickhouseFactory } from "./utils/testReplicationClickhouseFactory";
import { createInMemoryMetrics } from "./utils/tracing";

vi.setConfig({ testTimeout: 90_000 });

const orgRoutingRegistryStub = {
  isLoaded: true,
  isReady: Promise.resolve(),
  get: () => null,
} as unknown as OrganizationDataStoresRegistry;

/** Routes each organisation's replication rows to the client named for it. */
class OrgRoutingClickhouseFactory extends ClickhouseFactory {
  constructor(private readonly routes: Map<string, ClickHouse>) {
    super(orgRoutingRegistryStub);
  }

  override getClickhouseForOrganizationSync(
    organizationId: string,
    clientType: ClientType
  ): ClickHouse {
    const routed = clientType === "replication" ? this.routes.get(organizationId) : undefined;
    return routed ?? super.getClickhouseForOrganizationSync(organizationId, clientType);
  }
}

async function seedOrgEnvironment(prisma: PrismaClient, slug: string) {
  const organization = await prisma.organization.create({ data: { title: slug, slug } });
  const project = await prisma.project.create({
    data: { name: slug, slug, organizationId: organization.id, externalRef: slug },
  });
  const environment = await prisma.runtimeEnvironment.create({
    data: {
      slug,
      type: "PRODUCTION",
      projectId: project.id,
      organizationId: organization.id,
      apiKey: slug,
      pkApiKey: slug,
      shortcode: slug,
    },
  });
  return { organizationId: organization.id, projectId: project.id, environmentId: environment.id };
}

function runData(env: Awaited<ReturnType<typeof seedOrgEnvironment>>, name: string) {
  return {
    friendlyId: `run_${name}_${Date.now()}`,
    taskIdentifier: "my-task",
    payload: JSON.stringify({ name }),
    payloadType: "application/json",
    traceId: `trace-${name}`,
    spanId: `span-${name}`,
    queue: "task/my-task",
    runtimeEnvironmentId: env.environmentId,
    projectId: env.projectId,
    organizationId: env.organizationId,
    environmentType: "PRODUCTION" as const,
    engine: "V2" as const,
    status: "PENDING" as const,
  };
}

function visibleRunQuery(clickhouse: ClickHouse) {
  return clickhouse.reader.query({
    name: "runs-replication-memorydb-visible",
    query:
      "SELECT run_id FROM trigger_dev.task_runs_v2 FINAL WHERE run_id = {run_id:String} AND _is_deleted = 0",
    schema: z.object({ run_id: z.string() }),
    params: z.object({ run_id: z.string() }),
  });
}

function payloadQuery(clickhouse: ClickHouse) {
  return clickhouse.reader.query({
    name: "runs-replication-memorydb-payload",
    query:
      "SELECT run_id, payload FROM trigger_dev.raw_task_runs_payload_v1 WHERE run_id = {run_id:String}",
    schema: z.object({ run_id: z.string(), payload: z.unknown() }),
    params: z.object({ run_id: z.string() }),
  });
}

async function isVisible(clickhouse: ClickHouse, runId: string) {
  const [error, rows] = await visibleRunQuery(clickhouse)({ run_id: runId });
  expect(error).toBeNull();
  return (rows?.length ?? 0) > 0;
}

type MetricPoint = { attributes: Record<string, unknown>; value: unknown };

async function metricPoints(
  metricsHelper: ReturnType<typeof createInMemoryMetrics>,
  name: string
): Promise<MetricPoint[]> {
  // Cumulative temporality: the latest export holds the totals.
  const exports = await metricsHelper.getMetrics();
  const latest = exports[exports.length - 1];
  const points: MetricPoint[] = [];
  if (latest) {
    for (const scopeMetrics of latest.scopeMetrics) {
      for (const metric of scopeMetrics.metrics) {
        if (metric.descriptor.name === name) {
          points.push(...(metric.dataPoints as MetricPoint[]));
        }
      }
    }
  }
  return points;
}

async function counterValue(
  metricsHelper: ReturnType<typeof createInMemoryMetrics>,
  name: string,
  attribute: string,
  value: unknown
) {
  const points = await metricPoints(metricsHelper, name);
  return points
    .filter((p) => p.attributes[attribute] === value)
    .reduce((sum, p) => sum + Number(p.value), 0);
}

function deeplyNested(depth: number): Record<string, unknown> {
  let node: Record<string, unknown> = { leaf: 1 };
  for (let i = 0; i < depth; i++) {
    node = { [`k${i}`]: node };
  }
  return node;
}

type LogEntry = { level: string; message: string; meta: Record<string, any> };

class RecordingLogger extends Logger {
  readonly entries: LogEntry[] = [];

  constructor() {
    super("RunsReplicationService", "warn");
  }

  #record(level: string, message: string, args: Array<Record<string, unknown> | undefined>) {
    this.entries.push({ level, message, meta: Object.assign({}, ...args) });
  }

  error(message: string, ...args: Array<Record<string, unknown> | undefined>) {
    this.#record("error", message, args);
  }
  warn(message: string, ...args: Array<Record<string, unknown> | undefined>) {
    this.#record("warn", message, args);
  }
  info(message: string, ...args: Array<Record<string, unknown> | undefined>) {
    this.#record("info", message, args);
  }
}

const V = (n: bigint) => ((254n << 56n) | n).toString();

type Settlement = RunsReplicationServiceEvents["flushSettled"][0];

/** Counts lease calls and partition-0 index reads (one per tick that held the lease). */
class CountingFeedStore extends ClickhouseFeedStore {
  acquires = 0;
  partition0Reads = 0;

  override acquireOrRenewLease(owner: string, ttlMs: number) {
    this.acquires++;
    return super.acquireOrRenewLease(owner, ttlMs);
  }

  override readIndex(partition: number, offset: number, limit: number) {
    if (partition === 0) this.partition0Reads++;
    return super.readIndex(partition, offset, limit);
  }
}

type ClearRead = Parameters<ClickhouseFeedStore["clearPendingChange"]>[1];
type ClearAnswer = Awaited<ReturnType<ClickhouseFeedStore["clearPendingChange"]>>;

/**
 * Records every clear and its answer. `beforeClear` runs first; when it answers `"kept"` the clear
 * never reaches Redis. Every other call goes to the real store.
 */
class RecordingFeedStore extends CountingFeedStore {
  readonly clears: Array<ClearRead & { runId: string; answer: ClearAnswer }> = [];
  beforeClear?: (runId: string, read: ClearRead) => Promise<"kept" | undefined>;

  override async clearPendingChange(runId: string, read: ClearRead) {
    const answer =
      (await this.beforeClear?.(runId, read)) ?? (await super.clearPendingChange(runId, read));
    this.clears.push({ runId, ...read, answer });
    return answer;
  }
}

/** Records lease answers and index reads, and can hold the next partition-0 read mid-walk. */
class HoldingFeedStore extends CountingFeedStore {
  readonly leaseAnswers: boolean[] = [];
  readonly readPartitions: number[] = [];
  #hold: { reached: () => void; released: Promise<void> } | undefined;

  holdNextPartition0Read() {
    let reached!: () => void;
    let release!: () => void;
    const isReached = new Promise<void>((resolve) => (reached = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    this.#hold = { reached, released };
    return { reached: isReached, release };
  }

  override async acquireOrRenewLease(owner: string, ttlMs: number) {
    const answer = await super.acquireOrRenewLease(owner, ttlMs);
    this.leaseAnswers.push(answer);
    return answer;
  }

  override async readIndex(partition: number, offset: number, limit: number) {
    this.readPartitions.push(partition);
    const hold = partition === 0 ? this.#hold : undefined;
    if (hold) {
      this.#hold = undefined;
      hold.reached();
      await hold.released;
    }
    return super.readIndex(partition, offset, limit);
  }
}

function buildService(
  redisOptions: RedisOptions,
  sources: RunsReplicationServiceSource[],
  overrides: Partial<RunsReplicationServiceOptions> &
    Pick<RunsReplicationServiceOptions, "clickhouseFactory">
) {
  return new RunsReplicationService({
    serviceName: "runs-replication-memorydb",
    pgConnectionUrl: "postgres://unused",
    slotName: "unused",
    publicationName: "unused",
    redisOptions,
    sources,
    maxFlushConcurrency: 1,
    flushIntervalMs: 100,
    flushBatchSize: 10,
    leaderLockTimeoutMs: 5000,
    leaderLockExtendIntervalMs: 1000,
    ackIntervalSeconds: 5,
    logLevel: "warn",
    ...overrides,
  });
}

/** The MemoryDB source on a client: the stand-in writer as its one read, unless `reader` is given. */
function standInSource(
  redis: RedisClient,
  feedStore: ClickhouseFeedStore = new ClickhouseFeedStore(redis),
  reader?: ActiveRunFeedReader
) {
  const writer = new StandInRunWriter({ redis, overlapMs: 60_000 });
  const source: RunsReplicationServiceSource = {
    kind: "memorydb",
    id: "memorydb",
    originGeneration: 254,
    reader: reader ?? writer,
    feedStore,
  };
  return { writer, feedStore, source };
}

/** A run row from the fixture's Postgres, with ids no WAL source carries. */
async function standInRun(
  prisma: PrismaClient,
  env: Awaited<ReturnType<typeof seedOrgEnvironment>>,
  name: string
): Promise<TaskRun> {
  const run = await prisma.taskRun.create({ data: runData(env, name) });
  return { ...run, id: `${run.id}m`, friendlyId: `${run.friendlyId}_m` };
}

/** `count` run ids `${base}m${i}` that share one partition. */
function idsInOnePartition(base: string, count: number): string[] {
  const byPartition = new Map<number, string[]>();
  for (let i = 0; ; i++) {
    const id = `${base}m${i}`;
    const ids = [...(byPartition.get(runToPartition(id)) ?? []), id];
    if (ids.length === count) return ids;
    byPartition.set(runToPartition(id), ids);
  }
}

async function writeState(writer: StandInRunWriter, state: TaskRun, patch: Partial<TaskRun>) {
  const next = { ...state, ...patch, updatedAt: new Date(state.updatedAt.getTime() + 1_000) };
  const seq = await writer.write(next);
  if (seq === "missing") throw new Error(`no stand-in record for ${state.id}`);
  return { next, seq };
}

async function pendingOf(redis: RedisClient, runId: string) {
  return {
    hash: await redis.hgetall(pendingChangeKey(runId)),
    indexScore: await redis.zscore(pendingChangeIndexKeyForRun(runId), runId),
  };
}

const GONE = { hash: {}, indexScore: null };

/** The visible rows of the runs, with the exact version. */
async function visibleRows(clickhouse: ClickHouse, runIds: string[]) {
  const [error, rows] = await clickhouse.reader.query({
    name: "runs-replication-memorydb-part12-visible",
    query:
      "SELECT run_id, status, toUnixTimestamp64Milli(updated_at) AS updated_ms, toString(_version) AS v, usage_duration_ms AS usage, toJSONString(output) AS output_json FROM trigger_dev.task_runs_v2 FINAL WHERE run_id IN {run_ids:Array(String)} AND _is_deleted = 0 ORDER BY run_id",
    schema: z.object({
      run_id: z.string(),
      status: z.string(),
      updated_ms: z.coerce.number(),
      v: z.string(),
      usage: z.coerce.number(),
      output_json: z.string(),
    }),
    params: z.object({ run_ids: z.array(z.string()) }),
  })({ run_ids: runIds });
  expect(error).toBeNull();
  return rows ?? [];
}

/** Waits until the visible row is `state` at `V(seq)` and the run's pending change is gone. */
async function waitForLanded(
  clickhouse: ClickHouse,
  redis: RedisClient,
  state: TaskRun,
  seq: bigint
) {
  await vi.waitFor(
    async () => {
      expect(await visibleRows(clickhouse, [state.id])).toEqual([
        expect.objectContaining({
          status: state.status,
          updated_ms: state.updatedAt.getTime(),
          v: V(seq),
        }),
      ]);
      expect(await pendingOf(redis, state.id)).toEqual(GONE);
    },
    { timeout: 30_000, interval: 100 }
  );
}

/** The run's payload rows, once there are `count`: the server's async inserts can show a row late. */
async function payloadRows(clickhouse: ClickHouse, runId: string, count = 1) {
  return await vi.waitFor(
    async () => {
      const [error, rows] = await payloadQuery(clickhouse)({ run_id: runId });
      expect(error).toBeNull();
      expect(rows?.length).toBeGreaterThanOrEqual(count);
      return rows!;
    },
    { timeout: 10_000, interval: 100 }
  );
}

function recordSettlements(service: RunsReplicationService) {
  const settlements: Settlement[] = [];
  service.events.on("flushSettled", (s) => settlements.push(s));
  return settlements;
}

/** Every presentation of the run that a flush settled, with its version and outcome. */
function presentationsOf(settlements: Settlement[], runId: string) {
  return settlements.flatMap((s) =>
    s.batch.flatMap((item, i) =>
      item.run.id === runId
        ? [
            {
              v: item._version.toString(),
              event: item.event,
              outcome: "outcomes" in s ? s.outcomes[i] : ("error" as const),
            },
          ]
        : []
    )
  );
}

async function waitForSlotActive(prisma: PrismaClient, slotName: string, timeout = 30_000) {
  await vi.waitFor(
    async () => {
      const rows = await prisma.$queryRaw<{ active: boolean }[]>`
        SELECT active FROM pg_replication_slots WHERE slot_name = ${slotName}`;
      expect(rows).toEqual([{ active: true }]);
    },
    { timeout, interval: 100 }
  );
}

function legacySource(url: string, name: string): RunsReplicationServiceSource {
  return {
    id: "legacy",
    pgConnectionUrl: url,
    slotName: `tr_${name}_legacy`,
    publicationName: `tr_${name}_legacy_pub`,
    originGeneration: 0,
  };
}

/** Returns an armed read once for its run, then reads the stand-in. */
class StaleReader implements ActiveRunFeedReader {
  #armed: { runId: string; read: ActiveRunFeedRead } | undefined;

  constructor(private readonly writer: StandInRunWriter) {}

  arm(runId: string, read: ActiveRunFeedRead) {
    this.#armed = { runId, read };
  }

  async readRunForFeed(runId: string): Promise<ActiveRunFeedRead> {
    const armed = this.#armed;
    if (armed?.runId === runId) {
      this.#armed = undefined;
      return armed.read;
    }
    return this.writer.readRunForFeed(runId);
  }
}

const POISON = JSON.stringify(deeplyNested(1500));

describe("RunsReplicationService (part 12) - MemoryDB source under failure and at its bounds", () => {
  // Catches: a redelivered change landing as a second visible row or a second version, a run kept
  // out of the read after a clear that kept it, or a kept change never read again.
  replicationContainerTest(
    "lands every change processed twice as once",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-p12-redelivery",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const feedStore = new RecordingFeedStore(redis);
      const firstClears = new Set<string>();
      feedStore.beforeClear = async (runId, read) => {
        const key = `${runId}:${read.changeSequence}`;
        if (firstClears.has(key)) return undefined;
        firstClears.add(key);
        return "kept";
      };
      const { writer, source } = standInSource(redis, feedStore);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });
      const settlements = recordSettlements(service);

      try {
        await service.start();
        const env = await seedOrgEnvironment(prisma, "memorydb-p12-redelivery");
        const runs = await Promise.all(
          [0, 1, 2].map((i) => standInRun(prisma, env, `p12-redelivery-${i}`))
        );
        await Promise.all(
          runs.map(async (created) => {
            expect(await writer.create(created)).toBe(1n);
            await waitForLanded(clickhouse, redis, created, 1n);
            const second = await writeState(writer, created, { status: "EXECUTING" });
            await waitForLanded(clickhouse, redis, second.next, 2n);
            const third = await writeState(writer, second.next, {
              status: "COMPLETED_SUCCESSFULLY",
              completedAt: new Date(),
            });
            expect(third.seq).toBe(3n);
            await waitForLanded(clickhouse, redis, third.next, 3n);
          })
        );

        for (const run of runs) {
          const presented = presentationsOf(settlements, run.id);
          expect(presented.map((p) => p.v)).toEqual([V(1n), V(1n), V(2n), V(2n), V(3n), V(3n)]);
          for (const p of presented) {
            expect(p.outcome).toMatchObject({ kind: "sent", taskRun: "returned" });
            expect(p.outcome).not.toMatchObject({ payload: "failed" });
          }
          expect(
            feedStore.clears
              .filter((c) => c.runId === run.id && c.changeSequence > 0n)
              .map((c) => [c.changeSequence, c.answer])
          ).toEqual([
            [1n, "kept"],
            [1n, "cleared"],
            [2n, "kept"],
            [2n, "cleared"],
            [3n, "kept"],
            [3n, "cleared"],
          ]);
          expect(await pendingOf(redis, run.id)).toEqual(GONE);
          // A redelivered creation lands its payload row again (a plain MergeTree), as a WAL insert does.
          const payloads = await payloadRows(clickhouse, run.id, 2);
          expect(payloads.map((p) => p.payload)).toEqual([
            { data: JSON.parse(run.payload) },
            { data: JSON.parse(run.payload) },
          ]);
        }

        const [error, counts] = await clickhouse.reader.query({
          name: "runs-replication-memorydb-p12-redelivery-counts",
          query:
            "SELECT (SELECT uniqExact(run_id) FROM trigger_dev.task_runs_v2 FINAL WHERE organization_id = {org:String} AND _is_deleted = 0) AS visible_runs, (SELECT count() FROM trigger_dev.task_runs_v2 WHERE organization_id = {org:String}) AS raw_rows",
          schema: z.object({ visible_runs: z.coerce.number(), raw_rows: z.coerce.number() }),
          params: z.object({ org: z.string() }),
        })({ org: env.organizationId });
        expect(error).toBeNull();
        expect(counts?.[0]?.visible_runs).toBe(3);
        // A ReplacingMergeTree folds raw rows at any time: printed, not asserted.
        console.log(
          `[part12 redelivery] raw task_runs_v2 rows for the organisation: ${counts?.[0]?.raw_rows}`
        );
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a clear that removes a change written after the read, or a kept
  // change that is not read and landed again.
  replicationContainerTest(
    "keeps a change written between landing and clearing, and lands it",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-p12-between",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const feedStore = new RecordingFeedStore(redis);
      const { writer, source } = standInSource(redis, feedStore);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });

      try {
        await service.start();
        const env = await seedOrgEnvironment(prisma, "memorydb-p12-between");
        const created = await standInRun(prisma, env, "p12-between");
        let between: Awaited<ReturnType<typeof writeState>> | undefined;
        feedStore.beforeClear = async (runId) => {
          if (runId !== created.id || between) return undefined;
          between = await writeState(writer, created, { status: "EXECUTING" });
          return undefined;
        };
        await writer.create(created);

        await vi.waitFor(() => expect(between).toBeDefined(), { timeout: 30_000, interval: 50 });
        await waitForLanded(clickhouse, redis, between!.next, 2n);
        expect(
          feedStore.clears
            .filter((c) => c.runId === created.id)
            .map((c) => ({ changeSequence: c.changeSequence, answer: c.answer }))
        ).toEqual([
          { changeSequence: 1n, answer: "kept" },
          { changeSequence: 2n, answer: "cleared" },
        ]);
        expect(await payloadRows(clickhouse, created.id)).toHaveLength(1);
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a version that lets an older state presented late replace a newer landed one.
  replicationContainerTest(
    "leaves the visible row alone when an older state is presented after a newer one",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-p12-stale",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const feedStore = new RecordingFeedStore(redis);
      const stale = new StaleReader(new StandInRunWriter({ redis, overlapMs: 60_000 }));
      const { writer, source } = standInSource(redis, feedStore, stale);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });
      const settlements = recordSettlements(service);

      try {
        const env = await seedOrgEnvironment(prisma, "memorydb-p12-stale");
        const created = await standInRun(prisma, env, "p12-stale");
        await writer.create(created);
        const second = await writeState(writer, created, { status: "DEQUEUED" });
        const read = await writer.readRunForFeed(created.id);
        if (read.kind !== "pending") throw new Error(`expected a pending read, got ${read.kind}`);
        expect(read.pending.changeSequence).toBe(2n);
        const kept: ActiveRunFeedRead = {
          ...read,
          pending: { ...read.pending, includesCreation: false },
        };
        const third = await writeState(writer, second.next, { status: "EXECUTING" });

        await service.start();
        await waitForLanded(clickhouse, redis, third.next, 3n);

        stale.arm(created.id, kept);
        await redis.zadd(pendingChangeIndexKeyForRun(created.id), Date.now(), created.id);
        await vi.waitFor(
          () =>
            expect(feedStore.clears).toContainEqual(
              expect.objectContaining({ runId: created.id, changeSequence: 2n, answer: "absent" })
            ),
          { timeout: 30_000, interval: 50 }
        );
        expect(presentationsOf(settlements, created.id)).toContainEqual({
          v: V(2n),
          event: "update",
          outcome: { kind: "sent", taskRun: "returned", payload: "none" },
        });
        for (let i = 0; i < 10; i++) {
          expect(await visibleRows(clickhouse, [created.id])).toEqual([
            expect.objectContaining({
              status: third.next.status,
              updated_ms: third.next.updatedAt.getTime(),
              v: V(3n),
            }),
          ]);
          await setTimeout(200);
        }
        expect(await pendingOf(redis, created.id)).toEqual(GONE);
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a version taken from a writer's clock, so a skewed writer's later state loses.
  replicationContainerTest(
    "ends on the last committed state when two writers' clocks disagree",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-p12-skew",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const redisA = createRedisClient(redisOptions);
      const redisB = createRedisClient(redisOptions);
      const writers = {
        1: new StandInRunWriter({ redis: redisA, overlapMs: 60_000 }),
        2: new StandInRunWriter({ redis: redisB, overlapMs: 60_000 }),
      };
      const { source } = standInSource(redis);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });

      try {
        await service.start();
        const env = await seedOrgEnvironment(prisma, "memorydb-p12-skew");
        const created = await standInRun(prisma, env, "p12-skew");
        // Writer 2's clock runs five minutes behind writer 1's.
        const stateOf = (writer: 1 | 2, i: number): TaskRun => ({
          ...created,
          status: "EXECUTING",
          usageDurationMs: 1000 * writer + i,
          updatedAt: new Date(Date.now() - (writer === 2 ? 300_000 : 0)),
        });
        const write = async (writer: 1 | 2, state: TaskRun) => {
          const seq = await writers[writer].write(state);
          if (seq === "missing") throw new Error("no stand-in record");
          return seq;
        };

        expect(await writers[1].create(created)).toBe(1n);
        await Promise.all(
          ([1, 2] as const).map(async (writer) => {
            for (let i = 1; i <= 19; i++) await write(writer, stateOf(writer, i));
          })
        );
        expect(await write(1, stateOf(1, 20))).toBe(40n);
        await vi.waitFor(
          async () =>
            expect(await visibleRows(clickhouse, [created.id])).toEqual([
              expect.objectContaining({ usage: 1020, v: V(40n) }),
            ]),
          { timeout: 30_000, interval: 100 }
        );

        const last = stateOf(2, 20);
        expect(await write(2, last)).toBe(41n);
        await vi.waitFor(
          async () => {
            expect(await visibleRows(clickhouse, [created.id])).toEqual([
              expect.objectContaining({
                usage: 2020,
                updated_ms: last.updatedAt.getTime(),
                v: V(41n),
              }),
            ]);
            expect(await pendingOf(redis, created.id)).toEqual(GONE);
          },
          { timeout: 30_000, interval: 100 }
        );
      } finally {
        await service.stop();
        await Promise.all([redis.quit(), redisA.quit(), redisB.quit()]);
      }
    }
  );

  // Catches: a row sent to another organisation's ClickHouse, a change cleared or its creation
  // note dropped when its insert failed, a permanent error retried, and an overlap started while
  // the change is pending.
  replicationContainerTest(
    "sends each organisation's rows to its own ClickHouse, and keeps a change whose insert fails for good",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-p12-routing",
        logLevel: "warn",
      });
      const wrongPasswordUrl = new URL(clickhouseContainer.getConnectionUrl());
      wrongPasswordUrl.password = "not-the-password";
      const wrongPassword = new ClickHouse({
        url: wrongPasswordUrl.toString(),
        name: "runs-replication-memorydb-p12-routing-wrong-password",
        logLevel: "error",
      });
      const metricsHelper = createInMemoryMetrics();
      const logger = new RecordingLogger();
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const envX = await seedOrgEnvironment(prisma, "memorydb-p12-routing-x");
      const envY = await seedOrgEnvironment(prisma, "memorydb-p12-routing-y");
      const routes = new Map([
        [envX.organizationId, clickhouse],
        [envY.organizationId, wrongPassword],
      ]);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new OrgRoutingClickhouseFactory(routes),
        meter: metricsHelper.meter,
        logger,
      });
      const settlements = recordSettlements(service);

      try {
        const baseX = await standInRun(prisma, envX, "p12-routing-x");
        const baseY = await standInRun(prisma, envY, "p12-routing-y");
        // One partition, so the first tick presents both into one flush.
        const [idX, idY] = idsInOnePartition(baseX.id, 2);
        const runX = { ...baseX, id: idX };
        const runY = { ...baseY, id: idY };
        await writer.create(runX);
        await writer.create(runY);

        await service.start();
        await waitForLanded(clickhouse, redis, runX, 1n);
        expect(
          settlements.some((s) => [idX, idY].every((id) => s.batch.some((i) => i.run.id === id)))
        ).toBe(true);

        const failed: FlushedRunOutcome = { kind: "sent", taskRun: "failed", payload: "failed" };
        await vi.waitFor(
          () =>
            expect(
              presentationsOf(settlements, idY).filter(
                (p) => JSON.stringify(p.outcome) === JSON.stringify(failed)
              ).length
            ).toBeGreaterThanOrEqual(2),
          { timeout: 30_000, interval: 100 }
        );
        expect({
          task_runs: await counterValue(
            metricsHelper,
            "runs_replication.insert_retries",
            "operation",
            "task_runs"
          ),
          payloads: await counterValue(
            metricsHelper,
            "runs_replication.insert_retries",
            "operation",
            "payloads"
          ),
        }).toEqual({ task_runs: 0, payloads: 0 });
        expect(
          await counterValue(metricsHelper, "runs_replication.batches_flushed", "success", false)
        ).toBeGreaterThanOrEqual(2);
        expect(logger.entries).toContainEqual(
          expect.objectContaining({ level: "error", message: "Error inserting task run inserts" })
        );
        const pending = await pendingOf(redis, idY);
        expect(pending.hash).toMatchObject({ seq: "1", create: "1" });
        expect(pending.indexScore).not.toBeNull();
        expect(await isVisible(clickhouse, idY)).toBe(false);
        expect(await writer.startOverlap(idY)).toBe("pending");

        routes.set(envY.organizationId, clickhouse);
        await waitForLanded(clickhouse, redis, runY, 1n);
        expect(await payloadRows(clickhouse, idY)).toHaveLength(1);
        expect(await writer.startOverlap(idY)).toBe("started");
      } finally {
        await service.stop();
        await redis.quit();
        await metricsHelper.shutdown();
      }
    }
  );

  // Catches: a MemoryDB poison row handled unlike its write-ahead-log counterpart, or its landed
  // and stripped counts tagged with the source.
  replicationContainerTest(
    "lands a poison row from MemoryDB stripped, as the write-ahead log does",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma }) => {
      await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-p12-poison",
        logLevel: "warn",
      });
      const metricsHelper = createInMemoryMetrics();
      const logger = new RecordingLogger();
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const service = buildService(
        redisOptions,
        [legacySource(postgresContainer.getConnectionUri(), "p12poison"), source],
        {
          clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
          meter: metricsHelper.meter,
          logger,
        }
      );
      const settlements = recordSettlements(service);
      const counters = async () => ({
        stripped: await counterValue(
          metricsHelper,
          "runs_replication.rows_stripped",
          "table",
          "task_runs_v2"
        ),
        inserted: (await metricPoints(metricsHelper, "runs_replication.task_runs_inserted")).reduce(
          (sum, p) => sum + Number(p.value),
          0
        ),
      });

      try {
        await service.start();
        await waitForSlotActive(prisma, "tr_p12poison_legacy");
        const env = await seedOrgEnvironment(prisma, "memorydb-p12-poison");
        const p = await prisma.taskRun.create({
          data: {
            ...runData(env, "p12-poison"),
            status: "COMPLETED_SUCCESSFULLY",
            output: POISON,
            outputType: "application/json",
          },
        });
        // Settled: the flush's counters are added before its settlement.
        await vi.waitFor(
          async () => {
            expect(await isVisible(clickhouse, p.id)).toBe(true);
            expect(presentationsOf(settlements, p.id)).not.toEqual([]);
          },
          { timeout: 30_000, interval: 100 }
        );
        const before = await counters();

        const row = await prisma.taskRun.findFirstOrThrow({ where: { id: p.id } });
        const m = { ...row, id: `${row.id}m`, friendlyId: `${row.friendlyId}_m` };
        expect(await writer.create(m)).toBe(1n);
        await vi.waitFor(
          async () => {
            expect(await visibleRows(clickhouse, [p.id, m.id])).toEqual([
              expect.objectContaining({
                run_id: p.id,
                status: "COMPLETED_SUCCESSFULLY",
                output_json: "{}",
              }),
              expect.objectContaining({
                run_id: m.id,
                status: "COMPLETED_SUCCESSFULLY",
                output_json: "{}",
              }),
            ]);
            expect(await pendingOf(redis, m.id)).toEqual(GONE);
          },
          { timeout: 30_000, interval: 100 }
        );

        const after = await counters();
        expect({
          stripped: after.stripped - before.stripped,
          inserted: after.inserted - before.inserted,
        }).toEqual({ stripped: 1, inserted: 1 });
        for (const point of await metricPoints(metricsHelper, "runs_replication.rows_stripped")) {
          expect(Object.keys(point.attributes)).toEqual(["table"]);
        }
        for (const point of await metricPoints(
          metricsHelper,
          "runs_replication.task_runs_inserted"
        )) {
          expect(point.attributes).toEqual({});
        }
        expect(logger.entries).toContainEqual(
          expect.objectContaining({
            level: "info",
            message:
              "Stripped un-ingestable rows after ClickHouse JSON parse error — batch landed with their JSON emptied",
            meta: expect.objectContaining({ strippedRunIds: [m.id] }),
          })
        );
        expect(logger.entries.filter((e) => e.level === "error")).toEqual([]);
      } finally {
        await service.stop();
        await redis.quit();
        await metricsHelper.shutdown();
      }
    }
  );

  // Catches: a row ClickHouse drops whole left pending and presented again forever, or dropped
  // without being counted and logged.
  replicationContainerTest(
    "counts, logs and clears a MemoryDB row that ClickHouse drops whole",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-p12-dropped",
        logLevel: "warn",
      });
      const metricsHelper = createInMemoryMetrics();
      const logger = new RecordingLogger();
      const redis = createRedisClient(redisOptions);
      const feedStore = new RecordingFeedStore(redis);
      const { writer, source } = standInSource(redis, feedStore);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
        meter: metricsHelper.meter,
        logger,
      });
      const settlements = recordSettlements(service);

      try {
        const env = await seedOrgEnvironment(prisma, "memorydb-p12-dropped");
        const base = await standInRun(prisma, env, "p12-dropped");
        const ids = idsInOnePartition(base.id, 2);
        for (const [i, id] of ids.entries()) {
          await writer.create({
            ...base,
            id,
            friendlyId: `${base.friendlyId}${i}`,
            status: "COMPLETED_SUCCESSFULLY",
            output: POISON,
            outputType: "application/json",
          });
        }

        await service.start();
        const together = await vi.waitFor(
          () => {
            const found = settlements.find((s) =>
              ids.every((id) => s.batch.some((i) => i.run.id === id))
            );
            expect(found).toBeDefined();
            return found!;
          },
          { timeout: 30_000, interval: 100 }
        );
        for (const id of ids) {
          const index = together.batch.findIndex((i) => i.run.id === id);
          expect("outcomes" in together && together.outcomes[index]).toEqual({
            kind: "sent",
            taskRun: "returned",
            payload: "returned",
          });
        }
        await vi.waitFor(
          async () => {
            for (const id of ids) expect(await pendingOf(redis, id)).toEqual(GONE);
            expect((await visibleRows(clickhouse, ids)).length).toBeGreaterThanOrEqual(1);
          },
          { timeout: 30_000, interval: 100 }
        );
        const visible = await visibleRows(clickhouse, ids);
        expect(visible).toEqual([
          expect.objectContaining({ status: "COMPLETED_SUCCESSFULLY", output_json: "{}" }),
        ]);

        for (const name of ["runs_replication.rows_dropped", "runs_replication.rows_stripped"]) {
          const points = await metricPoints(metricsHelper, name);
          expect(points.reduce((sum, p) => sum + Number(p.value), 0)).toBeGreaterThanOrEqual(1);
          for (const point of points) expect(Object.keys(point.attributes)).toEqual(["table"]);
        }
        expect(logger.entries).toContainEqual(
          expect.objectContaining({
            level: "warn",
            message:
              "Landed the batch via allow_errors and skipped the remaining un-ingestable rows",
            meta: expect.objectContaining({ strippedRunIds: [visible[0]!.run_id] }),
          })
        );

        const settled = settlements.length;
        const reads = feedStore.partition0Reads;
        await vi.waitFor(
          () => expect(feedStore.partition0Reads).toBeGreaterThanOrEqual(reads + 5),
          {
            timeout: 30_000,
            interval: 50,
          }
        );
        for (const id of ids) expect(presentationsOf(settlements.slice(settled), id)).toEqual([]);
      } finally {
        await service.stop();
        await redis.quit();
        await metricsHelper.shutdown();
      }
    }
  );

  // Catches: a process that presents without the lease, or a stop that keeps the lease until it
  // expires.
  replicationContainerTest(
    "presents only from the lease holder and hands the lease over on stop",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-p12-lease",
        logLevel: "warn",
      });
      const redisA = createRedisClient(redisOptions);
      const redisB = createRedisClient(redisOptions);
      const storeA = new CountingFeedStore(redisA);
      const storeB = new CountingFeedStore(redisB);
      const a = standInSource(redisA, storeA);
      const b = standInSource(redisB, storeB);
      const options = {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
        leaderLockTimeoutMs: 30_000,
      };
      const serviceA = buildService(redisOptions, [a.source], options);
      const serviceB = buildService(redisOptions, [b.source], options);
      const settledA = recordSettlements(serviceA);
      const settledB = recordSettlements(serviceB);

      try {
        await serviceA.start();
        await vi.waitFor(() => expect(storeA.partition0Reads).toBeGreaterThanOrEqual(1), {
          timeout: 30_000,
          interval: 50,
        });
        await serviceB.start();

        const env = await seedOrgEnvironment(prisma, "memorydb-p12-lease");
        const r1 = await standInRun(prisma, env, "p12-lease-1");
        await a.writer.create(r1);
        await waitForLanded(clickhouse, redisA, r1, 1n);
        expect(presentationsOf(settledA, r1.id)).not.toEqual([]);
        expect(presentationsOf(settledB, r1.id)).toEqual([]);
        expect(storeB.partition0Reads).toBe(0);

        await serviceA.stop();
        const stoppedAt = Date.now();
        const r2 = await standInRun(prisma, env, "p12-lease-2");
        await b.writer.create(r2);
        await vi.waitFor(async () => expect(await isVisible(clickhouse, r2.id)).toBe(true), {
          timeout: Math.max(0, stoppedAt + 5_000 - Date.now()),
          interval: 50,
        });
        await waitForLanded(clickhouse, redisB, r2, 1n);
        expect(presentationsOf(settledB, r2.id)).not.toEqual([]);
        expect(presentationsOf(settledA, r2.id)).toEqual([]);
        expect(await pendingOf(redisB, r1.id)).toEqual(GONE);
      } finally {
        await serviceA.stop();
        await serviceB.stop();
        await Promise.all([redisA.quit(), redisB.quit()]);
      }
    }
  );

  // Catches: a walker that, after losing the lease while one partition read was held, reads or
  // presents any later partition before renewing; and the held page's run, presented by both the
  // ex-holder and the new holder, landing as anything but one visible row at its version.
  replicationContainerTest(
    "stops a walk part-way when the lease has passed to another holder",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-p12-midwalk",
        logLevel: "warn",
      });
      const redisA = createRedisClient(redisOptions);
      const redisB = createRedisClient(redisOptions);
      const storeA = new HoldingFeedStore(redisA);
      const storeB = new CountingFeedStore(redisB);
      const a = standInSource(redisA, storeA);
      const b = standInSource(redisB, storeB);
      // A 2 s lease: a walk renews once more than 0.5 s has passed since its last renewal.
      const options = {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
        leaderLockTimeoutMs: 2_000,
      };
      const serviceA = buildService(redisOptions, [a.source], options);
      const serviceB = buildService(redisOptions, [b.source], options);
      const settledA = recordSettlements(serviceA);
      const settledB = recordSettlements(serviceB);
      let releaseA = () => {};

      try {
        const env = await seedOrgEnvironment(prisma, "memorydb-p12-midwalk");
        const base = await standInRun(prisma, env, "p12-midwalk");
        // `heldRun` in the held partition-0 page; `run` in a partition A's walk reaches only past it.
        const idIn = (inZero: boolean) => {
          let i = 0;
          while ((runToPartition(`${base.id}${i}`) === 0) !== inZero) i++;
          return `${base.id}${i}`;
        };
        const heldRun = { ...base, id: idIn(true) };
        const run = { ...base, id: idIn(false) };

        await serviceA.start();
        await vi.waitFor(() => expect(storeA.partition0Reads).toBeGreaterThanOrEqual(1), {
          timeout: 30_000,
          interval: 50,
        });
        const held = storeA.holdNextPartition0Read();
        releaseA = held.release;
        await Promise.race([
          held.reached,
          setTimeout(30_000).then(() => {
            throw new Error("A's walk did not reach partition 0 within 30 s");
          }),
        ]);
        expect(await a.writer.create(heldRun)).toBe(1n);
        expect(await a.writer.create(run)).toBe(1n);

        // A's lease runs out while its walk is held; B takes it and walks.
        await serviceB.start();
        await vi.waitFor(() => expect(storeB.partition0Reads).toBeGreaterThanOrEqual(1), {
          timeout: 30_000,
          interval: 50,
        });
        const answersBefore = storeA.leaseAnswers.length;
        const readsBefore = storeA.readPartitions.length;
        held.release();

        await waitForLanded(clickhouse, redisB, run, 1n);
        expect(presentationsOf(settledB, run.id)).not.toEqual([]);
        // A may present the one page it read (an allowed cost): same version, one visible row.
        await waitForLanded(clickhouse, redisB, heldRun, 1n);
        // The held walk's renewal, then the next tick's acquire: both refused.
        await vi.waitFor(
          () => expect(storeA.leaseAnswers.length).toBeGreaterThanOrEqual(answersBefore + 2),
          { timeout: 30_000, interval: 50 }
        );
        expect(storeA.leaseAnswers.slice(answersBefore)).not.toContain(true);
        expect(storeA.readPartitions.slice(readsBefore)).toEqual([]);
        expect(presentationsOf(settledA, run.id)).toEqual([]);
      } finally {
        releaseA();
        await serviceA.stop();
        await serviceB.stop();
        await Promise.all([redisA.quit(), redisB.quit()]);
      }
    }
  );

  // Catches: an idle tick whose commands grow with the number of runs, or any scan.
  replicationContainerTest(
    "issues the same commands per idle tick with 10 and with 10,000 runs, and never scans",
    { timeout: 180_000 },
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-p12-idle",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const writer = new StandInRunWriter({ redis, overlapMs: 60_000 });
      const store = new ClickhouseFeedStore(redis);
      const env = await seedOrgEnvironment(prisma, "memorydb-p12-idle");
      const base = await standInRun(prisma, env, "p12-idle");
      let made = 0;
      // Each run has a record and no pending change.
      const makeRuns = async (count: number) => {
        for (let chunk = 0; chunk < count; chunk += 500) {
          await Promise.all(
            Array.from({ length: Math.min(500, count - chunk) }, async () => {
              const id = `${base.id}m${made++}`;
              expect(await writer.create({ ...base, id })).toBe(1n);
              expect(
                await store.clearPendingChange(id, {
                  changeSequence: 1n,
                  rowLanded: true,
                  creationLanded: true,
                })
              ).toBe("cleared");
            })
          );
        }
      };

      type Seen = { name: string; lua: boolean; lease: boolean };
      const monitorTicks = async () => {
        const seen: Seen[] = [];
        const monitor = await redis.monitor();
        monitor.on("monitor", (_time: string, args: string[], source: string) => {
          const name = args[0]!.toLowerCase();
          const lua = source === "lua";
          const lease =
            !lua && (name === "eval" || name === "evalsha") && args.includes(feedLeaseKey());
          seen.push({ name, lua, lease });
        });
        const serviceRedis = createRedisClient(redisOptions);
        const service = buildService(redisOptions, [standInSource(serviceRedis).source], {
          clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
          leaderLockTimeoutMs: 30_000,
        });
        try {
          await service.start();
          await vi.waitFor(
            () => expect(seen.filter((c) => c.lease).length).toBeGreaterThanOrEqual(6),
            {
              timeout: 30_000,
              interval: 50,
            }
          );
        } finally {
          await service.stop();
          await serviceRedis.quit();
          monitor.disconnect();
        }
        const leaseAt = seen.flatMap((c, i) => (c.lease ? [i] : []));
        const ticks = [1, 2, 3, 4, 5].map((i) => {
          const counts: Record<string, number> = {};
          for (const c of seen.slice(leaseAt[i - 1], leaseAt[i])) {
            const key = `${c.lua ? "lua " : ""}${c.name}`;
            counts[key] = (counts[key] ?? 0) + 1;
          }
          return counts;
        });
        return { seen, ticks };
      };

      try {
        await makeRuns(10);
        const ten = await monitorTicks();
        await makeRuns(9_990);
        expect(made).toBe(10_000);
        const tenThousand = await monitorTicks();

        console.log(`[part12 idle ticks] ticks with 10 runs: ${JSON.stringify(ten.ticks)}`);
        console.log(
          `[part12 idle ticks] ticks with 10,000 runs: ${JSON.stringify(tenThousand.ticks)}`
        );
        expect(tenThousand.ticks).toEqual(ten.ticks);
        const names = new Set([...ten.seen, ...tenThousand.seen].map((c) => c.name));
        for (const scan of ["scan", "keys", "hscan", "sscan", "zscan"]) {
          expect(names.has(scan)).toBe(false);
        }
      } finally {
        await redis.quit();
      }
    }
  );

  describe.skipIf(!hasLocalRedisServer())("on a cluster", () => {
    // Catches: a feed key or script outside its run's slot (CROSSSLOT on a cluster), a lifetime on
    // a pending change, or a feed key left behind after clearing.
    replicationContainerTest(
      "runs on a cluster in one slot per key and leaves only the lease",
      { timeout: 180_000 },
      async ({ clickhouseContainer, redisOptions, prisma }) => {
        const cluster = await startLocalRedisCluster();
        const client = createRedisClusterClient({ nodes: cluster.nodes });
        const clickhouse = new ClickHouse({
          url: clickhouseContainer.getConnectionUrl(),
          name: "runs-replication-memorydb-p12-cluster",
          logLevel: "warn",
        });
        const logger = new RecordingLogger();
        const sourceErrors: unknown[] = [];
        const { writer, source } = standInSource(client);
        const service = buildService(redisOptions, [source], {
          clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
          onSourceError: (info) => sourceErrors.push(info),
          logger,
        });
        const feedKeys = () =>
          cluster.nodes
            .flatMap((node) => cluster.cli(node.port, "keys", "feed:v1:*").split("\n"))
            .filter(Boolean)
            .sort();
        const keyslot = (key: string) =>
          cluster.cli(cluster.nodes[0]!.port, "cluster", "keyslot", key);

        try {
          const deadline = Date.now() + 30_000;
          for (;;) {
            try {
              await client.set("{warmup}probe", "1");
              break;
            } catch (error) {
              if (Date.now() > deadline) throw error;
              await setTimeout(100);
            }
          }

          const env = await seedOrgEnvironment(prisma, "memorydb-p12-cluster");
          const base = await standInRun(prisma, env, "p12-cluster");
          const runs = Array.from({ length: 64 }, (_, i) => ({ ...base, id: `${base.id}m${i}` }));
          const tags = new Set(runs.map((r) => partitionTag(runToPartition(r.id))));
          expect(tags.size).toBeGreaterThanOrEqual(32);
          for (const run of runs) {
            expect(await writer.create(run)).toBe(1n);
            expect((await writeState(writer, run, { status: "EXECUTING" })).seq).toBe(2n);
          }

          const expected = [
            ...new Set(
              runs.flatMap((r) => [pendingChangeKey(r.id), pendingChangeIndexKeyForRun(r.id)])
            ),
          ].sort();
          expect(feedKeys()).toEqual(expected);
          for (const run of runs) {
            const tag = partitionTag(runToPartition(run.id));
            expect(pendingChangeKey(run.id)).toContain(`{${tag}}`);
            expect(pendingChangeIndexKeyForRun(run.id)).toContain(`{${tag}}`);
            expect(keyslot(pendingChangeKey(run.id))).toBe(keyslot(`{${tag}}`));
            expect(keyslot(pendingChangeIndexKeyForRun(run.id))).toBe(keyslot(`{${tag}}`));
          }
          for (const key of expected) expect(await client.pttl(key)).toBe(-1);

          await service.start();
          await vi.waitFor(
            async () => {
              const rows = await visibleRows(
                clickhouse,
                runs.map((r) => r.id)
              );
              expect(rows.map((r) => r.v)).toEqual(runs.map(() => V(2n)));
              for (const run of runs) expect(await pendingOf(client, run.id)).toEqual(GONE);
            },
            { timeout: 60_000, interval: 250 }
          );
          expect(feedKeys()).toEqual([feedLeaseKey()]);
          expect(sourceErrors).toEqual([]);
          expect(logger.entries.filter((e) => e.level === "error")).toEqual([]);

          await service.stop();
          expect(feedKeys()).toEqual([]);
        } finally {
          await service.stop();
          await client.quit();
          await cluster.stop();
        }
      }
    );
  });
});
