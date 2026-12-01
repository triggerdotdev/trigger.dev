// The outflow worker against stand-ins: the active run record's outflow operations in Redis
// (testFixtures/outflowRunRecordStandIn.ts) and the archive's table and upsert in Postgres
// (testFixtures/archiveStandIn.ts). Each worker has its own Redis client, as each process would.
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
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { Logger } from "@trigger.dev/core/logger";
import type { TaskRun } from "@trigger.dev/database";
import { afterAll, beforeAll, describe, expect } from "vitest";
import type { ArchiveSetUpsert } from "./outflowArchive.js";
import { outflowMarkKey, outflowStreamKey } from "./outflowMark.js";
import type { ActiveRunOutflowStore, OutflowStep } from "./outflowPass.js";
import { OutflowStream } from "./outflowStream.js";
import { OutflowWorker, type OutflowWorkerOptions } from "./outflowWorker.js";
import { PENDING_PARTITION_COUNT, runToPartition } from "./snapshotKeys.js";
import {
  archiveStandInUpsert,
  createArchiveStandIn,
  readArchiveRow,
} from "./testFixtures/archiveStandIn.js";
import {
  createOutflowRunRecordStandIn,
  standInRunKey,
} from "./testFixtures/outflowRunRecordStandIn.js";
import { callsBetween, commandCalls, type CommandCalls } from "./testFixtures/redisCommandStats.js";

type RunData = Parameters<RunOpsPrismaClient["taskRun"]["create"]>[0]["data"];
type Hold = "missing" | "pending" | "completed";
type Op = "read" | "removeEntries" | "startOverlap";

const SETTINGS = { setSize: 10, flushIntervalMs: 200, concurrency: 2, reclaimIdleMs: 1_000 };
const WRITE_TIMEOUT_MS = 500;
const PARTITIONS = Array.from({ length: PENDING_PARTITION_COUNT }, (_, partition) => partition);

// The dedicated schema has no owning rows: synthetic organisation, project and environment ids.
async function createRecord(
  prisma: RunOpsPrismaClient,
  data: Partial<RunData> = {}
): Promise<TaskRun> {
  const id = typeof data.id === "string" ? data.id : `run_${randomBytes(10).toString("hex")}`;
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

function idInPartition(test: (partition: number) => boolean) {
  for (;;) {
    const id = `run_${randomBytes(10).toString("hex")}`;
    if (test(runToPartition(id))) return id;
  }
}

function withApplicationName(uri: string, applicationName: string) {
  const url = new URL(uri);
  url.searchParams.set("application_name", applicationName);
  return url.toString();
}

async function until(check: () => Promise<boolean> | boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const elapsed = (ms: number) => {
  const from = performance.now();
  return () => performance.now() - from >= ms;
};

function commandsBetween(before: CommandCalls, after: CommandCalls) {
  return Object.fromEntries(
    Object.keys(after)
      .map((command) => [command, callsBetween(before, after, command)] as const)
      .filter(([, calls]) => calls !== 0)
  );
}

async function consumerNames(redis: RedisClient, partition: number) {
  const rows = (await redis.xinfo("CONSUMERS", outflowStreamKey(partition), "outflow")) as Array<
    Array<string | number>
  >;
  return rows.map((flat) => String(flat[flat.indexOf("name") + 1]));
}

function latch() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  return { release, released };
}

function capturingLogger() {
  const logged: { level: "warn" | "error"; message: string; fields?: Record<string, unknown> }[] =
    [];
  const logger = new (class extends Logger {
    override warn(message: string, ...args: Array<Record<string, unknown> | undefined>) {
      logged.push({ level: "warn", message, fields: args[0] });
    }
    override error(message: string, ...args: Array<Record<string, unknown> | undefined>) {
      logged.push({ level: "error", message, fields: args[0] });
    }
  })("OutflowWorkerTest", "warn");
  return { logger, logged };
}

// Every single-node case: the worker finds runs only through the streams, never by SCAN or KEYS.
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

type WorkerOverrides = Partial<Omit<OutflowWorkerOptions, "archive">> & {
  writeTimeoutMs?: number;
  connectionString?: string;
};

async function harness({
  uri17,
  prisma17,
  redis,
  newClient,
  hookCheck = false,
}: {
  uri17: string;
  prisma17: RunOpsPrismaClient;
  redis: RedisClient;
  newClient: () => Promise<RedisClient>;
  hookCheck?: boolean;
}) {
  await createArchiveStandIn(uri17);
  const holds = new Map<string, Hold>();
  const early = new Set<string>();
  const entryIds = new Map<string, Set<string>>();
  const upserts: { at: number; runIds: string[] }[] = [];
  const workers: OutflowWorker[] = [];
  const clients: RedisClient[] = [];
  const readHold = async (runId: string): Promise<Hold> => holds.get(runId) ?? "missing";
  const readArchive = async (runId: string) =>
    (await readArchiveRow(prisma17, runId))?.changeSequence;

  const h = {
    holds,
    upserts,
    readHold,
    before: undefined as ((op: Op, runId: string) => Promise<void>) | undefined,
    after: undefined as ((op: Op, runId: string) => Promise<void>) | undefined,
    upsert: archiveStandInUpsert as ArchiveSetUpsert,
    records: createOutflowRunRecordStandIn(redis, { overlapMs: 60_000 }),
    async check() {
      for (const runId of await h.records.findEarlyLifetimes(readArchive, readHold)) {
        early.add(runId);
      }
    },
    record: (data: Partial<RunData> = {}) => createRecord(prisma17, data),
    async noteMark(runId: string) {
      const entryId = await redis.get(outflowMarkKey(runId));
      if (entryId) (entryIds.get(runId) ?? entryIds.set(runId, new Set()).get(runId)!).add(entryId);
    },
    async complete(run: TaskRun) {
      await h.records.complete(run);
      await h.noteMark(run.id);
    },
    async newRun(data: Partial<RunData> = {}) {
      const run = await h.record(data);
      await h.complete(run);
      return run.id;
    },
    async change(runId: string, patch: Partial<TaskRun>) {
      const sequence = await h.records.change(runId, patch);
      await h.noteMark(runId);
      return sequence;
    },
    upsertsHolding: (runId: string) => upserts.filter((call) => call.runIds.includes(runId)),
    async worker(overrides: WorkerOverrides = {}) {
      const { writeTimeoutMs = WRITE_TIMEOUT_MS, connectionString = uri17, ...rest } = overrides;
      const client = rest.redis ?? (await newClient());
      clients.push(client);
      const worker = new OutflowWorker({
        redis: client,
        records: h.records,
        readRunWaitpoint: readHold,
        decide: async () => true,
        archive: {
          connectionString,
          writeTimeoutMs,
          upsert: (session, inputs) => {
            upserts.push({ at: performance.now(), runIds: inputs.map((input) => input.row.id) });
            return h.upsert(session, inputs);
          },
        },
        consumer: `worker-${randomBytes(4).toString("hex")}`,
        ...SETTINGS,
        ...rest,
      });
      workers.push(worker);
      return worker;
    },
    async pendingIds(partition: number) {
      const rows = (await redis.xpending(
        outflowStreamKey(partition),
        "outflow",
        "-",
        "+",
        2000
      )) as Array<[string]> | null;
      return (rows ?? []).map((row) => row[0]);
    },
    async pendingTo(consumer: string) {
      const counts = await Promise.all(
        PARTITIONS.map(async (partition) => {
          // Before the worker has made a partition's group, nothing in it is pending.
          const summary = (await redis
            .xpending(outflowStreamKey(partition), "outflow")
            .catch(() => [0, null, null, null])) as [
            number,
            string | null,
            string | null,
            Array<[string, string]> | null,
          ];
          return Number(summary[3]?.find(([name]) => name === consumer)?.[1] ?? 0);
        })
      );
      return counts.reduce((sum, count) => sum + count, 0);
    },
    // Redis's side of "moved": mark gone, lifetime set. Cheap enough to poll.
    async settled(runIds: string[]) {
      const states = await Promise.all(
        runIds.map(async (runId) => {
          const [marked, ttl] = await Promise.all([
            redis.exists(outflowMarkKey(runId)),
            redis.pttl(standInRunKey(runId)),
          ]);
          return marked === 0 && ttl > 0;
        })
      );
      return states.every(Boolean);
    },
    async expectMoved(runIds: string[]) {
      for (const runId of runIds) {
        const current = await h.records.current(runId);
        const archived = await readArchiveRow(prisma17, runId);
        expect(archived?.run, runId).toEqual(current?.run);
        expect(archived?.changeSequence, runId).toBe(current?.changeSequence);
        expect(await redis.exists(outflowMarkKey(runId)), runId).toBe(0);
        const partition = runToPartition(runId);
        const rows = await redis.xrange(outflowStreamKey(partition), "-", "+");
        expect(
          rows.filter(([, fields]) => fields.includes(runId)),
          runId
        ).toEqual([]);
        const pending = await h.pendingIds(partition);
        for (const entryId of entryIds.get(runId) ?? []) expect(pending).not.toContain(entryId);
        expect(await redis.pttl(standInRunKey(runId)), runId).toBeGreaterThan(0);
      }
    },
    async expectListed(runId: string) {
      const entryId = await redis.get(outflowMarkKey(runId));
      expect(entryId, runId).not.toBeNull();
      const partition = runToPartition(runId);
      expect(await redis.xrange(outflowStreamKey(partition), entryId!, entryId!)).toHaveLength(1);
      expect(await h.pendingIds(partition)).toContain(entryId);
      expect(await redis.pttl(standInRunKey(runId)), runId).toBe(-1);
    },
    async finish() {
      expect(await h.records.findEarlyLifetimes(readArchive, readHold)).toEqual([]);
      expect([...early]).toEqual([]);
    },
    async close() {
      await Promise.all(workers.map((worker) => worker.stop({ timeoutMs: 1_000 })));
      await Promise.all(clients.map((client) => client.quit().catch(() => {})));
    },
  };
  h.records.hooks = {
    before: async (op, runId) => h.before?.(op, runId),
    after: async (op, runId) => {
      await h.after?.(op, runId);
      if (hookCheck && op === "startOverlap") await h.check();
    },
  };
  return h;
}

const singleNode = (redisOptions: RedisOptions) => async () => {
  const client = createRedisClient(redisOptions, { onError: () => {} });
  await client.ping();
  return client;
};

describe("outflow worker", () => {
  // Catches: groups not made before the first claim, sets sent before they are full or due, an entry
  // handed to two passes, or the step hook not passed to the pass.
  heteroRunOpsWithRedisTest(
    "moves runs listed before any group existed, in bounded sets, reporting every step",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis, newClient: singleNode(redisOptions) });
        try {
          const ids: string[] = [];
          for (let i = 0; i < 300; i++) ids.push(await h.newRun());
          for (const partition of new Set(ids.map(runToPartition))) {
            expect(await redis.xinfo("GROUPS", outflowStreamKey(partition))).toEqual([]);
          }
          const steps = new Map<string, OutflowStep[]>();
          const worker = await h.worker({
            onStep: async (step, runIds) => {
              for (const runId of runIds) steps.set(runId, [...(steps.get(runId) ?? []), step]);
            },
          });
          const startedAt = performance.now();
          worker.start();
          await until(() => h.settled(ids), 60_000);
          await h.expectMoved(ids);

          expect(h.upserts.flatMap((call) => call.runIds).sort()).toEqual([...ids].sort());
          expect(Math.max(...h.upserts.map((call) => call.runIds.length))).toBeLessThanOrEqual(10);
          const elapsedMs = h.upserts[h.upserts.length - 1]!.at - startedAt;
          expect(h.upserts.length).toBeLessThanOrEqual(
            Math.ceil(300 / 10) + Math.ceil(elapsedMs / 200)
          );
          for (const runId of ids) {
            expect(steps.get(runId), runId).toEqual([
              "claimed",
              "read",
              "committed",
              "entriesRemoved",
              "overlapStarted",
            ]);
          }
          await h.finish();
        } finally {
          await h.close();
        }
      });
    }
  );

  // Catches: a handed-back entry left for reclaim, a pending overlap copied again, a reclaimed entry
  // the worker already holds kept twice, or a handed-back entry counting its wait from its claim.
  heteroRunOpsWithRedisTest(
    "copies a changed run again within a flush interval and repeats only a pending overlap",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({
          uri17,
          prisma17,
          redis,
          newClient: singleNode(redisOptions),
          hookCheck: true,
        });
        try {
          const c = await h.newRun({ runTags: ["first"] });
          const p = await h.newRun();
          await h.records.setPendingChange(p, true);
          let cOverlapReturnedAt: number | undefined;
          const pRequests: number[] = [];
          h.before = async (op, runId) => {
            if (op !== "startOverlap") return;
            if (runId === p) pRequests.push(performance.now());
            if (runId === c && cOverlapReturnedAt === undefined) {
              await h.change(c, { runTags: ["changed"] });
            }
          };
          h.after = async (op, runId) => {
            if (op === "startOverlap" && runId === c) cOverlapReturnedAt ??= performance.now();
          };
          const worker = await h.worker();
          worker.start();

          await until(() => pRequests.length > 0, 10_000);
          const pFirst = pRequests[0]!;
          await until(() => performance.now() - pFirst >= 2_500, 5_000);
          const clearedAt = performance.now();
          const pReads = h.records.calls.filter((call) => call.op === "read" && call.runId === p);
          const pUpserts = h.upsertsHolding(p).length;
          const requestsInWindow = pRequests.filter((at) => at <= clearedAt).length;
          await h.records.setPendingChange(p, false);
          await until(() => h.settled([p]), 2_000);

          expect(clearedAt - pFirst).toBeGreaterThanOrEqual(2_500);
          expect(pReads).toHaveLength(1);
          expect(pUpserts).toBe(1);
          expect(requestsInWindow).toBeLessThanOrEqual(Math.ceil((clearedAt - pFirst) / 200) + 1);
          expect(h.upsertsHolding(p)).toHaveLength(1);

          await until(() => h.settled([c]), 5_000);
          const cUpserts = h.upsertsHolding(c);
          expect(cUpserts).toHaveLength(2);
          expect(cUpserts[1]!.at).toBeLessThanOrEqual(cOverlapReturnedAt! + 200 + 100);
          await h.expectMoved([c, p]);
          expect((await h.records.current(c))?.run.runTags).toEqual(["changed"]);
          await h.finish();
        } finally {
          await h.close();
        }
      });
    }
  );

  // Catches: a run of an organisation whose decision is false read, copied or holding room.
  heteroRunOpsWithRedisTest(
    "leaves an organisation's runs listed while its decision is false and moves them once true",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis, newClient: singleNode(redisOptions) });
        try {
          const allowed = new Map([
            ["org_a", false],
            ["org_b", true],
          ]);
          const a: string[] = [];
          for (let i = 0; i < 30; i++) a.push(await h.newRun({ organizationId: "org_a" }));
          const bRuns: TaskRun[] = [];
          for (let i = 0; i < 30; i++) bRuns.push(await h.record({ organizationId: "org_b" }));
          const b = bRuns.map((run) => run.id);
          const worker = await h.worker({ decide: async (org) => allowed.get(org) ?? false });
          worker.start();
          for (let i = 0; i < 10; i++) {
            const next = elapsed(100);
            for (const run of bRuns.slice(i * 3, i * 3 + 3)) await h.complete(run);
            await until(next, 1_000);
          }
          await until(() => h.settled(b), 15_000);
          await h.expectMoved(b);

          expect(h.upserts.flatMap((call) => call.runIds).filter((id) => a.includes(id))).toEqual(
            []
          );
          expect(h.records.calls.filter((call) => a.includes(call.runId))).toEqual([]);
          for (const runId of a) await h.expectListed(runId);

          allowed.set("org_a", true);
          await until(() => h.settled(a), 10_000);
          await h.expectMoved(a);
          await h.finish();
        } finally {
          await h.close();
        }
      });
    }
  );

  // Catches: more passes in flight than the concurrency, or more entries held than it allows sets.
  heteroRunOpsWithRedisTest(
    "never holds more than concurrency × set size entries or runs more passes at once",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis, newClient: singleNode(redisOptions) });
        try {
          const ids: string[] = [];
          for (let i = 0; i < 100; i++) ids.push(await h.newRun());
          const gate = latch();
          let reading = 0;
          const records: ActiveRunOutflowStore = {
            readRunsForOutflow: async (runIds) => {
              reading++;
              try {
                await gate.released;
                return await h.records.readRunsForOutflow(runIds);
              } finally {
                reading--;
              }
            },
            removeEntries: (runId) => h.records.removeEntries(runId),
            startOverlap: (request) => h.records.startOverlap(request),
          };
          const worker = await h.worker({ records, consumer: "capped" });
          const pendingToWorker = () => h.pendingTo("capped");
          const samples: { reading: number; pending: number }[] = [];
          let twoAt: number | undefined;
          worker.start();
          const deadline = performance.now() + 10_000;
          while (twoAt === undefined || performance.now() - twoAt < 3 * 200) {
            if (performance.now() > deadline) throw new Error("two reads never in flight");
            samples.push({ reading, pending: await pendingToWorker() });
            if (reading === 2) twoAt ??= performance.now();
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          expect(Math.max(...samples.map((sample) => sample.reading))).toBeLessThanOrEqual(2);
          expect(Math.max(...samples.map((sample) => sample.pending))).toBeLessThanOrEqual(20);
          expect(samples[samples.length - 1]!.pending).toBe(20);

          gate.release();
          let maxReading = 0;
          await until(async () => {
            maxReading = Math.max(maxReading, reading);
            return h.settled(ids);
          }, 30_000);
          expect(maxReading).toBeLessThanOrEqual(2);
          await h.expectMoved(ids);
          await h.finish();
        } finally {
          await h.close();
        }
      });
    }
  );

  // Catches: entries reclaimed before the reclaim idle time, a stalled consumer never removed, or a
  // write timeout allowed at or above the reclaim idle time.
  heteroRunOpsWithRedisTest(
    "reclaims a stalled consumer's entries after the reclaim idle time and removes it",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({
          uri17,
          prisma17,
          redis,
          newClient: singleNode(redisOptions),
          hookCheck: true,
        });
        try {
          const ids: string[] = [];
          for (let i = 0; i < 5; i++) ids.push(await h.newRun());
          const stream = new OutflowStream(redis);
          const t0 = performance.now();
          for (const partition of new Set(ids.map(runToPartition))) {
            await stream.ensureGroup(partition);
            await stream.claim(partition, "dead", 100);
          }
          const worker = await h.worker({ consumer: "alive" });
          worker.start();
          await until(() => h.settled(ids), 10_000);
          await h.expectMoved(ids);
          for (const runId of ids) {
            expect(h.upsertsHolding(runId)[0]!.at).toBeGreaterThanOrEqual(t0 + 1_000);
          }
          await until(async () => {
            const names = await Promise.all(PARTITIONS.map((p) => consumerNames(redis, p)));
            return names.every((list) => !list.includes("dead") && list.includes("alive"));
          }, 4_000);
          await h.finish();

          await expect(h.worker({ writeTimeoutMs: 1_000 })).rejects.toThrow(
            "OutflowArchiveWriter needs writeTimeoutMs below reclaimIdleMs"
          );
        } finally {
          await h.close();
        }
      });
    }
  );

  // Catches: groups not made again after a round fails, which strands a partition's runs.
  heteroRunOpsWithRedisTest(
    "makes the groups again after a round fails on a missing group",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({
          uri17,
          prisma17,
          redis,
          newClient: singleNode(redisOptions),
          hookCheck: true,
        });
        try {
          const { logger, logged } = capturingLogger();
          const worker = await h.worker({ logger });
          worker.start();
          await until(async () => {
            const groups = await Promise.all(
              PARTITIONS.map(async (partition) =>
                redis.xinfo("GROUPS", outflowStreamKey(partition)).catch(() => [])
              )
            );
            return groups.every((list) => (list as unknown[]).length === 1);
          }, 10_000);
          const run = await h.record();
          await redis.xgroup("DESTROY", outflowStreamKey(runToPartition(run.id)), "outflow");
          await h.complete(run);
          await until(() => h.settled([run.id]), 5_000);
          await h.expectMoved([run.id]);
          const errors = logged.filter((line) => line.level === "error");
          expect(errors.map((line) => line.message)).toContain("OutflowWorker round failed");
          expect(String(errors[0]!.fields?.error)).toContain("NOGROUP");
          await h.finish();
        } finally {
          await h.close();
        }
      });
    }
  );

  // Catches: a stop that waits on a hung pass past its deadline, keeps claiming, removes a consumer
  // that holds entries, or a worker that starts twice or again after stop.
  heteroRunOpsWithRedisTest(
    "stops within its deadline, leaves its held entries for another worker and removes its consumer",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({
          uri17,
          prisma17,
          redis,
          newClient: singleNode(redisOptions),
          hookCheck: true,
        });
        const gate = latch();
        try {
          const ids: string[] = [];
          for (let i = 0; i < 20; i++) ids.push(await h.newRun());
          let atRead = 0;
          const { logger, logged } = capturingLogger();
          const a = await h.worker({
            logger,
            consumer: "a",
            onStep: async (step) => {
              if (step !== "read") return;
              atRead++;
              await gate.released;
            },
          });
          const before = await commandCalls(redis);
          a.start();
          expect(() => a.start()).not.toThrow();
          await until(() => atRead === 2, 10_000);
          expect(callsBetween(before, await commandCalls(redis), "xgroup|create")).toBe(256);

          const stopAt = performance.now();
          await a.stop({ timeoutMs: 1_000 });
          expect(performance.now() - stopAt).toBeLessThanOrEqual(1_200);
          expect(logged.map(({ level, message }) => `${level}: ${message}`)).toContain(
            "warn: OutflowWorker.stop: deadline passed; abandoning passes in flight"
          );
          const afterStop = await commandCalls(redis);
          await until(elapsed(3 * 200), 2_000);
          const quiet = await commandCalls(redis);
          expect(callsBetween(afterStop, quiet, "xreadgroup")).toBe(0);
          expect(callsBetween(afterStop, quiet, "xautoclaim")).toBe(0);
          const held = new Set(ids.map(runToPartition));
          for (const partition of PARTITIONS) {
            expect((await consumerNames(redis, partition)).includes("a"), `${partition}`).toBe(
              held.has(partition)
            );
          }

          const b = await h.worker({ consumer: "b" });
          b.start();
          await until(() => h.settled(ids), 10_000);
          await h.expectMoved(ids);
          await b.stop({ timeoutMs: 1_000 });
          for (const partition of PARTITIONS) {
            expect(await consumerNames(redis, partition), `${partition}`).not.toContain("b");
          }
          expect(() => b.start()).toThrow("OutflowWorker is stopped");

          gate.release();
          await until(elapsed(1_000), 2_000);
          await h.expectMoved(ids);
          for (const partition of held)
            expect(await redis.xlen(outflowStreamKey(partition))).toBe(0);
          await h.finish();
        } finally {
          gate.release();
          await h.close();
        }
      });
    }
  );

  // Catches: an entry of a pass in flight taken again by reclaim, a stop that does not wait for the
  // passes in flight, or a writer left open after stop.
  heteroRunOpsWithRedisTest(
    "holds an entry of a pass in flight once, and stop waits for the pass and closes the writer",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({
          uri17,
          prisma17,
          redis,
          newClient: singleNode(redisOptions),
          hookCheck: true,
        });
        const gate = latch();
        try {
          const applicationName = `outflow_close_${randomBytes(6).toString("hex")}`;
          const sessions = async () =>
            (
              await prisma17.$queryRawUnsafe<{ n: number }[]>(
                `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1`,
                applicationName
              )
            )[0]!.n;
          let sessionsWhileWriting = 0;
          h.upsert = async (session, inputs) => {
            const answers = await archiveStandInUpsert(session, inputs);
            sessionsWhileWriting = Math.max(sessionsWhileWriting, await sessions());
            return answers;
          };
          const ids: string[] = [];
          for (let i = 0; i < 5; i++) ids.push(await h.newRun());
          const steps = new Map<string, OutflowStep[]>();
          let atRead = 0;
          const worker = await h.worker({
            connectionString: withApplicationName(uri17, applicationName),
            onStep: async (step, runIds) => {
              for (const runId of runIds) steps.set(runId, [...(steps.get(runId) ?? []), step]);
              if (step !== "read") return;
              atRead++;
              await gate.released;
            },
          });
          worker.start();
          await until(() => atRead === 1, 5_000);
          // Past two reclaim idle times the pass's entries can be reclaimed, and there is room.
          await until(elapsed(2_500), 5_000);
          expect(atRead).toBe(1);
          for (const runId of ids) expect(steps.get(runId), runId).toEqual(["claimed", "read"]);

          let stopped = false;
          const stopping = worker.stop({ timeoutMs: 10_000 }).then(() => (stopped = true));
          await until(elapsed(500), 2_000);
          expect(stopped).toBe(false);
          gate.release();
          await stopping;
          await h.expectMoved(ids);
          expect(sessionsWhileWriting).toBeGreaterThan(0);
          await until(async () => (await sessions()) === 0, 1_000);
          await h.finish();
        } finally {
          gate.release();
          await h.close();
        }
      });
    }
  );

  // Catches: one pass more than the concurrency, or more entries waiting than a set when the sets in
  // flight are small.
  heteroRunOpsWithRedisTest(
    "caps the passes and the waiting entries when the sets in flight are small",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis, newClient: singleNode(redisOptions) });
        const gate = latch();
        try {
          const list = async (count: number) => {
            const runs: TaskRun[] = [];
            for (let i = 0; i < count; i++) runs.push(await h.record());
            for (const run of runs) await h.complete(run);
            return runs.map((run) => run.id);
          };
          let atRead = 0;
          const worker = await h.worker({
            consumer: "small",
            onStep: async (step) => {
              if (step !== "read") return;
              atRead++;
              await gate.released;
            },
          });
          const ids = await list(2);
          worker.start();
          await until(() => atRead === 1, 5_000);
          ids.push(...(await list(3)));
          await until(() => atRead === 2, 5_000);
          ids.push(...(await list(20)));
          await until(async () => (await h.pendingTo("small")) >= 15, 5_000);
          await until(elapsed(3 * 200), 2_000);
          expect(atRead).toBe(2);
          expect(await h.pendingTo("small")).toBe(2 + 3 + 10);

          gate.release();
          await until(() => h.settled(ids), 15_000);
          await h.expectMoved(ids);
          await h.finish();
        } finally {
          gate.release();
          await h.close();
        }
      });
    }
  );

  // Catches: entries a pass hands back put behind the entries already waiting.
  heteroRunOpsWithRedisTest(
    "sends the entries a pass hands back before the entries already waiting",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({
          uri17,
          prisma17,
          redis,
          newClient: singleNode(redisOptions),
          hookCheck: true,
        });
        const holdX = latch();
        const holdY = latch();
        try {
          const steps = new Map<string, OutflowStep[]>();
          const x: string[] = [];
          const y: string[] = [];
          let xRead = false;
          let yCommitted = false;
          const worker = await h.worker({
            onStep: async (step, runIds) => {
              for (const runId of runIds) steps.set(runId, [...(steps.get(runId) ?? []), step]);
              if (step === "read" && runIds.includes(x[0]!)) {
                xRead = true;
                await holdX.released;
              }
              if (step === "committed" && runIds.includes(y[0]!) && !yCommitted) {
                yCommitted = true;
                await holdY.released;
              }
            },
          });
          for (let i = 0; i < 3; i++) x.push(await h.newRun());
          worker.start();
          await until(() => xRead, 5_000);
          const changed = new Set<string>();
          h.before = async (op, runId) => {
            if (op !== "startOverlap" || !y.includes(runId) || changed.has(runId)) return;
            changed.add(runId);
            await h.change(runId, { runTags: ["changed"] });
          };
          for (let i = 0; i < 2; i++) y.push(await h.newRun());
          await until(() => yCommitted, 5_000);
          const w: string[] = [];
          for (let i = 0; i < 10; i++) w.push(await h.newRun());
          await until(() => w.every((runId) => steps.get(runId)?.includes("claimed")), 5_000);

          holdY.release();
          await until(() => h.settled([...y, ...w]), 10_000);
          const firstW = h.upserts.find((call) => call.runIds.some((runId) => w.includes(runId)));
          expect(firstW!.runIds).toEqual(expect.arrayContaining(y));
          for (const runId of y) expect(h.upsertsHolding(runId)).toHaveLength(2);

          holdX.release();
          await until(() => h.settled(x), 10_000);
          await h.expectMoved([...x, ...y, ...w]);
          await h.finish();
        } finally {
          holdX.release();
          holdY.release();
          await h.close();
        }
      });
    }
  );

  // Catches: a failed round followed at once by the next (a lasting error spins the loop), or a stop
  // that rejects, or stops removing consumers, when one removal fails.
  heteroRunOpsWithRedisTest(
    "waits a flush interval after each failed round, and stops when a consumer removal fails",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis, newClient: singleNode(redisOptions) });
        const broken = outflowStreamKey(7);
        try {
          const { logger, logged } = capturingLogger();
          const worker = await h.worker({ logger, consumer: "failing" });
          worker.start();
          await until(
            async () =>
              (await consumerNames(redis, 255).catch((): string[] => [])).includes("failing"),
            10_000
          );
          // A key of the wrong type: every claim, group creation and removal on it fails.
          await redis.del(broken);
          await redis.set(broken, "not a stream");
          const from = logged.length;
          await until(elapsed(1_000), 2_000);
          const failed = logged
            .slice(from)
            .filter(({ message }) => message === "OutflowWorker round failed").length;
          expect(failed).toBeGreaterThanOrEqual(2);
          expect(failed).toBeLessThanOrEqual(Math.ceil(1_000 / 200) + 2);

          await expect(worker.stop({ timeoutMs: 1_000 })).resolves.toBeUndefined();
          expect(
            logged.filter(
              ({ message }) => message === "OutflowWorker.stop: consumer removal failed"
            )
          ).toHaveLength(1);
          for (const partition of [0, 6, 8, 255]) {
            expect(await consumerNames(redis, partition), `${partition}`).not.toContain("failing");
          }
          await h.finish();
        } finally {
          await redis.del(broken);
          await h.close();
        }
      });
    }
  );

  // Catches: a reclaim that starts again at the front of the pending list each round, which never
  // reaches an allowed entry behind more refused entries than the room.
  heteroRunOpsWithRedisTest(
    "walks a partition's pending list past refused entries to an allowed one",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis, newClient: singleNode(redisOptions) });
        try {
          const partition = 42;
          for (let i = 0; i < 150; i++) {
            const id = idInPartition((p) => p === partition);
            await h.records.complete({ id, organizationId: "org_a" } as TaskRun);
          }
          const b = await h.newRun({
            id: idInPartition((p) => p === partition),
            organizationId: "org_b",
          });
          const stream = new OutflowStream(redis);
          await stream.ensureGroup(partition);
          expect((await stream.claim(partition, "dead", 1_000)).entries).toHaveLength(151);
          const worker = await h.worker({ decide: async (org) => org === "org_b" });
          worker.start();
          await until(() => h.settled([b]), 10_000);
          await h.expectMoved([b]);
          await h.finish();
        } finally {
          await h.close();
        }
      });
    }
  );

  // Catches: work at construction, an archive connection opened with nothing to copy, or a round
  // whose commands grow with the runs held in MemoryDB.
  heteroRunOpsWithRedisTest(
    "does nothing until started, and an idle round's commands do not grow with the runs held",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis, newClient: singleNode(redisOptions) });
        try {
          const applicationName = `outflow_worker_${randomBytes(6).toString("hex")}`;
          const connectionString = withApplicationName(uri17, applicationName);
          const sessions = async () =>
            prisma17.$queryRawUnsafe<{ pid: number }[]>(
              `SELECT pid FROM pg_stat_activity WHERE application_name = $1`,
              applicationName
            );

          const client = await singleNode(redisOptions)();
          const beforeConstruct = await commandCalls(redis);
          await h.worker({ redis: client, connectionString });
          const constructed = await commandCalls(redis);
          expect(commandsBetween(beforeConstruct, constructed)).toEqual({ info: 1 });
          await until(elapsed(3 * 200), 2_000);
          expect(commandsBetween(constructed, await commandCalls(redis))).toEqual({ info: 1 });
          expect(await sessions()).toEqual([]);

          const stream = new OutflowStream(redis);
          for (const partition of PARTITIONS) await stream.ensureGroup(partition);
          const hold = async (count: number) => {
            for (let from = 0; from < count; from += 1_000) {
              const pipeline = redis.pipeline();
              for (let i = from; i < Math.min(count, from + 1_000); i++) {
                pipeline.hset(standInRunKey(`run_held${i}`), "record", "x", "seq", "1");
              }
              await pipeline.exec();
            }
          };
          const window = async () => {
            const worker = await h.worker({ connectionString, reclaimIdleMs: 5_000 });
            const before = await commandCalls(redis);
            worker.start();
            const done = elapsed(4 * 200);
            await until(async () => {
              expect(await sessions()).toEqual([]);
              return done();
            }, 2_000);
            await worker.stop({ timeoutMs: 1_000 });
            const calls = commandsBetween(before, await commandCalls(redis));
            expect(await sessions()).toEqual([]);
            return calls;
          };

          await hold(10);
          const small = await window();
          await hold(100_000);
          const large = await window();
          for (const calls of [small, large]) {
            // A stop between a visit's two calls skips the second.
            expect(Math.abs(calls.xreadgroup - calls.xautoclaim)).toBeLessThanOrEqual(1);
            expect(calls.xreadgroup).toBeGreaterThanOrEqual(3 * 256);
            expect(calls.scan).toBeUndefined();
            expect(calls.keys).toBeUndefined();
          }
          const rest = (calls: Record<string, number>) =>
            Object.entries(calls).filter(
              ([name]) => name !== "xreadgroup" && name !== "xautoclaim"
            );
          expect(rest(large)).toEqual(rest(small));
          await h.finish();
        } finally {
          await h.close();
        }
      });
    }
  );
  // Catches: overlap-only entries handed back taking the room, so no other run is claimed while the
  // feed lags.
  heteroRunOpsWithRedisTest(
    "claims and moves another run while a full set waits on pending overlaps",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({
          uri17,
          prisma17,
          redis,
          newClient: singleNode(redisOptions),
          hookCheck: true,
        });
        try {
          const pending: string[] = [];
          for (let i = 0; i < 3; i++) pending.push(await h.newRun());
          for (const runId of pending) await h.records.setPendingChange(runId, true);
          const requested = new Set<string>();
          h.before = async (op, runId) => {
            if (op === "startOverlap") requested.add(runId);
          };
          const worker = await h.worker({ setSize: 3, concurrency: 1 });
          worker.start();
          await until(() => pending.every((runId) => requested.has(runId)), 10_000);

          const other = await h.newRun();
          await until(() => h.settled([other]), 5_000);
          await h.expectMoved([other]);
          for (const runId of pending) await h.expectListed(runId);

          for (const runId of pending) await h.records.setPendingChange(runId, false);
          await until(() => h.settled(pending), 5_000);
          await h.expectMoved(pending);
          for (const runId of pending) expect(h.upsertsHolding(runId), runId).toHaveLength(1);
          await h.finish();
        } finally {
          await h.close();
        }
      });
    }
  );

  // Catches: a full set of pending overlaps sent again at once each time its pass ends, or held
  // longer than a flush interval before it is sent again.
  heteroRunOpsWithRedisTest(
    "repeats a full set's pending overlaps once per flush interval",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis, newClient: singleNode(redisOptions) });
        try {
          const pending = [await h.newRun(), await h.newRun()];
          for (const runId of pending) await h.records.setPendingChange(runId, true);
          const requests = new Map<string, number[]>(pending.map((runId) => [runId, []]));
          h.before = async (op, runId) => {
            if (op === "startOverlap") requests.get(runId)?.push(performance.now());
          };
          const worker = await h.worker({ setSize: 2, concurrency: 2 });
          worker.start();
          await until(() => pending.every((runId) => requests.get(runId)!.length > 0), 10_000);
          const from = Math.min(...pending.map((runId) => requests.get(runId)![0]!));
          await until(elapsed(10 * 200), 5_000);
          const to = from + 10 * 200;

          for (const runId of pending) {
            const inWindow = requests.get(runId)!.filter((at) => at <= to);
            expect(inWindow.length, runId).toBeLessThanOrEqual(10 + 1);
            expect(inWindow.length, runId).toBeGreaterThanOrEqual(5);
            const gaps = inWindow.slice(1).map((at, index) => at - inWindow[index]!);
            expect(Math.max(...gaps), runId).toBeLessThanOrEqual(200 + 150);
          }

          for (const runId of pending) await h.records.setPendingChange(runId, false);
          await until(() => h.settled(pending), 5_000);
          await h.expectMoved(pending);
          for (const runId of pending) expect(h.upsertsHolding(runId), runId).toHaveLength(1);
          await h.finish();
        } finally {
          await h.close();
        }
      });
    }
  );

  // Catches: reclaim run only with the room new entries leave, so an idle entry waits out a backlog
  // in its partition.
  heteroRunOpsWithRedisTest(
    "reclaims an idle entry while new entries in its partition fill the room",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({
          uri17,
          prisma17,
          redis,
          newClient: singleNode(redisOptions),
          hookCheck: true,
        });
        try {
          const inZero = () => ({ id: idInPartition((partition) => partition === 0) });
          const old = await h.newRun(inZero());
          const stream = new OutflowStream(redis);
          await stream.ensureGroup(0);
          expect((await stream.claim(0, "dead", 100)).entries).toHaveLength(1);
          const fresh: string[] = [];
          for (let i = 0; i < 30; i++) fresh.push(await h.newRun(inZero()));
          await until(elapsed(700), 2_000);

          const worker = await h.worker({
            setSize: 1,
            concurrency: 1,
            partitionCount: 1,
            reclaimIdleMs: 600,
          });
          worker.start();
          await until(() => h.settled([old]), 10_000);
          const oldAt = h.upserts.findIndex((call) => call.runIds.includes(old));
          expect(oldAt).toBeLessThanOrEqual(2);

          await until(() => h.settled(fresh), 30_000);
          await h.expectMoved([old, ...fresh]);
          await h.finish();
        } finally {
          await h.close();
        }
      });
    }
  );

  // Catches: a stop that waits past its deadline on a stalled consumer removal, or closes the writer
  // only once the removals settle.
  heteroRunOpsWithRedisTest(
    "stops within its deadline and closes the writer when a consumer removal stalls",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis, newClient: singleNode(redisOptions) });
        try {
          const applicationName = `outflow_stall_${randomBytes(6).toString("hex")}`;
          const sessions = async () =>
            (
              await prisma17.$queryRawUnsafe<{ n: number }[]>(
                `SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1`,
                applicationName
              )
            )[0]!.n;
          const client = await singleNode(redisOptions)();
          const { logger, logged } = capturingLogger();
          // No maintenance step during the case, and a long idle wait after the run moves: once Redis
          // holds writes, the loop has nothing in flight and only the stop's removals stall.
          const worker = await h.worker({
            redis: client,
            logger,
            setSize: 1,
            flushIntervalMs: 10_000,
            partitionCount: 1,
            reclaimIdleMs: 10_000,
            connectionString: withApplicationName(uri17, applicationName),
          });
          const run = await h.newRun({ id: idInPartition((partition) => partition === 0) });
          worker.start();
          await until(() => h.settled([run]), 10_000);
          await h.expectMoved([run]);
          await until(async () => (await sessions()) > 0, 2_000);
          await until(elapsed(300), 1_000);

          // Holds every write, the removal script among them, for longer than the case waits.
          await redis.client("PAUSE", 5_000, "WRITE");
          const stopAt = performance.now();
          const stopped = await Promise.race([
            worker.stop({ timeoutMs: 500 }).then(() => true),
            new Promise<false>((resolve) => setTimeout(() => resolve(false), 3_000)),
          ]);
          expect(stopped).toBe(true);
          expect(performance.now() - stopAt).toBeLessThanOrEqual(500 + 200);
          expect(logged.map(({ level, message }) => `${level}: ${message}`)).toEqual([
            "warn: OutflowWorker.stop: deadline passed before the consumer removals",
          ]);
          await until(async () => (await sessions()) === 0, 1_000);
          await redis.client("UNPAUSE");
          await h.finish();
        } finally {
          await redis.client("UNPAUSE");
          await h.close();
        }
      });
    }
  );
  // Catches: overlap retries that take the one pass slot in turn while a due copy set waits, when each
  // overlap pass takes longer than the flush interval.
  heteroRunOpsWithRedisTest(
    "gives a due copy set a pass slot while pending overlaps keep retrying",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis, newClient: singleNode(redisOptions) });
        try {
          const requests = new Map<string, number[]>();
          h.before = async (op, runId) => {
            if (op !== "startOverlap" || !requests.has(runId)) return;
            requests.get(runId)!.push(performance.now());
            await new Promise((resolve) => setTimeout(resolve, 170));
          };
          const worker = await h.worker({
            setSize: 10,
            concurrency: 1,
            flushIntervalMs: 100,
            reclaimIdleMs: 30_000,
          });
          // Two pending overlaps listed apart, so their retries alternate in the slot.
          const pending: string[] = [];
          for (let i = 0; i < 2; i++) {
            const run = await h.record();
            await h.records.setPendingChange(run.id, true);
            requests.set(run.id, []);
            await h.complete(run);
            pending.push(run.id);
            if (i === 0) worker.start();
            await until(() => requests.get(run.id)!.length > 0, 10_000);
          }
          await until(elapsed(1_000), 2_000);

          const fresh = await h.newRun();
          const listedAt = performance.now();
          await until(
            () => h.upsertsHolding(fresh).length > 0 || performance.now() - listedAt > 3_000,
            5_000
          );
          const copiedAt = h.upsertsHolding(fresh)[0]?.at ?? Infinity;
          expect(copiedAt - listedAt).toBeLessThanOrEqual(1_000);
          // The retries keep their turns too.
          await until(
            () => pending.every((runId) => requests.get(runId)!.some((at) => at > listedAt)),
            2_000
          );

          for (const runId of pending) await h.records.setPendingChange(runId, false);
          await until(() => h.settled([...pending, fresh]), 10_000);
          await h.expectMoved([...pending, fresh]);
          await h.finish();
        } finally {
          await h.close();
        }
      });
    }
  );

  // Catches: a claim or reclaim sent after stop, by the second call of a partition visit whose first
  // call was awaited when stop came.
  heteroRunOpsWithRedisTest(
    "sends no claim or reclaim after stop lands during a partition visit",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis, newClient: singleNode(redisOptions) });
        const streamCalls = (calls: CommandCalls) =>
          (calls.xreadgroup ?? 0) + (calls.xautoclaim ?? 0);
        const blockedIn = async (command: string) =>
          ((await redis.client("LIST")) as string)
            .split("\n")
            .some((line) => / flags=\S*b/.test(line) && line.includes(` cmd=${command} `));
        try {
          // Visits alternate, one per idle round a flush interval apart: the first claims first, the
          // second reclaims first, the third claims first.
          for (const { rounds, first } of [
            { rounds: 1, first: "xautoclaim" },
            { rounds: 2, first: "xreadgroup" },
          ]) {
            const worker = await h.worker({
              partitionCount: 1,
              flushIntervalMs: 1_000,
              reclaimIdleMs: 60_000,
            });
            const started = await commandCalls(redis);
            worker.start();
            await until(
              async () =>
                streamCalls(await commandCalls(redis)) - streamCalls(started) >= 2 * rounds,
              5_000
            );
            await until(elapsed(300), 1_000);

            await redis.client("PAUSE", 5_000, "WRITE");
            try {
              await until(() => blockedIn(first), 2_000);
              const before = await commandCalls(redis);
              const stopped = worker.stop({ timeoutMs: 5_000 });
              await redis.client("UNPAUSE");
              await stopped;
              // Only the call already awaited when stop came.
              expect(streamCalls(await commandCalls(redis)) - streamCalls(before), first).toBe(1);
            } finally {
              await redis.client("UNPAUSE");
            }
          }
          await h.finish();
        } finally {
          await h.close();
        }
      });
    }
  );

  // Catches: an overlap-only entry whose run changed queued for a copy past the copy cap, or such an
  // entry dropped to reclaim instead of held until a copy place frees.
  heteroRunOpsWithRedisTest(
    "holds a changed retry past the copy cap until a copy place frees, and moves every run",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({
          uri17,
          prisma17,
          redis,
          newClient: singleNode(redisOptions),
          hookCheck: true,
        });
        const readGate = latch();
        const overlapGate = latch();
        try {
          const retried = await h.newRun();
          await h.records.setPendingChange(retried, true);
          const gated = `run_${randomBytes(10).toString("hex")}`;
          let gatedReading = false;
          let holdOverlap = false;
          let overlapHeld = false;
          h.before = async (op, runId) => {
            if (op === "read" && runId === gated) {
              gatedReading = true;
              await readGate.released;
            }
            if (op === "startOverlap" && runId === retried && holdOverlap) {
              overlapHeld = true;
              await overlapGate.released;
            }
          };
          // One copy place per pass slot: a copy cap of 2.
          const worker = await h.worker({
            setSize: 1,
            concurrency: 2,
            consumer: "capped",
            reclaimIdleMs: 60_000,
          });
          worker.start();
          await until(
            () =>
              h.records.calls.some(({ op, runId }) => op === "startOverlap" && runId === retried),
            10_000
          );
          holdOverlap = true;
          await until(() => overlapHeld, 5_000);

          // The retry holds one slot and a copy whose read waits the other; a third run waits for a
          // slot. The two copy places are taken.
          await h.newRun({ id: gated });
          await until(() => gatedReading, 5_000);
          const waiting = await h.newRun();
          await until(async () => (await h.pendingTo("capped")) === 3, 5_000);

          await h.change(retried, { runTags: ["changed"] });
          await h.records.setPendingChange(retried, false);
          overlapGate.release();

          // The changed retry finds no copy place: the waiting run is copied before it.
          await until(() => h.settled([waiting]), 5_000);
          const waitingAt = h.upsertsHolding(waiting)[0]!.at;
          expect(h.upsertsHolding(retried).filter(({ at }) => at < waitingAt)).toHaveLength(1);

          // Held, not left for reclaim, it is copied once the waiting run's place frees.
          await until(() => h.settled([retried]), 5_000);
          readGate.release();
          await until(() => h.settled([gated]), 5_000);
          await h.expectMoved([retried, gated, waiting]);
          expect(await h.pendingTo("capped")).toBe(0);
          await h.finish();
        } finally {
          readGate.release();
          overlapGate.release();
          await h.close();
        }
      });
    }
  );

  // Catches: a changed overlap-only entry that arrives while a partition visit is in progress with
  // copy places free, left for reclaim instead of copied again within two flush intervals of the visit
  // ending. The visit holds the loop, so no copy is sent before it ends.
  heteroRunOpsWithRedisTest(
    "re-copies a changed retry within two flush intervals once the partition visit ends",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({ uri17, prisma17, redis, newClient: singleNode(redisOptions) });
        const overlapGate = latch();
        const decideGate = latch();
        const FLUSH = 200;
        const SLOW = "org_slow";
        try {
          const retried = await h.newRun();
          await h.records.setPendingChange(retried, true);
          let holdOverlap = false;
          let overlapHeld = false;
          let overlapDone = false;
          let deciding = false;
          h.before = async (op, runId) => {
            if (op === "startOverlap" && runId === retried && holdOverlap) {
              holdOverlap = false;
              overlapHeld = true;
              await overlapGate.released;
            }
          };
          h.after = async (op, runId) => {
            if (op === "startOverlap" && runId === retried && overlapHeld) overlapDone = true;
          };
          // One pass slot; reclaim is far beyond the test.
          const worker = await h.worker({
            setSize: 10,
            concurrency: 1,
            flushIntervalMs: FLUSH,
            reclaimIdleMs: 60_000,
            decide: async (org) => {
              if (org !== SLOW) return true;
              deciding = true;
              await decideGate.released;
              return false;
            },
          });
          worker.start();
          await until(
            () =>
              h.records.calls.some(({ op, runId }) => op === "startOverlap" && runId === retried),
            10_000
          );
          holdOverlap = true;
          await until(() => overlapHeld, 5_000);
          await h.change(retried, { runTags: ["changed"] });
          await h.records.setPendingChange(retried, false);

          // A visit is held in decide, and keeps nothing, while the retry answers changed.
          await h.newRun({ organizationId: SLOW });
          await until(() => deciding, 5_000);
          overlapGate.release();
          await until(() => overlapDone, 5_000);
          // Longer than the bound checked after the visit, so a copy sent during it would show here.
          await until(elapsed(2 * FLUSH), 1_000);
          expect(
            h.upsertsHolding(retried),
            "no second copy while the visit is blocked"
          ).toHaveLength(1);

          const visitEndedAt = performance.now();
          decideGate.release();
          await until(() => h.upsertsHolding(retried).length === 2, 5_000);
          expect(h.upsertsHolding(retried)[1]!.at - visitEndedAt).toBeLessThan(2 * FLUSH);
          await until(() => h.settled([retried]), 5_000);
          await h.expectMoved([retried]);
          await h.finish();
        } finally {
          overlapGate.release();
          decideGate.release();
          await h.close();
        }
      });
    }
  );

  // Catches: a partition visit and a retry converted while it is in progress together taking more
  // than the copy cap, or the converted retry lost. With a cap of 2, one place held by a copy pass and
  // the other by the visit, the run the visit keeps is copied before the converted retry: holding
  // both at once would exceed the cap.
  heteroRunOpsWithRedisTest(
    "keeps the copy cap when a retry converts during a partition visit, and moves every run",
    async ({ uri17, prisma17, redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const h = await harness({
          uri17,
          prisma17,
          redis,
          newClient: singleNode(redisOptions),
          hookCheck: true,
        });
        const readGate = latch();
        const overlapGate = latch();
        const decideGate = latch();
        const SLOW = "org_slow";
        try {
          const retried = await h.newRun();
          await h.records.setPendingChange(retried, true);
          const gated = `run_${randomBytes(10).toString("hex")}`;
          let gatedReading = false;
          let holdOverlap = false;
          let overlapHeld = false;
          let overlapDone = false;
          let deciding = false;
          h.before = async (op, runId) => {
            if (op === "read" && runId === gated) {
              gatedReading = true;
              await readGate.released;
            }
            if (op === "startOverlap" && runId === retried && holdOverlap) {
              holdOverlap = false;
              overlapHeld = true;
              await overlapGate.released;
            }
          };
          h.after = async (op, runId) => {
            if (op === "startOverlap" && runId === retried && overlapHeld) overlapDone = true;
          };
          // One copy place per pass slot: a copy cap of 2.
          const worker = await h.worker({
            setSize: 1,
            concurrency: 2,
            consumer: "capped",
            reclaimIdleMs: 60_000,
            decide: async (org) => {
              if (org !== SLOW) return true;
              deciding = true;
              await decideGate.released;
              return true;
            },
          });
          worker.start();
          await until(
            () =>
              h.records.calls.some(({ op, runId }) => op === "startOverlap" && runId === retried),
            10_000
          );
          holdOverlap = true;
          await until(() => overlapHeld, 5_000);

          // The retry holds one slot and a copy whose read waits the other copy place.
          await h.newRun({ id: gated });
          await until(() => gatedReading, 5_000);
          await h.change(retried, { runTags: ["changed"] });
          await h.records.setPendingChange(retried, false);

          // A visit claims the last copy place and is held in decide while the retry converts.
          const claimed = await h.newRun({ organizationId: SLOW });
          await until(() => deciding, 5_000);
          overlapGate.release();
          await until(() => overlapDone, 5_000);
          await until(elapsed(200), 1_000);
          decideGate.release();

          await until(() => h.settled([claimed]), 5_000);
          const claimedAt = h.upsertsHolding(claimed)[0]!.at;
          expect(h.upsertsHolding(retried).filter(({ at }) => at < claimedAt)).toHaveLength(1);
          await until(() => h.settled([retried]), 5_000);
          readGate.release();
          await until(() => h.settled([gated]), 5_000);
          await h.expectMoved([retried, gated, claimed]);
          expect(await h.pendingTo("capped")).toBe(0);
          await h.finish();
        } finally {
          readGate.release();
          overlapGate.release();
          decideGate.release();
          await h.close();
        }
      });
    }
  );
});

describe.skipIf(!hasLocalRedisServer() || process.env.RUN_REDIS_CLUSTER_TEST !== "1")(
  "outflow worker on a cluster",
  () => {
    let cluster: LocalRedisCluster;
    let client: Cluster;

    const warm = async (redis: Cluster) => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        try {
          await redis.set("{warmup}probe", "1");
          return redis;
        } catch (error) {
          if (Date.now() > deadline) throw error;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    };

    beforeAll(async () => {
      cluster = await startLocalRedisCluster();
      client = await warm(createRedisClusterClient({ nodes: cluster.nodes }));
    }, 60_000);

    afterAll(async () => {
      await client?.quit();
      await cluster?.stop();
    });

    // Catches: a command or script of the worker, the stream or the stand-in across slots.
    heteroRunOpsPostgresTest(
      "moves 64 runs spread over many partitions, each command in one slot",
      async ({ uri17, prisma17 }) => {
        const h = await harness({
          uri17,
          prisma17,
          redis: client,
          newClient: () => warm(createRedisClusterClient({ nodes: cluster.nodes })),
        });
        try {
          const ids: string[] = [];
          for (let i = 0; i < 64; i++) ids.push(await h.newRun());
          expect(new Set(ids.map(runToPartition)).size).toBeGreaterThanOrEqual(32);
          const { logger, logged } = capturingLogger();
          const worker = await h.worker({ logger, consumer: "on-cluster" });
          worker.start();
          await until(() => h.settled(ids), 30_000);
          await until(elapsed(2 * 1_000), 5_000);
          // Redis 7.0 makes a consumer only when a read hands it an entry and does not count an empty
          // read as activity, so by now the maintenance step has removed this worker's own consumer.
          // Two more runs, one in each half of the partitions, make it again just before the stop.
          const late = [
            await h.newRun({ id: idInPartition((partition) => partition <= 127) }),
            await h.newRun({ id: idInPartition((partition) => partition > 127) }),
          ];
          await until(() => h.settled(late), 10_000);
          for (const partition of new Set(late.map(runToPartition))) {
            expect(await consumerNames(client, partition), `${partition}`).toContain("on-cluster");
          }
          await worker.stop({ timeoutMs: 5_000 });
          await h.expectMoved([...ids, ...late]);
          expect(logged).toEqual([]);
          for (const partition of PARTITIONS) {
            expect(await consumerNames(client, partition), `${partition}`).not.toContain(
              "on-cluster"
            );
          }
          await h.finish();
        } finally {
          await h.close();
        }
      }
    );
  }
);
