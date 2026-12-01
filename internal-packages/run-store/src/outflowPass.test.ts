// One outflow pass against stand-ins: the active run record's outflow operations in Redis
// (testFixtures/outflowRunRecordStandIn.ts) and the archive's table and upsert in Postgres
// (testFixtures/archiveStandIn.ts). Runs are created in the run-ops schema, so each is a whole run row.
import { randomBytes } from "node:crypto";
import {
  createRedisClient,
  createRedisClusterClient,
  type Cluster,
  type RedisClient,
  type RedisOptions,
} from "@internal/redis";
import type { RunOpsPrismaClient } from "@internal/run-ops-database";
import {
  hasLocalRedisServer,
  heteroRunOpsPostgresTest,
  heteroRunOpsWithRedisTest,
  redisTest,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { Logger } from "@trigger.dev/core/logger";
import type { TaskRun } from "@trigger.dev/database";
import { Registry } from "prom-client";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  OutflowArchiveWriter,
  toArchiveRow,
  type ArchiveSetUpsert,
  type ArchiveUpsertInput,
} from "./outflowArchive.js";
import { outflowMarkKey, outflowStreamKey } from "./outflowMark.js";
import {
  runOutflowPass,
  type ActiveRunOutflowStore,
  type OutflowMetrics,
  type OutflowPassAnswer,
  type OutflowPassDeps,
  type OutflowSet,
  type OutflowStep,
} from "./outflowPass.js";
import { OutflowStream, type OutflowEntry } from "./outflowStream.js";
import { runToPartition } from "./snapshotKeys.js";
import {
  ARCHIVE_STAND_IN_REFUSED_TASK,
  archiveStandInUpsert,
  createArchiveStandIn,
  readArchiveRow,
} from "./testFixtures/archiveStandIn.js";
import {
  createOutflowRunRecordStandIn,
  standInEntryKeys,
  standInRunKey,
  type OutflowRunRecordStandIn,
} from "./testFixtures/outflowRunRecordStandIn.js";
import { metricValue, outflowMetrics } from "./testFixtures/promMetrics.js";
import { callsBetween, commandCalls } from "./testFixtures/redisCommandStats.js";

type RunData = Parameters<RunOpsPrismaClient["taskRun"]["create"]>[0]["data"];

// The dedicated schema has no owning rows: synthetic organisation, project and environment ids.
async function createRecord(
  prisma: RunOpsPrismaClient,
  data: Partial<RunData> = {}
): Promise<TaskRun> {
  const id = `run_${randomBytes(10).toString("hex")}`;
  await prisma.taskRun.create({
    data: {
      id,
      friendlyId: `${id}_friendly`,
      engine: "V2",
      status: "COMPLETED_SUCCESSFULLY",
      taskIdentifier: "archive-task",
      payload: '{"hello":"world"}',
      traceId: `trace_${id}`,
      spanId: `span_${id}`,
      runtimeEnvironmentId: "env_archive",
      projectId: "proj_archive",
      organizationId: "org_archive",
      queue: "task/archive-task",
      completedAt: new Date(),
      ...data,
    } as RunData,
  });
  // Widened at the boundary: the run-ops client's row is today's run row.
  return (await prisma.taskRun.findUniqueOrThrow({ where: { id } })) as unknown as TaskRun;
}

// Lets a record name parents, a batch and an attempt without owning rows.
async function dropRunForeignKeys(prisma: RunOpsPrismaClient) {
  await prisma.$executeRawUnsafe(
    `ALTER TABLE "TaskRun" DROP CONSTRAINT "TaskRun_rootTaskRunId_fkey",
       DROP CONSTRAINT "TaskRun_parentTaskRunId_fkey",
       DROP CONSTRAINT "TaskRun_parentTaskRunAttemptId_fkey",
       DROP CONSTRAINT "TaskRun_batchId_fkey"`
  );
}

// Every nullable field set; Json fields nested, one an array and one a string.
function everyFieldData(): Partial<RunData> {
  const tricky = ['a,b "quoted" é', "plain"];
  const now = new Date();
  return {
    status: "COMPLETED_WITH_ERRORS",
    statusReason: "reason",
    idempotencyKey: "idem",
    idempotencyKeyExpiresAt: now,
    idempotencyKeyOptions: ["payload", { nested: true }],
    debounce: { key: "debounce", delay: { ms: 5 } },
    context: { a: { b: [1, 2, { c: "d" }] } },
    traceContext: { traceparent: { id: "00-abc" } },
    environmentType: "PRODUCTION",
    lockedQueueId: "queue_1",
    workerQueue: "worker-queue",
    region: "region-1",
    secondaryMasterQueue: "secondary",
    attemptNumber: 3,
    runTags: tricky,
    taskVersion: "20240101.1",
    sdkVersion: "4.0.0",
    cliVersion: "4.0.0",
    startedAt: now,
    executedAt: now,
    machinePreset: "small-1x",
    usageDurationMs: 1234,
    costInCents: 0.1 + 0.2,
    baseCostInCents: 0.5,
    lockedAt: now,
    lockedById: "task_1",
    lockedToVersionId: "worker_1",
    priorityMs: 10,
    concurrencyKey: "ck",
    gates: "a json string",
    delayUntil: now,
    queuedAt: now,
    ttl: "1h",
    expiredAt: now,
    maxAttempts: 5,
    lockedRetryConfig: { maxAttempts: { value: 5 } },
    oneTimeUseToken: "token",
    queueTimestamp: now,
    scheduleInstanceId: "sched_inst",
    scheduleId: "sched",
    bulkActionGroupIds: tricky,
    logsDeletedAt: now,
    replayedFromTaskRunFriendlyId: "run_replayed",
    rootTaskRunId: "run_root",
    parentTaskRunId: "run_parent",
    parentTaskRunAttemptId: "attempt_parent",
    batchId: "batch_1",
    resumeParentOnCompletion: true,
    depth: 2,
    parentSpanId: "span_parent",
    runChainState: { chain: { depth: 2 } },
    seedMetadata: '{"seed":1}',
    metadata: '{"meta":1}',
    metadataVersion: 4,
    annotations: { source: { kind: "api" } },
    isWarmStart: true,
    output: '{"out":1}',
    error: { type: "BUILT_IN_ERROR", detail: { message: "boom" } },
    planType: "pro",
    maxDurationInSeconds: 60,
    realtimeStreamsVersion: "v2",
    realtimeStreams: tricky,
    streamBasinName: "basin",
  };
}

function makeWriter(connectionString: string, upsert: ArchiveSetUpsert = archiveStandInUpsert) {
  return new OutflowArchiveWriter({
    connectionString,
    poolSize: 4,
    writeTimeoutMs: 10_000,
    reclaimIdleMs: 60_000,
    upsert,
  });
}

type Hold = "missing" | "pending" | "completed";
type Op = "read" | "removeEntries" | "startOverlap";

// The change kinds a completed run accepts, each as a stand-in change.
const CHANGE_KINDS: Array<(run: TaskRun) => Partial<TaskRun>> = [
  (run) => ({ runTags: [...run.runTags, "added"] }),
  (run) => ({ bulkActionGroupIds: [...run.bulkActionGroupIds, "bulk_added"] }),
  () => ({ idempotencyKey: null, idempotencyKeyExpiresAt: null }),
  () => ({ idempotencyKey: null, idempotencyKeyExpiresAt: null }),
  () => ({ idempotencyKey: null }),
  (run) => ({ metadata: '{"v":2}', metadataVersion: run.metadataVersion + 1 }),
  () => ({ metadata: '{"fromChild":true}' }),
];

const changeable = (index: number): Partial<RunData> => ({
  idempotencyKey: `idem-${index}-${randomBytes(4).toString("hex")}`,
  idempotencyKeyExpiresAt: new Date(Date.now() + 60_000),
  metadata: '{"v":1}',
  metadataVersion: 1,
  runTags: ["first"],
});

type Harness = {
  stream: OutflowStream;
  holds: Map<string, Hold>;
  upserts: ArchiveUpsertInput[][];
  overlapRequests: { runId: string; changeSequence: bigint; entryId: string }[];
  upsert: ArchiveSetUpsert;
  readHold: (runId: string) => Promise<Hold>;
  before?: (op: Op, runId: string) => Promise<void>;
  after?: (op: Op, runId: string) => Promise<void>;
  records: OutflowRunRecordStandIn;
  writer: OutflowArchiveWriter;
  logger?: Logger;
  metrics?: OutflowMetrics;
  check(records?: OutflowRunRecordStandIn): Promise<void>;
  makeRecords(ms: number): OutflowRunRecordStandIn;
  newRun(data?: Partial<RunData>): Promise<TaskRun>;
  claim(runIds: string[]): Promise<OutflowEntry[]>;
  pass(set: OutflowSet, records?: OutflowRunRecordStandIn): Promise<OutflowPassAnswer>;
  expectNoEarlyLifetimes(): void;
  ops(runId: string): Op[];
  pendingIds(partition: number): Promise<string[]>;
  expectSettled(entries: OutflowEntry[]): Promise<void>;
  expectListed(entry: OutflowEntry): Promise<void>;
  expectArchived(runId: string): Promise<void>;
};

async function harness(
  { uri17, prisma17, redis }: { uri17: string; prisma17: RunOpsPrismaClient; redis: RedisClient },
  { overlapMs = 60_000 }: { overlapMs?: number } = {}
) {
  await createArchiveStandIn(uri17);
  const stream = new OutflowStream(redis);
  const holds = new Map<string, Hold>();
  const early = new Set<string>();
  const upserts: ArchiveUpsertInput[][] = [];
  const overlapRequests: { runId: string; changeSequence: bigint; entryId: string }[] = [];

  const h: Harness = {
    stream,
    holds,
    upserts,
    overlapRequests,
    upsert: archiveStandInUpsert,
    readHold: async (runId: string): Promise<Hold> => holds.get(runId) ?? "missing",
    records: undefined as unknown as OutflowRunRecordStandIn,
    writer: undefined as unknown as OutflowArchiveWriter,
    // The early-lifetime check: every run it lists is kept and asserted absent at the end.
    async check(records: OutflowRunRecordStandIn = h.records): Promise<void> {
      const listed = await records.findEarlyLifetimes(
        async (runId) => (await readArchiveRow(prisma17, runId))?.changeSequence,
        (runId) => h.readHold(runId)
      );
      for (const runId of listed) early.add(runId);
    },
    makeRecords(ms: number): OutflowRunRecordStandIn {
      const records = createOutflowRunRecordStandIn(redis, { overlapMs: ms });
      records.hooks = {
        before: async (op, runId) => h.before?.(op, runId),
        after: async (op, runId) => {
          await h.after?.(op, runId);
          await h.check(records);
        },
      };
      return records;
    },
    async newRun(data: Partial<RunData> = {}): Promise<TaskRun> {
      const run = await createRecord(prisma17, data);
      await h.records.complete(run);
      await h.records.addEntries(run.id);
      return run;
    },
    async claim(runIds: string[]): Promise<OutflowEntry[]> {
      const claimed: OutflowEntry[] = [];
      for (const partition of new Set(runIds.map(runToPartition))) {
        await stream.ensureGroup(partition);
        claimed.push(...(await stream.claim(partition, "c1", 1000)).entries);
      }
      return claimed.filter((entry) => runIds.includes(entry.runId));
    },
    async pass(
      set: OutflowSet,
      records: OutflowRunRecordStandIn = h.records
    ): Promise<OutflowPassAnswer> {
      const counted: ActiveRunOutflowStore = {
        readRunsForOutflow: (runIds) => records.readRunsForOutflow(runIds),
        removeEntries: (runId) => records.removeEntries(runId),
        startOverlap: (request) => {
          overlapRequests.push(request);
          return records.startOverlap(request);
        },
      };
      const answer = await runOutflowPass(
        {
          stream,
          records: counted,
          writer: h.writer,
          logger: h.logger,
          metrics: h.metrics,
          readRunWaitpoint: async (runId) => {
            const hold = await h.readHold(runId);
            await h.check(records);
            return hold;
          },
        },
        set
      );
      await h.check(records);
      return answer;
    },
    expectNoEarlyLifetimes(): void {
      expect([...early]).toEqual([]);
    },
    ops(runId: string): Op[] {
      return h.records.calls.filter((call) => call.runId === runId).map((call) => call.op);
    },
    async pendingIds(partition: number): Promise<string[]> {
      const rows = (await redis.xpending(
        outflowStreamKey(partition),
        "outflow",
        "-",
        "+",
        2000
      )) as Array<[string]> | null;
      return (rows ?? []).map((row) => row[0]);
    },
    async expectSettled(entries: OutflowEntry[]): Promise<void> {
      for (const entry of entries) {
        expect(await redis.exists(outflowMarkKey(entry.runId)), entry.runId).toBe(0);
        const key = outflowStreamKey(entry.partition);
        expect(await redis.xrange(key, entry.entryId, entry.entryId)).toEqual([]);
        expect(await h.pendingIds(entry.partition)).not.toContain(entry.entryId);
      }
    },
    async expectListed(entry: OutflowEntry): Promise<void> {
      expect(await redis.get(outflowMarkKey(entry.runId)), entry.runId).toBe(entry.entryId);
      const key = outflowStreamKey(entry.partition);
      expect(await redis.xrange(key, entry.entryId, entry.entryId)).toHaveLength(1);
      expect(await h.pendingIds(entry.partition)).toContain(entry.entryId);
      expect(await redis.pttl(standInRunKey(entry.runId))).toBe(-1);
    },
    async expectArchived(runId: string): Promise<void> {
      const current = await h.records.current(runId);
      const archived = await readArchiveRow(prisma17, runId);
      expect(archived?.run, runId).toEqual(current?.run);
      expect(archived?.changeSequence).toBe(current?.changeSequence);
    },
  };
  h.records = h.makeRecords(overlapMs);
  h.writer = makeWriter(uri17, (session, inputs) => {
    upserts.push(inputs);
    return h.upsert(session, inputs);
  });
  return h;
}

// Every single-node case: a pass finds runs only through the stream, never by SCAN or KEYS.
async function withRedis(redisOptions: RedisOptions, body: (redis: RedisClient) => Promise<void>) {
  const redis = createRedisClient(redisOptions, { onError: () => {} });
  try {
    const before = await commandCalls(redis);
    await body(redis);
    const after = await commandCalls(redis);
    expect(callsBetween(before, after, "scan")).toBe(0);
    expect(callsBetween(before, after, "keys")).toBe(0);
  } finally {
    await redis.quit();
  }
}

/** Each run's outcome kinds, in the order of its entries in the set. */
function outcomesByRun(answer: OutflowPassAnswer) {
  if (answer.kind !== "done") throw new Error(`pass answered ${answer.kind}`);
  const byRun: Record<string, string[]> = {};
  for (const { entry, outcome } of answer.outcomes) {
    (byRun[entry.runId] ??= []).push(outcome.kind);
  }
  return byRun;
}

function doneOf(answer: OutflowPassAnswer) {
  if (answer.kind !== "done") throw new Error(`pass answered ${answer.kind}`);
  return answer;
}

const elapsed = (ms: number) => {
  const from = performance.now();
  return async () => performance.now() - from >= ms;
};

async function until(check: () => Promise<boolean>, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const OUTFLOW_METRIC_NAMES = [
  "outflow_confirms_total",
  "outflow_copies_total",
  "outflow_entries_listed",
  "outflow_errors_total",
  "outflow_lag_seconds",
  "outflow_oldest_entry_age_seconds",
  "outflow_overlap_refused_total",
  "outflow_rows_refused_total",
];

// The registry holds exactly the outflow's series, labelled by nothing but reason, kind and le.
async function expectOnlyOutflowLabels(register: Registry) {
  const metrics = await register.getMetricsAsJSON();
  expect(metrics.map((metric) => metric.name).sort()).toEqual(OUTFLOW_METRIC_NAMES);
  for (const metric of metrics) {
    for (const series of metric.values) {
      for (const label of Object.keys(series.labels)) {
        expect(["reason", "kind", "le"], `${metric.name} label ${label}`).toContain(label);
      }
    }
  }
}

// The deps the harness's pass builds, with a step hook and a logger, passed to the pass directly.
async function passWithHook(
  h: Harness,
  set: OutflowSet,
  onStep: NonNullable<OutflowPassDeps["onStep"]>,
  logger?: Logger
): Promise<OutflowPassAnswer> {
  const answer = await runOutflowPass(
    {
      stream: h.stream,
      records: h.records,
      writer: h.writer,
      logger,
      onStep,
      readRunWaitpoint: async (runId) => {
        const hold = await h.readHold(runId);
        await h.check();
        return hold;
      },
    },
    set
  );
  await h.check();
  return answer;
}

describe("outflow pass", () => {
  // Catches: a moved run left marked or listed, a field copied wrong, or the overlap asked for before
  // the run's entries are removed.
  heteroRunOpsWithRedisTest(
    "moves a set: archived as recorded, mark and entry gone, entries removed first",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        await dropRunForeignKeys(prisma17);
        const h = await harness({ uri17, prisma17, redis });
        try {
          const runs = [await h.newRun(everyFieldData()), await h.newRun(), await h.newRun()];
          for (const run of runs) expect((await h.records.current(run.id))?.run).toEqual(run);
          const entries = await h.claim(runs.map((run) => run.id));
          expect(entries).toHaveLength(3);

          const answer = doneOf(await h.pass({ copy: entries, overlapOnly: [] }));
          expect(answer.outcomes).toEqual(
            entries.map((entry) => ({ entry, outcome: { kind: "moved" } }))
          );
          expect(answer.next).toEqual({ copy: [], overlapOnly: [] });
          for (const run of runs) {
            await h.expectArchived(run.id);
            expect((await readArchiveRow(prisma17, run.id))?.run).toEqual(run);
            expect(await redis.exists(...standInEntryKeys(run.id))).toBe(0);
            expect(await redis.pttl(standInRunKey(run.id))).toBeGreaterThan(0);
            expect(h.ops(run.id)).toEqual(["read", "removeEntries", "startOverlap"]);
          }
          await h.expectSettled(entries);
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );

  // Catches: the early-lifetime check reading a run's lifetime and its sequence apart, so a change
  // between the two reads lists a run whose lifetime was never early.
  redisTest(
    "the early-lifetime check reads a run's lifetime and sequence together",
    async ({ redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        // Runs `between` once, right after the stand-in's next PTTL or EVAL answers.
        let between: (() => Promise<void>) | undefined;
        const watched = new Proxy(redis, {
          get(target, prop) {
            const value = Reflect.get(target, prop, target);
            if (typeof value !== "function") return value;
            if (prop !== "pttl" && prop !== "eval") return value.bind(target);
            return async (...args: unknown[]) => {
              const answer = await value.apply(target, args);
              const step = between;
              between = undefined;
              await step?.();
              return answer;
            };
          },
        });
        const records = createOutflowRunRecordStandIn(watched, { overlapMs: 60_000 });
        const run = { id: `run_${randomBytes(10).toString("hex")}`, organizationId: "org_check" };
        await records.complete(run as TaskRun);
        // Moved at sequence 1: the archive holds 1 and the hash has its lifetime.
        await redis.pexpire(standInRunKey(run.id), 60_000);
        between = async () => {
          await records.change(run.id, { runTags: ["changed"] });
        };
        const listed = await records.findEarlyLifetimes(
          async () => 1n,
          async () => "completed"
        );
        expect(between).toBeUndefined();
        expect((await records.current(run.id))?.changeSequence).toBe(2n);
        expect(listed).toEqual([]);
      });
    }
  );

  // Catches: a run given a lifetime, or its entries removed, while a parent may still wait on it.
  heteroRunOpsWithRedisTest(
    "holds a run whose own waitpoint is pending until it is completed",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        try {
          const pending = await h.newRun();
          const missing = await h.newRun();
          const completed = await h.newRun();
          h.holds.set(pending.id, "pending");
          h.holds.set(completed.id, "completed");
          const entries = await h.claim([pending.id, missing.id, completed.id]);
          const pendingEntry = entries.find((entry) => entry.runId === pending.id)!;

          const first = await h.pass({ copy: entries, overlapOnly: [] });
          expect(outcomesByRun(first)).toEqual({
            [pending.id]: ["waiting"],
            [missing.id]: ["moved"],
            [completed.id]: ["moved"],
          });
          expect(doneOf(first).next).toEqual({ copy: [], overlapOnly: [] });
          expect(h.ops(pending.id)).toEqual(["read"]);
          await h.expectListed(pendingEntry);
          expect(await redis.exists(...standInEntryKeys(pending.id))).toBe(4);
          await h.expectSettled(entries.filter((entry) => entry !== pendingEntry));

          h.holds.set(pending.id, "completed");
          const second = await h.pass({ copy: [pendingEntry], overlapOnly: [] });
          expect(outcomesByRun(second)).toEqual({ [pending.id]: ["moved"] });
          await h.expectSettled([pendingEntry]);
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );

  // Catches: an overlap asked for at the sequence sent rather than the one the archive returned.
  heteroRunOpsWithRedisTest(
    "asks for the overlap at the sequence the archive returned",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        const otherProcess = makeWriter(uri17);
        try {
          // A second process changes the run and copies its newer state before this upsert runs.
          h.upsert = async (session, inputs) => {
            for (const input of inputs) {
              const changeSequence = await h.records.change(input.row.id, { runTags: ["newer"] });
              const newer = (await h.records.current(input.row.id))!;
              await otherProcess.write([{ row: toArchiveRow(newer.run), changeSequence }]);
            }
            return archiveStandInUpsert(session, inputs);
          };

          const ahead = await h.newRun();
          const [aheadEntry] = await h.claim([ahead.id]);
          const first = doneOf(await h.pass({ copy: [aheadEntry!], overlapOnly: [] }));
          expect(first.outcomes).toEqual([{ entry: aheadEntry, outcome: { kind: "moved" } }]);
          expect(h.upserts[0]!.map((input) => input.changeSequence)).toEqual([1n]);
          expect(h.overlapRequests).toEqual([
            { runId: ahead.id, changeSequence: 2n, entryId: aheadEntry!.entryId },
          ]);
          await h.expectArchived(ahead.id);

          const changedAgain = await h.newRun();
          h.before = async (op, runId) => {
            if (op === "startOverlap" && runId === changedAgain.id) {
              expect(await h.records.change(runId, { runTags: ["newest"] })).toBe(3n);
            }
          };
          const [againEntry] = await h.claim([changedAgain.id]);
          const second = doneOf(await h.pass({ copy: [againEntry!], overlapOnly: [] }));
          expect(second.outcomes).toEqual([{ entry: againEntry, outcome: { kind: "copyAgain" } }]);
          expect(second.next).toEqual({ copy: [againEntry], overlapOnly: [] });
          expect(h.overlapRequests[h.overlapRequests.length - 1]).toMatchObject({
            changeSequence: 2n,
          });
          expect(await redis.pttl(standInRunKey(changedAgain.id))).toBe(-1);
          h.expectNoEarlyLifetimes();
        } finally {
          await otherProcess.close();
          await h.writer.close();
        }
      });
    }
  );

  // Catches: an overlap started over a change the archive does not hold, or a changed run left to wait
  // for a reclaim instead of being copied again in the next set.
  heteroRunOpsWithRedisTest(
    "a change before the overlap is copied again before the overlap starts",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        try {
          const patches = new Map<string, (run: TaskRun) => Partial<TaskRun>>();
          for (const [index, patch] of CHANGE_KINDS.entries()) {
            patches.set((await h.newRun(changeable(index))).id, patch);
          }
          const ids = [...patches.keys()];
          h.before = async (op, runId) => {
            if (op !== "startOverlap") return;
            const current = (await h.records.current(runId))!;
            expect(await h.records.change(runId, patches.get(runId)!(current.run))).toBe(2n);
          };
          const entries = await h.claim(ids);
          const first = doneOf(await h.pass({ copy: entries, overlapOnly: [] }));
          expect(first.outcomes).toEqual(
            entries.map((entry) => ({ entry, outcome: { kind: "copyAgain" } }))
          );
          expect(first.next.copy).toHaveLength(entries.length);
          expect(first.next).toEqual({ copy: expect.arrayContaining(entries), overlapOnly: [] });
          for (const id of ids) expect(await redis.pttl(standInRunKey(id))).toBe(-1);

          let checked = 0;
          h.before = async (op, runId) => {
            if (op !== "startOverlap") return;
            await h.expectArchived(runId);
            expect((await h.records.current(runId))?.changeSequence).toBe(2n);
            checked++;
          };
          const second = doneOf(await h.pass(first.next));
          expect(second.outcomes).toEqual(
            entries.map((entry) => ({ entry, outcome: { kind: "moved" } }))
          );
          expect(checked).toBe(ids.length);
          for (const id of ids) await h.expectArchived(id);
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );

  // Catches: a change during the overlap that does not cancel the lifetime or list the run again, so
  // the copy expires holding a change the archive does not have.
  heteroRunOpsWithRedisTest(
    "a change during the overlap cancels it, and after expiry the archive holds the last state",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis }, { overlapMs: 60_000 });
        try {
          const ids: string[] = [];
          for (const [index] of CHANGE_KINDS.entries())
            ids.push((await h.newRun(changeable(index))).id);
          const first = await h.pass({ copy: await h.claim(ids), overlapOnly: [] });
          expect(Object.values(outcomesByRun(first)).flat()).toEqual(ids.map(() => "moved"));

          const last = new Map<string, TaskRun>();
          for (const [index, id] of ids.entries()) {
            expect(await redis.pttl(standInRunKey(id))).toBeGreaterThan(0);
            const current = (await h.records.current(id))!;
            expect(await h.records.change(id, CHANGE_KINDS[index]!(current.run))).toBe(2n);
            expect(await redis.pttl(standInRunKey(id))).toBe(-1);
            const listed = (await redis.xrange(
              outflowStreamKey(runToPartition(id)),
              "-",
              "+"
            )) as Array<[string, string[]]>;
            const forRun = listed.filter(([, fields]) => fields[1] === id);
            expect(forRun).toHaveLength(1);
            expect(await redis.get(outflowMarkKey(id))).toBe(forRun[0]![0]);
            last.set(id, (await h.records.current(id))!.run);
            await h.check();
          }

          // The same runs, served by a record whose overlap is short: its state is all in Redis.
          const shortLived = h.makeRecords(300);
          h.before = async (op, runId) => {
            if (op === "startOverlap") await h.expectArchived(runId);
          };
          const reclaimed = await h.claim(ids);
          expect(reclaimed).toHaveLength(ids.length);
          const final = await h.pass({ copy: reclaimed, overlapOnly: [] }, shortLived);
          expect(Object.values(outcomesByRun(final)).flat()).toEqual(ids.map(() => "moved"));
          await h.expectSettled(reclaimed);

          await until(async () => (await redis.exists(...ids.map(standInRunKey))) === 0, 20_000);
          for (const id of ids) {
            const archived = await readArchiveRow(prisma17, id);
            expect(archived?.run).toEqual(last.get(id));
            expect(archived?.changeSequence).toBe(2n);
          }
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );

  // Catches: an overlap started while the ClickHouse feed still has the run's change, or a run with a
  // pending change copied again instead of only asking for the overlap again.
  heteroRunOpsWithRedisTest(
    "a pending change repeats only the overlap request until it clears",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        try {
          const run = await h.newRun();
          await h.records.setPendingChange(run.id, true);
          const [entry] = await h.claim([run.id]);

          const first = doneOf(await h.pass({ copy: [entry!], overlapOnly: [] }));
          expect(first.outcomes).toEqual([
            { entry, outcome: { kind: "overlapAgain", changeSequence: 1n } },
          ]);
          expect(first.next).toEqual({ copy: [], overlapOnly: [{ entry, changeSequence: 1n }] });
          await h.expectListed(entry!);

          const upserts = h.upserts.length;
          const calls = h.records.calls.length;
          const second = doneOf(await h.pass(first.next));
          expect(second.outcomes).toEqual([
            { entry, outcome: { kind: "overlapAgain", changeSequence: 1n } },
          ]);
          expect(h.upserts.length).toBe(upserts);
          expect(h.records.calls.slice(calls).map((call) => call.op)).toEqual(["startOverlap"]);

          await h.records.setPendingChange(run.id, false);
          const third = doneOf(await h.pass(second.next));
          expect(third.outcomes).toEqual([{ entry, outcome: { kind: "moved" } }]);
          expect(h.upserts.length).toBe(upserts);
          await h.expectSettled([entry!]);
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );

  // Catches: a run that is not held left listed or copied from nothing, a run's stray entry left
  // behind, or a stray settled so that a change made since the overlap started is lost.
  heteroRunOpsWithRedisTest(
    "settles runs not held, and asks for the overlap once per entry of a run",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        try {
          const atRead = await h.newRun();
          const atRemove = await h.newRun();
          const atOverlap = await h.newRun();
          const duplicated = await h.newRun();
          const raced = await h.newRun();
          // A stopped script's stray entry, after the one the completion listed (the mark names that).
          for (const run of [duplicated, raced]) {
            const key = outflowStreamKey(runToPartition(run.id));
            await redis.xadd(key, "*", "runId", run.id, "organizationId", "org_archive");
          }
          await h.records.drop(atRead.id);
          let racedOverlaps = 0;
          h.before = async (op, runId) => {
            if (op === "removeEntries" && runId === atRemove.id) await h.records.drop(runId);
            if (op === "startOverlap" && runId === atOverlap.id) await h.records.drop(runId);
          };
          h.after = async (op, runId) => {
            if (op === "startOverlap" && runId === raced.id && racedOverlaps++ === 0) {
              await h.records.change(runId, { runTags: ["late"] });
            }
          };

          const ids = [atRead, atRemove, atOverlap, duplicated, raced].map((run) => run.id);
          const entries = await h.claim(ids);
          expect(entries).toHaveLength(7);
          const racedEntries = entries.filter((entry) => entry.runId === raced.id);
          expect(await redis.get(outflowMarkKey(raced.id))).toBe(racedEntries[0]!.entryId);

          const answer = doneOf(await h.pass({ copy: entries, overlapOnly: [] }));
          expect(outcomesByRun(answer)).toEqual({
            [atRead.id]: ["notHeld"],
            [atRemove.id]: ["notHeld"],
            [atOverlap.id]: ["notHeld"],
            [duplicated.id]: ["moved", "moved"],
            [raced.id]: ["moved", "copyAgain"],
          });
          expect(h.ops(atRead.id)).toEqual(["read"]);
          expect(await readArchiveRow(prisma17, atRead.id)).toBeUndefined();
          expect(h.upserts.flat().map((input) => input.row.id)).not.toContain(atRead.id);
          expect(h.ops(duplicated.id)).toEqual([
            "read",
            "removeEntries",
            "startOverlap",
            "startOverlap",
          ]);
          expect(h.upserts.flat().filter((input) => input.row.id === duplicated.id)).toHaveLength(
            1
          );
          await h.expectSettled(entries.filter((entry) => entry.runId !== raced.id));

          // The change after the first overlap keeps its listing: the stray is copied again.
          expect(answer.next).toEqual({ copy: [racedEntries[1]], overlapOnly: [] });
          const relisted = await redis.get(outflowMarkKey(raced.id));
          const racedStream = outflowStreamKey(runToPartition(raced.id));
          expect(await redis.xrange(racedStream, relisted!, relisted!)).toHaveLength(1);
          expect(await redis.pttl(standInRunKey(raced.id))).toBe(-1);

          const again = doneOf(await h.pass(answer.next));
          expect(outcomesByRun(again)).toEqual({ [raced.id]: ["moved"] });
          expect(await redis.exists(outflowMarkKey(raced.id))).toBe(0);
          for (const id of [racedEntries[1]!.entryId, relisted!]) {
            expect(await redis.xrange(racedStream, id, id)).toEqual([]);
          }
          await h.expectArchived(raced.id);
          expect((await readArchiveRow(prisma17, raced.id))?.changeSequence).toBe(2n);
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );

  // Catches: a refused or behind run given a lifetime, a failed call that goes on to any overlap, or
  // one run's failed step stopping the others.
  heteroRunOpsWithRedisTest(
    "refused, behind, a failed call and a rejected step",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        try {
          const refused = await h.newRun({ taskIdentifier: ARCHIVE_STAND_IN_REFUSED_TASK });
          const behind = await h.newRun();
          const plain = [await h.newRun(), await h.newRun()];
          h.upsert = async (session, inputs) => {
            const answers = await archiveStandInUpsert(session, inputs);
            if (answers.has(behind.id))
              answers.set(behind.id, { kind: "held", changeSequence: 0n });
            return answers;
          };
          const waitpointReads: string[] = [];
          const readHold = h.readHold;
          h.readHold = async (runId) => {
            waitpointReads.push(runId);
            return readHold(runId);
          };
          const entries = await h.claim([refused.id, behind.id, ...plain.map((run) => run.id)]);
          const answer = doneOf(await h.pass({ copy: entries, overlapOnly: [] }));
          const outcome = (runId: string) =>
            answer.outcomes.find((item) => item.entry.runId === runId)?.outcome;
          expect(outcome(refused.id)).toEqual({
            kind: "refused",
            reason: expect.stringMatching(/23514/),
          });
          expect(outcome(behind.id)).toEqual({ kind: "behind", changeSequence: 0n });
          for (const run of plain) expect(outcome(run.id)).toEqual({ kind: "moved" });
          expect(answer.next).toEqual({ copy: [], overlapOnly: [] });
          for (const run of [refused, behind]) {
            expect(h.ops(run.id)).toEqual(["read"]);
            expect(waitpointReads).not.toContain(run.id);
            await h.expectListed(entries.find((entry) => entry.runId === run.id)!);
          }

          const copied = [await h.newRun(), await h.newRun()];
          const overlapping = await h.newRun();
          const claimed = await h.claim([...copied, overlapping].map((run) => run.id));
          h.upsert = async () => {
            throw new Error("archive unavailable");
          };
          const set: OutflowSet = {
            copy: claimed.filter((entry) => entry.runId !== overlapping.id),
            overlapOnly: [
              {
                entry: claimed.find((entry) => entry.runId === overlapping.id)!,
                changeSequence: 1n,
              },
            ],
          };
          const failed = await h.pass(set);
          expect(failed.kind).toBe("failed");
          expect(failed.kind === "failed" && failed.set).toBe(set);
          expect(failed.kind === "failed" && String(failed.error)).toMatch(/archive unavailable/);
          for (const run of [...copied, overlapping]) {
            expect(h.ops(run.id).filter((op) => op !== "read")).toEqual([]);
          }
          for (const entry of claimed) await h.expectListed(entry);

          h.upsert = archiveStandInUpsert;
          const rejected = await h.newRun();
          const others = [await h.newRun(), await h.newRun()];
          h.readHold = async (runId) => {
            if (runId === rejected.id) throw new Error("waitpoint store unavailable");
            return "missing";
          };
          const third = await h.claim([rejected, ...others].map((run) => run.id));
          const result = doneOf(await h.pass({ copy: third, overlapOnly: [] }));
          const rejectedOutcome = result.outcomes.find((item) => item.entry.runId === rejected.id);
          expect(rejectedOutcome?.outcome).toMatchObject({ kind: "error" });
          for (const run of others) {
            expect(result.outcomes.find((item) => item.entry.runId === run.id)?.outcome).toEqual({
              kind: "moved",
            });
          }
          expect(result.next).toEqual({ copy: [], overlapOnly: [] });
          await h.expectListed(rejectedOutcome!.entry);
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );
  // Catches: a dependency's rejection, or a read that leaves a run out, taken as an answer or failing
  // the whole pass, an error left unlogged, or overlap-only runs not started when no copy run is held.
  heteroRunOpsWithRedisTest(
    "a dependency's rejection or gap answers error for that run only",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        const warned: Array<Record<string, unknown> | undefined> = [];
        h.logger = new (class extends Logger {
          override warn(message: string, ...args: Array<Record<string, unknown> | undefined>) {
            warned.push(args[0]);
          }
        })("OutflowPassTest", "warn");
        const records = h.records;
        const read = records.readRunsForOutflow.bind(records);
        const remove = records.removeEntries.bind(records);
        const overlap = records.startOverlap.bind(records);
        const settle = h.stream.clearAndSettle.bind(h.stream);
        // An overlap-only entry: its copy is already in the archive at its sequence.
        // Its claim takes every new entry of its partition: make it before the runs claimed next.
        const overlapOnly = async () => {
          const run = await h.newRun();
          await h.writer.write([{ row: toArchiveRow(run), changeSequence: 1n }]);
          const [entry] = await h.claim([run.id]);
          return { entry: entry!, changeSequence: 1n };
        };
        const outcomeOf = (answer: OutflowPassAnswer, runId: string) =>
          doneOf(answer).outcomes.find((item) => item.entry.runId === runId)?.outcome;
        try {
          // The record read rejects: every copy run errors, no archive call, the overlap-only run moves.
          const o1 = await overlapOnly();
          const unread = [await h.newRun(), await h.newRun()];
          const unreadEntries = await h.claim(unread.map((run) => run.id));
          records.readRunsForOutflow = async () => {
            throw new Error("record store unavailable");
          };
          const upserts = h.upserts.length;
          const first = await h.pass({ copy: unreadEntries, overlapOnly: [o1] });
          records.readRunsForOutflow = read;
          for (const run of unread)
            expect(outcomeOf(first, run.id)).toMatchObject({ kind: "error" });
          expect(outcomeOf(first, o1.entry.runId)).toEqual({ kind: "moved" });
          expect(h.upserts.length).toBe(upserts);
          for (const entry of unreadEntries) await h.expectListed(entry);

          // No copy run is held (one not held, one left out of the read): the overlap-only run still
          // starts, and the run left out errors.
          const o2 = await overlapOnly();
          const gone = await h.newRun();
          const leftOut = await h.newRun();
          await h.records.drop(gone.id);
          records.readRunsForOutflow = async (runIds) => {
            const reads = await read(runIds);
            reads.delete(leftOut.id);
            return reads;
          };
          const second = await h.pass({
            copy: await h.claim([gone.id, leftOut.id]),
            overlapOnly: [o2],
          });
          records.readRunsForOutflow = read;
          expect(outcomeOf(second, gone.id)).toEqual({ kind: "notHeld" });
          expect(outcomeOf(second, leftOut.id)).toMatchObject({ kind: "error" });
          expect(outcomeOf(second, o2.entry.runId)).toEqual({ kind: "moved" });

          // A rejected settle, remove-entries or overlap call errors that run; the plain run moves.
          const unsettled = await h.newRun();
          const unremoved = await h.newRun();
          const unstarted = await h.newRun();
          const plain = await h.newRun();
          await h.records.drop(unsettled.id);
          h.stream.clearAndSettle = async (entry) => {
            if (entry.runId === unsettled.id) throw new Error("settle failed");
            return settle(entry);
          };
          records.removeEntries = async (runId) => {
            if (runId === unremoved.id) throw new Error("remove failed");
            return remove(runId);
          };
          records.startOverlap = async (request) => {
            if (request.runId === unstarted.id) throw new Error("overlap failed");
            return overlap(request);
          };
          const thirdEntries = await h.claim(
            [unsettled, unremoved, unstarted, plain].map((run) => run.id)
          );
          const third = await h.pass({ copy: thirdEntries, overlapOnly: [] });
          for (const run of [unsettled, unremoved, unstarted]) {
            expect(outcomeOf(third, run.id), run.id).toMatchObject({ kind: "error" });
          }
          expect(outcomeOf(third, plain.id)).toEqual({ kind: "moved" });
          expect(doneOf(third).next).toEqual({ copy: [], overlapOnly: [] });
          for (const run of [unremoved, unstarted]) {
            await h.expectListed(thirdEntries.find((entry) => entry.runId === run.id)!);
          }
          expect(await redis.exists(outflowMarkKey(unsettled.id))).toBe(1);

          const errored = [
            ...unreadEntries,
            ...thirdEntries.filter((entry) => entry.runId !== plain.id),
          ];
          const leftOutEntry = doneOf(second).outcomes.find(
            (item) => item.entry.runId === leftOut.id
          )!;
          expect(warned).toEqual(
            expect.arrayContaining(
              [...errored, leftOutEntry.entry].map((entry) =>
                expect.objectContaining({ runId: entry.runId, entryId: entry.entryId })
              )
            )
          );
          expect(warned).toHaveLength(errored.length + 1);
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );

  // Catches: a copy run's overlap-only entry asked at its own sequence, the runs of a set stepped one
  // after another, or the overlap checking the pending change before the sequence.
  heteroRunOpsWithRedisTest(
    "joins a copy run's entries, steps runs at once, and checks the sequence first",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        try {
          const joined = await h.newRun();
          const key = outflowStreamKey(runToPartition(joined.id));
          await redis.xadd(key, "*", "runId", joined.id, "organizationId", "org_archive");
          const [marked, stray] = await h.claim([joined.id]);
          const first = doneOf(
            await h.pass({ copy: [marked!], overlapOnly: [{ entry: stray!, changeSequence: 5n }] })
          );
          expect(first.outcomes).toEqual([
            { entry: marked, outcome: { kind: "moved" } },
            { entry: stray, outcome: { kind: "moved" } },
          ]);
          expect(h.overlapRequests.map((request) => request.changeSequence)).toEqual([1n, 1n]);
          expect(h.ops(joined.id)).toEqual([
            "read",
            "removeEntries",
            "startOverlap",
            "startOverlap",
          ]);
          await h.expectSettled([marked!, stray!]);

          const a = await h.newRun();
          const b = await h.newRun();
          const checked = await h.newRun();
          await h.records.setPendingChange(checked.id, true);
          // Each of a and b waits in its remove-entries step until the other's has begun.
          const begun = new Set<string>();
          h.before = async (op, runId) => {
            if (op === "removeEntries" && (runId === a.id || runId === b.id)) {
              begun.add(runId);
              await until(async () => begun.has(runId === a.id ? b.id : a.id), 5_000);
            }
            if (op === "startOverlap" && runId === checked.id) {
              await h.records.change(runId, { runTags: ["changed"] });
            }
          };
          const second = await h.pass({
            copy: await h.claim([a.id, b.id, checked.id]),
            overlapOnly: [],
          });
          expect(outcomesByRun(second)).toEqual({
            [a.id]: ["moved"],
            [b.id]: ["moved"],
            [checked.id]: ["copyAgain"],
          });
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );
  // Catches: a step reported before the work it names is done, reported for a run the pass did not
  // reach, or missing at a point where a crash test stops a process.
  heteroRunOpsWithRedisTest(
    "reports each step through onStep, after the work it names",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        try {
          const plain = [await h.newRun(), await h.newRun()];
          const dropped = await h.newRun();
          const pending = await h.newRun();
          await h.records.drop(dropped.id);
          await h.records.setPendingChange(pending.id, true);
          const entries = await h.claim([...plain, dropped, pending].map((run) => run.id));
          expect(entries).toHaveLength(4);
          const order = entries.map((entry) => entry.runId);
          const held = order.filter((runId) => runId !== dropped.id);

          // Each call with what was done when it came: the archive's sequence for each run, and
          // the stand-in's operations on it.
          const steps: { step: OutflowStep; runIds: string[]; archived: unknown[]; ops: Op[][] }[] =
            [];
          const onStep = async (step: OutflowStep, runIds: string[]) => {
            steps.push({
              step,
              runIds,
              archived: await Promise.all(
                runIds.map(async (runId) => (await readArchiveRow(prisma17, runId))?.changeSequence)
              ),
              ops: runIds.map((runId) => h.ops(runId)),
            });
          };
          const answer = await passWithHook(h, { copy: entries, overlapOnly: [] }, onStep);

          expect(steps.slice(0, 2)).toEqual([
            {
              step: "read",
              runIds: order,
              archived: order.map(() => undefined),
              ops: order.map(() => ["read"]),
            },
            {
              step: "committed",
              runIds: held,
              archived: held.map(() => 1n),
              ops: held.map(() => ["read"]),
            },
          ]);
          const perRun = steps.slice(2);
          expect(perRun).toHaveLength(2 * held.length);
          for (const runId of held) {
            expect(perRun.filter((call) => call.runIds[0] === runId)).toEqual([
              {
                step: "entriesRemoved",
                runIds: [runId],
                archived: [1n],
                ops: [["read", "removeEntries"]],
              },
              {
                step: "overlapStarted",
                runIds: [runId],
                archived: [1n],
                ops: [["read", "removeEntries", "startOverlap"]],
              },
            ]);
          }
          expect(steps.some((call) => call.step === "claimed")).toBe(false);
          expect(outcomesByRun(answer)).toEqual({
            [plain[0]!.id]: ["moved"],
            [plain[1]!.id]: ["moved"],
            [dropped.id]: ["notHeld"],
            [pending.id]: ["overlapAgain"],
          });

          steps.length = 0;
          const second = doneOf(await passWithHook(h, doneOf(answer).next, onStep));
          expect(steps.map(({ step, runIds }) => ({ step, runIds }))).toEqual([
            { step: "overlapStarted", runIds: [pending.id] },
          ]);
          expect(outcomesByRun(second)).toEqual({ [pending.id]: ["overlapAgain"] });

          // A run listed twice reports each step once, after its last overlap request; a run gone
          // at remove-entries reports neither.
          const twice = await h.newRun();
          const goneAtRemove = await h.newRun();
          const twiceKey = outflowStreamKey(runToPartition(twice.id));
          await redis.xadd(twiceKey, "*", "runId", twice.id, "organizationId", "org_archive");
          h.before = async (op, runId) => {
            if (op === "removeEntries" && runId === goneAtRemove.id) await h.records.drop(runId);
          };
          const more = await h.claim([twice.id, goneAtRemove.id]);
          expect(more).toHaveLength(3);
          steps.length = 0;
          const third = await passWithHook(h, { copy: more, overlapOnly: [] }, onStep);
          h.before = undefined;
          expect(outcomesByRun(third)).toEqual({
            [twice.id]: ["moved", "moved"],
            [goneAtRemove.id]: ["notHeld"],
          });
          expect(
            steps
              .filter((call) => call.runIds.length === 1)
              .map(({ step, runIds, ops }) => ({ step, runIds, ops }))
          ).toEqual([
            { step: "entriesRemoved", runIds: [twice.id], ops: [["read", "removeEntries"]] },
            {
              step: "overlapStarted",
              runIds: [twice.id],
              ops: [["read", "removeEntries", "startOverlap", "startOverlap"]],
            },
          ]);
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );

  // Catches: a rejected step that rejects the pass, or that lets the pass go on to settle or move a
  // run past the point where a crash test stopped it.
  heteroRunOpsWithRedisTest(
    "a rejected step leaves its runs listed",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        const warned: Array<{ message: string; fields?: Record<string, unknown> }> = [];
        const errored: string[] = [];
        const logger = new (class extends Logger {
          override warn(message: string, ...args: Array<Record<string, unknown> | undefined>) {
            warned.push({ message, fields: args[0] });
          }
          override error(message: string) {
            errored.push(message);
          }
        })("OutflowPassTest", "warn");
        try {
          const atRead = [await h.newRun(), await h.newRun()];
          const readEntries = await h.claim(atRead.map((run) => run.id));
          const readError = new Error("stopped after the read");
          const upserts = h.upserts.length;
          const first = await passWithHook(
            h,
            { copy: readEntries, overlapOnly: [] },
            async (step) => {
              if (step === "read") throw readError;
            },
            logger
          );
          expect(doneOf(first).outcomes).toEqual(
            readEntries.map((entry) => ({ entry, outcome: { kind: "error", error: readError } }))
          );
          expect(warned).toEqual(
            readEntries.map((entry) => ({
              message: "Outflow pass step failed; the entry stays listed",
              fields: { runId: entry.runId, entryId: entry.entryId, error: readError },
            }))
          );
          expect(errored).toEqual([]);
          expect(h.upserts.length).toBe(upserts);
          for (const entry of readEntries) await h.expectListed(entry);

          const atCommit = [await h.newRun(), await h.newRun()];
          const commitEntries = await h.claim(atCommit.map((run) => run.id));
          const commitError = new Error("stopped after the commit");
          const set: OutflowSet = { copy: commitEntries, overlapOnly: [] };
          const second = await passWithHook(
            h,
            set,
            async (step) => {
              if (step === "committed") throw commitError;
            },
            logger
          );
          expect(second).toEqual({ kind: "failed", error: commitError, set });
          expect(second.kind === "failed" && second.set).toBe(set);
          for (const run of atCommit) {
            expect(h.ops(run.id)).toEqual(["read"]);
            await h.expectArchived(run.id);
          }
          for (const entry of commitEntries) await h.expectListed(entry);
          expect(errored).toEqual([]);

          for (const entries of [readEntries, commitEntries]) {
            const answer = doneOf(await h.pass({ copy: entries, overlapOnly: [] }));
            expect(answer.outcomes.map(({ outcome }) => outcome.kind)).toEqual(["moved", "moved"]);
          }
          await h.expectSettled([...readEntries, ...commitEntries]);

          // A failed copy reports no commit.
          const uncopied = [await h.newRun(), await h.newRun()];
          const uncopiedEntries = await h.claim(uncopied.map((run) => run.id));
          const failedSteps: OutflowStep[] = [];
          h.upsert = async () => {
            throw new Error("archive unavailable");
          };
          const failedCopy = await passWithHook(
            h,
            { copy: uncopiedEntries, overlapOnly: [] },
            async (step) => {
              failedSteps.push(step);
            },
            logger
          );
          h.upsert = archiveStandInUpsert;
          expect(failedCopy.kind).toBe("failed");
          expect(failedSteps).toEqual(["read"]);

          // A rejection at the commit starts no overlap-only run.
          const waiting = await h.newRun();
          await h.records.setPendingChange(waiting.id, true);
          const [waitingEntry] = await h.claim([waiting.id]);
          const waited = doneOf(await h.pass({ copy: [waitingEntry!], overlapOnly: [] }));
          expect(waited.next.overlapOnly).toHaveLength(1);
          const beside = [await h.newRun(), await h.newRun()];
          const besideEntries = await h.claim(beside.map((run) => run.id));
          const waitingOps = h.ops(waiting.id).length;
          const rejected = await passWithHook(
            h,
            { copy: besideEntries, overlapOnly: waited.next.overlapOnly },
            async (step) => {
              if (step === "committed") throw commitError;
            },
            logger
          );
          expect(rejected).toMatchObject({ kind: "failed", error: commitError });
          expect(h.ops(waiting.id).slice(waitingOps)).toEqual([]);

          await h.records.setPendingChange(waiting.id, false);
          const last = doneOf(
            await h.pass({
              copy: [...uncopiedEntries, ...besideEntries],
              overlapOnly: waited.next.overlapOnly,
            })
          );
          expect(last.outcomes.map(({ outcome }) => outcome.kind)).toEqual([
            "moved",
            "moved",
            "moved",
            "moved",
            "moved",
          ]);
          await h.expectSettled([...uncopiedEntries, ...besideEntries, waitingEntry!]);
          expect(errored).toEqual([]);
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );
  // Catches: a rejection after the entries are removed that does not answer `error`, that lets the
  // run ask for the overlap, or that reaches another run.
  heteroRunOpsWithRedisTest(
    "a rejection after a run's entries are removed answers error for that run only",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        const warned: Array<{ message: string; fields?: Record<string, unknown> }> = [];
        const errored: string[] = [];
        const logger = new (class extends Logger {
          override warn(message: string, ...args: Array<Record<string, unknown> | undefined>) {
            warned.push({ message, fields: args[0] });
          }
          override error(message: string) {
            errored.push(message);
          }
        })("OutflowPassTest", "warn");
        try {
          const [removed, ...others] = [await h.newRun(), await h.newRun(), await h.newRun()];
          const removedEntries = await h.claim([removed!, ...others].map((run) => run.id));
          expect(removedEntries).toHaveLength(3);
          const removedError = new Error("stopped after removing the entries");
          const first = await passWithHook(
            h,
            { copy: removedEntries, overlapOnly: [] },
            async (step, runIds) => {
              if (step === "entriesRemoved" && runIds[0] === removed!.id) throw removedError;
            },
            logger
          );
          const removedEntry = removedEntries.find((entry) => entry.runId === removed!.id)!;
          expect(doneOf(first).outcomes).toEqual(
            removedEntries.map((entry) => ({
              entry,
              outcome:
                entry.runId === removed!.id
                  ? { kind: "error", error: removedError }
                  : { kind: "moved" },
            }))
          );
          expect(h.ops(removed!.id)).toEqual(["read", "removeEntries"]);
          for (const run of others) {
            expect(h.ops(run.id)).toEqual(["read", "removeEntries", "startOverlap"]);
          }
          expect(warned).toEqual([
            {
              message: "Outflow pass step failed; the entry stays listed",
              fields: { runId: removed!.id, entryId: removedEntry.entryId, error: removedError },
            },
          ]);

          expect(errored).toEqual([]);
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );

  // Catches: a rejection after the overlap that hides the outcomes its overlap requests answered,
  // or that reaches another run.
  heteroRunOpsWithRedisTest(
    "a rejection after a run's overlap keeps the outcomes its overlap requests answered",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        const warned: Array<{ message: string; fields?: Record<string, unknown> }> = [];
        const errored: string[] = [];
        const logger = new (class extends Logger {
          override warn(message: string, ...args: Array<Record<string, unknown> | undefined>) {
            warned.push({ message, fields: args[0] });
          }
          override error(message: string) {
            errored.push(message);
          }
        })("OutflowPassTest", "warn");
        try {
          const [started, beside] = [await h.newRun(), await h.newRun()];
          const pending = await h.newRun();
          await h.records.setPendingChange(pending.id, true);
          const startedEntries = await h.claim([started!, beside!, pending].map((run) => run.id));
          expect(startedEntries).toHaveLength(3);
          const startedError = new Error("stopped after the overlap");
          const second = doneOf(
            await passWithHook(
              h,
              { copy: startedEntries, overlapOnly: [] },
              async (step, runIds) => {
                if (step === "overlapStarted" && [started!.id, pending.id].includes(runIds[0]!)) {
                  throw startedError;
                }
              },
              logger
            )
          );
          expect(outcomesByRun(second)).toEqual({
            [started!.id]: ["moved"],
            [beside!.id]: ["moved"],
            [pending.id]: ["overlapAgain"],
          });
          expect(second.next.overlapOnly.map(({ entry }) => entry.runId)).toEqual([pending.id]);
          for (const run of [started!, beside!, pending]) {
            expect(h.ops(run.id)).toEqual(["read", "removeEntries", "startOverlap"]);
          }
          expect(warned).toEqual([]);
          expect(errored).toEqual([]);
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );
  // Catches: a rejection after an overlap-only run's overlap that rejects the pass, hides the
  // outcome its overlap request answered, or reaches another run.
  heteroRunOpsWithRedisTest(
    "a rejection after an overlap-only run's overlap keeps the outcome its request answered",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        const warned: string[] = [];
        const errored: string[] = [];
        const logger = new (class extends Logger {
          override warn(message: string) {
            warned.push(message);
          }
          override error(message: string) {
            errored.push(message);
          }
        })("OutflowPassTest", "warn");
        try {
          const pending = await h.newRun();
          await h.records.setPendingChange(pending.id, true);
          const [pendingEntry] = await h.claim([pending.id]);
          const first = doneOf(await h.pass({ copy: [pendingEntry!], overlapOnly: [] }));
          expect(first.next.overlapOnly.map(({ entry }) => entry.runId)).toEqual([pending.id]);

          const beside = await h.newRun();
          const besideEntries = await h.claim([beside.id]);
          const pendingOps = h.ops(pending.id).length;
          const startedError = new Error("stopped after the overlap-only run's overlap");
          const second = doneOf(
            await passWithHook(
              h,
              { copy: besideEntries, overlapOnly: first.next.overlapOnly },
              async (step, runIds) => {
                if (step === "overlapStarted" && runIds[0] === pending.id) throw startedError;
              },
              logger
            )
          );
          expect(outcomesByRun(second)).toEqual({
            [beside.id]: ["moved"],
            [pending.id]: ["overlapAgain"],
          });
          expect(second.next.overlapOnly.map(({ entry }) => entry.runId)).toEqual([pending.id]);
          expect(h.ops(pending.id).slice(pendingOps)).toEqual(["startOverlap"]);
          expect(h.ops(beside.id)).toEqual(["read", "removeEntries", "startOverlap"]);
          expect(warned).toEqual([]);
          expect(errored).toEqual([]);
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );

  // Catches: a metric counted from the wrong answer (confirms from the runs sent, a lag from the
  // pass's start, a refusal or error not counted), or a refused row that is not logged.
  heteroRunOpsWithRedisTest(
    "records copies, confirms, lag, refusals and errors, and logs a refused row",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        const warned: Array<{ message: string; fields?: Record<string, unknown> }> = [];
        h.logger = new (class extends Logger {
          override warn(message: string, ...args: Array<Record<string, unknown> | undefined>) {
            warned.push({ message, fields: args[0] });
          }
        })("OutflowPassTest", "warn");
        try {
          const register = new Registry();
          h.metrics = outflowMetrics(register);
          const m = await h.newRun();
          const c = await h.newRun();
          const p = await h.newRun();
          const r = await h.newRun({ taskIdentifier: ARCHIVE_STAND_IN_REFUSED_TASK });
          const b = await h.newRun();
          const x = await h.newRun();
          const listedAt = Date.now();
          await h.records.setPendingChange(p.id, true);
          h.upsert = async (session, inputs) => {
            const answers = await archiveStandInUpsert(session, inputs);
            if (answers.has(b.id)) answers.set(b.id, { kind: "held", changeSequence: 0n });
            return answers;
          };
          h.readHold = async (runId) => {
            if (runId === x.id) throw new Error("waitpoint store unavailable");
            return "missing";
          };
          let changed = false;
          h.before = async (op, runId) => {
            if (op !== "startOverlap" || runId !== c.id || changed) return;
            changed = true;
            await h.records.change(runId, CHANGE_KINDS[0]!((await h.records.current(runId))!.run));
          };
          await until(async () => Date.now() - listedAt >= 300, 2_000);
          const entries = await h.claim([m, c, p, r, b, x].map((run) => run.id));
          expect(entries).toHaveLength(6);

          const answer = await h.pass({ copy: entries, overlapOnly: [] });
          expect(outcomesByRun(answer)).toEqual({
            [m.id]: ["moved"],
            [c.id]: ["copyAgain"],
            [p.id]: ["overlapAgain"],
            [r.id]: ["refused"],
            [b.id]: ["behind"],
            [x.id]: ["error"],
          });
          const value = (name: string, labels?: Record<string, string>) =>
            metricValue(register, name, labels);
          expect(await value("outflow_copies_total")).toBe(6);
          expect(await value("outflow_confirms_total")).toBe(4);
          expect(await value("outflow_overlap_refused_total", { reason: "changed" })).toBe(1);
          expect(await value("outflow_overlap_refused_total", { reason: "pending" })).toBe(1);
          expect(await value("outflow_rows_refused_total")).toBe(1);
          expect(await value("outflow_errors_total", { kind: "behind" })).toBe(1);
          expect(await value("outflow_errors_total", { kind: "run" })).toBe(1);
          expect(await value("outflow_errors_total", { kind: "archive" })).toBeUndefined();
          expect(await value("outflow_lag_seconds_count")).toBe(4);
          expect(await value("outflow_lag_seconds_bucket", { le: "0.1" })).toBe(0);
          expect(await value("outflow_lag_seconds_bucket", { le: "30" })).toBe(4);
          expect(await value("outflow_lag_seconds_sum")).toBeGreaterThanOrEqual(1.2);
          const refusedEntry = entries.find((entry) => entry.runId === r.id)!;
          expect(
            warned.filter(
              ({ message }) =>
                message === "Outflow archive refused a run's row; the entry stays listed"
            )
          ).toEqual([
            {
              message: "Outflow archive refused a run's row; the entry stays listed",
              fields: {
                runId: r.id,
                entryId: refusedEntry.entryId,
                reason: expect.stringMatching(/23514/),
              },
            },
          ]);
          await expectOnlyOutflowLabels(register);

          const failedRegister = new Registry();
          h.metrics = outflowMetrics(failedRegister);
          const failing = [await h.newRun(), await h.newRun()];
          const failingEntries = await h.claim(failing.map((run) => run.id));
          h.upsert = async () => {
            throw new Error("archive unavailable");
          };
          const failed = await h.pass({ copy: failingEntries, overlapOnly: [] });
          expect(failed.kind).toBe("failed");
          const above: Array<{ name: string; labels: Record<string, unknown> }> = [];
          for (const metric of await failedRegister.getMetricsAsJSON()) {
            for (const series of metric.values) {
              if (series.value > 0) {
                const name = (series as { metricName?: string }).metricName ?? metric.name;
                above.push({ name, labels: { ...series.labels } });
              }
            }
          }
          expect(above).toEqual([{ name: "outflow_errors_total", labels: { kind: "archive" } }]);
          await expectOnlyOutflowLabels(failedRegister);
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );

  // Catches: copies counted from runs not held, a run listed twice timed from its later entry or
  // timed twice, a refused row logged under its later entry or only when metrics are given, and
  // the copies recorded after the commit step or a rejected commit step counted as an archive error.
  heteroRunOpsWithRedisTest(
    "records a run listed twice once, from its first listing, and counts the copy before its commit",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis });
        const warned: Array<{ message: string; fields?: Record<string, unknown> }> = [];
        h.logger = new (class extends Logger {
          override warn(message: string, ...args: Array<Record<string, unknown> | undefined>) {
            warned.push({ message, fields: args[0] });
          }
        })("OutflowPassTest", "warn");
        const refusedWarns = () =>
          warned.filter(
            ({ message }) =>
              message === "Outflow archive refused a run's row; the entry stays listed"
          );
        try {
          const register = new Registry();
          h.metrics = outflowMetrics(register);
          const value = (name: string, labels?: Record<string, string>) =>
            metricValue(register, name, labels);
          const gone = await h.newRun();
          const twice = await h.newRun();
          const refused = await h.newRun({ taskIdentifier: ARCHIVE_STAND_IN_REFUSED_TASK });
          await until(elapsed(1_500), 3_000);
          for (const run of [twice, refused]) {
            const key = outflowStreamKey(runToPartition(run.id));
            await redis.xadd(key, "*", "runId", run.id, "organizationId", "org_archive");
          }
          await h.records.drop(gone.id);
          const entries = await h.claim([gone, twice, refused].map((run) => run.id));
          expect(entries).toHaveLength(5);

          const answer = await h.pass({ copy: entries, overlapOnly: [] });
          expect(outcomesByRun(answer)).toEqual({
            [gone.id]: ["notHeld"],
            [twice.id]: ["moved", "moved"],
            [refused.id]: ["refused", "refused"],
          });
          expect(await value("outflow_copies_total")).toBe(2);
          expect(await value("outflow_confirms_total")).toBe(1);
          expect(await value("outflow_lag_seconds_count")).toBe(1);
          expect(await value("outflow_lag_seconds_bucket", { le: "1" })).toBe(0);
          expect(await value("outflow_lag_seconds_sum")).toBeGreaterThanOrEqual(1.5);
          const refusedEntries = entries.filter((entry) => entry.runId === refused.id);
          expect(refusedWarns()).toEqual([
            {
              message: "Outflow archive refused a run's row; the entry stays listed",
              fields: {
                runId: refused.id,
                entryId: refusedEntries[0]!.entryId,
                reason: expect.stringMatching(/23514/),
              },
            },
          ]);

          h.metrics = undefined;
          const unmeasured = await h.newRun({ taskIdentifier: ARCHIVE_STAND_IN_REFUSED_TASK });
          const [unmeasuredEntry] = await h.claim([unmeasured.id]);
          expect(
            outcomesByRun(await h.pass({ copy: [unmeasuredEntry!], overlapOnly: [] }))
          ).toEqual({ [unmeasured.id]: ["refused"] });
          expect(refusedWarns().map(({ fields }) => fields?.entryId)).toEqual([
            refusedEntries[0]!.entryId,
            unmeasuredEntry!.entryId,
          ]);

          const committedRegister = new Registry();
          const committed = [await h.newRun(), await h.newRun()];
          const committedEntries = await h.claim(committed.map((run) => run.id));
          const failed = await runOutflowPass(
            {
              stream: h.stream,
              records: h.records,
              writer: h.writer,
              readRunWaitpoint: h.readHold,
              metrics: outflowMetrics(committedRegister),
              onStep: async (step) => {
                if (step === "committed") throw new Error("stopped after the commit");
              },
            },
            { copy: committedEntries, overlapOnly: [] }
          );
          expect(failed.kind).toBe("failed");
          expect(await metricValue(committedRegister, "outflow_copies_total")).toBe(2);
          expect(await metricValue(committedRegister, "outflow_confirms_total")).toBe(2);
          expect(
            await metricValue(committedRegister, "outflow_errors_total", { kind: "archive" })
          ).toBeUndefined();
          await expectOnlyOutflowLabels(register);
          await expectOnlyOutflowLabels(committedRegister);
          await h.check();
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      });
    }
  );
});

describe.skipIf(!hasLocalRedisServer() || process.env.RUN_REDIS_CLUSTER_TEST !== "1")(
  "outflow pass on a cluster",
  () => {
    let cluster: LocalRedisCluster;
    let client: Cluster;

    beforeAll(async () => {
      cluster = await startLocalRedisCluster();
      client = createRedisClusterClient({ nodes: cluster.nodes });
      const deadline = Date.now() + 30_000;
      for (;;) {
        try {
          await client.set("{warmup}probe", "1");
          break;
        } catch (error) {
          if (Date.now() > deadline) throw error;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    }, 60_000);

    afterAll(async () => {
      await client?.quit();
      await cluster?.stop();
    });

    // Catches: a script or command of the pass or the stand-in whose keys span more than one slot.
    heteroRunOpsPostgresTest(
      "moves 64 runs spread over many partitions, each step in one slot",
      async ({ uri17, prisma17 }) => {
        const h = await harness({ uri17, prisma17, redis: client });
        try {
          const runs: TaskRun[] = [];
          for (let i = 0; i < 64; i++) runs.push(await h.newRun());
          const ids = runs.map((run) => run.id);
          expect(new Set(ids.map(runToPartition)).size).toBeGreaterThanOrEqual(32);
          const dropped = ids[0]!;
          await h.records.drop(dropped);

          const entries = await h.claim(ids);
          expect(entries).toHaveLength(64);
          const answer = await h.pass({ copy: entries, overlapOnly: [] });
          expect(outcomesByRun(answer)).toEqual(
            Object.fromEntries(ids.map((id) => [id, [id === dropped ? "notHeld" : "moved"]]))
          );
          for (const id of ids.slice(1)) await h.expectArchived(id);
          await h.expectSettled(entries);
          h.expectNoEarlyLifetimes();
        } finally {
          await h.writer.close();
        }
      }
    );
  }
);
