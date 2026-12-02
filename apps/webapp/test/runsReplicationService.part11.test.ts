import { ClickHouse } from "@internal/clickhouse";
import { createRedisClient, type RedisClient, type RedisOptions } from "@internal/redis";
import {
  ClickhouseFeedStore,
  feedLeaseKey,
  PENDING_CHANGE_LUA,
  pendingChangeIndexKeyForRun,
  pendingChangeKey,
  PENDING_PARTITION_COUNT,
  runToPartition,
  type ActiveRunFeedRead,
  type ActiveRunFeedReader,
} from "@internal/run-store";
import { createPostgresContainer, replicationContainerTest } from "@internal/testcontainers";
import { PrismaClient, type TaskRun } from "@trigger.dev/database";
import net from "node:net";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { ClickhouseFactory, type ClientType } from "~/services/clickhouse/clickhouseFactory.server";
import type { OrganizationDataStoresRegistry } from "~/services/dataStores/organizationDataStoresRegistry.server";
import {
  MEMORYDB_PENDING_SAMPLE_INTERVAL_MS,
  MEMORYDB_POLL_INTERVAL_MS,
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

function makeMetricReaders(
  metrics: Awaited<ReturnType<ReturnType<typeof createInMemoryMetrics>["getMetrics"]>>
) {
  function getMetricData(name: string) {
    for (const resourceMetrics of metrics) {
      for (const scopeMetrics of resourceMetrics.scopeMetrics) {
        for (const metric of scopeMetrics.metrics) {
          if (metric.descriptor.name === name) {
            return metric;
          }
        }
      }
    }
    return null;
  }

  return { getMetricData };
}

const V = (n: bigint) => ((254n << 56n) | n).toString();

type Settlement = RunsReplicationServiceEvents["flushSettled"][0];

/**
 * Its index reads fail while `failReads` is set, so every tick fails after taking the lease, and its
 * lease renewals fail while `failLease` is set, as a timed-out command would.
 */
class FailingReadsFeedStore extends ClickhouseFeedStore {
  failReads = false;
  failLease = false;

  override acquireOrRenewLease(owner: string, ttlMs: number) {
    if (this.failLease) return Promise.reject(new Error("lease renewal fails"));
    return super.acquireOrRenewLease(owner, ttlMs);
  }

  override readIndex(partition: number, offset: number, limit: number) {
    if (this.failReads) return Promise.reject(new Error("index read fails"));
    return super.readIndex(partition, offset, limit);
  }
}

/** Its backlog read of partition 0 always fails, as a timed-out command would. */
class FailingSummaryFeedStore extends ClickhouseFeedStore {
  summaryFailures = 0;

  override summary(partition: number) {
    if (partition !== 0) return super.summary(partition);
    this.summaryFailures++;
    return Promise.reject(new Error("summary fails"));
  }
}

/**
 * Counts lease calls, partition-0 index reads (one per tick that held the lease) and backlog reads,
 * records each clear, and can hold index reads (so a tick stays running) or landed clears until
 * released.
 */
class CountingFeedStore extends ClickhouseFeedStore {
  acquires = 0;
  partition0Reads = 0;
  summaries = 0;
  clears: Array<{ runId: string; rowLanded: boolean; creationLanded: boolean }> = [];
  holdReads = false;
  holdClears = false;
  readonly heldReads: Array<() => void> = [];
  readonly heldClears: Array<() => void> = [];

  releaseReads() {
    this.holdReads = false;
    this.heldReads.splice(0).forEach((release) => release());
  }

  releaseClears() {
    this.holdClears = false;
    this.heldClears.splice(0).forEach((release) => release());
  }

  override acquireOrRenewLease(owner: string, ttlMs: number) {
    this.acquires++;
    return super.acquireOrRenewLease(owner, ttlMs);
  }

  override async readIndex(partition: number, offset: number, limit: number) {
    if (partition === 0) this.partition0Reads++;
    if (this.holdReads) await new Promise<void>((resolve) => this.heldReads.push(resolve));
    return super.readIndex(partition, offset, limit);
  }

  override summary(partition: number) {
    this.summaries++;
    return super.summary(partition);
  }

  override async clearPendingChange(
    runId: string,
    read: { changeSequence: bigint; rowLanded: boolean; creationLanded: boolean }
  ) {
    this.clears.push({ runId, rowLanded: read.rowLanded, creationLanded: read.creationLanded });
    if (this.holdClears && (read.rowLanded || read.creationLanded)) {
      await new Promise<void>((resolve) => this.heldClears.push(resolve));
    }
    return super.clearPendingChange(runId, read);
  }
}

/** Throws for the organisations in `throwFor`, as a broken data-store route would. */
class ThrowingClickhouseFactory extends OrgRoutingClickhouseFactory {
  readonly throwFor = new Set<string>();

  override getClickhouseForOrganizationSync(organizationId: string, clientType: ClientType) {
    if (this.throwFor.has(organizationId)) {
      throw new Error(`no ClickHouse for organisation ${organizationId}`);
    }
    return super.getClickhouseForOrganizationSync(organizationId, clientType);
  }
}

async function eventsProcessed(metricsHelper: ReturnType<typeof createInMemoryMetrics>) {
  // The latest cumulative export holds the totals.
  const metric = makeMetricReaders((await metricsHelper.getMetrics()).slice(-1)).getMetricData(
    "runs_replication.events_processed"
  );
  return Object.fromEntries(
    (metric?.dataPoints ?? []).map((dp) => [dp.attributes.event_type, dp.value])
  );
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
  const created = await prisma.taskRun.create({ data: runData(env, name) });
  const run = await prisma.taskRun.findUniqueOrThrow({ where: { id: created.id } });
  return { ...run, id: `${run.id}m`, friendlyId: `${run.friendlyId}_m` };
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

async function visibleState(clickhouse: ClickHouse, runId: string) {
  const [error, rows] = await clickhouse.reader.query({
    name: "runs-replication-memorydb-state",
    query:
      "SELECT status, toUnixTimestamp64Milli(updated_at) AS updated_ms, toString(_version) AS v FROM trigger_dev.task_runs_v2 FINAL WHERE run_id = {run_id:String} AND _is_deleted = 0",
    schema: z.object({ status: z.string(), updated_ms: z.coerce.number(), v: z.string() }),
    params: z.object({ run_id: z.string() }),
  })({ run_id: runId });
  expect(error).toBeNull();
  return rows ?? [];
}

/** Every presentation of the run that a flush settled, with its outcome, in settlement order. */
function presentationsOf(settlements: Settlement[], runId: string) {
  return settlements.flatMap((s) =>
    s.batch.flatMap((item, i) =>
      item.run.id === runId
        ? [{ event: item.event, outcome: "outcomes" in s ? s.outcomes[i] : "error" }]
        : []
    )
  );
}

const LANDED_INSERT = {
  event: "insert",
  outcome: { kind: "sent", taskRun: "returned", payload: "returned" },
};

/** The run's payload rows, once there is one: the server's async inserts can show a row late. */
async function payloadRows(clickhouse: ClickHouse, runId: string) {
  return await vi.waitFor(
    async () => {
      const [error, rows] = await payloadQuery(clickhouse)({ run_id: runId });
      expect(error).toBeNull();
      expect(rows?.length).toBeGreaterThan(0);
      return rows!;
    },
    { timeout: 10_000, interval: 100 }
  );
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
      expect(await visibleState(clickhouse, state.id)).toEqual([
        { status: state.status, updated_ms: state.updatedAt.getTime(), v: V(seq) },
      ]);
      expect(await pendingOf(redis, state.id)).toEqual(GONE);
    },
    { timeout: 30_000, interval: 100 }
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

/** A TCP proxy that accepts connections and forwards nothing until released. */
async function pausedProxy(target: URL) {
  const held: net.Socket[] = [];
  const sockets = new Set<net.Socket>();
  let released = false;
  const forward = (client: net.Socket) => {
    const upstream = net.connect(Number(target.port), target.hostname);
    sockets.add(upstream);
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  };
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on("error", () => {});
    if (released) forward(client);
    else held.push(client);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(target.toString());
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as net.AddressInfo).port);
  return {
    url: url.toString(),
    held: () => held.length,
    release: () => {
      released = true;
      held.splice(0).forEach(forward);
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * A proxy to Postgres whose connections time out each query after `queryTimeoutMs`. Until
 * released it forwards no query, so a client waits on its first one.
 */
async function queryHoldingProxy(target: URL, queryTimeoutMs: number) {
  const sockets = new Set<net.Socket>();
  let holding = true;
  let held = 0;
  let closed = 0;
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port), target.hostname);
    sockets.add(client);
    sockets.add(upstream);
    client.on("close", () => {
      closed++;
      upstream.destroy();
    });
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    upstream.on("close", () => client.destroy());
    client.on("data", (chunk) => {
      // A simple query message starts with "Q"; the startup exchange sends none.
      if (holding && chunk[0] === 0x51) {
        held++;
        return;
      }
      upstream.write(chunk);
    });
    upstream.pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(target.toString());
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as net.AddressInfo).port);
  url.searchParams.set("query_timeout", String(queryTimeoutMs));
  return {
    url: url.toString(),
    held: () => held,
    closed: () => closed,
    release: () => {
      holding = false;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A database that accepts connections and never answers, like one that has not replied to startup. */
async function stalledDatabase() {
  const sockets: net.Socket[] = [];
  let closed = 0;
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on("close", () => closed++);
    socket.on("error", () => {});
    // Reads and never answers: a paused socket would not see the client's close.
    socket.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    source: (id: string, originGeneration: number): RunsReplicationServiceSource => ({
      id,
      pgConnectionUrl: `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`,
      slotName: `tr_stalled_${id}`,
      publicationName: `tr_stalled_${id}_pub`,
      originGeneration,
    }),
    connections: () => sockets.length,
    closed: () => closed,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("RunsReplicationService (part 11) - MemoryDB source", () => {
  // Catches: a creation presented as an update (no payload row), a version not made from the
  // generation and the change sequence, a pending change not cleared once its rows land, and a
  // presentation not counted in events_processed.
  replicationContainerTest(
    "lands a MemoryDB run's create, writes and completion as one row with one payload row",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-lifecycle",
        logLevel: "warn",
      });
      const metricsHelper = createInMemoryMetrics();
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
        meter: metricsHelper.meter,
      });

      try {
        await service.start();
        const env = await seedOrgEnvironment(prisma, "memorydb-lifecycle");
        const created = await standInRun(prisma, env, "lifecycle");

        const createSeq = await writer.create(created);
        expect(createSeq).toBe(1n);
        await waitForLanded(clickhouse, redis, created, 1n);

        const executing = await writeState(writer, created, { status: "EXECUTING" });
        await waitForLanded(clickhouse, redis, executing.next, executing.seq);

        const completed = await writeState(writer, executing.next, {
          status: "COMPLETED_SUCCESSFULLY",
          completedAt: new Date(),
          output: JSON.stringify({ result: "done" }),
          outputType: "application/json",
        });
        await waitForLanded(clickhouse, redis, completed.next, completed.seq);

        expect(await payloadRows(clickhouse, created.id)).toHaveLength(1);
        await vi.waitFor(
          async () =>
            expect(await eventsProcessed(metricsHelper)).toEqual({ insert: 1, update: 2 }),
          { timeout: 10_000, interval: 100 }
        );
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a MemoryDB run mapped differently from the same run carried from the write-ahead
  // log (masterQueue, dates, JSON fields, payload), and lag recorded under the wrong tags.
  replicationContainerTest(
    "maps a MemoryDB run to the same row as the write-ahead log does",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma }) => {
      await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-mapping",
        logLevel: "warn",
      });
      const metricsHelper = createInMemoryMetrics();
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const legacy = legacySource(postgresContainer.getConnectionUri(), "mapping");
      const service = buildService(redisOptions, [legacy, source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
        meter: metricsHelper.meter,
      });

      try {
        await service.start();
        await waitForSlotActive(prisma, "tr_mapping_legacy");

        const env = await seedOrgEnvironment(prisma, "memorydb-mapping");
        const now = Date.now();
        const p = await prisma.taskRun.create({
          data: {
            friendlyId: "run_exhaustive_test",
            taskIdentifier: "exhaustive-task",
            runtimeEnvironmentId: env.environmentId,
            projectId: env.projectId,
            organizationId: env.organizationId,
            environmentType: "PRODUCTION",
            engine: "V2",
            status: "COMPLETED_SUCCESSFULLY",
            attemptNumber: 3,
            queue: "exhaustive-queue",
            workerQueue: "exhaustive-worker-queue",
            depth: 2,
            createdAt: new Date(now - 10000),
            updatedAt: new Date(now - 5000),
            startedAt: new Date(now - 8000),
            executedAt: new Date(now - 7500),
            completedAt: new Date(now - 6000),
            delayUntil: new Date(now - 9000),
            queuedAt: new Date(now - 9500),
            expiredAt: null,
            payload: JSON.stringify({ input: "test-payload" }),
            payloadType: "application/json",
            output: JSON.stringify({ result: "test-output" }),
            outputType: "application/json",
            error: { message: "test error", name: "TestError" },
            traceId: "exhaustive-trace-id-12345",
            spanId: "exhaustive-span-id-67890",
            taskVersion: "1.2.3",
            sdkVersion: "3.0.0",
            cliVersion: "2.5.1",
            machinePreset: "large-1x",
            idempotencyKey: "exhaustive-idempotency-key-hashed",
            idempotencyKeyOptions: { key: "exhaustive-idempotency-key", scope: "run" },
            ttl: "1h",
            isTest: true,
            concurrencyKey: "exhaustive-concurrency-key",
            maxDurationInSeconds: 3600,
            runTags: ["tag1", "tag2", "exhaustive-tag"],
            bulkActionGroupIds: ["bulk-group-1", "bulk-group-2"],
            usageDurationMs: 12345,
            costInCents: 50,
            baseCostInCents: 25,
            annotations: {
              triggerSource: "api",
              triggerAction: "trigger",
              rootTriggerSource: "dashboard",
              taskKind: "AGENT",
            },
          },
        });
        await vi.waitFor(async () => expect(await isVisible(clickhouse, p.id)).toBe(true), {
          timeout: 30_000,
          interval: 100,
        });

        const row = await prisma.taskRun.findUniqueOrThrow({ where: { id: p.id } });
        const m = { ...row, id: `${row.id}m`, friendlyId: `${row.friendlyId}_m` };
        expect(await writer.create(m)).toBe(1n);
        await waitForLanded(clickhouse, redis, m, 1n);

        const selectAll = clickhouse.reader.query({
          name: "runs-replication-memorydb-mapping-all",
          query:
            "SELECT * FROM trigger_dev.task_runs_v2 FINAL WHERE run_id = {run_id:String} AND _is_deleted = 0",
          schema: z.record(z.string(), z.unknown()),
          params: z.object({ run_id: z.string() }),
        });
        const columnsOf = async (runId: string) => {
          const [error, rows] = await selectAll({ run_id: runId });
          expect(error).toBeNull();
          expect(rows).toHaveLength(1);
          const { run_id, friendly_id, _version, ...rest } = rows![0];
          return { rest, run_id, friendly_id };
        };
        const wal = await columnsOf(p.id);
        const memorydb = await columnsOf(m.id);
        expect(memorydb.rest).toEqual(wal.rest);
        expect(wal.rest.worker_queue).toBe("exhaustive-worker-queue");
        expect([memorydb.run_id, memorydb.friendly_id]).toEqual([m.id, m.friendlyId]);

        const walPayloads = await payloadRows(clickhouse, p.id);
        const memorydbPayloads = await payloadRows(clickhouse, m.id);
        expect(walPayloads).toHaveLength(1);
        expect(memorydbPayloads).toHaveLength(1);
        expect(memorydbPayloads[0].payload).toEqual(walPayloads[0].payload);

        // Lag under each source's own tag and generation.
        await vi.waitFor(
          async () => {
            // The latest cumulative export holds every data point so far.
            const lag = makeMetricReaders(
              (await metricsHelper.getMetrics()).slice(-1)
            ).getMetricData("runs_replication.replication_lag_ms");
            const attributes = (lag?.dataPoints ?? []).map((dp) => dp.attributes);
            expect(attributes).toContainEqual({ source: "memorydb", generation: 254 });
            expect(attributes).toContainEqual({ source: "legacy", generation: 0 });
          },
          { timeout: 10_000, interval: 100 }
        );
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: writes made before the first tick presented one by one, or as an update that
  // leaves the creation note behind.
  replicationContainerTest(
    "lands writes made before the first tick as one insert at the last state",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-early",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });
      const settlements: Settlement[] = [];
      service.events.on("flushSettled", (s) => settlements.push(s));

      try {
        const env = await seedOrgEnvironment(prisma, "memorydb-early");
        const created = await standInRun(prisma, env, "early");
        await writer.create(created);
        const second = await writeState(writer, created, { status: "DEQUEUED" });
        const third = await writeState(writer, second.next, { status: "EXECUTING" });
        expect(third.seq).toBe(3n);
        expect((await pendingOf(redis, created.id)).hash.create).toBe("1");

        await service.start();
        await waitForLanded(clickhouse, redis, third.next, 3n);
        expect(presentationsOf(settlements, created.id)).toEqual([LANDED_INSERT]);
        expect(await payloadRows(clickhouse, created.id)).toHaveLength(1);
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a pending change cleared when its rows did not land, or never
  // read again once they can.
  replicationContainerTest(
    "keeps a change pending while its rows fail to land, and clears it once they land",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-failing",
        logLevel: "warn",
      });
      const refused = new ClickHouse({
        url: "http://127.0.0.1:1",
        name: "runs-replication-memorydb-failing-refused",
        logLevel: "error",
      });
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const env = await seedOrgEnvironment(prisma, "memorydb-failing");
      const routes = new Map([[env.organizationId, clickhouse]]);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new OrgRoutingClickhouseFactory(routes),
        insertBaseDelayMs: 10,
        insertMaxDelayMs: 50,
        logLevel: "error",
      });
      const settlements: Settlement[] = [];
      service.events.on("flushSettled", (s) => settlements.push(s));

      try {
        await service.start();
        const created = await standInRun(prisma, env, "failing");
        await writer.create(created);
        await waitForLanded(clickhouse, redis, created, 1n);

        routes.set(env.organizationId, refused);
        const written = await writeState(writer, created, { status: "EXECUTING" });
        expect(written.seq).toBe(2n);

        const failed: FlushedRunOutcome = { kind: "sent", taskRun: "failed", payload: "none" };
        await vi.waitFor(
          () => {
            const outcomes = settlements.flatMap((s) =>
              "outcomes" in s
                ? s.batch.flatMap((item, i) => (item.run.id === created.id ? [s.outcomes[i]] : []))
                : []
            );
            expect(
              outcomes.filter((o) => JSON.stringify(o) === JSON.stringify(failed)).length
            ).toBeGreaterThanOrEqual(2);
          },
          { timeout: 30_000, interval: 100 }
        );
        const pending = await pendingOf(redis, created.id);
        expect(pending.hash.seq).toBe("2");
        expect(pending.hash.create).toBeUndefined();
        expect(pending.indexScore).not.toBeNull();

        routes.set(env.organizationId, clickhouse);
        await waitForLanded(clickhouse, redis, written.next, 2n);
        expect(await payloadRows(clickhouse, created.id)).toHaveLength(1);
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a run presented again while its last presentation is still in a flush.
  replicationContainerTest(
    "never presents a run again while its last presentation is in a flush",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const direct = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-inflight-reads",
        logLevel: "warn",
      });
      const proxy = await pausedProxy(new URL(clickhouseContainer.getConnectionUrl()));
      const throughProxy = new ClickHouse({
        url: proxy.url,
        name: "runs-replication-memorydb-inflight",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const feedStore = new CountingFeedStore(redis);
      const { writer, source } = standInSource(redis, feedStore);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(throughProxy),
      });
      const settlements: Settlement[] = [];
      service.events.on("flushSettled", (s) => settlements.push(s));

      try {
        const env = await seedOrgEnvironment(prisma, "memorydb-inflight");
        const created = await standInRun(prisma, env, "inflight");
        await writer.create(created);
        await service.start();

        await vi.waitFor(() => expect(proxy.held()).toBeGreaterThan(0), {
          timeout: 30_000,
          interval: 50,
        });
        const readsWhenHeld = feedStore.partition0Reads;
        await vi.waitFor(
          () => expect(feedStore.partition0Reads).toBeGreaterThanOrEqual(readsWhenHeld + 10),
          { timeout: 30_000, interval: 50 }
        );
        proxy.release();

        await waitForLanded(direct, redis, created, 1n);
        const batchesWithRun = settlements.filter((s) =>
          s.batch.some((item) => item.run.id === created.id)
        );
        expect(batchesWithRun).toHaveLength(1);
        expect(batchesWithRun[0].batch.filter((item) => item.run.id === created.id)).toHaveLength(
          1
        );
        expect(presentationsOf(settlements, created.id)).toEqual([LANDED_INSERT]);
      } finally {
        await service.stop();
        await proxy.close();
        await redis.quit();
      }
    }
  );

  // Catches: an index entry left without its change kept forever, a failed read that fails the
  // tick or is never retried, and a change without its run dropped.
  replicationContainerTest(
    "removes an index entry without its change, skips a failed read, and keeps a change without its run",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-residue",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const feedStore = new CountingFeedStore(redis);
      const writer = new StandInRunWriter({ redis, overlapMs: 60_000 });
      const env = await seedOrgEnvironment(prisma, "memorydb-residue");
      const runB = await standInRun(prisma, env, "residue-b");
      let readsOfB = 0;
      const throwingOnce: ActiveRunFeedReader = {
        async readRunForFeed(runId: string): Promise<ActiveRunFeedRead> {
          if (runId === runB.id && readsOfB++ === 0) throw new Error("first read of B fails");
          return writer.readRunForFeed(runId);
        },
      };
      const { source } = standInSource(redis, feedStore, throwingOnce);
      const sourceErrors: unknown[] = [];
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
        onSourceError: (info) => sourceErrors.push(info),
        logLevel: "error",
      });

      const runA = "run_residue_a_residue";
      const runC = "run_residue_c_without_record";
      try {
        await redis.zadd(pendingChangeIndexKeyForRun(runA), Date.now(), runA);
        await writer.create(runB);
        await redis.eval(
          `${PENDING_CHANGE_LUA}\nfeedRecordPendingChange(KEYS[1], KEYS[2], ARGV[1], '3', false)`,
          2,
          pendingChangeKey(runC),
          pendingChangeIndexKeyForRun(runC),
          runC
        );

        await service.start();
        await vi.waitFor(
          async () => {
            expect(await pendingOf(redis, runA)).toEqual(GONE);
            expect(await isVisible(clickhouse, runB.id)).toBe(true);
          },
          { timeout: 30_000, interval: 100 }
        );
        expect(readsOfB).toBeGreaterThanOrEqual(2);

        const readsBefore = feedStore.partition0Reads;
        await vi.waitFor(
          () => expect(feedStore.partition0Reads).toBeGreaterThanOrEqual(readsBefore + 3),
          { timeout: 30_000, interval: 50 }
        );
        const pendingC = await pendingOf(redis, runC);
        expect(pendingC.hash.seq).toBe("3");
        expect(pendingC.indexScore).not.toBeNull();
        expect(sourceErrors).toEqual([]);
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: reading without the lease, a stop that keeps the lease or keeps reading, a start
  // that does not resume, and a teardown that removes pending changes.
  replicationContainerTest(
    "reads only while it holds the lease, releases it on stop, and leaves pending changes on teardown",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-lease",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const feedStore = new CountingFeedStore(redis);
      const { writer, source } = standInSource(redis, feedStore);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });

      try {
        expect(await feedStore.acquireOrRenewLease("other-owner", 60_000)).toBe(true);
        const env = await seedOrgEnvironment(prisma, "memorydb-lease");
        const created = await standInRun(prisma, env, "lease");
        await writer.create(created);

        await service.start();
        await vi.waitFor(() => expect(feedStore.acquires).toBeGreaterThanOrEqual(3), {
          timeout: 30_000,
          interval: 50,
        });
        expect(feedStore.partition0Reads).toBe(0);
        expect(await isVisible(clickhouse, created.id)).toBe(false);

        await feedStore.releaseLease("other-owner");
        await waitForLanded(clickhouse, redis, created, 1n);

        await service.stop();
        expect(await feedStore.isLeaseHeld()).toBe(false);
        const whileStopped = await writeState(writer, created, { status: "EXECUTING" });
        const acquiresWhenStopped = feedStore.acquires;
        for (let i = 0; i < 10; i++) {
          await setTimeout(100);
          expect(await visibleState(clickhouse, created.id)).toEqual([
            { status: created.status, updated_ms: created.updatedAt.getTime(), v: V(1n) },
          ]);
          expect(feedStore.acquires).toBe(acquiresWhenStopped);
        }

        await service.start();
        await waitForLanded(clickhouse, redis, whileStopped.next, whileStopped.seq);

        await service.stop();
        const last = await writeState(writer, whileStopped.next, {
          status: "COMPLETED_SUCCESSFULLY",
        });
        await service.teardown();
        const pending = await pendingOf(redis, created.id);
        expect(pending.hash.seq).toBe(last.seq.toString());
        expect(pending.indexScore).not.toBeNull();
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a MemoryDB that cannot be reached failing the start, stopping a WAL source or the
  // flush, or stopping its own ticks after the first failure.
  replicationContainerTest(
    "starts and lands today's runs while MemoryDB cannot be reached",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma }) => {
      await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-unreachable",
        logLevel: "warn",
      });
      const unreachable = createRedisClient({
        host: "127.0.0.1",
        port: 1,
        enableOfflineQueue: false,
      });
      const { source } = standInSource(unreachable);
      const sourceErrors: Array<{ sourceId: string }> = [];
      const service = buildService(
        redisOptions,
        [legacySource(postgresContainer.getConnectionUri(), "unreachable"), source],
        {
          clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
          onSourceError: (info) => sourceErrors.push(info),
          logLevel: "error",
        }
      );

      try {
        const startedAt = Date.now();
        await service.start();
        expect(Date.now() - startedAt).toBeLessThan(5_000);

        await waitForSlotActive(prisma, "tr_unreachable_legacy");
        const env = await seedOrgEnvironment(prisma, "memorydb-unreachable");
        const run = await prisma.taskRun.create({ data: runData(env, "unreachable") });
        await vi.waitFor(async () => expect(await isVisible(clickhouse, run.id)).toBe(true), {
          timeout: 30_000,
          interval: 100,
        });
        await vi.waitFor(
          () =>
            expect(
              sourceErrors.filter((e) => e.sourceId === "memorydb").length
            ).toBeGreaterThanOrEqual(2),
          { timeout: 10_000, interval: 50 }
        );
      } finally {
        await service.stop();
        unreachable.disconnect();
      }
    }
  );

  // Catches: a database that refuses connections at start failing the start or the MemoryDB
  // source, and a refused source that never resubscribes or is never acknowledged.
  replicationContainerTest(
    "starts, lands MemoryDB runs and later resubscribes while a database refuses connections",
    async ({ clickhouseContainer, redisOptions, prisma, network }) => {
      const { url: lateUrl, container: pg17 } = await createPostgresContainer(network, {
        imageTag: "docker.io/postgres:17",
      });
      const adminUrl = new URL(lateUrl);
      adminUrl.pathname = "/postgres";
      const admin = new PrismaClient({ datasources: { db: { url: adminUrl.toString() } } });
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-refused",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const late: RunsReplicationServiceSource = {
        id: "late",
        pgConnectionUrl: lateUrl,
        slotName: "tr_refused_late",
        publicationName: "tr_refused_late_pub",
        originGeneration: 1,
      };
      const service = buildService(redisOptions, [source, late], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
        logLevel: "error",
      });
      let latePrisma: PrismaClient | undefined;

      try {
        const setup = new PrismaClient({ datasources: { db: { url: lateUrl } } });
        await setup.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);
        const lateEnv = await seedOrgEnvironment(setup, "memorydb-refused-late");
        await setup.$disconnect();
        await admin.$executeRawUnsafe(
          `ALTER DATABASE "${pg17.getDatabase()}" ALLOW_CONNECTIONS false`
        );

        const startedAt = Date.now();
        await service.start();
        expect(Date.now() - startedAt).toBeLessThan(5_000);

        const env = await seedOrgEnvironment(prisma, "memorydb-refused");
        const created = await standInRun(prisma, env, "refused");
        await writer.create(created);
        await waitForLanded(clickhouse, redis, created, 1n);

        await admin.$executeRawUnsafe(
          `ALTER DATABASE "${pg17.getDatabase()}" ALLOW_CONNECTIONS true`
        );
        await waitForSlotActive(admin, "tr_refused_late", 60_000);

        latePrisma = new PrismaClient({ datasources: { db: { url: lateUrl } } });
        const [{ lsn }] = await latePrisma.$queryRaw<{ lsn: string }[]>`
          SELECT pg_current_wal_lsn()::text AS lsn`;
        const run = await latePrisma.taskRun.create({ data: runData(lateEnv, "refused-late") });
        await vi.waitFor(async () => expect(await isVisible(clickhouse, run.id)).toBe(true), {
          timeout: 30_000,
          interval: 100,
        });
        await vi.waitFor(
          async () => {
            const rows = await admin.$queryRaw<{ above: boolean }[]>`
              SELECT confirmed_flush_lsn > ${lsn}::pg_lsn AS above
              FROM pg_replication_slots WHERE slot_name = 'tr_refused_late'`;
            expect(rows).toEqual([{ above: true }]);
          },
          { timeout: 10_000, interval: 100 }
        );
      } finally {
        await service.stop();
        await latePrisma?.$disconnect();
        await admin.$disconnect();
        await redis.quit();
        await pg17.stop({ timeout: 0 });
      }
    }
  );

  // Catches: a start, a flush or a MemoryDB source held up by a WAL connection that never answers.
  replicationContainerTest(
    "starts the flush and the MemoryDB source while a database connection hangs",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma }) => {
      await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);
      const sockets = new Set<net.Socket>();
      const listener = net.createServer((socket) => {
        sockets.add(socket);
        socket.on("error", () => {});
      });
      await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
      const port = (listener.address() as net.AddressInfo).port;
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-hanging",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const hanging: RunsReplicationServiceSource = {
        id: "hanging",
        pgConnectionUrl: `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`,
        slotName: "tr_hanging_hanging",
        publicationName: "tr_hanging_hanging_pub",
        originGeneration: 2,
      };
      const service = buildService(
        redisOptions,
        [hanging, legacySource(postgresContainer.getConnectionUri(), "hanging"), source],
        { clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse), logLevel: "error" }
      );

      try {
        const calledAt = Date.now();
        service.start().catch(() => {});

        const env = await seedOrgEnvironment(prisma, "memorydb-hanging");
        const created = await standInRun(prisma, env, "hanging");
        await writer.create(created);
        await waitForSlotActive(prisma, "tr_hanging_legacy", 10_000);
        const run = await prisma.taskRun.create({ data: runData(env, "hanging-wal") });
        await vi.waitFor(
          async () => {
            expect(await isVisible(clickhouse, created.id)).toBe(true);
            expect(await isVisible(clickhouse, run.id)).toBe(true);
          },
          { timeout: Math.max(0, calledAt + 10_000 - Date.now()), interval: 100 }
        );
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => listener.close(() => resolve()));
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a creation counted as landed when its payload row failed, a row counted as landed
  // when its payload insert failed, and a flush that threw counted as landed.
  replicationContainerTest(
    "keeps a creation pending while its payload row fails or its flush throws",
    async ({ clickhouseContainer, clickhouseClient, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-landed-rules",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const feedStore = new CountingFeedStore(redis);
      const { writer, source } = standInSource(redis, feedStore);
      const envP = await seedOrgEnvironment(prisma, "memorydb-payload-fails");
      const envF = await seedOrgEnvironment(prisma, "memorydb-flush-throws");
      const factory = new ThrowingClickhouseFactory(
        new Map([
          [envP.organizationId, clickhouse],
          [envF.organizationId, clickhouse],
        ])
      );
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: factory,
        insertBaseDelayMs: 10,
        insertMaxDelayMs: 50,
        logLevel: "error",
      });
      const settlements: Settlement[] = [];
      service.events.on("flushSettled", (s) => settlements.push(s));
      const landedClears = (runId: string) =>
        feedStore.clears.filter((c) => c.runId === runId && (c.rowLanded || c.creationLanded));
      let renamed = false;

      try {
        await clickhouseClient.command({
          query:
            "RENAME TABLE trigger_dev.raw_task_runs_payload_v1 TO trigger_dev.raw_task_runs_payload_v1_away",
        });
        renamed = true;
        await service.start();

        const p = await standInRun(prisma, envP, "payload-fails");
        await writer.create(p);
        const payloadFailed = {
          event: "insert",
          outcome: { kind: "sent", taskRun: "returned", payload: "failed" },
        };
        await vi.waitFor(
          () =>
            expect(
              presentationsOf(settlements, p.id).filter(
                (x) => JSON.stringify(x) === JSON.stringify(payloadFailed)
              ).length
            ).toBeGreaterThanOrEqual(2),
          { timeout: 30_000, interval: 100 }
        );
        const pendingP = await pendingOf(redis, p.id);
        expect(pendingP.hash).toMatchObject({ seq: "1", create: "1" });
        expect(pendingP.indexScore).not.toBeNull();
        expect(landedClears(p.id)).toEqual([]);

        factory.throwFor.add(envF.organizationId);
        const f = await standInRun(prisma, envF, "flush-throws");
        await writer.create(f);
        await vi.waitFor(
          () =>
            expect(
              presentationsOf(settlements, f.id).filter((x) => x.outcome === "error").length
            ).toBeGreaterThanOrEqual(2),
          { timeout: 30_000, interval: 100 }
        );
        const pendingF = await pendingOf(redis, f.id);
        expect(pendingF.hash).toMatchObject({ seq: "1", create: "1" });
        expect(pendingF.indexScore).not.toBeNull();
        expect(landedClears(f.id)).toEqual([]);

        await clickhouseClient.command({
          query:
            "RENAME TABLE trigger_dev.raw_task_runs_payload_v1_away TO trigger_dev.raw_task_runs_payload_v1",
        });
        renamed = false;
        factory.throwFor.clear();
        await waitForLanded(clickhouse, redis, p, 1n);
        await waitForLanded(clickhouse, redis, f, 1n);
        expect(await payloadRows(clickhouse, p.id)).toHaveLength(1);
        expect(await payloadRows(clickhouse, f.id)).toHaveLength(1);
      } finally {
        if (renamed) {
          await clickhouseClient.command({
            query:
              "RENAME TABLE trigger_dev.raw_task_runs_payload_v1_away TO trigger_dev.raw_task_runs_payload_v1",
          });
        }
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a run released from flight before its clear has answered, and so presented again.
  replicationContainerTest(
    "keeps a run in flight until its clear has answered",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-held-clear",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const feedStore = new CountingFeedStore(redis);
      feedStore.holdClears = true;
      const { writer, source } = standInSource(redis, feedStore);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });
      const settlements: Settlement[] = [];
      service.events.on("flushSettled", (s) => settlements.push(s));

      try {
        await service.start();
        const env = await seedOrgEnvironment(prisma, "memorydb-held-clear");
        const created = await standInRun(prisma, env, "held-clear");
        await writer.create(created);

        await vi.waitFor(() => expect(feedStore.heldClears.length).toBeGreaterThan(0), {
          timeout: 30_000,
          interval: 50,
        });
        const readsWhenHeld = feedStore.partition0Reads;
        await vi.waitFor(
          () => expect(feedStore.partition0Reads).toBeGreaterThanOrEqual(readsWhenHeld + 10),
          { timeout: 30_000, interval: 50 }
        );
        expect(presentationsOf(settlements, created.id)).toEqual([LANDED_INSERT]);

        feedStore.releaseClears();
        await waitForLanded(clickhouse, redis, created, 1n);
        expect(presentationsOf(settlements, created.id)).toEqual([LANDED_INSERT]);
      } finally {
        feedStore.releaseClears();
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a stop that releases the lease while a tick still runs, which that tick could take
  // again after the release.
  replicationContainerTest(
    "releases the lease on stop only once the running tick has ended",
    async ({ clickhouseContainer, redisOptions }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-stop-waits",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const feedStore = new CountingFeedStore(redis);
      const { source } = standInSource(redis, feedStore);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });

      try {
        feedStore.holdReads = true;
        await service.start();
        await vi.waitFor(() => expect(feedStore.heldReads.length).toBeGreaterThan(0), {
          timeout: 30_000,
          interval: 50,
        });

        let stopped = false;
        const stopping = service.stop().then(() => {
          stopped = true;
        });
        for (let i = 0; i < 10; i++) {
          await setTimeout(100);
          expect(stopped).toBe(false);
          expect(await feedStore.isLeaseHeld()).toBe(true);
        }

        feedStore.releaseReads();
        await stopping;
        expect(await feedStore.isLeaseHeld()).toBe(false);
      } finally {
        feedStore.releaseReads();
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a shutdown that leaves the MemoryDB source reading or holding the lease, or resolves
  // before a running tick has ended and the lease is released.
  replicationContainerTest(
    "stops reading and releases the lease on shutdown",
    async ({ clickhouseContainer, redisOptions }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-shutdown",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const feedStore = new CountingFeedStore(redis);
      const { source } = standInSource(redis, feedStore);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });

      try {
        await service.start();
        await vi.waitFor(() => expect(feedStore.partition0Reads).toBeGreaterThanOrEqual(2), {
          timeout: 30_000,
          interval: 50,
        });
        feedStore.holdReads = true;
        await vi.waitFor(() => expect(feedStore.heldReads.length).toBeGreaterThan(0), {
          timeout: 30_000,
          interval: 50,
        });

        const shuttingDown = service.shutdown();
        await setTimeout(200);
        feedStore.releaseReads();
        await shuttingDown;
        expect(await feedStore.isLeaseHeld()).toBe(false);
        const acquiresAfterShutdown = feedStore.acquires;
        for (let i = 0; i < 10; i++) {
          await setTimeout(100);
          expect(feedStore.acquires).toBe(acquiresAfterShutdown);
        }
      } finally {
        feedStore.releaseReads();
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a MemoryDB creation cleared after its payload insert returned from ClickHouse's
  // async-insert buffer, before the payload row landed (the default `insert` strategy does not
  // wait), and a wait that changes how a group of write-ahead-log runs inserts.
  replicationContainerTest(
    "waits for a MemoryDB group's payload insert to land, and leaves a write-ahead-log group's as it was",
    async ({ clickhouseContainer, clickhouseClient, redisOptions, postgresContainer, prisma }) => {
      const tag = `payload-wait-${Date.now()}`;
      const groupClient = (group: string) =>
        new ClickHouse({
          url: clickhouseContainer.getConnectionUrl(),
          name: `runs-replication-memorydb-${group}`,
          logLevel: "warn",
          clickhouseSettings: { log_comment: `${tag}-${group}` },
        });
      const walClickhouse = groupClient("wal");
      const memoryDbClickhouse = groupClient("memorydb");
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const envWal = await seedOrgEnvironment(prisma, "payload-wait-wal");
      const envMemoryDb = await seedOrgEnvironment(prisma, "payload-wait-memorydb");
      // Made before the slot exists, so the write-ahead log never carries its row.
      const created = await standInRun(prisma, envMemoryDb, "payload-wait");
      const service = buildService(
        redisOptions,
        [legacySource(postgresContainer.getConnectionUri(), "payload_wait"), source],
        {
          clickhouseFactory: new OrgRoutingClickhouseFactory(
            new Map([
              [envWal.organizationId, walClickhouse],
              [envMemoryDb.organizationId, memoryDbClickhouse],
            ])
          ),
          insertStrategy: "insert",
        }
      );

      try {
        await service.start();
        await waitForSlotActive(prisma, "tr_payload_wait_legacy");
        const walRun = await prisma.taskRun.create({ data: runData(envWal, "payload-wait-wal") });
        await writer.create(created);

        await waitForLanded(memoryDbClickhouse, redis, created, 1n);
        await vi.waitFor(async () => expect(await isVisible(walClickhouse, walRun.id)).toBe(true), {
          timeout: 30_000,
          interval: 100,
        });
        expect(await payloadRows(walClickhouse, walRun.id)).toHaveLength(1);

        await clickhouseClient.command({ query: "SYSTEM FLUSH LOGS" });
        // A setting left at the server's default is missing from the log's map: read the default.
        const effective = (name: string) =>
          `if(Settings['${name}'] = '', toUInt8(getSetting('${name}')), toUInt8(Settings['${name}'])) AS ${name}`;
        const result = await clickhouseClient.query({
          query: `SELECT DISTINCT log_comment, ${effective("async_insert")},
              ${effective("wait_for_async_insert")}
            FROM system.query_log
            WHERE type = 'QueryFinish' AND query_kind = 'Insert'
              AND has(tables, 'trigger_dev.raw_task_runs_payload_v1')
              AND startsWith(log_comment, {tag:String})
            ORDER BY log_comment`,
          query_params: { tag },
          format: "JSONEachRow",
        });
        expect(await result.json()).toEqual([
          { log_comment: `${tag}-memorydb`, async_insert: 1, wait_for_async_insert: 1 },
          { log_comment: `${tag}-wal`, async_insert: 1, wait_for_async_insert: 0 },
        ]);
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a MemoryDB update, which has no payload, making the write-ahead-log payload inserts in its
  // ClickHouse group wait for their async insert; and a group of MemoryDB creations that stops waiting.
  replicationContainerTest(
    "waits for a group's payload insert only when it holds a MemoryDB payload",
    async ({ clickhouseContainer, clickhouseClient, redisOptions, postgresContainer, prisma }) => {
      const tag = `payload-wait-mixed-${Date.now()}`;
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-mixed",
        logLevel: "warn",
        clickhouseSettings: { log_comment: tag },
      });
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const env = await seedOrgEnvironment(prisma, "payload-wait-mixed");
      // Made before the slot exists, so the write-ahead log never carries their rows.
      const updated = await standInRun(prisma, env, "payload-wait-updated");
      const other = await standInRun(prisma, env, "payload-wait-other");
      // No timer flush and no timed MemoryDB read: a flush goes out when two runs are batched, and
      // the test reads MemoryDB itself, so each flush holds exactly the two runs a step batches.
      const service = buildService(
        redisOptions,
        [legacySource(postgresContainer.getConnectionUri(), "payload_wait_mixed"), source],
        {
          clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
          insertStrategy: "insert",
          flushIntervalMs: 600_000,
          flushBatchSize: 2,
        }
      );
      const readMemoryDb = () => service["_memoryDbReader"]!.tick();
      const settlements: Settlement[] = [];
      service.events.on("flushSettled", (s) => settlements.push(s));

      try {
        await service.start();
        await waitForSlotActive(prisma, "tr_payload_wait_mixed_legacy");

        // Two MemoryDB creations in one group.
        await writer.create(updated);
        await writer.create(other);
        await readMemoryDb();
        await waitForLanded(clickhouse, redis, updated, 1n);
        await waitForLanded(clickhouse, redis, other, 1n);

        // A write-ahead-log creation and a MemoryDB update in one group.
        const { next, seq } = await writeState(writer, updated, { status: "EXECUTING" });
        const walRun = await prisma.taskRun.create({
          data: runData(env, "payload-wait-mixed-wal"),
        });
        // A tick reads each partition on from where the last tick stopped, so when the first group's
        // two runs share a partition the update is read only on a later tick: tick until it lands.
        await vi.waitFor(
          async () => {
            await readMemoryDb();
            expect(settlements).toHaveLength(2);
          },
          { timeout: 30_000, interval: 100 }
        );
        await waitForLanded(clickhouse, redis, next, seq);
        expect(await payloadRows(clickhouse, walRun.id)).toHaveLength(1);
        expect(
          settlements.map((s) => s.batch.map((item) => `${item.run.id}:${item.event}`).sort())
        ).toEqual([
          [`${other.id}:insert`, `${updated.id}:insert`].sort(),
          [`${updated.id}:update`, `${walRun.id}:insert`].sort(),
        ]);

        await clickhouseClient.command({ query: "SYSTEM FLUSH LOGS" });
        // A setting left at the server's default is missing from the log's map: read the default.
        const effective = (name: string) =>
          `if(Settings['${name}'] = '', toUInt8(getSetting('${name}')), toUInt8(Settings['${name}'])) AS ${name}`;
        const result = await clickhouseClient.query({
          query: `SELECT ${effective("async_insert")}, ${effective("wait_for_async_insert")}
            FROM system.query_log
            WHERE type = 'QueryFinish' AND query_kind = 'Insert'
              AND has(tables, 'trigger_dev.raw_task_runs_payload_v1')
              AND log_comment = {tag:String}
            ORDER BY event_time_microseconds`,
          query_params: { tag },
          format: "JSONEachRow",
        });
        // In flush order: the creations' insert waits, the mixed group's does not.
        expect(await result.json()).toEqual([
          { async_insert: 1, wait_for_async_insert: 1 },
          { async_insert: 1, wait_for_async_insert: 0 },
        ]);
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a backlog presented all at once while its flushes cannot land, which queues every
  // batch of it ahead of the write-ahead log's, and a capped walk that never reaches the rest.
  replicationContainerTest(
    "keeps no more runs in flight than two rounds of flushes while ClickHouse hangs, then lands every run",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-capped",
        logLevel: "warn",
      });
      const proxy = await pausedProxy(new URL(clickhouseContainer.getConnectionUrl()));
      const hanging = new ClickHouse({
        url: proxy.url,
        name: "runs-replication-memorydb-capped-hanging",
        logLevel: "error",
      });
      const metricsHelper = createInMemoryMetrics();
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const env = await seedOrgEnvironment(prisma, "memorydb-capped");
      const runs: TaskRun[] = [];
      for (let i = 0; i < 30; i++) {
        const run = await standInRun(prisma, env, `capped-${i}`);
        await writer.create(run);
        runs.push(run);
      }
      // maxFlushConcurrency 1 and flushBatchSize 10: the cap is 2 * 1 * 10.
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new OrgRoutingClickhouseFactory(
          new Map([[env.organizationId, hanging]])
        ),
        meter: metricsHelper.meter,
        logLevel: "error",
      });

      try {
        await service.start();
        await vi.waitFor(
          async () => expect((await eventsProcessed(metricsHelper)).insert).toBe(20),
          {
            timeout: 10_000,
            interval: 100,
          }
        );
        // Ten more ticks with every presented run still in a hanging flush.
        await setTimeout(1_000);
        expect((await eventsProcessed(metricsHelper)).insert).toBe(20);

        proxy.release();
        for (const run of runs) await waitForLanded(clickhouse, redis, run, 1n);
      } finally {
        await service.stop();
        await proxy.close();
        await redis.quit();
      }
    }
  );

  // Catches: gauges that miss the holder's backlog, report it on a process without the lease
  // (never held, lost, expired while its renewals fail, or stopped), never fall once changes land,
  // or appear without the source.
  replicationContainerTest(
    "reports the pending count and oldest pending age on the lease holder, and zero elsewhere",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-gauges",
        logLevel: "warn",
      });
      const refused = new ClickHouse({
        url: "http://127.0.0.1:1",
        name: "runs-replication-memorydb-gauges-refused",
        logLevel: "error",
      });
      const redis = createRedisClient(redisOptions);
      const env = await seedOrgEnvironment(prisma, "memorydb-gauges");
      const routes = new Map([[env.organizationId, refused]]);
      const holderMetrics = createInMemoryMetrics();
      const holderStore = new FailingReadsFeedStore(redis);
      const holderErrors: unknown[] = [];
      const { writer, source } = standInSource(redis, holderStore);
      const holder = buildService(redisOptions, [source], {
        clickhouseFactory: new OrgRoutingClickhouseFactory(routes),
        meter: holderMetrics.meter,
        onSourceError: (info) => holderErrors.push(info),
        insertBaseDelayMs: 10,
        insertMaxDelayMs: 50,
        logLevel: "error",
      });
      const otherMetrics = createInMemoryMetrics();
      const otherStore = new CountingFeedStore(redis);
      const other = buildService(redisOptions, [standInSource(redis, otherStore).source], {
        clickhouseFactory: new OrgRoutingClickhouseFactory(routes),
        meter: otherMetrics.meter,
        logLevel: "error",
      });

      async function gauges(metrics: ReturnType<typeof createInMemoryMetrics>) {
        metrics.reset();
        const { getMetricData } = makeMetricReaders(await metrics.getMetrics());
        const value = (name: string) =>
          getMetricData(name)?.dataPoints.find((point) => point.attributes.source === "memorydb")
            ?.value;
        return {
          count: value("runs_replication.memorydb_pending_changes"),
          age: value("runs_replication.memorydb_oldest_pending_age_ms"),
        };
      }
      async function waitForGauges(
        metrics: ReturnType<typeof createInMemoryMetrics>,
        expected: (g: Awaited<ReturnType<typeof gauges>>) => void
      ) {
        await vi.waitFor(async () => expected(await gauges(metrics)), {
          timeout: 30_000,
          interval: 100,
        });
      }
      const backlogOf3 = (g: Awaited<ReturnType<typeof gauges>>) => {
        expect(g.count).toBe(3);
        expect(g.age).toBeGreaterThan(0);
      };
      const zero = (g: Awaited<ReturnType<typeof gauges>>) =>
        expect(g).toEqual({ count: 0, age: 0 });

      const runs: TaskRun[] = [];
      try {
        await holder.start();
        for (const name of ["g1", "g2", "g3"]) {
          const run = await standInRun(prisma, env, name);
          await writer.create(run);
          runs.push(run);
        }
        await waitForGauges(holderMetrics, backlogOf3);

        // The oldest change sits in an earlier partition than another's: the age is the largest
        // `now - oldest` over every partition, not the last partition's, and not the count.
        const byPartition = [...runs].sort((a, b) => runToPartition(a.id) - runToPartition(b.id));
        expect(runToPartition(byPartition[0]!.id)).toBeLessThan(runToPartition(byPartition[2]!.id));
        const oldestMs = Date.now() - 600_000;
        await redis.zadd(
          pendingChangeIndexKeyForRun(byPartition[0]!.id),
          "XX",
          oldestMs,
          byPartition[0]!.id
        );
        const oldestAge = (g: Awaited<ReturnType<typeof gauges>>) => {
          expect(g.count).toBe(3);
          expect(g.age).toBeGreaterThanOrEqual(600_000);
          expect(g.age).toBeLessThanOrEqual(Date.now() - oldestMs);
        };
        await waitForGauges(holderMetrics, oldestAge);

        // A tick that fails keeps the last values: it does not report an empty backlog.
        const errorsBefore = holderErrors.length;
        holderStore.failReads = true;
        await vi.waitFor(
          () => expect(holderErrors.length).toBeGreaterThanOrEqual(errorsBefore + 2),
          {
            timeout: 30_000,
            interval: 50,
          }
        );
        oldestAge(await gauges(holderMetrics));
        holderStore.failReads = false;

        await other.start();
        await vi.waitFor(() => expect(otherStore.acquires).toBeGreaterThanOrEqual(2), {
          timeout: 30_000,
          interval: 50,
        });
        zero(await gauges(otherMetrics));
        backlogOf3(await gauges(holderMetrics));
        await other.stop();

        await holder.stop();
        await waitForGauges(holderMetrics, zero);
        await holder.start();
        await waitForGauges(holderMetrics, backlogOf3);

        // Another owner takes the lease: the process that held it reports zero, then its backlog
        // again once the lease is free.
        await redis.set(feedLeaseKey(), "another-process", "PX", 60_000);
        await waitForGauges(holderMetrics, zero);
        await redis.del(feedLeaseKey());
        await waitForGauges(holderMetrics, backlogOf3);

        // Renewals fail past the lease's lifetime while the backlog reads still succeed: the
        // process can no longer hold the lease, so it reports zero until it takes it again.
        // An observation made once the lease has expired (the clock moved on by the lease TTL),
        // before the next sample, already reads zero.
        const errorsBeforeLeaseFails = holderErrors.length;
        holderStore.failLease = true;
        await vi.waitFor(
          () => expect(holderErrors.length).toBeGreaterThan(errorsBeforeLeaseFails),
          {
            timeout: 30_000,
            interval: 50,
          }
        );
        const realNow = Date.now.bind(Date);
        const pastTtl = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 5_000);
        try {
          zero(await gauges(holderMetrics));
        } finally {
          pastTtl.mockRestore();
        }
        await waitForGauges(holderMetrics, zero);
        holderStore.failLease = false;
        await waitForGauges(holderMetrics, backlogOf3);

        routes.set(env.organizationId, clickhouse);
        await vi.waitFor(
          async () => {
            for (const run of runs) expect(await isVisible(clickhouse, run.id)).toBe(true);
          },
          { timeout: 30_000, interval: 100 }
        );
        await waitForGauges(holderMetrics, zero);
      } finally {
        await other.stop();
        await holder.stop();
      }

      await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);
      const walMetrics = createInMemoryMetrics();
      const walOnly = buildService(
        redisOptions,
        [legacySource(postgresContainer.getConnectionUri(), "gauges")],
        {
          clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
          meter: walMetrics.meter,
        }
      );
      try {
        await walOnly.start();
        await waitForSlotActive(prisma, "tr_gauges_legacy");
        const run = await prisma.taskRun.create({ data: runData(env, "gauges-wal") });
        await vi.waitFor(async () => expect(await isVisible(clickhouse, run.id)).toBe(true), {
          timeout: 30_000,
          interval: 100,
        });
        const { getMetricData } = makeMetricReaders(await walMetrics.getMetrics());
        expect(getMetricData("runs_replication.events_processed")).not.toBeNull();
        expect(getMetricData("runs_replication.memorydb_pending_changes")).toBeNull();
        expect(getMetricData("runs_replication.memorydb_oldest_pending_age_ms")).toBeNull();
      } finally {
        await walOnly.stop();
        await redis.quit();
      }
    }
  );

  // Catches: the MemoryDB source polling at the flush interval, which adds up to one flush interval
  // to every MemoryDB change's lag over a write-ahead-log change's, and the backlog gauges read on
  // every poll (two commands per partition) rather than on their own slower interval.
  replicationContainerTest(
    "polls the MemoryDB source at its own interval, not the flush interval",
    async ({ clickhouseContainer, redisOptions }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-poll",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const feedStore = new CountingFeedStore(redis);
      const { source } = standInSource(redis, feedStore);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
        flushIntervalMs: 60_000,
      });

      try {
        const startedAt = Date.now();
        await service.start();
        // Five ticks take about five poll intervals; the flush interval is a minute.
        await vi.waitFor(() => expect(feedStore.partition0Reads).toBeGreaterThanOrEqual(5), {
          timeout: 20 * MEMORYDB_POLL_INTERVAL_MS,
          interval: 50,
        });
        // At most one backlog sample, of every partition, per sample interval.
        const samples = Math.floor((Date.now() - startedAt) / MEMORYDB_PENDING_SAMPLE_INTERVAL_MS);
        expect(feedStore.summaries).toBeLessThanOrEqual(samples * PENDING_PARTITION_COUNT);
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a failed backlog read that stops the walk, so no later partition's change lands.
  replicationContainerTest(
    "lands a later partition's change while the backlog read of partition 0 fails",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-summary-fails",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const feedStore = new FailingSummaryFeedStore(redis);
      const { writer, source } = standInSource(redis, feedStore);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });

      try {
        const env = await seedOrgEnvironment(prisma, "memorydb-summary-fails");
        let run = await standInRun(prisma, env, "summary-fails-0");
        for (let i = 1; runToPartition(run.id) === 0; i++) {
          run = await standInRun(prisma, env, `summary-fails-${i}`);
        }
        await service.start();
        await vi.waitFor(() => expect(feedStore.summaryFailures).toBeGreaterThan(0), {
          timeout: 30_000,
          interval: 100,
        });
        expect(await writer.create(run)).toBe(1n);
        await waitForLanded(clickhouse, redis, run, 1n);
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: the MemoryDB source picking up, or a pending change being made for, a run written only
  // to Postgres. Nothing on this path reads organisation flags: the feed-off organisation shows only
  // that its flags do not change that, not that a run's store follows them.
  replicationContainerTest(
    "carries runs written only to Postgres only through the write-ahead log, with no pending change",
    async ({ clickhouseContainer, redisOptions, postgresContainer, prisma }) => {
      await prisma.$executeRawUnsafe(`ALTER TABLE public."TaskRun" REPLICA IDENTITY FULL;`);
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-wal-only",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const legacy = legacySource(postgresContainer.getConnectionUri(), "walonly");
      const service = buildService(redisOptions, [legacy, source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });

      const rawGenerations = async (runId: string) => {
        const [error, rows] = await clickhouse.reader.query({
          name: "runs-replication-memorydb-raw-versions",
          query:
            "SELECT toString(_version) AS v FROM trigger_dev.task_runs_v2 WHERE run_id = {run_id:String}",
          schema: z.object({ v: z.string() }),
          params: z.object({ run_id: z.string() }),
        })({ run_id: runId });
        expect(error).toBeNull();
        return [...new Set((rows ?? []).map((r) => BigInt(r.v) >> 56n))];
      };

      try {
        await service.start();
        await waitForSlotActive(prisma, "tr_walonly_legacy");

        const plain = await seedOrgEnvironment(prisma, "memorydb-wal-plain");
        const feedOff = await seedOrgEnvironment(prisma, "memorydb-wal-feedoff");
        await prisma.organization.update({
          where: { id: feedOff.organizationId },
          data: { featureFlags: { runResidencyEnabled: true, clickhouseFeedEnabled: false } },
        });
        const third = await seedOrgEnvironment(prisma, "memorydb-wal-third");

        const m = await standInRun(prisma, third, "wal-third");
        expect(await writer.create(m)).toBe(1n);

        const runs = [
          await prisma.taskRun.create({ data: runData(plain, "wal-plain") }),
          await prisma.taskRun.create({ data: runData(feedOff, "wal-feedoff") }),
        ];
        const steps: Pick<Partial<TaskRun>, "status" | "completedAt">[] = [
          {},
          { status: "EXECUTING" },
          { status: "COMPLETED_SUCCESSFULLY", completedAt: new Date() },
        ];
        for (const [i, patch] of steps.entries()) {
          const states =
            i === 0
              ? runs
              : await Promise.all(
                  runs.map((run) => prisma.taskRun.update({ where: { id: run.id }, data: patch }))
                );
          for (const state of states) {
            await vi.waitFor(
              async () => {
                const rows = await visibleState(clickhouse, state.id);
                expect(rows.map(({ status, updated_ms }) => ({ status, updated_ms }))).toEqual([
                  { status: state.status, updated_ms: state.updatedAt.getTime() },
                ]);
              },
              { timeout: 30_000, interval: 100 }
            );
            expect(await pendingOf(redis, state.id)).toEqual(GONE);
            expect(await rawGenerations(state.id)).toEqual([0n]);
          }
        }

        await waitForLanded(clickhouse, redis, m, 1n);
        expect(await redis.keys("feed:v1:*")).toEqual([feedLeaseKey()]);
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: the MemoryDB source dropping a run's later changes once its organisation's
  // residency switch or feed flag is turned off, which would leave its row stale in ClickHouse. The
  // stand-in writer reads no flags, so this covers the source, not where a run is written.
  replicationContainerTest(
    "keeps landing a MemoryDB run's changes after its organisation's switch or feed flag is turned off",
    async ({ clickhouseContainer, redisOptions, prisma }) => {
      const clickhouse = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "runs-replication-memorydb-flags-off",
        logLevel: "warn",
      });
      const redis = createRedisClient(redisOptions);
      const { writer, source } = standInSource(redis);
      const service = buildService(redisOptions, [source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(clickhouse),
      });

      try {
        await service.start();
        const cases = [
          {
            slug: "memorydb-switch-off",
            flags: { runResidencyEnabled: false, clickhouseFeedEnabled: true },
          },
          {
            slug: "memorydb-feed-off",
            flags: { runResidencyEnabled: true, clickhouseFeedEnabled: false },
          },
        ];
        for (const { slug, flags } of cases) {
          const env = await seedOrgEnvironment(prisma, slug);
          console.log(`organisation ${slug}: ${env.organizationId}`);
          const created = await standInRun(prisma, env, slug);
          expect(await writer.create(created)).toBe(1n);
          await waitForLanded(clickhouse, redis, created, 1n);

          await prisma.organization.update({
            where: { id: env.organizationId },
            data: { featureFlags: flags },
          });

          const written = await writeState(writer, created, { status: "EXECUTING" });
          expect(written.seq).toBe(2n);
          await waitForLanded(clickhouse, redis, written.next, 2n);
          const completed = await writeState(writer, written.next, {
            status: "COMPLETED_SUCCESSFULLY",
            completedAt: new Date(),
          });
          expect(completed.seq).toBe(3n);
          await waitForLanded(clickhouse, redis, completed.next, 3n);
          const tagged = await writeState(writer, completed.next, {
            runTags: ["after-completion"],
          });
          expect(tagged.seq).toBe(4n);
          await waitForLanded(clickhouse, redis, tagged.next, 4n);
        }
      } finally {
        await service.stop();
        await redis.quit();
      }
    }
  );

  // Catches: a stop during a source's connect that returns before the database answers, leaving its
  // socket open, its heartbeat and ack timers running and its leader lock held.
  replicationContainerTest(
    "closes a source's connection, timers and lock on stop while its database has not answered",
    async ({ clickhouseContainer, redisOptions }) => {
      const database = await stalledDatabase();
      const redis = createRedisClient(redisOptions);
      const { source } = standInSource(redis);
      const service = buildService(redisOptions, [database.source("stalled", 2), source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(
          new ClickHouse({
            url: clickhouseContainer.getConnectionUrl(),
            name: "runs-replication-memorydb-stalled",
            logLevel: "warn",
          })
        ),
        logLevel: "error",
      });
      // The stalled source's own timers, read from its client's private fields, so no other timer
      // in the process can change the result.
      const stalledRuntime = () =>
        (
          service as unknown as {
            _sources: Map<
              string,
              {
                client: Record<string, NodeJS.Timeout | null>;
                acknowledgeInterval: NodeJS.Timeout | null;
              }
            >;
          }
        )._sources.get("stalled");
      const clientTimers = () => {
        const runtime = stalledRuntime();
        return {
          heartbeat: runtime?.client.leaderLockHeartbeatTimer ?? null,
          ack: runtime?.client.ackIntervalTimer ?? null,
          resubscribe: runtime?.client.resubscribeTimer ?? null,
        };
      };
      const lockKeys = () => redis.keys("*tr_stalled_stalled");

      try {
        await service.start();
        await vi.waitFor(() => expect(database.connections()).toBe(1), {
          timeout: 10_000,
          interval: 50,
        });
        expect(await lockKeys()).toHaveLength(1);
        // The service turns auto-acknowledge off, so the client runs no ack timer; the service's own
        // acknowledge interval is checked below.
        expect(clientTimers()).toMatchObject({ heartbeat: expect.anything(), ack: null });
        const heartbeat = stalledRuntime()?.client.leaderLockHeartbeatTimer ?? null;
        const acknowledgeInterval = stalledRuntime()?.acknowledgeInterval ?? null;
        expect(heartbeat).not.toBeNull();
        expect(acknowledgeInterval).not.toBeNull();

        const cleared = vi.spyOn(globalThis, "clearInterval");
        try {
          await service.stop();

          // Checked as soon as `stop()` resolves, before `mockRestore()` drops the recorded calls.
          expect(clientTimers()).toEqual({ heartbeat: null, ack: null, resubscribe: null });
          expect(cleared).toHaveBeenCalledWith(heartbeat);
          expect(cleared).toHaveBeenCalledWith(acknowledgeInterval);
        } finally {
          cleared.mockRestore();
        }
        expect(await lockKeys()).toEqual([]);
        await vi.waitFor(() => expect(database.closed()).toBe(1), { timeout: 5_000, interval: 50 });

        // A start after the stop takes the lock and connects again.
        await service.start();
        await vi.waitFor(() => expect(database.connections()).toBe(2), {
          timeout: 10_000,
          interval: 50,
        });
        expect(await lockKeys()).toHaveLength(1);
      } finally {
        await service.stop();
        await database.close();
        await redis.quit();
      }
    }
  );

  // Catches: a shutdown that leaves a connecting source's socket and lock behind, a source that
  // connects again after it, and a start after it that connects.
  replicationContainerTest(
    "connects no further source once a shutdown interrupts the sources' connects",
    async ({ clickhouseContainer, redisOptions }) => {
      const database = await stalledDatabase();
      const redis = createRedisClient(redisOptions);
      const { source } = standInSource(redis);
      const service = buildService(
        redisOptions,
        [database.source("first", 0), database.source("second", 1), source],
        {
          clickhouseFactory: new TestReplicationClickhouseFactory(
            new ClickHouse({
              url: clickhouseContainer.getConnectionUrl(),
              name: "runs-replication-shutdown-during-start",
              logLevel: "warn",
            })
          ),
          logLevel: "error",
        }
      );
      const outcome = (promise: Promise<unknown>) =>
        Promise.race([
          promise.then(
            () => "resolved",
            () => "rejected"
          ),
          setTimeout(2_000, "pending"),
        ]);

      try {
        await service.start();
        await vi.waitFor(() => expect(database.connections()).toBe(2), {
          timeout: 10_000,
          interval: 50,
        });

        expect(await outcome(service.shutdown())).toBe("resolved");
        await vi.waitFor(() => expect(database.closed()).toBe(2), { timeout: 5_000, interval: 50 });
        expect(await redis.keys("*tr_stalled_*")).toEqual([]);

        // Room for a resubscribe or a start to take a lock and connect, were one to.
        expect(await outcome(service.start())).toBe("resolved");
        // Past the client's 1 s resubscribe delay, so a reconnect queued by the shutdown would show.
        await setTimeout(2_000);
        expect(database.connections()).toBe(2);
        expect(await redis.keys("*tr_stalled_*")).toEqual([]);
      } finally {
        await service.stop();
        await database.close();
        await redis.quit();
      }
    }
  );

  // Catches: a subscribe that a stop interrupted during its publication lookup, whose lookup fails
  // after a start, closing the connection and releasing the leader lock of the start's subscribe.
  replicationContainerTest(
    "keeps a restarted source's connection and lock when the attempt a stop interrupted fails later",
    async ({ clickhouseContainer, redisOptions, postgresContainer }) => {
      const queryTimeoutMs = 3_000;
      const proxy = await queryHoldingProxy(
        new URL(postgresContainer.getConnectionUri()),
        queryTimeoutMs
      );
      const redis = createRedisClient(redisOptions);
      const { source } = standInSource(redis);
      const service = buildService(redisOptions, [legacySource(proxy.url, "interrupted"), source], {
        clickhouseFactory: new TestReplicationClickhouseFactory(
          new ClickHouse({
            url: clickhouseContainer.getConnectionUrl(),
            name: "runs-replication-interrupted-lookup",
            logLevel: "warn",
          })
        ),
        logLevel: "error",
      });
      const lockKeys = () => redis.keys("*tr_interrupted_legacy");

      try {
        await service.start();
        await vi.waitFor(() => expect(proxy.held()).toBe(1), { timeout: 10_000, interval: 20 });
        const heldAt = Date.now();

        await service.stop();
        await vi.waitFor(() => expect(proxy.closed()).toBe(1), { timeout: 5_000, interval: 50 });

        // The start comes well before the held lookup times out, and the new subscribe's own
        // queries time out well after the check below.
        await setTimeout(queryTimeoutMs / 2);
        proxy.release();
        await service.start();
        await vi.waitFor(async () => expect(await lockKeys()).toHaveLength(1), {
          timeout: 5_000,
          interval: 50,
        });

        // The held lookup has timed out by now.
        await setTimeout(heldAt + queryTimeoutMs + 500 - Date.now());
        expect(proxy.closed()).toBe(1);
        expect(await lockKeys()).toHaveLength(1);
      } finally {
        await service.stop();
        await proxy.close();
        await redis.quit();
      }
    }
  );

  // Pins today's behaviour without a MemoryDB source: the client's stop returns while its source
  // connects and leaves the attempt to finish on its own, so the connection and lock stay.
  replicationContainerTest(
    "leaves a connecting source to itself on stop when no MemoryDB source is configured",
    async ({ clickhouseContainer, redisOptions }) => {
      const database = await stalledDatabase();
      const redis = createRedisClient(redisOptions);
      const service = buildService(redisOptions, [database.source("legacy", 0)], {
        clickhouseFactory: new TestReplicationClickhouseFactory(
          new ClickHouse({
            url: clickhouseContainer.getConnectionUrl(),
            name: "runs-replication-legacy-stalled",
            logLevel: "warn",
          })
        ),
        logLevel: "error",
      });
      // Today's start awaits the connect, which fails once the test closes the database.
      const started = service.start().catch(() => "rejected");

      try {
        await vi.waitFor(() => expect(database.connections()).toBe(1), {
          timeout: 10_000,
          interval: 50,
        });

        await service.stop();
        await setTimeout(500);

        expect(database.closed()).toBe(0);
        expect(await redis.keys("*tr_stalled_legacy")).toHaveLength(1);

        await database.close();
        expect(await started).toBe("rejected");
      } finally {
        await database.close();
        await service.stop();
        await redis.quit();
      }
    }
  );

  describe("the constructor's checks", () => {
    const wal = (id: string, originGeneration: number): RunsReplicationServiceSource => ({
      id,
      pgConnectionUrl: `postgres://${id}`,
      slotName: `slot_${id}`,
      publicationName: "pub",
      originGeneration,
    });

    const constructWith = (sources: RunsReplicationServiceSource[]) =>
      new RunsReplicationService({
        clickhouseFactory: new TestReplicationClickhouseFactory(
          new ClickHouse({ url: "http://127.0.0.1:1", name: "unused", logLevel: "warn" })
        ),
        serviceName: "runs-replication",
        pgConnectionUrl: "postgres://legacy",
        slotName: "unused",
        publicationName: "unused",
        redisOptions: { host: "127.0.0.1", port: 1 },
        sources,
        logLevel: "warn",
      });

    // Catches: a MemoryDB source let in with another source's generation or id, or beside a
    // second MemoryDB source that would read the same changes.
    it("refuses a MemoryDB source that shares a generation or an id, and a second MemoryDB source", () => {
      const redis = createRedisClient({ host: "127.0.0.1", port: 1, lazyConnect: true });
      try {
        const memorydb = (id: string, originGeneration: number) => ({
          ...standInSource(redis).source,
          id,
          originGeneration,
        });
        expect(() => constructWith([wal("legacy", 0), memorydb("memorydb", 0)])).toThrow(
          /duplicate originGeneration/
        );
        expect(() => constructWith([wal("legacy", 0), memorydb("legacy", 254)])).toThrow(
          /duplicate source id/
        );
        expect(() =>
          constructWith([wal("legacy", 0), memorydb("memorydb", 254), memorydb("other", 253)])
        ).toThrow(/duplicate MemoryDB source "other"/);
        expect(() => constructWith([memorydb("memorydb", 254), wal("memorydb", 0)])).toThrow(
          /duplicate source id/
        );
        expect(() => constructWith([memorydb("memorydb", 254), wal("late", 254)])).toThrow(
          /duplicate originGeneration/
        );
        expect(
          constructWith([wal("legacy", 0), wal("new", 1), memorydb("memorydb", 254)])
        ).toBeInstanceOf(RunsReplicationService);
      } finally {
        redis.disconnect();
      }
    });
  });
});
