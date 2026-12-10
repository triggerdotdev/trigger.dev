import { createRedisClient, createRedisClusterClient, type Cluster } from "@internal/redis";
import {
  hasLocalRedisServer,
  postgresTest,
  redisTest,
  slotOf,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { RunOpsPrismaClient } from "@internal/run-ops-database";
import { Logger } from "@trigger.dev/core/logger";
import {
  generateRunOpsId,
  generateRunOpsIdV2,
  mintWaitpointIdFor,
} from "@trigger.dev/core/v3/isomorphic";
import {
  Prisma,
  PrismaClient,
  TaskRunStatus,
  type PrismaClientOrTransaction,
} from "@trigger.dev/database";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ClickhouseFeedStore,
  parsePendingChange,
  pendingChangeIndexKeyForRun,
  pendingChangeKey,
} from "../clickhouseFeed.js";
import {
  OUTFLOW_CONSUMER_GROUP,
  OUTFLOW_MARK_LUA,
  outflowMarkKey,
  outflowStreamKeyForRun,
} from "../outflowMark.js";
import { PostgresRunStore } from "../PostgresRunStore.js";
import { markReadReplicaClient } from "../readReplicaClient.js";
import { RedisSnapshotStore, type CompletedWaitpointRecord } from "../redisSnapshotStore.js";
import { entryFromCreateExecutionSnapshot, entryFromCreateRun } from "../snapshotEntry.js";
import { metadataWithSnapshotResidency } from "../snapshotResidency.js";
import { RUN_STORE_METHOD_NAMES } from "../runStoreMethodNames.js";
import { MEMORYDB_SHARD_KEY, RoutingRunStore } from "../runOpsStore.js";
import {
  PENDING_PARTITION_COUNT,
  partitionTag,
  residencyKey,
  runToPartition,
  snapshotKeys,
} from "../snapshotKeys.js";
import {
  SnapshotReadUnavailableError,
  SnapshotStateExpiredError,
  SnapshotWriteUnavailableError,
} from "../taskRunExecutionSnapshotStore.js";
import {
  buildActiveRunCompletionInput,
  buildActiveRunCreateInput,
  buildActiveRunDelayedInput,
  buildActiveRunExpireInput,
  buildActiveRunFailedInput,
  buildActiveRunLockInput,
  buildActiveRunRescheduleSnapshot,
  buildActiveRunSnapshotInput,
  generation3RunId,
} from "../testFixtures/activeRunFixtures.js";
import {
  monitorCommands,
  type CommandMonitor,
  type MonitoredCommand,
} from "../testFixtures/redisMonitor.js";
import type { SnapshotRoute, SnapshotRouteWire } from "../snapshotResidency.js";
import {
  lockedRunSelect,
  type CreateExecutionSnapshotInput,
  type CreateRunData,
  type CreateRunInput,
  type LockRunData,
  type LockSnapshotInput,
  type ReadClient,
  type RunStore,
  type StateHeldCheckpointInput,
} from "../types.js";
import { ActiveRunStore } from "./activeRunStore.js";
import { ACTIVE_RUN_REPAIR_GROUP } from "./entries.js";
import { ActiveRunRepairSweeper } from "./entryRepair.js";
import {
  ActiveRunRecordValueError,
  ActiveRunStoreUnavailableError,
  ActiveRunStoreUnsupportedError,
  ActiveRunWriteCheckRefusedError,
} from "./errors.js";
import {
  ACTIVE_RUN_WRITE_KEY_COUNT,
  CONNECTIONS_KEY_POSITION,
  EDGES_KEY_POSITION,
  OUTFLOW_MARK_KEY_POSITION,
  activeRunBatchMembersEntryKey,
  activeRunChangeSequenceKey,
  activeRunChildrenEntryKey,
  activeRunConnectionsKey,
  activeRunEdgesKey,
  activeRunLifetimeKeys,
  activeRunParentSpanEntryKey,
  activeRunRecordKey,
  activeRunRepairLeaseKey,
  activeRunSpanEntryKey,
  activeRunUnsettledStreamKey,
  activeRunUnsettledRunsKeyForRun,
  activeRunUnsettledStreamKeyForRun,
  activeRunWaitpointIndexKey,
  activeRunWriteKeys,
} from "./keys.js";
import { removeWaitpointIndexEntries } from "./blockEdges.js";
import { ActiveRunNotHeldError } from "./notHeldAnswer.js";
import { decodeActiveRunRecord, encodeActiveRunRecord } from "./record.js";
import { ACTIVE_RUN_FINAL_STATUSES } from "./scripts.js";
import { ActiveRunScriptRunner } from "./scriptRunner.js";
import {
  commitActiveRunUnit,
  readActiveRunRecord,
  writeActiveRun,
  type ActiveRunUnit,
} from "./activeRunWrite.js";
import type { ActiveRunStoreContext } from "./context.js";
import { reproduceActiveRunWindow, stageActiveRunEntry } from "./snapshotState.js";
// The engine's resolver, imported from its source: the engine depends on this package, so this
// package cannot depend on the engine.
import { createCompletedWaitpointResolver } from "../../../run-engine/src/engine/systems/completedWaitpointResolver.js";

// A client that never connects: lazy, and nothing may send a command on it.
function idleClient() {
  return createRedisClient({ host: "127.0.0.1", port: 1, lazyConnect: true });
}

// An argument that throws on any read.
const untouchable = new Proxy(
  {},
  {
    get: () => {
      throw new Error("argument read");
    },
    has: () => {
      throw new Error("argument read");
    },
    ownKeys: () => {
      throw new Error("argument read");
    },
  }
);

const RUN_IDS = [
  "cm3x9k2l80001qz7v5h4f2a1b",
  "clz0q8w3e0000mk08abcd1234",
  "0123456789abcdefghijklmna1",
  "v0u1t2s3r4q5p6o7n8m9l0k1b1",
  "0123456789abcdefghijklmnk2",
  "v0u1t2s3r4q5p6o7n8m9l0k1z2",
  ...Array.from({ length: 8 }, () => generateRunOpsId()),
  ...Array.from({ length: 8 }, (_, i) => generateRunOpsIdV2("abcdefgh"[i])),
];

// The operations this store serves.
const READ_ARGUMENTS: ReadonlySet<string> = new Set([
  "createRun",
  "findRun",
  "findRunOrThrow",
  "findRunOnPrimary",
  "findRuns",
  "findRunsByIds",
  "createExecutionSnapshot",
  "findLatestExecutionSnapshot",
  "findExecutionSnapshot",
  "findManyExecutionSnapshots",
  "findSnapshotCompletedWaitpointIds",
  "findSnapshotCompletedWaitpointIdsWithPresence",
  "readSnapshotRoute",
  "settlePendingUnit",
  "createStateHeldCheckpoint",
  "blockRunWithWaitpointEdges",
  "findManyTaskRunWaitpoints",
  "deleteManyTaskRunWaitpoints",
  "findWaitpointConnectedRunIds",
  "countPendingWaitpoints",
  "countPendingWaitpointsWithPresence",
  "getWaitpointKeyScope",
  "getWaitpointKeyScopes",
  "findWaitpoint",
  "findWaitpointOnPrimary",
  "findTaskRunAttempt",
  "findTaskRunCheckpointById",
  "findBatchTaskRunById",
  "findBatchTaskRunOptionsById",
  "findBatchTaskRunByFriendlyId",
  "findBatchTaskRunByIdempotencyKey",
  "findManyWaitpoints",
  "findManyWaitpointTags",
  "countBatchTaskRunItems",
  "clearIdempotencyKey",
  "findRunsByIdempotencyKeys",
  "runInTransaction",
  "lockRunToWorker",
  "requeueRun",
  "startAttempt",
  "recordRetryOutcome",
  "completeAttemptSuccess",
  "failRunPermanently",
  "suspendForCheckpoint",
  "resumeFromCheckpoint",
  "markRunWaitpointsOnStore",
  "updateMetadata",
  "pushTags",
  "pushRealtimeStream",
  "recordBulkActionMembership",
  "createFailedRun",
  "cancelRun",
  "expireRun",
  "parkPendingVersion",
  "promotePendingVersionRuns",
  "expireParkedRun",
  "rescheduleRun",
  "enqueueDelayedRun",
  "rewriteDebouncedRun",
]);
const REFUSED_OPERATIONS = RUN_STORE_METHOD_NAMES.filter((name) => !READ_ARGUMENTS.has(name));

describe("active run store keys", () => {
  // Catches: a record or change sequence key that leaves the run's slot, so one script cannot
  // change the record with the run's snapshot keys and residency marker.
  it.each(RUN_IDS)("%s keeps its keys in the run's slot", (runId) => {
    const tag = partitionTag(runToPartition(runId));
    const record = activeRunRecordKey(runId);
    const changeSequence = activeRunChangeSequenceKey(runId);
    expect(record).toBe(`arun:v1:rec:{${tag}}:${runId}`);
    expect(changeSequence).toBe(`arun:v1:cs:{${tag}}:${runId}`);
    for (const key of [record, changeSequence]) {
      expect(slotOf(key)).toBe(slotOf(snapshotKeys(runId).e));
      expect(slotOf(key)).toBe(slotOf(residencyKey(runId)));
    }
  });

  // Catches: a span entry whose slot comes from the environment alone, so one environment's span
  // entries all land on one node, or entry and stream keys in another shape.
  it("places the entries by span, parent span and run", () => {
    const environmentId = "env_balance";
    const spanIds = Array.from({ length: 50 }, (_, i) => `span_${i}`);
    for (const spanId of spanIds) {
      const tag = partitionTag(runToPartition(`${environmentId}:${spanId}`));
      expect(activeRunSpanEntryKey(environmentId, spanId)).toBe(
        `arun:v1:span:{${tag}}:${environmentId}:${spanId}`
      );
    }
    const slots = new Set(
      spanIds.map((spanId) => slotOf(activeRunSpanEntryKey(environmentId, spanId)))
    );
    expect(slots.size).toBeGreaterThan(1);
    expect(activeRunParentSpanEntryKey("parent_x")).toBe(
      `arun:v1:pspan:{${partitionTag(runToPartition("parent_x"))}}:parent_x`
    );
    for (const runId of RUN_IDS) {
      expect(activeRunUnsettledStreamKeyForRun(runId)).toBe(
        `arun:v1:unsettled:{${partitionTag(runToPartition(runId))}}`
      );
      expect(slotOf(activeRunUnsettledStreamKeyForRun(runId))).toBe(
        slotOf(activeRunRecordKey(runId))
      );
    }
  });

  // Catches: a children entry outside its parent's slot, a members entry whose slot comes from the
  // environment, or either in another shape.
  it("keys of children and batch members", () => {
    for (const runId of RUN_IDS) {
      const tag = partitionTag(runToPartition(runId));
      expect(activeRunChildrenEntryKey(runId)).toBe(`arun:v1:children:{${tag}}:${runId}`);
      expect(slotOf(activeRunChildrenEntryKey(runId))).toBe(slotOf(activeRunRecordKey(runId)));
    }
    const batchId = "batch_keys";
    const tag = partitionTag(runToPartition(batchId));
    const environments = Array.from({ length: 50 }, (_, i) => `env_${i}`);
    for (const environmentId of environments) {
      expect(activeRunBatchMembersEntryKey(environmentId, batchId)).toBe(
        `arun:v1:batch:{${tag}}:${environmentId}:${batchId}`
      );
    }
    const slots = new Set(
      environments.map((environmentId) =>
        slotOf(activeRunBatchMembersEntryKey(environmentId, batchId))
      )
    );
    expect([...slots]).toEqual([slotOf(`{${tag}}`)]);
  });

  // Catches: a refused operation that reads its arguments or sends a command before it refuses.
  it.each(REFUSED_OPERATIONS)("%s refuses without reading its arguments", async (name) => {
    const client = idleClient();
    try {
      const store = new ActiveRunStore({ client });
      const operation = (store as unknown as Record<string, (...args: unknown[]) => unknown>)[name];
      let result: unknown;
      try {
        result = operation.call(store, untouchable, untouchable, untouchable, untouchable);
      } catch (error) {
        result = error;
      }
      const synchronous = name === "getWaitpointKeyScope" || name === "getWaitpointKeyScopes";
      expect(result instanceof Promise).toBe(!synchronous);
      const refusal = synchronous ? result : await (result as Promise<unknown>).catch((e) => e);
      expect(refusal).toBeInstanceOf(ActiveRunStoreUnsupportedError);
      expect((refusal as ActiveRunStoreUnsupportedError).operation).toBe(name);
      expect(client.status).toBe("wait");
    } finally {
      client.disconnect();
    }
  });

  // Catches: a read by id of a shape this store does not serve that reads the record before it
  // refuses, or refuses with another error, or answers a missing run instead of refusing.
  it.each([
    [
      "a select naming runtimeEnvironment",
      (store: ActiveRunStore, runId: string) =>
        store.findRun({ id: runId }, { select: { id: true, runtimeEnvironment: true } }),
    ],
    [
      "an include naming runtimeEnvironment",
      (store: ActiveRunStore, runId: string) =>
        store.findRun({ id: runId }, { include: { runtimeEnvironment: true } }),
    ],
    [
      "a where naming runtimeEnvironment",
      (store: ActiveRunStore, runId: string) =>
        store.findRun({ id: runId, runtimeEnvironment: { id: "env_other" } }),
    ],
    [
      "a public id without its prefix and a select naming runtimeEnvironment",
      (store: ActiveRunStore, runId: string) =>
        store.findRun({ friendlyId: runId }, { select: { id: true, runtimeEnvironment: true } }),
    ],
  ])("findRun for an unknown id with %s refuses before any command", async (_, read) => {
    const client = idleClient();
    try {
      const store = new ActiveRunStore({ client });
      const refusal = await read(store, generation3RunId()).then(
        () => undefined,
        (error: unknown) => error
      );
      expect(refusal).toBeInstanceOf(ActiveRunStoreUnsupportedError);
      expect((refusal as ActiveRunStoreUnsupportedError).operation).toBe("findRun");
      expect(client.status).toBe("wait");
    } finally {
      client.disconnect();
    }
  });

  // Catches: a read not retried after a real command timeout, or retried after delays other than
  // the snapshot store's 50 ms and then 150 ms.
  redisTest("retries a timed-out read after 50 ms and then 150 ms", async ({ redisOptions }) => {
    const client = createRedisClient({ ...redisOptions, commandTimeout: 100 });
    const admin = createRedisClient(redisOptions);
    try {
      await client.ping();
      const logger = new Logger("test", "error");
      // Observes the waits the runner schedules; the call goes through to the logger.
      const debug = vi.spyOn(logger, "debug");
      const runner = new ActiveRunScriptRunner(client, logger);
      const started: number[] = [];
      const failed: number[] = [];
      // Redis holds every command from every client for a second, so each GET times out.
      await admin.call("CLIENT", "PAUSE", "1000", "ALL");
      const failure = await runner
        .read("run_retry", "readTimedOut", async () => {
          started.push(performance.now());
          try {
            return await client.get("run_retry");
          } catch (error) {
            failed.push(performance.now());
            throw error;
          }
        })
        .catch((e) => e);

      expect(failure).toBeInstanceOf(SnapshotReadUnavailableError);
      expect((failure as SnapshotReadUnavailableError).retriable).toBe(true);
      expect(String((failure as SnapshotReadUnavailableError).cause)).toContain(
        "Command timed out"
      );
      expect(started).toHaveLength(3);
      expect(debug.mock.calls.map(([, fields]) => fields?.delayMs)).toEqual([50, 150]);
      // A timer never fires early, so each wait lasted at least the delay scheduled for it. A late
      // timer on a busy runner only makes a wait longer.
      const waits = [started[1] - failed[0], started[2] - failed[1]];
      expect(waits[0]).toBeGreaterThanOrEqual(45);
      expect(waits[1]).toBeGreaterThanOrEqual(145);
    } finally {
      // Answered once the pause ends, so no command is left held when the clients close.
      await admin.ping();
      client.disconnect();
      admin.disconnect();
    }
  });
});

async function startActiveRunCluster(): Promise<{ cluster: LocalRedisCluster; client: Cluster }> {
  const cluster = await startLocalRedisCluster();
  const client = createRedisClusterClient({ nodes: cluster.nodes });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await client.set("{probe}ready", "1");
      return { cluster, client };
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

// The run's nine keys, each from its own function.
function runKeys(runId: string) {
  const snapshot = snapshotKeys(runId);
  return {
    record: activeRunRecordKey(runId),
    changeSequence: activeRunChangeSequenceKey(runId),
    pending: pendingChangeKey(runId),
    pendingIndex: pendingChangeIndexKeyForRun(runId),
    e: snapshot.e,
    idx: snapshot.idx,
    cur: snapshot.cur,
    seq: snapshot.seq,
    residency: residencyKey(runId),
  };
}

async function runState(client: Cluster, runId: string) {
  const keys = runKeys(runId);
  return {
    record: await client.hgetall(keys.record),
    changeSequence: await client.get(keys.changeSequence),
    pending: await client.hgetall(keys.pending),
    indexScore: await client.zscore(keys.pendingIndex, runId),
    e: await client.hgetall(keys.e),
    idx: await client.zrange(keys.idx, 0, -1, "WITHSCORES"),
    cur: await client.get(keys.cur),
    seq: await client.hgetall(keys.seq),
    residency: await client.get(keys.residency),
  };
}

// The keys a command names: a script call's KEYS, otherwise its first argument.
function keysOf(command: MonitoredCommand): string[] {
  if (command.name === "eval" || command.name === "evalsha") {
    return command.args.slice(2, 2 + Number(command.args[1]));
  }
  if (command.name === "time") return [];
  return command.args.slice(0, 1);
}

// The commands a client sends when it opens a connection to a node (its ready check), not for a read.
const CONNECTION_COMMANDS: ReadonlySet<string> = new Set(["info", "cluster", "client", "ping"]);

// Each command a store sent, as one string, without the connection handshake.
function sentCommands(commands: MonitoredCommand[]): string[] {
  return commands
    .filter((command) => !CONNECTION_COMMANDS.has(command.name))
    .map((command) => [command.name, ...command.args].join(" "));
}

type SentOnNode = { port: number; command: string };

// One node's MONITOR stream keeps the order that node ran its commands in, but the streams of
// several nodes reach the test in no fixed order. So the commands sent are compared as a multiset,
// and the commands each node received in the order `expected` lists them.
function expectSentByNode(sent: SentOnNode[], expected: string[], label?: string): void {
  expect(sent.map((s) => s.command).sort(), label).toEqual([...expected].sort());
  for (const port of new Set(sent.map((s) => s.port))) {
    const onNode = sent.filter((s) => s.port === port).map((s) => s.command);
    expect(onNode, label).toEqual(expected.filter((command) => onNode.includes(command)));
  }
}

const LIFETIME_COMMANDS = new Set([
  "expire",
  "pexpire",
  "expireat",
  "pexpireat",
  "setex",
  "psetex",
  "getex",
]);

function setsLifetime(command: MonitoredCommand): boolean {
  if (LIFETIME_COMMANDS.has(command.name)) return true;
  return (
    command.name === "set" &&
    command.args.some((arg) => ["ex", "px", "exat", "pxat"].includes(arg.toLowerCase()))
  );
}

// The run's completed-waitpoint cycle keys wp:1 to wp:<count>, built from `e` as the frame builds them.
function cycleKeys(runId: string, count: number): string[] {
  const base = snapshotKeys(runId).e.slice(0, -2);
  return Array.from({ length: count }, (_, i) => `${base}:wp:${i + 1}`);
}

async function cycleCount(client: Cluster, runId: string): Promise<number> {
  return Number((await client.hget(snapshotKeys(runId).seq, "c")) ?? "0");
}

function waitpointRecord(id: string): CompletedWaitpointRecord {
  return {
    id,
    friendlyId: `waitpoint_${id}`,
    type: "MANUAL",
    completedAt: "2026-03-01T10:30:00.000Z",
    outputType: "application/json",
    outputIsError: false,
    output: { inline: `{"id":"${id}"}` },
  };
}

// The production completed-waitpoint resolver, reading completing runs through `runStore`, with an
// observer that keeps the context of every call and calls through.
function observedResolver(runStore: ActiveRunStore) {
  const calls: Array<{ organizationId: string }> = [];
  const resolver = createCompletedWaitpointResolver(runStore);
  const resolve = (args: Parameters<typeof resolver>[0], context: { organizationId: string }) => {
    calls.push(context);
    return resolver(args);
  };
  return { calls, resolve };
}

const FINAL_RUN_STATUSES = [
  "CANCELED",
  "INTERRUPTED",
  "COMPLETED_SUCCESSFULLY",
  "COMPLETED_WITH_ERRORS",
  "SYSTEM_FAILURE",
  "CRASHED",
  "EXPIRED",
  "TIMED_OUT",
] as const;

// Snapshot times far from the test's clock.
const at = (seconds: number) => new Date(Date.UTC(2026, 2, 1, 11, 0, seconds));

function birthInput(runId: string, data: Partial<CreateRunData> = {}) {
  return buildActiveRunCreateInput(runId, {
    data,
    snapshot: { id: `birth_${runId}`, createdAt: at(0) },
  });
}

function checkpointInput(runId: string, id: string): StateHeldCheckpointInput {
  return {
    id,
    friendlyId: `checkpoint_${id}`,
    type: "DOCKER",
    location: `location_${id}`,
    imageRef: `image_${id}`,
    reason: "suspend",
    projectId: `proj_${runId}`,
    runtimeEnvironmentId: `env_${runId}`,
  };
}

const route = (runId: string): SnapshotRouteWire => ({
  version: 1,
  residency: "redis-primary",
  organizationId: `org_${runId}`,
});

// The engine's window read after a cursor.
const windowAfter = (runId: string, cursor: Date) => ({
  where: { runId, isValid: true, createdAt: { gt: cursor } },
  include: { checkpoint: true },
  orderBy: { createdAt: "desc" as const },
  take: 50,
});

// The client, logging `send <command> <arguments>` when a named command is asked of it and
// `reply <command> <arguments>` when its reply arrives. No command is changed.
function recordingClient(client: Cluster, names: ReadonlySet<string>, events: string[]): Cluster {
  return new Proxy(client, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (typeof key !== "string" || !names.has(key)) return value.bind(target);
      return async (...args: unknown[]) => {
        const label = [key, ...args].join(" ");
        events.push(`send ${label}`);
        const reply = await value.apply(target, args);
        events.push(`reply ${label}`);
        return reply;
      };
    },
  });
}

// Whether the commands hold `expected` ([name, first argument]) in order, as a subsequence.
function subsequenceOf(commands: MonitoredCommand[], expected: Array<[string, string]>): boolean {
  let position = 0;
  for (const command of commands) {
    const [name, key] = expected[position] ?? [];
    if (command.name === name && command.args[0] === key) position++;
  }
  return position === expected.length;
}

// A store that records each operation called on it and calls through to `store`.
function recordingStore(store: RunStore, calls: string[]): RunStore {
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(prop));
        return value.apply(target, args);
      };
    },
  });
}

// A create input whose run has its own span id, `span_<run id>`, and the given parent span id: the
// fixture's defaults are shared by every run of the file.
function spannedInput(
  runId: string,
  parentSpanId: string | undefined,
  data: Partial<CreateRunData> = {}
) {
  return buildActiveRunCreateInput(runId, {
    data: { spanId: `span_${runId}`, parentSpanId, ...data },
  });
}

// The ids of the entries of the run's unsettled stream that name it.
async function unsettledEntries(client: Cluster, runId: string): Promise<string[]> {
  const rows = (await client.xrange(activeRunUnsettledStreamKeyForRun(runId), "-", "+")) as Array<
    [string, string[]]
  >;
  return rows
    .filter(([, fields]) => fields[0] === "runId" && fields[1] === runId)
    .map(([id]) => id);
}

// The calls a client sent, without the handshake or the commands scripts ran. A script call
// retried after NOSCRIPT (an `evalsha`, then an `eval` with the same keys on the same node) is one.
function clientCalls(commands: MonitoredCommand[]): MonitoredCommand[] {
  const calls: MonitoredCommand[] = [];
  for (const command of commands) {
    if (command.script || CONNECTION_COMMANDS.has(command.name)) continue;
    const previous = [...calls].reverse().find((c) => c.port === command.port);
    if (
      command.name === "eval" &&
      previous?.name === "evalsha" &&
      keysOf(previous).join(" ") === keysOf(command).join(" ")
    ) {
      continue;
    }
    calls.push(command);
  }
  return calls;
}

// A unit's QUEUED snapshot after its requeue.
const queuedSnapshot = (
  runId: string,
  id: string,
  previous: string,
  extra: Partial<CreateExecutionSnapshotInput> = {}
) =>
  buildActiveRunSnapshotInput(runId, {
    id,
    createdAt: at(30),
    previousSnapshotId: previous,
    run: { id: runId, status: "PENDING" },
    snapshot: { executionStatus: "QUEUED", description: "Run was QUEUED" },
    ...extra,
  });

// Gives every key of the run that exists a lifetime, as "snapshot transitions" does, before a
// measured write.
async function beforeMeasuredWrite(client: Cluster, runId: string) {
  const keys = runKeys(runId);
  const existed: string[] = [];
  for (const key of [
    ...[keys.record, keys.changeSequence, keys.e, keys.idx, keys.cur, keys.seq, keys.residency],
    ...cycleKeys(runId, await cycleCount(client, runId)),
  ]) {
    if ((await client.exists(key)) === 0) continue;
    await client.pexpire(key, 600_000);
    expect(await client.pttl(key)).toBeGreaterThan(0);
    existed.push(key);
  }
  return { existed, sequence: Number(await client.get(keys.changeSequence)) };
}

// One committed write: the change sequence one higher, its pending change, no lifetime left, and a
// command log in the run's slot with no SCAN, KEYS or lifetime.
async function expectOneCommit(
  client: Cluster,
  runId: string,
  label: string,
  before: { existed: string[]; sequence: number },
  commands: MonitoredCommand[]
) {
  const keys = runKeys(runId);
  const tag = `{${partitionTag(runToPartition(runId))}}`;
  expect(await client.get(keys.changeSequence), label).toBe(String(before.sequence + 1));
  const pending = parsePendingChange(Object.entries(await client.hgetall(keys.pending)).flat());
  expect(pending?.changeSequence, label).toBe(BigInt(before.sequence + 1));
  expect(pending?.includesCreation, label).toBe(false);
  expect(await client.zscore(keys.pendingIndex, runId), label).not.toBeNull();
  for (const key of [...before.existed, ...cycleKeys(runId, await cycleCount(client, runId))]) {
    expect([await client.exists(key), await client.pttl(key)], `${label}: ${key}`).toEqual([1, -1]);
  }
  for (const command of commands.filter((c) => !CONNECTION_COMMANDS.has(c.name))) {
    for (const key of keysOf(command)) expect(key, label).toContain(tag);
    expect(["scan", "keys"], label).not.toContain(command.name);
    expect(setsLifetime(command), `${label}: ${command.name}`).toBe(false);
  }
}

// The commands recorded from `from` until a mark sent now.
async function commandsSince(monitor: CommandMonitor, from: number): Promise<MonitoredCommand[]> {
  const to = await monitor.mark();
  return monitor.commands().slice(from, to);
}

const isScript = (command: MonitoredCommand) => ["eval", "evalsha"].includes(command.name);

// The `select` of `startAttempt` in the engine's `RunAttemptSystem.startRunAttempt`, copied.
const START_ATTEMPT_SELECT = {
  id: true,
  createdAt: true,
  updatedAt: true,
  executedAt: true,
  baseCostInCents: true,
  projectId: true,
  organizationId: true,
  friendlyId: true,
  lockedById: true,
  lockedQueueId: true,
  queue: true,
  attemptNumber: true,
  status: true,
  ttl: true,
  metadata: true,
  metadataType: true,
  machinePreset: true,
  payload: true,
  payloadType: true,
  runTags: true,
  isTest: true,
  replayedFromTaskRunFriendlyId: true,
  idempotencyKey: true,
  idempotencyKeyOptions: true,
  startedAt: true,
  maxAttempts: true,
  taskVersion: true,
  maxDurationInSeconds: true,
  usageDurationMs: true,
  costInCents: true,
  traceContext: true,
  priorityMs: true,
  batchId: true,
  realtimeStreamsVersion: true,
  runtimeEnvironmentId: true,
  parentTaskRunId: true,
  rootTaskRunId: true,
  workerQueue: true,
  region: true,
  taskEventStore: true,
} as const;

const FIRST_ATTEMPT = {
  attemptNumber: 1,
  executedAt: at(2),
  isWarmStart: false,
  annotations: { triggerSource: "sdk", workerCell: "cell-b" },
};

const STATUS_SELECT = { select: { id: true, status: true } };

// Created, then locked on its birth entry (head `lock_<run id>`).
async function createdAndLocked(store: RunStore, runId: string, data: Partial<CreateRunData> = {}) {
  await store.createRun(birthInput(runId, data));
  await store.lockRunToWorker(
    runId,
    buildActiveRunLockInput(runId, {
      snapshot: { id: `lock_${runId}`, createdAt: at(1), previousSnapshotId: `birth_${runId}` },
    })
  );
}

// The feed consumed the run's pending change, so the next one is the measured write's own.
async function consumedPendingChange(client: Cluster, runId: string) {
  await client.del(pendingChangeKey(runId));
  await client.zrem(pendingChangeIndexKeyForRun(runId), runId);
}

// The engine's attempt-start unit: the attempt and its EXECUTING snapshot.
function attemptStartUnit(
  store: RunStore,
  runId: string,
  snapshot: { id?: string; previous?: string } = {}
) {
  return store.runInTransaction(runId, async (unit, tx) => {
    const run = await unit.startAttempt(runId, FIRST_ATTEMPT, { select: START_ATTEMPT_SELECT }, tx);
    await unit.createExecutionSnapshot(
      buildActiveRunSnapshotInput(runId, {
        id: snapshot.id ?? `exec_${runId}`,
        createdAt: at(2),
        previousSnapshotId: snapshot.previous ?? `lock_${runId}`,
      }),
      tx
    );
    return run;
  });
}

const completionOf = (runId: string, snapshot: Record<string, unknown> = {}) =>
  buildActiveRunCompletionInput(runId, {
    snapshot: { id: `fin_${runId}`, createdAt: at(3), ...snapshot },
  });

const failureOf = (status: TaskRunStatus) => ({
  status,
  completedAt: at(4),
  error: { type: "INTERNAL_ERROR" as const, code: "TASK_RUN_CRASHED" as const, message: "crashed" },
  usageDurationMs: 2_000,
  costInCents: 1.5,
});

function fieldOf(fields: string[], name: string): string | undefined {
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i] === name) return fields[i + 1];
  return undefined;
}

// The entries of the run's partition's outflow stream whose `runId` is the run's.
async function outflowEntries(client: Cluster, runId: string): Promise<Array<[string, string[]]>> {
  const rows = (await client.xrange(outflowStreamKeyForRun(runId), "-", "+")) as Array<
    [string, string[]]
  >;
  return rows.filter(([, fields]) => fieldOf(fields, "runId") === runId);
}

// Listed: the mark, exactly one entry whose fields are the run id and the record's organisation,
// and the mark naming that entry. Answers the entry's id.
async function expectListed(client: Cluster, runId: string, label: string): Promise<string> {
  const entries = await outflowEntries(client, runId);
  expect(entries.length, label).toBe(1);
  const [[entryId, fields]] = entries;
  expect(await client.hget(activeRunRecordKey(runId), "organizationId"), label).toBe(
    `org_${runId}`
  );
  expect(fields, label).toEqual(["runId", runId, "organizationId", `org_${runId}`]);
  expect(await client.get(outflowMarkKey(runId)), label).toBe(entryId);
  return entryId;
}

async function expectUnlisted(client: Cluster, runId: string, label: string) {
  expect(await client.exists(outflowMarkKey(runId)), label).toBe(0);
  expect(await outflowEntries(client, runId), label).toEqual([]);
}

// The commands a script ran on the mark or the run's outflow stream that list the run.
const listingCommands = (commands: MonitoredCommand[], runId: string) =>
  commands.filter(
    (c) =>
      (c.name === "xadd" && c.args[0] === outflowStreamKeyForRun(runId)) ||
      (c.name === "set" && c.args[0] === outflowMarkKey(runId))
  );

// Standing for the overlap: clears the mark and settles the entry it names.
const CLEAR_MARK_LUA = `${OUTFLOW_MARK_LUA}
outflowClearMark(KEYS[1], KEYS[2], ARGV[1])
return 1`;

describe.skipIf(!hasLocalRedisServer())("active run store on a local cluster", () => {
  let cluster: LocalRedisCluster;
  let client: Cluster;
  let monitor: CommandMonitor;
  let store: ActiveRunStore;

  beforeAll(async () => {
    ({ cluster, client } = await startActiveRunCluster());
    monitor = await monitorCommands(cluster.nodes);
    store = new ActiveRunStore({ client });
  });

  afterAll(async () => {
    await monitor?.stop();
    await client?.quit();
    await cluster?.stop();
  });

  // Catches: a create that keeps a one-time-use token record or places the run by its token, so a
  // second run with the same token is refused here.
  it("no token record", async () => {
    const first = generation3RunId();
    const second = generation3RunId();
    const token = `token_${first}`;
    const from = await monitor.mark();
    await store.createRun(buildActiveRunCreateInput(first, { data: { oneTimeUseToken: token } }));
    const to = await monitor.mark();
    const commands = monitor.commands().slice(from, to);
    // The token is in no key and in no argument, save the script call's own arguments and the
    // record's oneTimeUseToken column.
    const carriers = commands.filter((c) => c.args.some((arg) => arg.includes(token)));
    expect(carriers.length).toBeGreaterThan(0);
    for (const command of carriers) {
      if (!command.script && (command.name === "evalsha" || command.name === "eval")) {
        expect(keysOf(command).filter((key) => key.includes(token))).toEqual([]);
        continue;
      }
      expect([command.name, command.args[0]]).toEqual(["hset", activeRunRecordKey(first)]);
      const positions = command.args.flatMap((arg, i) => (arg.includes(token) ? [i] : []));
      expect(positions.map((i) => [command.args[i - 1], command.args[i]])).toEqual([
        ["oneTimeUseToken", token],
      ]);
    }

    await store.createRun(buildActiveRunCreateInput(second, { data: { oneTimeUseToken: token } }));
    for (const runId of [first, second]) {
      const run = await store.findRun({ id: runId });
      expect(run?.oneTimeUseToken).toBe(token);
    }
  });

  // Catches: a create whose caller had an error (the node stalled past the command timeout) still
  // writing the run once the node runs the queued script, leaving a run that never progresses.
  it("a create that runs after its caller's error writes nothing", async () => {
    const timedClient = createRedisClusterClient({
      nodes: cluster.nodes,
      redisOptions: { commandTimeout: 300 },
    });
    try {
      const refusals: string[] = [];
      const timedStore = new ActiveRunStore({
        client: timedClient,
        metrics: { recordWriteRefused: (refusal) => refusals.push(refusal) },
      });
      const runId = generation3RunId();
      const recordKey = activeRunRecordKey(runId);
      await timedClient.exists(recordKey);
      for (const node of client.nodes("master")) await node.call("CLIENT", "PAUSE", "1500", "ALL");
      const error = await timedStore.createRun(buildActiveRunCreateInput(runId)).catch((e) => e);
      // Catches: an outcome-unknown create (sent, no reply) answered as a refusal, which a caller
      // may redo, so the run could be created twice.
      expect(error).toBeInstanceOf(SnapshotWriteUnavailableError);
      expect(error).not.toBeInstanceOf(ActiveRunStoreUnavailableError);
      expect(error.phase).toBe("finalize");
      // The same connection answers in order, so once it answers, the queued script has run.
      let held: number | undefined;
      const deadline = Date.now() + 10_000;
      while (held === undefined && Date.now() < deadline) {
        held = await timedClient.exists(recordKey).catch(() => undefined);
      }
      expect(held).toBe(0);
      expect(await client.exists(activeRunChangeSequenceKey(runId))).toBe(0);
      expect(refusals).toEqual([]);
    } finally {
      timedClient.disconnect();
    }
  });

  // Catches: a create refused after its deadline thrown as an outcome-unknown error, so the route
  // answers it as a server fault, or not counted, for any create input the store takes.
  it("a create refused after its deadline is not applied and is counted", async () => {
    // A deadline 1,000 ms after sending; the script runs about 1,500 ms after sending and its reply
    // comes before the 2,000 ms timeout.
    const timedClient = createRedisClusterClient({
      nodes: cluster.nodes,
      redisOptions: { commandTimeout: 2_000 },
    });
    try {
      const refusals: string[] = [];
      const timedStore = new ActiveRunStore({
        client: timedClient,
        metrics: { recordWriteRefused: (refusal) => refusals.push(refusal) },
      });
      const inputs: Array<[string, (runId: string) => CreateRunInput]> = [
        ["plain", (runId) => buildActiveRunCreateInput(runId)],
        ["delayed", (runId) => buildActiveRunDelayedInput(runId, at(30))],
        [
          "debounced",
          (runId) => {
            const input = buildActiveRunDelayedInput(runId, at(30));
            return {
              ...input,
              data: { ...input.data, debounce: { key: "debounce", delay: "5s" } },
            };
          },
        ],
        [
          "keyed",
          (runId) =>
            birthInput(runId, {
              idempotencyKey: `key_${runId}`,
              idempotencyKeyExpiresAt: new Date("2026-03-02T12:00:00.000Z"),
              idempotencyKeyOptions: { key: "user-key", scope: "global" },
            }),
        ],
      ];
      for (const [label, input] of inputs) {
        const runId = generation3RunId();
        await timedClient.exists(activeRunRecordKey(runId));
        refusals.length = 0;
        for (const node of client.nodes("master")) {
          await node.call("CLIENT", "PAUSE", "1500", "ALL");
        }
        const error: any = await timedStore.createRun(input(runId)).catch((e) => e);
        expect(error, label).toBeInstanceOf(ActiveRunStoreUnavailableError);
        expect(error, label).toBeInstanceOf(SnapshotWriteUnavailableError);
        expect([error.phase, error.refusal, error.cause], label).toEqual([
          "transaction",
          "deadline",
          undefined,
        ]);
        expect(refusals, label).toEqual(["deadline"]);
        expect(await client.exists(activeRunRecordKey(runId)), label).toBe(0);
        expect(await client.exists(activeRunChangeSequenceKey(runId)), label).toBe(0);
      }
    } finally {
      timedClient.disconnect();
    }
  });

  // Catches: a write script whose frame runs out of order (the pending change before the record),
  // skips a key's PERSIST, leaves the run's slot, sets a lifetime, records a pending change that
  // does not include the creation, or writes anything for a held run id. A later write adds its
  // own commands to a script between or after these without editing this test.
  it("the write frame", async () => {
    const runId = generation3RunId();
    const keys = runKeys(runId);
    const tag = `{${partitionTag(runToPartition(runId))}}`;
    expect(activeRunWriteKeys(runId)).toHaveLength(ACTIVE_RUN_WRITE_KEY_COUNT);

    const clock = Date.now();
    const from = await monitor.mark();
    await store.createRun(buildActiveRunCreateInput(runId));
    const to = await monitor.mark();
    const commands = monitor.commands().slice(from, to);

    // The script's commands hold this order as a subsequence.
    const expected: Array<[string, string | undefined, string?]> = [
      ["exists", keys.record],
      ["persist", keys.record],
      ["persist", keys.changeSequence],
      ["persist", keys.e],
      ["persist", keys.idx],
      ["persist", keys.cur],
      ["persist", keys.seq],
      ["persist", keys.residency],
      ["hset", keys.record],
      ["hset", keys.e],
      ["incr", keys.changeSequence],
      ["get", keys.changeSequence],
      ["time", undefined],
      ["zadd", keys.pendingIndex, "nx"],
      ["hset", keys.pending],
    ];
    const scripted = commands.filter((c) => c.script);
    let position = 0;
    const matched: string[] = [];
    for (const [name, key, flag] of expected) {
      while (
        position < scripted.length &&
        !(
          scripted[position].name === name &&
          (key === undefined || scripted[position].args[0] === key) &&
          (flag === undefined || scripted[position].args[1]?.toLowerCase() === flag)
        )
      ) {
        position++;
      }
      if (position === scripted.length) break;
      matched.push(`${name} ${key ?? ""}`.trim());
      position++;
    }
    expect(matched).toEqual(expected.map(([name, key]) => `${name} ${key ?? ""}`.trim()));

    // The fixture's span and parent span entries live in other slots ("entries at create").
    const entryWrite = (command: MonitoredCommand) =>
      (command.name === "set" &&
        command.args[0] === activeRunSpanEntryKey(`env_${runId}`, "span_create")) ||
      (command.name === "sadd" &&
        command.args[0] === activeRunParentSpanEntryKey("span_parent_create"));
    for (const command of commands) {
      if (!entryWrite(command)) for (const key of keysOf(command)) expect(key).toContain(tag);
      expect(["scan", "keys"]).not.toContain(command.name);
      expect(setsLifetime(command)).toBe(false);
    }

    // Committed together, with no lifetime.
    expect(await client.get(keys.changeSequence)).toBe("1");
    const pending = parsePendingChange(Object.entries(await client.hgetall(keys.pending)).flat());
    expect(pending).toMatchObject({ changeSequence: 1n, includesCreation: true });
    expect(Math.abs(pending!.committedAtMs - clock)).toBeLessThan(5_000);
    expect(await client.zscore(keys.pendingIndex, runId)).not.toBeNull();
    for (const key of Object.values(keys)) expect(await client.pttl(key)).toBe(-1);

    // A held run id writes nothing and answers as the run-ops Postgres store does.
    const before = await runState(client, runId);
    const onBirthResidency = vi.fn();
    const held = await store
      .createRun({
        ...buildActiveRunCreateInput(runId, { data: { payload: '{"second":true}' } }),
        onBirthResidency,
      })
      .catch((error) => error);
    expect(held).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(held.code).toBe("P2002");
    expect(held.meta.target).not.toContain("oneTimeUseToken");
    expect(await runState(client, runId)).toEqual(before);
    expect(onBirthResidency).not.toHaveBeenCalled();
  });

  // Catches: a first snapshot entry the snapshot store cannot read, or a run not born with its
  // snapshots in MemoryDB only.
  it("the birth entry", async () => {
    const runId = generation3RunId();
    const input = buildActiveRunCreateInput(runId, {
      snapshot: { id: `snapshot_${runId}`, createdAt: new Date("2026-03-01T10:00:00.301Z") },
    });
    const routes: SnapshotRoute[] = [];
    await store.createRun({ ...input, onBirthResidency: (route) => routes.push(route) });

    const snapshots = new RedisSnapshotStore({ client, completedTtlMs: 60_000 });
    expect(await snapshots.readBirthResidency(runId)).toBe("redis-primary");
    const entry = entryFromCreateRun(
      { id: input.snapshot.id!, runId, createdAt: input.snapshot.createdAt! },
      {
        ...input.snapshot,
        snapshotMetadata: metadataWithSnapshotResidency(
          input.snapshot.snapshotMetadata,
          "redis-primary"
        ) as Prisma.InputJsonObject,
      }
    );
    const latest = await snapshots.getLatest(runId);
    expect(latest).toMatchObject({ id: input.snapshot.id, seq: 1, isValid: true });
    expect(latest?.raw).toBe(JSON.stringify(entry));
    expect(routes).toEqual([
      { runId, organizationId: input.snapshot.organizationId, residency: "redis-primary" },
    ]);
  });

  // Catches: a read that answers a run it does not hold as it answers a held run whose filter fails,
  // names the wrong ids, operation or side, loses the held rows, or probes before its read; and a
  // set read that drops the misses or held rows of a round of 100 ids before its last, or keeps
  // only the held rows of the last round that has any.
  it("not held", async () => {
    const errorStore = new ActiveRunStore({ client, notHeldAnswer: "error" });
    const held = generation3RunId();
    const firstRoundHeld = generation3RunId();
    const gone = generation3RunId();
    const unknown = generation3RunId();
    await store.createRun(buildActiveRunCreateInput(held));
    await store.createRun(buildActiveRunCreateInput(firstRoundHeld));
    await store.createRun(buildActiveRunCreateInput(gone));
    const goneKeys = runKeys(gone);
    const { pendingIndex, ...perRunKeys } = goneKeys;
    await client.del(...Object.values(perRunKeys));
    await client.zrem(pendingIndex, gone);
    expect(await client.exists(...Object.values(perRunKeys))).toBe(0);
    const heldRow = await store.findRun({ id: held });
    expect(heldRow?.id).toBe(held);
    const firstRoundHeldRow = await store.findRun({ id: firstRoundHeld });
    expect(firstRoundHeldRow?.id).toBe(firstRoundHeld);

    const expectedReads: string[] = [];
    const reads = (...runIds: string[]) =>
      expectedReads.push(...runIds.map((runId) => `hgetall ${activeRunRecordKey(runId)}`));
    const from = await monitor.mark();

    for (const missing of [unknown, gone]) {
      const singleReads = [
        ["findRun", (s: ActiveRunStore) => s.findRun({ id: missing }), "replica"],
        ["findRun", (s: ActiveRunStore) => s.findRun({ friendlyId: `run_${missing}` }), "replica"],
        ["findRunOnPrimary", (s: ActiveRunStore) => s.findRunOnPrimary({ id: missing }), "primary"],
        ["findRunOrThrow", (s: ActiveRunStore) => s.findRunOrThrow({ id: missing }), "replica"],
      ] as const;
      for (const [operation, call, readFrom] of singleReads) {
        const error = await call(errorStore).catch((e: unknown) => e);
        reads(missing);
        expect(error, operation).toBeInstanceOf(ActiveRunNotHeldError);
        expect(error, operation).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
        expect(error, operation).toMatchObject({
          code: "P2025",
          name: "PrismaClientKnownRequestError",
          runIds: [missing],
          operation,
          readFrom,
          heldResult: undefined,
        });
        // The default store answers as today: null, or the P2025 findRunOrThrow throws.
        const answer = await call(store).catch((e: unknown) => e);
        reads(missing);
        if (operation === "findRunOrThrow") {
          expect(answer).toBeInstanceOf(ActiveRunNotHeldError);
          expect(answer).toMatchObject({ code: "P2025", runIds: [missing], operation, readFrom });
        } else {
          expect(answer, operation).toBeNull();
        }
      }
    }

    const setError = await errorStore
      .findRuns({ where: { id: { in: [held, unknown, gone, unknown, gone] } } })
      .catch((e: unknown) => e);
    reads(held, unknown, gone);
    expect(setError).toBeInstanceOf(ActiveRunNotHeldError);
    expect(setError).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(setError).toMatchObject({
      code: "P2025",
      name: "PrismaClientKnownRequestError",
      runIds: [unknown, gone],
      operation: "findRuns",
      readFrom: "replica",
      heldResult: [heldRow],
    });
    expect(await store.findRuns({ where: { id: { in: [held, unknown, gone, unknown] } } })).toEqual(
      [heldRow]
    );
    reads(held, unknown, gone);

    // A public id without its prefix names no run of this store: no read, and not "not held".
    expect(
      await errorStore.findRuns({ where: { friendlyId: { in: [`run_${held}`, unknown] } } })
    ).toEqual([heldRow]);
    reads(held);

    const mapError = await errorStore.findRunsByIds([held, unknown]).catch((e: unknown) => e);
    reads(held, unknown);
    expect(mapError).toBeInstanceOf(ActiveRunNotHeldError);
    expect(mapError).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(mapError).toMatchObject({
      code: "P2025",
      name: "PrismaClientKnownRequestError",
      runIds: [unknown],
      operation: "findRunsByIds",
      readFrom: "replica",
    });
    expect((mapError as ActiveRunNotHeldError).heldResult).toEqual(new Map([[held, heldRow]]));
    expect(await store.findRunsByIds([held, unknown])).toEqual(new Map([[held, heldRow]]));
    reads(held, unknown);

    // A set read past one round of 100 ids: misses in each of three rounds, a held run in each of
    // the first two. The answer names every round's misses and keeps both held rows, in read order.
    const manyIds = [
      gone,
      firstRoundHeld,
      ...Array.from({ length: 98 }, () => generation3RunId()),
      unknown,
      held,
      ...Array.from({ length: 98 }, () => generation3RunId()),
      ...Array.from({ length: 5 }, () => generation3RunId()),
    ];
    const manyMisses = manyIds.filter((id) => id !== held && id !== firstRoundHeld);
    const manySetError = await errorStore
      .findRuns({ where: { id: { in: manyIds } } })
      .catch((e: unknown) => e);
    reads(...manyIds);
    expect(manySetError).toBeInstanceOf(ActiveRunNotHeldError);
    expect((manySetError as ActiveRunNotHeldError).runIds).toEqual(manyMisses);
    expect((manySetError as ActiveRunNotHeldError).heldResult).toEqual([
      firstRoundHeldRow,
      heldRow,
    ]);
    const manyMapError = await errorStore.findRunsByIds(manyIds).catch((e: unknown) => e);
    reads(...manyIds);
    expect(manyMapError).toBeInstanceOf(ActiveRunNotHeldError);
    expect((manyMapError as ActiveRunNotHeldError).runIds).toEqual(manyMisses);
    expect((manyMapError as ActiveRunNotHeldError).heldResult).toEqual(
      new Map([
        [firstRoundHeld, firstRoundHeldRow],
        [held, heldRow],
      ])
    );

    // A held run whose filter fails gets the counterpart's answer under both forms.
    const elsewhere = { id: held, runtimeEnvironmentId: "env_other" };
    for (const s of [errorStore, store]) {
      expect(await s.findRun(elsewhere)).toBeNull();
      expect(await s.findRuns({ where: elsewhere })).toEqual([]);
      const thrown = await s.findRunOrThrow(elsewhere).catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      expect(thrown).toMatchObject({ code: "P2025" });
      expect(thrown).not.toBeInstanceOf(ActiveRunNotHeldError);
      reads(held, held, held);
    }

    const to = await monitor.mark();
    const sent = sentCommands(monitor.commands().slice(from, to));
    expect(sent.sort()).toEqual(expectedReads.sort());
  });

  // Catches: a set read with a `select` that reads each whole record (payload, output, metadata)
  // where it uses only the columns its select, `where` and `orderBy` name; one that leaves out a
  // column `where` or `orderBy` reads, so it filters or orders on a null; or one that answers
  // otherwise than the whole record's projection, or names a held run as not held.
  it("set reads with a select", async () => {
    const errorStore = new ActiveRunStore({ client, notHeldAnswer: "error" });
    const older = generation3RunId();
    const newer = generation3RunId();
    const unknown = generation3RunId();
    const environmentId = `env_${older}`;
    const payload = JSON.stringify({ large: "x".repeat(64 * 1024) });
    for (const [runId, createdAt] of [
      [older, new Date("2026-03-01T10:00:00.000Z")],
      [newer, new Date("2026-03-01T10:00:01.000Z")],
    ] as const) {
      await store.createRun(
        buildActiveRunCreateInput(runId, {
          data: { runtimeEnvironmentId: environmentId, payload, createdAt },
        })
      );
    }
    const olderRow = (await store.findRun({ id: older }))!;
    const newerRow = (await store.findRun({ id: newer }))!;
    const ids = [older, newer, unknown];

    // The reads of a call, each as its command, key and the fields it names, in key order: the
    // reads of a round go out together, to several nodes.
    const byKey = (a: { key: string }, b: { key: string }) => a.key.localeCompare(b.key);
    const readsOf = async (call: () => Promise<unknown>) => {
      const from = await monitor.mark();
      const outcome = await call().catch((e: unknown) => e);
      const to = await monitor.mark();
      const reads = monitor
        .commands()
        .slice(from, to)
        .filter((command) => !CONNECTION_COMMANDS.has(command.name))
        .map(({ name, args: [key = "", ...fields] }) => ({ name, key, fields: fields.sort() }))
        .sort(byKey);
      return { outcome, reads };
    };
    const hmgets = (runIds: string[], fields: string[]) =>
      runIds
        .map((runId) => ({
          name: "hmget",
          key: activeRunRecordKey(runId),
          fields: [...fields].sort(),
        }))
        .sort(byKey);

    const where = { id: { in: ids }, runtimeEnvironmentId: environmentId };
    const listFields = ["id", "status", "createdAt", "runtimeEnvironmentId"];
    const newestFirst = [
      { id: newer, status: newerRow.status },
      { id: older, status: olderRow.status },
    ];
    const listed = await readsOf(() =>
      errorStore.findRuns({ where, select: { status: true }, orderBy: { createdAt: "desc" } })
    );
    expect(listed.reads).toEqual(hmgets(ids, listFields));
    expect(listed.outcome).toBeInstanceOf(ActiveRunNotHeldError);
    expect(listed.outcome).toMatchObject({ runIds: [unknown], heldResult: newestFirst });
    const oldestFirst = await readsOf(() =>
      store.findRuns({ where, select: { status: true }, orderBy: { createdAt: "asc" } })
    );
    expect(oldestFirst.reads).toEqual(hmgets(ids, listFields));
    expect(oldestFirst.outcome).toEqual([...newestFirst].reverse());

    // A held run whose `where` column differs is filtered out, not answered from a null column.
    const elsewhere = await readsOf(() =>
      store.findRuns({
        where: { id: { in: [older, newer] }, runtimeEnvironmentId: "env_other" },
        select: { status: true },
      })
    );
    expect(elsewhere.reads).toEqual(
      hmgets([older, newer], ["id", "status", "runtimeEnvironmentId"])
    );
    expect(elsewhere.outcome).toEqual([]);

    const byIds = await readsOf(() =>
      errorStore.findRunsByIds(ids, { select: { status: true, metadata: true } })
    );
    expect(byIds.reads).toEqual(hmgets(ids, ["id", "status", "metadata"]));
    expect(byIds.outcome).toBeInstanceOf(ActiveRunNotHeldError);
    expect(byIds.outcome).toMatchObject({ runIds: [unknown] });
    expect((byIds.outcome as ActiveRunNotHeldError).heldResult).toEqual(
      new Map([
        [older, { status: olderRow.status, metadata: olderRow.metadata }],
        [newer, { status: newerRow.status, metadata: newerRow.metadata }],
      ])
    );

    // With no select, the whole record is the answer and is read whole.
    const whole = await readsOf(() => store.findRuns({ where: { id: { in: [older] } } }));
    expect(whole.reads).toEqual([{ name: "hgetall", key: activeRunRecordKey(older), fields: [] }]);
    expect(whole.outcome).toEqual([olderRow]);
  });

  // In its own suite, so the Postgres warmup postgresTest registers on its suite starts Postgres
  // only when this test is selected, not for the Redis-only tests beside it.
  describe("with Postgres clients", () => {
    // Catches: a read sent to a side other than the one its client names, a not-held answer that
    // names the wrong side, or a set read that sends its reads one by one or all at once. The
    // clients passed are real Prisma clients: a writer, and a replica the way the client builder
    // brands one.
    postgresTest("replica reads", async ({ prisma, postgresContainer }) => {
      const { cluster: replicaCluster, client: replicaClient } = await startActiveRunCluster();
      const replicaMonitor = await monitorCommands(replicaCluster.nodes);
      const replicaPrisma = new PrismaClient({
        datasources: { db: { url: postgresContainer.getConnectionUri() } },
      });
      try {
        const lagging = new ActiveRunStore({ client, replicaClient, notHeldAnswer: "error" });
        const runId = generation3RunId();
        await lagging.createRun(buildActiveRunCreateInput(runId));
        const recordRead = `hgetall ${activeRunRecordKey(runId)}`;
        // A read with a select reads only the columns it needs; any other read, the record.
        const readOf = (label: string, id: string) =>
          label.startsWith("findRunsByIds with a select") ||
          label.startsWith("findRun with a select")
            ? `hmget ${activeRunRecordKey(id)} id status`
            : `hgetall ${activeRunRecordKey(id)}`;
        const windowed = async (call: () => Promise<unknown>) => {
          const [fromPrimary, fromReplica] = await Promise.all([
            monitor.mark(),
            replicaMonitor.mark(),
          ]);
          const outcome = await call().catch((e: unknown) => e);
          const [toPrimary, toReplica] = await Promise.all([monitor.mark(), replicaMonitor.mark()]);
          return {
            outcome,
            primary: sentCommands(monitor.commands().slice(fromPrimary, toPrimary)),
            replica: sentCommands(replicaMonitor.commands().slice(fromReplica, toReplica)),
          };
        };

        const where = { id: runId };
        const select = { select: { id: true, status: true } };
        const branded: ReadClient = markReadReplicaClient(replicaPrisma);
        // `findRunsByIds(ids, undefined, client)`, a form its overloads do not type.
        const clientThird = (store: ActiveRunStore) =>
          store.findRunsByIds as unknown as (
            ids: string[],
            args: undefined,
            client: ReadClient | undefined
          ) => Promise<Map<string, unknown>>;
        const replicaReads: Array<[string, () => Promise<unknown>]> = [];
        for (const [label, replica] of [
          ["no client", undefined],
          ["a null client", null as unknown as ReadClient],
          ["a branded replica", branded],
        ] as const) {
          replicaReads.push(
            [`findRun, ${label}`, () => lagging.findRun(where, replica)],
            [`findRun with a select, ${label}`, () => lagging.findRun(where, select, replica)],
            [`findRunOrThrow, ${label}`, () => lagging.findRunOrThrow(where, replica)],
            [
              `findRuns, ${label}`,
              () => lagging.findRuns({ where: { id: { in: [runId] } } }, replica),
            ],
            [`findRunsByIds, ${label}`, () => lagging.findRunsByIds([runId], replica)],
            [
              `findRunsByIds with a select, ${label}`,
              () => lagging.findRunsByIds([runId], select, replica),
            ],
            [
              `findRunsByIds with the client third, ${label}`,
              () => clientThird(lagging)([runId], undefined, replica),
            ]
          );
        }
        for (const [label, call] of replicaReads) {
          const { outcome, primary, replica } = await windowed(call);
          expect(outcome, label).toBeInstanceOf(ActiveRunNotHeldError);
          expect(outcome, label).toMatchObject({ runIds: [runId], readFrom: "replica" });
          expect(replica, label).toEqual([readOf(label, runId)]);
          expect(primary, label).toEqual([]);
        }

        const writer: ReadClient = prisma;
        const primaryReads: Array<[string, () => Promise<unknown>]> = [
          ["findRunOnPrimary", () => lagging.findRunOnPrimary(where)],
        ];
        for (const [label, primaryClient] of [
          ["the primary read client", lagging.primaryReadClient],
          ["a writer", writer],
        ] as const) {
          primaryReads.push(
            [`findRun, ${label}`, () => lagging.findRun(where, primaryClient)],
            [
              `findRun with a select, ${label}`,
              () => lagging.findRun(where, select, primaryClient),
            ],
            [`findRunOrThrow, ${label}`, () => lagging.findRunOrThrow(where, primaryClient)],
            [
              `findRuns, ${label}`,
              async () =>
                (await lagging.findRuns({ where: { id: { in: [runId] } } }, primaryClient))[0],
            ],
            [
              `findRunsByIds, ${label}`,
              async () => (await lagging.findRunsByIds([runId], primaryClient)).get(runId),
            ],
            [
              `findRunsByIds with a select, ${label}`,
              async () => (await lagging.findRunsByIds([runId], select, primaryClient)).get(runId),
            ],
            [
              `findRunsByIds with the client third, ${label}`,
              async () =>
                (await clientThird(lagging)([runId], undefined, primaryClient)).get(runId),
            ]
          );
        }
        for (const [label, call] of primaryReads) {
          const { outcome, primary, replica } = await windowed(call);
          expect((outcome as { id?: unknown } | undefined)?.id, label).toBe(runId);
          expect(primary, label).toEqual([readOf(label, runId)]);
          expect(replica, label).toEqual([]);
        }

        // A run not held, read on the primary side, names the primary.
        const unknown = generation3RunId();
        const unknownWhere = { id: unknown };
        const primaryMisses: Array<[string, () => Promise<unknown>]> = [
          ["findRunOnPrimary", () => lagging.findRunOnPrimary(unknownWhere)],
        ];
        for (const [label, primaryClient] of [
          ["the primary read client", lagging.primaryReadClient],
          ["a writer", writer],
        ] as const) {
          primaryMisses.push(
            [`findRun, ${label}`, () => lagging.findRun(unknownWhere, primaryClient)],
            [`findRunOrThrow, ${label}`, () => lagging.findRunOrThrow(unknownWhere, primaryClient)],
            [
              `findRuns, ${label}`,
              () => lagging.findRuns({ where: { id: { in: [unknown] } } }, primaryClient),
            ],
            [`findRunsByIds, ${label}`, () => lagging.findRunsByIds([unknown], primaryClient)],
            [
              `findRunsByIds with a select, ${label}`,
              () => lagging.findRunsByIds([unknown], select, primaryClient),
            ]
          );
        }
        for (const [label, call] of primaryMisses) {
          const { outcome, primary, replica } = await windowed(call);
          expect(outcome, label).toBeInstanceOf(ActiveRunNotHeldError);
          expect(outcome, label).toMatchObject({ runIds: [unknown], readFrom: "primary" });
          expect(primary, label).toEqual([readOf(label, unknown)]);
          expect(replica, label).toEqual([]);
        }

        // The reads of a set go out together in rounds of 100, with a select or without: every read
        // of a round is in flight before the first answers, and no more, so a read holds at most a
        // round of replies at once.
        let sent = 0;
        let inFlight = 0;
        let mostInFlight = 0;
        const counting = new Proxy(client, {
          get(target, key) {
            const value = Reflect.get(target, key, target);
            if (key !== "hgetall" && key !== "hmget") return value;
            const read = value as (...args: unknown[]) => Promise<unknown>;
            return async (...args: unknown[]) => {
              sent++;
              inFlight++;
              mostInFlight = Math.max(mostInFlight, inFlight);
              try {
                return await read.apply(target, args);
              } finally {
                inFlight--;
              }
            };
          },
        });
        const together = new ActiveRunStore({ client, replicaClient: counting });
        const tenIds = [runId, ...Array.from({ length: 9 }, () => generation3RunId())];
        const manyIds = [...tenIds, ...Array.from({ length: 240 }, () => generation3RunId())];
        for (const ids of [tenIds, manyIds]) {
          for (const [label, call] of [
            ["findRuns", () => together.findRuns({ where: { id: { in: ids } } })],
            ["findRunsByIds", () => together.findRunsByIds(ids)],
            [
              "findRuns with a select",
              () => together.findRuns({ where: { id: { in: ids } }, select: { status: true } }),
            ],
            ["findRunsByIds with a select", () => together.findRunsByIds(ids, select)],
          ] as const) {
            sent = 0;
            mostInFlight = 0;
            await call();
            expect(sent, `${label}, ${ids.length} ids`).toBe(ids.length);
            expect(mostInFlight, `${label}, ${ids.length} ids`).toBe(Math.min(ids.length, 100));
          }
        }

        // With no replica client, the replica side is the store's own client.
        const single = new ActiveRunStore({ client, notHeldAnswer: "error" });
        const { outcome, primary, replica } = await windowed(() => single.findRun(where));
        expect((outcome as { id?: unknown } | null)?.id).toBe(runId);
        expect(primary).toEqual([recordRead]);
        expect(replica).toEqual([]);

        // A `batch` relation whose id column is set is refused, not answered null: no store holds
        // the batch record yet. The record is written through the encoding.
        const childId = generation3RunId();
        const child = {
          ...decodeActiveRunRecord(await client.hgetall(activeRunRecordKey(runId))),
          id: childId,
          friendlyId: `run_${childId}`,
          parentTaskRunId: runId,
          rootTaskRunId: runId,
          batchId: `batch_${childId}`,
        };
        await client.hset(activeRunRecordKey(childId), ...encodeActiveRunRecord(child).set);
        try {
          for (const relation of ["batch"]) {
            const refusal = await single
              .findRun(
                { id: childId },
                { select: { id: true, [relation]: { select: { id: true } } } }
              )
              .catch((e: unknown) => e);
            expect(refusal, relation).toBeInstanceOf(ActiveRunStoreUnsupportedError);
            expect(refusal, relation).toMatchObject({
              operation: "findRun",
              detail: `select.${relation}`,
            });
          }
        } finally {
          await client.del(activeRunRecordKey(childId));
        }
      } finally {
        await replicaPrisma.$disconnect();
        await replicaMonitor.stop();
        await replicaClient.quit();
        await replicaCluster.stop();
      }
    });
  });

  // Catches: a set read that scans its `in` list again for each held row, so its work grows with
  // the square of the set's size.
  it("a set read checks each id against the list once", async () => {
    const runIds = Array.from({ length: 250 }, () => generation3RunId());
    await Promise.all(runIds.map((runId) => store.createRun(buildActiveRunCreateInput(runId))));
    // The caller's list, with each read of an element counted.
    let elementReads = 0;
    const list = new Proxy([...runIds], {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) elementReads++;
        return Reflect.get(target, key, receiver);
      },
    });
    const rows = await store.findRuns({ where: { id: { in: list } }, select: { id: true } });
    expect(rows.map((row) => row.id)).toEqual(runIds);
    // Each element is read a few times in all, not once per held row (250 × 251 / 2 reads).
    expect(elementReads).toBeLessThan(10 * runIds.length);
  });

  // Catches: a create the store does not support yet, or a value the run-ops write refuses, that
  // reaches the cluster; an operation still refused, or an id-less read the store does not index,
  // that sends a command or answers instead of refusing.
  it("refusals", async () => {
    const runId = generation3RunId();
    // No entry holds it: an entry read would find nothing.
    const unlisted = `unlisted_${runId}`;
    const backfillWindow = () => ({
      where: {
        createdAt: { gte: new Date("2026-03-01T00:00:00Z"), lte: new Date("2026-03-02T00:00:00Z") },
        status: { in: [...FINAL_RUN_STATUSES] },
      },
      orderBy: { id: "asc" as const },
      take: 500,
    });
    const create = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      store.createRun({
        ...buildActiveRunCreateInput(runId, { data: data as never }),
        ...extra,
      });
    const cases: Array<{
      name: string;
      call: () => Promise<unknown>;
      error: new (...args: never[]) => Error;
      operation?: string;
      detail?: string;
    }> = [
      {
        name: "associatedWaitpoint",
        call: () =>
          create(
            {},
            { associatedWaitpoint: { id: "wp", friendlyId: "waitpoint_wp", type: "RUN" } }
          ),
        error: ActiveRunStoreUnsupportedError,
        operation: "createRun",
        detail: "associatedWaitpoint",
      },
      ...(
        [
          ["friendlyId", `run_other${runId}`, "friendlyId"],
          ["organizationId", "", "organizationId"],
        ] as const
      ).map(([field, value, detail]) => ({
        name: field,
        call: () => create({ [field]: value }),
        error: ActiveRunStoreUnsupportedError,
        operation: "createRun",
        detail,
      })),
      ...(
        [
          ["payload with U+0000", { payload: "a\u0000b" }],
          ["context string with U+0000", { context: { note: "a\u0000b" } }],
          ["maxDurationInSeconds 2147483648", { maxDurationInSeconds: 2_147_483_648 }],
          ["createdAt NaN", { createdAt: new Date(NaN) }],
        ] as const
      ).map(([name, data]) => ({
        name,
        call: () => create(data),
        error: ActiveRunRecordValueError,
      })),
      ...(
        [
          ["createCancelledRun", () => store.createCancelledRun({} as never)],
          ["findRuns", () => store.findRuns({ where: { runtimeEnvironmentId: "env" } }), "where"],
          ["findRun", () => store.findRun({ runtimeEnvironmentId: "env" })],
          [
            "findRuns",
            () => store.findRuns({ where: { id: { in: [runId] } }, cursor: { id: runId } }),
            "cursor",
          ],
          ["findRuns", () => store.findRuns({ where: { id: { in: [runId] } }, take: -1 }), "take"],
          [
            "findRuns",
            () =>
              store.findRuns({
                where: { id: { in: [runId] } },
                orderBy: { parentTaskRun: { createdAt: "asc" } },
              }),
            "orderBy.parentTaskRun",
          ],
          [
            "findRuns",
            () => store.findRuns({ where: { id: { in: [runId] } }, orderBy: { status: "asc" } }),
            "orderBy.status",
          ],
          [
            "findRuns",
            () =>
              store.findRuns({
                where: { id: { in: [runId] } },
                orderBy: { createdAt: { sort: "asc", nulls: "last" } } as never,
              }),
            "orderBy.createdAt",
          ],
          ["findRuns", () => store.findRuns({ where: { id: { gt: runId } } }), "where"],
          ["findRun", () => store.findRun({ id: { in: [runId] } }), "where.id"],
          // A filter refused for a held run is refused when no run of the set is held, as one run's
          // read refuses it before it reads the record.
          [
            "findRun",
            () => store.findRun({ id: runId, delayUntil: "2026-03-01T10:00:00.1080000Z" }),
            "where.delayUntil",
          ],
          [
            "findRuns",
            () =>
              store.findRuns({
                where: { id: { in: [runId] }, delayUntil: "2026-03-01T10:00:00.1080000Z" },
              }),
            "where.delayUntil",
          ],
          ...(
            [
              ["cursor", { cursor: { id: "edge" } }],
              ["skip", { skip: 1 }],
              ["include", { include: { waitpoint: true } }],
              ["distinct", { distinct: ["waitpointId"] }],
              ["orderBy", { orderBy: { createdAt: "asc" } }],
              ["take", { take: 1 }],
              ["where", { where: { batchId: "batch" } }],
              ["select.waitpoint", { select: { waitpoint: true } }],
            ] as const
          ).map(
            ([detail, args]) =>
              [
                "findManyTaskRunWaitpoints",
                () =>
                  store.findManyTaskRunWaitpoints({
                    where: { taskRunId: runId },
                    ...args,
                  } as never),
                detail,
              ] as const
          ),
          [
            "deleteManyTaskRunWaitpoints",
            () => store.deleteManyTaskRunWaitpoints({ where: { waitpointId: "wp" } }),
            "where",
          ],
          // The admin backfill's creation-time window, on its first page and a later one.
          ["findRuns", () => store.findRuns(backfillWindow()), "where"],
          [
            "findRuns",
            () =>
              store.findRuns({
                ...backfillWindow(),
                where: { ...backfillWindow().where, id: { gt: runId } },
              }),
            "where",
          ],
          ["findRuns", () => store.findRuns({ where: { status: "PENDING" } }), "where"],
          [
            "findRuns",
            () => store.findRuns({ where: { createdAt: { gte: new Date(0) } } }),
            "where",
          ],
          [
            "findRuns",
            () => store.findRuns({ where: { spanId: unlisted, runtimeEnvironmentId: unlisted } }),
            "where",
          ],
          [
            "findRuns",
            () => store.findRuns({ where: { parentSpanId: { in: [unlisted, `${unlisted}2`] } } }),
            "where",
          ],
          ["findRuns", () => store.findRuns({ where: { batchId: null } }), "where"],
          ["findRun", () => store.findRun({ spanId: unlisted }), "where"],
          ["findRun", () => store.findRun({ parentSpanId: unlisted }), "where"],
          [
            "findRunOrThrow",
            () => store.findRunOrThrow({ runtimeEnvironmentId: unlisted }),
            "where",
          ],
          [
            "findRunOnPrimary",
            () => store.findRunOnPrimary({ runtimeEnvironmentId: unlisted }),
            "where",
          ],
          [
            "findRuns",
            () => store.findRuns({ where: { parentSpanId: unlisted }, orderBy: { status: "asc" } }),
            "orderBy.status",
          ],
          // A batch without its environment, and a list of parents or batches: no entry indexes them.
          ["findRuns", () => store.findRuns({ where: { batchId: unlisted } }), "where"],
          ["findRun", () => store.findRun({ batchId: unlisted }), "where"],
          [
            "findRuns",
            () =>
              store.findRuns({
                where: {
                  batchId: { in: [unlisted, `${unlisted}2`] },
                  runtimeEnvironmentId: unlisted,
                },
              }),
            "where",
          ],
          [
            "findRuns",
            () =>
              store.findRuns({ where: { parentTaskRunId: { in: [unlisted, `${unlisted}2`] } } }),
            "where",
          ],
          [
            "findRuns",
            () =>
              store.findRuns({ where: { parentTaskRunId: unlisted }, orderBy: { status: "asc" } }),
            "orderBy.status",
          ],
          // A key or condition the store cannot judge, refused though the entry is absent.
          [
            "findRun",
            () =>
              store.findRun({
                spanId: unlisted,
                runtimeEnvironmentId: unlisted,
                runtimeEnvironment: { slug: "prod" },
              }),
            "where.runtimeEnvironment",
          ],
          [
            "findRun",
            () =>
              store.findRun({
                spanId: unlisted,
                runtimeEnvironmentId: unlisted,
                status: { not: "PENDING" },
              }),
            "where.status",
          ],
          [
            "findRuns",
            () =>
              store.findRuns({
                where: { parentSpanId: unlisted, taskRun: { id: unlisted } } as never,
              }),
            "where.taskRun",
          ],
          [
            "findRuns",
            () =>
              store.findRuns({
                where: { batchId: unlisted, runtimeEnvironment: { slug: "prod" } },
              }),
            "where.runtimeEnvironment",
          ],
        ] as const
      ).map(([operation, call, detail]: readonly [string, () => Promise<unknown>, string?]) => ({
        name: `${operation} ${detail ?? ""}`.trim(),
        call,
        error: ActiveRunStoreUnsupportedError,
        operation,
        detail,
      })),
    ];

    const from = await monitor.mark();
    for (const refusal of cases) {
      const error = await refusal.call().then(
        () => undefined,
        (e: unknown) => e
      );
      expect(error, refusal.name).toBeInstanceOf(refusal.error);
      if (refusal.operation) {
        expect((error as ActiveRunStoreUnsupportedError).operation, refusal.name).toBe(
          refusal.operation
        );
      }
      if (refusal.detail) {
        expect((error as ActiveRunStoreUnsupportedError).detail, refusal.name).toBe(refusal.detail);
      }
    }

    // A marker on every node, awaited in each node's log, closes the window: no command since the
    // calls began.
    const to = await monitor.mark();
    expect(monitor.commands().slice(from, to)).toEqual([]);
    expect(await client.exists(pendingChangeKey(runId))).toBe(0);
    expect(await client.zscore(pendingChangeIndexKeyForRun(runId), runId)).toBeNull();
  });

  // Catches: a transition or checkpoint write that skips the frame (no change, no pending change, a
  // lifetime left on a key or a cycle key), leaves the run's slot, sets a lifetime or changes the
  // record; a refused write that changes anything; a read that loses or misplaces its waitpoints.
  it("snapshot transitions", async () => {
    const runId = generation3RunId();
    const keys = runKeys(runId);
    const tag = `{${partitionTag(runToPartition(runId))}}`;
    const { calls, resolve } = observedResolver(store);
    const resolving = new ActiveRunStore({
      client,
      resolveCompletedWaitpointsWithContext: resolve,
    });
    await store.createRun(birthInput(runId));
    // The feed consumed the birth's change, so each pending change below is the transition's own.
    await client.del(keys.pending);
    await client.zrem(keys.pendingIndex, runId);
    const [w1, w2, w3] = ["w1", "w2", "w3"].map((w) => `${w}_${runId}`);
    const refs = [{ id: w1, index: 0 }, { id: w2 }];
    const transition = (n: number, previous: string, extra: Record<string, unknown> = {}) =>
      buildActiveRunSnapshotInput(runId, {
        id: `t${n}_${runId}`,
        createdAt: at(n),
        previousSnapshotId: previous,
        ...extra,
      });
    // w2 is a run's completion, whose output the resolver reads from the completing run's record.
    // This store does not complete runs yet, so the output is written into the record directly.
    const childId = generation3RunId();
    await store.createRun(birthInput(childId));
    await client.hset(
      activeRunRecordKey(childId),
      ...encodeActiveRunRecord({ output: `{"child":"${childId}"}`, outputType: "application/json" })
        .set
    );
    const completedByRun: CompletedWaitpointRecord = {
      ...waitpointRecord(w2),
      type: "RUN",
      output: { deriveFromRun: true },
      completedByTaskRunId: childId,
    };
    const mint = transition(1, `birth_${runId}`, {
      completedWaitpoints: refs,
      resolveCompletedWaitpointRecords: async () => [waitpointRecord(w1), completedByRun],
    });
    const readsBothWaitpoints = async (snapshotId: string) => {
      const latest = await resolving.findLatestExecutionSnapshot(runId);
      expect(latest?.id).toBe(snapshotId);
      expect(
        latest?.completedWaitpoints
          .map((w) => [w.id, w.output, w.completedByTaskRunId])
          .sort(([a], [b]) => String(a).localeCompare(String(b)))
      ).toEqual([
        [w1, `{"id":"${w1}"}`, null],
        [w2, `{"child":"${childId}"}`, childId],
      ]);
      expect(latest?.completedWaitpointOrder).toEqual([w1]);
      expect(calls[calls.length - 1]).toEqual({ organizationId: `org_${runId}` });
    };

    const writes: Array<{
      label: string;
      write: () => Promise<unknown>;
      after?: () => Promise<void>;
    }> = [
      {
        label: "mint",
        write: () => resolving.createExecutionSnapshot(mint),
        after: async () => {
          await readsBothWaitpoints(`t1_${runId}`);
          const unresolved = await store.findLatestExecutionSnapshot(runId).catch((e) => e);
          expect(unresolved).toBeInstanceOf(SnapshotReadUnavailableError);
          expect(unresolved.reason).toBe("no completed-waitpoint resolver");
        },
      },
      {
        label: "carry",
        write: () =>
          resolving.createExecutionSnapshot(
            transition(2, `t1_${runId}`, { completedWaitpoints: refs })
          ),
        after: async () => {
          await readsBothWaitpoints(`t2_${runId}`);
          const ids = await resolving.findSnapshotCompletedWaitpointIds(
            `t2_${runId}`,
            undefined,
            runId
          );
          expect(ids.sort()).toEqual([w1, w2].sort());
          const window = await resolving.findManyExecutionSnapshots(windowAfter(runId, at(0)));
          expect(window.map((row) => [row.id, row.completedWaitpointOrder])).toEqual([
            [`t2_${runId}`, [w1]],
            [`t1_${runId}`, []],
          ]);
        },
      },
      {
        label: "checkpoint",
        write: () =>
          resolving.createStateHeldCheckpoint(
            checkpointInput(runId, `cp_${runId}`),
            runId,
            route(runId)
          ),
      },
      {
        label: "second mint",
        write: () =>
          resolving.createExecutionSnapshot(
            transition(3, `t2_${runId}`, {
              completedWaitpoints: [{ id: w3 }],
              resolveCompletedWaitpointRecords: async () => [waitpointRecord(w3)],
            })
          ),
      },
      {
        label: "final",
        write: () =>
          resolving.createExecutionSnapshot(
            transition(4, `t3_${runId}`, {
              run: { id: runId, status: "COMPLETED_SUCCESSFULLY", attemptNumber: 1 },
              snapshot: { executionStatus: "FINISHED", description: "Run finished" },
            })
          ),
      },
    ];

    for (const { label, write, after } of writes) {
      const lifetimeKeys = [
        ...[keys.record, keys.changeSequence, keys.e, keys.idx, keys.cur, keys.seq, keys.residency],
        ...cycleKeys(runId, await cycleCount(client, runId)),
      ];
      const existed: string[] = [];
      for (const key of lifetimeKeys) {
        if ((await client.exists(key)) === 0) continue;
        await client.pexpire(key, 600_000);
        expect(await client.pttl(key), `${label}: ${key}`).toBeGreaterThan(0);
        existed.push(key);
      }
      const sequence = Number(await client.get(keys.changeSequence));
      const record = await client.hgetall(keys.record);
      const from = await monitor.mark();
      await write();
      const to = await monitor.mark();

      expect(await client.get(keys.changeSequence), label).toBe(String(sequence + 1));
      const pending = parsePendingChange(Object.entries(await client.hgetall(keys.pending)).flat());
      expect(pending?.changeSequence, label).toBe(BigInt(sequence + 1));
      expect(pending?.includesCreation, label).toBe(false);
      expect(await client.zscore(keys.pendingIndex, runId), label).not.toBeNull();
      expect(await client.hgetall(keys.record), label).toEqual(record);
      for (const key of [...existed, ...cycleKeys(runId, await cycleCount(client, runId))]) {
        expect([await client.exists(key), await client.pttl(key)], `${label}: ${key}`).toEqual([
          1, -1,
        ]);
      }
      for (const command of monitor.commands().slice(from, to)) {
        for (const key of keysOf(command)) expect(key, label).toContain(tag);
        expect(["scan", "keys"], label).not.toContain(command.name);
        expect(setsLifetime(command), `${label}: ${command.name}`).toBe(false);
      }
      await after?.();
    }
    expect(await cycleCount(client, runId)).toBe(2);
    expect(await client.hget(keys.seq, "t")).toBe("1");

    // A read by id needs a snapshot id, and refuses without one before any command.
    const from = await monitor.mark();
    const noSnapshotId = await store.findExecutionSnapshot({ where: { runId } }).catch((e) => e);
    expect(await commandsSince(monitor, from)).toEqual([]);
    expect(noSnapshotId).toBeInstanceOf(SnapshotReadUnavailableError);
    // A window read needs a cursor, and refuses without one before any command.
    const noCursorFrom = await monitor.mark();
    const noCursor = await store.findManyExecutionSnapshots({ where: { runId } }).catch((e) => e);
    expect(await commandsSince(monitor, noCursorFrom)).toEqual([]);
    expect([noCursor.constructor, noCursor.reason]).toEqual([
      SnapshotReadUnavailableError,
      "redis-primary window read without a cursor",
    ]);

    // Refused writes change nothing. A repeated write is answered with the echo.
    const refusals: Array<[string, () => Promise<unknown>, (outcome: any) => void]> = [
      [
        "repeated",
        () => resolving.createExecutionSnapshot(mint),
        (echo) =>
          expect(echo).toMatchObject({ id: `t1_${runId}`, previousSnapshotId: `birth_${runId}` }),
      ],
      [
        // The head has moved past the carry's cycle, so the carry can no longer be rebuilt.
        "repeated carry",
        () =>
          resolving.createExecutionSnapshot(
            transition(2, `t1_${runId}`, { completedWaitpoints: refs })
          ),
        (echo) =>
          expect(echo).toMatchObject({ id: `t2_${runId}`, previousSnapshotId: `t1_${runId}` }),
      ],
      [
        "repeated carry, naming another organisation",
        () =>
          resolving.createExecutionSnapshot(
            transition(2, `t1_${runId}`, {
              completedWaitpoints: refs,
              organizationId: `org_other_${runId}`,
            })
          ),
        (error) => {
          expect(error).toBeInstanceOf(SnapshotWriteUnavailableError);
          expect(error.message).toContain("forward-carry found no head cycle to carry");
        },
      ],
      [
        "forked",
        () => store.createExecutionSnapshot(transition(5, `t1_${runId}`)),
        (error) =>
          expect([error.constructor, error.message]).toEqual([
            Error,
            "snapshot prepare rejected: forkGuard",
          ]),
      ],
      [
        "another organisation",
        () =>
          store.createExecutionSnapshot(
            transition(5, `t4_${runId}`, { organizationId: `org_other_${runId}` })
          ),
        (error) => {
          expect(error).toBeInstanceOf(SnapshotWriteUnavailableError);
          expect(error.message).toContain("snapshot organization mismatch");
        },
      ],
      [
        "repeated, naming another organisation",
        () => resolving.createExecutionSnapshot({ ...mint, organizationId: `org_other_${runId}` }),
        (error) => {
          expect(error).toBeInstanceOf(SnapshotWriteUnavailableError);
          expect(error.message).toContain("snapshot organization mismatch");
        },
      ],
      [
        "carry with no head cycle",
        () =>
          store.createExecutionSnapshot(
            transition(5, `t4_${runId}`, { completedWaitpoints: refs })
          ),
        (error) => {
          expect(error).toBeInstanceOf(SnapshotWriteUnavailableError);
          expect(error.message).toContain("forward-carry found no head cycle to carry");
        },
      ],
    ];
    // A refused write leaves the lifetimes it found.
    for (const [label, call, check] of refusals) {
      for (const key of [keys.record, keys.e]) await client.pexpire(key, 600_000);
      const before = await runState(client, runId);
      check(await call().catch((e) => e));
      expect(await runState(client, runId), label).toEqual(before);
      for (const key of [keys.record, keys.e]) {
        expect(await client.pttl(key), `${label}: ${key}`).toBeGreaterThan(0);
      }
    }

    // A write that names no previous snapshot is not checked against the head.
    const unguarded = { ...transition(5, `t1_${runId}`), previousSnapshotId: undefined };
    await store.createExecutionSnapshot(unguarded);
    expect((await store.findLatestExecutionSnapshot(runId))?.id).toBe(`t5_${runId}`);
  });

  // Catches: a duplicate probe that fails after a cycle build failed and replaces the build's
  // write error, its reason and phase with a read error of its own.
  it("a failed duplicate probe keeps the write error", async () => {
    const runId = generation3RunId();
    await store.createRun(birthInput(runId));
    // A user on every node that may send any command but HEXISTS, which only the probe sends.
    const username = `no_hexists_${runId}`;
    for (const { port } of cluster.nodes) {
      expect(
        cluster.cli(
          port,
          "ACL",
          "SETUSER",
          username,
          "on",
          "nopass",
          "~*",
          "&*",
          "+@all",
          "-hexists"
        )
      ).toBe("OK");
    }
    const denied = createRedisClusterClient({
      nodes: cluster.nodes,
      redisOptions: { username, password: "unused" },
    });
    try {
      // The probe's own read fails, so a passing write error below is the one the build threw.
      await expect(denied.hexists(snapshotKeys(runId).e, "x")).rejects.toThrow(/NOPERM/);
      const before = await runState(client, runId);
      // Refs with no records carry the head's cycle, and the birth has none.
      const error = await new ActiveRunStore({ client: denied })
        .createExecutionSnapshot(
          buildActiveRunSnapshotInput(runId, {
            id: `t1_${runId}`,
            createdAt: at(1),
            previousSnapshotId: `birth_${runId}`,
            completedWaitpoints: [{ id: `w1_${runId}`, index: 0 }],
          })
        )
        .catch((e) => e);
      expect(error).toBeInstanceOf(SnapshotWriteUnavailableError);
      expect([error.message, error.phase]).toEqual([
        `snapshot write unavailable for ${runId}: forward-carry found no head cycle to carry`,
        "transaction",
      ]);
      expect(await runState(client, runId)).toEqual(before);
    } finally {
      denied.disconnect();
      for (const { port } of cluster.nodes) cluster.cli(port, "ACL", "DELUSER", username);
    }
  });

  // Catches: a write whose later entries are not checked to chain, before anything is sent.
  it("a write of several entries", async () => {
    const runId = generation3RunId();
    await store.createRun(birthInput(runId));
    const context = {
      runner: new ActiveRunScriptRunner(client, new Logger("test", "error")),
    } as unknown as ActiveRunStoreContext;
    const staged = (n: number, expectedCur: string) => ({
      ...stageActiveRunEntry(
        entryFromCreateExecutionSnapshot(
          { id: `t${n}_${runId}`, runId, createdAt: at(n) },
          buildActiveRunSnapshotInput(runId, { id: `t${n}_${runId}`, createdAt: at(n) })
        ),
        undefined
      ),
      expectedCur,
    });
    const write = (second: string) =>
      writeActiveRun(context, {
        runId,
        operation: "test",
        organizationId: `org_${runId}`,
        entries: [staged(1, `birth_${runId}`), staged(2, second)],
      });
    const from = await monitor.mark();
    const unchained = await write(`birth_${runId}`).catch((e) => e);
    expect(await commandsSince(monitor, from)).toEqual([]);
    expect([unchained.constructor, unchained.message]).toEqual([
      Error,
      "snapshot prepare rejected: forkGuard",
    ]);
    expect(await write(`t1_${runId}`)).toEqual({ outcome: "committed", changeSequence: "2" });
    expect((await store.findLatestExecutionSnapshot(runId))?.id).toBe(`t2_${runId}`);

    // Every entry already stored: a duplicate. Stored and new entries together, in either order:
    // refused, with nothing written.
    const committed = await runState(client, runId);
    expect(await write(`t1_${runId}`)).toEqual({ outcome: "duplicate" });
    const mixed: Array<[string, ReturnType<typeof staged>[]]> = [
      ["a stored entry, then a new one", [staged(1, `birth_${runId}`), staged(3, `t1_${runId}`)]],
      ["a new entry, then a stored one", [staged(3, `t2_${runId}`), staged(2, `t3_${runId}`)]],
    ];
    const outcomes: unknown[] = [];
    for (const [label, entries] of mixed) {
      const refused = await writeActiveRun(context, {
        runId,
        operation: "test",
        organizationId: `org_${runId}`,
        entries,
      }).catch((e) => e);
      outcomes.push([label, refused.constructor, refused.message, await runState(client, runId)]);
    }
    expect(outcomes).toEqual(
      mixed.map(([label]) => [label, Error, "snapshot prepare rejected: partlyApplied", committed])
    );
  });

  // Catches: a checkpoint written outside the run's state or in another shape, or a read that does
  // not load it from there, or loads it only when the entry says so, or with its times as strings.
  it("state-held checkpoints", async () => {
    const runId = generation3RunId();
    await store.createRun(birthInput(runId));
    const checkpointId = `cp_${runId}`;
    const written = await store.createStateHeldCheckpoint(
      checkpointInput(runId, checkpointId),
      runId,
      route(runId)
    );
    const stored = JSON.parse((await client.hget(runKeys(runId).e, `${checkpointId}#cp`))!);
    expect(Object.keys(stored)).toEqual([
      "id",
      "friendlyId",
      "type",
      "location",
      "imageRef",
      "reason",
      "metadata",
      "projectId",
      "runtimeEnvironmentId",
      "createdAt",
      "updatedAt",
    ]);
    expect(stored.createdAt).toBe(written.createdAt.toISOString());
    expect(written).toEqual({
      ...stored,
      createdAt: new Date(stored.createdAt),
      updatedAt: new Date(stored.updatedAt),
    });

    const transition = (n: number, extra: Record<string, unknown>) =>
      store.createExecutionSnapshot(
        buildActiveRunSnapshotInput(runId, {
          id: `t${n}_${runId}`,
          createdAt: at(n),
          previousSnapshotId: n === 1 ? `birth_${runId}` : `t${n - 1}_${runId}`,
          ...extra,
        })
      );
    await transition(1, { checkpointId, checkpointStore: "state" });
    const latest = await store.findLatestExecutionSnapshot(runId);
    expect([latest?.checkpoint, latest?.checkpointStore]).toEqual([written, "state"]);
    const byId = await store.findExecutionSnapshot({
      where: { runId, id: `t1_${runId}` },
      include: { checkpoint: true },
    });
    expect(byId?.checkpoint).toEqual(written);
    const window = await store.findManyExecutionSnapshots(windowAfter(runId, at(0)));
    expect(window.map((row) => row.checkpoint)).toEqual([written]);

    await transition(2, { checkpointId });
    expect((await store.findLatestExecutionSnapshot(runId))?.checkpoint).toEqual(written);
    await transition(3, { checkpointId: `cp_missing_${runId}`, checkpointStore: "state" });
    expect((await store.findLatestExecutionSnapshot(runId))?.checkpoint).toBeNull();
  });

  // Catches: a snapshot read that resolves the completed waitpoints, reading each completing run's
  // output, or reads the checkpoint, for a caller that did not ask for them; or a read that, not
  // resolving them, stops failing closed on a dangling cycle or answers anything else differently.
  it("snapshot reads resolve completed waitpoints only when asked", async () => {
    const runId = generation3RunId();
    const childId = generation3RunId();
    const { calls, resolve } = observedResolver(store);
    const resolving = new ActiveRunStore({
      client,
      resolveCompletedWaitpointsWithContext: resolve,
    });
    await store.createRun(birthInput(runId));
    // w2 is a run's completion, whose output the resolver reads from the completing run's record.
    await store.createRun(birthInput(childId));
    await client.hset(
      activeRunRecordKey(childId),
      ...encodeActiveRunRecord({ output: `{"child":"${childId}"}`, outputType: "application/json" })
        .set
    );
    const [w1, w2] = [`w1_${runId}`, `w2_${runId}`];
    const checkpointId = `cp_${runId}`;
    await store.createStateHeldCheckpoint(
      checkpointInput(runId, checkpointId),
      runId,
      route(runId)
    );
    await resolving.createExecutionSnapshot(
      buildActiveRunSnapshotInput(runId, {
        id: `t1_${runId}`,
        createdAt: at(1),
        previousSnapshotId: `birth_${runId}`,
        checkpointId,
        checkpointStore: "state",
        completedWaitpoints: [{ id: w1, index: 0 }, { id: w2 }],
        resolveCompletedWaitpointRecords: async () => [
          waitpointRecord(w1),
          {
            ...waitpointRecord(w2),
            type: "RUN",
            output: { deriveFromRun: true },
            completedByTaskRunId: childId,
          },
        ],
      })
    );

    // The latest read's fifth argument, which the store takes before the interface names it.
    type LatestRead = (
      runId: string,
      client: undefined,
      environmentId: undefined,
      organizationId: undefined,
      options: { skipCompletedWaitpoints: boolean }
    ) => ReturnType<ActiveRunStore["findLatestExecutionSnapshot"]>;
    const latestSkipping = (s: ActiveRunStore) =>
      (s.findLatestExecutionSnapshot as unknown as LatestRead)(
        runId,
        undefined,
        undefined,
        undefined,
        { skipCompletedWaitpoints: true }
      );
    // A read's answer, and what it read: the resolver, the completing run's record, the checkpoint.
    const observe = async (read: () => Promise<unknown>) => {
      const resolvedBefore = calls.length;
      const from = await monitor.mark();
      const result = await read();
      // Up to a second marker: a node's monitor can show a read's last command after the first.
      await monitor.mark();
      const sent = monitor.commands().slice(from, await monitor.mark());
      return {
        result,
        reads: {
          resolver: calls.length - resolvedBefore,
          completingRun: sent.some((c) => keysOf(c).includes(activeRunRecordKey(childId))),
          checkpoint: sent.some((c) => c.name === "hget" && c.args[1] === `${checkpointId}#cp`),
        },
      };
    };

    const full = await observe(() => resolving.findLatestExecutionSnapshot(runId));
    expect(full.reads).toEqual({ resolver: 1, completingRun: true, checkpoint: true });
    const resolved = full.result as Awaited<
      ReturnType<ActiveRunStore["findLatestExecutionSnapshot"]>
    >;
    expect(resolved?.completedWaitpoints.map((w) => w.id).sort()).toEqual([w1, w2].sort());
    expect(resolved?.completedWaitpointOrder).toEqual([w1]);
    expect(resolved?.checkpoint?.id).toBe(checkpointId);
    const unresolved = { ...resolved, completedWaitpoints: [] };

    // Skipped: the same answer without the completed waitpoints, their order kept, the resolver not
    // called and the completing run not read, also on a store with no resolver.
    const skipped = await observe(() => latestSkipping(resolving));
    expect(skipped).toEqual({
      result: unresolved,
      reads: { resolver: 0, completingRun: false, checkpoint: true },
    });
    expect(await latestSkipping(store)).toEqual(unresolved);
    const noResolver = await store.findLatestExecutionSnapshot(runId).catch((e) => e);
    expect([noResolver.constructor, noResolver.reason]).toEqual([
      SnapshotReadUnavailableError,
      "no completed-waitpoint resolver",
    ]);

    // By id: resolved, and the checkpoint read, only when `include` or `select` names them.
    const byId = (relations: Record<string, unknown>) =>
      observe(() =>
        resolving.findExecutionSnapshot({ where: { runId, id: `t1_${runId}` }, ...relations })
      );
    expect(
      await byId({ select: { createdAt: true, organizationId: true, metadata: true } })
    ).toEqual({
      result: { ...unresolved, checkpoint: null },
      reads: { resolver: 0, completingRun: false, checkpoint: false },
    });
    expect(await byId({ select: { runnerId: true } })).toEqual({
      result: { ...unresolved, checkpoint: null },
      reads: { resolver: 0, completingRun: false, checkpoint: false },
    });
    expect(await byId({ select: { completedWaitpoints: true } })).toEqual({
      result: { ...resolved, checkpoint: null },
      reads: { resolver: 1, completingRun: true, checkpoint: false },
    });
    expect(await byId({ include: { completedWaitpoints: true, checkpoint: true } })).toEqual({
      result: resolved,
      reads: { resolver: 1, completingRun: true, checkpoint: true },
    });
    expect(await byId({ include: { checkpoint: true } })).toEqual({
      result: unresolved,
      reads: { resolver: 0, completingRun: false, checkpoint: true },
    });

    // A dangling cycle still fails closed when the waitpoints are not resolved.
    await client.del(cycleKeys(runId, 1)[0]);
    for (const read of [
      () => latestSkipping(resolving),
      () => resolving.findExecutionSnapshot({ where: { runId, id: `t1_${runId}` } }),
    ]) {
      const error = await read().catch((e) => e);
      expect([error.constructor, error.reason]).toEqual([
        SnapshotReadUnavailableError,
        "redis-primary cycle unreachable",
      ]);
    }
  });

  // Catches: a window read that reads its rows' checkpoints one after another, or that answers
  // differently from the store's window.
  it("a window reads its rows' checkpoints at once", async () => {
    const runId = generation3RunId();
    await store.createRun(birthInput(runId));
    const checkpointIds = [1, 2, 3].map((n) => `cp${n}_${runId}`);
    for (const [i, checkpointId] of checkpointIds.entries()) {
      await store.createStateHeldCheckpoint(
        checkpointInput(runId, checkpointId),
        runId,
        route(runId)
      );
      await store.createExecutionSnapshot(
        buildActiveRunSnapshotInput(runId, {
          id: `t${i + 1}_${runId}`,
          createdAt: at(i + 1),
          previousSnapshotId: i === 0 ? `birth_${runId}` : `t${i}_${runId}`,
          checkpointId,
          checkpointStore: "state",
        })
      );
    }
    const reader = new RedisSnapshotStore({
      client,
      completedTtlMs: 0,
      logger: new Logger("test", "error"),
    });
    // An observer of the checkpoint reads in flight, calling through to the snapshot store.
    let inFlight = 0;
    let mostInFlight = 0;
    const context = {
      snapshotReader: {
        readCheckpoint: async (id: string, checkpointId: string) => {
          inFlight++;
          mostInFlight = Math.max(mostInFlight, inFlight);
          try {
            return await reader.readCheckpoint(id, checkpointId);
          } finally {
            inFlight--;
          }
        },
      },
    } as unknown as ActiveRunStoreContext;
    const hit = await reader.getSinceCreatedAt(runId, at(0));
    if (hit.kind !== "hit") throw new Error(`window read: ${hit.kind}`);

    const rows = await reproduceActiveRunWindow(context, runId, hit);
    expect(mostInFlight).toBe(3);
    expect(rows.map((row) => row.checkpoint?.id)).toEqual([...checkpointIds].reverse());
    expect(rows).toEqual(await store.findManyExecutionSnapshots(windowAfter(runId, at(0))));
  });

  // Catches: a run not held that answers as empty or held, or that a write recreates; a held run
  // with no snapshot that fails; or an id-less read or settle that sends a command.
  it("snapshot state not held", async () => {
    const [unknown, deleted, emptied, broken, noIndex, noSequence, badHead, noEntries] = Array.from(
      { length: 8 },
      () => generation3RunId()
    );
    for (const runId of [deleted, emptied, broken, noIndex, noSequence, badHead, noEntries]) {
      await store.createRun(birthInput(runId));
      await store.createExecutionSnapshot(
        buildActiveRunSnapshotInput(runId, {
          id: `t1_${runId}`,
          createdAt: at(1),
          previousSnapshotId: `birth_${runId}`,
          completedWaitpoints: [{ id: `w_${runId}` }],
          resolveCompletedWaitpointRecords: async () => [waitpointRecord(`w_${runId}`)],
        })
      );
    }
    const dropped = (runId: string) => {
      const k = runKeys(runId);
      return [k.record, k.changeSequence, k.pending, k.e, k.idx, k.cur, k.seq, k.residency];
    };
    for (const key of [...dropped(deleted), ...cycleKeys(deleted, 1)]) await client.del(key);
    await client.zrem(runKeys(deleted).pendingIndex, deleted);
    const emptiedKeys = runKeys(emptied);
    for (const key of [emptiedKeys.e, emptiedKeys.idx, emptiedKeys.cur, emptiedKeys.seq]) {
      await client.del(key);
    }
    await client.del(cycleKeys(emptied, 1)[0]);

    const reads = (runId: string) => [
      () => store.findLatestExecutionSnapshot(runId),
      () => store.findExecutionSnapshot({ where: { runId, id: `t1_${runId}` } }),
      () => store.findManyExecutionSnapshots(windowAfter(runId, at(0))),
      () => store.findSnapshotCompletedWaitpointIds(`t1_${runId}`, undefined, runId),
      () => store.findSnapshotCompletedWaitpointIdsWithPresence(`t1_${runId}`, undefined, runId),
    ];
    for (const runId of [unknown, deleted]) {
      for (const read of reads(runId)) {
        await expect(read()).rejects.toBeInstanceOf(SnapshotStateExpiredError);
      }
      const writes: Array<[() => Promise<unknown>, string]> = [
        [
          () =>
            store.createExecutionSnapshot(
              buildActiveRunSnapshotInput(runId, { id: `t2_${runId}`, createdAt: at(2) })
            ),
          "durable residency unresolved (expired)",
        ],
        [
          () => store.readSnapshotRoute(runId, `org_${runId}`),
          "durable residency unresolved (expired)",
        ],
        [
          () =>
            store.createStateHeldCheckpoint(
              checkpointInput(runId, `cp_${runId}`),
              runId,
              route(runId)
            ),
          "checkpoint write: snapshot state missing",
        ],
      ];
      for (const [write, reason] of writes) {
        const error = (await write().catch((e) => e)) as SnapshotWriteUnavailableError;
        expect(error).toBeInstanceOf(SnapshotWriteUnavailableError);
        expect([error.message.includes(reason), error.phase]).toEqual([true, "transaction"]);
      }
      for (const key of [...dropped(runId), ...cycleKeys(runId, 1)]) {
        expect(await client.exists(key), key).toBe(0);
      }
      expect(await client.zscore(runKeys(runId).pendingIndex, runId)).toBeNull();
    }

    // A held run whose state has entries but lacks a cycle, carries a gap mark or lacks its head
    // fails closed, as the decorator does.
    const failsClosed = async (read: () => Promise<unknown>, reason: string) => {
      const error = await read().then(
        () => undefined,
        (e) => e
      );
      expect([error?.constructor, error?.reason]).toEqual([SnapshotReadUnavailableError, reason]);
    };
    const brokenKeys = runKeys(broken);
    await client.del(cycleKeys(broken, 1)[0]);
    for (const read of reads(broken).slice(3)) {
      await failsClosed(read, "redis-primary waitpoints missing");
    }
    await client.hset(brokenKeys.seq, "g", "1");
    await failsClosed(reads(broken)[1], "redis-primary snapshot missing");
    await failsClosed(reads(broken)[2], "redis-primary window missing");
    await client.hdel(brokenKeys.seq, "g");
    await client.del(brokenKeys.cur);
    await failsClosed(reads(broken)[0], "redis-primary head missing");
    // Its index gone: each read that finds nothing fails closed.
    await client.del(runKeys(noIndex).idx);
    await failsClosed(reads(noIndex)[2], "redis-primary window missing");
    await failsClosed(
      () => store.findSnapshotCompletedWaitpointIds(`unknown_${noIndex}`, undefined, noIndex),
      "redis-primary waitpoints missing"
    );
    // Its sequence gone: every read fails closed.
    await client.del(runKeys(noSequence).seq);
    const reasons = ["head", "snapshot", "window", "waitpoints", "waitpoints"];
    for (const [i, read] of reads(noSequence).entries()) {
      await failsClosed(read, `redis-primary ${reasons[i]} missing`);
    }
    // Its entries gone while its sequence, index and head remain: every read fails closed.
    await client.del(runKeys(noEntries).e);
    for (const [i, read] of reads(noEntries).entries()) {
      await failsClosed(read, `redis-primary ${reasons[i]} missing`);
    }
    // A transition or checkpoint on a run whose entries, sequence or index are gone is refused and
    // changes nothing, so no write rebuilds a history it cannot see.
    for (const runId of [noEntries, noSequence, noIndex]) {
      const writes: Array<[() => Promise<unknown>, string]> = [
        [
          () =>
            store.createExecutionSnapshot(
              buildActiveRunSnapshotInput(runId, {
                id: `t2_${runId}`,
                createdAt: at(2),
                previousSnapshotId: `t1_${runId}`,
              })
            ),
          "snapshot state incomplete",
        ],
        [
          () =>
            store.createStateHeldCheckpoint(
              checkpointInput(runId, `cp_${runId}`),
              runId,
              route(runId)
            ),
          "checkpoint write: snapshot state incomplete",
        ],
        [
          () =>
            store.lockRunToWorker(
              runId,
              buildActiveRunLockInput(runId, {
                snapshot: {
                  id: `lock_${runId}`,
                  createdAt: at(2),
                  previousSnapshotId: `t1_${runId}`,
                },
              })
            ),
          "snapshot state incomplete",
        ],
        [
          () =>
            store.runInTransaction(runId, async (unit, tx) => {
              await unit.requeueRun(runId, { select: { id: true }, workerQueue: "moved" }, tx);
              await unit.createExecutionSnapshot(
                queuedSnapshot(runId, `q_${runId}`, `t1_${runId}`),
                tx
              );
            }),
          "snapshot state incomplete",
        ],
      ];
      for (const [write, reason] of writes) {
        const before = await runState(client, runId);
        const error = (await write().catch((e) => e)) as SnapshotWriteUnavailableError;
        expect(error, reason).toBeInstanceOf(SnapshotWriteUnavailableError);
        expect([error.message.includes(reason), error.phase], reason).toEqual([
          true,
          "transaction",
        ]);
        expect(await runState(client, runId), reason).toEqual(before);
      }
    }
    // Its head names an entry `e` does not hold.
    await client.set(runKeys(badHead).cur, `missing_${badHead}`);
    await failsClosed(reads(badHead)[0], "redis-primary head missing");

    const answers = [];
    for (const read of reads(emptied)) answers.push(await read());
    expect(answers).toEqual([null, null, [], [], { present: false, ids: [] }]);
    expect(await store.readSnapshotRoute(emptied, `org_${emptied}`)).toEqual({
      runId: emptied,
      organizationId: `org_${emptied}`,
      residency: "redis-primary",
    });

    const from = await monitor.mark();
    const idless = [
      await store.findExecutionSnapshot({ where: { id: `t1_${emptied}` } }),
      await store.findManyExecutionSnapshots({ where: { createdAt: { gt: at(0) } } }),
      await store.findSnapshotCompletedWaitpointIds(`t1_${emptied}`),
      await store.findSnapshotCompletedWaitpointIdsWithPresence(`t1_${emptied}`),
      await store.settlePendingUnit(emptied),
    ];
    const to = await monitor.mark();
    expect(idless).toEqual([null, [], [], { present: false, ids: [] }, undefined]);
    expect(monitor.commands().slice(from, to)).toEqual([]);
  });

  // Catches: a block that writes its edge before the index, skips the frame (a PERSIST, the change
  // or the pending change), writes for a block that adds nothing, touches the record, leaves the
  // run's slot or sets a lifetime; or a delete that writes when it matches nothing.
  it("block edges", async () => {
    const runId = generation3RunId();
    await store.createRun(buildActiveRunCreateInput(runId));
    const keys = runKeys(runId);
    const tag = `{${partitionTag(runToPartition(runId))}}`;
    const edgesKey = activeRunEdgesKey(runId);
    const connectionsKey = activeRunConnectionsKey(runId);
    const writeKeys = activeRunWriteKeys(runId);
    expect(writeKeys).toHaveLength(ACTIVE_RUN_WRITE_KEY_COUNT);
    expect(writeKeys[EDGES_KEY_POSITION - 1]).toBe(edgesKey);
    expect(writeKeys[CONNECTIONS_KEY_POSITION - 1]).toBe(connectionsKey);
    // The feed consumed the create's change, so the pending change below is the block's own.
    await client.del(keys.pending);
    await client.zrem(keys.pendingIndex, runId);
    const [w1, w2, w3] = ["a", "b", "c"].map((p) => `${p}wp_${runId}`);
    const indexKeys = [w1, w2, w3].map(activeRunWaitpointIndexKey);
    const record = await client.hgetall(keys.record);
    const events: string[] = [];
    const blocking = new ActiveRunStore({
      client: recordingClient(client, new Set(["zadd", "activeRunBlockEdges"]), events),
    });
    const block = (waitpointIds: string[]) =>
      blocking.blockRunWithWaitpointEdges({ runId, waitpointIds, projectId: `proj_${runId}` });
    const windowOf = async (call: () => Promise<unknown>) => {
      const from = await monitor.mark();
      const outcome = await call();
      const to = await monitor.mark();
      return { outcome, commands: monitor.commands().slice(from, to) };
    };
    const inRunSlot = (commands: MonitoredCommand[]) =>
      commands.filter((c) => c.script || keysOf(c).some((key) => key.includes(tag)));

    const first = await windowOf(() => block([w1, w2]));
    expect(
      first.commands
        .filter((c) => c.name === "zadd" && !c.script)
        .map((c) => [c.args[0], c.args[1].toLowerCase(), ...c.args.slice(2)])
        .sort()
    ).toEqual([indexKeys[0], indexKeys[1]].map((key) => [key, "nx", "0", runId]).sort());
    // Each index write is answered before the script is sent.
    const scriptSent = events.findIndex((e) => e.startsWith("send activeRunBlockEdges"));
    expect(events.slice(0, scriptSent).filter((e) => e.startsWith("reply zadd"))).toHaveLength(2);
    expect(
      subsequenceOf(
        first.commands.filter((c) => c.script),
        [
          ["exists", keys.record],
          ...[...writeKeys.slice(0, 2), ...writeKeys.slice(4, OUTFLOW_MARK_KEY_POSITION - 1)].map(
            (key) => ["persist", key] as [string, string]
          ),
          ["hset", edgesKey],
          ["sadd", connectionsKey],
          ["incr", keys.changeSequence],
          ["get", keys.changeSequence],
          ["zadd", keys.pendingIndex],
          ["hset", keys.pending],
        ]
      )
    ).toBe(true);
    for (const command of first.commands) {
      if (command.name === "evalsha" || command.script) {
        for (const key of keysOf(command)) expect(key).toContain(tag);
      }
      expect(["scan", "sscan", "keys"]).not.toContain(command.name);
      expect(setsLifetime(command)).toBe(false);
    }
    expect(await client.get(keys.changeSequence)).toBe("2");
    const pending = parsePendingChange(Object.entries(await client.hgetall(keys.pending)).flat());
    expect(pending).toMatchObject({ changeSequence: 2n, includesCreation: false });
    expect(await client.hgetall(keys.record)).toEqual(record);

    // A block that adds a waitpoint removes every lifetime, the edges' and connections' included.
    const lasting = [
      ...writeKeys.slice(0, 2),
      ...writeKeys.slice(4, OUTFLOW_MARK_KEY_POSITION - 1),
    ];
    for (const key of lasting) {
      if (await client.exists(key)) await client.pexpire(key, 600_000);
    }
    await block([w1, w2, w3]);
    for (const key of lasting) {
      expect([key, await client.pttl(key)]).toEqual([key, (await client.exists(key)) ? -1 : -2]);
    }
    expect(await client.exists(edgesKey, connectionsKey)).toBe(2);
    expect(await client.get(keys.changeSequence)).toBe("3");

    // A block that adds nothing reads and writes nothing in the run's slot.
    const state = async () => ({
      run: await runState(client, runId),
      edges: await client.hgetall(edgesKey),
      connections: (await client.smembers(connectionsKey)).sort(),
      index: await Promise.all(indexKeys.map((key) => client.zrange(key, 0, -1))),
    });
    const before = await state();
    const repeated = await windowOf(() => block([w1, w2, w3]));
    const slotCommands = inRunSlot(repeated.commands).filter((c) => c.script);
    expect([...new Set(slotCommands.map((c) => c.name))].sort()).toEqual([
      "exists",
      "hexists",
      "sismember",
    ]);
    expect(await state()).toEqual(before);

    // A delete of one edge runs the frame; one matching nothing writes nothing.
    const [edge] = await store.findManyTaskRunWaitpoints({ where: { taskRunId: runId } });
    expect(edge).toBeDefined();
    const deleted = await windowOf(() =>
      store.deleteManyTaskRunWaitpoints({
        where: { taskRunId: runId, id: { in: [edge.id, edge.id] } },
      })
    );
    expect(deleted.outcome).toEqual({ count: 1 });
    expect(
      subsequenceOf(
        deleted.commands.filter((c) => c.script),
        [
          ["exists", keys.record],
          ["persist", edgesKey],
          ["hdel", edgesKey],
          ["incr", keys.changeSequence],
        ]
      )
    ).toBe(true);
    expect(await client.get(keys.changeSequence)).toBe("4");
    const unmatched = await windowOf(() =>
      store.deleteManyTaskRunWaitpoints({ where: { taskRunId: runId, id: { in: ["none"] } } })
    );
    expect(unmatched.outcome).toEqual({ count: 0 });
    expect(
      unmatched.commands
        .filter((c) => c.script && !["exists", "hgetall"].includes(c.name))
        .map((c) => c.name)
    ).toEqual([]);
    expect(await client.get(keys.changeSequence)).toBe("4");
  });

  // Catches: an edge write for a run this store does not hold, an index member it leaves that no
  // read removes, or a not-held answer other than the store's rule for runs it does not hold.
  it("edges of a run not held", async () => {
    const errorStore = new ActiveRunStore({ client, notHeldAnswer: "error" });
    const unknown = generation3RunId();
    const waitpointId = `wp_${unknown}`;
    const indexKey = activeRunWaitpointIndexKey(waitpointId);
    // The partition's outflow stream exists whenever any run of the partition was listed.
    // So does its pending-change index, whenever any run of the partition has a pending change.
    const unknownKeys = activeRunWriteKeys(unknown).filter(
      (key) =>
        key !== outflowStreamKeyForRun(unknown) && key !== pendingChangeIndexKeyForRun(unknown)
    );
    const calls = (s: ActiveRunStore) =>
      [
        [
          "blockRunWithWaitpointEdges",
          () =>
            s.blockRunWithWaitpointEdges({
              runId: unknown,
              waitpointIds: [waitpointId],
              projectId: "proj",
            }),
        ],
        [
          "deleteManyTaskRunWaitpoints",
          () => s.deleteManyTaskRunWaitpoints({ where: { taskRunId: unknown } }),
        ],
        [
          "findManyTaskRunWaitpoints",
          () => s.findManyTaskRunWaitpoints({ where: { taskRunId: unknown } }),
        ],
      ] as const;

    const answers = [];
    for (const [, call] of calls(store)) answers.push(await call());
    expect(answers).toEqual([undefined, { count: 0 }, []]);
    expect(await client.exists(...unknownKeys)).toBe(0);
    expect(await client.zscore(pendingChangeIndexKeyForRun(unknown), unknown)).toBeNull();
    expect(await client.zscore(indexKey, unknown)).toBe("0");
    expect(await store.findManyTaskRunWaitpoints({ where: { waitpointId } })).toEqual([]);
    expect(await client.zscore(indexKey, unknown)).toBeNull();

    for (const [operation, call] of calls(errorStore)) {
      const error = await call().catch((e: unknown) => e);
      expect(error, operation).toBeInstanceOf(ActiveRunNotHeldError);
      expect(error, operation).toMatchObject({ runIds: [unknown], operation });
    }
    expect(await client.exists(...unknownKeys)).toBe(0);

    const held = generation3RunId();
    await store.createRun(buildActiveRunCreateInput(held));
    for (const s of [store, errorStore]) {
      expect(await s.findManyTaskRunWaitpoints({ where: { taskRunId: held } })).toEqual([]);
    }
  });

  // Catches: a completion look-up that scans, reads the index whole, pages in the wrong order,
  // removes a member whose run is held, keeps one whose run is gone, or a removal of a run's
  // members that touches another index or the run's keys.
  it("the waitpoint index", async () => {
    const waitpointId = `wp_${generation3RunId()}`;
    const otherWaitpointId = `wp_${generation3RunId()}`;
    const indexKey = activeRunWaitpointIndexKey(waitpointId);
    const runIds = Array.from({ length: 250 }, () => generation3RunId());
    for (let i = 0; i < runIds.length; i += 25) {
      await Promise.all(
        runIds.slice(i, i + 25).map(async (runId) => {
          await store.createRun(buildActiveRunCreateInput(runId));
          await store.blockRunWithWaitpointEdges({
            runId,
            waitpointIds: runId === runIds[0] ? [waitpointId, otherWaitpointId] : [waitpointId],
            projectId: `proj_${runId}`,
          });
        })
      );
    }
    const byteOrder = [...runIds].sort();

    const from = await monitor.mark();
    const rows = await store.findManyTaskRunWaitpoints({ where: { waitpointId } });
    const to = await monitor.mark();
    expect(rows.map((row) => row.taskRunId).sort()).toEqual(byteOrder);
    const commands = monitor.commands().slice(from, to);
    const pages = commands.filter((c) => c.name === "zrangebylex");
    expect(pages.map((c) => c.args.slice(2))).toEqual(Array(3).fill(["+", "LIMIT", "0", "100"]));
    expect(pages.every((c) => c.args[0] === indexKey)).toBe(true);
    expect(commands.filter((c) => c.name === "hgetall").map((c) => c.args[0])).toEqual(
      expect.arrayContaining(runIds.map(activeRunEdgesKey))
    );
    expect(commands.filter((c) => c.name === "hgetall")).toHaveLength(250);
    for (const command of commands) {
      expect(["scan", "sscan", "keys", "zrange", "smembers"]).not.toContain(command.name);
    }

    const ordered = async (order: "asc" | "desc") =>
      (
        await store.findManyTaskRunWaitpoints({
          where: { waitpointId },
          select: { taskRunId: true },
          orderBy: { taskRunId: order },
          take: 120,
        })
      ).map((row) => row.taskRunId);
    expect(await ordered("asc")).toEqual(byteOrder.slice(0, 120));
    expect(await ordered("desc")).toEqual([...byteOrder].reverse().slice(0, 120));
    expect(await store.findWaitpointConnectedRunIds(waitpointId)).toEqual(byteOrder.slice(0, 5));
    // A take smaller than a page reads one page.
    const takeFrom = await monitor.mark();
    const two = await store.findManyTaskRunWaitpoints({
      where: { waitpointId },
      orderBy: { taskRunId: "asc" },
      take: 2,
    });
    const takeTo = await monitor.mark();
    expect(two.map((row) => row.taskRunId)).toEqual(byteOrder.slice(0, 2));
    expect(
      monitor
        .commands()
        .slice(takeFrom, takeTo)
        .filter((c) => c.name === "zrangebylex")
    ).toHaveLength(1);

    // A held run with no edge on W is ignored and kept; a run never created is removed, after
    // its record is found absent.
    const heldElsewhere = `00${generation3RunId().slice(2)}`;
    await store.createRun(buildActiveRunCreateInput(heldElsewhere));
    const ghost = generation3RunId();
    await client.zadd(indexKey, 0, heldElsewhere, 0, ghost);
    expect(await client.zrange(indexKey, 0, 0)).toEqual([heldElsewhere]);
    const events: string[] = [];
    const watched = new ActiveRunStore({
      client: recordingClient(client, new Set(["exists", "zrem"]), events),
    });
    expect((await watched.findManyTaskRunWaitpoints({ where: { waitpointId } })).length).toBe(250);
    expect(await watched.findWaitpointConnectedRunIds(waitpointId)).not.toContain(heldElsewhere);
    expect(await client.zscore(indexKey, heldElsewhere)).toBe("0");
    expect(await client.zscore(indexKey, ghost)).toBeNull();
    const ghostExists = events.indexOf(`reply exists ${activeRunRecordKey(ghost)}`);
    expect(ghostExists).toBeGreaterThanOrEqual(0);
    expect(events.indexOf(`send zrem ${indexKey} ${ghost}`)).toBeGreaterThan(ghostExists);
    expect(events.filter((e) => e.startsWith("send zrem"))).toEqual([
      `send zrem ${indexKey} ${ghost}`,
    ]);

    // A removal that fails is logged at warn and the read still answers. The failure is real: the
    // store's client signs in as a user every node refuses ZREM to.
    const logger = new Logger("activeRunStore.test", "error");
    const warnings = vi.spyOn(logger, "warn");
    const username = `no_zrem_${randomUUID()}`;
    const password = randomUUID();
    const onEveryNode = (...args: string[]) =>
      Promise.all(client.nodes("all").map((node) => node.call("ACL", ...args)));
    await onEveryNode("SETUSER", username, "on", `>${password}`, "~*", "&*", "+@all", "-zrem");
    const refusingRemoval = createRedisClusterClient({
      nodes: cluster.nodes,
      redisOptions: { username, password },
    });
    try {
      const failing = new ActiveRunStore({ client: refusingRemoval, logger });
      await client.zadd(indexKey, 0, ghost);
      expect((await failing.findManyTaskRunWaitpoints({ where: { waitpointId } })).length).toBe(
        250
      );
      expect(warnings).toHaveBeenCalledTimes(1);
      expect(warnings.mock.calls[0]?.[1]).toMatchObject({ error: expect.stringMatching(/NOPERM/) });
    } finally {
      await refusingRemoval.quit();
      await onEveryNode("DELUSER", username);
    }
    expect(await client.zscore(indexKey, ghost)).toBe("0");
    await store.findManyTaskRunWaitpoints({ where: { waitpointId } });
    expect(await client.zscore(indexKey, ghost)).toBeNull();

    // The overlap's removal: both of the run's indexes, no other, and none of its keys.
    const doubled = runIds[0];
    const keysBefore = {
      run: await runState(client, doubled),
      edges: await client.hgetall(activeRunEdgesKey(doubled)),
      connections: (await client.smembers(activeRunConnectionsKey(doubled))).sort(),
    };
    const context = { client } as unknown as ActiveRunStoreContext;
    await removeWaitpointIndexEntries(context, doubled);
    expect(await client.zscore(indexKey, doubled)).toBeNull();
    expect(await client.zscore(activeRunWaitpointIndexKey(otherWaitpointId), doubled)).toBeNull();
    expect(await client.zcard(indexKey)).toBe(250);
    expect({
      run: await runState(client, doubled),
      edges: await client.hgetall(activeRunEdgesKey(doubled)),
      connections: (await client.smembers(activeRunConnectionsKey(doubled))).sort(),
    }).toEqual(keysBefore);
    await expect(removeWaitpointIndexEntries(context, doubled)).resolves.toBeUndefined();
    expect(await client.zcard(indexKey)).toBe(250);
  });

  // Catches: an edge read sent to a side other than the one its client names, or a member found
  // not held on a lagging replica that is removed without asking the primary.
  it("edge replica reads", async () => {
    const { cluster: replicaCluster, client: replicaClient } = await startActiveRunCluster();
    const replicaMonitor = await monitorCommands(replicaCluster.nodes);
    try {
      const lagging = new ActiveRunStore({ client, replicaClient });
      const runId = generation3RunId();
      const waitpointId = `wp_${runId}`;
      const indexKey = activeRunWaitpointIndexKey(waitpointId);
      await lagging.createRun(buildActiveRunCreateInput(runId));
      await lagging.blockRunWithWaitpointEdges({
        runId,
        waitpointIds: [waitpointId],
        projectId: "p",
      });
      const windowed = async (call: () => Promise<unknown>) => {
        const [fromPrimary, fromReplica] = await Promise.all([
          monitor.mark(),
          replicaMonitor.mark(),
        ]);
        await call();
        const [toPrimary, toReplica] = await Promise.all([monitor.mark(), replicaMonitor.mark()]);
        const names = (commands: MonitoredCommand[]): SentOnNode[] =>
          commands
            .filter((command) => !CONNECTION_COMMANDS.has(command.name))
            .map((command) => ({ port: command.port, command: command.name }));
        return {
          primary: names(monitor.commands().slice(fromPrimary, toPrimary)),
          replica: names(replicaMonitor.commands().slice(fromReplica, toReplica)),
        };
      };
      // The commands each side received, by name, in the order each node ran them.
      const expectWindow = (
        window: Awaited<ReturnType<typeof windowed>>,
        expected: { primary: string[]; replica: string[] }
      ) => {
        expectSentByNode(window.primary, expected.primary, "primary");
        expectSentByNode(window.replica, expected.replica, "replica");
      };
      const reads = (readClient: ReadClient | undefined) =>
        [
          () => lagging.findManyTaskRunWaitpoints({ where: { taskRunId: runId } }, readClient),
          () => lagging.findManyTaskRunWaitpoints({ where: { waitpointId } }, readClient),
          () => lagging.findWaitpointConnectedRunIds(waitpointId, readClient),
        ] as const;

      const branded = markReadReplicaClient({}) as unknown as ReadClient;
      for (const readClient of [undefined, null as unknown as ReadClient, branded]) {
        const [byRun, byWaitpoint, connected] = reads(readClient);
        expectWindow(await windowed(byRun), { primary: [], replica: ["hgetall", "exists"] });
        expectWindow(await windowed(byWaitpoint), { primary: [], replica: ["zrangebylex"] });
        expectWindow(await windowed(connected), { primary: [], replica: ["zrangebylex"] });
      }
      for (const readClient of [lagging.primaryReadClient, {} as ReadClient]) {
        const [byRun, byWaitpoint, connected] = reads(readClient);
        expectWindow(await windowed(byRun), { primary: ["hgetall"], replica: [] });
        expectWindow(await windowed(byWaitpoint), {
          primary: ["zrangebylex", "hgetall"],
          replica: [],
        });
        expectWindow(await windowed(connected), {
          primary: ["zrangebylex", "sismember"],
          replica: [],
        });
      }

      // A member the replica holds for a run held on the primary: confirmed there, kept.
      await replicaClient.zadd(indexKey, 0, runId);
      const [, byWaitpoint, connected] = reads(undefined);
      expectWindow(await windowed(byWaitpoint), {
        primary: ["exists"],
        replica: ["zrangebylex", "hgetall", "exists"],
      });
      expectWindow(await windowed(connected), {
        primary: ["exists"],
        replica: ["zrangebylex", "sismember", "exists"],
      });
      expect(await replicaClient.zscore(indexKey, runId)).toBe("0");
    } finally {
      await replicaMonitor.stop();
      await replicaClient.quit();
      await replicaCluster.stop();
    }
  });

  // Catches: a read of what this store does not hold that sends a command or answers other than
  // "none held", or a Postgres waitpoint or checkpoint of a MemoryDB run that a router sends
  // anywhere but to this store's refusal. The Postgres stores are real, on Prisma clients that
  // never connect (Prisma connects on the first query, and their address refuses connections): a
  // misroute shows in the recorder and fails the query instead of answering it.
  it("none held and refused", async () => {
    const unreachable = "postgresql://postgres:postgres@127.0.0.1:1/postgres";
    const prisma14 = new PrismaClient({ datasources: { db: { url: unreachable } } });
    const prisma17 = new RunOpsPrismaClient({ datasources: { db: { url: unreachable } } });
    const runId = generation3RunId();
    await store.createRun(buildActiveRunCreateInput(runId));
    const from = await monitor.mark();
    const answers = [
      await store.findWaitpoint({ where: { id: `wp_${runId}` } }),
      await store.findWaitpointOnPrimary({ where: { id: `wp_${runId}` } }),
      await store.findTaskRunAttempt({ where: { taskRunId: runId } }),
      await store.findTaskRunCheckpointById(`cp_${runId}`, runId),
      await store.findBatchTaskRunById(`batch_${runId}`),
      await store.findBatchTaskRunByFriendlyId(`batch_${runId}`, `env_${runId}`),
      await store.findBatchTaskRunByIdempotencyKey(`env_${runId}`, "key"),
      await store.findManyWaitpoints({ where: { id: { in: [`wp_${runId}`] } } }),
      await store.findManyWaitpointTags({ where: { environmentId: `env_${runId}` } }),
      await store.findRunsByIdempotencyKeys({
        runtimeEnvironmentId: `env_${runId}`,
        taskIdentifier: "task",
        idempotencyKeys: ["key"],
      }),
      await store.countBatchTaskRunItems({ batchTaskRunId: `batch_${runId}` }),
      await store.clearIdempotencyKey({
        byPredicate: {
          idempotencyKey: "key",
          taskIdentifier: "task",
          runtimeEnvironmentId: `env_${runId}`,
        },
      }),
    ];
    expect(answers).toEqual([...Array(7).fill(null), [], [], [], 0, { count: 0 }]);

    const legacyCalls: string[] = [];
    const newCalls: string[] = [];
    const routing = new RoutingRunStore({
      new: recordingStore(
        new PostgresRunStore({
          prisma: prisma17 as never,
          readOnlyPrisma: prisma17 as never,
          schemaVariant: "dedicated",
        }),
        newCalls
      ),
      legacy: recordingStore(
        new PostgresRunStore({
          prisma: prisma14,
          readOnlyPrisma: prisma14,
          schemaVariant: "legacy",
        }),
        legacyCalls
      ),
      shards: [{ key: MEMORYDB_SHARD_KEY, store }],
    });
    const minted = mintWaitpointIdFor(runId);
    const data = {
      ...minted,
      type: "MANUAL" as const,
      status: "PENDING" as const,
      idempotencyKey: `key_${runId}`,
      userProvidedIdempotencyKey: false,
      projectId: `proj_${runId}`,
      environmentId: `env_${runId}`,
    };
    const colocated = { coLocateWithRunId: runId };
    const refused: Array<[string, () => Promise<unknown>]> = [
      ["createWaitpoint", () => routing.createWaitpoint({ data }, undefined, colocated)],
      ["createWaitpoint", () => routing.createWaitpoint({ data })],
      [
        "upsertWaitpoint",
        () =>
          routing.upsertWaitpoint(
            { where: { id: minted.id }, create: data, update: {} },
            undefined,
            colocated
          ),
      ],
      [
        "upsertWaitpoint",
        () => routing.upsertWaitpoint({ where: { id: minted.id }, create: data, update: {} }),
      ],
      [
        "updateWaitpoint",
        () =>
          routing.updateWaitpoint(
            { where: { idempotencyKey: data.idempotencyKey } as never, data: {} },
            undefined,
            colocated
          ),
      ],
      ["updateWaitpoint", () => routing.updateWaitpoint({ where: { id: minted.id }, data: {} })],
      [
        "createTaskRunCheckpoint",
        () =>
          routing.createTaskRunCheckpoint(
            { data: checkpointInput(runId, `cp_${runId}`) as never },
            runId
          ),
      ],
    ];
    for (const [operation, call] of refused) {
      const error = await call().catch((e: unknown) => e);
      expect(error, operation).toBeInstanceOf(ActiveRunStoreUnsupportedError);
      expect((error as ActiveRunStoreUnsupportedError).operation, operation).toBe(operation);
    }
    const to = await monitor.mark();
    expect(monitor.commands().slice(from, to)).toEqual([]);
    expect([newCalls, legacyCalls]).toEqual([[], []]);
  });

  // Catches: a create that writes its entries before the record or for a held run id, leaves its
  // run off the unsettled stream, settles a stream entry it did not write, sets a lifetime, or
  // sends commands that grow with the runs stored.
  it("entries at create", async () => {
    const created = async (runId: string, parentSpanId: string | undefined) => {
      const from = await monitor.mark();
      const row = await store.createRun(spannedInput(runId, parentSpanId));
      const to = await monitor.mark();
      return { row, commands: monitor.commands().slice(from, to) };
    };
    const runId = generation3RunId();
    const parent = `parent_${runId}`;
    const spanKey = activeRunSpanEntryKey(`env_${runId}`, `span_${runId}`);
    const parentKey = activeRunParentSpanEntryKey(parent);
    const streamKey = activeRunUnsettledStreamKeyForRun(runId);
    const setKey = activeRunUnsettledRunsKeyForRun(runId);
    const keys = runKeys(runId);
    const tag = `{${partitionTag(runToPartition(runId))}}`;

    const { row, commands } = await created(runId, parent);
    expect(row.id).toBe(runId);
    const calls = clientCalls(commands);
    const isScript = (c: MonitoredCommand) => c.name === "evalsha" || c.name === "eval";
    const label = (c: MonitoredCommand) =>
      isScript(c) ? `script ${keysOf(c).join(" ")}` : [c.name, ...c.args].join(" ");
    expect(calls.map(label).sort()).toEqual(
      [
        `script ${[...activeRunWriteKeys(runId), streamKey, setKey].join(" ")}`,
        `set ${spanKey} ${runId}`,
        `sadd ${parentKey} ${runId}`,
        `script ${streamKey} ${setKey}`,
      ].sort()
    );
    for (const key of [...activeRunWriteKeys(runId), streamKey, setKey]) {
      expect(key).toContain(tag);
    }
    // The create script and the settle run on the stream's node, in this order.
    const createCall = calls.findIndex((c) => isScript(c) && keysOf(c).length > 2);
    const settleCall = calls.findIndex((c) => isScript(c) && keysOf(c).length === 2);
    expect(createCall).toBeLessThan(settleCall);

    // The script lists the run after its birth entry and before the change sequence.
    const scripted = commands.filter((c) => c.script);
    const at = (name: string, key: string) =>
      scripted.findIndex((c) => c.name === name && c.args[0] === key);
    const listed = scripted.findIndex(
      (c) =>
        c.name === "xadd" &&
        c.args[0] === streamKey &&
        c.args.slice(-2).join(" ") === `runId ${runId}`
    );
    expect(listed).toBeGreaterThan(at("hset", keys.e));
    expect(listed).toBeLessThan(at("incr", keys.changeSequence));
    const acked = scripted.find((c) => c.name === "xack" && c.args[0] === streamKey);
    expect(acked?.args.slice(1, 2)).toEqual([ACTIVE_RUN_REPAIR_GROUP]);
    const deleted = scripted.find((c) => c.name === "xdel" && c.args[0] === streamKey);
    expect(deleted?.args.slice(1)).toEqual(acked?.args.slice(2));
    // The create adds the run to the unsettled set, and the settle removes it.
    expect(
      scripted
        .filter((c) => c.args[0] === setKey)
        .map((c) => [c.name, ...c.args.slice(1)].join(" "))
    ).toEqual([`sadd ${runId}`, `srem ${runId}`]);
    expect(await client.sismember(setKey, runId)).toBe(0);

    for (const command of commands) {
      expect(["scan", "keys"]).not.toContain(command.name);
      expect(setsLifetime(command)).toBe(false);
    }
    expect(await client.pttl(spanKey)).toBe(-1);
    expect(await client.pttl(parentKey)).toBe(-1);
    expect(await unsettledEntries(client, runId)).toEqual([]);

    // The same calls after twenty more runs are stored.
    for (let i = 0; i < 20; i++) {
      const other = generation3RunId();
      await store.createRun(spannedInput(other, `parent_${other}`));
    }
    const later = generation3RunId();
    const laterCalls = clientCalls((await created(later, `parent_${later}`)).commands);
    expect(laterCalls.map((c) => (isScript(c) ? "script" : c.name)).sort()).toEqual(
      ["script", "set", "sadd", "script"].sort()
    );

    // No parent span id, no parent span entry.
    const orphan = generation3RunId();
    const orphanCalls = clientCalls((await created(orphan, undefined)).commands);
    expect(orphanCalls.map((c) => c.name)).not.toContain("sadd");
    expect(orphanCalls.filter((c) => c.name === "set")).toHaveLength(1);

    // A held run id writes no entry and lists nothing.
    const streamLength = await client.xlen(streamKey);
    const held = await store
      .createRun(
        buildActiveRunCreateInput(runId, {
          data: { spanId: `span_again_${runId}`, parentSpanId: `parent_again_${runId}` },
        })
      )
      .catch((error) => error);
    expect(held).toMatchObject({ code: "P2002" });
    expect(await client.exists(activeRunSpanEntryKey(`env_${runId}`, `span_again_${runId}`))).toBe(
      0
    );
    expect(await client.exists(activeRunParentSpanEntryKey(`parent_again_${runId}`))).toBe(0);
    expect(await client.xlen(streamKey)).toBe(streamLength);
  });

  // Catches: a create that fails when an entry write fails, or settles a stream entry whose run's
  // entries were not all written, and a repair reader that does not rebuild them in one tick.
  it("entry repair", async () => {
    const runId = generation3RunId();
    const parent = `parent_${runId}`;
    const parentKey = activeRunParentSpanEntryKey(parent);
    // SADD on a string answers WRONGTYPE.
    await client.set(parentKey, "planted");
    const row = await store.createRun(spannedInput(runId, parent));
    expect(row.id).toBe(runId);
    expect((await store.findRun({ id: runId }))?.id).toBe(runId);
    expect(await client.get(activeRunSpanEntryKey(`env_${runId}`, `span_${runId}`))).toBe(runId);
    const listed = await unsettledEntries(client, runId);
    expect(listed).toHaveLength(1);

    await client.del(parentKey);
    const sweeper = new ActiveRunRepairSweeper({
      client,
      owner: `entry_repair_${runId}`,
      leaseTtlMs: 30_000,
      minIdleMs: 0,
    });
    try {
      const first = await sweeper.tick();
      expect(first.skipped).toBe(false);
      expect(first.outcomes.filter((o) => o.runId === runId)).toEqual([
        { kind: "repaired", runId },
      ]);
      expect(await client.smembers(parentKey)).toEqual([runId]);
      expect(await unsettledEntries(client, runId)).toEqual([]);
      const second = await sweeper.tick();
      expect(second.skipped).toBe(false);
      expect(second.outcomes.filter((o) => o.runId === runId)).toEqual([]);
    } finally {
      await sweeper.stop();
    }
  });

  // Catches: an entry read that answers a run it does not confirm against the record, removes an
  // entry of a live run, keeps an entry of a run not held, or answers "not held" for an id-less read.
  it("planted entries", async () => {
    const errorStore = new ActiveRunStore({ client, notHeldAnswer: "error" });
    const h2 = generation3RunId();
    const h3 = generation3RunId();
    const h4 = generation3RunId();
    const parent = `parent_${h3}`;
    await store.createRun(spannedInput(h2, undefined));
    await store.createRun(spannedInput(h3, parent));
    await store.createRun(spannedInput(h4, parent));
    const h3Row = await store.findRun({ id: h3 });
    const parentKey = activeRunParentSpanEntryKey(parent);
    const elsewhereKey = activeRunSpanEntryKey(`env_${h2}`, `span_other_${h2}`);
    await client.set(elsewhereKey, h2);

    const plantedReads = async (s: ActiveRunStore) => {
      const unknown = generation3RunId();
      const spanKey = activeRunSpanEntryKey(`env_${unknown}`, `span_${unknown}`);
      const bySpan = { spanId: `span_${unknown}`, runtimeEnvironmentId: `env_${unknown}` };
      await client.set(spanKey, unknown);
      const unknownRead = await s.findRun(bySpan);
      const unknownGone = (await client.exists(spanKey)) === 0;
      await client.set(spanKey, unknown);
      const thrown = await s.findRunOrThrow(bySpan).catch((e: unknown) => e);
      const elsewhere = await s.findRun({
        spanId: `span_other_${h2}`,
        runtimeEnvironmentId: `env_${h2}`,
      });
      await client.sadd(parentKey, unknown);
      const inEnvironment = await s.findRuns({
        where: { runtimeEnvironmentId: `env_${h3}`, parentSpanId: parent },
      });
      const members = (await client.smembers(parentKey)).sort();
      const all = await s.findRuns({ where: { parentSpanId: parent } });
      return {
        unknownRead,
        unknownGone,
        thrown: {
          code: (thrown as { code?: unknown }).code,
          notHeld: thrown instanceof ActiveRunNotHeldError,
          known: thrown instanceof Prisma.PrismaClientKnownRequestError,
        },
        elsewhere,
        elsewhereKept: await client.get(elsewhereKey),
        inEnvironment,
        members,
        all: all.map((run) => run.id).sort(),
      };
    };
    const expected = {
      unknownRead: null,
      unknownGone: true,
      thrown: { code: "P2025", notHeld: false, known: true },
      elsewhere: null,
      elsewhereKept: h2,
      inEnvironment: [h3Row],
      members: [h3, h4].sort(),
      all: [h3, h4].sort(),
    };
    expect(await plantedReads(store)).toEqual(expected);
    expect(await plantedReads(errorStore)).toEqual(expected);
  });

  // Catches: an entry read sent to a side other than the one its client names, or a late entry
  // removed on a replica's word or without the primary's confirmation.
  it("entry reads by client", async () => {
    const { cluster: replicaCluster, client: replicaClient } = await startActiveRunCluster();
    const replicaMonitor = await monitorCommands(replicaCluster.nodes);
    try {
      const logger = new Logger("entry-reads", "error");
      const warn = vi.spyOn(logger, "warn");
      const lagging = new ActiveRunStore({ client, replicaClient, logger });
      const runId = generation3RunId();
      const parent = `parent_${runId}`;
      await lagging.createRun(spannedInput(runId, parent));
      const spanKey = activeRunSpanEntryKey(`env_${runId}`, `span_${runId}`);
      const parentKey = activeRunParentSpanEntryKey(parent);
      const recordRead = `hgetall ${activeRunRecordKey(runId)}`;
      type Sent = { port: number; command: string };
      const windowed = async (call: () => Promise<unknown>) => {
        const [fromPrimary, fromReplica] = await Promise.all([
          monitor.mark(),
          replicaMonitor.mark(),
        ]);
        const outcome = await call();
        const [toPrimary, toReplica] = await Promise.all([monitor.mark(), replicaMonitor.mark()]);
        const sent = (commands: MonitoredCommand[]): Sent[] =>
          clientCalls(commands).map((c) => ({
            port: c.port,
            command: [c.name, ...c.args].join(" "),
          }));
        return {
          outcome,
          primary: sent(monitor.commands().slice(fromPrimary, toPrimary)),
          replica: sent(replicaMonitor.commands().slice(fromReplica, toReplica)),
        };
      };
      // One node's MONITOR stream keeps the order that node ran its commands in, but the streams of
      // several nodes reach the test in no fixed order. So the commands a side received are
      // compared as a multiset, and the commands each node received in the order listed.
      const expectSent = (sent: Sent[], expected: string[], label?: string) => {
        expect(sent.map((s) => s.command).sort(), label).toEqual([...expected].sort());
        for (const port of new Set(sent.map((s) => s.port))) {
          const onNode = sent.filter((s) => s.port === port).map((s) => s.command);
          expect(onNode, label).toEqual(expected.filter((command) => onNode.includes(command)));
        }
      };
      const expectWindow = (
        window: Awaited<ReturnType<typeof windowed>>,
        expected: { outcome: unknown; primary: string[]; replica: string[] },
        label?: string
      ) => {
        expect(window.outcome, label).toEqual(expected.outcome);
        expectSent(window.primary, expected.primary, label);
        expectSent(window.replica, expected.replica, label);
      };
      const bySpan = (span: string) => ({ spanId: span, runtimeEnvironmentId: `env_${runId}` });
      const spanScan = (key: string) => `sscan ${key} 0 COUNT 100`;

      const branded = markReadReplicaClient({}) as unknown as ReadClient;
      for (const [label, replica] of [
        ["no client", undefined],
        ["a branded replica", branded],
      ] as const) {
        const span = await windowed(() => lagging.findRun(bySpan(`span_${runId}`), replica));
        expectWindow(span, { outcome: null, primary: [], replica: [`get ${spanKey}`] }, label);
        const children = await windowed(() =>
          lagging.findRuns({ where: { parentSpanId: parent } }, replica)
        );
        expectWindow(children, { outcome: [], primary: [], replica: [spanScan(parentKey)] }, label);
      }

      const writer = {} as ReadClient;
      for (const [label, call] of [
        [
          "findRun, the primary read client",
          () => lagging.findRun(bySpan(`span_${runId}`), lagging.primaryReadClient),
        ],
        ["findRun, a writer", () => lagging.findRun(bySpan(`span_${runId}`), writer)],
        ["findRunOnPrimary", () => lagging.findRunOnPrimary(bySpan(`span_${runId}`))],
      ] as const) {
        const { outcome, primary, replica } = await windowed(call);
        expect((outcome as { id?: unknown } | null)?.id, label).toBe(runId);
        expectSent(primary, [`get ${spanKey}`, recordRead], label);
        expectSent(replica, [], label);
      }
      for (const [label, primaryClient] of [
        ["findRuns, the primary read client", lagging.primaryReadClient],
        ["findRuns, a writer", writer],
      ] as const) {
        const { outcome, primary, replica } = await windowed(() =>
          lagging.findRuns({ where: { parentSpanId: parent } }, primaryClient)
        );
        expect(
          (outcome as Array<{ id: string }>).map((run) => run.id),
          label
        ).toEqual([runId]);
        expectSent(primary, [spanScan(parentKey), recordRead], label);
        expectSent(replica, [], label);
      }

      // The replica lists the run before its record arrives: lag, so nothing is removed.
      await replicaClient.set(spanKey, runId);
      await replicaClient.sadd(parentKey, runId);
      const recordProbe = `exists ${activeRunRecordKey(runId)}`;
      const laggingSpan = await windowed(() => lagging.findRun(bySpan(`span_${runId}`)));
      expectWindow(laggingSpan, {
        outcome: null,
        primary: [recordProbe],
        replica: [`get ${spanKey}`, recordRead],
      });
      const laggingChildren = await windowed(() =>
        lagging.findRuns({ where: { parentSpanId: parent } })
      );
      expectWindow(laggingChildren, {
        outcome: [],
        primary: [recordProbe],
        replica: [spanScan(parentKey), recordRead],
      });
      for (const side of [client, replicaClient]) {
        expect(await side.get(spanKey)).toBe(runId);
        expect(await side.smembers(parentKey)).toEqual([runId]);
      }

      // A run the primary does not hold either: its entries are removed on the primary.
      const unknown = generation3RunId();
      const unknownSpanKey = activeRunSpanEntryKey(`env_${runId}`, `span_${unknown}`);
      const unknownParentKey = activeRunParentSpanEntryKey(`parent_${unknown}`);
      await replicaClient.set(unknownSpanKey, unknown);
      await replicaClient.sadd(unknownParentKey, unknown);
      const unknownProbe = `exists ${activeRunRecordKey(unknown)}`;
      // The record and the entry may live on different nodes, whose MONITOR streams are not
      // ordered against each other. So the order is taken where the store sends: the primary
      // client's probe and removal calls are observed, and still called through.
      const events: string[] = [];
      const observed = (["exists", "eval", "srem"] as const).map((name) => {
        const methods = client as unknown as Record<
          string,
          (...args: unknown[]) => Promise<unknown>
        >;
        const original = methods[name].bind(client);
        return vi.spyOn(methods, name).mockImplementation((...args: unknown[]) => {
          // A script's source is left out: its key and argument name the removal.
          const command = [name, ...(name === "eval" ? args.slice(1) : args)].join(" ");
          if (!command.includes(unknown)) return original(...args);
          events.push(`sent ${command}`);
          const reply = original(...args);
          reply.then(
            () => events.push(`answered ${command}`),
            () => events.push(`failed ${command}`)
          );
          return reply;
        });
      });
      try {
        const lateSpan = await windowed(() => lagging.findRun(bySpan(`span_${unknown}`)));
        const removal = lateSpan.primary.find((s) => s.command.startsWith("eval "))?.command;
        expect(removal).toContain(` 1 ${unknownSpanKey} ${unknown}`);
        expect(lateSpan.outcome).toBeNull();
        expectSent(lateSpan.primary, [unknownProbe, removal ?? "eval"]);
        // The removal is sent only once the primary has answered the probe.
        const spanRemoval = `eval 1 ${unknownSpanKey} ${unknown}`;
        expect(events).toEqual([
          `sent ${unknownProbe}`,
          `answered ${unknownProbe}`,
          `sent ${spanRemoval}`,
          `answered ${spanRemoval}`,
        ]);
        events.length = 0;
        const lateChildren = await windowed(() =>
          lagging.findRuns({ where: { parentSpanId: `parent_${unknown}` } })
        );
        expect(lateChildren.outcome).toEqual([]);
        const parentRemoval = `srem ${unknownParentKey} ${unknown}`;
        expectSent(lateChildren.primary, [unknownProbe, parentRemoval]);
        expect(events).toEqual([
          `sent ${unknownProbe}`,
          `answered ${unknownProbe}`,
          `sent ${parentRemoval}`,
          `answered ${parentRemoval}`,
        ]);
      } finally {
        for (const spy of observed) spy.mockRestore();
      }

      // The removal deletes a span entry only while it still names the late run: an entry a later
      // create of another run wrote stays.
      await replicaClient.set(spanKey, unknown);
      expect(await lagging.findRun(bySpan(`span_${runId}`))).toBeNull();
      expect(await client.get(spanKey)).toBe(runId);
      expect(
        await lagging.findRun(bySpan(`span_${runId}`), lagging.primaryReadClient)
      ).toMatchObject({ id: runId });

      // A removal that fails is logged and the read still answers.
      const failingSpanKey = activeRunSpanEntryKey(`env_${runId}`, `span_failing_${unknown}`);
      const failingParentKey = activeRunParentSpanEntryKey(`parent_failing_${unknown}`);
      await replicaClient.set(failingSpanKey, unknown);
      await replicaClient.sadd(failingParentKey, unknown);
      // The primary holds keys of the other type, so the removal's GET and SREM answer WRONGTYPE.
      await client.sadd(failingSpanKey, "other");
      await client.set(failingParentKey, "other");
      try {
        warn.mockClear();
        expect(await lagging.findRun(bySpan(`span_failing_${unknown}`))).toBeNull();
        expect(
          await lagging.findRuns({ where: { parentSpanId: `parent_failing_${unknown}` } })
        ).toEqual([]);
        expect(
          warn.mock.calls.filter(
            ([message]) => message === "ActiveRunStore could not remove a late entry"
          )
        ).toHaveLength(2);
      } finally {
        await client.del(failingSpanKey);
        await client.del(failingParentKey);
      }
    } finally {
      await replicaMonitor.stop();
      await replicaClient.quit();
      await replicaCluster.stop();
    }
  });

  // Catches: a parent span read that reads every run stored, stops before its page is complete,
  // or pages before it orders.
  it("paged entry reads", async () => {
    const parent = `parent_paged_${generation3RunId()}`;
    const created: Array<{ id: string; createdAt: Date }> = [];
    for (let i = 0; i < 250; i++) {
      const runId = generation3RunId();
      const createdAt = new Date(Date.UTC(2026, 2, 1, 9, 0, 0, i));
      await store.createRun(spannedInput(runId, parent, { createdAt }));
      created.push({ id: runId, createdAt });
    }
    for (let i = 0; i < 20; i++) {
      const runId = generation3RunId();
      await store.createRun(spannedInput(runId, `parent_${runId}`));
    }
    const window = async (call: () => Promise<Array<{ id?: unknown }>>) => {
      const from = await monitor.mark();
      const rows = await call();
      const to = await monitor.mark();
      const names = clientCalls(monitor.commands().slice(from, to)).map((c) => c.name);
      const count = (name: string) => names.filter((n) => n === name).length;
      return {
        rows,
        names,
        sscan: count("sscan"),
        hgetall: count("hgetall"),
        hmget: count("hmget"),
      };
    };

    const all = await window(() => store.findRuns({ where: { parentSpanId: parent } }));
    expect(all.rows).toHaveLength(250);
    expect(all.sscan).toBeGreaterThanOrEqual(3);
    expect(all.hgetall).toBe(250);
    expect(all.names.filter((n) => n !== "sscan" && n !== "hgetall")).toEqual([]);

    const firstPage = await window(() =>
      store.findRuns({ where: { parentSpanId: parent }, take: 50 })
    );
    expect(firstPage.rows).toHaveLength(50);
    expect(firstPage.hgetall).toBeLessThan(250);
    // A page after `skip` rows is full too: the read stops only once `skip + take` rows are kept.
    for (const skip of [100, 200]) {
      const skipped = await window(() =>
        store.findRuns({ where: { parentSpanId: parent }, take: 50, skip, select: { id: true } })
      );
      expect(skipped.rows, `skip ${skip}`).toHaveLength(50);
    }

    const latest = await window(() =>
      store.findRuns({
        where: { parentSpanId: parent },
        take: 50,
        orderBy: { createdAt: "desc" },
        select: { id: true },
      })
    );
    // With a `select`, each record read is the selected, filtered and ordered columns only.
    expect([latest.hgetall, latest.hmget]).toEqual([0, 250]);
    expect(latest.rows.map((row) => row.id)).toEqual(
      created
        .slice(-50)
        .reverse()
        .map((run) => run.id)
    );

    const small = `parent_small_${generation3RunId()}`;
    for (let i = 0; i < 3; i++) await store.createRun(spannedInput(generation3RunId(), small));
    const three = await window(() => store.findRuns({ where: { parentSpanId: small } }));
    expect(three.rows).toHaveLength(3);
    expect(three.names).toEqual(["sscan", "hgetall", "hgetall", "hgetall"]);
  });

  // Catches: a keyed read that refuses, sends a command or answers "not held", so a keyed trigger
  // fails once the gate opens.
  it("reads of groups the store does not hold", async () => {
    const errorStore = new ActiveRunStore({ client, notHeldAnswer: "error" });
    const runId = generation3RunId();
    await store.createRun(spannedInput(runId, `parent_${runId}`));
    const environmentId = `env_${runId}`;
    const keyed = {
      idempotencyKey: `key_${runId}`,
      runtimeEnvironmentId: environmentId,
      taskIdentifier: "create-task",
    };
    const from = await monitor.mark();
    for (const s of [store, errorStore]) {
      expect(await s.findRun(keyed)).toBeNull();
      expect(await s.findRunOnPrimary(keyed)).toBeNull();
      const thrown = await s.findRunOrThrow(keyed).catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      expect(thrown).toMatchObject({ code: "P2025" });
      expect(thrown).not.toBeInstanceOf(ActiveRunNotHeldError);
      for (const where of [
        { idempotencyKey: `key_${runId}`, runtimeEnvironmentId: environmentId },
      ]) {
        expect(await s.findRuns({ where }), JSON.stringify(where)).toEqual([]);
      }
    }
    const to = await monitor.mark();
    expect(monitor.commands().slice(from, to)).toEqual([]);
  });

  // Catches: a repair reader that runs without its lease, settles a run it should retry, leaves a
  // crashed reader's entries pending, or makes its groups on every tick.
  it("repair reader", async () => {
    const leaseKey = activeRunRepairLeaseKey();
    // (a) A stream entry for a run never held.
    const unknown = generation3RunId();
    await client.xadd(activeRunUnsettledStreamKeyForRun(unknown), "*", "runId", unknown);
    // A stream entry that names no run.
    const unnamedStream = activeRunUnsettledStreamKeyForRun(unknown);
    const unnamedEntry = await client.xadd(unnamedStream, "*", "note", "no run");
    // (b) A run whose entries are lost, delivered to a reader that crashed before settling it.
    const lost = generation3RunId();
    const parent = `parent_${lost}`;
    await store.createRun(spannedInput(lost, parent));
    const spanKey = activeRunSpanEntryKey(`env_${lost}`, `span_${lost}`);
    const parentKey = activeRunParentSpanEntryKey(parent);
    await client.del(spanKey);
    await client.del(parentKey);
    const lostStream = activeRunUnsettledStreamKeyForRun(lost);
    await client
      .xgroup("CREATE", lostStream, ACTIVE_RUN_REPAIR_GROUP, "0", "MKSTREAM")
      .catch((error: Error) => {
        if (!error.message.includes("BUSYGROUP")) throw error;
      });
    const lostEntry = await client.xadd(lostStream, "*", "runId", lost);
    await client.xreadgroup(
      "GROUP",
      ACTIVE_RUN_REPAIR_GROUP,
      "crashed",
      "COUNT",
      1000,
      "STREAMS",
      lostStream,
      ">"
    );

    const reclaiming = new ActiveRunRepairSweeper({
      client,
      owner: `reclaiming_${lost}`,
      leaseTtlMs: 30_000,
      minIdleMs: 0,
    });
    try {
      const from = await monitor.mark();
      const { skipped, outcomes } = await reclaiming.tick();
      const to = await monitor.mark();
      expect(skipped).toBe(false);
      expect(outcomes.filter((o) => o.runId === unknown)).toEqual([
        { kind: "notHeld", runId: unknown },
      ]);
      expect(await unsettledEntries(client, unknown)).toEqual([]);
      expect(outcomes).toContainEqual({ kind: "notHeld", runId: "" });
      expect(await client.xrange(unnamedStream, unnamedEntry!, unnamedEntry!)).toEqual([]);
      const entryWrites = monitor
        .commands()
        .slice(from, to)
        .filter((c) => (c.name === "set" || c.name === "sadd") && c.args.includes(unknown));
      expect(entryWrites).toEqual([]);

      expect(outcomes.filter((o) => o.runId === lost)).toEqual([{ kind: "repaired", runId: lost }]);
      expect(await client.get(spanKey)).toBe(lost);
      expect(await client.smembers(parentKey)).toEqual([lost]);
      const pending = (await client.xpending(
        lostStream,
        ACTIVE_RUN_REPAIR_GROUP,
        "-",
        "+",
        1000
      )) as Array<[string, ...unknown[]]>;
      expect(pending.map(([id]) => id)).not.toContain(lostEntry);
      expect(await unsettledEntries(client, lost)).toEqual([]);

      // A run whose entry write fails is left pending, then repaired once the write succeeds.
      const failing = generation3RunId();
      const failingParentKey = activeRunParentSpanEntryKey(`parent_${failing}`);
      await store.createRun(spannedInput(failing, `parent_${failing}`));
      await client.del(failingParentKey);
      await client.set(failingParentKey, "planted");
      const failingStream = activeRunUnsettledStreamKeyForRun(failing);
      const failingEntry = await client.xadd(failingStream, "*", "runId", failing);
      const retried = await reclaiming.tick();
      expect(retried.outcomes.filter((o) => o.runId === failing)).toEqual([
        { kind: "retry", runId: failing },
      ]);
      const stillPending = (await client.xpending(
        failingStream,
        ACTIVE_RUN_REPAIR_GROUP,
        "-",
        "+",
        1000
      )) as Array<[string, ...unknown[]]>;
      expect(stillPending.map(([id]) => id)).toContain(failingEntry);
      expect(await unsettledEntries(client, failing)).toEqual([failingEntry]);
      await client.del(failingParentKey);
      const repaired = await reclaiming.tick();
      expect(repaired.outcomes.filter((o) => o.runId === failing)).toEqual([
        { kind: "repaired", runId: failing },
      ]);
      expect(await client.smembers(failingParentKey)).toEqual([failing]);
      expect(await unsettledEntries(client, failing)).toEqual([]);
    } finally {
      await reclaiming.stop();
    }

    // (c) One holder at a time; the lease passes on at stop().
    const a = new ActiveRunRepairSweeper({ client, owner: "a", leaseTtlMs: 30_000 });
    const b = new ActiveRunRepairSweeper({ client, owner: "b", leaseTtlMs: 30_000 });
    try {
      expect((await a.tick()).skipped).toBe(false);
      expect(await client.get(leaseKey)).toBe("a");
      const from = await monitor.mark();
      expect(await b.tick()).toEqual({ skipped: true, outcomes: [] });
      const to = await monitor.mark();
      const names = monitor
        .commands()
        .slice(from, to)
        .map((c) => c.name);
      for (const name of ["xautoclaim", "xreadgroup", "hgetall"]) expect(names).not.toContain(name);
      await a.stop();
      expect(await client.exists(leaseKey)).toBe(0);
      expect((await b.tick()).skipped).toBe(false);
    } finally {
      await a.stop();
      await b.stop();
    }

    // (d) A tick never overlaps the one before; (e) the groups are made once per sweeper.
    const single = new ActiveRunRepairSweeper({
      client,
      owner: `single_${lost}`,
      leaseTtlMs: 30_000,
    });
    try {
      const ticked = async (call: () => Promise<unknown>) => {
        const from = await monitor.mark();
        const result = await call();
        const to = await monitor.mark();
        const commands = monitor.commands().slice(from, to);
        return { result, commands, names: commands.map((c) => c.name) };
      };
      const first = await ticked(async () => {
        const running = single.tick();
        const overlapping = await single.tick();
        return { overlapping, running: await running };
      });
      expect(first.result).toMatchObject({
        overlapping: { skipped: true, outcomes: [] },
        running: { skipped: false },
      });
      expect(first.names.filter((n) => n === "xgroup")).toHaveLength(256);
      const second = await ticked(() => single.tick());
      expect(second.result).toMatchObject({ skipped: false });
      expect(second.names).not.toContain("xgroup");
      // Each stream read is bounded: COUNT 64 on every XREADGROUP and XAUTOCLAIM.
      const reads = second.commands.filter((c) => c.name === "xreadgroup");
      const claims = second.commands.filter((c) => c.name === "xautoclaim");
      expect(reads).toHaveLength(256);
      expect(claims).toHaveLength(256);
      for (const command of reads) expect(command.args.slice(3, 5)).toEqual(["COUNT", "64"]);
      for (const command of claims) expect(command.args.slice(-2)).toEqual(["COUNT", "64"]);
      for (const names of [first.names, second.names]) {
        expect(names).not.toContain("scan");
        expect(names).not.toContain("keys");
      }
    } finally {
      await single.stop();
    }
  });

  // Catches: groups made by a command the cluster client cannot route by its key, so it goes to a
  // sampled primary, which redirects it (or, when that primary hangs, holds up a partition it does
  // not own).
  it("repair groups made on their streams' primaries", async () => {
    // Every primary's count of group creations it redirected (`rejected_calls`), by any means.
    const redirected = () =>
      cluster.nodes
        .map(({ port }) =>
          cluster
            .cli(port, "INFO", "commandstats")
            .split("\n")
            .filter((line) => /^cmdstat_(xgroup\|create|eval|evalsha):/.test(line))
            .map((line) => Number(/rejected_calls=(\d+)/.exec(line)?.[1] ?? 0))
            .reduce((sum, count) => sum + count, 0)
        )
        .reduce((sum, count) => sum + count, 0);
    const sweeper = new ActiveRunRepairSweeper({
      client,
      owner: `by_slot_${generation3RunId()}`,
      leaseTtlMs: 30_000,
    });
    try {
      const before = redirected();
      const from = await monitor.mark();
      expect((await sweeper.tick()).skipped).toBe(false);
      const to = await monitor.mark();
      expect(redirected() - before).toBe(0);
      const creations = monitor
        .commands()
        .slice(from, to)
        .filter((c) => c.name === "xgroup");
      expect(creations).toHaveLength(256);
      for (let partition = 0; partition < 256; partition++) {
        const stream = activeRunUnsettledStreamKey(partition);
        expect(creations.filter((c) => c.args[1] === stream)).toHaveLength(1);
        const groups = (await client.xinfo("GROUPS", stream)) as Array<Array<string | number>>;
        expect(groups.map((group) => group[1])).toContain(ACTIVE_RUN_REPAIR_GROUP);
      }
    } finally {
      await sweeper.stop();
    }
  });

  // Catches: a reader that does not renew its lease during a tick longer than the lease, so a
  // second reader takes it while the first still reads.
  it("repair lease renewal", async () => {
    const leaseKey = activeRunRepairLeaseKey();
    const leaseTtlMs = 400;
    // The reply of every lease script the sweeper sends.
    const leaseReplies: unknown[] = [];
    // A client whose XAUTOCLAIM answers 5 ms late: a tick over 256 partitions takes over a second.
    const slow = new Proxy(client, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key === "xautoclaim") {
          const xautoclaim = value as (...args: unknown[]) => Promise<unknown>;
          return async (...args: unknown[]) => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return xautoclaim.apply(target, args);
          };
        }
        if (key === "eval") {
          const evaluate = value as (...args: unknown[]) => Promise<unknown>;
          return async (...args: unknown[]) => {
            const reply = await evaluate.apply(target, args);
            if (args[2] === leaseKey) leaseReplies.push(reply);
            return reply;
          };
        }
        return value;
      },
    });
    const sweeper = new ActiveRunRepairSweeper({ client: slow, owner: "renewing", leaseTtlMs });
    try {
      const started = Date.now();
      const { skipped } = await sweeper.tick();
      const elapsed = Date.now() - started;
      expect(skipped).toBe(false);
      expect(elapsed).toBeGreaterThan(1_000);
      // Taken at the first partition, then renewed every quarter of the lease: held throughout.
      expect(leaseReplies.length).toBeGreaterThanOrEqual(Math.floor(elapsed / leaseTtlMs) + 1);
      expect(leaseReplies.every((reply) => reply === 1)).toBe(true);
    } finally {
      await sweeper.stop();
    }
  });

  // Catches: a reader that restarts its XAUTOCLAIM at the front of a partition's pending list on
  // every tick, so entries after the first 64 that keep failing starve.
  it("repair cursor", async () => {
    const runId = generation3RunId();
    const parentKey = activeRunParentSpanEntryKey(`parent_${runId}`);
    await store.createRun(spannedInput(runId, `parent_${runId}`));
    // Every repair of the run fails: SADD on a string answers WRONGTYPE.
    await client.del(parentKey);
    await client.set(parentKey, "planted");
    const stream = activeRunUnsettledStreamKeyForRun(runId);
    await client
      .xgroup("CREATE", stream, ACTIVE_RUN_REPAIR_GROUP, "0", "MKSTREAM")
      .catch((error: Error) => {
        if (!error.message.includes("BUSYGROUP")) throw error;
      });
    const planted: string[] = [];
    for (let i = 0; i < 100; i++) planted.push((await client.xadd(stream, "*", "runId", runId))!);
    await client.xreadgroup(
      "GROUP",
      ACTIVE_RUN_REPAIR_GROUP,
      "crashed",
      "COUNT",
      1000,
      "STREAMS",
      stream,
      ">"
    );
    const sweeper = new ActiveRunRepairSweeper({
      client,
      owner: `cursor_${runId}`,
      leaseTtlMs: 30_000,
      minIdleMs: 0,
    });
    const retriesOf = (outcomes: Array<{ kind: string; runId: string }>) =>
      outcomes.filter((o) => o.runId === runId && o.kind === "retry").length;
    try {
      // The first tick reclaims the first 64; the second goes on from where it stopped.
      expect(retriesOf((await sweeper.tick()).outcomes)).toBe(64);
      expect(retriesOf((await sweeper.tick()).outcomes)).toBe(36);
    } finally {
      await sweeper.stop();
      await client.xack(stream, ACTIVE_RUN_REPAIR_GROUP, ...planted);
      await client.xdel(stream, ...planted);
      await client.del(parentKey);
    }
  });

  // Catches: a shard that refuses the consumer group creation stopping repair on every other shard,
  // or a refused partition that is not tried again once the shard accepts.
  it("repair with a shard refusing", async () => {
    const slots = (await client.cluster("SLOTS")) as unknown as Array<
      [number, number, [string, number]]
    >;
    const portOf = (key: string) => {
      const slot = slotOf(key);
      const range = slots.find(([start, end]) => slot >= start && slot <= end);
      if (!range) throw new Error(`no node serves slot ${slot}`);
      return Number(range[2][1]);
    };
    // A run whose unsettled stream lives on the given node, or on any other node.
    const runOn = (port: number, same: boolean) => {
      for (;;) {
        const runId = generation3RunId();
        if ((portOf(activeRunUnsettledStreamKeyForRun(runId)) === port) === same) return runId;
      }
    };
    // A run created with its span entry lost and its stream entry left unsettled.
    const unsettled = async (runId: string) => {
      await store.createRun(spannedInput(runId, undefined));
      await client.del(activeRunSpanEntryKey(`env_${runId}`, `span_${runId}`));
      await client.xadd(activeRunUnsettledStreamKeyForRun(runId), "*", "runId", runId);
    };
    const refusing = Number(client.nodes("master")[0].options.port);
    const healthyRun = runOn(refusing, false);
    const refusedRun = runOn(refusing, true);
    await unsettled(healthyRun);
    await unsettled(refusedRun);

    // The sweeper's user may run every command, except XGROUP on one primary.
    const user = `repairer_${healthyRun}`;
    const password = `secret_${healthyRun}`;
    for (const { port } of cluster.nodes) {
      cluster.cli(port, "ACL", "SETUSER", user, "on", `>${password}`, "~*", "&*", "+@all");
    }
    cluster.cli(refusing, "ACL", "SETUSER", user, "-xgroup");
    const refusedClient = createRedisClusterClient({
      nodes: cluster.nodes,
      redisOptions: { username: user, password },
    });
    const sweeper = new ActiveRunRepairSweeper({
      client: refusedClient,
      owner: user,
      leaseTtlMs: 30_000,
      // A fresh sweeper's group reads only new entries of a group made before; reclaim the rest.
      minIdleMs: 0,
    });
    // XGROUP names no key ioredis can route by, so each creation goes to a random node first: a
    // healthy partition's creation is refused when it lands on the refusing node, and made on a
    // later tick.
    const repairedBy = async (runId: string, ticks: number) => {
      for (let i = 0; i < ticks; i++) {
        const { skipped, outcomes } = await sweeper.tick();
        expect(skipped).toBe(false);
        if (outcomes.some((o) => o.runId === runId && o.kind === "repaired")) return true;
      }
      return false;
    };
    try {
      expect(await repairedBy(healthyRun, 10)).toBe(true);
      expect(
        await client.get(activeRunSpanEntryKey(`env_${healthyRun}`, `span_${healthyRun}`))
      ).toBe(healthyRun);
      expect(await unsettledEntries(client, healthyRun)).toEqual([]);
      // The refusing node's own partitions stay unread while it refuses.
      expect(await unsettledEntries(client, refusedRun)).toHaveLength(1);

      cluster.cli(refusing, "ACL", "SETUSER", user, "+xgroup");
      expect(await repairedBy(refusedRun, 1)).toBe(true);
      expect(await unsettledEntries(client, refusedRun)).toEqual([]);
    } finally {
      await sweeper.stop();
      await refusedClient.quit();
      for (const { port } of cluster.nodes) cluster.cli(port, "ACL", "DELUSER", user);
    }
  });

  // Catches: a unit whose reads miss its own staged writes, whose writes reach MemoryDB before the
  // callback returns or in more than one script, that commits after a throw or a refusal, calls its
  // callback twice, stays open after it returns, or lets another run or a write with its own script
  // into the unit.
  it("transaction unit", async () => {
    const runId = generation3RunId();
    const keys = runKeys(runId);
    await store.createRun(birthInput(runId));
    await client.del(keys.pending);
    await client.zrem(keys.pendingIndex, runId);
    const calls: number[] = [];
    const once = <R>(fn: (unit: RunStore, tx: PrismaClientOrTransaction) => Promise<R>) => {
      const i = calls.push(0) - 1;
      return (unit: RunStore, tx: PrismaClientOrTransaction) => {
        calls[i]++;
        return fn(unit, tx);
      };
    };
    const requeueAndSnapshot = (
      id: string,
      previous: string,
      options: { last?: () => Promise<unknown>; extra?: Partial<CreateExecutionSnapshotInput> } = {}
    ) =>
      once(async (unit, tx) => {
        const requeued = await unit.requeueRun(
          runId,
          { select: { id: true, status: true }, workerQueue: "worker-queue-moved" },
          tx
        );
        const written = await unit.createExecutionSnapshot(
          queuedSnapshot(runId, id, previous, options.extra),
          tx
        );
        await options.last?.();
        return { requeued, snapshotId: written.id };
      });
    const statusAndQueue = (
      run: { status?: unknown; workerQueue?: unknown } | null | undefined
    ) => [run?.status, run?.workerQueue];
    const sentSince = async (from: number) => sentCommands(await commandsSince(monitor, from));

    // A read inside the unit sees its earlier write, and a read of another run does not; the outer
    // store sees the committed record.
    const neighbour = generation3RunId();
    await store.createRun(birthInput(neighbour));
    const reads = await store.runInTransaction(
      runId,
      once(async (unit, tx) => {
        await unit.requeueRun(
          runId,
          { select: { id: true }, workerQueue: "worker-queue-moved" },
          tx
        );
        const inside = [
          await unit.findRun({ id: runId }, tx),
          await unit.findRunOrThrow({ id: runId }, tx),
          await unit.findRunOnPrimary({ id: runId }),
          ...(await unit.findRuns({ where: { id: { in: [runId] } } }, tx)),
          (await unit.findRunsByIds([runId], tx)).get(runId),
          // With a select, only its columns are read, the staged ones included.
          await unit.findRun({ id: runId }, { select: { status: true, workerQueue: true } }, tx),
          (
            await unit.findRunsByIds([runId], { select: { status: true, workerQueue: true } }, tx)
          ).get(runId),
        ];
        return {
          inside,
          neighbour: await unit.findRun({ id: neighbour }, tx),
          primaryReadClient: unit.primaryReadClient,
          outside: await store.findRun({ id: runId }),
        };
      })
    );
    expect(statusAndQueue(reads.neighbour)).toEqual(["PENDING_VERSION", "worker-queue-create"]);
    expect(reads.primaryReadClient).toBe(store.primaryReadClient);
    expect(reads.inside.map(statusAndQueue)).toEqual(
      Array(7).fill(["PENDING", "worker-queue-moved"])
    );
    expect(statusAndQueue(reads.outside)).toEqual(["PENDING_VERSION", "worker-queue-create"]);
    expect(statusAndQueue(await store.findRun({ id: runId }))).toEqual([
      "PENDING",
      "worker-queue-moved",
    ]);
    expect(statusAndQueue(await store.findRunOnPrimary({ id: runId }))).toEqual([
      "PENDING",
      "worker-queue-moved",
    ]);

    // Every read inside a unit goes to the primary, whatever client it is given.
    const replicaReads: string[] = [];
    const replicaClient = new Proxy(client, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== "hgetall") return value;
        const hgetall = value as (...args: unknown[]) => Promise<unknown>;
        return (...args: unknown[]) => {
          replicaReads.push(String(args[0]));
          return hgetall.apply(target, args);
        };
      },
    });
    const split = new ActiveRunStore({ client, replicaClient });
    await split.runInTransaction(
      runId,
      once(async (unit) => {
        await unit.requeueRun(runId, { select: { id: true } });
        await unit.findRun({ id: runId });
        await unit.findRuns({ where: { id: { in: [runId] } } });
        await unit.findRunsByIds([runId]);
      })
    );
    expect(replicaReads).toEqual([]);
    await split.findRun({ id: runId });
    expect(replicaReads).toEqual([keys.record]);

    // A unit of a requeue and a snapshot whose callback ends with a stand-in for the run-queue
    // publish, on the run's node: the unit reads before it and commits one script after it.
    const sentinel = `sentinel:{${partitionTag(runToPartition(runId))}}:${runId}`;
    const defineCommand = vi.spyOn(client, "defineCommand");
    const before = await beforeMeasuredWrite(client, runId);
    const from = await monitor.mark();
    const committed = await store.runInTransaction(
      runId,
      requeueAndSnapshot(`u1_${runId}`, `birth_${runId}`, { last: () => client.get(sentinel) })
    );
    const commands = await commandsSince(monitor, from);
    expect(defineCommand).not.toHaveBeenCalled();
    defineCommand.mockRestore();
    const sent = commands.filter((c) => !c.script && !CONNECTION_COMMANDS.has(c.name));
    const publish = sent.findIndex((c) => c.name === "get" && c.args[0] === sentinel);
    expect(publish).toBeGreaterThan(0);
    for (const command of sent.slice(0, publish)) {
      expect([command.name, ...command.args]).toEqual(["hgetall", keys.record]);
    }
    expect(sent.slice(publish + 1).map((c) => [isScript(c), keysOf(c)])).toEqual([
      [true, activeRunWriteKeys(runId)],
    ]);
    await expectOneCommit(client, runId, "unit", before, commands);
    expect(committed).toEqual({
      requeued: { id: runId, status: "PENDING" },
      snapshotId: `u1_${runId}`,
    });
    const latest = await store.findLatestExecutionSnapshot(runId);
    expect([latest?.id, latest?.executionStatus]).toEqual([`u1_${runId}`, "QUEUED"]);

    // A callback that throws commits nothing and its error is the unit's.
    const boom = new Error("callback failed");
    const beforeThrow = await runState(client, runId);
    const throwFrom = await monitor.mark();
    let thrownUnit: RunStore | undefined;
    const thrown = await store
      .runInTransaction(
        runId,
        once(async (unit, tx) => {
          thrownUnit = unit;
          await unit.requeueRun(runId, { select: { id: true }, workerQueue: "worker-thrown" }, tx);
          await unit.createExecutionSnapshot(
            queuedSnapshot(runId, `u2_${runId}`, `u1_${runId}`),
            tx
          );
          throw boom;
        })
      )
      .catch((e: unknown) => e);
    expect(thrown).toBe(boom);
    expect(await runState(client, runId)).toEqual(beforeThrow);
    expect((await commandsSince(monitor, throwFrom)).filter(isScript)).toEqual([]);
    // A read through the thrown unit's store sees the committed record, not its discarded writes.
    expect(statusAndQueue(await thrownUnit!.findRun({ id: runId }))).toEqual([
      "PENDING",
      "worker-queue-moved",
    ]);
    const afterThrow = await thrownUnit!
      .requeueRun(runId, { select: { id: true } })
      .catch((e) => e);
    expect([afterThrow.constructor, afterThrow.detail]).toEqual([
      ActiveRunStoreUnsupportedError,
      "transaction unit closed",
    ]);

    // A unit's store is closed once the unit has returned.
    let kept: RunStore | undefined;
    await store.runInTransaction(
      runId,
      once(async (unit) => {
        kept = unit;
      })
    );
    const closedFrom = await monitor.mark();
    const closed = await kept!.requeueRun(runId, { select: { id: true } }).catch((e) => e);
    expect(await sentSince(closedFrom)).toEqual([]);
    expect([closed.constructor, closed.detail]).toEqual([
      ActiveRunStoreUnsupportedError,
      "transaction unit closed",
    ]);

    // No run id: refused before the callback.
    const noRunIdFrom = await monitor.mark();
    const notCalled = vi.fn();
    const noRunId = await store.runInTransaction(undefined, notCalled).catch((e) => e);
    expect(await sentSince(noRunIdFrom)).toEqual([]);
    expect(noRunId).toBeInstanceOf(ActiveRunStoreUnsupportedError);
    expect(notCalled).not.toHaveBeenCalled();

    // Refused or failed units change nothing.
    const unknown = generation3RunId();
    const forkGuard = (error: any) =>
      expect([error.constructor, error.message]).toEqual([
        Error,
        "snapshot prepare rejected: forkGuard",
      ]);
    const otherOrganization = (error: any) => {
      expect(error).toBeInstanceOf(SnapshotWriteUnavailableError);
      expect(error.message).toContain("snapshot organization mismatch");
    };
    const notHeld = (error: any) => {
      expect(error).toBeInstanceOf(ActiveRunNotHeldError);
      expect(error.code).toBe("P2025");
    };
    const refusals: Array<{
      label: string;
      runId: string;
      callback: (unit: RunStore, tx: PrismaClientOrTransaction) => Promise<unknown>;
      check: (outcome: any) => void;
      scripts: number;
    }> = [
      {
        label: "a snapshot naming a previous snapshot that is not the head",
        runId,
        callback: once((unit, tx) =>
          unit.createExecutionSnapshot(queuedSnapshot(runId, `f_${runId}`, `birth_${runId}`), tx)
        ),
        check: forkGuard,
        scripts: 1,
      },
      {
        label: "two snapshots, the second not naming the first",
        runId,
        callback: once(async (unit, tx) => {
          await unit.createExecutionSnapshot(
            queuedSnapshot(runId, `f1_${runId}`, `u1_${runId}`),
            tx
          );
          await unit.createExecutionSnapshot(
            queuedSnapshot(runId, `f2_${runId}`, `u1_${runId}`),
            tx
          );
        }),
        check: forkGuard,
        scripts: 0,
      },
      {
        label: "the committed unit again",
        runId,
        callback: requeueAndSnapshot(`u1_${runId}`, `birth_${runId}`),
        check: (value) =>
          expect(value).toEqual({
            requeued: { id: runId, status: "PENDING" },
            snapshotId: `u1_${runId}`,
          }),
        scripts: 1,
      },
      {
        label: "a requeue of a run never created",
        runId: unknown,
        callback: once((unit, tx) => unit.requeueRun(unknown, { select: { id: true } }, tx)),
        check: notHeld,
        scripts: 0,
      },
      {
        label: "a snapshot only, of a run never created",
        runId: unknown,
        callback: once((unit, tx) =>
          unit.createExecutionSnapshot(
            queuedSnapshot(unknown, `f_${unknown}`, `birth_${unknown}`),
            tx
          )
        ),
        check: (error) => {
          expect(error).toBeInstanceOf(SnapshotWriteUnavailableError);
          expect(error).not.toBeInstanceOf(ActiveRunNotHeldError);
          expect(error.message).toContain("durable residency unresolved (expired)");
        },
        scripts: 1,
      },
      {
        label: "findRunOrThrow of a run never created",
        runId: unknown,
        callback: once((unit, tx) => unit.findRunOrThrow({ id: unknown }, tx)),
        check: notHeld,
        scripts: 0,
      },
      {
        label: "a snapshot naming another organisation",
        runId,
        callback: once((unit, tx) =>
          unit.createExecutionSnapshot(
            queuedSnapshot(runId, `f_${runId}`, `u1_${runId}`, {
              organizationId: `org_other_${runId}`,
            }),
            tx
          )
        ),
        check: otherOrganization,
        scripts: 1,
      },
      {
        label: "two writes naming different organisations",
        runId,
        callback: once(async (unit, tx) => {
          await unit.createExecutionSnapshot(
            queuedSnapshot(runId, `f1_${runId}`, `u1_${runId}`),
            tx
          );
          await unit.createExecutionSnapshot(
            queuedSnapshot(runId, `f2_${runId}`, `f1_${runId}`, {
              organizationId: `org_other_${runId}`,
            }),
            tx
          );
        }),
        check: otherOrganization,
        scripts: 0,
      },
    ];
    for (const { label, runId: unitRunId, callback, check, scripts } of refusals) {
      const state = await runState(client, unitRunId);
      const refusedFrom = await monitor.mark();
      check(await store.runInTransaction(unitRunId, callback).catch((e) => e));
      const refusedCommands = await commandsSince(monitor, refusedFrom);
      expect(await runState(client, unitRunId), label).toEqual(state);
      expect(refusedCommands.filter(isScript).length, label).toBe(scripts);
    }

    // A record gone before the commit: nothing else of the run changes.
    const gone = generation3RunId();
    await store.createRun(birthInput(gone));
    const { record: _record, ...goneBefore } = await runState(client, gone);
    let goneRead: unknown = "not read";
    const goneError = await store
      .runInTransaction(
        gone,
        once(async (unit, tx) => {
          await unit.requeueRun(gone, { select: { id: true } }, tx);
          await client.del(activeRunRecordKey(gone));
          // A record that is gone is not made held by the unit's staged changes.
          goneRead = await unit.findRunOrThrow({ id: gone }, tx).catch((e) => e);
        })
      )
      .catch((e) => e);
    notHeld(goneError);
    expect(goneRead).toBeInstanceOf(ActiveRunNotHeldError);
    expect(goneRead).toMatchObject({ runIds: [gone], readFrom: "primary" });
    const { record: goneRecord, ...goneAfter } = await runState(client, gone);
    expect([goneRecord, goneAfter]).toEqual([{}, goneBefore]);

    // Inside a unit: a write with its own script, a nested unit, a read by entry and another run.
    const other = generation3RunId();
    await store.createRun(birthInput(other));
    const insideFrom = await monitor.mark();
    const inside = await store.runInTransaction(
      runId,
      once(async (unit, tx) => {
        const call = (name: string, ...args: unknown[]) =>
          (unit as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name](...args);
        const attempts: Array<[string, unknown[]]> = [
          [
            "createStateHeldCheckpoint",
            [checkpointInput(runId, `cp_${runId}`), runId, route(runId)],
          ],
          ["blockRunWithWaitpointEdges", [untouchable]],
          ["runInTransaction", [runId, async () => undefined]],
          ["findRun", [{ spanId: "span_create" }, tx]],
          ["findRuns", [{ where: { spanId: "span_create" } }, tx]],
          ["requeueRun", [other, { select: { id: true } }, tx]],
        ];
        const outcomes: unknown[] = [];
        for (const [name, args] of attempts) {
          const error: any = await call(name, ...args).catch((e) => e);
          outcomes.push([name, error.constructor, error.operation, error.detail]);
        }
        // A synchronous operation throws its refusal, with the same detail.
        let thrownNow: any;
        try {
          unit.getWaitpointKeyScope();
        } catch (error) {
          thrownNow = error;
        }
        outcomes.push([
          "getWaitpointKeyScope",
          thrownNow?.constructor,
          thrownNow?.operation,
          thrownNow?.detail,
        ]);
        return outcomes;
      })
    );
    expect(await sentSince(insideFrom)).toEqual([]);
    const refused = (name: string, detail = "inside a transaction unit") => [
      name,
      ActiveRunStoreUnsupportedError,
      name,
      detail,
    ];
    expect(inside).toEqual([
      refused("createStateHeldCheckpoint"),
      refused("blockRunWithWaitpointEdges"),
      refused("runInTransaction"),
      refused("findRun"),
      refused("findRuns"),
      refused("requeueRun", "another run inside a transaction unit"),
      refused("getWaitpointKeyScope"),
    ]);

    // Inside a unit: the lock stages, and the snapshot reads read the run's committed state.
    const lockedRun = generation3RunId();
    await store.createRun(birthInput(lockedRun));
    const birthId = `birth_${lockedRun}`;
    const beforeBirth = new Date(at(0).getTime() - 1_000);
    const snapshotReads = (s: RunStore) =>
      Promise.all([
        s.findLatestExecutionSnapshot(lockedRun),
        s.findExecutionSnapshot({ where: { runId: lockedRun, id: birthId } }),
        s.findManyExecutionSnapshots(windowAfter(lockedRun, beforeBirth)),
        s.findSnapshotCompletedWaitpointIds(birthId, undefined, lockedRun),
        s.findSnapshotCompletedWaitpointIdsWithPresence(birthId, undefined, lockedRun),
      ]);
    const committedReads = await snapshotReads(store);
    const lockedUnit = await store.runInTransaction(
      lockedRun,
      once(async (unit, tx) => ({
        locked: await unit.lockRunToWorker(
          lockedRun,
          buildActiveRunLockInput(lockedRun, {
            snapshot: { id: `lock_${lockedRun}`, createdAt: at(2), previousSnapshotId: birthId },
          }),
          tx
        ),
        reads: await snapshotReads(unit),
      }))
    );
    expect(lockedUnit.locked.status).toBe("DEQUEUED");
    expect(lockedUnit.reads).toEqual(committedReads);
    expect((await store.findLatestExecutionSnapshot(lockedRun))?.id).toBe(`lock_${lockedRun}`);
    expect((await store.findRun({ id: lockedRun }))?.status).toBe("DEQUEUED");

    expect(calls).toEqual(calls.map(() => 1));
  });

  // Catches: a lock or requeue that writes other columns than today's, a lock whose entry loses the
  // carried cycle, the residency stamp, the head or the tenant check, a retried lock that writes
  // again, a write that misses the change sequence or the pending change or leaves a lifetime, or
  // an `updatedAt` rule other than Prisma's.
  it("lock and requeue", async () => {
    const runId = generation3RunId();
    const keys = runKeys(runId);
    // The production completed-waitpoint resolver, reading completing runs through the store.
    const resolving = new ActiveRunStore({
      client,
      resolveCompletedWaitpointsWithContext: createCompletedWaitpointResolver(store),
    });
    await store.createRun(birthInput(runId));
    const [w1, w2] = ["w1", "w2"].map((w) => `${w}_${runId}`);
    await resolving.createExecutionSnapshot(
      buildActiveRunSnapshotInput(runId, {
        id: `t1_${runId}`,
        createdAt: at(1),
        previousSnapshotId: `birth_${runId}`,
        completedWaitpoints: [{ id: w1, index: 0 }, { id: w2 }],
        resolveCompletedWaitpointRecords: async () => [waitpointRecord(w1), waitpointRecord(w2)],
      })
    );
    await client.del(keys.pending);
    await client.zrem(keys.pendingIndex, runId);
    const lockInput = (id: string, previous: string, snapshot: Partial<LockSnapshotInput> = {}) =>
      buildActiveRunLockInput(runId, {
        snapshot: {
          id,
          createdAt: at(2),
          previousSnapshotId: previous,
          completedWaitpointIds: [w1, w2],
          completedWaitpointOrder: [w1],
          ...snapshot,
        },
      });
    const lock = lockInput(`lock_${runId}`, `t1_${runId}`);

    const before = await beforeMeasuredWrite(client, runId);
    const from = await monitor.mark();
    const row = await resolving.lockRunToWorker(runId, lock);
    await expectOneCommit(client, runId, "lock", before, await commandsSince(monitor, from));
    // The lock answers `lockedRunSelect`, as the counterpart's; the record holds every lock column.
    expect(row).toEqual(await store.findRun({ id: runId }, { select: lockedRunSelect }));
    expect(row.status).toBe("DEQUEUED");
    const lockedRecord = await store.findRun({ id: runId });
    const { snapshot: _snapshot, ...lockColumns } = lock;
    for (const [column, value] of Object.entries(lockColumns)) {
      expect((lockedRecord as Record<string, unknown> | null)?.[column], column).toEqual(value);
    }
    const latest = await resolving.findLatestExecutionSnapshot(runId);
    expect(latest).toMatchObject({
      id: `lock_${runId}`,
      executionStatus: "PENDING_EXECUTING",
      description: "Run was dequeued for execution",
      completedWaitpointOrder: [w1],
      metadata: { snapshotStore: { residency: "redis-primary" } },
    });
    expect(
      latest?.completedWaitpoints
        .map((w) => [w.id, w.output])
        .sort(([a], [b]) => String(a).localeCompare(String(b)))
    ).toEqual([w1, w2].sort().map((w) => [w, `{"id":"${w}"}`]));

    // The same lock again: the row, and nothing written.
    const locked = await runState(client, runId);
    expect(await resolving.lockRunToWorker(runId, lock)).toEqual(row);
    expect(await runState(client, runId)).toEqual(locked);

    const lockRefusals: Array<[string, LockRunData, (error: any) => void]> = [
      [
        "a head that moved",
        lockInput(`lock2_${runId}`, `t1_${runId}`),
        (error) =>
          expect([error.constructor, error.message]).toEqual([
            Error,
            "snapshot prepare rejected: forkGuard",
          ]),
      ],
      [
        "another organisation",
        lockInput(`lock2_${runId}`, `lock_${runId}`, { organizationId: `org_other_${runId}` }),
        (error) => {
          expect(error).toBeInstanceOf(SnapshotWriteUnavailableError);
          expect(error.message).toContain("snapshot organization mismatch");
        },
      ],
    ];
    for (const [label, input, check] of lockRefusals) {
      check(await resolving.lockRunToWorker(runId, input).catch((e) => e));
      expect(await runState(client, runId), label).toEqual(locked);
    }
    const unknown = generation3RunId();
    const unknownLock = buildActiveRunLockInput(unknown, {
      snapshot: { id: `lock_${unknown}`, createdAt: at(2), previousSnapshotId: `birth_${unknown}` },
    });
    expect(await store.lockRunToWorker(unknown, unknownLock).catch((e) => e)).toBeInstanceOf(
      ActiveRunNotHeldError
    );
    const { pendingIndex, ...unknownKeys } = runKeys(unknown);
    for (const key of Object.values(unknownKeys)) expect(await client.exists(key), key).toBe(0);
    expect(await client.zscore(pendingIndex, unknown)).toBeNull();

    // The requeue: the columns, no entry, `updatedAt` now.
    const requeueBefore = await beforeMeasuredWrite(client, runId);
    const entries = await client.hlen(keys.e);
    const clockBefore = Date.now();
    const requeueFrom = await monitor.mark();
    const requeued = await store.requeueRun(runId, {
      select: { id: true, status: true },
      workerQueue: "worker-queue-moved",
    });
    const requeueCommands = await commandsSince(monitor, requeueFrom);
    const clockAfter = Date.now();
    await expectOneCommit(client, runId, "requeue", requeueBefore, requeueCommands);
    expect(requeued).toEqual({ id: runId, status: "PENDING" });
    const after = await store.findRun({ id: runId });
    expect([after?.status, after?.workerQueue]).toEqual(["PENDING", "worker-queue-moved"]);
    expect(await client.hlen(keys.e)).toBe(entries);
    expect(after!.updatedAt.getTime()).toBeGreaterThanOrEqual(clockBefore);
    expect(after!.updatedAt.getTime()).toBeLessThanOrEqual(clockAfter);

    // A relation the record answers itself is answered after the write. A projection the store
    // cannot answer is refused before the write, and the run is unchanged: outside a unit, inside
    // one whose callback catches the refusal, and a relation the record's own column refuses.
    expect(
      await store.requeueRun(runId, {
        select: { id: true, parentTaskRun: true, attempts: true },
        workerQueue: "worker-queue-moved",
      })
    ).toEqual({ id: runId, parentTaskRun: null, attempts: [] });
    const refusedRequeue = (select: Prisma.TaskRunSelect) => ({
      select,
      workerQueue: "worker-queue-refused",
    });
    const environment = refusedRequeue({ runtimeEnvironment: { select: { id: true } } });
    const requeueRefusal = async (label: string, requeue: () => Promise<unknown>) => {
      const before = await runState(client, runId);
      const outcome: any = await requeue().catch((e) => e);
      return [label, outcome?.constructor, outcome?.detail, before, await runState(client, runId)];
    };
    const refusedRequeues = [
      await requeueRefusal("outside a unit", () => store.requeueRun(runId, environment)),
      await requeueRefusal("caught inside a unit", () =>
        store.runInTransaction(runId, (unit) => unit.requeueRun(runId, environment).catch((e) => e))
      ),
    ];
    await client.hset(
      keys.record,
      ...encodeActiveRunRecord({ parentTaskRunId: `parent_${runId}` }).set
    );
    refusedRequeues.push(
      await requeueRefusal("a parent the record names", () =>
        store.requeueRun(runId, refusedRequeue({ id: true, parentTaskRun: true }))
      )
    );
    await client.hdel(keys.record, "parentTaskRunId");
    expect(refusedRequeues).toEqual(
      [
        ["outside a unit", "select.runtimeEnvironment"],
        ["caught inside a unit", "select.runtimeEnvironment"],
        ["a parent the record names", "select.parentTaskRun"],
      ].map(([label, detail], i) => [
        label,
        ActiveRunStoreUnsupportedError,
        detail,
        refusedRequeues[i][3],
        refusedRequeues[i][3],
      ])
    );

    // An `updatedAt` the write gives is kept.
    const context = {
      runner: new ActiveRunScriptRunner(client, new Logger("test", "error")),
    } as unknown as ActiveRunStoreContext;
    const given = new Date("2026-03-01T10:00:09.000Z");
    await writeActiveRun(context, {
      runId,
      operation: "test",
      record: { status: "PENDING", updatedAt: given },
    });
    expect((await store.findRun({ id: runId }))?.updatedAt).toEqual(given);

    // A `null` removes the column: outside a unit, and staged in a unit, where a read of the unit
    // already sees it removed.
    const removed = await writeActiveRun(context, {
      runId,
      operation: "test",
      record: { concurrencyKey: null },
    });
    expect([
      removed.outcome,
      (removed as { row?: { concurrencyKey: unknown } }).row?.concurrencyKey,
    ]).toEqual(["committed", null]);
    expect(await client.hexists(keys.record, "concurrencyKey")).toBe(0);
    await client.hset(keys.record, "concurrencyKey", "concurrency-again");
    const unit: ActiveRunUnit = {
      runId,
      record: new Map(),
      condition: new Map(),
      recordChanged: false,
      entries: [],
      closed: false,
    };
    const unitContext = {
      client,
      replicaClient: client,
      runner: context.runner,
      unit,
    } as unknown as ActiveRunStoreContext;
    const staged = await writeActiveRun(unitContext, {
      runId,
      operation: "test",
      record: { concurrencyKey: null },
    });
    expect([
      staged.outcome,
      (staged as { row?: { concurrencyKey: unknown } }).row?.concurrencyKey,
    ]).toEqual(["staged", null]);
    const { hash: seenInUnit } = await readActiveRunRecord(unitContext, runId, "test", undefined);
    expect("concurrencyKey" in seenInUnit).toBe(false);
    expect(await client.hget(keys.record, "concurrencyKey")).toBe("concurrency-again");
    expect((await commitActiveRunUnit(context, unit)).outcome).toBe("committed");
    expect(await client.hexists(keys.record, "concurrencyKey")).toBe(0);
  });

  // Catches: a write that lists a run that is not final or leaves a final one unlisted, a listing
  // before the pending change or without the record's organisation, a later write that lists a
  // listed run again, a completed run left listed after a write makes it non-final, an unlisting
  // that leaves the entry or touches another run's, a refused write that lists or writes (an
  // empty organisation and a projection the store does not answer included), or a lifetime on a
  // completed run, its mark or the stream.
  it("the outflow's mark", async () => {
    // A run is listed exactly when its status is final after the write.
    const listedStatuses: string[] = [];
    for (const status of Object.values(TaskRunStatus)) {
      const runId = generation3RunId();
      await store.createRun(birthInput(runId));
      await store.failRunPermanently(runId, failureOf(status), STATUS_SELECT);
      if ((FINAL_RUN_STATUSES as readonly string[]).includes(status)) {
        await expectListed(client, runId, status);
        listedStatuses.push(status);
      } else {
        await expectUnlisted(client, runId, status);
      }
    }
    expect(listedStatuses.sort()).toEqual([...FINAL_RUN_STATUSES].sort());
    // The frame lists exactly the statuses the store exports as final.
    expect([...ACTIVE_RUN_FINAL_STATUSES].sort()).toEqual(listedStatuses);

    // A final write: one script in the run's slot, the pending change before the mark.
    const measuredFinal = async (label: string, runId: string, write: () => Promise<unknown>) => {
      await consumedPendingChange(client, runId);
      const before = await beforeMeasuredWrite(client, runId);
      const from = await monitor.mark();
      await write();
      const commands = await commandsSince(monitor, from);
      await expectOneCommit(client, runId, label, before, commands);
      expect(
        clientCalls(commands).map((c) => [isScript(c), keysOf(c)]),
        label
      ).toEqual([[true, activeRunWriteKeys(runId)]]);
      expect(
        subsequenceOf(
          commands.filter((c) => c.script),
          [
            ["hset", pendingChangeKey(runId)],
            ["hmget", activeRunRecordKey(runId)],
            ["exists", outflowMarkKey(runId)],
            ["xadd", outflowStreamKeyForRun(runId)],
            ["set", outflowMarkKey(runId)],
          ]
        ),
        label
      ).toBe(true);
      return expectListed(client, runId, label);
    };
    const completed = generation3RunId();
    await createdAndLocked(store, completed);
    const e1 = await measuredFinal("completeAttemptSuccess", completed, () =>
      store.completeAttemptSuccess(completed, completionOf(completed), STATUS_SELECT)
    );
    const crashed = generation3RunId();
    await createdAndLocked(store, crashed);
    await measuredFinal("failRunPermanently", crashed, () =>
      store.failRunPermanently(crashed, failureOf("CRASHED"), STATUS_SELECT)
    );

    // Every other write leaves a run that is not final unlisted, and reads the mark only.
    const nonFinal = async (label: string, runId: string, write: () => Promise<unknown>) => {
      const from = await monitor.mark();
      await write();
      const scripted = (await commandsSince(monitor, from)).filter((c) => c.script);
      expect(listingCommands(scripted, runId), label).toEqual([]);
      const onOutflow = (c: MonitoredCommand) =>
        [outflowMarkKey(runId), outflowStreamKeyForRun(runId)].includes(c.args[0]);
      expect(
        scripted.filter(onOutflow).map((c) => c.name),
        label
      ).toEqual(["get"]);
      expect(FINAL_RUN_STATUSES, label).not.toContain((await store.findRun({ id: runId }))?.status);
      await expectUnlisted(client, runId, label);
    };
    const run = generation3RunId();
    await nonFinal("createRun", run, () => store.createRun(birthInput(run)));
    await nonFinal("lockRunToWorker", run, () =>
      store.lockRunToWorker(
        run,
        buildActiveRunLockInput(run, {
          snapshot: { id: `lock_${run}`, createdAt: at(1), previousSnapshotId: `birth_${run}` },
        })
      )
    );
    await nonFinal("the attempt-start unit", run, () => attemptStartUnit(store, run));
    await nonFinal("startAttempt", run, () =>
      store.startAttempt(run, { attemptNumber: 2, isWarmStart: false }, STATUS_SELECT)
    );
    await nonFinal("recordRetryOutcome", run, () =>
      store.recordRetryOutcome(run, { usageDurationMs: 3_000, costInCents: 2 }, STATUS_SELECT)
    );
    await nonFinal("createExecutionSnapshot", run, () =>
      store.createExecutionSnapshot(
        buildActiveRunSnapshotInput(run, {
          id: `t1_${run}`,
          createdAt: at(5),
          previousSnapshotId: `exec_${run}`,
        })
      )
    );
    await nonFinal("createStateHeldCheckpoint", run, () =>
      store.createStateHeldCheckpoint(checkpointInput(run, `cp_${run}`), run, route(run))
    );
    await nonFinal("blockRunWithWaitpointEdges", run, () =>
      store.blockRunWithWaitpointEdges({
        runId: run,
        waitpointIds: [`wp_${run}`],
        projectId: `proj_${run}`,
      })
    );
    const [edge] = await store.findManyTaskRunWaitpoints({ where: { taskRunId: run } });
    await nonFinal("deleteManyTaskRunWaitpoints", run, async () =>
      expect(
        await store.deleteManyTaskRunWaitpoints({
          where: { taskRunId: run, id: { in: [edge.id] } },
        })
      ).toEqual({ count: 1 })
    );
    await nonFinal("suspendForCheckpoint", run, () =>
      store.suspendForCheckpoint(run, { include: {} })
    );
    await nonFinal("resumeFromCheckpoint", run, () =>
      store.resumeFromCheckpoint(run, STATUS_SELECT)
    );
    await nonFinal("markRunWaitpointsOnStore", run, () => store.markRunWaitpointsOnStore(run));
    await nonFinal("requeueRun", run, () => store.requeueRun(run, STATUS_SELECT));

    // A run born with no organisation is refused before any command.
    const noOrganization = generation3RunId();
    const noOrganizationFrom = await monitor.mark();
    const noOrganizationError = await store
      .createRun(buildActiveRunCreateInput(noOrganization, { data: { organizationId: "" } }))
      .catch((e) => e);
    expect(await commandsSince(monitor, noOrganizationFrom)).toEqual([]);
    expect([noOrganizationError.constructor, noOrganizationError.detail]).toEqual([
      ActiveRunStoreUnsupportedError,
      "organizationId",
    ]);

    // A completed run is readable, has no lifetime, and stays listed once.
    const expectHeldWithoutLifetime = async (
      runId: string,
      label: string,
      expected: Record<string, unknown>
    ) => {
      const reads = [
        await store.findRun({ id: runId }),
        await store.findRunOrThrow({ id: runId }),
        await store.findRunOnPrimary({ id: runId }),
        ...(await store.findRuns({ where: { id: { in: [runId] } } })),
        (await store.findRunsByIds([runId])).get(runId),
      ];
      expect(reads, label).toHaveLength(5);
      for (const read of reads) expect(read, label).toMatchObject({ id: runId, ...expected });
      for (const key of [
        ...Object.values(runKeys(runId)),
        ...cycleKeys(runId, await cycleCount(client, runId)),
        outflowMarkKey(runId),
        outflowStreamKeyForRun(runId),
      ]) {
        expect([key, await client.pttl(key)], label).toEqual([key, -1]);
      }
    };
    await expectHeldWithoutLifetime(completed, "completed", {
      status: "COMPLETED_SUCCESSFULLY",
      output: '{"done":true}',
    });
    const finished = await store.findLatestExecutionSnapshot(completed);
    expect([finished?.id, finished?.executionStatus]).toEqual([`fin_${completed}`, "FINISHED"]);
    expect(await client.hget(snapshotKeys(completed).seq, "t")).toBe("1");

    const sequence = Number(await client.get(activeRunChangeSequenceKey(completed)));
    const secondFrom = await monitor.mark();
    await store.markRunWaitpointsOnStore(completed);
    const second = (await commandsSince(monitor, secondFrom)).filter((c) => c.script);
    expect(await client.get(activeRunChangeSequenceKey(completed))).toBe(String(sequence + 1));
    expect(
      second.filter((c) => c.name === "exists" && c.args[0] === outflowMarkKey(completed))
    ).toHaveLength(1);
    expect(listingCommands(second, completed)).toEqual([]);
    expect(await expectListed(client, completed, "after a second write")).toBe(e1);

    // Once the overlap's stand-in clears the mark, the next write lists the run again.
    await client.eval(
      CLEAR_MARK_LUA,
      2,
      outflowMarkKey(completed),
      outflowStreamKeyForRun(completed),
      e1
    );
    await expectUnlisted(client, completed, "cleared");
    await store.recordRetryOutcome(
      completed,
      { usageDurationMs: 4_000, costInCents: 3 },
      STATUS_SELECT
    );
    const listedAgain = await expectListed(client, completed, "listed again");
    expect(listedAgain).not.toBe(e1);
    expect(await client.xrange(outflowStreamKeyForRun(completed), e1, e1)).toEqual([]);

    const failed = generation3RunId();
    await store.createRun(birthInput(failed));
    await store.failRunPermanently(failed, failureOf("COMPLETED_WITH_ERRORS"), STATUS_SELECT);
    await expectListed(client, failed, "failed");
    await expectHeldWithoutLifetime(failed, "failed", {
      status: "COMPLETED_WITH_ERRORS",
      error: failureOf("COMPLETED_WITH_ERRORS").error,
    });

    // A write that leaves a listed run non-final unlists it, and only it.
    const neighbour = generation3RunId();
    await createdAndLocked(store, neighbour);
    await store.completeAttemptSuccess(neighbour, completionOf(neighbour), STATUS_SELECT);
    const neighbourEntry = await expectListed(client, neighbour, "neighbour");
    const stream = outflowStreamKeyForRun(neighbour);
    const inNeighbourPartition = () => {
      for (;;) {
        const runId = generation3RunId();
        if (runToPartition(runId) === runToPartition(neighbour)) return runId;
      }
    };
    const pendingIds = async () =>
      (
        (await client.xpending(stream, OUTFLOW_CONSUMER_GROUP, "-", "+", 100_000)) as Array<
          [string, ...unknown[]]
        >
      ).map(([id]) => id);
    const unlisting: Array<[string, (runId: string) => Promise<unknown>, string]> = [
      [
        "resumeFromCheckpoint",
        (runId) => store.resumeFromCheckpoint(runId, STATUS_SELECT),
        "EXECUTING",
      ],
      [
        "suspendForCheckpoint",
        (runId) => store.suspendForCheckpoint(runId, { include: {} }),
        "WAITING_TO_RESUME",
      ],
    ];
    for (const [label, write, status] of unlisting) {
      const runId = inNeighbourPartition();
      await createdAndLocked(store, runId);
      await store.completeAttemptSuccess(runId, completionOf(runId), STATUS_SELECT);
      const entry = await expectListed(client, runId, label);
      await client
        .xgroup("CREATE", stream, OUTFLOW_CONSUMER_GROUP, "0", "MKSTREAM")
        .catch((error: Error) => expect(error.message).toContain("BUSYGROUP"));
      await client.xreadgroup(
        "GROUP",
        OUTFLOW_CONSUMER_GROUP,
        "test",
        "COUNT",
        100_000,
        "STREAMS",
        stream,
        ">"
      );
      expect(await pendingIds(), label).toContain(entry);
      const from = await monitor.mark();
      const written = (await write(runId)) as { status: string };
      const scripted = (await commandsSince(monitor, from)).filter((c) => c.script);
      expect([written.status, (await store.findRun({ id: runId }))?.status], label).toEqual([
        status,
        status,
      ]);
      await expectUnlisted(client, runId, label);
      expect(await client.xrange(stream, entry, entry), label).toEqual([]);
      expect(await pendingIds(), label).not.toContain(entry);
      expect(
        subsequenceOf(scripted, [
          ["hset", pendingChangeKey(runId)],
          ["hmget", activeRunRecordKey(runId)],
          ["get", outflowMarkKey(runId)],
          ["del", outflowMarkKey(runId)],
          ["xack", stream],
          ["xdel", stream],
        ]),
        label
      ).toBe(true);
      for (const name of ["xack", "xdel"]) {
        expect(scripted.find((c) => c.name === name)?.args, `${label}: ${name}`).toContain(entry);
      }
      expect(await expectListed(client, neighbour, label)).toBe(neighbourEntry);
      await store.failRunPermanently(runId, failureOf("CRASHED"), STATUS_SELECT);
      expect(await expectListed(client, runId, `${label}, failed`)).not.toBe(entry);
    }

    // A refused write changes nothing and lists nothing; the lifetimes it found are kept.
    const refusedWithLifetimes = async (
      label: string,
      runId: string,
      call: () => Promise<unknown>,
      check: (outcome: any, commands: MonitoredCommand[]) => void
    ) => {
      const keys = runKeys(runId);
      for (const key of [keys.record, keys.e]) await client.pexpire(key, 600_000);
      const state = await runState(client, runId);
      const outflow = [
        await client.get(outflowMarkKey(runId)),
        await outflowEntries(client, runId),
      ];
      const from = await monitor.mark();
      const outcome = await call().catch((e) => e);
      check(outcome, await commandsSince(monitor, from));
      expect(await runState(client, runId), label).toEqual(state);
      expect(
        [await client.get(outflowMarkKey(runId)), await outflowEntries(client, runId)],
        label
      ).toEqual(outflow);
      for (const key of [keys.record, keys.e]) {
        expect(await client.pttl(key), `${label}: ${key}`).toBeGreaterThan(0);
      }
    };
    const locked = generation3RunId();
    await createdAndLocked(store, locked);
    await refusedWithLifetimes(
      "another organisation",
      locked,
      () =>
        store.completeAttemptSuccess(
          locked,
          completionOf(locked, { organizationId: `org_other_${locked}` }),
          STATUS_SELECT
        ),
      (error) => {
        expect(error).toBeInstanceOf(SnapshotWriteUnavailableError);
        expect(error.message).toContain("snapshot organization mismatch");
      }
    );
    // An empty organisation is a mismatch, not the script's "check none".
    await refusedWithLifetimes(
      "an empty organisation",
      locked,
      () =>
        store.completeAttemptSuccess(
          locked,
          completionOf(locked, { organizationId: "" }),
          STATUS_SELECT
        ),
      (error, commands) => {
        expect(error).toBeInstanceOf(SnapshotWriteUnavailableError);
        expect(error.message).toContain("snapshot organization mismatch");
        expect(sentCommands(commands)).toEqual([]);
      }
    );
    // A projection the store does not answer is refused before the write.
    const unanswered = { select: { id: true, runtimeEnvironment: { select: { id: true } } } };
    const unansweredCalls: Array<[string, () => Promise<unknown>]> = [
      ["startAttempt", () => store.startAttempt(locked, FIRST_ATTEMPT, unanswered)],
      [
        "recordRetryOutcome",
        () => store.recordRetryOutcome(locked, { usageDurationMs: 1, costInCents: 1 }, unanswered),
      ],
      [
        "completeAttemptSuccess",
        () => store.completeAttemptSuccess(locked, completionOf(locked), unanswered),
      ],
      [
        "failRunPermanently",
        () => store.failRunPermanently(locked, failureOf("CRASHED"), unanswered),
      ],
      [
        "suspendForCheckpoint",
        () => store.suspendForCheckpoint(locked, { include: { runtimeEnvironment: true } }),
      ],
      ["resumeFromCheckpoint", () => store.resumeFromCheckpoint(locked, unanswered)],
    ];
    for (const [operation, call] of unansweredCalls) {
      await refusedWithLifetimes(
        `${operation}, an unanswered projection`,
        locked,
        call,
        (error, commands) => {
          expect(error, operation).toBeInstanceOf(ActiveRunStoreUnsupportedError);
          expect([error.operation, error.detail], operation).toEqual([
            operation,
            operation === "suspendForCheckpoint"
              ? "include.runtimeEnvironment"
              : "select.runtimeEnvironment",
          ]);
          expect(sentCommands(commands), operation).toEqual([]);
        }
      );
    }
    const marked = generation3RunId();
    await store.createRun(birthInput(marked));
    await store.markRunWaitpointsOnStore(marked);
    await refusedWithLifetimes(
      "a marker already set",
      marked,
      () => store.markRunWaitpointsOnStore(marked),
      (outcome, commands) => {
        expect(outcome).toBeUndefined();
        expect(commands.filter((c) => c.name === "hset")).toEqual([]);
      }
    );

    const unknown = generation3RunId();
    const notHeldCalls: Array<[string, () => Promise<unknown>]> = [
      ["startAttempt", () => store.startAttempt(unknown, FIRST_ATTEMPT, STATUS_SELECT)],
      [
        "recordRetryOutcome",
        () =>
          store.recordRetryOutcome(unknown, { usageDurationMs: 1, costInCents: 1 }, STATUS_SELECT),
      ],
      [
        "completeAttemptSuccess",
        () => store.completeAttemptSuccess(unknown, completionOf(unknown), STATUS_SELECT),
      ],
      [
        "failRunPermanently",
        () => store.failRunPermanently(unknown, failureOf("CRASHED"), STATUS_SELECT),
      ],
      ["suspendForCheckpoint", () => store.suspendForCheckpoint(unknown, { include: {} })],
      ["resumeFromCheckpoint", () => store.resumeFromCheckpoint(unknown, STATUS_SELECT)],
      ["markRunWaitpointsOnStore", () => store.markRunWaitpointsOnStore(unknown)],
    ];
    for (const [operation, call] of notHeldCalls) {
      const error: any = await call().catch((e) => e);
      expect(error, operation).toBeInstanceOf(ActiveRunNotHeldError);
      expect([error.code, error.operation], operation).toEqual(["P2025", operation]);
    }
    const { pendingIndex, ...unknownKeys } = runKeys(unknown);
    for (const key of [
      ...Object.values(unknownKeys),
      activeRunEdgesKey(unknown),
      activeRunConnectionsKey(unknown),
      outflowMarkKey(unknown),
    ]) {
      expect(await client.exists(key), key).toBe(0);
    }
    expect(await client.zscore(pendingIndex, unknown)).toBeNull();
    expect(await outflowEntries(client, unknown)).toEqual([]);
  });

  // Catches: an attempt start that does not commit with its EXECUTING snapshot in one script, a
  // read inside the unit that misses the staged attempt, a unit that commits after its callback
  // threw or on a moved head, or another write of this kind that runs inside a unit.
  it("attempt start", async () => {
    // Inside the unit, a read sees the attempt; the outer store does not until the commit.
    const seen = generation3RunId();
    await createdAndLocked(store, seen);
    const inside = await store.runInTransaction(seen, async (unit, tx) => {
      const started = await unit.startAttempt(
        seen,
        FIRST_ATTEMPT,
        { select: START_ATTEMPT_SELECT },
        tx
      );
      const read = await unit.findRun({ id: seen }, tx);
      const outside = await store.findRun({ id: seen });
      await unit.createExecutionSnapshot(
        buildActiveRunSnapshotInput(seen, {
          id: `exec_${seen}`,
          createdAt: at(2),
          previousSnapshotId: `lock_${seen}`,
        }),
        tx
      );
      return { started, read, outside };
    });
    expect(Object.keys(inside.started).sort()).toEqual(Object.keys(START_ATTEMPT_SELECT).sort());
    expect([inside.read?.status, inside.read?.attemptNumber, inside.read?.annotations]).toEqual([
      "EXECUTING",
      1,
      FIRST_ATTEMPT.annotations,
    ]);
    expect(inside.outside?.status).toBe("DEQUEUED");

    // The engine's unit: one read of the record, then one script.
    const runId = generation3RunId();
    await createdAndLocked(store, runId);
    await consumedPendingChange(client, runId);
    const before = await beforeMeasuredWrite(client, runId);
    const from = await monitor.mark();
    await attemptStartUnit(store, runId);
    const commands = await commandsSince(monitor, from);
    expect(clientCalls(commands).map((c) => [isScript(c) ? "script" : c.name, keysOf(c)])).toEqual([
      ["hgetall", [activeRunRecordKey(runId)]],
      ["script", activeRunWriteKeys(runId)],
    ]);
    await expectOneCommit(client, runId, "attempt start", before, commands);
    const run = await store.findRun({ id: runId });
    expect([
      run?.status,
      run?.attemptNumber,
      run?.executedAt,
      run?.isWarmStart,
      run?.annotations,
    ]).toEqual(["EXECUTING", 1, at(2), false, FIRST_ATTEMPT.annotations]);
    const latest = await store.findLatestExecutionSnapshot(runId);
    expect([latest?.id, latest?.executionStatus, latest?.previousSnapshotId]).toEqual([
      `exec_${runId}`,
      "EXECUTING",
      `lock_${runId}`,
    ]);

    // A callback that throws, a snapshot on a head that is not the run's, a snapshot with an empty
    // organisation, and a callback that catches a projection refusal commit nothing.
    const thrownRun = generation3RunId();
    const forkedRun = generation3RunId();
    const emptyOrganisationRun = generation3RunId();
    const caughtRun = generation3RunId();
    const boom = new Error("callback failed");
    const refusals: Array<[string, () => Promise<unknown>, (outcome: any) => void]> = [
      [
        thrownRun,
        () =>
          store.runInTransaction(thrownRun, async (unit, tx) => {
            await unit.startAttempt(thrownRun, FIRST_ATTEMPT, STATUS_SELECT, tx);
            await unit.createExecutionSnapshot(
              buildActiveRunSnapshotInput(thrownRun, {
                id: `exec_${thrownRun}`,
                createdAt: at(2),
                previousSnapshotId: `lock_${thrownRun}`,
              }),
              tx
            );
            throw boom;
          }),
        (outcome) => expect(outcome).toBe(boom),
      ],
      [
        forkedRun,
        () => attemptStartUnit(store, forkedRun, { previous: `birth_${forkedRun}` }),
        (outcome) =>
          expect([outcome.constructor, outcome.message]).toEqual([
            Error,
            "snapshot prepare rejected: forkGuard",
          ]),
      ],
      [
        emptyOrganisationRun,
        () =>
          store.runInTransaction(emptyOrganisationRun, async (unit, tx) => {
            await unit.startAttempt(emptyOrganisationRun, FIRST_ATTEMPT, STATUS_SELECT, tx);
            await unit.createExecutionSnapshot(
              buildActiveRunSnapshotInput(emptyOrganisationRun, {
                id: `exec_${emptyOrganisationRun}`,
                createdAt: at(2),
                previousSnapshotId: `lock_${emptyOrganisationRun}`,
                organizationId: "",
              }),
              tx
            );
          }),
        (outcome) =>
          expect([outcome.constructor, outcome.message]).toEqual([
            SnapshotWriteUnavailableError,
            expect.stringContaining("snapshot organization mismatch"),
          ]),
      ],
      [
        caughtRun,
        () =>
          store.runInTransaction(caughtRun, (unit, tx) =>
            unit
              .startAttempt(
                caughtRun,
                FIRST_ATTEMPT,
                { select: { id: true, runtimeEnvironment: { select: { id: true } } } },
                tx
              )
              .catch((error) => error)
          ),
        (outcome) =>
          expect([outcome.constructor, outcome.detail]).toEqual([
            ActiveRunStoreUnsupportedError,
            "select.runtimeEnvironment",
          ]),
      ],
    ];
    for (const [refusedRun, call, check] of refusals) {
      await createdAndLocked(store, refusedRun);
      const state = await runState(client, refusedRun);
      expect([state.record.status, state.cur]).toEqual(["DEQUEUED", `lock_${refusedRun}`]);
      check(await call().catch((e) => e));
      expect(await runState(client, refusedRun)).toEqual(state);
    }

    // Every other write of these groups refuses inside a unit and sends nothing.
    const refusing = generation3RunId();
    await createdAndLocked(store, refusing);
    const insideFrom = await monitor.mark();
    const outcomes = await store.runInTransaction(refusing, async (unit, tx) => {
      const calls: Array<[string, () => Promise<unknown>]> = [
        [
          "recordRetryOutcome",
          () =>
            unit.recordRetryOutcome(
              refusing,
              { usageDurationMs: 1, costInCents: 1 },
              STATUS_SELECT,
              tx
            ),
        ],
        [
          "completeAttemptSuccess",
          () => unit.completeAttemptSuccess(refusing, completionOf(refusing), STATUS_SELECT, tx),
        ],
        [
          "failRunPermanently",
          () => unit.failRunPermanently(refusing, failureOf("CRASHED"), STATUS_SELECT, tx),
        ],
        ["suspendForCheckpoint", () => unit.suspendForCheckpoint(refusing, { include: {} }, tx)],
        ["resumeFromCheckpoint", () => unit.resumeFromCheckpoint(refusing, STATUS_SELECT, tx)],
        ["markRunWaitpointsOnStore", () => unit.markRunWaitpointsOnStore(refusing)],
      ];
      const refused: unknown[] = [];
      for (const [name, call] of calls) {
        const error: any = await call().catch((e) => e);
        refused.push([name, error.constructor, error.operation, error.detail]);
      }
      return refused;
    });
    expect(sentCommands(await commandsSince(monitor, insideFrom))).toEqual([]);
    expect(outcomes).toEqual(
      [
        "recordRetryOutcome",
        "completeAttemptSuccess",
        "failRunPermanently",
        "suspendForCheckpoint",
        "resumeFromCheckpoint",
        "markRunWaitpointsOnStore",
      ].map((name) => [name, ActiveRunStoreUnsupportedError, name, "inside a transaction unit"])
    );
  });

  // Catches: a metadata, tag, stream or bulk-action write that is not one script in the run's slot,
  // raises the change sequence other than once, keeps a lifetime, re-encodes the stored list, checks
  // a window, does not list a completed run again once cleared, lists it twice, writes anything when
  // refused, or answers a failed version or environment as a run not held.
  it("changes to a run", async () => {
    const given = new Date("2026-03-01T10:00:09.000Z");
    const metadataSet = {
      metadata: '{"a":1}',
      metadataVersion: { increment: 1 },
      updatedAt: given,
    };
    // Each write is given the run as read before it, for the expected version.
    const writes: Array<
      [
        string,
        (runId: string, run: { metadataVersion: number }) => Promise<unknown>,
        (row: any) => void,
      ]
    > = [
      [
        "updateMetadata",
        (runId) => store.updateMetadata(runId, metadataSet, {}),
        (row) => expect([row.metadata, row.metadataVersion]).toEqual(['{"a":1}', 2]),
      ],
      [
        "updateMetadata with the version",
        (runId, run) =>
          store.updateMetadata(
            runId,
            { ...metadataSet, metadata: '{"b":2}' },
            { expectedMetadataVersion: run.metadataVersion }
          ),
        (row) => expect(row.metadata).toBe('{"b":2}'),
      ],
      // Elements with a slash, which Lua's JSON encoder would write as `\/`.
      [
        "pushTags",
        (runId) => store.pushTags(runId, ["t1", "t2/x"], { runtimeEnvironmentId: `env_${runId}` }),
        (row) => expect(row.runTags.slice(-2)).toEqual(["t1", "t2/x"]),
      ],
      [
        "pushRealtimeStream",
        (runId) => store.pushRealtimeStream(runId, "stream/1"),
        (row) => expect(row.realtimeStreams.slice(-1)).toEqual(["stream/1"]),
      ],
      [
        "recordBulkActionMembership",
        (runId) => store.recordBulkActionMembership(runId, "bulk/1"),
        (row) => expect(row.bulkActionGroupIds.slice(-1)).toEqual(["bulk/1"]),
      ],
    ];

    // On a created run: one commit each, with the change, the lists spliced byte for byte.
    const runId = generation3RunId();
    await store.createRun(birthInput(runId));
    for (const [label, write, holdsChange] of writes) {
      await consumedPendingChange(client, runId);
      const before = await beforeMeasuredWrite(client, runId);
      const previous = (await store.findRun({ id: runId }))!;
      const clockBefore = Date.now();
      const from = await monitor.mark();
      const answer = await write(runId, previous);
      const commands = await commandsSince(monitor, from);
      const clockAfter = Date.now();
      await expectOneCommit(client, runId, label, before, commands);
      expect(
        clientCalls(commands).map((c) => [isScript(c), keysOf(c)]),
        label
      ).toEqual([[true, activeRunWriteKeys(runId)]]);
      const row = (await store.findRun({ id: runId }))!;
      holdsChange(row);
      if (label.startsWith("updateMetadata")) {
        expect(answer, label).toEqual({ count: 1 });
        expect(row.metadataVersion, label).toBe(previous.metadataVersion + 1);
        expect(row.updatedAt, label).toEqual(given);
      } else {
        expect(row.updatedAt.getTime(), label).toBeGreaterThanOrEqual(clockBefore);
        expect(row.updatedAt.getTime(), label).toBeLessThanOrEqual(clockAfter);
      }
      for (const column of ["runTags", "realtimeStreams", "bulkActionGroupIds"] as const) {
        expect(await client.hget(activeRunRecordKey(runId), column), `${label}: ${column}`).toBe(
          JSON.stringify(row[column])
        );
      }
    }
    expect((await store.findRun({ id: runId }))!.runTags).toEqual(["tag-a", "tag-b", "t1", "t2/x"]);
    await expectUnlisted(client, runId, "a run not final");

    // On a completed run: each write lists it again once the mark is cleared, and only then.
    const completed = generation3RunId();
    await createdAndLocked(store, completed);
    await store.completeAttemptSuccess(completed, completionOf(completed), STATUS_SELECT);
    let entry = await expectListed(client, completed, "completed");
    for (const [label, write] of writes) {
      await client.eval(
        CLEAR_MARK_LUA,
        2,
        outflowMarkKey(completed),
        outflowStreamKeyForRun(completed),
        entry
      );
      await expectUnlisted(client, completed, `${label}: cleared`);
      const run = (await store.findRun({ id: completed }))!;
      const from = await monitor.mark();
      await write(completed, run);
      const scripted = (await commandsSince(monitor, from)).filter((c) => c.script);
      const listedAgain = await expectListed(client, completed, `${label}: listed again`);
      expect(listedAgain, label).not.toBe(entry);
      expect(
        listingCommands(scripted, completed).map((c) => c.name),
        label
      ).toEqual(["xadd", "set"]);
      entry = listedAgain;

      const again = (await store.findRun({ id: completed }))!;
      const markedFrom = await monitor.mark();
      await write(completed, again);
      const marked = (await commandsSince(monitor, markedFrom)).filter((c) => c.script);
      expect(
        marked.filter((c) => c.name === "exists" && c.args[0] === outflowMarkKey(completed)),
        label
      ).toHaveLength(1);
      expect(listingCommands(marked, completed), label).toEqual([]);
      expect(await expectListed(client, completed, `${label}: still listed`)).toBe(entry);
    }
    expect((await store.findRun({ id: completed }))?.status).toBe("COMPLETED_SUCCESSFULLY");

    // A refused write changes no key, lists nothing and keeps the lifetimes it found.
    const refused = async (label: string, call: () => Promise<unknown>) => {
      await consumedPendingChange(client, completed);
      const keys = runKeys(completed);
      await client.pexpire(keys.record, 600_000);
      const state = await runState(client, completed);
      const outflow = [
        await client.get(outflowMarkKey(completed)),
        await outflowEntries(client, completed),
      ];
      const outcome = await call().catch((e) => e);
      expect(await runState(client, completed), label).toEqual(state);
      expect(state.pending, label).toEqual({});
      expect(
        [await client.get(outflowMarkKey(completed)), await outflowEntries(client, completed)],
        label
      ).toEqual(outflow);
      expect(await client.pttl(keys.record), label).toBeGreaterThan(0);
      return outcome;
    };
    const version = (await store.findRun({ id: completed }))!.metadataVersion;
    expect(
      await refused("a stale version", () =>
        store.updateMetadata(completed, metadataSet, { expectedMetadataVersion: version + 1 })
      )
    ).toEqual({ count: 0 });
    const otherEnvironment: any = await refused("another environment", () =>
      store.pushTags(completed, ["t9"], { runtimeEnvironmentId: "env_other" })
    );
    expect(otherEnvironment).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(otherEnvironment).not.toBeInstanceOf(ActiveRunNotHeldError);
    expect([otherEnvironment.code, otherEnvironment.message]).toEqual([
      "P2025",
      "No TaskRun found",
    ]);
    // Reaching the largest Int commits; an increment past it is refused as Postgres refuses the
    // update, with and without the version.
    const largest = 2_147_483_647;
    await store.updateMetadata(
      completed,
      { ...metadataSet, metadataVersion: { increment: largest - version } },
      {}
    );
    expect((await store.findRun({ id: completed }))!.metadataVersion).toBe(largest);
    for (const [label, options] of [
      ["past the Int range", {}],
      ["past the Int range with the version", { expectedMetadataVersion: largest }],
    ] as const) {
      const outOfRange: any = await refused(label, () =>
        store.updateMetadata(completed, metadataSet, options)
      );
      expect([outOfRange.constructor, outOfRange.column], label).toEqual([
        ActiveRunRecordValueError,
        "metadataVersion",
      ]);
    }

    // A run not held: nothing written, and each answer under both forms.
    const unknown = generation3RunId();
    const erroring = new ActiveRunStore({ client, notHeldAnswer: "error" });
    for (const [label, form] of [
      ["notFound", store],
      ["error", erroring],
    ] as const) {
      const calls: Array<[string, () => Promise<unknown>]> = [
        ["updateMetadata", () => form.updateMetadata(unknown, metadataSet, {})],
        [
          "updateMetadata",
          () => form.updateMetadata(unknown, metadataSet, { expectedMetadataVersion: 1 }),
        ],
        [
          "pushTags",
          () => form.pushTags(unknown, ["t1"], { runtimeEnvironmentId: `env_${unknown}` }),
        ],
        ["pushRealtimeStream", () => form.pushRealtimeStream(unknown, "stream-1")],
        ["recordBulkActionMembership", () => form.recordBulkActionMembership(unknown, "bulk_1")],
      ];
      for (const [index, [operation, call]] of calls.entries()) {
        const outcome: any = await call().catch((e) => e);
        if (index === 1 && label === "notFound") {
          expect(outcome, `${label}: ${operation} with the version`).toEqual({ count: 0 });
          continue;
        }
        expect(outcome, `${label}: ${operation}`).toBeInstanceOf(ActiveRunNotHeldError);
        expect([outcome.code, outcome.operation], `${label}: ${operation}`).toEqual([
          "P2025",
          operation,
        ]);
      }
    }
    const { pendingIndex, ...unknownKeys } = runKeys(unknown);
    for (const key of [...Object.values(unknownKeys), outflowMarkKey(unknown)]) {
      expect(await client.exists(key), key).toBe(0);
    }
    expect(await client.zscore(pendingIndex, unknown)).toBeNull();
    expect(await outflowEntries(client, unknown)).toEqual([]);
  });

  // Catches: a write whose reply carries more of the record than its caller answers, such as the
  // run's payload and output on every tag, metadata, stream or bulk-action write.
  it("a write reads back only what its caller answers", async () => {
    const runId = generation3RunId();
    await store.createRun(birthInput(runId));
    const record = activeRunRecordKey(runId);
    // The record reads the script makes for its reply, without the frame's status and organisation.
    const readBack = async (call: () => Promise<unknown>) => {
      const from = await monitor.mark();
      const answer = await call();
      const reads = (await commandsSince(monitor, from))
        .filter(
          (c) => c.script && c.args[0] === record && (c.name === "hgetall" || c.name === "hmget")
        )
        .map((c) => [c.name, ...c.args.slice(1)].join(" "))
        .filter((read) => read !== "hmget status organizationId");
      return { answer, reads };
    };
    const metadataSet = {
      metadata: '{"a":1}',
      metadataVersion: { increment: 1 },
      updatedAt: new Date("2026-03-01T10:00:09.000Z"),
    };
    const calls: Array<[string, () => Promise<unknown>, unknown, string[]]> = [
      [
        "pushTags",
        () => store.pushTags(runId, ["t1"], { runtimeEnvironmentId: `env_${runId}` }),
        { updatedAt: expect.any(Date) },
        ["hmget updatedAt"],
      ],
      ["updateMetadata", () => store.updateMetadata(runId, metadataSet, {}), { count: 1 }, []],
      [
        "updateMetadata with the version",
        () => store.updateMetadata(runId, metadataSet, { expectedMetadataVersion: 2 }),
        { count: 1 },
        [],
      ],
      ["pushRealtimeStream", () => store.pushRealtimeStream(runId, "stream-1"), undefined, []],
      [
        "recordBulkActionMembership",
        () => store.recordBulkActionMembership(runId, "bulk_1"),
        undefined,
        [],
      ],
      // A select: `id`, the selected column and the id column of the selected relation.
      [
        "requeueRun",
        () => store.requeueRun(runId, { select: { status: true, parentTaskRun: true } }),
        { id: runId, status: "PENDING", parentTaskRun: null },
        ["hmget id status parentTaskRunId"],
      ],
      // The engine's cancel projection: columns, the associated waitpoint and the children.
      [
        "cancelRun",
        () =>
          store.cancelRun(
            runId,
            {
              completedAt: new Date("2026-03-01T10:00:10.000Z"),
              error: { type: "STRING_ERROR", raw: "Canceled by user" },
            },
            {
              select: {
                status: true,
                completedAt: true,
                associatedWaitpoint: { select: { id: true } },
                childRuns: { select: { id: true } },
              },
            }
          ),
        {
          id: runId,
          status: "CANCELED",
          completedAt: new Date("2026-03-01T10:00:10.000Z"),
          associatedWaitpoint: null,
          childRuns: [],
        },
        ["hmget id status completedAt"],
      ],
    ];
    for (const [label, call, answer, reads] of calls) {
      expect(await readBack(call), label).toEqual({ answer, reads });
    }
  });

  // Catches: a born-final create that writes a snapshot or residency marker, records its pending
  // change without the creation, leaves the run unlisted or with a lifetime, writes a span entry for
  // an empty span id, refuses late or after a command, or writes over a held run.
  it("born terminal", async () => {
    const runId = generation3RunId();
    const keys = runKeys(runId);
    const streamKey = activeRunUnsettledStreamKeyForRun(runId);
    const spanKey = activeRunSpanEntryKey(`env_${runId}`, `span_${runId}`);
    const tag = `{${partitionTag(runToPartition(runId))}}`;
    const from = await monitor.mark();
    const created = await store.createFailedRun(buildActiveRunFailedInput(runId));
    const commands = await commandsSince(monitor, from);
    expect([created.id, created.status, created.associatedWaitpoint]).toEqual([
      runId,
      "SYSTEM_FAILURE",
      null,
    ]);
    const record = await client.hgetall(keys.record);
    expect([record.status, record.completedAt]).toEqual([
      "SYSTEM_FAILURE",
      String(new Date("2026-03-01T10:00:09.001Z").getTime()),
    ]);
    for (const key of [keys.e, keys.idx, keys.cur, keys.seq, keys.residency]) {
      expect(await client.exists(key), key).toBe(0);
    }
    expect(await client.get(keys.changeSequence)).toBe("1");
    const pending = parsePendingChange(Object.entries(await client.hgetall(keys.pending)).flat());
    expect([pending?.changeSequence, pending?.includesCreation]).toEqual([BigInt(1), true]);
    await expectListed(client, runId, "born terminal");
    expect(await client.get(spanKey)).toBe(runId);
    expect(await unsettledEntries(client, runId)).toEqual([]);
    for (const key of [keys.record, keys.changeSequence, outflowMarkKey(runId), spanKey]) {
      expect(await client.pttl(key), key).toBe(-1);
    }
    expect(await store.findLatestExecutionSnapshot(runId)).toBeNull();
    expect(await store.findRun({ id: runId })).toEqual({
      ...created,
      associatedWaitpoint: undefined,
    });
    const scripts = clientCalls(commands).filter((c) => isScript(c) && keysOf(c).length > 2);
    expect(scripts.map(keysOf)).toEqual([
      [...activeRunWriteKeys(runId), streamKey, activeRunUnsettledRunsKeyForRun(runId)],
    ]);
    for (const key of keysOf(scripts[0])) expect(key).toContain(tag);
    expect(
      subsequenceOf(
        commands.filter((c) => c.script),
        [
          ["hset", keys.record],
          ["xadd", streamKey],
          ["hset", pendingChangeKey(runId)],
          ["xadd", outflowStreamKeyForRun(runId)],
          ["set", outflowMarkKey(runId)],
        ]
      )
    ).toBe(true);
    for (const command of commands) {
      expect(["scan", "keys"]).not.toContain(command.name);
      expect(setsLifetime(command)).toBe(false);
    }

    // Each refusal, before any command.
    const refusals: Array<[string, Parameters<ActiveRunStore["createFailedRun"]>[0]]> = [
      [
        "associatedWaitpoint",
        buildActiveRunFailedInput(runId, { associatedWaitpoint: {} as never }),
      ],
      ["friendlyId", buildActiveRunFailedInput(runId, { data: { friendlyId: "run_other" } })],
      ["organizationId", buildActiveRunFailedInput(runId, { data: { organizationId: "" } })],
      // Two refusals at once: the earlier one in the order answers.
      [
        "associatedWaitpoint",
        buildActiveRunFailedInput(runId, {
          associatedWaitpoint: {} as never,
          data: { batchId: "batch_1" },
        }),
      ],
      [
        "friendlyId",
        buildActiveRunFailedInput(runId, { data: { batchId: "batch_1", friendlyId: "run_other" } }),
      ],
      [
        "friendlyId",
        buildActiveRunFailedInput(runId, { data: { friendlyId: "run_other", organizationId: "" } }),
      ],
    ];
    for (const [detail, input] of refusals) {
      const refusedFrom = await monitor.mark();
      const error: any = await store.createFailedRun(input).catch((e) => e);
      expect(await commandsSince(monitor, refusedFrom), detail).toEqual([]);
      expect([error.constructor, error.operation, error.detail]).toEqual([
        ActiveRunStoreUnsupportedError,
        "createFailedRun",
        detail,
      ]);
    }

    // The same id again: P2002, and nothing changed; the lifetime the record had is kept.
    await client.pexpire(keys.record, 600_000);
    const state = await runState(client, runId);
    const outflow = [await client.get(outflowMarkKey(runId)), await outflowEntries(client, runId)];
    const streamLength = await client.xlen(streamKey);
    const held: any = await store.createFailedRun(buildActiveRunFailedInput(runId)).catch((e) => e);
    expect([held.code, held.meta?.target]).toEqual(["P2002", ["id"]]);
    expect(await runState(client, runId)).toEqual(state);
    expect([await client.get(outflowMarkKey(runId)), await outflowEntries(client, runId)]).toEqual(
      outflow
    );
    expect([await client.get(spanKey), await client.xlen(streamKey)]).toEqual([
      runId,
      streamLength,
    ]);
    expect(await client.pttl(keys.record)).toBeGreaterThan(0);

    // An empty span id gets no span entry, from either create; the stream entry is still settled.
    const spanless = generation3RunId();
    const spanlessFrom = await monitor.mark();
    await store.createFailedRun(buildActiveRunFailedInput(spanless, { data: { spanId: "" } }));
    const spanlessCommands = await commandsSince(monitor, spanlessFrom);
    const emptySpanKey = activeRunSpanEntryKey(`env_${spanless}`, "");
    expect(await client.exists(emptySpanKey)).toBe(0);
    expect(spanlessCommands.filter((c) => c.name === "set" && c.args[0] === emptySpanKey)).toEqual(
      []
    );
    expect(await unsettledEntries(client, spanless)).toEqual([]);
    expect((await store.findRun({ id: spanless }))?.status).toBe("SYSTEM_FAILURE");

    const spanlessRun = generation3RunId();
    await store.createRun(
      buildActiveRunCreateInput(spanlessRun, { data: { spanId: "", parentSpanId: "" } })
    );
    expect((await store.findRun({ id: spanlessRun }))?.id).toBe(spanlessRun);
    expect(await client.exists(activeRunSpanEntryKey(`env_${spanlessRun}`, ""))).toBe(0);
    expect(await client.exists(activeRunParentSpanEntryKey(""))).toBe(0);
    expect(await unsettledEntries(client, spanlessRun)).toEqual([]);

    // The repair reader on such a run settles it and writes no entry.
    const repaired = generation3RunId();
    await store.createFailedRun(buildActiveRunFailedInput(repaired, { data: { spanId: "" } }));
    await client.xadd(activeRunUnsettledStreamKeyForRun(repaired), "*", "runId", repaired);
    expect(await unsettledEntries(client, repaired)).toHaveLength(1);
    const sweeper = new ActiveRunRepairSweeper({
      client,
      owner: `born_terminal_${repaired}`,
      leaseTtlMs: 30_000,
      minIdleMs: 0,
    });
    try {
      const tick = await sweeper.tick();
      expect(tick.skipped).toBe(false);
      expect(tick.outcomes.filter((o) => o.runId === repaired)).toEqual([
        { kind: "repaired", runId: repaired },
      ]);
    } finally {
      await sweeper.stop();
    }
    expect(await unsettledEntries(client, repaired)).toEqual([]);
    expect(await client.exists(activeRunSpanEntryKey(`env_${repaired}`, ""))).toBe(0);
    expect(await client.exists(activeRunParentSpanEntryKey(""))).toBe(0);
  });

  // Catches: a condition checked before the duplicate or after the head, a null condition that does
  // not mean "absent", a step field this store cannot apply sent to the script, or a step field
  // staged in a transaction unit.
  it("step fields", async () => {
    const runId = generation3RunId();
    await store.createRun(birthInput(runId));
    const context = {
      runner: new ActiveRunScriptRunner(client, new Logger("test", "error")),
    } as unknown as ActiveRunStoreContext;
    const entry = (id: string, expectedCur: string) => ({
      ...stageActiveRunEntry(
        entryFromCreateExecutionSnapshot(
          { id, runId, createdAt: at(1) },
          buildActiveRunSnapshotInput(runId, { id, createdAt: at(1) })
        ),
        undefined
      ),
      expectedCur,
    });
    const failing = { status: "EXECUTING" as const };
    const state = await runState(client, runId);

    expect(
      await writeActiveRun(context, {
        runId,
        operation: "test",
        condition: failing,
        entries: [entry(`birth_${runId}`, "")],
      })
    ).toEqual({ outcome: "duplicate" });
    expect(
      await writeActiveRun(context, {
        runId,
        operation: "test",
        condition: failing,
        entries: [entry(`t1_${runId}`, "not_the_head")],
      })
    ).toEqual({ outcome: "conditionFailed" });
    const absent = { runId, operation: "test", condition: { concurrencyKey: null } };
    expect(await writeActiveRun(context, absent)).toEqual({ outcome: "conditionFailed" });
    expect(await runState(client, runId)).toEqual(state);
    await writeActiveRun(context, { runId, operation: "test", record: { concurrencyKey: null } });
    expect((await writeActiveRun(context, absent)).outcome).toBe("committed");

    // Every column of a condition is checked: the first holds, the second does not.
    const second = { status: "PENDING_VERSION" as const, taskIdentifier: "another-task" };
    expect(await writeActiveRun(context, { runId, operation: "test", condition: second })).toEqual({
      outcome: "conditionFailed",
    });
    expect(
      (
        await writeActiveRun(context, {
          runId,
          operation: "test",
          condition: { ...second, taskIdentifier: "create-task" },
        })
      ).outcome
    ).toBe("committed");

    // An empty append leaves the stored list as it was, byte for byte.
    const storedTags = await client.hget(activeRunRecordKey(runId), "runTags");
    await writeActiveRun(context, { runId, operation: "test", append: { runTags: [] } });
    expect(await client.hget(activeRunRecordKey(runId), "runTags")).toBe(storedTags);

    const refusals: Array<[string, Partial<Parameters<typeof writeActiveRun>[1]>, unknown]> = [
      ["condition on runTags", { condition: { runTags: ["a"] } }, ActiveRunStoreUnsupportedError],
      ["increment on runTags", { increment: { runTags: 1 } }, ActiveRunRecordValueError],
      ["increment of 1.5", { increment: { metadataVersion: 1.5 } }, ActiveRunRecordValueError],
      [
        "increment of 2147483648",
        { increment: { metadataVersion: 2_147_483_648 } },
        ActiveRunRecordValueError,
      ],
      [
        "increment of -2147483649",
        { increment: { metadataVersion: -2_147_483_649 } },
        ActiveRunRecordValueError,
      ],
      ["increment on status", { increment: { status: 1 } as never }, ActiveRunRecordValueError],
      ["increment on costInCents", { increment: { costInCents: 1 } }, ActiveRunRecordValueError],
      ["append on metadata", { append: { metadata: ["a"] } as never }, ActiveRunRecordValueError],
      ["append of U+0000", { append: { runTags: ["a\u0000b"] } }, ActiveRunRecordValueError],
    ];
    for (const [label, fields, expected] of refusals) {
      const from = await monitor.mark();
      const error = await writeActiveRun(context, { runId, operation: "test", ...fields }).catch(
        (e) => e
      );
      expect(await commandsSince(monitor, from), label).toEqual([]);
      expect(error, label).toBeInstanceOf(expected);
    }

    // In a transaction unit each step field is refused, before any read, staging nothing.
    const unit: ActiveRunUnit = {
      runId,
      record: new Map(),
      condition: new Map(),
      recordChanged: false,
      entries: [],
      closed: false,
    };
    const unitContext = {
      client,
      replicaClient: client,
      runner: context.runner,
      unit,
    } as unknown as ActiveRunStoreContext;
    const inUnit: Array<[string, Partial<Parameters<typeof writeActiveRun>[1]>]> = [
      ["append", { append: { runTags: ["t1"] }, record: {} }],
      ["increment", { increment: { metadataVersion: 1 }, record: {} }],
    ];
    for (const [field, fields] of inUnit) {
      const from = await monitor.mark();
      const error: any = await writeActiveRun(unitContext, {
        runId,
        operation: "test",
        entries: [entry(`unit_${runId}`, `birth_${runId}`)],
        ...fields,
      }).catch((e) => e);
      expect(await commandsSince(monitor, from), field).toEqual([]);
      expect([error.constructor, error.detail], field).toEqual([
        ActiveRunStoreUnsupportedError,
        `${field} inside a transaction unit`,
      ]);
      expect([unit.record.size, unit.recordChanged, unit.entries], field).toEqual([0, false, []]);
    }
  });

  // Catches: a cancel, expiry, park, promotion or parked expiry that is not one script in the run's
  // slot, raises the change sequence other than once, leaves a lifetime, lists a run that is not
  // final or misses one that is, changes a run whose status, tenant or absence refuses the write,
  // answers otherwise than the counterpart, or a bulk expiry that is not refused.
  it("cancel, expiry and pending version", async () => {
    const parked = async (runId: string) => {
      await store.createRun(birthInput(runId));
      return runId;
    };
    const notParked = async (runId: string) => {
      await store.createRun(
        buildActiveRunCreateInput(runId, {
          data: { status: "PENDING" },
          snapshot: { id: `birth_${runId}`, createdAt: at(0) },
        })
      );
      return runId;
    };
    const cancelInput = (bulkActionId?: string) => ({
      completedAt: at(6),
      error: { type: "STRING_ERROR" as const, raw: "Canceled by user" },
      ...(bulkActionId && { bulkActionId }),
    });
    const expireInput = (runId: string, id = `exp_${runId}`, organizationId = `org_${runId}`) =>
      buildActiveRunExpireInput(runId, { id, createdAt: at(5), organizationId });
    const parkedExpireInput = (runId: string, organizationId?: string) => ({
      ...expireInput(runId, `exp_${runId}`, organizationId),
      statusReason: "EXTERNAL_DEPLOYMENT_NOT_FOUND",
    });
    const selected = (status: string) => (runId: string) => ({ id: runId, status });
    const counted = () => ({ count: 1 });
    const writes: Array<
      [
        string,
        (runId: string) => Promise<string>,
        (runId: string) => Promise<unknown>,
        (runId: string) => unknown,
        string,
      ]
    > = [
      [
        "cancelRun",
        notParked,
        (r) => store.cancelRun(r, cancelInput("bulk_1"), STATUS_SELECT),
        selected("CANCELED"),
        "CANCELED",
      ],
      [
        "expireRun",
        notParked,
        (r) => store.expireRun(r, expireInput(r), STATUS_SELECT),
        selected("EXPIRED"),
        "EXPIRED",
      ],
      [
        "parkPendingVersion",
        notParked,
        (r) => store.parkPendingVersion(r, { statusReason: "NO_DEPLOYMENT" }, STATUS_SELECT),
        selected("PENDING_VERSION"),
        "PENDING_VERSION",
      ],
      [
        "promotePendingVersionRuns",
        parked,
        (r) => store.promotePendingVersionRuns(r, { status: "PENDING" }),
        counted,
        "PENDING",
      ],
      [
        "expireParkedRun",
        parked,
        (r) => store.expireParkedRun(r, parkedExpireInput(r)),
        counted,
        "EXPIRED",
      ],
    ];
    for (const [label, setUp, write, answer, status] of writes) {
      const runId = await setUp(generation3RunId());
      await consumedPendingChange(client, runId);
      const before = await beforeMeasuredWrite(client, runId);
      const from = await monitor.mark();
      expect(await write(runId), label).toEqual(answer(runId));
      const commands = await commandsSince(monitor, from);
      await expectOneCommit(client, runId, label, before, commands);
      expect(
        clientCalls(commands).map((c) => [isScript(c), keysOf(c)]),
        label
      ).toEqual([[true, activeRunWriteKeys(runId)]]);
      expect((await store.findRun({ id: runId }))?.status, label).toBe(status);
      const scripted = commands.filter((c) => c.script);
      const expiry = label.startsWith("expire");
      if (FINAL_RUN_STATUSES.includes(status as never)) {
        await expectListed(client, runId, label);
        const listing: Array<[string, string]> = [
          ["hset", activeRunRecordKey(runId)],
          ...(expiry ? [["hset", snapshotKeys(runId).e] as [string, string]] : []),
          ["hset", pendingChangeKey(runId)],
          ["xadd", outflowStreamKeyForRun(runId)],
          ["set", outflowMarkKey(runId)],
        ];
        expect(subsequenceOf(scripted, listing), label).toBe(true);
      } else {
        await expectUnlisted(client, runId, label);
        expect(listingCommands(scripted, runId), label).toEqual([]);
      }
      if (expiry) {
        const latest = await store.findLatestExecutionSnapshot(runId);
        expect(
          [
            latest?.id,
            latest?.executionStatus,
            (latest?.metadata as any)?.snapshotStore?.residency,
          ],
          label
        ).toEqual([`exp_${runId}`, "FINISHED", "redis-primary"]);
      }
    }

    // On a completed run: with the mark present each write checks it and keeps the run's one entry;
    // once it is cleared each lists the run again with a new entry.
    const completed = generation3RunId();
    await createdAndLocked(store, completed);
    await store.completeAttemptSuccess(completed, completionOf(completed), STATUS_SELECT);
    let entry = await expectListed(client, completed, "completed");
    let n = 0;
    const again: Array<[string, () => Promise<unknown>]> = [
      ["cancelRun", () => store.cancelRun(completed, cancelInput("bulk_2"), STATUS_SELECT)],
      [
        "expireRun",
        () =>
          store.expireRun(
            completed,
            expireInput(completed, `exp${++n}_${completed}`),
            STATUS_SELECT
          ),
      ],
    ];
    for (const [label, write] of again) {
      const from = await monitor.mark();
      await write();
      const scripted = (await commandsSince(monitor, from)).filter((c) => c.script);
      expect(
        scripted.some((c) => c.name === "exists" && c.args[0] === outflowMarkKey(completed)),
        label
      ).toBe(true);
      expect(listingCommands(scripted, completed), label).toEqual([]);
      expect(await expectListed(client, completed, `${label}: marked`), label).toBe(entry);
      await client.eval(
        CLEAR_MARK_LUA,
        2,
        outflowMarkKey(completed),
        outflowStreamKeyForRun(completed),
        entry
      );
      await expectUnlisted(client, completed, `${label}: cleared`);
      await write();
      const next = await expectListed(client, completed, `${label}: again`);
      expect(next, label).not.toBe(entry);
      entry = next;
    }

    // A write the run's state, tenant or absence refuses changes no key.
    const unchanged = async (
      label: string,
      runId: string,
      write: () => Promise<unknown>,
      expected: (outcome: unknown) => void
    ) => {
      const state = await runState(client, runId);
      const entries = await outflowEntries(client, runId);
      const mark = await client.get(outflowMarkKey(runId));
      expected(await write().catch((error) => error));
      expect(await runState(client, runId), label).toEqual(state);
      expect(await outflowEntries(client, runId), label).toEqual(entries);
      expect(await client.get(outflowMarkKey(runId)), label).toBe(mark);
    };
    const countOf = (count: number) => (outcome: unknown) => expect(outcome).toEqual({ count });
    const throws = (error: unknown) => (outcome: unknown) => expect(outcome).toBeInstanceOf(error);
    const waiting = await notParked(generation3RunId());
    await consumedPendingChange(client, waiting);
    await client.pexpire(activeRunRecordKey(waiting), 600_000);
    await unchanged(
      "promote a run not parked",
      waiting,
      () => store.promotePendingVersionRuns(waiting, { status: "PENDING" }),
      countOf(0)
    );
    await unchanged(
      "expire a run not parked",
      waiting,
      () => store.expireParkedRun(waiting, parkedExpireInput(waiting)),
      countOf(0)
    );
    expect(await client.pttl(activeRunRecordKey(waiting))).toBeGreaterThan(0);

    const strict = new ActiveRunStore({ client, notHeldAnswer: "error" });
    for (const [form, target] of [
      ["notFound", store],
      ["error", strict],
    ] as const) {
      const absent = generation3RunId();
      const notHeld = throws(ActiveRunNotHeldError);
      const counts = form === "error" ? notHeld : countOf(0);
      await unchanged(
        `cancelRun (${form})`,
        absent,
        () => target.cancelRun(absent, cancelInput(), STATUS_SELECT),
        notHeld
      );
      await unchanged(
        `expireRun (${form})`,
        absent,
        () => target.expireRun(absent, expireInput(absent), STATUS_SELECT),
        notHeld
      );
      await unchanged(
        `parkPendingVersion (${form})`,
        absent,
        () => target.parkPendingVersion(absent, { statusReason: "NO_DEPLOYMENT" }, STATUS_SELECT),
        notHeld
      );
      await unchanged(
        `promotePendingVersionRuns (${form})`,
        absent,
        () => target.promotePendingVersionRuns(absent),
        counts
      );
      await unchanged(
        `expireParkedRun (${form})`,
        absent,
        () => target.expireParkedRun(absent, parkedExpireInput(absent)),
        counts
      );
    }

    const tenant = await parked(generation3RunId());
    const mismatch = throws(SnapshotWriteUnavailableError);
    await unchanged(
      "expireRun in another organisation",
      tenant,
      () =>
        store.expireRun(tenant, expireInput(tenant, `exp_${tenant}`, "org_other"), STATUS_SELECT),
      mismatch
    );
    await unchanged(
      "expireParkedRun in another organisation",
      tenant,
      () => store.expireParkedRun(tenant, parkedExpireInput(tenant, "org_other")),
      mismatch
    );

    const from = await monitor.mark();
    const refused = await store
      .expireRunsBatch([tenant], { error: { type: "STRING_ERROR", raw: "expired" }, now: at(7) })
      .catch((error) => error);
    expect(await commandsSince(monitor, from)).toEqual([]);
    expect(refused).toBeInstanceOf(ActiveRunStoreUnsupportedError);
  });

  // Catches: an expiry or park that reads the whole record back (HGETALL in the commit script, so
  // the payload, output and metadata cross the wire) instead of `id` and the selected columns, or a
  // promotion or parked expiry that reads any column back when it answers only a count.
  it("pending version and expiry writes read back only what they answer", async () => {
    const select = { select: { status: true, taskIdentifier: true } };
    const readBacks = async (runId: string, write: () => Promise<unknown>) => {
      const key = activeRunRecordKey(runId);
      const from = await monitor.mark();
      const answer = await write();
      const reads = (await commandsSince(monitor, from))
        .filter((c) => ["hgetall", "hmget"].includes(c.name) && c.args[0] === key)
        .map((c) => [c.name, ...c.args.slice(1)]);
      return { answer, reads };
    };
    const created = async (status?: "PENDING") => {
      const runId = generation3RunId();
      await store.createRun(
        buildActiveRunCreateInput(runId, {
          ...(status && { data: { status } }),
          snapshot: { id: `birth_${runId}`, createdAt: at(0) },
        })
      );
      return runId;
    };
    const finalCheck = ["hmget", "status", "organizationId"];
    const answered = (runId: string, status: string) => ({
      id: runId,
      status,
      taskIdentifier: "create-task",
    });

    const expired = await created("PENDING");
    const expireInput = buildActiveRunExpireInput(expired, {
      id: `exp_${expired}`,
      createdAt: at(5),
    });
    expect(await readBacks(expired, () => store.expireRun(expired, expireInput, select))).toEqual({
      answer: answered(expired, "EXPIRED"),
      reads: [finalCheck, ["hmget", "id", "status", "taskIdentifier"]],
    });
    // A retried expiry answers the row from the duplicate check, read the same way.
    expect(await readBacks(expired, () => store.expireRun(expired, expireInput, select))).toEqual({
      answer: answered(expired, "EXPIRED"),
      reads: [["hmget", "id", "status", "taskIdentifier"]],
    });

    const parking = await created("PENDING");
    expect(
      await readBacks(parking, () =>
        store.parkPendingVersion(parking, { statusReason: "NO_DEPLOYMENT" }, select)
      )
    ).toEqual({
      answer: answered(parking, "PENDING_VERSION"),
      reads: [finalCheck, ["hmget", "id", "status", "taskIdentifier"]],
    });

    const promoted = await created();
    expect(
      await readBacks(promoted, () =>
        store.promotePendingVersionRuns(promoted, { status: "PENDING" })
      )
    ).toEqual({ answer: { count: 1 }, reads: [finalCheck] });

    const parkedExpiry = await created();
    expect(
      await readBacks(parkedExpiry, () =>
        store.expireParkedRun(parkedExpiry, {
          ...buildActiveRunExpireInput(parkedExpiry, {
            id: `exp_${parkedExpiry}`,
            createdAt: at(5),
          }),
          statusReason: "EXTERNAL_DEPLOYMENT_NOT_FOUND",
        })
      )
    ).toEqual({ answer: { count: 1 }, reads: [finalCheck] });
  });

  // Catches: a status condition inside a unit that is not checked against the unit's view, or not
  // checked again at commit; a promotion unit that commits in parts, or over another writer's change
  // of the run; or a write served inside a unit that should refuse there.
  it("promotion unit", async () => {
    const pin = {
      lockedToVersionId: "worker_version_pin",
      taskVersion: "20260301.3",
      sdkVersion: "4.6.2",
      cliVersion: "4.6.3",
    };
    // The engine's promotion unit; `between` runs after the promotion is staged.
    const promotion = (runId: string, between: () => Promise<unknown> = async () => {}) =>
      store.runInTransaction(runId, async (unit, tx) => {
        const promoted = await unit.promotePendingVersionRuns(
          runId,
          { status: "PENDING", ...pin },
          tx
        );
        if (promoted.count === 0) return false;
        await between();
        const run = await unit.findRunOrThrow({ id: runId }, tx);
        await unit.createExecutionSnapshot(
          queuedSnapshot(runId, `queued_${runId}`, `birth_${runId}`),
          tx
        );
        return { promoted, run };
      });

    // A parked run: the unit sees its promotion, the committed record does not until one commit.
    const runId = generation3RunId();
    await store.createRun(birthInput(runId));
    await consumedPendingChange(client, runId);
    const before = await beforeMeasuredWrite(client, runId);
    let committedInside: string | null = null;
    const from = await monitor.mark();
    const value = await promotion(runId, async () => {
      committedInside = await client.hget(activeRunRecordKey(runId), "status");
    });
    const commands = await commandsSince(monitor, from);
    expect(committedInside).toBe("PENDING_VERSION");
    expect(value && value.promoted).toEqual({ count: 1 });
    const seen = value ? value.run : undefined;
    expect([
      seen?.status,
      seen?.lockedToVersionId,
      seen?.taskVersion,
      seen?.sdkVersion,
      seen?.cliVersion,
    ]).toEqual(["PENDING", ...Object.values(pin)]);
    await expectOneCommit(client, runId, "promotion unit", before, commands);
    const scripts = clientCalls(commands).filter(isScript);
    expect(scripts.map(keysOf)).toEqual([activeRunWriteKeys(runId)]);
    // MONITOR shows an argument with its quotes and backslashes escaped.
    const stepText = scripts[0].args[2 + ACTIVE_RUN_WRITE_KEY_COUNT + 2].replace(
      /\\(["\\])/g,
      "$1"
    );
    const step = JSON.parse(stepText);
    expect(step.condition).toEqual({ set: ["status", "PENDING_VERSION"], unset: [] });
    expect((await store.findRun({ id: runId }))?.status).toBe("PENDING");
    expect((await store.findLatestExecutionSnapshot(runId))?.id).toBe(`queued_${runId}`);
    await expectUnlisted(client, runId, "promoted");

    // A run not parked: the unit answers false and sends no write.
    const waiting = generation3RunId();
    await store.createRun(
      buildActiveRunCreateInput(waiting, {
        data: { status: "PENDING" },
        snapshot: { id: `birth_${waiting}`, createdAt: at(0) },
      })
    );
    const waitingState = await runState(client, waiting);
    const waitingFrom = await monitor.mark();
    expect(await promotion(waiting)).toBe(false);
    expect((await commandsSince(monitor, waitingFrom)).filter(isScript)).toEqual([]);
    expect(await runState(client, waiting)).toEqual(waitingState);

    // Another writer changes the run between staging and commit: the unit commits nothing.
    const outerWrites: Array<[string, (runId: string) => Promise<unknown>, string, string]> = [
      [
        "expireParkedRun",
        (r) =>
          store.expireParkedRun(r, {
            ...buildActiveRunExpireInput(r, { id: `exp_${r}`, createdAt: at(5) }),
            statusReason: "EXTERNAL_DEPLOYMENT_NOT_FOUND",
          }),
        "EXPIRED",
        "exp_",
      ],
      [
        "cancelRun",
        (r) =>
          store.cancelRun(
            r,
            { completedAt: at(6), error: { type: "STRING_ERROR", raw: "Canceled by user" } },
            STATUS_SELECT
          ),
        "CANCELED",
        "birth_",
      ],
    ];
    for (const [label, outer, status, head] of outerWrites) {
      const r = generation3RunId();
      await store.createRun(birthInput(r));
      let afterOuter: Awaited<ReturnType<typeof runState>> | undefined;
      const error: any = await promotion(r, async () => {
        await outer(r);
        afterOuter = await runState(client, r);
      }).catch((e) => e);
      expect([error?.constructor, error?.phase], label).toEqual([
        SnapshotWriteUnavailableError,
        "transaction",
      ]);
      expect(afterOuter?.record.status, label).toBe(status);
      expect(await runState(client, r), label).toEqual(afterOuter);
      expect((await store.findLatestExecutionSnapshot(r))?.id, label).toBe(`${head}${r}`);
      expect(await client.hexists(snapshotKeys(r).e, `queued_${r}`), label).toBe(0);
    }

    // A hand-built unit: the condition is checked against the unit's view when it is staged.
    const held = generation3RunId();
    await store.createRun(birthInput(held));
    const runner = new ActiveRunScriptRunner(client, new Logger("test", "error"));
    const handBuilt = () => {
      const unit: ActiveRunUnit = {
        runId: held,
        record: new Map(),
        condition: new Map(),
        recordChanged: false,
        entries: [],
        closed: false,
      };
      const context = { client, replicaClient: client, runner, unit };
      const staged = (fields: Partial<Parameters<typeof writeActiveRun>[1]>) =>
        writeActiveRun(context as unknown as ActiveRunStoreContext, {
          runId: held,
          operation: "test",
          ...fields,
        });
      return { unit, staged };
    };
    const first = handBuilt();
    expect(
      await first.staged({
        condition: { status: "PENDING" },
        record: { status: "EXECUTING" },
        entries: [
          stageActiveRunEntry(
            entryFromCreateExecutionSnapshot(
              { id: `t1_${held}`, runId: held, createdAt: at(1) },
              buildActiveRunSnapshotInput(held, { id: `t1_${held}`, createdAt: at(1) })
            ),
            undefined
          ),
        ],
      })
    ).toEqual({ outcome: "conditionFailed" });
    expect([[...first.unit.record], [...first.unit.condition], first.unit.entries]).toEqual([
      [],
      [],
      [],
    ]);
    expect(
      (
        await first.staged({
          condition: { status: "PENDING_VERSION" },
          record: { status: "PENDING" },
        })
      ).outcome
    ).toBe("staged");
    expect([...first.unit.condition]).toEqual([["status", "PENDING_VERSION"]]);

    const second = handBuilt();
    await second.staged({ record: { status: "PENDING" } });
    expect((await second.staged({ condition: { status: "PENDING" } })).outcome).toBe("staged");
    expect([...second.unit.condition]).toEqual([]);
    expect(await second.staged({ condition: { status: "PENDING_VERSION" } })).toEqual({
      outcome: "conditionFailed",
    });

    const refusals: Array<[string, Partial<Parameters<typeof writeActiveRun>[1]>]> = [
      ["condition.runTags", { condition: { runTags: ["a"] } }],
      ["append inside a transaction unit", { append: { runTags: ["t1"] }, record: {} }],
      ["increment inside a transaction unit", { increment: { metadataVersion: 1 }, record: {} }],
    ];
    for (const [detail, fields] of refusals) {
      const refusalFrom = await monitor.mark();
      const error: any = await handBuilt()
        .staged(fields)
        .catch((e) => e);
      expect(await commandsSince(monitor, refusalFrom), detail).toEqual([]);
      expect([error?.constructor, error?.detail], detail).toEqual([
        ActiveRunStoreUnsupportedError,
        detail,
      ]);
    }

    // Inside a unit the other writes of this group refuse and send no command.
    await store.runInTransaction(held, async (unit) => {
      const calls: Array<[string, () => Promise<unknown>]> = [
        [
          "cancelRun",
          () =>
            unit.cancelRun(
              held,
              { error: { type: "STRING_ERROR", raw: "Canceled by user" } },
              STATUS_SELECT
            ),
        ],
        ["expireRun", () => unit.expireRun(held, buildActiveRunExpireInput(held), STATUS_SELECT)],
        [
          "parkPendingVersion",
          () => unit.parkPendingVersion(held, { statusReason: "NO_DEPLOYMENT" }, STATUS_SELECT),
        ],
        [
          "expireParkedRun",
          () =>
            unit.expireParkedRun(held, {
              ...buildActiveRunExpireInput(held),
              statusReason: "EXTERNAL_DEPLOYMENT_NOT_FOUND",
            }),
        ],
      ];
      for (const [name, call] of calls) {
        const callFrom = await monitor.mark();
        const error: any = await call().catch((e) => e);
        expect(await commandsSince(monitor, callFrom), name).toEqual([]);
        expect([error?.constructor, error?.operation, error?.detail], name).toEqual([
          ActiveRunStoreUnsupportedError,
          name,
          "inside a transaction unit",
        ]);
      }
    });
  });

  // Catches: a feed read that answers from the wrong key or the replica side, sends more than one
  // script, reports a pending change when there is none, or a run when the record is gone.
  it("the feed's read", async () => {
    const { cluster: replicaCluster, client: replicaClient } = await startActiveRunCluster();
    const replicaMonitor = await monitorCommands(replicaCluster.nodes);
    try {
      // The replica side is another cluster: a read sent there is seen by its monitor alone.
      const reader = new ActiveRunStore({ client, replicaClient });
      const runId = generation3RunId();
      const keys = runKeys(runId);
      const primaries = new Set(client.nodes("master").map((node) => Number(node.options.port)));
      const read = async () => {
        const [from, replicaFrom] = await Promise.all([monitor.mark(), replicaMonitor.mark()]);
        const answer = await reader.readRunForFeed(runId);
        const [to, replicaTo] = await Promise.all([monitor.mark(), replicaMonitor.mark()]);
        const sent = monitor
          .commands()
          .slice(from, to)
          .filter((c) => !c.script);
        expect(sent).toHaveLength(1);
        expect(["evalsha", "eval"]).toContain(sent[0].name);
        expect(keysOf(sent[0])).toEqual([keys.record, keys.pending]);
        expect(primaries.has(sent[0].port)).toBe(true);
        expect(replicaMonitor.commands().slice(replicaFrom, replicaTo)).toEqual([]);
        return answer;
      };

      // Loads the script on the run's node, so each later read is one evalsha.
      await reader.readRunForFeed(runId);
      expect(await read()).toEqual({ kind: "noPendingChange" });

      await store.createRun(buildActiveRunCreateInput(runId));
      const created = await read();
      const onPrimary = await store.findRunOnPrimary({ id: runId });
      expect(created.kind).toBe("pending");
      if (created.kind !== "pending") throw new Error("unreachable");
      expect(created.run).toEqual(onPrimary);
      expect(created.run.createdAt).toBeInstanceOf(Date);
      expect(created.run.organizationId).toBe(`org_${runId}`);
      expect(created.run.environmentType).toBe("PRODUCTION");
      expect(created.pending).toEqual({
        changeSequence: 1n,
        includesCreation: true,
        committedAtMs: expect.any(Number),
      });

      await store.pushTags(runId, ["feed"], { runtimeEnvironmentId: `env_${runId}` });
      const tagged = await read();
      expect(tagged.kind === "pending" && tagged.pending).toEqual({
        changeSequence: 2n,
        includesCreation: true,
        committedAtMs: expect.any(Number),
      });
      expect(tagged.kind === "pending" && tagged.run.runTags).toContain("feed");

      const pendingFields = await client.hgetall(keys.pending);
      await client.del(keys.pending);
      expect(await read()).toEqual({ kind: "noPendingChange" });

      await client.del(keys.record);
      await client.hset(keys.pending, pendingFields);
      expect(await read()).toEqual({
        kind: "noRun",
        pending: {
          changeSequence: 2n,
          includesCreation: true,
          committedAtMs: Number(pendingFields.at),
        },
      });
    } finally {
      await replicaMonitor.stop();
      await replicaClient.quit();
      await replicaCluster.stop();
    }
  });

  // Catches: a feed read that reads the record when no change is pending, or reads the payload
  // for a change that is not a create (an update row never carries it).
  it("the feed's read reads the record only for a pending change, and its payload only for a create", async () => {
    const runId = generation3RunId();
    const keys = runKeys(runId);
    const payload = JSON.stringify({ big: "x".repeat(4096) });
    // The commands the read's script ran: name, key, and the rest of the arguments.
    const readScripted = async () => {
      const from = await monitor.mark();
      const answer = await store.readRunForFeed(runId);
      const ran = (await commandsSince(monitor, from))
        .filter((c) => c.script)
        .map((c) => ({ name: c.name, key: c.args[0], rest: c.args.slice(1) }));
      return { answer, ran };
    };

    await store.createRun(buildActiveRunCreateInput(runId, { data: { payload } }));
    const onCreate = await store.findRunOnPrimary({ id: runId });
    expect(onCreate?.payload).toBe(payload);

    // A create: the whole record, payload included.
    const created = await readScripted();
    expect(created.answer).toEqual({
      kind: "pending",
      run: onCreate,
      pending: { changeSequence: 1n, includesCreation: true, committedAtMs: expect.any(Number) },
    });
    expect(created.ran.map((c) => [c.name, c.key])).toEqual([
      ["hgetall", keys.pending],
      ["hgetall", keys.record],
    ]);

    // The creation lands; a later write leaves a change that is not a create.
    const feedStore = new ClickhouseFeedStore(client);
    expect(
      await feedStore.clearPendingChange(runId, {
        changeSequence: 1n,
        rowLanded: true,
        creationLanded: true,
      })
    ).toBe("cleared");
    await store.pushTags(runId, ["feed"], { runtimeEnvironmentId: `env_${runId}` });
    const onUpdate = await store.findRunOnPrimary({ id: runId });

    // An update: every field but the payload, which no command of the script reads.
    const updated = await readScripted();
    expect(updated.answer).toEqual({
      kind: "pending",
      run: { ...onUpdate, payload: null },
      pending: { changeSequence: 2n, includesCreation: false, committedAtMs: expect.any(Number) },
    });
    expect(updated.ran.map((c) => [c.name, c.key])).toEqual([
      ["hgetall", keys.pending],
      ["hkeys", keys.record],
      ["hmget", keys.record],
    ]);
    const fieldsRead = updated.ran[2]?.rest ?? [];
    expect(fieldsRead).not.toContain("payload");
    expect(fieldsRead).toContain("payloadType");
    expect(fieldsRead).toContain("runTags");

    // No pending change: the record is not read at all.
    await client.del(keys.pending);
    const none = await readScripted();
    expect(none.answer).toEqual({ kind: "noPendingChange" });
    expect(none.ran.map((c) => [c.name, c.key])).toEqual([["hgetall", keys.pending]]);
  });

  // Catches: a unit whose commit writes the `updatedAt` it staged over a later or equal one that a
  // writer without the run lock (metadata, tags, a stream) committed while the unit was open, so
  // `updatedAt` does not move forward and realtime, which emits a run only when its `updatedAt`
  // passes the last one it saw, misses the unit's change.
  it("a unit's commit keeps updatedAt moving forward", async () => {
    const outer = {
      runner: new ActiveRunScriptRunner(client, new Logger("test", "error")),
    } as unknown as ActiveRunStoreContext;
    // The outer write's `updatedAt` from the unit's staged one, and the committed one expected.
    const cases: Array<[string, number, (staged: number, outer: number) => number]> = [
      ["a later outer write", 1_000, (_staged, outer) => outer + 1],
      ["an outer write in the same millisecond", 0, (_staged, outer) => outer + 1],
      ["an earlier outer write", -1_000, (staged) => staged],
    ];
    for (const [label, offset, expected] of cases) {
      const runId = generation3RunId();
      await store.createRun(birthInput(runId));
      const metadata = JSON.stringify({ label });
      const { staged, outerAt } = await store.runInTransaction(runId, async (unit, tx) => {
        const row = await unit.lockRunToWorker(
          runId,
          buildActiveRunLockInput(runId, {
            snapshot: {
              id: `lock_${runId}`,
              createdAt: at(2),
              previousSnapshotId: `birth_${runId}`,
            },
          }),
          tx
        );
        const outerAt = row.updatedAt.getTime() + offset;
        const written = await writeActiveRun(outer, {
          runId,
          operation: "test",
          record: { metadata, updatedAt: new Date(outerAt) },
        });
        expect(written.outcome, label).toBe("committed");
        return { staged: row.updatedAt.getTime(), outerAt };
      });
      const committed = await store.findRun({ id: runId });
      expect([committed?.status, committed?.metadata], label).toEqual(["DEQUEUED", metadata]);
      expect(await client.hget(runKeys(runId).record, "updatedAt"), label).toBe(
        String(expected(staged, outerAt))
      );
    }
  });

  // A primary of the cluster that does not hold the repair lease, so pausing it holds up the
  // reader's stream commands there and never the lease's.
  function primaryWithoutLease(): number {
    const leaseNode = client.slots[slotOf(activeRunRepairLeaseKey())]?.[0] ?? "";
    const port = client
      .nodes("master")
      .map((node) => node.options.port)
      .find((p) => p !== undefined && !leaseNode.endsWith(`:${p}`));
    if (port === undefined) throw new Error("no primary without the lease");
    return port;
  }

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // The port of the primary that serves the key's slot.
  function primaryOf(key: string): number {
    const node = client.slots[slotOf(key)]?.[0] ?? "";
    return Number(node.slice(node.lastIndexOf(":") + 1));
  }

  // How long a wait on Redis state may take: under the pauses' 60 s and the test timeout, so a wait
  // that never ends fails the case inside its body and its finally still runs. Vitest's timeout
  // fails the case but does not stop the body.
  const waitBoundMs = 10_000;

  // Waits until a client of the node is held by the node's pause on the command named.
  async function untilBlocked(port: number, command: string): Promise<void> {
    const deadline = Date.now() + waitBoundMs;
    for (;;) {
      const held = cluster
        .cli(port, "CLIENT", "LIST")
        .split("\n")
        .some((line) => /\sflags=\S*b/.test(line) && line.includes(` cmd=${command} `));
      if (held) return;
      if (Date.now() > deadline) throw new Error(`no client blocked on ${command}`);
      await sleep(10);
    }
  }

  // Catches: a stop() that releases the lease while a partition is still in flight, so a successor
  // can take the lease while the old holder still writes entries and settles stream items.
  it("repair stop during a partition", async () => {
    const leaseKey = activeRunRepairLeaseKey();
    const owner = `stopping_${generation3RunId()}`;
    const paused = primaryWithoutLease();
    const sweeper = new ActiveRunRepairSweeper({ client, owner, leaseTtlMs: 30_000 });
    try {
      // The first tick makes the groups, so the next one goes straight to the partitions.
      expect((await sweeper.tick()).skipped).toBe(false);
      // Writes wait on the paused primary until it is unpaused; CLIENT LIST and UNPAUSE still run.
      cluster.cli(paused, "CLIENT", "PAUSE", "60000", "WRITE");
      const ticking = sweeper.tick();
      // The tick has reached a partition on the paused primary and waits there.
      await untilBlocked(paused, "xreadgroup");
      let stopped = false;
      const stopping = sweeper.stop().then(() => {
        stopped = true;
      });
      // Everything stop() does without waiting on Redis has run before the lease is read.
      await new Promise((resolve) => setImmediate(resolve));
      expect(await client.get(leaseKey)).toBe(owner);
      expect(stopped).toBe(false);
      cluster.cli(paused, "CLIENT", "UNPAUSE");
      expect(await ticking).toMatchObject({ skipped: false });
      await stopping;
      expect(await client.exists(leaseKey)).toBe(0);
    } finally {
      cluster.cli(paused, "CLIENT", "UNPAUSE");
      await sweeper.stop();
    }
  });

  // Catches: an entry write that rejects at its first failed command while the other command is
  // still in flight, so stop() releases the lease before the old holder's last write lands.
  it("repair stop while an entry write is in flight", async () => {
    const leaseKey = activeRunRepairLeaseKey();
    // A run of the first partition, so a tick stopped at once reads no other partition.
    let runId = generation3RunId();
    while (runToPartition(runId) !== 0) runId = generation3RunId();
    const environmentId = `env_${runId}`;
    // The span entry's primary is paused for writes; it holds neither the lease nor the run's
    // record and stream, and the parent span entry is elsewhere too.
    const busy = [primaryOf(leaseKey), primaryOf(activeRunUnsettledStreamKeyForRun(runId))];
    const paused = client
      .nodes("master")
      .map((node) => node.options.port)
      .find((port) => port !== undefined && !busy.includes(port));
    if (paused === undefined) throw new Error("no primary free to pause");
    let spanId = "";
    for (let i = 0; spanId === ""; i++) {
      const candidate = `span_${i}_${runId}`;
      if (primaryOf(activeRunSpanEntryKey(environmentId, candidate)) === paused) spanId = candidate;
    }
    let parent = "";
    for (let i = 0; parent === ""; i++) {
      const candidate = `parent_${i}_${runId}`;
      if (primaryOf(activeRunParentSpanEntryKey(candidate)) !== paused) parent = candidate;
    }
    const spanKey = activeRunSpanEntryKey(environmentId, spanId);
    const parentKey = activeRunParentSpanEntryKey(parent);
    const stream = activeRunUnsettledStreamKeyForRun(runId);
    const owner = `draining_${runId}`;
    const sweeper = new ActiveRunRepairSweeper({ client, owner, leaseTtlMs: 30_000, minIdleMs: 0 });
    let entry: string | null = null;
    try {
      // The first tick makes the groups, so the next one goes straight to the partitions.
      expect((await sweeper.tick()).skipped).toBe(false);
      await store.createRun(spannedInput(runId, parent, { spanId }));
      // The run's entries are lost and listed for repair; its parent span entry's SADD fails at
      // once (WRONGTYPE) while its span entry's SET waits on the paused primary.
      await client.del(spanKey);
      await client.del(parentKey);
      await client.set(parentKey, "planted");
      entry = await client.xadd(stream, "*", "runId", runId);
      cluster.cli(paused, "CLIENT", "PAUSE", "60000", "WRITE");
      const ticking = sweeper.tick();
      let stopped = false;
      // Stopped before the lease is taken, so the tick reads partition 0 only and hides no break.
      const stopping = sweeper.stop().then(() => {
        stopped = true;
      });
      await untilBlocked(paused, "set");
      // The failed SADD has answered (a later command on its connection has), and everything the
      // reader does after it without waiting on Redis has run.
      await client.type(parentKey);
      await new Promise((resolve) => setImmediate(resolve));
      expect(await client.get(leaseKey)).toBe(owner);
      expect(stopped).toBe(false);
      cluster.cli(paused, "CLIENT", "UNPAUSE");
      await stopping;
      expect(await client.get(spanKey)).toBe(runId);
      expect(await client.exists(leaseKey)).toBe(0);
      expect((await ticking).outcomes).toEqual([{ kind: "retry", runId }]);
    } finally {
      cluster.cli(paused, "CLIENT", "UNPAUSE");
      await sweeper.stop();
      if (entry !== null) {
        await client.xack(stream, ACTIVE_RUN_REPAIR_GROUP, entry);
        await client.xdel(stream, entry);
      }
      await client.del(parentKey);
      await client.del(spanKey);
    }
  });

  // Catches: a reader that reads a partition after making its group took longer than its lease,
  // while a successor holds the lease.
  it("repair lease after slow group creation", async () => {
    const leaseKey = activeRunRepairLeaseKey();
    const owner = `slow_groups_${generation3RunId()}`;
    // A new sweeper makes each partition's group at that partition. The first partition whose
    // stream is on the paused primary makes its group there, after the earlier ones were read.
    const sweeper = new ActiveRunRepairSweeper({ client, owner, leaseTtlMs: 300 });
    const paused = primaryWithoutLease();
    const onPaused = (partition: number) =>
      (client.slots[slotOf(activeRunUnsettledStreamKey(partition))]?.[0] ?? "").endsWith(
        `:${paused}`
      );
    const slowPartition = Array.from({ length: PENDING_PARTITION_COUNT }, (_, p) => p).find(
      onPaused
    );
    expect(slowPartition).toBeDefined();
    try {
      const from = await monitor.mark();
      // Writes wait on the paused primary until it is unpaused; CLIENT LIST and UNPAUSE still run.
      cluster.cli(paused, "CLIENT", "PAUSE", "60000", "WRITE");
      const ticking = sweeper.tick();
      // The slow partition's group waits on the paused primary, the lease lapses, and a successor
      // takes it.
      await untilBlocked(paused, "eval");
      const deadline = Date.now() + waitBoundMs;
      while ((await client.set(leaseKey, "successor", "PX", 30_000, "NX")) !== "OK") {
        if (Date.now() > deadline) throw new Error("the successor never took the lease");
        await sleep(25);
      }
      cluster.cli(paused, "CLIENT", "UNPAUSE");
      const result = await ticking;
      const to = await monitor.mark();
      expect(result.skipped).toBe(false);
      const commands = monitor.commands().slice(from, to);
      const slowStream = activeRunUnsettledStreamKey(slowPartition!);
      expect(
        commands.some((c) => c.name === "xgroup" && c.args.includes(slowStream)),
        "the slow partition's group"
      ).toBe(true);
      // Only the partitions before the slow one were read.
      const readStreams = new Set(
        commands
          .filter((c) => c.name === "xautoclaim" || c.name === "xreadgroup")
          .flatMap((c) => c.args.filter((arg) => arg.includes(":unsettled:")))
      );
      expect([...readStreams].sort()).toEqual(
        Array.from({ length: slowPartition! }, (_, p) => activeRunUnsettledStreamKey(p)).sort()
      );
      expect(await client.get(leaseKey)).toBe("successor");
    } finally {
      cluster.cli(paused, "CLIENT", "UNPAUSE");
      await sweeper.stop();
      if ((await client.get(leaseKey)) === "successor") await client.del(leaseKey);
    }
  });

  // Catches: a replica read by entry that rejects as a whole when the primary cannot confirm one
  // absent record, losing the candidates it did read, or that removes the unconfirmed entry.
  it("late check with a failing probe", async () => {
    const { cluster: replicaCluster, client: replicaClient } = await startActiveRunCluster();
    const valid = generation3RunId();
    const missing = generation3RunId();
    // A user of the primary that may send every command but EXISTS, so the probe fails.
    const user = `no_exists_${valid}`;
    for (const { port } of cluster.nodes) {
      cluster.cli(port, "ACL", "SETUSER", user, "on", "nopass", "~*", "&*", "+@all", "-exists");
    }
    const probing = createRedisClusterClient({
      nodes: cluster.nodes,
      redisOptions: { username: user, password: "any" },
    });
    try {
      const logger = new Logger("late-probe", "error");
      const warn = vi.spyOn(logger, "warn");
      const lagging = new ActiveRunStore({ client: probing, replicaClient, logger });
      const parent = `parent_probe_${valid}`;
      const parentKey = activeRunParentSpanEntryKey(parent);
      const spanKey = activeRunSpanEntryKey(`env_${valid}`, `span_${missing}`);
      await store.createRun(spannedInput(valid, parent));
      // The replica holds the valid child's record; neither side holds the missing one's.
      await replicaClient.hset(
        activeRunRecordKey(valid),
        await client.hgetall(activeRunRecordKey(valid))
      );
      for (const side of [client, replicaClient]) {
        await side.sadd(parentKey, valid, missing);
        await side.set(spanKey, missing);
      }

      const children = await lagging.findRuns({ where: { parentSpanId: parent } });
      expect(children.map((run) => run.id)).toEqual([valid]);
      expect(
        await lagging.findRun({ spanId: `span_${missing}`, runtimeEnvironmentId: `env_${valid}` })
      ).toBeNull();
      // Unconfirmed, so kept on the primary for a later read.
      expect((await client.smembers(parentKey)).sort()).toEqual([valid, missing].sort());
      expect(await client.get(spanKey)).toBe(missing);
      // The probe ran and failed for the missing run, once per read; matched on the warning's
      // payload, not its wording.
      expect(
        warn.mock.calls.filter(([, payload]) => {
          const fields = (payload ?? {}) as { runId?: unknown; error?: unknown };
          return fields.runId === missing && /NOPERM/.test(String(fields.error));
        })
      ).toHaveLength(2);
      await client.del(spanKey);
      await client.srem(parentKey, missing);
    } finally {
      await probing.quit();
      for (const { port } of cluster.nodes) cluster.cli(port, "ACL", "DELUSER", user);
      await replicaClient.quit();
      await replicaCluster.stop();
    }
  });

  // Catches: a command sent before the store's connections are ready, a read that waits for a client
  // it is not sent on, a readiness failure that reads as an outcome-unknown write or is retried, a
  // refused write given the wrong refusal or not counted, or a hook that changes what a ready store
  // sends.
  it("readiness", async () => {
    // The hook records how many commands the monitor held when it ran, so "before the first
    // command" is checked against the log, not assumed.
    const calls: Array<{ kind: string; commandsBefore: number }> = [];
    const hooked = new ActiveRunStore({
      client,
      beforeCommand: async (kind) => {
        calls.push({ kind, commandsBefore: await monitor.mark() });
      },
    });
    const hookedRun = generation3RunId();
    for (const [operation, call, kind] of [
      ["createRun", () => hooked.createRun(buildActiveRunCreateInput(hookedRun)), "write"],
      ["findRun", () => hooked.findRun({ id: hookedRun }), "read"],
      ["findLatestExecutionSnapshot", () => hooked.findLatestExecutionSnapshot(hookedRun), "read"],
    ] as const) {
      calls.length = 0;
      const from = await monitor.mark();
      await call();
      expect(calls.length, operation).toBeGreaterThan(0);
      expect(calls[0], operation).toEqual({ kind, commandsBefore: from });
    }

    // With a replica client of its own, a read waits only for the client it is sent on.
    const replicaSide = createRedisClusterClient({ nodes: cluster.nodes });
    try {
      const split = new ActiveRunStore({
        client,
        replicaClient: replicaSide,
        beforeCommand: async (kind) => {
          calls.push({ kind, commandsBefore: 0 });
        },
      });
      for (const [operation, call, kind] of [
        ["findRun", () => split.findRun({ id: hookedRun }), "replicaRead"],
        ["findRunOnPrimary", () => split.findRunOnPrimary({ id: hookedRun }), "read"],
        ["readRunForFeed", () => split.readRunForFeed(hookedRun), "read"],
        ["findLatestExecutionSnapshot", () => split.findLatestExecutionSnapshot(hookedRun), "read"],
      ] as const) {
        calls.length = 0;
        await call();
        expect([...new Set(calls.map((c) => c.kind))], operation).toEqual([kind]);
      }
    } finally {
      await replicaSide.quit();
    }

    // A rejecting hook: every call fails retryably and sends nothing. A write is refused and
    // counted, by what the hook rejected with: no answer, or an answer that refuses writes.
    const held = generation3RunId();
    await store.createRun(buildActiveRunCreateInput(held));
    const notReady = new Error("connection not ready");
    const refusedCheck = new Error("Snapshot writes require noeviction on every primary");
    for (const [rejection, refusal, cause] of [
      [notReady, "unavailable", notReady],
      [new ActiveRunWriteCheckRefusedError(refusedCheck), "misconfigured", refusedCheck],
    ] as const) {
      const refusals: string[] = [];
      const failing = new ActiveRunStore({
        client,
        beforeCommand: async () => {
          throw rejection;
        },
        metrics: { recordWriteRefused: (refused) => refusals.push(refused) },
      });
      const from = await monitor.mark();
      for (const [operation, call] of [
        ["createRun", () => failing.createRun(buildActiveRunCreateInput(generation3RunId()))],
        [
          "createFailedRun",
          () => failing.createFailedRun(buildActiveRunFailedInput(generation3RunId())),
        ],
        [
          "pushTags",
          () => failing.pushTags(held, ["refused"], { runtimeEnvironmentId: `env_${held}` }),
        ],
        [
          "blockRunWithWaitpointEdges",
          () =>
            failing.blockRunWithWaitpointEdges({
              runId: held,
              waitpointIds: [`waitpoint_${held}`],
              projectId: `proj_${held}`,
            }),
        ],
      ] as const) {
        refusals.length = 0;
        const error: any = await (call() as Promise<unknown>).catch((e) => e);
        expect(error, `${operation} ${refusal}`).toBeInstanceOf(ActiveRunStoreUnavailableError);
        expect([error.phase, error.refusal, error.cause], `${operation} ${refusal}`).toEqual([
          "transaction",
          refusal,
          cause,
        ]);
        expect(refusals, `${operation} ${refusal}`).toEqual([refusal]);
      }
      refusals.length = 0;
      for (const [operation, call] of [
        ["findRun", () => failing.findRun({ id: held })],
        ["findRunOnPrimary", () => failing.findRunOnPrimary({ id: held })],
        ["findLatestExecutionSnapshot", () => failing.findLatestExecutionSnapshot(held)],
        ["readRunForFeed", () => failing.readRunForFeed(held)],
      ] as const) {
        const error: any = await call().catch((e) => e);
        expect(error, operation).toBeInstanceOf(SnapshotReadUnavailableError);
        expect(error.cause, operation).toBe(rejection);
      }
      expect(refusals).toEqual([]);
      expect(await commandsSince(monitor, from)).toEqual([]);
    }

    // A hook that resolves at once changes nothing a ready store sends: two runs in one partition
    // (so one node, with the scripts loaded by a first run), a create and a read by id each.
    const resolving = new ActiveRunStore({ client, beforeCommand: async () => {} });
    const first = generation3RunId();
    const inFirstPartition = () => {
      for (;;) {
        const runId = generation3RunId();
        if (runToPartition(runId) === runToPartition(first)) return runId;
      }
    };
    const [second, third] = [inFirstPartition(), inFirstPartition()];
    await store.createRun(buildActiveRunCreateInput(first));
    const shape = async (target: ActiveRunStore, runId: string) => {
      const start = await monitor.mark();
      await target.createRun(buildActiveRunCreateInput(runId));
      await target.findRun({ id: runId });
      const end = await monitor.mark();
      return monitor
        .commands()
        .slice(start, end)
        .filter((c) => !CONNECTION_COMMANDS.has(c.name))
        .map((c) =>
          `${c.name} ${keysOf(c).join(" ")}`
            .split(runId)
            .join("<run>")
            .replace(/\{[^{}]*\}/g, "{<tag>}")
        );
    };
    // Each node's MONITOR streams on its own, so commands sent to two nodes at once (the span
    // entries) arrive in either order: compare them as a set with counts.
    expect((await shape(resolving, third)).sort()).toEqual((await shape(store, second)).sort());
  });

  // Catches: a reschedule, delayed enqueue, rewrite or key clear that is not one script in the run's
  // slot, raises the change sequence other than once, keeps a lifetime, writes its entry with a head
  // guard or for another tenant, writes when its condition fails or for a run not held, does not
  // list a completed run again once cleared, sends a script for an id this store cannot hold or one
  // per repeated id or one at a time, answers a run not held other than as the counterpart's call
  // does, or is served inside a unit.
  it("delay, debounce and key fields", async () => {
    const strict = new ActiveRunStore({ client, notHeldAnswer: "error" });
    const delayed = async (runId: string, delayUntil = at(30)) => {
      const input = buildActiveRunDelayedInput(runId, delayUntil);
      await store.createRun({
        ...input,
        snapshot: { ...input.snapshot, id: `birth_${runId}`, createdAt: at(0) },
      });
      return runId;
    };
    const keyedData = (runId: string): Partial<CreateRunData> => ({
      idempotencyKey: `key_${runId}`,
      idempotencyKeyExpiresAt: new Date("2026-03-02T12:00:00.000Z"),
      idempotencyKeyOptions: { key: "user-key", scope: "global" },
    });
    const keyed = async (runId: string) => {
      await store.createRun(birthInput(runId, keyedData(runId)));
      return runId;
    };
    const snapshotOf = (runId: string, extra: Record<string, unknown> = {}) =>
      buildActiveRunRescheduleSnapshot(runId, {
        id: `resched_${runId}`,
        createdAt: at(5),
        ...extra,
      });
    const lifetimes = async (runId: string) => {
      const ttls: Array<[string, number]> = [];
      for (const key of Object.values(runKeys(runId))) {
        if ((await client.exists(key)) === 1) ttls.push([key, await client.pttl(key)]);
      }
      return ttls;
    };
    const noLifetime = async (runId: string, label: string) => {
      const ttls = await lifetimes(runId);
      expect(ttls.length, label).toBeGreaterThan(0);
      for (const [key, ttl] of ttls) expect(ttl, `${label}: ${key}`).toBe(-1);
    };
    const latestOf = async (runId: string) => {
      const latest = await store.findLatestExecutionSnapshot(runId);
      return [
        latest?.id,
        latest?.executionStatus,
        (latest?.metadata as any)?.snapshotStore?.residency,
      ];
    };

    // Each write on a run in its accepted state: one script, one commit, no lifetime.
    const writes: Array<
      [string, (runId: string) => Promise<string>, (runId: string) => Promise<unknown>]
    > = [
      [
        "rescheduleRun with a snapshot",
        (r) => delayed(r),
        (r) =>
          store.rescheduleRun(r, {
            delayUntil: at(40),
            queueTimestamp: at(40),
            snapshot: snapshotOf(r),
          }),
      ],
      ["rescheduleRun", (r) => delayed(r), (r) => store.rescheduleRun(r, { delayUntil: at(40) })],
      [
        "enqueueDelayedRun",
        (r) => delayed(r),
        (r) => store.enqueueDelayedRun(r, { queuedAt: at(31) }),
      ],
      [
        "rewriteDebouncedRun",
        (r) => delayed(r),
        (r) =>
          store.rewriteDebouncedRun(r, {
            payload: '{"second":true}',
            payloadType: "application/json",
            runTags: ["new-tag"],
          }),
      ],
      [
        "clearIdempotencyKey by id",
        keyed,
        (r) => store.clearIdempotencyKey({ byId: { runId: r, idempotencyKey: `key_${r}` } }),
      ],
      [
        "clearIdempotencyKey by public ids",
        keyed,
        (r) => store.clearIdempotencyKey({ byFriendlyIds: [`run_${r}`] }),
      ],
    ];
    for (const [label, setUp, write] of writes) {
      const runId = await setUp(generation3RunId());
      await consumedPendingChange(client, runId);
      const before = await beforeMeasuredWrite(client, runId);
      const from = await monitor.mark();
      await write(runId);
      const commands = await commandsSince(monitor, from);
      await expectOneCommit(client, runId, label, before, commands);
      expect(
        clientCalls(commands).map((c) => [isScript(c), keysOf(c)]),
        label
      ).toEqual([[true, activeRunWriteKeys(runId)]]);
      await noLifetime(runId, label);
      await expectUnlisted(client, runId, label);
      expect(await latestOf(runId), label).toEqual(
        label === "rescheduleRun with a snapshot"
          ? [`resched_${runId}`, "DELAYED", "redis-primary"]
          : [
              `birth_${runId}`,
              label.startsWith("clear") ? "RUN_CREATED" : "DELAYED",
              "redis-primary",
            ]
      );
    }

    // A run delayed by a year, then rescheduled to two years ahead, keeps every key with no lifetime.
    const yearAhead = generation3RunId();
    await delayed(yearAhead, new Date(Date.now() + 365 * 24 * 3600_000));
    await noLifetime(yearAhead, "delayed a year ahead");
    await store.rescheduleRun(yearAhead, {
      delayUntil: new Date(Date.now() + 2 * 365 * 24 * 3600_000),
      snapshot: snapshotOf(yearAhead),
    });
    await noLifetime(yearAhead, "rescheduled two years ahead");

    // A write the run's key, tenant or absence refuses changes no key.
    const unchanged = async (
      label: string,
      runId: string,
      write: () => Promise<unknown>,
      expected: (outcome: unknown) => void
    ) => {
      const state = await runState(client, runId);
      const entries = await outflowEntries(client, runId);
      const mark = await client.get(outflowMarkKey(runId));
      expected(await write().catch((error) => error));
      expect(await runState(client, runId), label).toEqual(state);
      expect(await outflowEntries(client, runId), label).toEqual(entries);
      expect(await client.get(outflowMarkKey(runId)), label).toBe(mark);
    };
    const countOf = (count: number) => (outcome: unknown) => expect(outcome).toEqual({ count });
    const throws = (error: unknown) => (outcome: unknown) => expect(outcome).toBeInstanceOf(error);
    const otherKey = await keyed(generation3RunId());
    await consumedPendingChange(client, otherKey);
    await unchanged(
      "clear by id with another key",
      otherKey,
      () => store.clearIdempotencyKey({ byId: { runId: otherKey, idempotencyKey: "key_other" } }),
      countOf(0)
    );
    const tenant = await delayed(generation3RunId());
    await unchanged(
      "rescheduleRun in another organisation",
      tenant,
      () =>
        store.rescheduleRun(tenant, {
          delayUntil: at(40),
          snapshot: snapshotOf(tenant, { organizationId: "org_other" }),
        }),
      throws(SnapshotWriteUnavailableError)
    );
    for (const [form, target] of [
      ["notFound", store],
      ["error", strict],
    ] as const) {
      const absent = generation3RunId();
      const notHeld = throws(ActiveRunNotHeldError);
      const absentWrites: Array<[string, () => Promise<unknown>, (outcome: unknown) => void]> = [
        [
          "rescheduleRun",
          () => target.rescheduleRun(absent, { delayUntil: at(40), snapshot: snapshotOf(absent) }),
          notHeld,
        ],
        [
          "rescheduleRun without a snapshot",
          () => target.rescheduleRun(absent, { delayUntil: at(40) }),
          notHeld,
        ],
        [
          "enqueueDelayedRun",
          () => target.enqueueDelayedRun(absent, { queuedAt: at(31) }),
          notHeld,
        ],
        [
          "rewriteDebouncedRun",
          () =>
            target.rewriteDebouncedRun(absent, { payload: "{}", payloadType: "application/json" }),
          notHeld,
        ],
        [
          "clearIdempotencyKey by id",
          () =>
            target.clearIdempotencyKey({
              byId: { runId: absent, idempotencyKey: `key_${absent}` },
            }),
          form === "error" ? notHeld : countOf(0),
        ],
      ];
      for (const [label, write, expected] of absentWrites) {
        await unchanged(`${label} (${form})`, absent, write, expected);
      }
      // A held run and a run not held: the held one is cleared and counted either way.
      const held = await keyed(generation3RunId());
      const missing = generation3RunId();
      const outcome: any = await target
        .clearIdempotencyKey({ byFriendlyIds: [`run_${held}`, `run_${missing}`] })
        .catch((error) => error);
      if (form === "notFound") {
        expect(outcome, form).toEqual({ count: 1 });
      } else {
        expect(outcome, form).toBeInstanceOf(ActiveRunNotHeldError);
        expect([outcome.runIds, outcome.heldResult], form).toEqual([[missing], { count: 1 }]);
      }
      expect(await client.hexists(activeRunRecordKey(held), "idempotencyKey"), form).toBe(0);
      expect(await client.exists(activeRunRecordKey(missing)), form).toBe(0);
    }

    // On a completed keyed run, once the mark is cleared, each write lists the run again.
    const completed = generation3RunId();
    await createdAndLocked(store, completed, keyedData(completed));
    await store.completeAttemptSuccess(completed, completionOf(completed), STATUS_SELECT);
    let entry = await expectListed(client, completed, "completed");
    const again: Array<[string, () => Promise<unknown>]> = [
      [
        "clearIdempotencyKey by id",
        () =>
          store.clearIdempotencyKey({
            byId: { runId: completed, idempotencyKey: `key_${completed}` },
          }),
      ],
      [
        "clearIdempotencyKey by public ids",
        () => store.clearIdempotencyKey({ byFriendlyIds: [`run_${completed}`] }),
      ],
      [
        "rewriteDebouncedRun",
        () =>
          store.rewriteDebouncedRun(completed, {
            payload: '{"second":true}',
            payloadType: "application/json",
          }),
      ],
    ];
    for (const [label, write] of again) {
      await client.eval(
        CLEAR_MARK_LUA,
        2,
        outflowMarkKey(completed),
        outflowStreamKeyForRun(completed),
        entry
      );
      await expectUnlisted(client, completed, `${label}: cleared`);
      expect(await write(), label).toEqual(
        label.startsWith("clear") ? { count: 1 } : expect.anything()
      );
      const next = await expectListed(client, completed, `${label}: again`);
      expect(next, label).not.toBe(entry);
      entry = next;
    }

    // A clear by public ids sends one script per distinct id of the MemoryDB shape, and nothing else.
    const [first, second] = [await keyed(generation3RunId()), await keyed(generation3RunId())];
    const never = generation3RunId();
    const fanFrom = await monitor.mark();
    expect(
      await store.clearIdempotencyKey({
        byFriendlyIds: [
          `run_${first}`,
          `run_${second}`,
          `run_${never}`,
          `run_${first}`,
          first,
          `run_${generateRunOpsId()}`,
        ],
      })
    ).toEqual({ count: 2 });
    const fanCalls = clientCalls(await commandsSince(monitor, fanFrom));
    expect(fanCalls.every(isScript)).toBe(true);
    expect(fanCalls.map((c) => keysOf(c).join(" ")).sort()).toEqual(
      [first, second, never].map((id) => activeRunWriteKeys(id).join(" ")).sort()
    );
    // Its writes are sent all at once: with a script per distinct id, every one is in flight together.
    // A write is picked out by the record key it is sent with (its first key), not by a script name.
    const together: string[] = [];
    for (let i = 0; i < 5; i++) together.push(await keyed(generation3RunId()));
    const records = new Set(together.map((id) => activeRunRecordKey(id)));
    let inFlight = 0;
    let mostInFlight = 0;
    const track = async (send: () => unknown) => {
      inFlight++;
      mostInFlight = Math.max(mostInFlight, inFlight);
      try {
        return await send();
      } finally {
        inFlight--;
      }
    };
    const counting = new Proxy(client, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) =>
          typeof args[1] === "string" && records.has(args[1])
            ? track(() => value.apply(target, args))
            : value.apply(target, args);
      },
    });
    expect(
      await new ActiveRunStore({ client: counting }).clearIdempotencyKey({
        byFriendlyIds: together.map((id) => `run_${id}`),
      })
    ).toEqual({ count: 5 });
    expect(mostInFlight).toBe(5);

    const noneFrom = await monitor.mark();
    expect(
      await store.clearIdempotencyKey({
        byFriendlyIds: [
          `run_${generateRunOpsId()}`,
          `run_${generateRunOpsIdV2("a")}`,
          `run_${RUN_IDS[0]}`,
        ],
      })
    ).toEqual({ count: 0 });
    expect(await commandsSince(monitor, noneFrom)).toEqual([]);

    // No look-up by key: a held key is not found, and a clear by key clears nothing.
    const byKey = await keyed(generation3RunId());
    const keyFrom = await monitor.mark();
    expect([
      await store.findRun({
        idempotencyKey: `key_${byKey}`,
        runtimeEnvironmentId: `env_${byKey}`,
        taskIdentifier: "create-task",
      }),
      await store.findRunsByIdempotencyKeys({
        runtimeEnvironmentId: `env_${byKey}`,
        taskIdentifier: "create-task",
        idempotencyKeys: [`key_${byKey}`],
      }),
      await store.clearIdempotencyKey({
        byPredicate: {
          idempotencyKey: `key_${byKey}`,
          taskIdentifier: "create-task",
          runtimeEnvironmentId: `env_${byKey}`,
        },
      }),
    ]).toEqual([null, [], { count: 0 }]);
    expect(await commandsSince(monitor, keyFrom)).toEqual([]);
    expect(await client.hget(activeRunRecordKey(byKey), "idempotencyKey")).toBe(`key_${byKey}`);

    // Inside a unit each of these writes refuses and sends no command.
    const inUnit = await keyed(generation3RunId());
    await store.runInTransaction(inUnit, async (unit) => {
      const calls: Array<[string, () => Promise<unknown>]> = [
        ["rescheduleRun", () => unit.rescheduleRun(inUnit, { delayUntil: at(40) })],
        ["enqueueDelayedRun", () => unit.enqueueDelayedRun(inUnit, { queuedAt: at(31) })],
        [
          "rewriteDebouncedRun",
          () =>
            unit.rewriteDebouncedRun(inUnit, { payload: "{}", payloadType: "application/json" }),
        ],
        [
          "clearIdempotencyKey",
          () =>
            unit.clearIdempotencyKey({ byId: { runId: inUnit, idempotencyKey: `key_${inUnit}` } }),
        ],
        [
          "clearIdempotencyKey",
          () => unit.clearIdempotencyKey({ byFriendlyIds: [`run_${inUnit}`] }),
        ],
      ];
      for (const [name, call] of calls) {
        const callFrom = await monitor.mark();
        const error: any = await call().catch((e) => e);
        expect(await commandsSince(monitor, callFrom), name).toEqual([]);
        expect([error?.constructor, error?.operation, error?.detail], name).toEqual([
          ActiveRunStoreUnsupportedError,
          name,
          "inside a transaction unit",
        ]);
      }
    });
  });

  // Catches: a create that does not list its run in its parent's children or its batch's members
  // entry, writes either in the record's script or with a lifetime, fails when either write fails,
  // or is not repaired; a set read that reads every run stored, stops before its page is complete,
  // keeps a member it does not confirm, removes a live or mismatching member, or reads a side other
  // than the one its client names.
  it("children and batch entries", async () => {
    const isScript = (c: MonitoredCommand) => c.name === "evalsha" || c.name === "eval";
    const label = (c: MonitoredCommand) =>
      isScript(c) ? `script ${keysOf(c).join(" ")}` : [c.name, ...c.args].join(" ");
    const windowed = async <T>(call: () => Promise<T>) => {
      const from = await monitor.mark();
      const outcome = await call();
      const to = await monitor.mark();
      return { outcome, calls: clientCalls(monitor.commands().slice(from, to)) };
    };
    const count = (calls: MonitoredCommand[], name: string) =>
      calls.filter((c) => c.name === name).length;
    const childOf = (
      parent: string,
      data: { batchId?: string; runtimeEnvironmentId?: string; createdAt?: Date } = {}
    ) => ({
      parentTaskRunId: parent,
      rootTaskRunId: parent,
      depth: 1,
      ...data,
    });

    // A child of a root with a batch: the create script, its span entry, its parent's children
    // entry, its batch's members entry, then the settle.
    const parent = generation3RunId();
    await store.createRun(spannedInput(parent, undefined));
    const child = generation3RunId();
    const batch = `batch_${child}`;
    const childrenKey = activeRunChildrenEntryKey(parent);
    const membersKey = activeRunBatchMembersEntryKey(`env_${child}`, batch);
    const streamKey = activeRunUnsettledStreamKeyForRun(child);
    const setKey = activeRunUnsettledRunsKeyForRun(child);
    const created = await windowed(() =>
      store.createRun(spannedInput(child, undefined, childOf(parent, { batchId: batch })))
    );
    expect(created.outcome.id).toBe(child);
    expect(created.calls.map(label).sort()).toEqual(
      [
        `script ${[...activeRunWriteKeys(child), streamKey, setKey].join(" ")}`,
        `set ${activeRunSpanEntryKey(`env_${child}`, `span_${child}`)} ${child}`,
        `sadd ${childrenKey} ${child}`,
        `sadd ${membersKey} ${child}`,
        `script ${streamKey} ${setKey}`,
      ].sort()
    );
    for (const command of created.calls) {
      expect(["scan", "keys"]).not.toContain(command.name);
      expect(setsLifetime(command)).toBe(false);
    }
    expect(await client.pttl(childrenKey)).toBe(-1);
    expect(await client.pttl(membersKey)).toBe(-1);
    expect(await unsettledEntries(client, child)).toEqual([]);

    // The same calls after twenty more children of other parents with other batches.
    for (let i = 0; i < 20; i++) {
      const other = generation3RunId();
      await store.createRun(
        spannedInput(other, undefined, childOf(`parent_${other}`, { batchId: `batch_${other}` }))
      );
    }
    const later = generation3RunId();
    const laterCalls = (
      await windowed(() =>
        store.createRun(spannedInput(later, undefined, childOf(parent, { batchId: batch })))
      )
    ).calls;
    expect(laterCalls.map((c) => (isScript(c) ? "script" : c.name)).sort()).toEqual(
      ["script", "set", "sadd", "sadd", "script"].sort()
    );

    // A child born final writes the same two entries.
    const failed = generation3RunId();
    const failedCalls = (
      await windowed(() =>
        store.createFailedRun(
          buildActiveRunFailedInput(failed, { data: childOf(parent, { batchId: batch }) })
        )
      )
    ).calls;
    expect(
      failedCalls
        .filter((c) => c.name === "sadd")
        .map(label)
        .sort()
    ).toEqual(
      [
        `sadd ${childrenKey} ${failed}`,
        `sadd ${activeRunBatchMembersEntryKey(`env_${failed}`, batch)} ${failed}`,
      ].sort()
    );

    // A held run id writes no entry.
    const held = await store
      .createRun(
        spannedInput(
          child,
          undefined,
          childOf(`parent_again_${child}`, { batchId: `again_${child}` })
        )
      )
      .catch((error) => error);
    expect(held).toMatchObject({ code: "P2002" });
    expect(await client.exists(activeRunChildrenEntryKey(`parent_again_${child}`))).toBe(0);
    expect(
      await client.exists(activeRunBatchMembersEntryKey(`env_${child}`, `again_${child}`))
    ).toBe(0);

    // A failed entry write leaves the run listed for the repair reader, which writes it in a tick.
    for (const planted of ["children", "members"] as const) {
      const plantedParent = generation3RunId();
      const plantedChild = generation3RunId();
      const plantedBatch = `batch_${plantedChild}`;
      const key =
        planted === "children"
          ? activeRunChildrenEntryKey(plantedParent)
          : activeRunBatchMembersEntryKey(`env_${plantedChild}`, plantedBatch);
      // SADD on a string answers WRONGTYPE.
      await client.set(key, "planted");
      const row = await store.createRun(
        spannedInput(plantedChild, undefined, childOf(plantedParent, { batchId: plantedBatch }))
      );
      expect(row.id, planted).toBe(plantedChild);
      expect((await store.findRun({ id: plantedChild }))?.id, planted).toBe(plantedChild);
      expect(await unsettledEntries(client, plantedChild), planted).toHaveLength(1);
      await client.del(key);
      const sweeper = new ActiveRunRepairSweeper({
        client,
        owner: `children_repair_${plantedChild}`,
        leaseTtlMs: 30_000,
        minIdleMs: 0,
      });
      try {
        const tick = await sweeper.tick();
        expect(
          tick.outcomes.filter((o) => o.runId === plantedChild),
          planted
        ).toEqual([{ kind: "repaired", runId: plantedChild }]);
      } finally {
        await sweeper.stop();
      }
      expect(await client.smembers(key), planted).toEqual([plantedChild]);
      expect(await unsettledEntries(client, plantedChild), planted).toEqual([]);
    }

    // A parent with 250 children, each a member of one batch in one environment.
    const big = generation3RunId();
    const bigBatch = `batch_${big}`;
    const bigEnvironment = `env_${big}`;
    await store.createRun(spannedInput(big, undefined));
    const bigChildren: string[] = [];
    for (let i = 0; i < 250; i++) {
      const id = generation3RunId();
      await store.createRun(
        spannedInput(
          id,
          undefined,
          childOf(big, {
            batchId: bigBatch,
            runtimeEnvironmentId: bigEnvironment,
            createdAt: new Date(Date.UTC(2026, 2, 1, 9, 0, 0, i)),
          })
        )
      );
      bigChildren.push(id);
    }
    const memberReads = (calls: MonitoredCommand[]) =>
      calls.filter(
        (c) =>
          (c.name === "hgetall" || c.name === "hmget") &&
          bigChildren.includes(c.args[0].split(":").pop()!)
      ).length;
    const byParent = { parentTaskRunId: big };
    const byBatch = { batchId: bigBatch, runtimeEnvironmentId: bigEnvironment };
    for (const [name, call] of [
      [
        "childRuns",
        async () =>
          (
            (await store.findRun(
              { id: big },
              { select: { id: true, childRuns: { select: { id: true } } } }
            )) as { childRuns: Array<{ id: string }> }
          ).childRuns,
      ],
      ["by parent", () => store.findRuns({ where: byParent, select: { id: true } })],
      ["by batch", () => store.findRuns({ where: byBatch, select: { id: true } })],
    ] as const) {
      const { outcome, calls } = await windowed(call);
      expect(outcome.map((row) => row.id).sort(), name).toEqual([...bigChildren].sort());
      expect(count(calls, "sscan"), name).toBeGreaterThanOrEqual(3);
      for (const scan of calls.filter((c) => c.name === "sscan")) {
        expect(scan.args.slice(2), name).toEqual(["COUNT", "100"]);
      }
      expect(memberReads(calls), name).toBe(250);
    }
    // One run by its parent stops after the page that keeps it.
    const one = await windowed(() => store.findRun({ parentTaskRunId: big }));
    expect(bigChildren).toContain(one.outcome?.id);
    expect(memberReads(one.calls)).toBeLessThan(250);
    const firstPage = await windowed(() => store.findRuns({ where: byParent, take: 50 }));
    expect(firstPage.outcome).toHaveLength(50);
    expect(memberReads(firstPage.calls)).toBeLessThan(250);
    const latest = await store.findRuns({
      where: byParent,
      take: 50,
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    expect(latest.map((row) => row.id)).toEqual(bigChildren.slice(-50).reverse());

    // A parent with no child, a batch with no member: one SSCAN each.
    const childless = generation3RunId();
    for (const [name, call, answer] of [
      ["findRuns by parent", () => store.findRuns({ where: { parentTaskRunId: childless } }), []],
      ["findRun by parent", () => store.findRun({ parentTaskRunId: childless }), null],
      [
        "findRuns by batch",
        () =>
          store.findRuns({
            where: { batchId: `batch_${childless}`, runtimeEnvironmentId: `env_${childless}` },
          }),
        [],
      ],
    ] as const) {
      const { outcome, calls } = await windowed<unknown>(call);
      expect(outcome, name).toEqual(answer);
      expect(
        calls.map((c) => c.name),
        name
      ).toEqual(["sscan"]);
    }

    // Planted members, under both forms: an unknown id and a run of another parent or batch.
    const errorStore = new ActiveRunStore({ client, notHeldAnswer: "error" });
    const p4 = generation3RunId();
    const b4 = `batch_${p4}`;
    const env4 = `env_${p4}`;
    const real = generation3RunId();
    const elsewhere = generation3RunId();
    const otherBatch = generation3RunId();
    await store.createRun(spannedInput(p4, undefined));
    await store.createRun(
      spannedInput(real, undefined, childOf(p4, { batchId: b4, runtimeEnvironmentId: env4 }))
    );
    await store.createRun(spannedInput(elsewhere, undefined, childOf(`parent_${elsewhere}`)));
    await store.createRun(
      spannedInput(otherBatch, undefined, {
        batchId: `batch_${otherBatch}`,
        runtimeEnvironmentId: env4,
      })
    );
    const p4Children = activeRunChildrenEntryKey(p4);
    const b4Members = activeRunBatchMembersEntryKey(env4, b4);
    await client.sadd(p4Children, elsewhere);
    await client.sadd(b4Members, otherBatch);
    const plantedReads = async (s: ActiveRunStore) => {
      const unknownChild = generation3RunId();
      const unknownMember = generation3RunId();
      await client.sadd(p4Children, unknownChild);
      await client.sadd(b4Members, unknownMember);
      const reads = {
        childRuns: await s.findRun(
          { id: p4 },
          { select: { id: true, childRuns: { select: { id: true } } } }
        ),
        byParent: (await s.findRuns({ where: { parentTaskRunId: p4 } })).map((run) => run.id),
        oneByParent: (await s.findRun({ parentTaskRunId: p4 }))?.id,
        byBatch: (await s.findRuns({ where: { batchId: b4, runtimeEnvironmentId: env4 } })).map(
          (run) => run.id
        ),
      };
      return {
        reads,
        unknownGone: [
          await client.sismember(p4Children, unknownChild),
          await client.sismember(b4Members, unknownMember),
        ],
        mismatchKept: [
          await client.sismember(p4Children, elsewhere),
          await client.sismember(b4Members, otherBatch),
        ],
      };
    };
    const expectedPlanted = {
      reads: {
        childRuns: { id: p4, childRuns: [{ id: real }] },
        byParent: [real],
        oneByParent: real,
        byBatch: [real],
      },
      unknownGone: [0, 0],
      mismatchKept: [1, 1],
    };
    expect(await plantedReads(store)).toEqual(expectedPlanted);
    expect(await plantedReads(errorStore)).toEqual(expectedPlanted);

    // The side each read goes to, with a second cluster as the replica client.
    const { cluster: replicaCluster, client: replicaClient } = await startActiveRunCluster();
    const replicaMonitor = await monitorCommands(replicaCluster.nodes);
    try {
      const lagging = new ActiveRunStore({ client, replicaClient });
      const p5 = generation3RunId();
      const c5 = generation3RunId();
      await lagging.createRun(spannedInput(p5, undefined));
      await lagging.createRun(spannedInput(c5, undefined, childOf(p5)));
      // The replica holds the parent, its child and its children entry.
      for (const id of [p5, c5]) {
        const record = await client.hgetall(activeRunRecordKey(id));
        await replicaClient.hset(activeRunRecordKey(id), record);
      }
      await replicaClient.sadd(activeRunChildrenEntryKey(p5), c5);
      const sides = async (call: () => Promise<unknown>) => {
        const [fromPrimary, fromReplica] = await Promise.all([
          monitor.mark(),
          replicaMonitor.mark(),
        ]);
        const outcome = await call();
        const [toPrimary, toReplica] = await Promise.all([monitor.mark(), replicaMonitor.mark()]);
        // Sorted: MONITOR merges the nodes' logs out of order.
        const sent = (commands: MonitoredCommand[]) =>
          clientCalls(commands)
            .map((c) => [c.name, ...c.args].join(" "))
            .sort();
        return {
          outcome,
          primary: sent(monitor.commands().slice(fromPrimary, toPrimary)),
          replica: sent(replicaMonitor.commands().slice(fromReplica, toReplica)),
        };
      };
      const childrenSelect = { select: { id: true, childRuns: { select: { id: true } } } };
      // A read by id with a select reads only its columns (`id`) from the parent's record.
      const reads = [
        `hmget ${activeRunRecordKey(p5)} id`,
        `sscan ${activeRunChildrenEntryKey(p5)} 0 COUNT 100`,
        `hmget ${activeRunRecordKey(c5)} id parentTaskRunId`,
      ].sort();
      const branded = markReadReplicaClient({}) as unknown as ReadClient;
      for (const [name, replica] of [
        ["no client", undefined],
        ["a branded replica", branded],
      ] as const) {
        const read = await sides(() => lagging.findRun({ id: p5 }, childrenSelect, replica));
        expect(read, name).toEqual({
          outcome: { id: p5, childRuns: [{ id: c5 }] },
          primary: [],
          replica: reads,
        });
      }
      const writer = {} as ReadClient;
      for (const [name, call] of [
        [
          "the primary read client",
          () => lagging.findRun({ id: p5 }, childrenSelect, lagging.primaryReadClient),
        ],
        ["a writer", () => lagging.findRun({ id: p5 }, childrenSelect, writer)],
        ["findRunOnPrimary", () => lagging.findRunOnPrimary({ id: p5 }, childrenSelect)],
      ] as const) {
        const read = await sides(call);
        expect(read, name).toEqual({
          outcome: { id: p5, childRuns: [{ id: c5 }] },
          primary: reads,
          replica: [],
        });
      }

      // A child's parent is read on the side its client names, by id and from an entry.
      const parentSelect = { select: { id: true, parentTaskRun: { select: { id: true } } } };
      const childRead = await sides(() => lagging.findRun({ id: c5 }, parentSelect));
      expect(childRead).toEqual({
        outcome: { id: c5, parentTaskRun: { id: p5 } },
        primary: [],
        replica: [
          `hmget ${activeRunRecordKey(c5)} id parentTaskRunId`,
          `hmget ${activeRunRecordKey(p5)} id`,
        ].sort(),
      });
      const entryRead = await sides(() =>
        lagging.findRuns(
          { where: { parentTaskRunId: p5 }, ...parentSelect },
          lagging.primaryReadClient
        )
      );
      expect(entryRead).toEqual({
        outcome: [{ id: c5, parentTaskRun: { id: p5 } }],
        primary: [
          `hmget ${activeRunRecordKey(p5)} id`,
          `sscan ${activeRunChildrenEntryKey(p5)} 0 COUNT 100`,
          `hmget ${activeRunRecordKey(c5)} id parentTaskRunId`,
        ].sort(),
        replica: [],
      });

      // A child listed on the replica before its record arrives there: lag, so it is kept, with
      // one EXISTS on the primary.
      const c6 = generation3RunId();
      await lagging.createRun(spannedInput(c6, undefined, childOf(p5)));
      await replicaClient.sadd(activeRunChildrenEntryKey(p5), c6);
      const lagRead = await sides(() => lagging.findRun({ id: p5 }, childrenSelect));
      expect(lagRead.outcome).toEqual({ id: p5, childRuns: [{ id: c5 }] });
      expect(lagRead.primary).toEqual([`exists ${activeRunRecordKey(c6)}`]);
      for (const side of [client, replicaClient]) {
        expect(await side.sismember(activeRunChildrenEntryKey(p5), c6)).toBe(1);
      }

      // The cancel reads the columns of its own record it answers, and the children, on the primary.
      const cancelled = await sides(() =>
        lagging.cancelRun(
          p5,
          { error: { type: "STRING_ERROR", raw: "Canceled by user" } },
          { select: { id: true, childRuns: { select: { id: true } } } }
        )
      );
      expect(
        (cancelled.outcome as { childRuns: Array<{ id: string }> }).childRuns
          .map((row) => row.id)
          .sort()
      ).toEqual([c5, c6].sort());
      expect(cancelled.replica).toEqual([]);
      expect(
        cancelled.primary.filter((c) => !c.startsWith("evalsha") && !c.startsWith("eval")).sort()
      ).toEqual(
        [
          `hmget ${activeRunRecordKey(p5)} id`,
          `sscan ${activeRunChildrenEntryKey(p5)} 0 COUNT 100`,
          `hmget ${activeRunRecordKey(c5)} id parentTaskRunId`,
          `hmget ${activeRunRecordKey(c6)} id parentTaskRunId`,
        ].sort()
      );
    } finally {
      await replicaMonitor.stop();
      await replicaClient.quit();
      await replicaCluster.stop();
    }
  });

  // Catches: a relative read more than once, answered unprojected or with an `id` its sub-select
  // does not name, a relative not held answered "not held" under the default form or not named
  // under the error form, a refusal after a command, or a children read inside a unit.
  it("relations of spawned runs", async () => {
    const errorStore = new ActiveRunStore({ client, notHeldAnswer: "error" });
    const windowed = async (call: () => Promise<unknown>) => {
      const from = await monitor.mark();
      const outcome = await call().catch((error: unknown) => error);
      const to = await monitor.mark();
      return {
        outcome,
        calls: clientCalls(monitor.commands().slice(from, to)).map((c) =>
          [c.name, ...c.args].join(" ")
        ),
      };
    };
    const r = generation3RunId();
    const c = generation3RunId();
    const g = generation3RunId();
    await store.createRun(spannedInput(r, undefined, { depth: 0 }));
    await store.createRun(
      spannedInput(c, undefined, { parentTaskRunId: r, rootTaskRunId: r, depth: 1 })
    );
    await store.createRun(
      spannedInput(g, undefined, { parentTaskRunId: c, rootTaskRunId: r, depth: 2 })
    );
    const fieldsRead = (id: string, ...columns: string[]) =>
      `hmget ${activeRunRecordKey(id)} ${columns.join(" ")}`;
    const childrenScan = (id: string) => `sscan ${activeRunChildrenEntryKey(id)} 0 COUNT 100`;

    const included = (await store.findRun(
      { id: g },
      { include: { parentTaskRun: true, rootTaskRun: true } }
    )) as Record<string, unknown>;
    expect(included.parentTaskRun).toEqual(await store.findRun({ id: c }));
    expect(included.rootTaskRun).toEqual(await store.findRun({ id: r }));
    expect(included.id).toBe(g);

    const narrowed = await windowed(() =>
      store.findRun(
        { id: c },
        {
          select: {
            id: true,
            parentTaskRun: { select: { friendlyId: true } },
            rootTaskRun: { select: { friendlyId: true } },
            childRuns: { select: { id: true } },
          },
        }
      )
    );
    expect(narrowed.outcome).toEqual({
      id: c,
      parentTaskRun: { friendlyId: `run_${r}` },
      rootTaskRun: { friendlyId: `run_${r}` },
      childRuns: [{ id: g }],
    });
    expect(narrowed.calls[0]).toBe(fieldsRead(c, "id", "parentTaskRunId", "rootTaskRunId"));
    expect(narrowed.calls.slice(1).sort()).toEqual(
      [
        fieldsRead(r, "id", "friendlyId"),
        childrenScan(c),
        fieldsRead(g, "id", "parentTaskRunId"),
      ].sort()
    );
    const plain = await windowed(() =>
      store.findRun({ id: c }, { select: { id: true, parentTaskRunId: true } })
    );
    expect(plain.calls).toEqual([fieldsRead(c, "id", "parentTaskRunId")]);
    const rootParent = await windowed(() =>
      store.findRun({ id: r }, { select: { parentTaskRun: { select: { id: true } } } })
    );
    expect(rootParent).toEqual({
      outcome: { id: r, parentTaskRun: null },
      calls: [fieldsRead(r, "id", "parentTaskRunId")],
    });
    const rootChildren = await windowed(() =>
      store.findRun({ id: r }, { select: { childRuns: { select: { id: true } } } })
    );
    expect(rootChildren.outcome).toEqual({ id: r, childRuns: [{ id: c }] });
    expect(rootChildren.calls.filter((call) => call.startsWith("sscan"))).toEqual([
      childrenScan(r),
    ]);

    // Each distinct relative once: the root of both, the parent of one, and the parent of the other.
    const set = await windowed(() =>
      store.findRunsByIds([c, g], {
        select: {
          id: true,
          parentTaskRun: { select: { id: true, depth: true } },
          rootTaskRun: { select: { id: true } },
        },
      })
    );
    expect([...(set.outcome as Map<string, unknown>).entries()].sort()).toEqual(
      [
        [c, { id: c, parentTaskRun: { id: r, depth: 0 }, rootTaskRun: { id: r } }],
        [g, { id: g, parentTaskRun: { id: c, depth: 1 }, rootTaskRun: { id: r } }],
      ].sort()
    );
    expect(set.calls.sort()).toEqual(
      [
        fieldsRead(c, "id", "parentTaskRunId", "rootTaskRunId"),
        fieldsRead(g, "id", "parentTaskRunId", "rootTaskRunId"),
        fieldsRead(r, "id", "depth"),
        fieldsRead(c, "id", "depth"),
      ].sort()
    );

    // Refused, with no command after the run's record read; a key the store answers for no run is
    // refused before that read.
    const batched = generation3RunId();
    await store.createRun(spannedInput(batched, undefined, { batchId: `batch_${batched}` }));
    for (const [detail, id, select] of [
      ["select.childRuns.take", r, { childRuns: { select: { id: true }, take: 1 } }],
      ["select.childRuns.orderBy", r, { childRuns: { orderBy: { createdAt: "desc" } } }],
      ["select.childRuns.where", r, { childRuns: { where: { status: "PENDING" } } }],
      ["select.descendantRuns", r, { descendantRuns: true }],
      ["select.batch", batched, { batch: { select: { id: true } } }],
    ] as const) {
      const refused = await windowed(() => store.findRun({ id }, { select: select as never }));
      expect(refused.outcome, detail).toBeInstanceOf(ActiveRunStoreUnsupportedError);
      expect(refused.outcome, detail).toMatchObject({ operation: "findRun", detail });
      expect(refused.calls, detail).toEqual(
        detail === "select.descendantRuns"
          ? []
          : [detail === "select.batch" ? fieldsRead(id, "id", "batchId") : fieldsRead(id, "id")]
      );
    }
    const nested = await windowed(() =>
      store.findRun(
        { id: c },
        { select: { parentTaskRun: { select: { childRuns: { select: { id: true } } } } } }
      )
    );
    expect(nested.outcome).toBeInstanceOf(ActiveRunStoreUnsupportedError);
    expect(nested.outcome).toMatchObject({ detail: "select.childRuns" });

    // Inside a unit, a children read is refused before its SSCAN.
    await store.runInTransaction(c, async (unit) => {
      const inUnit = await windowed(() =>
        unit.findRun({ id: c }, { select: { childRuns: { select: { id: true } } } })
      );
      expect(inUnit.outcome).toBeInstanceOf(ActiveRunStoreUnsupportedError);
      expect(inUnit.outcome).toMatchObject({ detail: "inside a transaction unit" });
      expect(inUnit.calls.filter((call) => call.startsWith("sscan"))).toEqual([]);
      const parentInUnit = await windowed(() =>
        unit.findRun({ id: c }, { select: { parentTaskRun: { select: { id: true } } } })
      );
      expect(parentInUnit.outcome).toMatchObject({ detail: "inside a transaction unit" });
      expect(parentInUnit.calls.filter((call) => call.includes(activeRunRecordKey(r)))).toEqual([]);
    });

    // A read by parent judges the whole predicate: no child of the root has this status.
    expect(
      await store.findRun({ parentTaskRunId: r, status: "COMPLETED_SUCCESSFULLY" })
    ).toBeNull();
    expect((await store.findRun({ parentTaskRunId: r, status: "PENDING_VERSION" }))?.id).toBe(c);

    // A page of a set: only the page's rows have their relatives read.
    const [first] = [c, g].sort();
    const paged = await windowed(() =>
      store.findRuns({
        where: { id: { in: [c, g] } },
        orderBy: { id: "asc" },
        take: 1,
        select: { id: true, parentTaskRun: { select: { id: true } } },
      })
    );
    expect(paged.outcome).toEqual([{ id: first, parentTaskRun: { id: first === c ? r : c } }]);
    expect(paged.calls.sort()).toEqual(
      [
        fieldsRead(c, "id", "parentTaskRunId"),
        fieldsRead(g, "id", "parentTaskRunId"),
        fieldsRead(first === c ? r : c, "id"),
      ].sort()
    );

    // The parent moved out: null under the default form, "not held" naming it under the error form.
    await client.del(activeRunRecordKey(c));
    const parentSelect = { select: { id: true, parentTaskRun: { select: { id: true } } } };
    const withoutParent = { id: g, parentTaskRun: null };
    expect(await store.findRun({ id: g }, parentSelect)).toEqual(withoutParent);
    expect(await store.findRunOrThrow({ id: g }, parentSelect)).toEqual(withoutParent);
    for (const call of [
      () => errorStore.findRun({ id: g }, parentSelect),
      () => errorStore.findRunOrThrow({ id: g }, parentSelect),
    ]) {
      const thrown = await call().catch((error: unknown) => error);
      expect(thrown).toBeInstanceOf(ActiveRunNotHeldError);
      expect(thrown).toMatchObject({ runIds: [c], heldResult: withoutParent });
    }
    const unknown = generation3RunId();
    const setThrown = await errorStore
      .findRuns({ where: { id: { in: [g, unknown] } }, ...parentSelect })
      .catch((error: unknown) => error);
    expect(setThrown).toBeInstanceOf(ActiveRunNotHeldError);
    expect(setThrown).toMatchObject({ runIds: [unknown, c] });
    for (const s of [store, errorStore]) {
      expect(await s.findRuns({ where: { parentTaskRunId: c }, ...parentSelect })).toEqual([
        withoutParent,
      ]);
    }
    // A run not held that is also a relative not held is named once.
    const both = await errorStore
      .findRuns({ where: { id: { in: [g, c] } }, ...parentSelect })
      .catch((error: unknown) => error);
    expect(both).toMatchObject({ runIds: [c] });
    // A committed cancel never rejects for a relative not held, under the error form too.
    expect(
      await errorStore.cancelRun(
        g,
        { error: { type: "STRING_ERROR", raw: "Canceled by user" } },
        { select: { id: true, status: true, parentTaskRun: { select: { id: true } } } }
      )
    ).toEqual({ id: g, status: "CANCELED", parentTaskRun: null });
  });

  // Catches: an overlap for a changed, not final or pending run, or a lifetime on the wrong keys.
  it("the overlap", async () => {
    const replica = idleClient();
    const { resolve } = observedResolver(store);
    const options = {
      client,
      replicaClient: replica,
      resolveCompletedWaitpointsWithContext: resolve,
    };
    const s = new ActiveRunStore({ ...options, overlapTtlMs: 600_000 });
    const errorStore = new ActiveRunStore({ client, notHeldAnswer: "error" });
    const opCommands: MonitoredCommand[] = [];
    // One outflow operation, its commands recorded.
    const op = async <T>(call: () => Promise<T>) => {
      const from = await monitor.mark();
      const outcome = await call().catch((error: unknown) => error as T);
      const commands = (await commandsSince(monitor, from)).filter(
        (c) => !CONNECTION_COMMANDS.has(c.name)
      );
      opCommands.push(...commands);
      return { outcome, commands };
    };
    // The run: a child with its own span and parent span ids, a batch, an idempotency key and a
    // token, blocked on a waitpoint, with one completed-waitpoint cycle, then completed.
    const parent = generation3RunId();
    await store.createRun(spannedInput(parent, undefined, { depth: 0 }));
    const makeRun = async () => {
      const runId = generation3RunId();
      await s.createRun(
        buildActiveRunCreateInput(runId, {
          data: {
            spanId: `span_${runId}`,
            parentSpanId: `pspan_${runId}`,
            parentTaskRunId: parent,
            rootTaskRunId: parent,
            batchId: `batch_${runId}`,
            idempotencyKey: `key_${runId}`,
            idempotencyKeyExpiresAt: new Date("2026-03-02T12:00:00.000Z"),
          },
          snapshot: { id: `birth_${runId}`, createdAt: at(0) },
        })
      );
      await s.blockRunWithWaitpointEdges({
        runId,
        waitpointIds: [`wpb_${runId}`],
        projectId: `proj_${runId}`,
      });
      await s.createExecutionSnapshot(
        buildActiveRunSnapshotInput(runId, {
          id: `t1_${runId}`,
          createdAt: at(1),
          previousSnapshotId: `birth_${runId}`,
          completedWaitpoints: [{ id: `wpc_${runId}` }],
          resolveCompletedWaitpointRecords: async () => [waitpointRecord(`wpc_${runId}`)],
        })
      );
      await s.failRunPermanently(runId, failureOf("COMPLETED_WITH_ERRORS"), STATUS_SELECT);
      return runId;
    };
    const entryKeys = (runId: string) => [
      activeRunSpanEntryKey(`env_${runId}`, `span_${runId}`),
      activeRunParentSpanEntryKey(`pspan_${runId}`),
      activeRunChildrenEntryKey(parent),
      activeRunBatchMembersEntryKey(`env_${runId}`, `batch_${runId}`),
      activeRunWaitpointIndexKey(`wpb_${runId}`),
    ];
    const entriesNaming = async (runId: string) => {
      const [span, ...sets] = entryKeys(runId);
      return [
        (await client.get(span)) === runId,
        await client.sismember(sets[0], runId),
        await client.sismember(sets[1], runId),
        await client.sismember(sets[2], runId),
        (await client.zscore(sets[3], runId)) !== null,
      ];
    };
    const valueOf = async (key: string) => {
      const type = await client.type(key);
      if (type === "hash") return client.hgetall(key);
      if (type === "string") return client.get(key);
      if (type === "set") return (await client.smembers(key)).sort();
      if (type === "zset") return client.zrange(key, 0, -1, "WITHSCORES");
      return type;
    };
    // Every key of the run's slot with its lifetime, the pending change, the mark and its entries.
    const slotState = async (runId: string) => {
      const keys = [
        ...activeRunLifetimeKeys(runId, await cycleCount(client, runId)),
        pendingChangeKey(runId),
        outflowMarkKey(runId),
      ];
      const state: Array<[string, unknown, number]> = [];
      for (const key of keys) state.push([key, await valueOf(key), await client.pttl(key)]);
      return {
        state,
        pendingIndex: await client.zscore(pendingChangeIndexKeyForRun(runId), runId),
        entries: await outflowEntries(client, runId),
      };
    };
    const lifetimes = async (runId: string) =>
      Promise.all(
        activeRunLifetimeKeys(runId, await cycleCount(client, runId)).map((key) => client.pttl(key))
      );
    const sequenceOf = async (runId: string) =>
      BigInt((await client.get(activeRunChangeSequenceKey(runId)))!);
    const plantPendingChange = (runId: string) =>
      client.hset(pendingChangeKey(runId), "changeSequence", "1");
    // The overlap's keys: the write keys, then the run's unsettled set.
    const overlapKeys = (runId: string) => [
      ...activeRunWriteKeys(runId),
      activeRunUnsettledRunsKeyForRun(runId),
    ];
    // A refused request: the answer, nothing changed, no lifetime, one script on the write keys.
    const expectRefused = async (
      runId: string,
      changeSequence: bigint,
      entryId: string,
      kind: string,
      label: string
    ) => {
      const before = await slotState(runId);
      const { outcome, commands } = await op(() =>
        s.startOverlap({ runId, changeSequence, entryId })
      );
      expect(outcome, label).toEqual({ kind });
      expect(await slotState(runId), label).toEqual(before);
      expect(commands.filter(setsLifetime), label).toEqual([]);
      expect(
        clientCalls(commands).map((c) => [isScript(c), keysOf(c)]),
        label
      ).toEqual([[true, overlapKeys(runId)]]);
    };

    const runId = await makeRun();
    expect(await cycleCount(client, runId)).toBe(1);
    for (const key of activeRunLifetimeKeys(runId, 1))
      expect(await client.exists(key), key).toBe(1);
    expect(await entriesNaming(runId)).toEqual([true, 1, 1, 1, true]);
    expect(new Set(await lifetimes(runId))).toEqual(new Set([-1]));
    let entryId = await expectListed(client, runId, "completed");
    await consumedPendingChange(client, runId);
    const sequence = await sequenceOf(runId);

    // Another sequence, with and without a pending change; a pending change at the sequence.
    await expectRefused(runId, sequence - 1n, entryId, "changed", "an older sequence");
    await plantPendingChange(runId);
    await expectRefused(runId, sequence - 1n, entryId, "changed", "an older sequence, pending");
    await expectRefused(runId, sequence, entryId, "pending", "a pending change");
    await consumedPendingChange(client, runId);

    // The read, and the removal of the entries in other slots.
    const read = await op(() => s.readRunsForOutflow([runId, generation3RunId(), runId]));
    const reads = read.outcome as Map<string, unknown>;
    expect(reads.size).toBe(2);
    expect(reads.get(runId)).toEqual({
      kind: "held",
      run: await s.findRunOnPrimary({ id: runId }),
      changeSequence: sequence,
    });
    expect([...reads.values()].filter((r) => (r as { kind: string }).kind === "notHeld")).toEqual([
      { kind: "notHeld" },
    ]);
    const slotBefore = await slotState(runId);
    for (const label of ["removed", "removed again"]) {
      expect((await op(() => s.removeEntries(runId))).outcome, label).toEqual({ kind: "removed" });
      expect(await entriesNaming(runId), label).toEqual([false, 0, 0, 0, false]);
      expect(await slotState(runId), label).toEqual(slotBefore);
    }
    const unknownRemoval = await op(() => s.removeEntries(generation3RunId()));
    expect(unknownRemoval.outcome).toEqual({ kind: "notHeld" });
    expect(unknownRemoval.commands.map((c) => c.name)).toEqual(["hgetall"]);
    // No command reached the replica client: it never connected.
    expect(replica.status).toBe("wait");

    // Started, then repeated. A member of another run keeps the partition's pending index in place.
    const lifetimeKeys = activeRunLifetimeKeys(runId, 1);
    await client.zadd(pendingChangeIndexKeyForRun(runId), 0, `other_${runId}`);
    const started = await op(() => s.startOverlap({ runId, changeSequence: sequence, entryId }));
    expect(started.outcome).toEqual({ kind: "started" });
    expect(clientCalls(started.commands).map((c) => [isScript(c), keysOf(c)])).toEqual([
      [true, overlapKeys(runId)],
    ]);
    const pexpired = started.commands.filter((c) => c.script && c.name === "pexpire");
    expect(pexpired.map((c) => c.args)).toEqual(lifetimeKeys.map((key) => [key, "600000"]));
    for (const pttl of await lifetimes(runId)) {
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(600_000);
    }
    await expectUnlisted(client, runId, "started");
    for (const key of [
      pendingChangeIndexKeyForRun(runId),
      outflowStreamKeyForRun(runId),
      activeRunUnsettledStreamKeyForRun(runId),
    ]) {
      expect(await client.pttl(key), key).toBe(-1);
    }
    expect(await sequenceOf(runId)).toBe(sequence);
    await client.zrem(pendingChangeIndexKeyForRun(runId), `other_${runId}`);
    expect(await client.exists(pendingChangeKey(runId))).toBe(0);
    expect(
      (await op(() => s.startOverlap({ runId, changeSequence: sequence, entryId }))).outcome
    ).toEqual({
      kind: "started",
    });

    // Each change during the overlap cancels it in its own script and lists the run again.
    const second = await makeRun();
    await consumedPendingChange(client, second);
    const secondEntry = await expectListed(client, second, "second completed");
    // The metadata version, read before each measured write.
    let version = 0;
    const writes: Array<[string, string, () => Promise<unknown>]> = [
      [
        "pushTags",
        runId,
        () => s.pushTags(runId, ["late"], { runtimeEnvironmentId: `env_${runId}` }),
      ],
      [
        "updateMetadata",
        runId,
        () =>
          s.updateMetadata(
            runId,
            { metadata: '{"a":1}', metadataVersion: { increment: 1 }, updatedAt: new Date() },
            {}
          ),
      ],
      [
        "updateMetadata with the version",
        runId,
        () =>
          s.updateMetadata(
            runId,
            { metadata: '{"b":2}', metadataVersion: { increment: 1 }, updatedAt: new Date() },
            { expectedMetadataVersion: version }
          ),
      ],
      [
        "clearIdempotencyKey by id",
        runId,
        () => s.clearIdempotencyKey({ byId: { runId, idempotencyKey: `key_${runId}` } }),
      ],
      ["recordBulkActionMembership", runId, () => s.recordBulkActionMembership(runId, "bulk_1")],
      [
        "clearIdempotencyKey by public ids",
        second,
        () => s.clearIdempotencyKey({ byFriendlyIds: [`run_${second}`] }),
      ],
    ];
    const entryOf = new Map([
      [runId, entryId],
      [second, secondEntry],
    ]);
    let persisted: string[] | undefined;
    for (const [label, target, write] of writes) {
      await consumedPendingChange(client, target);
      const at = await sequenceOf(target);
      expect(
        await s.startOverlap({ runId: target, changeSequence: at, entryId: entryOf.get(target)! }),
        label
      ).toEqual({ kind: "started" });
      expect(Math.min(...(await lifetimes(target))), label).toBeGreaterThan(0);
      version = (await s.findRunOnPrimary({ id: target }))!.metadataVersion;
      const from = await monitor.mark();
      await write();
      const commands = await commandsSince(monitor, from);
      expect(
        clientCalls(commands).map((c) => [isScript(c), keysOf(c)]),
        label
      ).toEqual([[true, activeRunWriteKeys(target)]]);
      persisted ??= commands.filter((c) => c.script && c.name === "persist").map((c) => c.args[0]);
      expect(new Set(await lifetimes(target)), label).toEqual(new Set([-1]));
      expect(await sequenceOf(target), label).toBe(at + 1n);
      expect(await client.exists(pendingChangeKey(target)), label).toBe(1);
      entryOf.set(target, await expectListed(client, target, label));
    }
    expect(persisted).toEqual(lifetimeKeys);
    entryId = entryOf.get(runId)!;

    // A run no longer final, in each status the store does not treat as final, answers `changed` at
    // its current sequence, pending change or not.
    const notFinal = Object.values(TaskRunStatus).filter(
      (status) => !ACTIVE_RUN_FINAL_STATUSES.includes(status)
    );
    expect(notFinal).toContain("EXECUTING");
    for (const status of notFinal) {
      await s.failRunPermanently(runId, failureOf(status), STATUS_SELECT);
      await expectUnlisted(client, runId, status);
      await consumedPendingChange(client, runId);
      await expectRefused(runId, await sequenceOf(runId), entryId, "changed", status);
      await plantPendingChange(runId);
      await expectRefused(runId, await sequenceOf(runId), entryId, "changed", `${status}, pending`);
    }
    // A run not held: its planted mark and entry are cleared.
    const unknown = generation3RunId();
    const planted = (await client.xadd(
      outflowStreamKeyForRun(unknown),
      "*",
      "runId",
      unknown,
      "organizationId",
      `org_${unknown}`
    ))!;
    await client.set(outflowMarkKey(unknown), planted);
    expect(
      (await op(() => s.startOverlap({ runId: unknown, changeSequence: 1n, entryId: planted })))
        .outcome
    ).toEqual({ kind: "notHeld" });
    await expectUnlisted(client, unknown, "not held");

    // After expiry no key of the run is left and every operation answers "not held".
    const expiring = new ActiveRunStore({ ...options, overlapTtlMs: 300 });
    await s.failRunPermanently(runId, failureOf("COMPLETED_WITH_ERRORS"), STATUS_SELECT);
    await consumedPendingChange(client, runId);
    const finalEntry = await expectListed(client, runId, "final again");
    const finalSequence = await sequenceOf(runId);
    const expiry = await op(() =>
      expiring.startOverlap({ runId, changeSequence: finalSequence, entryId: finalEntry })
    );
    expect(expiry.outcome).toEqual({ kind: "started" });
    const token = `ott_${runId}`;
    const namedKeys = async (pattern: string) => {
      const found: string[] = [];
      for (const node of client.nodes("master")) found.push(...(await node.keys(pattern)));
      return found;
    };
    const deadline = Date.now() + 5_000;
    for (;;) {
      const left = [
        ...(await Promise.all(lifetimeKeys.map((key) => client.exists(key)))).filter((n) => n),
        ...(await namedKeys(`*${runId}*`)),
      ];
      if (left.length === 0 && (await client.exists(pendingChangeKey(runId))) === 0) break;
      if (Date.now() > deadline) throw new Error(`keys left after expiry: ${left.join(", ")}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(await namedKeys(`*${token}*`)).toEqual([]);
    expect(await store.findRun({ id: runId })).toBeNull();
    for (const call of [
      () => store.findRunOrThrow({ id: runId }),
      () => errorStore.findRun({ id: runId }),
      () => store.pushTags(runId, ["after"], { runtimeEnvironmentId: `env_${runId}` }),
    ]) {
      expect(await call().catch((e: unknown) => e)).toBeInstanceOf(ActiveRunNotHeldError);
    }
    expect(await store.findLatestExecutionSnapshot(runId).catch((e: unknown) => e)).toBeInstanceOf(
      SnapshotStateExpiredError
    );
    expect((await s.readRunsForOutflow([runId])).get(runId)).toEqual({ kind: "notHeld" });
    expect(await s.removeEntries(runId)).toEqual({ kind: "notHeld" });
    expect(await s.startOverlap({ runId, changeSequence: sequence, entryId })).toEqual({
      kind: "notHeld",
    });

    // No command of the outflow operations names the token.
    expect(opCommands.length).toBeGreaterThan(0);
    expect(opCommands.filter((c) => c.args.some((arg) => arg.includes(token)))).toEqual([]);

    // No lifetime configured, and a readiness hook that rejects: nothing is sent.
    const hookError = new Error("not ready");
    const refusing = new ActiveRunStore({
      client,
      overlapTtlMs: 600_000,
      beforeCommand: async () => {
        throw hookError;
      },
    });
    const refusals: Array<[() => Promise<unknown>, (thrown: unknown) => void]> = [
      [
        () => store.startOverlap({ runId: second, changeSequence: 1n, entryId }),
        (thrown) => {
          expect(thrown).toBeInstanceOf(ActiveRunStoreUnsupportedError);
          expect(thrown).toMatchObject({ operation: "startOverlap", detail: "overlapTtlMs" });
        },
      ],
      [
        () => refusing.readRunsForOutflow([second]),
        (thrown) => {
          expect(thrown).toBeInstanceOf(SnapshotReadUnavailableError);
          expect((thrown as { cause?: unknown }).cause).toBe(hookError);
        },
      ],
      [
        () => refusing.removeEntries(second),
        (thrown) => {
          expect(thrown).toBeInstanceOf(SnapshotReadUnavailableError);
          expect((thrown as { cause?: unknown }).cause).toBe(hookError);
        },
      ],
      [
        () => refusing.startOverlap({ runId: second, changeSequence: 1n, entryId }),
        (thrown) => {
          expect(thrown).toBeInstanceOf(SnapshotWriteUnavailableError);
          expect(thrown).toMatchObject({ phase: "transaction" });
          expect((thrown as { cause?: unknown }).cause).toBe(hookError);
        },
      ],
    ];
    for (const [call, check] of refusals) {
      const { outcome, commands } = await op(call);
      check(outcome);
      expect(commands).toEqual([]);
    }

    // A readiness hook that refuses writes only: the removal reads the record and the unsettled set,
    // then sends no delete.
    const writeRefusing = new ActiveRunStore({
      client,
      overlapTtlMs: 600_000,
      beforeCommand: async (kind) => {
        if (kind === "write") throw hookError;
      },
    });
    expect(await entriesNaming(second)).toEqual([true, 1, 1, 1, true]);
    const refusedRemoval = await op(() => writeRefusing.removeEntries(second));
    expect(refusedRemoval.outcome).toBeInstanceOf(SnapshotWriteUnavailableError);
    expect(refusedRemoval.outcome).toMatchObject({ phase: "transaction", cause: hookError });
    expect(refusedRemoval.commands.map((c) => c.name)).toEqual(["hgetall", "sismember"]);
    expect(await entriesNaming(second)).toEqual([true, 1, 1, 1, true]);
    replica.disconnect();
  });

  // Catches: an overlap started while the run's create or the repair reader may still write its
  // entries in other slots, which then name a run that expires and never get a lifetime.
  // Catches: entries the repair reader writes after the outflow removed them, left with no lifetime
  // once the overlap starts.
  it("the outflow removes no entry of a run not yet settled", async () => {
    const s = new ActiveRunStore({ client, overlapTtlMs: 600_000 });
    const runId = generation3RunId();
    const spanKey = activeRunSpanEntryKey(`env_${runId}`, `span_${runId}`);
    const batchKey = activeRunBatchMembersEntryKey(`env_${runId}`, `batch_${runId}`);
    const entriesNaming = async () => [
      await client.get(spanKey),
      await client.sismember(batchKey, runId),
    ];
    const lifetimes = () =>
      Promise.all(
        [activeRunRecordKey(runId), activeRunChangeSequenceKey(runId)].map((key) =>
          client.pttl(key)
        )
      );
    const unsettledSet = () => client.sismember(activeRunUnsettledRunsKeyForRun(runId), runId);
    // SADD on a string answers WRONGTYPE: the create of a run born final writes its span entry, leaves
    // its batch entry to the repair reader, and the run stays unsettled.
    await client.set(batchKey, "planted");
    await s.createFailedRun(
      buildActiveRunFailedInput(runId, { data: { batchId: `batch_${runId}` } })
    );
    expect(await unsettledEntries(client, runId)).toHaveLength(1);
    await client.del(batchKey);
    expect(await entriesNaming()).toEqual([runId, 0]);
    const entryId = await expectListed(client, runId, "born final");
    await consumedPendingChange(client, runId);
    const sequence = BigInt((await client.get(activeRunChangeSequenceKey(runId)))!);

    // The outflow asks to remove the entries: nothing is removed. The overlap is refused.
    expect(await s.removeEntries(runId)).toEqual({ kind: "unsettled" });
    expect(await entriesNaming()).toEqual([runId, 0]);
    expect(await s.startOverlap({ runId, changeSequence: sequence, entryId })).toEqual({
      kind: "changed",
    });
    expect(await lifetimes()).toEqual([-1, -1]);
    expect(await expectListed(client, runId, "refused")).toBe(entryId);

    // The repair reader writes the entries and settles the run.
    const sweeper = new ActiveRunRepairSweeper({
      client,
      owner: `overlap_${runId}`,
      leaseTtlMs: 30_000,
      minIdleMs: 0,
    });
    try {
      const tick = await sweeper.tick();
      expect(tick.outcomes.filter((o) => o.runId === runId)).toEqual([{ kind: "repaired", runId }]);
    } finally {
      await sweeper.stop();
    }
    expect(await entriesNaming()).toEqual([runId, 1]);
    expect(await unsettledEntries(client, runId)).toEqual([]);
    expect(await unsettledSet()).toBe(0);

    // The outflow copies again: the entries are removed and the overlap starts with none left.
    expect(await s.removeEntries(runId)).toEqual({ kind: "removed" });
    expect(await s.startOverlap({ runId, changeSequence: sequence, entryId })).toEqual({
      kind: "started",
    });
    expect(await entriesNaming()).toEqual([null, 0]);
    for (const pttl of await lifetimes()) expect(pttl).toBeGreaterThan(0);
    await expectUnlisted(client, runId, "started");
  });

  // A promise the test settles: `opened` resolves once `open()` is called.
  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
  }

  // The cluster client, calling through to it, except that the first command `picks` is held before
  // it is sent: `held` resolves then, and the command is sent once `release()` is called. `picks`
  // is given every argument of the command, so a command is picked by the keys it names, whatever
  // its method or script. `picked()` counts the commands picked, the held one included.
  function holding(picks: (args: unknown[]) => boolean) {
    const held = gate();
    const released = gate();
    let picked = 0;
    const holder = new Proxy(client, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (!picks(args.flat())) return value.apply(target, args);
          if (++picked > 1) return value.apply(target, args);
          held.open();
          return released.opened.then(() => value.apply(target, args));
        };
      },
    });
    return { client: holder, held: held.opened, release: released.open, picked: () => picked };
  }

  // The outflow's half for a final run, as the pass drives it: read, remove, then the overlap only
  // once the entries are removed. The archive copy writes no key of the run and is left out.
  async function outflowOf(s: ActiveRunStore, runId: string) {
    const read = (await s.readRunsForOutflow([runId])).get(runId);
    expect(read?.kind).toBe("held");
    const changeSequence = (read as { changeSequence: bigint }).changeSequence;
    const entryId = (await outflowEntries(client, runId))[0][0];
    const removal = await s.removeEntries(runId);
    const overlap =
      removal.kind === "removed"
        ? await s.startOverlap({ runId, changeSequence, entryId })
        : undefined;
    return { removal, overlap };
  }

  // Catches: a repair reader that writes the entries of a fresh stream entry whose create has not
  // settled, so they land after the create settled and the outflow removed them and started the
  // overlap, and name an expiring run with no lifetime of their own.
  it("the repair reader leaves a run whose create is still settling", async () => {
    const s = new ActiveRunStore({ client, overlapTtlMs: 600_000 });
    const runId = generation3RunId();
    const spanKey = activeRunSpanEntryKey(`env_${runId}`, `span_${runId}`);
    const batchKey = activeRunBatchMembersEntryKey(`env_${runId}`, `batch_${runId}`);
    const recordKey = activeRunRecordKey(runId);
    const unsettledSetKey = activeRunUnsettledRunsKeyForRun(runId);
    // The create holds its settle until released: its first command that names the run's unsettled
    // set but not its record (the create's own script names both, and its entry writes neither).
    const settle = holding((args) => args.includes(unsettledSetKey) && !args.includes(recordKey));
    const creator = new ActiveRunStore({ client: settle.client, overlapTtlMs: 600_000 });
    // The reader holds its first command that names the run's record until released.
    const read = holding((args) => args.includes(recordKey));
    const sweeper = new ActiveRunRepairSweeper({
      client: read.client,
      owner: `settling_${runId}`,
      leaseTtlMs: 120_000,
    });
    try {
      const created = creator.createFailedRun(
        buildActiveRunFailedInput(runId, { data: { batchId: `batch_${runId}` } })
      );
      await settle.held;
      // The tick delivers the run's stream entry while its create is between its entries and its
      // settle: either the reader holds a command on the record, or the tick ends.
      const ticking = sweeper.tick();
      await Promise.race([read.held, ticking]);
      settle.release();
      await created;
      await consumedPendingChange(client, runId);
      const { removal, overlap } = await outflowOf(s, runId);
      read.release();
      const tick = await ticking;

      expect(await client.get(spanKey)).toBeNull();
      expect(await client.sismember(batchKey, runId)).toBe(0);
      expect(read.picked()).toBe(0);
      expect(tick.outcomes.filter((o) => o.runId === runId)).toEqual([]);
      expect(removal).toEqual({ kind: "removed" });
      expect(overlap).toEqual({ kind: "started" });
      expect(await client.pttl(recordKey)).toBeGreaterThan(0);
    } finally {
      settle.release();
      read.release();
      await sweeper.stop();
    }
  });

  // Catches: a repair reader that settles a fresh stream entry while its create's own entry write
  // is still in flight, so the outflow removes the entries and starts the overlap before that write
  // lands, with no lifetime.
  it("the repair reader leaves a run whose create is still writing its entries", async () => {
    const s = new ActiveRunStore({ client, overlapTtlMs: 600_000 });
    const runId = generation3RunId();
    const spanKey = activeRunSpanEntryKey(`env_${runId}`, `span_${runId}`);
    // The create holds its first command that names the span entry, before it is sent, until released.
    const write = holding((args) => args.includes(spanKey));
    const creator = new ActiveRunStore({ client: write.client, overlapTtlMs: 600_000 });
    const sweeper = new ActiveRunRepairSweeper({
      client,
      owner: `writing_${runId}`,
      leaseTtlMs: 120_000,
    });
    try {
      const created = creator.createFailedRun(
        buildActiveRunFailedInput(runId, { data: { batchId: `batch_${runId}` } })
      );
      await write.held;
      const tick = await sweeper.tick();
      const member = await client.sismember(activeRunUnsettledRunsKeyForRun(runId), runId);
      await consumedPendingChange(client, runId);
      const early = await outflowOf(s, runId);
      write.release();
      await created;
      // Once the create settled, the outflow removes the entries and starts the overlap.
      const later = early.removal.kind === "unsettled" ? await outflowOf(s, runId) : early;

      expect(await client.get(spanKey)).toBeNull();
      expect(tick.outcomes.filter((o) => o.runId === runId)).toEqual([]);
      expect(member).toBe(1);
      expect(early.removal).toEqual({ kind: "unsettled" });
      expect(later).toEqual({ removal: { kind: "removed" }, overlap: { kind: "started" } });
      expect(await client.pttl(activeRunRecordKey(runId))).toBeGreaterThan(0);
    } finally {
      write.release();
      await sweeper.stop();
    }
  });

  // Catches: a stream entry left unrepaired because the reader delivered it fresh and never repairs
  // it once it is idle, or one repaired before it is idle past minIdleMs.
  it("the repair reader repairs a run once its stream entry is idle", async () => {
    const s = new ActiveRunStore({ client, overlapTtlMs: 600_000 });
    const runId = generation3RunId();
    const batchKey = activeRunBatchMembersEntryKey(`env_${runId}`, `batch_${runId}`);
    // SADD on a string answers WRONGTYPE: the create leaves its batch entry to the reader.
    await client.set(batchKey, "planted");
    await s.createFailedRun(
      buildActiveRunFailedInput(runId, { data: { batchId: `batch_${runId}` } })
    );
    await client.del(batchKey);
    const minIdleMs = 1_000;
    const sweeper = new ActiveRunRepairSweeper({
      client,
      owner: `idle_${runId}`,
      leaseTtlMs: 120_000,
      minIdleMs,
    });
    try {
      const first = await sweeper.tick();
      expect(first.outcomes.filter((o) => o.runId === runId)).toEqual([]);
      expect(await client.sismember(batchKey, runId)).toBe(0);
      expect(await s.removeEntries(runId)).toEqual({ kind: "unsettled" });
      await new Promise((resolve) => setTimeout(resolve, minIdleMs + 100));
      const second = await sweeper.tick();
      expect(second.outcomes.filter((o) => o.runId === runId)).toEqual([
        { kind: "repaired", runId },
      ]);
      expect(await client.sismember(batchKey, runId)).toBe(1);
      expect(await unsettledEntries(client, runId)).toEqual([]);
    } finally {
      await sweeper.stop();
    }
  });

  // Catches: a settled run refused the overlap while its partition holds many other unsettled runs,
  // or a run refused only up to some number of other unsettled runs.
  it("the overlap waits only for the run's own entries", async () => {
    const s = new ActiveRunStore({ client, overlapTtlMs: 600_000 });
    const runId = generation3RunId();
    await s.createFailedRun(buildActiveRunFailedInput(runId));
    expect(await unsettledEntries(client, runId)).toEqual([]);
    const entryId = await expectListed(client, runId, "born final");
    await consumedPendingChange(client, runId);
    const sequence = BigInt((await client.get(activeRunChangeSequenceKey(runId)))!);
    expect(await s.removeEntries(runId)).toEqual({ kind: "removed" });

    // More than a hundred other runs of the partition are unsettled, listed as a create lists them.
    const streamKey = activeRunUnsettledStreamKeyForRun(runId);
    const setKey = activeRunUnsettledRunsKeyForRun(runId);
    const list = async (id: string) => {
      await client.sadd(setKey, id);
      return (await client.xadd(streamKey, "*", "runId", id))!;
    };
    const others = Array.from({ length: 101 }, (_, i) => `other_${i}_${runId}`);
    const otherEntries: string[] = [];
    for (const other of others) otherEntries.push(await list(other));
    try {
      // The run is settled while the others stay unsettled: started.
      expect(await s.startOverlap({ runId, changeSequence: sequence, entryId })).toEqual({
        kind: "started",
      });
      await expectUnlisted(client, runId, "started");

      // The run itself listed among them, after the others: refused, and nothing is removed.
      const own = await list(runId);
      expect(await s.startOverlap({ runId, changeSequence: sequence, entryId })).toEqual({
        kind: "changed",
      });
      expect(await s.removeEntries(runId)).toEqual({ kind: "unsettled" });
      await client.xdel(streamKey, own);
      await client.srem(setKey, runId);
      expect(await client.scard(setKey)).toBeGreaterThanOrEqual(101);
      expect(await s.startOverlap({ runId, changeSequence: sequence, entryId })).toEqual({
        kind: "started",
      });
    } finally {
      await client.xdel(streamKey, ...otherEntries);
      await client.srem(setKey, ...others);
    }
  });

  // Catches: a parent, root, child or batch member read whole (HGETALL, payload and output
  // included) though the read's `select` needs only a few of its columns.
  it("relatives and set entries read only the columns their projection needs", async () => {
    const recordReads = async (call: () => Promise<unknown>, ids: string[]) => {
      const keys = new Map(ids.map((id) => [activeRunRecordKey(id), id]));
      const from = await monitor.mark();
      const outcome = await call();
      const calls = clientCalls(await commandsSince(monitor, from))
        .filter((c) => keys.has(c.args[0]))
        .map((c) => [c.name, keys.get(c.args[0]), ...c.args.slice(1)].join(" "))
        .sort();
      return { outcome, calls };
    };
    const payload = JSON.stringify({ large: "x".repeat(64 * 1024) });
    const parent = generation3RunId();
    const first = generation3RunId();
    const second = generation3RunId();
    const environmentId = `env_${parent}`;
    const batchId = `batch_${parent}`;
    await store.createRun(spannedInput(parent, undefined, { depth: 0, payload }));
    for (const [child, seconds] of [
      [first, 2],
      [second, 1],
    ] as const) {
      await store.createRun(
        spannedInput(child, `span_${parent}`, {
          parentTaskRunId: parent,
          rootTaskRunId: parent,
          depth: 1,
          payload,
          batchId,
          runtimeEnvironmentId: environmentId,
          createdAt: at(seconds),
        })
      );
    }
    const whole = new Map<string, Record<string, unknown>>();
    for (const id of [parent, first, second]) {
      whole.set(id, (await store.findRun({ id })) as Record<string, unknown>);
    }
    const pick = (id: string, columns: string[]) =>
      Object.fromEntries(columns.map((column) => [column, whole.get(id)?.[column]]));
    const children = [first, second];

    // A parent that is also the root: read once, for the columns of both sub-projections.
    const relatives = await recordReads(
      () =>
        store.findRun(
          { id: first },
          {
            select: {
              id: true,
              parentTaskRun: { select: { friendlyId: true } },
              rootTaskRun: { select: { status: true } },
            },
          }
        ),
      [parent]
    );
    expect(relatives).toEqual({
      outcome: {
        id: first,
        parentTaskRun: pick(parent, ["friendlyId"]),
        rootTaskRun: pick(parent, ["status"]),
      },
      calls: [`hmget ${parent} id friendlyId status`],
    });

    // The children of the engine's cancel select, and a read by parent with an order.
    const childRuns = await recordReads(
      () => store.findRun({ id: parent }, { select: { childRuns: { select: { id: true } } } }),
      children
    );
    expect((childRuns.outcome as { childRuns: unknown[] }).childRuns).toEqual(
      expect.arrayContaining([{ id: first }, { id: second }])
    );
    expect(childRuns.calls).toEqual(children.map((id) => `hmget ${id} id parentTaskRunId`).sort());
    const byParent = await recordReads(
      () =>
        store.findRuns({
          where: { parentTaskRunId: parent },
          select: { id: true, status: true },
          orderBy: { createdAt: "asc" },
        }),
      children
    );
    expect(byParent).toEqual({
      outcome: [second, first].map((id) => pick(id, ["id", "status"])),
      calls: children.map((id) => `hmget ${id} id status parentTaskRunId createdAt`).sort(),
    });
    const oneByParent = await recordReads(
      () => store.findRun({ parentTaskRunId: parent }, { select: { id: true } }),
      children
    );
    expect(children.map((id) => ({ id }))).toContainEqual(oneByParent.outcome);
    expect(oneByParent.calls).toEqual(
      children.map((id) => `hmget ${id} id parentTaskRunId`).sort()
    );

    // The batch members, as the batch results read them, and the parent span entry.
    const members = await recordReads(
      () =>
        store.findRuns({
          where: { batchId, runtimeEnvironmentId: environmentId },
          select: { id: true, friendlyId: true },
        }),
      children
    );
    expect(members.outcome).toEqual(
      expect.arrayContaining(children.map((id) => pick(id, ["id", "friendlyId"])))
    );
    expect(members.calls).toEqual(
      children.map((id) => `hmget ${id} id friendlyId batchId runtimeEnvironmentId`).sort()
    );
    const bySpan = await recordReads(
      () => store.findRuns({ where: { parentSpanId: `span_${parent}` }, select: { id: true } }),
      children
    );
    expect(bySpan.outcome).toEqual(expect.arrayContaining(children.map((id) => ({ id }))));
    expect(bySpan.calls).toEqual(children.map((id) => `hmget ${id} id parentSpanId`).sort());

    // With no `select`, or a relation named `true` or by `include`, the whole record, as before.
    const included = await recordReads(
      () => store.findRun({ id: first }, { include: { parentTaskRun: true } }),
      [parent]
    );
    expect((included.outcome as { parentTaskRun: unknown }).parentTaskRun).toEqual(
      whole.get(parent)
    );
    expect(included.calls).toEqual([`hgetall ${parent}`]);
    const wholeChildren = await recordReads(
      () => store.findRuns({ where: { parentTaskRunId: parent } }),
      children
    );
    expect(wholeChildren.outcome).toEqual(
      expect.arrayContaining(children.map((id) => whole.get(id)))
    );
    expect(wholeChildren.calls).toEqual(children.map((id) => `hgetall ${id}`).sort());
  });

  // Catches: an attempt or status write whose projection names a parent, a root or a batch its run
  // has, which the write does not answer, refused only after it committed.
  it("a write naming a relation its run has commits nothing", async () => {
    const parent = generation3RunId();
    await store.createRun(birthInput(parent));
    const child = generation3RunId();
    await createdAndLocked(store, child, {
      parentTaskRunId: parent,
      rootTaskRunId: parent,
      depth: 1,
      batchId: `batch_${child}`,
    });
    const writes: Array<[string, (select: Prisma.TaskRunSelect) => Promise<unknown>]> = [
      ["startAttempt", (select) => store.startAttempt(child, FIRST_ATTEMPT, { select })],
      [
        "recordRetryOutcome",
        (select) =>
          store.recordRetryOutcome(child, { usageDurationMs: 1, costInCents: 1 }, { select }),
      ],
      [
        "completeAttemptSuccess",
        (select) => store.completeAttemptSuccess(child, completionOf(child), { select }),
      ],
      [
        "failRunPermanently",
        (select) => store.failRunPermanently(child, failureOf("CRASHED"), { select }),
      ],
      [
        "suspendForCheckpoint",
        (select) =>
          store.suspendForCheckpoint(child, {
            include: Object.fromEntries(
              Object.keys(select)
                .filter((key) => key !== "id")
                .map((key) => [key, true])
            ),
          }),
      ],
      ["resumeFromCheckpoint", (select) => store.resumeFromCheckpoint(child, { select })],
    ];
    for (const relation of ["parentTaskRun", "rootTaskRun", "batch"]) {
      for (const [operation, write] of writes) {
        const label = `${operation} naming ${relation}`;
        const before = await runState(client, child);
        const outcome = await write({ id: true, [relation]: { select: { id: true } } }).catch(
          (error: unknown) => error
        );
        expect(outcome, label).toBeInstanceOf(ActiveRunStoreUnsupportedError);
        const kind = operation === "suspendForCheckpoint" ? "include" : "select";
        expect(outcome, label).toMatchObject({ operation, detail: `${kind}.${relation}` });
        expect(await runState(client, child), label).toEqual(before);
      }
    }
  });

  // Catches: a cancel that commits before its relations are read or its projection is checked, so
  // a children read that fails, or a refused projection, rejects a cancel that took effect, and the
  // engine's retry adds the attempt's usage again.
  it("a cancel that cannot answer commits nothing", async () => {
    const parent = generation3RunId();
    const child = generation3RunId();
    await store.createRun(spannedInput(parent, undefined, { depth: 0 }));
    await store.createRun(
      spannedInput(child, undefined, { parentTaskRunId: parent, rootTaskRunId: parent, depth: 1 })
    );
    const cancelData = {
      error: { type: "STRING_ERROR" as const, raw: "Canceled by user" },
      usageDurationMs: 1_500,
      costInCents: 3,
    };
    // A projection this store refuses, by the children read and by the projection.
    for (const [detail, select] of [
      ["select.childRuns.take", { id: true, childRuns: { select: { id: true }, take: 1 } }],
      ["select.descendantRuns", { id: true, descendantRuns: true }],
    ] as const) {
      const before = await runState(client, parent);
      const refused = await store
        .cancelRun(parent, cancelData, { select: select as never })
        .catch((error: unknown) => error);
      expect(refused, detail).toBeInstanceOf(ActiveRunStoreUnsupportedError);
      expect(refused, detail).toMatchObject({ operation: "cancelRun", detail });
      expect(await runState(client, parent), detail).toEqual(before);
    }

    // A user denied SSCAN on every node: the children read fails as a refused command does.
    const username = `cancel_no_sscan_${parent}`;
    const masters = client.nodes("master");
    const grant = (rule: string) =>
      Promise.all(masters.map((node) => node.call("ACL", "SETUSER", username, rule)));
    await Promise.all(
      masters.map((node) =>
        node.call("ACL", "SETUSER", username, "on", ">secret", "~*", "&*", "+@all", "-sscan")
      )
    );
    const denied = createRedisClusterClient({
      nodes: cluster.nodes,
      redisOptions: { username, password: "secret" },
    });
    try {
      const deniedStore = new ActiveRunStore({ client: denied });
      const cancel = () =>
        deniedStore.cancelRun(parent, cancelData, {
          select: { id: true, status: true, childRuns: { select: { id: true } } },
        });
      const state = await runState(client, parent);
      const refused = await cancel().catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(SnapshotReadUnavailableError);
      expect(refused).toMatchObject({ cause: { message: expect.stringMatching(/^NOPERM/) } });
      expect(await runState(client, parent)).toEqual(state);

      // The retry, once the read works, commits the usage once.
      await grant("+sscan");
      expect(await cancel()).toEqual({
        id: parent,
        status: "CANCELED",
        childRuns: [{ id: child }],
      });
      expect(await store.findRun({ id: parent })).toMatchObject({
        status: "CANCELED",
        usageDurationMs: 1_500,
        costInCents: 3,
      });
    } finally {
      denied.disconnect();
      await Promise.all(masters.map((node) => node.call("ACL", "DELUSER", username)));
    }
  });

  // Catches: a cancel whose read before its write fetches the whole record, payload included,
  // though its answer needs only the selected columns and the id columns of the named relations.
  it("a cancel reads only the columns its answer needs before its write", async () => {
    const parent = generation3RunId();
    const child = generation3RunId();
    const payload = JSON.stringify({ large: "x".repeat(64 * 1024) });
    await store.createRun(spannedInput(parent, undefined, { depth: 0, payload }));
    await store.createRun(
      spannedInput(child, undefined, {
        parentTaskRunId: parent,
        rootTaskRunId: parent,
        depth: 1,
        payload,
      })
    );
    const cancelData = { error: { type: "STRING_ERROR" as const, raw: "Canceled by user" } };
    // The engine's `RunAttemptSystem.cancelRun` select, copied, and one naming a parent only.
    const engineSelect = {
      id: true,
      friendlyId: true,
      status: true,
      attemptNumber: true,
      spanId: true,
      batchId: true,
      createdAt: true,
      completedAt: true,
      taskEventStore: true,
      parentTaskRunId: true,
      delayUntil: true,
      updatedAt: true,
      runtimeEnvironmentId: true,
      associatedWaitpoint: { select: { id: true } },
      childRuns: { select: { id: true } },
    };
    const parentSelect = { id: true, status: true, parentTaskRun: { select: { id: true } } };
    for (const [runId, select, columns] of [
      [
        parent,
        engineSelect,
        [
          "id",
          "friendlyId",
          "status",
          "attemptNumber",
          "spanId",
          "batchId",
          "createdAt",
          "completedAt",
          "taskEventStore",
          "parentTaskRunId",
          "delayUntil",
          "updatedAt",
          "runtimeEnvironmentId",
        ],
      ],
      [child, parentSelect, ["id", "status", "parentTaskRunId"]],
    ] as const) {
      const recordKey = activeRunRecordKey(runId);
      const from = await monitor.mark();
      const cancelled = await store.cancelRun(runId, cancelData, { select: select as never });
      const commands = await commandsSince(monitor, from);
      // The reads of the run's record the store sends itself, outside the commit script.
      const recordReads = clientCalls(commands)
        .filter((c) => c.args[0] === recordKey)
        .map((c) => [c.name, ...c.args.slice(1)].join(" "));
      expect(recordReads, runId).toEqual([`hmget ${columns.join(" ")}`]);
      // The record reads the commit script makes for its reply, without the frame's status and
      // organisation: the same columns, and no HGETALL.
      const scriptReads = commands
        .filter(
          (c) => c.script && c.args[0] === recordKey && (c.name === "hgetall" || c.name === "hmget")
        )
        .map((c) => [c.name, ...c.args.slice(1)].join(" "))
        .filter((read) => read !== "hmget status organizationId");
      expect(scriptReads, runId).toEqual([`hmget ${columns.join(" ")}`]);
      // The answer is the one a read after the cancel gives.
      expect(cancelled, runId).toEqual(await store.findRun({ id: runId }, { select } as never));
    }
    expect(
      await store.findRun({ id: parent }, { select: { status: true, childRuns: true } })
    ).toMatchObject({ status: "CANCELED", childRuns: [{ id: child }] });

    // A run not held is answered as the write answers it, under both forms, and nothing is written.
    const strict = new ActiveRunStore({ client, notHeldAnswer: "error" });
    for (const target of [store, strict]) {
      const absent = generation3RunId();
      const outcome = await target
        .cancelRun(absent, cancelData, { select: engineSelect as never })
        .catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(ActiveRunNotHeldError);
      expect(await client.exists(activeRunRecordKey(absent))).toBe(0);
    }
  });

  // Catches: a key clear, by run id or by public ids, whose reply carries the run's record (its
  // payload and output included) though its caller answers only a count.
  it("a key clear reads back none of the record", async () => {
    const keyed = async () => {
      const runId = generation3RunId();
      await store.createRun(
        birthInput(runId, {
          idempotencyKey: `key_${runId}`,
          idempotencyKeyExpiresAt: new Date("2026-03-02T12:00:00.000Z"),
        })
      );
      return runId;
    };
    const runIds = [await keyed(), await keyed(), await keyed()];
    const [byId, first, second] = runIds;
    const records = new Set(runIds.map(activeRunRecordKey));
    const from = await monitor.mark();
    expect([
      await store.clearIdempotencyKey({ byId: { runId: byId, idempotencyKey: `key_${byId}` } }),
      await store.clearIdempotencyKey({ byFriendlyIds: [`run_${first}`, `run_${second}`] }),
    ]).toEqual([{ count: 1 }, { count: 2 }]);
    // The record reads the scripts make for their replies, without the frame's status and
    // organisation.
    const reads = (await commandsSince(monitor, from))
      .filter(
        (c) => c.script && records.has(c.args[0]) && (c.name === "hgetall" || c.name === "hmget")
      )
      .map((c) => [c.name, ...c.args.slice(1)].join(" "))
      .filter((read) => read !== "hmget status organizationId");
    expect(reads).toEqual([]);
    for (const runId of runIds) {
      expect(await client.hexists(activeRunRecordKey(runId), "idempotencyKey"), runId).toBe(0);
    }
  });

  // Catches: a read by id with a `select` that reads the whole record (HGETALL, so the payload,
  // output and metadata cross the wire) instead of `id`, the selected columns and the columns its
  // `where` names; or a read without a `select` that no longer reads every column.
  it("a read by id with a select reads only its columns", async () => {
    const runId = generation3RunId();
    const missing = generation3RunId();
    const input = buildActiveRunCreateInput(runId);
    await store.createRun(input);
    const key = activeRunRecordKey(runId);
    const missingKey = activeRunRecordKey(missing);
    const where = { id: runId, runtimeEnvironmentId: input.data.runtimeEnvironmentId };
    const select = { status: true, taskIdentifier: true, payload: false } as const;
    const recordCommands = (from: number, to: number) =>
      monitor
        .commands()
        .slice(from, to)
        .filter((c) => c.args[0] === key || c.args[0] === missingKey)
        .map((c) => ({ port: c.port, command: [c.name, ...c.args].join(" ") }));

    const from = await monitor.mark();
    const answers = [
      await store.findRun(where, { select }),
      await store.findRunOrThrow(where, { select }),
      await store.findRunOnPrimary(where, { select }),
      await store.findRun({ id: missing }, { select }),
    ];
    const to = await monitor.mark();

    const expected = { id: runId, status: input.data.status, taskIdentifier: "create-task" };
    expect(answers).toEqual([expected, expected, expected, null]);
    const columns = ["id", "status", "taskIdentifier", "runtimeEnvironmentId"];
    expectSentByNode(
      recordCommands(from, to),
      [
        ["hmget", key, ...columns],
        ["hmget", key, ...columns],
        ["hmget", key, ...columns],
        ["hmget", missingKey, "id", "status", "taskIdentifier"],
      ].map((command) => command.join(" "))
    );

    // Without a select the answer is every column, read whole.
    const wholeFrom = await monitor.mark();
    const whole = await store.findRun({ id: runId });
    const wholeTo = await monitor.mark();
    expect(whole?.payload).toBe(input.data.payload);
    expectSentByNode(recordCommands(wholeFrom, wholeTo), [`hgetall ${key}`]);
  });
});
