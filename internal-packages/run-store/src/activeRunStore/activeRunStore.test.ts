import { createRedisClient, createRedisClusterClient, type Cluster } from "@internal/redis";
import {
  hasLocalRedisServer,
  redisTest,
  slotOf,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { Logger } from "@trigger.dev/core/logger";
import { generateRunOpsId, generateRunOpsIdV2 } from "@trigger.dev/core/v3/isomorphic";
import { Prisma } from "@trigger.dev/database";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  parsePendingChange,
  pendingChangeIndexKeyForRun,
  pendingChangeKey,
} from "../clickhouseFeed.js";
import { RedisSnapshotStore } from "../redisSnapshotStore.js";
import { entryFromCreateRun } from "../snapshotEntry.js";
import { metadataWithSnapshotResidency } from "../snapshotResidency.js";
import { RUN_STORE_METHOD_NAMES } from "../runStoreMethodNames.js";
import { partitionTag, residencyKey, runToPartition, snapshotKeys } from "../snapshotKeys.js";
import { SnapshotReadUnavailableError } from "../taskRunExecutionSnapshotStore.js";
import { buildActiveRunCreateInput, generation3RunId } from "../testFixtures/activeRunFixtures.js";
import {
  monitorCommands,
  type CommandMonitor,
  type MonitoredCommand,
} from "../testFixtures/redisMonitor.js";
import type { SnapshotRoute } from "../snapshotResidency.js";
import { ActiveRunStore } from "./activeRunStore.js";
import { ActiveRunRecordValueError, ActiveRunStoreUnsupportedError } from "./errors.js";
import {
  ACTIVE_RUN_WRITE_KEY_COUNT,
  activeRunChangeSequenceKey,
  activeRunRecordKey,
  activeRunWriteKeys,
} from "./keys.js";
import { ActiveRunScriptRunner } from "./scriptRunner.js";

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

// The operations this store serves, and findRuns, which reads its predicate to choose its refusal.
const READ_ARGUMENTS: ReadonlySet<string> = new Set([
  "createRun",
  "findRun",
  "findRunOrThrow",
  "findRunOnPrimary",
  "findRuns",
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
          ["findRuns", () => store.findRuns({ where: { id: { in: [runId] } } })],
          ["findRuns", () => store.findRuns({ where: { runtimeEnvironmentId: "env" } })],
          ["findRunsByIds", () => store.findRunsByIds([runId])],
          ["findRun", () => store.findRun({ runtimeEnvironmentId: "env" })],
        ] as const
      ).map(([operation, call]) => ({
        name: operation,
        call,
        error: ActiveRunStoreUnsupportedError,
        operation,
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
        .map((c) => [c.name, ...c.args]);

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
    expect(recordCommands(from, to)).toEqual([
      ["hmget", key, ...columns],
      ["hmget", key, ...columns],
      ["hmget", key, ...columns],
      ["hmget", missingKey, "id", "status", "taskIdentifier"],
    ]);

    // Without a select the answer is every column, read whole.
    const wholeFrom = await monitor.mark();
    const whole = await store.findRun({ id: runId });
    const wholeTo = await monitor.mark();
    expect(whole?.payload).toBe(input.data.payload);
    expect(recordCommands(wholeFrom, wholeTo)).toEqual([["hgetall", key]]);
  });
});
