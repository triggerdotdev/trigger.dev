// The outflow's mark and stream: the keys, and the two Lua functions the active run record's scripts
// include. Single-node Redis from testcontainers; slot behaviour on a throwaway local cluster.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  hasLocalRedisServer,
  redisTest,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import {
  createRedisClient,
  createRedisClusterClient,
  type Cluster,
  type RedisClient,
} from "@internal/redis";
import {
  OUTFLOW_MARK_LUA,
  outflowMarkKey,
  outflowStreamKey,
  outflowStreamKeyForRun,
} from "./outflowMark.js";
import { partitionTag, runToPartition, snapshotKeys } from "./snapshotKeys.js";
import { callsBetween, commandCalls } from "./testFixtures/redisCommandStats.js";

const SET_MARK = `${OUTFLOW_MARK_LUA}
outflowSetMark(KEYS[1], KEYS[2], ARGV[1], ARGV[2])
return 1`;

const CLEAR_MARK = `${OUTFLOW_MARK_LUA}
outflowClearMark(KEYS[1], KEYS[2], ARGV[1])
return 1`;

// Stand-ins for the active run record's scripts. KEYS: record, pending change, feed index, mark,
// stream. The three commands after the record change stand for the feed's recording function.
const WRITE = `${OUTFLOW_MARK_LUA}
local recKey, pendingKey, indexKey, markKey, streamKey = KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5]
local runId, organizationId, status = ARGV[1], ARGV[2], ARGV[3]
redis.call('PERSIST', recKey)
redis.call('HSET', recKey, 'status', status)
redis.call('HINCRBY', recKey, 'seq', 1)
local seq = redis.call('HGET', recKey, 'seq')
local now = redis.call('TIME')
local ms = string.format('%.0f', tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000))
redis.call('ZADD', indexKey, 'NX', ms, runId)
redis.call('HSET', pendingKey, 'seq', seq, 'at', ms)
local final = { COMPLETED_SUCCESSFULLY = true, COMPLETED_WITH_ERRORS = true, CANCELED = true, EXPIRED = true }
if final[status] then
  outflowSetMark(markKey, streamKey, runId, organizationId)
end
return seq`;

const OVERLAP = `${OUTFLOW_MARK_LUA}
local recKey, pendingKey, indexKey, markKey, streamKey = KEYS[1], KEYS[2], KEYS[3], KEYS[4], KEYS[5]
local entryId, seq, lifetimeMs = ARGV[1], ARGV[2], ARGV[3]
if redis.call('EXISTS', recKey) == 0 then
  outflowClearMark(markKey, streamKey, entryId)
  return 'notHeld'
end
if redis.call('HGET', recKey, 'seq') ~= seq then
  return 'changed'
end
if redis.call('EXISTS', pendingKey) == 1 then
  return 'pending'
end
redis.call('PEXPIRE', recKey, lifetimeMs)
outflowClearMark(markKey, streamKey, entryId)
return 'started'`;

type Entry = [string, string[]];

// The contract's literal group name, not the module's constant, so a renamed group fails here.
const GROUP = "outflow";

async function serverMs(redis: RedisClient): Promise<number> {
  const [seconds, micros] = await redis.time();
  return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
}

const tagOf = (runId: string) => partitionTag(runToPartition(runId));
const recordKey = (runId: string) => `test:rec:{${tagOf(runId)}}:${runId}`;
const pendingKey = (runId: string) => `feed:v1:pending:{${tagOf(runId)}}:${runId}`;
const indexKey = (runId: string) => `feed:v1:index:{${tagOf(runId)}}`;

function idsInPartition(partition: number, count: number, prefix: string): string[] {
  const ids: string[] = [];
  for (let i = 0; ids.length < count; i++) {
    const id = `${prefix}${String(i).padStart(10, "0")}`;
    if (runToPartition(id) === partition) ids.push(id);
  }
  return ids;
}

function setMark(redis: RedisClient, runId: string, organizationId: string) {
  return redis.eval(
    SET_MARK,
    2,
    outflowMarkKey(runId),
    outflowStreamKeyForRun(runId),
    runId,
    organizationId
  );
}

function clearMark(redis: RedisClient, runId: string, entryId: string) {
  return redis.eval(CLEAR_MARK, 2, outflowMarkKey(runId), outflowStreamKeyForRun(runId), entryId);
}

async function entries(redis: RedisClient, runId: string): Promise<Entry[]> {
  return (await redis.xrange(outflowStreamKeyForRun(runId), "-", "+")) as Entry[];
}

async function pendingCount(redis: RedisClient, runId: string): Promise<number> {
  const summary = (await redis.xpending(outflowStreamKeyForRun(runId), GROUP)) as unknown[];
  return Number(summary[0]);
}

async function pendingIds(redis: RedisClient, runId: string): Promise<string[]> {
  const rows = (await redis.xpending(outflowStreamKeyForRun(runId), GROUP, "-", "+", 100)) as Array<
    [string, ...unknown[]]
  >;
  return rows.map((row) => row[0]);
}

async function deliver(redis: RedisClient, runId: string, count: number) {
  await redis.xreadgroup(
    "GROUP",
    GROUP,
    "c1",
    "COUNT",
    count,
    "STREAMS",
    outflowStreamKeyForRun(runId),
    ">"
  );
}

async function writeOtherKeys(redis: RedisClient, runId: string) {
  await redis.hset(recordKey(runId), "status", "COMPLETED_SUCCESSFULLY", "seq", "7");
  await redis.hset(pendingKey(runId), "seq", "7", "at", "1");
}

async function expectOtherKeysUnchanged(redis: RedisClient, runId: string) {
  expect(await redis.hgetall(recordKey(runId))).toEqual({
    status: "COMPLETED_SUCCESSFULLY",
    seq: "7",
  });
  expect(await redis.hgetall(pendingKey(runId))).toEqual({ seq: "7", at: "1" });
  expect(await redis.pttl(recordKey(runId))).toBe(-1);
  expect(await redis.pttl(pendingKey(runId))).toBe(-1);
}

describe("outflow mark", () => {
  // Catches: a second entry for a listed run, a mark that does not hold its entry's id, an entry
  // with other fields, or a lifetime on the mark or the stream.
  redisTest("lists a run once, with its organisation and no lifetime", async ({ redisOptions }) => {
    const redis = createRedisClient(redisOptions, { onError: () => {} });
    try {
      const [id, other] = idsInPartition(7, 2, "outflowsetrun");
      const stream = outflowStreamKeyForRun(id);
      await writeOtherKeys(redis, id);

      const expectNoLifetime = async () => {
        expect(await redis.pttl(outflowMarkKey(id))).toBe(-1);
        expect(await redis.pttl(stream)).toBe(-1);
        await expectOtherKeysUnchanged(redis, id);
      };

      const before = await serverMs(redis);
      await setMark(redis, id, "org_a");
      const after = await serverMs(redis);
      const listed = await entries(redis, id);
      expect(listed).toHaveLength(1);
      const [entryId, fields] = listed[0];
      const entryMs = Number(entryId.split("-")[0]);
      expect(entryMs).toBeGreaterThanOrEqual(before);
      expect(entryMs).toBeLessThanOrEqual(after);
      expect(fields).toEqual(["runId", id, "organizationId", "org_a"]);
      expect(await redis.get(outflowMarkKey(id))).toBe(entryId);
      await expectNoLifetime();

      for (let i = 0; i < 9; i++) {
        await setMark(redis, id, "org_b");
        expect(await entries(redis, id)).toEqual([
          [entryId, ["runId", id, "organizationId", "org_a"]],
        ]);
        expect(await redis.get(outflowMarkKey(id))).toBe(entryId);
        await expectNoLifetime();
      }

      await setMark(redis, other, "org_c");
      const both = await entries(redis, id);
      expect(both).toHaveLength(2);
      expect(both[0]).toEqual([entryId, ["runId", id, "organizationId", "org_a"]]);
      expect(both[1][1]).toEqual(["runId", other, "organizationId", "org_c"]);
      expect(await redis.get(outflowMarkKey(other))).toBe(both[1][0]);
      expect(await redis.get(outflowMarkKey(id))).toBe(entryId);
      expect(await redis.pttl(outflowMarkKey(other))).toBe(-1);
      await expectNoLifetime();
    } finally {
      await redis.quit();
    }
  });

  // Catches: a clear that leaves the mark, the run's entry, the entry the mark names or a pending
  // entry, that touches another run or other keys, or that fails with no group or no stream.
  redisTest(
    "clears the mark and settles the run's entries, and nothing else",
    async ({ redisOptions }) => {
      const redis = createRedisClient(redisOptions, { onError: () => {} });
      try {
        const [id, other] = idsInPartition(11, 2, "outflowclearrun");
        const stream = outflowStreamKeyForRun(id);
        await writeOtherKeys(redis, id);
        await redis.xgroup("CREATE", stream, GROUP, "0", "MKSTREAM");

        await setMark(redis, id, "org_a");
        await deliver(redis, id, 1);
        await setMark(redis, other, "org_b");
        const otherEntry = (await entries(redis, other)).find((e) => e[1][1] === other)!;
        expect(await pendingCount(redis, id)).toBe(1);
        const entryId = (await redis.get(outflowMarkKey(id)))!;

        const expectOnlyOtherLeft = async () => {
          expect(await redis.exists(outflowMarkKey(id))).toBe(0);
          expect(await entries(redis, id)).toEqual([otherEntry]);
          expect((await pendingIds(redis, id)).filter((p) => p !== otherEntry[0])).toEqual([]);
          expect(await redis.get(outflowMarkKey(other))).toBe(otherEntry[0]);
          await expectOtherKeysUnchanged(redis, id);
        };

        await clearMark(redis, id, entryId);
        await expectOnlyOtherLeft();
        expect(await pendingCount(redis, id)).toBe(0);
        await clearMark(redis, id, entryId);
        await expectOnlyOtherLeft();

        // A second entry for the run, as a script stopped part-way leaves; the mark names the first.
        await setMark(redis, id, "org_a");
        const first = (await redis.get(outflowMarkKey(id)))!;
        const second = (await redis.xadd(stream, "*", "runId", id, "organizationId", "org_a"))!;
        await deliver(redis, id, 10);
        expect(await pendingIds(redis, id)).toEqual(expect.arrayContaining([first, second]));
        await clearMark(redis, id, second);
        expect(first).not.toBe(second);
        await expectOnlyOtherLeft();

        // No mark: the "not held" path.
        const orphan = (await redis.xadd(stream, "*", "runId", id, "organizationId", "org_a"))!;
        await deliver(redis, id, 10);
        await clearMark(redis, id, orphan);
        await expectOnlyOtherLeft();

        // No group on the stream, then no stream key at all.
        const [noGroup] = idsInPartition(12, 1, "outflowclearnogroup");
        await writeOtherKeys(redis, noGroup);
        await setMark(redis, noGroup, "org_a");
        await clearMark(redis, noGroup, (await redis.get(outflowMarkKey(noGroup)))!);
        expect(await redis.exists(outflowMarkKey(noGroup))).toBe(0);
        expect(await entries(redis, noGroup)).toEqual([]);
        await expectOtherKeysUnchanged(redis, noGroup);

        const [noStream] = idsInPartition(13, 1, "outflowclearnostream");
        await writeOtherKeys(redis, noStream);
        await redis.set(outflowMarkKey(noStream), "1-0");
        await clearMark(redis, noStream, "1-0");
        expect(await redis.exists(outflowMarkKey(noStream))).toBe(0);
        expect(await redis.exists(outflowStreamKeyForRun(noStream))).toBe(0);
        await expectOtherKeysUnchanged(redis, noStream);
      } finally {
        await redis.quit();
      }
    }
  );

  // Catches: an order of the two recording calls, or of the clear, that lets a store list a run the
  // overlap then expires, or leave a mark on a run whose record has a lifetime.
  redisTest(
    "one store runs the mark with the feed's pending change in its write and overlap scripts",
    async ({ redisOptions }) => {
      const redis = createRedisClient(redisOptions, { onError: () => {} });
      try {
        const [id] = idsInPartition(21, 1, "outflowstorerun");
        const keys = [
          recordKey(id),
          pendingKey(id),
          indexKey(id),
          outflowMarkKey(id),
          outflowStreamKeyForRun(id),
        ];
        const write = async (status: string) =>
          (await redis.eval(WRITE, 5, ...keys, id, "org_a", status)) as string;
        const overlap = async (entryId: string, seq: string, lifetimeMs: number) =>
          (await redis.eval(OVERLAP, 5, ...keys, entryId, seq, String(lifetimeMs))) as string;
        const clearPending = async () => {
          await redis.del(pendingKey(id));
          await redis.zrem(indexKey(id), id);
        };
        const checkInvariant = async () => {
          if ((await redis.exists(outflowMarkKey(id))) === 1) {
            expect(await redis.pttl(recordKey(id))).toBe(-1);
          }
        };

        expect(await write("EXECUTING")).toBe("1");
        expect(await entries(redis, id)).toEqual([]);
        expect(await redis.exists(outflowMarkKey(id))).toBe(0);
        await checkInvariant();

        expect(await write("COMPLETED_SUCCESSFULLY")).toBe("2");
        const listed = await entries(redis, id);
        expect(listed).toHaveLength(1);
        const [entryId] = listed[0];
        expect(listed[0][1]).toEqual(["runId", id, "organizationId", "org_a"]);
        expect(await redis.get(outflowMarkKey(id))).toBe(entryId);
        await checkInvariant();

        await write("COMPLETED_SUCCESSFULLY");
        expect(await write("COMPLETED_SUCCESSFULLY")).toBe("4");
        expect(await entries(redis, id)).toEqual(listed);
        await checkInvariant();

        await redis.xgroup("CREATE", outflowStreamKeyForRun(id), GROUP, "0", "MKSTREAM");
        await deliver(redis, id, 10);
        expect(await pendingCount(redis, id)).toBe(1);

        const expectUntouched = async () => {
          expect(await redis.hgetall(recordKey(id))).toEqual({
            status: "COMPLETED_SUCCESSFULLY",
            seq: "4",
          });
          expect(await redis.pttl(recordKey(id))).toBe(-1);
          expect(await redis.get(outflowMarkKey(id))).toBe(entryId);
          expect(await entries(redis, id)).toEqual(listed);
          expect(await pendingCount(redis, id)).toBe(1);
          await checkInvariant();
        };

        expect(await overlap(entryId, "4", 60_000)).toBe("pending");
        await expectUntouched();
        await clearPending();
        expect(await overlap(entryId, "3", 60_000)).toBe("changed");
        await expectUntouched();

        expect(await overlap(entryId, "4", 60_000)).toBe("started");
        const pttl = await redis.pttl(recordKey(id));
        expect(pttl).toBeGreaterThan(0);
        expect(pttl).toBeLessThanOrEqual(60_000);
        expect(await redis.exists(outflowMarkKey(id))).toBe(0);
        expect(await entries(redis, id)).toEqual([]);
        expect(await pendingCount(redis, id)).toBe(0);
        await checkInvariant();

        // A write during the overlap cancels the lifetime and lists the run again.
        expect(await write("COMPLETED_SUCCESSFULLY")).toBe("5");
        expect(await redis.pttl(recordKey(id))).toBe(-1);
        const relisted = await entries(redis, id);
        expect(relisted).toHaveLength(1);
        expect(relisted[0][0]).not.toBe(entryId);
        expect(await redis.get(outflowMarkKey(id))).toBe(relisted[0][0]);
        await checkInvariant();

        // A reclaimed, already settled entry id still settles the entry the mark names.
        await clearPending();
        expect(await overlap(entryId, "5", 300)).toBe("started");
        expect(await redis.exists(outflowMarkKey(id))).toBe(0);
        expect(await entries(redis, id)).toEqual([]);
        await checkInvariant();

        const deadline = Date.now() + 5_000;
        while ((await redis.exists(recordKey(id))) === 1) {
          if (Date.now() > deadline) throw new Error("the record did not expire");
          await new Promise((resolve) => setTimeout(resolve, 50));
        }

        const late = (await redis.xadd(
          outflowStreamKeyForRun(id),
          "*",
          "runId",
          id,
          "organizationId",
          "org_a"
        ))!;
        expect(await overlap(late, "5", 300)).toBe("notHeld");
        expect(await entries(redis, id)).toEqual([]);
        await checkInvariant();
      } finally {
        await redis.quit();
      }
    }
  );

  // Catches: a key outside the run's partition tag, or a stream key not derived from the partition.
  it("builds the mark and stream keys from the run's partition tag", () => {
    const cuid = "cm4k2x9vq0000abcdefghijkl";
    const runOpsId = "1abcdefghijklmnopqrstuvwxy";
    expect(cuid).toHaveLength(25);
    expect(runOpsId).toHaveLength(26);
    for (const id of [cuid, runOpsId, ...Array.from({ length: 20 }, (_, i) => `run_keys_${i}`)]) {
      const tag = partitionTag(runToPartition(id));
      expect(outflowMarkKey(id)).toBe(`outflow:v1:mark:{${tag}}:${id}`);
      expect(outflowStreamKeyForRun(id)).toBe(`outflow:v1:stream:{${tag}}`);
      expect(outflowStreamKeyForRun(id)).toBe(outflowStreamKey(runToPartition(id)));
    }
  });

  // Catches: a set that writes the mark before its entry, or a clear that removes the entries before
  // the mark, so an error part-way leaves a mark with no entry.
  redisTest("a script stopped part-way leaves no mark", async ({ redisOptions }) => {
    const redis = createRedisClient(redisOptions, { onError: () => {} });
    try {
      const [id] = idsInPartition(31, 1, "outflowfaultrun");
      await redis.set(outflowStreamKeyForRun(id), "not a stream");

      await expect(setMark(redis, id, "org_a")).rejects.toThrow(/WRONGTYPE/);
      expect(await redis.exists(outflowMarkKey(id))).toBe(0);

      await redis.set(outflowMarkKey(id), "1-0");
      await expect(clearMark(redis, id, "1-0")).rejects.toThrow(/WRONGTYPE/);
      expect(await redis.exists(outflowMarkKey(id))).toBe(0);
    } finally {
      await redis.quit();
    }
  });

  // Catches: entries an outflow that starts late never receives, or entries without the run's
  // organisation.
  redisTest("delivers runs listed before the group existed", async ({ redisOptions }) => {
    const redis = createRedisClient(redisOptions, { onError: () => {} });
    try {
      const ids = idsInPartition(41, 50, "outflowcatchuprun");
      for (const [i, id] of ids.entries()) await setMark(redis, id, `org_${i}`);
      const stream = outflowStreamKey(41);
      await redis.xgroup("CREATE", stream, GROUP, "0", "MKSTREAM");

      const reply = (await redis.xreadgroup(
        "GROUP",
        GROUP,
        "c1",
        "COUNT",
        100,
        "STREAMS",
        stream,
        ">"
      )) as Array<[string, Entry[]]>;
      expect(reply[0][1].map((e) => e[1])).toEqual(
        ids.map((id, i) => ["runId", id, "organizationId", `org_${i}`])
      );
    } finally {
      await redis.quit();
    }
  });

  // Catches: a scan, a trim (a command or XADD's MAXLEN or MINID), an explicit entry id, any command
  // beyond the fixed set, or work that grows with the number of runs listed in the partition.
  redisTest("sets and clears with a fixed set of commands", async ({ redisOptions }) => {
    const redis = createRedisClient(redisOptions, { onError: () => {} });
    const monitor = await redis.monitor();
    const xadds: string[][] = [];
    monitor.on("monitor", (_time: string, args: string[]) => {
      if (args[0]?.toLowerCase() === "xadd") xadds.push(args);
    });
    try {
      const commandsOf = async (call: () => Promise<unknown>) => {
        const before = await commandCalls(redis);
        await call();
        const after = await commandCalls(redis);
        const ran: Record<string, number> = {};
        for (const command of new Set([...Object.keys(before), ...Object.keys(after)])) {
          if (["eval", "evalsha", "info"].includes(command)) continue;
          const count = callsBetween(before, after, command);
          if (count !== 0) ran[command] = count;
        }
        return ran;
      };

      for (const [partition, others] of [
        [51, 0],
        [52, 1000],
      ]) {
        const [id, ...rest] = idsInPartition(partition, others + 1, "outflowcountrun");
        const pipeline = redis.pipeline();
        for (const other of rest) {
          pipeline.eval(
            SET_MARK,
            2,
            outflowMarkKey(other),
            outflowStreamKeyForRun(other),
            other,
            "org"
          );
        }
        await pipeline.exec();
        expect(await redis.xlen(outflowStreamKey(partition))).toBe(others);

        expect(await commandsOf(() => setMark(redis, id, "org"))).toEqual({
          exists: 1,
          xadd: 1,
          set: 1,
        });
        expect(await commandsOf(() => setMark(redis, id, "org"))).toEqual({ exists: 1 });
        for (let i = 0; i < 7; i++) await setMark(redis, id, "org");
        expect(await commandsOf(() => setMark(redis, id, "org"))).toEqual({ exists: 1 });

        const entryId = (await redis.get(outflowMarkKey(id)))!;
        const clear = { get: 1, del: 1, xack: 1, xdel: 1 };
        expect(await commandsOf(() => clearMark(redis, id, entryId))).toEqual(clear);
        expect(await commandsOf(() => clearMark(redis, id, entryId))).toEqual(clear);
      }

      // Every XADD the set ran: a server-assigned id and the two fields, nothing that trims.
      const deadline = Date.now() + 10_000;
      while (xadds.length < 1002 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(xadds).toHaveLength(1002);
      for (const args of xadds) {
        expect(args).toEqual(["XADD", args[1], "*", "runId", args[4], "organizationId", "org"]);
      }
    } finally {
      monitor.disconnect();
      await redis.quit();
    }
  });
});

describe.skipIf(!hasLocalRedisServer() || process.env.RUN_REDIS_CLUSTER_TEST !== "1")(
  "outflow mark on a cluster",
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

    const keyslot = (key: string) => cluster.cli(cluster.nodes[0].port, "cluster", "keyslot", key);

    // Catches: a mark or stream key in another slot from the run's snapshot keys.
    it("puts the mark and stream in the slot of the run's snapshot keys", () => {
      const ids = [
        "cm4k2x9vq0000abcdefghijkl",
        "1abcdefghijklmnopqrstuvwxy",
        ...Array.from({ length: 20 }, (_, i) => `run_slots_${i}`),
      ];
      for (const id of ids) {
        const slot = keyslot(snapshotKeys(id).e);
        expect(keyslot(outflowMarkKey(id))).toBe(slot);
        expect(keyslot(outflowStreamKeyForRun(id))).toBe(slot);
      }
    });

    // Catches: a set or clear script whose keys a cluster spreads over more than one slot.
    it("sets and clears in one slot, and the cluster refuses a key from another partition", async () => {
      const SET_WITH_RECORD = `${OUTFLOW_MARK_LUA}
outflowSetMark(KEYS[2], KEYS[3], ARGV[1], ARGV[2])
return 1`;
      const CLEAR_WITH_RECORD = `${OUTFLOW_MARK_LUA}
outflowClearMark(KEYS[2], KEYS[3], ARGV[1])
return 1`;
      const ids: string[] = [];
      const partitions = new Set<number>();
      for (let i = 0; ids.length < 64; i++) {
        const id = `coutflowslotrun${String(i).padStart(10, "0")}`;
        if (partitions.has(runToPartition(id))) continue;
        partitions.add(runToPartition(id));
        ids.push(id);
      }
      expect(partitions.size).toBeGreaterThanOrEqual(32);

      const keysOf = (id: string) => [
        recordKey(id),
        outflowMarkKey(id),
        outflowStreamKeyForRun(id),
      ];
      for (const id of ids) {
        await client.eval(SET_WITH_RECORD, 3, ...keysOf(id), id, "org_a");
      }
      for (const id of ids) {
        const listed = (await client.xrange(outflowStreamKeyForRun(id), "-", "+")) as Entry[];
        expect(listed).toHaveLength(1);
        expect(await client.get(outflowMarkKey(id))).toBe(listed[0][0]);
      }
      for (const id of ids) {
        const entryId = (await client.get(outflowMarkKey(id)))!;
        await client.eval(CLEAR_WITH_RECORD, 3, ...keysOf(id), entryId);
      }
      for (const id of ids) {
        expect(await client.exists(outflowMarkKey(id))).toBe(0);
        expect(await client.xlen(outflowStreamKeyForRun(id))).toBe(0);
      }

      const id = ids[0];
      const otherTag = partitionTag((runToPartition(id) + 1) % 256);
      await expect(
        client.eval(
          SET_WITH_RECORD,
          3,
          `test:rec:{${otherTag}}:${id}`,
          outflowMarkKey(id),
          outflowStreamKeyForRun(id),
          id,
          "org_a"
        )
      ).rejects.toThrow(/CROSSSLOT/);
    });
  }
);
