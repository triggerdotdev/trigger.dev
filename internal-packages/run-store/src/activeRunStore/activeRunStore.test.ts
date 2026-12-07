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
import { Prisma, PrismaClient } from "@trigger.dev/database";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  parsePendingChange,
  pendingChangeIndexKeyForRun,
  pendingChangeKey,
} from "../clickhouseFeed.js";
import { PostgresRunStore } from "../PostgresRunStore.js";
import { markReadReplicaClient } from "../readReplicaClient.js";
import { RedisSnapshotStore, type CompletedWaitpointRecord } from "../redisSnapshotStore.js";
import { entryFromCreateExecutionSnapshot, entryFromCreateRun } from "../snapshotEntry.js";
import { metadataWithSnapshotResidency } from "../snapshotResidency.js";
import { RUN_STORE_METHOD_NAMES } from "../runStoreMethodNames.js";
import { MEMORYDB_SHARD_KEY, RoutingRunStore } from "../runOpsStore.js";
import { partitionTag, residencyKey, runToPartition, snapshotKeys } from "../snapshotKeys.js";
import {
  SnapshotReadUnavailableError,
  SnapshotStateExpiredError,
  SnapshotWriteUnavailableError,
} from "../taskRunExecutionSnapshotStore.js";
import {
  buildActiveRunCreateInput,
  buildActiveRunSnapshotInput,
  generation3RunId,
} from "../testFixtures/activeRunFixtures.js";
import {
  monitorCommands,
  type CommandMonitor,
  type MonitoredCommand,
} from "../testFixtures/redisMonitor.js";
import type { SnapshotRoute, SnapshotRouteWire } from "../snapshotResidency.js";
import type { ReadClient, RunStore, StateHeldCheckpointInput } from "../types.js";
import { ActiveRunStore } from "./activeRunStore.js";
import { ActiveRunRecordValueError, ActiveRunStoreUnsupportedError } from "./errors.js";
import {
  ACTIVE_RUN_WRITE_KEY_COUNT,
  CONNECTIONS_KEY_POSITION,
  EDGES_KEY_POSITION,
  activeRunChangeSequenceKey,
  activeRunConnectionsKey,
  activeRunEdgesKey,
  activeRunRecordKey,
  activeRunWaitpointIndexKey,
  activeRunWriteKeys,
} from "./keys.js";
import { removeWaitpointIndexEntries } from "./blockEdges.js";
import { ActiveRunNotHeldError } from "./notHeldAnswer.js";
import { decodeActiveRunRecord, encodeActiveRunRecord } from "./record.js";
import { ActiveRunScriptRunner } from "./scriptRunner.js";
import { writeActiveRun } from "./activeRunWrite.js";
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
  "findBatchTaskRunByFriendlyId",
  "findBatchTaskRunByIdempotencyKey",
  "findManyWaitpoints",
  "findManyWaitpointTags",
  "countBatchTaskRunItems",
  "clearIdempotencyKey",
  "findRunsByIdempotencyKeys",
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

// Snapshot times far from the test's clock.
const at = (seconds: number) => new Date(Date.UTC(2026, 2, 1, 11, 0, seconds));

function birthInput(runId: string) {
  return buildActiveRunCreateInput(runId, { snapshot: { id: `birth_${runId}`, createdAt: at(0) } });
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

    for (const command of commands) {
      for (const key of keysOf(command)) expect(key).toContain(tag);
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

        // A relation whose id column is set is refused, not answered null. No create sets one yet,
        // so the record is written through the encoding.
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
          for (const relation of ["parentTaskRun", "rootTaskRun", "batch"]) {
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
  // reaches the cluster; and an operation still refused that sends a command.
  it("refusals", async () => {
    const runId = generation3RunId();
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
          ["parentTaskRunId", "run_parent", "parentAndChild"],
          ["rootTaskRunId", "run_root", "parentAndChild"],
          ["batchId", "batch_x", "batchMembership"],
          ["idempotencyKey", "key", "idempotencyKeyFields"],
          ["idempotencyKeyExpiresAt", new Date(), "idempotencyKeyFields"],
          ["idempotencyKeyOptions", { key: "key" }, "idempotencyKeyFields"],
          ["delayUntil", new Date(), "delayAndRescheduling"],
          ["debounce", { key: "debounce" }, "debounce"],
          ["friendlyId", `run_other${runId}`, "friendlyId"],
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
          ["createFailedRun", () => store.createFailedRun({} as never)],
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
    expect(monitor.commands().slice(from, await monitor.mark())).toEqual([]);
    expect(noSnapshotId).toBeInstanceOf(SnapshotReadUnavailableError);
    // A window read needs a cursor, and refuses without one before any command.
    const noCursorFrom = await monitor.mark();
    const noCursor = await store.findManyExecutionSnapshots({ where: { runId } }).catch((e) => e);
    expect(monitor.commands().slice(noCursorFrom, await monitor.mark())).toEqual([]);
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
    expect(monitor.commands().slice(from, await monitor.mark())).toEqual([]);
    expect([unchained.constructor, unchained.message]).toEqual([
      Error,
      "snapshot prepare rejected: forkGuard",
    ]);
    expect(await write(`t1_${runId}`)).toEqual({ outcome: "committed", changeSequence: "2" });
    expect((await store.findLatestExecutionSnapshot(runId))?.id).toBe(`t2_${runId}`);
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
          ...[...writeKeys.slice(0, 2), ...writeKeys.slice(4)].map(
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
    const lasting = [...writeKeys.slice(0, 2), ...writeKeys.slice(4)];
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
    // The partition's pending change index exists whenever another test left a change of a run of
    // the partition pending.
    const unknownKeys = activeRunWriteKeys(unknown).filter(
      (key) => key !== pendingChangeIndexKeyForRun(unknown)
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
      await store.clearIdempotencyKey({ byId: { runId, idempotencyKey: "key" } }),
      await store.clearIdempotencyKey({
        byPredicate: {
          idempotencyKey: "key",
          taskIdentifier: "task",
          runtimeEnvironmentId: `env_${runId}`,
        },
      }),
      await store.clearIdempotencyKey({ byFriendlyIds: [`run_${runId}`] }),
    ];
    expect(answers).toEqual([
      ...Array(7).fill(null),
      [],
      [],
      [],
      0,
      { count: 0 },
      { count: 0 },
      { count: 0 },
    ]);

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
