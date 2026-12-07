import { createRedisClient, createRedisClusterClient, type Cluster } from "@internal/redis";
import {
  hasLocalRedisServer,
  postgresTest,
  redisTest,
  slotOf,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { Logger } from "@trigger.dev/core/logger";
import { generateRunOpsId, generateRunOpsIdV2 } from "@trigger.dev/core/v3/isomorphic";
import { Prisma, PrismaClient } from "@trigger.dev/database";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  parsePendingChange,
  pendingChangeIndexKeyForRun,
  pendingChangeKey,
} from "../clickhouseFeed.js";
import { markReadReplicaClient } from "../readReplicaClient.js";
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
import type { ReadClient } from "../types.js";
import { ActiveRunStore } from "./activeRunStore.js";
import { ActiveRunRecordValueError, ActiveRunStoreUnsupportedError } from "./errors.js";
import {
  ACTIVE_RUN_WRITE_KEY_COUNT,
  activeRunChangeSequenceKey,
  activeRunRecordKey,
  activeRunWriteKeys,
} from "./keys.js";
import { ActiveRunNotHeldError } from "./notHeldAnswer.js";
import { decodeActiveRunRecord, encodeActiveRunRecord } from "./record.js";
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

// The operations this store serves.
const READ_ARGUMENTS: ReadonlySet<string> = new Set([
  "createRun",
  "findRun",
  "findRunOrThrow",
  "findRunOnPrimary",
  "findRuns",
  "findRunsByIds",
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
