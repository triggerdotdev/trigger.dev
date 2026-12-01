// The ClickHouse feed's pending change: its keys, the recording fragment, the overlap check and the
// parser. Single-node Redis from testcontainers; slot behaviour on a throwaway local cluster.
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
  ClickhouseFeedStore,
  PENDING_CHANGE_LUA,
  feedLeaseKey,
  parsePendingChange,
  pendingChangeIndexKey,
  pendingChangeIndexKeyForRun,
  pendingChangeKey,
} from "./clickhouseFeed.js";
import { partitionTag, runToPartition, snapshotKeys } from "./snapshotKeys.js";
import { commandCalls, type CommandCalls } from "./testFixtures/redisCommandStats.js";

const RECORD_ONLY = `${PENDING_CHANGE_LUA}
feedRecordPendingChange(KEYS[1], KEYS[2], ARGV[1], ARGV[2], ARGV[3] == '1')
return 1`;

const RECORD_WITH_WRITE = `${PENDING_CHANGE_LUA}
redis.call('HSET', KEYS[1], 'row', ARGV[1])
feedRecordPendingChange(KEYS[2], KEYS[3], ARGV[1], ARGV[2], false)
return 1`;

const HAS_PENDING = `${PENDING_CHANGE_LUA}
return feedHasPendingChange(KEYS[1]) and 1 or 0`;

function record(redis: RedisClient, runId: string, seq: string, includesCreation: boolean) {
  return redis.eval(
    RECORD_ONLY,
    2,
    pendingChangeKey(runId),
    pendingChangeIndexKeyForRun(runId),
    runId,
    seq,
    includesCreation ? "1" : "0"
  );
}

function tagOf(runId: string): string {
  return partitionTag(runToPartition(runId));
}

/** 25-character cuids and 26-character ids. */
function runIds(count: number, label: string): string[] {
  return Array.from({ length: count }, (_, i) => {
    const n = String(i).padStart(6, "0");
    return i % 2 === 0
      ? `c${label.padEnd(18, "x").slice(0, 18)}${n}`
      : `1${label.padEnd(19, "y").slice(0, 19)}${n}`;
  });
}

/** Every command that ran, without the eval itself and the INFO that measured it. */
function commandsRun(before: CommandCalls, after: CommandCalls): Record<string, number> {
  const ran: Record<string, number> = {};
  for (const [command, calls] of Object.entries(after)) {
    if (command === "eval" || command === "evalsha" || command === "info") continue;
    const delta = calls - (before[command] ?? 0);
    if (delta !== 0) ran[command] = delta;
  }
  return ran;
}

async function serverMs(redis: RedisClient): Promise<number> {
  const [seconds, micros] = await redis.time();
  return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
}

describe("pending change keys", () => {
  // Catches: a pending change key or index key outside the run's {pNNN} tag, or in another format.
  it("puts the pending change and its index under the run's partition tag", () => {
    const ids = runIds(20, "keys");
    expect(ids.some((id) => id.length === 25)).toBe(true);
    expect(ids.some((id) => id.length === 26)).toBe(true);
    for (const id of ids) {
      const tag = partitionTag(runToPartition(id));
      expect(pendingChangeKey(id)).toBe(`feed:v1:pending:{${tag}}:${id}`);
      expect(pendingChangeIndexKeyForRun(id)).toBe(`feed:v1:index:{${tag}}`);
      expect(pendingChangeIndexKeyForRun(id)).toBe(pendingChangeIndexKey(runToPartition(id)));
    }
  });
});

describe("recording a pending change", () => {
  redisTest("keeps one pending change per run and sets no lifetime", async ({ redisOptions }) => {
    // Catches: a second index entry for a run, a moved first score, a lost create flag, or a lifetime.
    const redis = createRedisClient(redisOptions);
    try {
      const runId = "cpendingrecordrun00000001";
      const hashKey = pendingChangeKey(runId);
      const indexKey = pendingChangeIndexKeyForRun(runId);

      await record(redis, runId, "1", true);
      const first = await redis.hgetall(hashKey);
      expect(Object.keys(first).sort()).toEqual(["at", "create", "seq"]);
      expect(first.seq).toBe("1");
      expect(first.create).toBe("1");
      expect(first.at).toMatch(/^\d+$/);
      const firstAt = Number(first.at);
      expect(Math.abs(firstAt - Date.now())).toBeLessThan(5_000);
      expect(await redis.zrange(indexKey, 0, -1, "WITHSCORES")).toEqual([runId, first.at]);
      expect(await redis.pttl(hashKey)).toBe(-1);
      expect(await redis.pttl(indexKey)).toBe(-1);

      const deadline = Date.now() + 5_000;
      while ((await serverMs(redis)) <= firstAt) {
        if (Date.now() > deadline) throw new Error("server clock did not move");
      }

      await record(redis, runId, "2", false);
      const second = await redis.hgetall(hashKey);
      expect(Object.keys(second).sort()).toEqual(["at", "create", "seq"]);
      expect(second.seq).toBe("2");
      expect(second.create).toBe("1");
      expect(Number(second.at)).toBeGreaterThan(firstAt);
      expect(await redis.zrange(indexKey, 0, -1, "WITHSCORES")).toEqual([runId, first.at]);
      expect(await redis.pttl(hashKey)).toBe(-1);
      expect(await redis.pttl(indexKey)).toBe(-1);

      const raw = (await redis.call("HGETALL", hashKey)) as string[];
      expect(parsePendingChange(raw)).toEqual({
        changeSequence: 2n,
        committedAtMs: Number(second.at),
        includesCreation: true,
      });

      const otherRun = "cpendingrecordrun00000002";
      await record(redis, otherRun, "1", false);
      const other = await redis.hgetall(pendingChangeKey(otherRun));
      expect(Object.keys(other).sort()).toEqual(["at", "seq"]);
      const otherRaw = (await redis.call("HGETALL", pendingChangeKey(otherRun))) as string[];
      expect(parsePendingChange(otherRaw)?.includesCreation).toBe(false);
    } finally {
      await redis.quit();
    }
  });

  redisTest(
    "runs exactly one TIME, one ZADD and one HSET, in that order, per recorded write",
    async ({ redisOptions }) => {
      // Catches: an extra or reordered command per write, or one that grows with the partition's runs.
      const redis = createRedisClient(redisOptions);
      const monitor = await redis.monitor();
      const scripted: string[] = [];
      monitor.on("monitor", (_time: string, args: string[], source: string) => {
        if (source === "lua") scripted.push(args[0].toLowerCase());
      });
      try {
        const measure = async (runId: string) => {
          const counted: Record<string, number>[] = [];
          for (let seq = 1; seq <= 10; seq++) {
            const before = await commandCalls(redis);
            await record(redis, runId, String(seq), seq === 1);
            const after = await commandCalls(redis);
            if (seq === 1 || seq === 2 || seq === 10) counted.push(commandsRun(before, after));
          }
          return counted;
        };
        const expected = { time: 1, zadd: 1, hset: 1 };

        const lone = "cpendingcountrun000000001";
        expect(await measure(lone)).toEqual([expected, expected, expected]);

        const partition = runToPartition(lone);
        const others: string[] = [];
        for (let i = 0; others.length < 1_000; i++) {
          const id = `cpendingcountother${String(i).padStart(7, "0")}`;
          if (id !== lone && runToPartition(id) === partition) others.push(id);
        }
        const pipeline = redis.pipeline();
        for (const id of others) {
          pipeline.eval(
            RECORD_ONLY,
            2,
            pendingChangeKey(id),
            pendingChangeIndexKeyForRun(id),
            id,
            "1",
            "1"
          );
        }
        await pipeline.exec();
        expect(await redis.zcard(pendingChangeIndexKey(partition))).toBe(1_001);

        let crowded = "";
        for (let i = 0; !crowded; i++) {
          const id = `cpendingcountcrowd${String(i).padStart(7, "0")}`;
          if (runToPartition(id) === partition && !others.includes(id)) crowded = id;
        }
        expect(await measure(crowded)).toEqual([expected, expected, expected]);

        const writes = 10 + others.length + 10;
        const deadline = Date.now() + 10_000;
        while (scripted.length < writes * 3 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(scripted).toHaveLength(writes * 3);
        for (let i = 0; i < writes; i++) {
          expect(scripted.slice(i * 3, i * 3 + 3)).toEqual(["time", "zadd", "hset"]);
        }
      } finally {
        monitor.disconnect();
        await redis.quit();
      }
    }
  );

  redisTest("writes at as the server time in milliseconds", async ({ redisOptions }) => {
    // Catches: an at whose millisecond part is not zero-padded to three digits.
    const redis = createRedisClient(redisOptions);
    try {
      const runId = "cpendingattimerun00000001";
      let belowHundred = false;
      const deadline = Date.now() + 10_000;
      for (let seq = 1; !belowHundred; seq++) {
        if (Date.now() > deadline)
          throw new Error("no write landed in the first 100 ms of a second");
        const before = await serverMs(redis);
        await record(redis, runId, String(seq), false);
        const after = await serverMs(redis);
        const at = await redis.hget(pendingChangeKey(runId), "at");
        expect(Number(at)).toBeGreaterThanOrEqual(before);
        expect(Number(at)).toBeLessThanOrEqual(after);
        const sameSecond = Math.floor(before / 1000) === Math.floor(after / 1000);
        belowHundred = sameSecond && after % 1000 < 100;
      }
    } finally {
      await redis.quit();
    }
  });

  redisTest("answers whether a pending change exists", async ({ redisOptions }) => {
    // Catches: an overlap check that answers true or false regardless of the pending change.
    const redis = createRedisClient(redisOptions);
    try {
      const runId = "cpendingcheckrun000000001";
      const has = () => redis.eval(HAS_PENDING, 1, pendingChangeKey(runId));
      expect(await has()).toBe(0);
      await record(redis, runId, "1", true);
      expect(await has()).toBe(1);
      await redis.del(pendingChangeKey(runId));
      expect(await has()).toBe(0);
    } finally {
      await redis.quit();
    }
  });
});

describe("parsePendingChange", () => {
  // Catches: a malformed seq or at accepted as a change sequence or a time.
  it("refuses a malformed pending change and reads an empty one as none", () => {
    expect(parsePendingChange([])).toBeUndefined();
    expect(() => parsePendingChange(["seq", "1.5", "at", "1"])).toThrow(/seq/);
    expect(() => parsePendingChange(["seq", "-1", "at", "1"])).toThrow(/seq/);
    expect(() => parsePendingChange(["at", "1"])).toThrow(/seq/);
    expect(() => parsePendingChange(["seq", "1"])).toThrow(/at/);
    expect(() => parsePendingChange(["seq", "1", "at", "12.5"])).toThrow(/at/);
    expect(() => parsePendingChange(["seq", "1", "at", "abc"])).toThrow(/at/);
    expect(() => parsePendingChange(["seq", "1", "at", "-1"])).toThrow(/at/);
  });
});

/** `count` run ids in `partition`, none of them in `exclude`. */
function idsInPartition(partition: number, count: number, label: string, exclude: string[] = []) {
  const ids: string[] = [];
  for (let i = 0; ids.length < count; i++) {
    const id = `c${label.padEnd(16, "x").slice(0, 16)}${String(i).padStart(8, "0")}`;
    if (runToPartition(id) === partition && !exclude.includes(id)) ids.push(id);
  }
  return ids;
}

async function expectNoLifetime(redis: RedisClient, keys: string[]) {
  for (const key of keys) {
    if ((await redis.exists(key)) === 1) expect(await redis.pttl(key), key).toBe(-1);
  }
}

async function waitForServerClockPast(redis: RedisClient, ms: number) {
  const deadline = Date.now() + 5_000;
  while ((await serverMs(redis)) <= ms) {
    if (Date.now() > deadline) throw new Error("server clock did not move");
  }
}

describe("clearing a pending change", () => {
  redisTest(
    "clears only the change that was read, with its index entry, and sets no lifetime",
    async ({ redisOptions }) => {
      // Catches: a clear that ignores the sequence, the create field or the flags, compares as numbers, or leaves an index entry.
      const redis = createRedisClient(redisOptions);
      const store = new ClickhouseFeedStore(redis);
      try {
        const keysOf = (id: string) => [pendingChangeKey(id), pendingChangeIndexKeyForRun(id)];
        const landed = { changeSequence: 1n, rowLanded: true, creationLanded: true };

        // (a) the change read is cleared; another run's change in the partition is untouched.
        const [a, aOther] = idsInPartition(runToPartition("cfeedclearcasea"), 2, "clear-a");
        await record(redis, a, "1", true);
        await record(redis, aOther, "1", true);
        const otherBefore = await redis.hgetall(pendingChangeKey(aOther));
        const otherScore = await redis.zscore(pendingChangeIndexKeyForRun(aOther), aOther);
        expect(await store.clearPendingChange(a, landed)).toBe("cleared");
        expect(await redis.exists(pendingChangeKey(a))).toBe(0);
        expect(await redis.zscore(pendingChangeIndexKeyForRun(a), a)).toBeNull();
        expect(await redis.hgetall(pendingChangeKey(aOther))).toEqual(otherBefore);
        expect(await redis.zscore(pendingChangeIndexKeyForRun(aOther), aOther)).toBe(otherScore);
        await expectNoLifetime(redis, [...keysOf(a), ...keysOf(aOther)]);

        // (e) a second clear of the same read changes nothing.
        const indexBefore = await redis.zrange(pendingChangeIndexKeyForRun(a), 0, -1, "WITHSCORES");
        expect(await store.clearPendingChange(a, landed)).toBe("absent");
        expect(await redis.exists(pendingChangeKey(a))).toBe(0);
        expect(await redis.hgetall(pendingChangeKey(aOther))).toEqual(otherBefore);
        expect(await redis.zrange(pendingChangeIndexKeyForRun(a), 0, -1, "WITHSCORES")).toEqual(
          indexBefore
        );
        await expectNoLifetime(redis, [...keysOf(a), ...keysOf(aOther)]);

        // (b) a later write replaced the change that was read.
        const b = "cfeedclearcaseb0000000001";
        await record(redis, b, "1", false);
        const bScore = await redis.zscore(pendingChangeIndexKeyForRun(b), b);
        await record(redis, b, "2", false);
        expect(await store.clearPendingChange(b, { ...landed, creationLanded: false })).toBe(
          "kept"
        );
        expect(await redis.hget(pendingChangeKey(b), "seq")).toBe("2");
        expect(await redis.zscore(pendingChangeIndexKeyForRun(b), b)).toBe(bScore);
        await expectNoLifetime(redis, keysOf(b));

        // (c) the row landed but the creation did not.
        const c = "cfeedclearcasec0000000001";
        await record(redis, c, "1", true);
        expect(await store.clearPendingChange(c, { ...landed, creationLanded: false })).toBe(
          "kept"
        );
        expect(await redis.hget(pendingChangeKey(c), "create")).toBe("1");
        expect(await redis.zscore(pendingChangeIndexKeyForRun(c), c)).not.toBeNull();
        await expectNoLifetime(redis, keysOf(c));

        // (d) the creation landed but the row did not: only create goes.
        const d = "cfeedclearcased0000000001";
        await record(redis, d, "1", true);
        const dBefore = await redis.hgetall(pendingChangeKey(d));
        const dScore = await redis.zscore(pendingChangeIndexKeyForRun(d), d);
        expect(await store.clearPendingChange(d, { ...landed, rowLanded: false })).toBe("kept");
        expect(await redis.hgetall(pendingChangeKey(d))).toEqual({
          seq: dBefore.seq,
          at: dBefore.at,
        });
        expect(await redis.zscore(pendingChangeIndexKeyForRun(d), d)).toBe(dScore);
        await expectNoLifetime(redis, keysOf(d));

        // (f) an index entry left without its hash.
        const f = "cfeedclearcasef0000000001";
        await redis.zadd(pendingChangeIndexKeyForRun(f), 1, f);
        expect(await store.clearPendingChange(f, landed)).toBe("absent");
        expect(await redis.zscore(pendingChangeIndexKeyForRun(f), f)).toBeNull();
        await expectNoLifetime(redis, keysOf(f));

        // (g) sequences that are equal as Lua numbers but not as strings.
        const g = "cfeedclearcaseg0000000001";
        await record(redis, g, "9007199254740993", false);
        expect(
          await store.clearPendingChange(g, { ...landed, changeSequence: 9007199254740992n })
        ).toBe("kept");
        expect(await redis.hget(pendingChangeKey(g), "seq")).toBe("9007199254740993");
        await expectNoLifetime(redis, keysOf(g));
        expect(
          await store.clearPendingChange(g, { ...landed, changeSequence: 9007199254740993n })
        ).toBe("cleared");
        expect(await redis.exists(pendingChangeKey(g))).toBe(0);
        expect(await redis.zscore(pendingChangeIndexKeyForRun(g), g)).toBeNull();
        await expectNoLifetime(redis, keysOf(g));
      } finally {
        await redis.quit();
      }
    }
  );
});

describe("reading the pending change index", () => {
  redisTest("reads a bounded page at a time, oldest first", async ({ redisOptions }) => {
    // Catches: a read of the whole index, an unordered page, or an offset that never moves on.
    const redis = createRedisClient(redisOptions);
    const store = new ClickhouseFeedStore(redis);
    try {
      const p = runToPartition("cfeedreadpaged");
      const ids = idsInPartition(p, 25, "read-p");
      for (const id of ids) await record(redis, id, "1", true);

      const pages = [
        await store.readIndex(p, 0, 10),
        await store.readIndex(p, 10, 10),
        await store.readIndex(p, 20, 10),
      ];
      expect(pages.map((page) => [page.runIds.length, page.nextOffset])).toEqual([
        [10, 10],
        [10, 20],
        [5, 0],
      ]);
      const read = pages.flatMap((page) => page.runIds);
      expect([...read].sort()).toEqual([...ids].sort());
      const scores: number[] = [];
      for (const id of read) scores.push(Number(await redis.zscore(pendingChangeIndexKey(p), id)));
      for (let i = 1; i < scores.length; i++) {
        expect(scores[i]).toBeGreaterThanOrEqual(scores[i - 1]);
      }

      // A caller that clears what it reads, except three entries that cannot land.
      const q = (p + 1) % 256;
      const qIds = idsInPartition(q, 25, "read-q");
      for (const id of qIds) await record(redis, id, "1", true);
      const stuck = await redis.zrange(pendingChangeIndexKey(q), 0, 2);
      const seen = new Set<string>();
      let offset = 0;
      for (let reads = 0; reads < 3; reads++) {
        const page = await store.readIndex(q, offset, 10);
        for (const id of page.runIds) {
          seen.add(id);
          if (!stuck.includes(id)) {
            await store.clearPendingChange(id, {
              changeSequence: 1n,
              rowLanded: true,
              creationLanded: true,
            });
          }
        }
        offset = page.nextOffset;
      }
      expect(seen.size).toBe(25);

      expect(await store.readIndex((p + 2) % 256, 0, 10)).toEqual({ runIds: [], nextOffset: 0 });
      await expect(store.readIndex(p, 0, 0)).rejects.toThrow(/limit/);
      await expect(store.readIndex(p, 0, 2.5)).rejects.toThrow(/limit/);
      await expect(store.readIndex(p, -1, 10)).rejects.toThrow(/offset/);
      await expect(store.readIndex(p, 0.5, 10)).rejects.toThrow(/offset/);

      // The page is read with a bounded ZRANGE, never the whole index.
      const monitor = await redis.monitor();
      const ranges: string[][] = [];
      monitor.on("monitor", (_time: string, args: string[]) => {
        if (args[0].toLowerCase() === "zrange") ranges.push(args.slice(1));
      });
      try {
        await store.readIndex(p, 10, 10);
        const deadline = Date.now() + 5_000;
        while (ranges.length === 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(ranges).toEqual([[pendingChangeIndexKey(p), "10", "19"]]);
      } finally {
        monitor.disconnect();
      }
    } finally {
      await redis.quit();
    }
  });

  redisTest(
    "counts a partition's pending changes and gives the oldest",
    async ({ redisOptions }) => {
      // Catches: an oldest entry taken from the wrong end of the index, or a count that is not the index's.
      const redis = createRedisClient(redisOptions);
      const store = new ClickhouseFeedStore(redis);
      try {
        const p = runToPartition("cfeedsummary");
        const empty = await store.summary(p);
        expect(empty).toEqual({ count: 0 });
        expect(empty).not.toHaveProperty("oldestMs");

        const ids = idsInPartition(p, 300, "summary");
        await record(redis, ids[0], "1", true);
        const firstScore = Number(await redis.zscore(pendingChangeIndexKey(p), ids[0]));
        expect(await store.summary(p)).toEqual({ count: 1, oldestMs: firstScore });

        await waitForServerClockPast(redis, firstScore);
        await record(redis, ids[1], "1", true);
        const secondScore = Number(await redis.zscore(pendingChangeIndexKey(p), ids[1]));
        await waitForServerClockPast(redis, secondScore);
        const pipeline = redis.pipeline();
        for (const id of ids.slice(2)) {
          pipeline.eval(
            RECORD_ONLY,
            2,
            pendingChangeKey(id),
            pendingChangeIndexKey(p),
            id,
            "1",
            "1"
          );
        }
        await pipeline.exec();
        expect(await store.summary(p)).toEqual({ count: 300, oldestMs: firstScore });

        await store.clearPendingChange(ids[0], {
          changeSequence: 1n,
          rowLanded: true,
          creationLanded: true,
        });
        expect(await store.summary(p)).toEqual({ count: 299, oldestMs: secondScore });
      } finally {
        await redis.quit();
      }
    }
  );
});

describe("the feed's lease", () => {
  redisTest("one owner holds the one fleet-wide lease", async ({ redisOptions }) => {
    // Catches: a lease renewed or released by another owner, a lease per partition, or no lifetime.
    const redis = createRedisClient(redisOptions);
    const store = new ClickhouseFeedStore(redis);
    try {
      expect(feedLeaseKey()).toBe("feed:v1:lease");
      expect(await store.isLeaseHeld()).toBe(false);
      expect(await store.acquireOrRenewLease("A", 60_000)).toBe(true);
      const pttl = await redis.pttl(feedLeaseKey());
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(60_000);
      expect(await store.isLeaseHeld()).toBe(true);
      // The renewal extends the lifetime: wait until it has run down a little first.
      const renewDeadline = Date.now() + 5_000;
      let beforeRenew = pttl;
      while (beforeRenew > pttl - 50) {
        if (Date.now() > renewDeadline) throw new Error("the lease's lifetime did not run down");
        await new Promise((resolve) => setTimeout(resolve, 20));
        beforeRenew = await redis.pttl(feedLeaseKey());
      }
      expect(await store.acquireOrRenewLease("A", 60_000)).toBe(true);
      expect(await redis.pttl(feedLeaseKey())).toBeGreaterThan(beforeRenew);
      expect(await store.acquireOrRenewLease("B", 60_000)).toBe(false);
      await store.releaseLease("B");
      expect(await store.isLeaseHeld()).toBe(true);
      expect(await store.acquireOrRenewLease("B", 60_000)).toBe(false);
      await store.releaseLease("A");
      expect(await store.isLeaseHeld()).toBe(false);
      expect(await store.acquireOrRenewLease("B", 60_000)).toBe(true);
      expect(await store.isLeaseHeld()).toBe(true);
      await store.releaseLease("B");

      expect(await store.acquireOrRenewLease("A", 300)).toBe(true);
      const deadline = Date.now() + 5_000;
      while (!(await store.acquireOrRenewLease("B", 60_000))) {
        if (Date.now() > deadline) throw new Error("B never took the lease after A's expired");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await store.isLeaseHeld()).toBe(true);
      expect(await store.acquireOrRenewLease("A", 60_000)).toBe(false);
    } finally {
      await redis.quit();
    }
  });
});

describe("the feed store's commands", () => {
  redisTest("runs a constant number of commands and never scans", async ({ redisOptions }) => {
    // Catches: a read, count or clear whose commands grow with the partition's runs, or a scan.
    const redis = createRedisClient(redisOptions);
    const store = new ClickhouseFeedStore(redis);
    try {
      const counted = async (fn: () => Promise<unknown>) => {
        const before = await commandCalls(redis);
        await fn();
        return commandsRun(before, await commandCalls(redis));
      };
      const landed = { changeSequence: 1n, rowLanded: true, creationLanded: true };
      // Each measured alone among the partition's runs: the kept run is recorded last.
      const clears = async (partition: number, label: string) => {
        const [absent, cleared, kept] = idsInPartition(partition, 3, label, others);
        const absentRan = await counted(() => store.clearPendingChange(absent, landed));
        await record(redis, cleared, "1", true);
        const clearedRan = await counted(() => store.clearPendingChange(cleared, landed));
        await record(redis, kept, "2", true);
        const keptRan = await counted(() => store.clearPendingChange(kept, landed));
        expect(await redis.exists(pendingChangeKey(kept))).toBe(1);
        return { absent: absentRan, cleared: clearedRan, kept: keptRan };
      };

      const lone = runToPartition("cfeedcountlone");
      const crowded = (lone + 1) % 256;
      const others = idsInPartition(crowded, 1_000, "count-o");
      const alone = await clears(lone, "count-l");

      const pipeline = redis.pipeline();
      for (const id of others) {
        pipeline.eval(
          RECORD_ONLY,
          2,
          pendingChangeKey(id),
          pendingChangeIndexKey(crowded),
          id,
          "1",
          "1"
        );
      }
      await pipeline.exec();
      expect(await redis.zcard(pendingChangeIndexKey(crowded))).toBe(1_000);
      const amongOthers = await clears(crowded, "count-c");
      expect(amongOthers).toEqual(alone);

      for (const commands of Object.values(alone)) {
        for (const forbidden of ["scan", "keys", "zrangebyscore", "zscan"]) {
          expect(commands).not.toHaveProperty(forbidden);
        }
      }
      expect(await counted(() => store.readIndex(crowded, 0, 10))).toEqual({ zrange: 1 });
      expect(await counted(() => store.summary(crowded))).toEqual({ zcard: 1, zrange: 1 });
      expect(await counted(() => store.isLeaseHeld())).toEqual({ exists: 1 });
    } finally {
      await redis.quit();
    }
  });
});

describe.skipIf(!hasLocalRedisServer())("pending change on a cluster", () => {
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

  // Catches: a pending change key or index key in a different slot from the run's snapshot keys.
  it("puts both keys in the slot of the run's snapshot keys", () => {
    for (const id of runIds(20, "slots")) {
      const slot = keyslot(snapshotKeys(id).e);
      expect(keyslot(pendingChangeKey(id))).toBe(slot);
      expect(keyslot(pendingChangeIndexKeyForRun(id))).toBe(slot);
    }
  });

  // Catches: a recording script whose keys a cluster spreads over more than one slot.
  it("records in one slot, and the cluster refuses a key from another partition", async () => {
    const ids: string[] = [];
    const partitions = new Set<number>();
    for (let i = 0; ids.length < 64; i++) {
      const id = `cpendingslotrun${String(i).padStart(10, "0")}`;
      if (partitions.has(runToPartition(id))) continue;
      partitions.add(runToPartition(id));
      ids.push(id);
    }
    expect(partitions.size).toBeGreaterThanOrEqual(32);

    for (const id of ids) {
      await client.eval(
        RECORD_WITH_WRITE,
        3,
        `test:rec:{${tagOf(id)}}:${id}`,
        pendingChangeKey(id),
        pendingChangeIndexKeyForRun(id),
        id,
        "1"
      );
    }
    for (const id of ids) {
      expect(await client.exists(pendingChangeKey(id))).toBe(1);
      expect(await client.zrange(pendingChangeIndexKeyForRun(id), 0, -1)).toEqual([id]);
    }

    const id = ids[0];
    const otherTag = partitionTag((runToPartition(id) + 1) % 256);
    await expect(
      client.eval(
        RECORD_WITH_WRITE,
        3,
        `test:rec:{${otherTag}}:${id}`,
        pendingChangeKey(id),
        pendingChangeIndexKeyForRun(id),
        id,
        "2"
      )
    ).rejects.toThrow(/CROSSSLOT/);
  });

  // Catches: a store script or read whose keys a cluster spreads over more than one slot.
  it("reads, counts, clears and leases in one slot each", async () => {
    const recordedSlotTest = new Set<number>();
    for (let i = 0; recordedSlotTest.size < 64; i++) {
      recordedSlotTest.add(runToPartition(`cpendingslotrun${String(i).padStart(10, "0")}`));
    }
    const byPartition = new Map<number, string[]>();
    for (let i = 0, count = 0; count < 64; i++) {
      const id = `cfeedstoreslotrun${String(i).padStart(8, "0")}`;
      const p = runToPartition(id);
      if (recordedSlotTest.has(p)) continue;
      byPartition.set(p, [...(byPartition.get(p) ?? []), id]);
      count++;
    }
    expect(byPartition.size).toBeGreaterThanOrEqual(32);

    const store = new ClickhouseFeedStore(client);
    const ids = [...byPartition.values()].flat();
    for (const id of ids) {
      await client.eval(
        RECORD_ONLY,
        2,
        pendingChangeKey(id),
        pendingChangeIndexKeyForRun(id),
        id,
        "1",
        "1"
      );
    }
    for (const [p, runs] of byPartition) {
      const ranked: Array<[number, string]> = [];
      for (const id of runs)
        ranked.push([Number(await client.zscore(pendingChangeIndexKey(p), id)), id]);
      ranked.sort(([sa, a], [sb, b]) => sa - sb || (a < b ? -1 : 1));
      expect((await store.readIndex(p, 0, 10)).runIds).toEqual(ranked.map(([, id]) => id));
      expect((await store.summary(p)).count).toBe(runs.length);
    }

    const landed = { changeSequence: 1n, rowLanded: true, creationLanded: true };
    for (const id of ids) {
      expect(await store.clearPendingChange(id, landed)).toBe("cleared");
      expect(await client.exists(pendingChangeKey(id))).toBe(0);
      expect(await client.zscore(pendingChangeIndexKeyForRun(id), id)).toBeNull();
    }
    for (const id of ids) {
      expect(await store.clearPendingChange(id, landed)).toBe("absent");
    }

    expect(await store.acquireOrRenewLease("A", 60_000)).toBe(true);
    const pttl = await client.pttl(feedLeaseKey());
    expect(pttl).toBeGreaterThan(0);
    expect(pttl).toBeLessThanOrEqual(60_000);
    expect(await store.isLeaseHeld()).toBe(true);
    expect(await store.acquireOrRenewLease("A", 60_000)).toBe(true);
    expect(await store.acquireOrRenewLease("B", 60_000)).toBe(false);
    await store.releaseLease("B");
    expect(await store.isLeaseHeld()).toBe(true);
    await store.releaseLease("A");
    expect(await store.isLeaseHeld()).toBe(false);
    expect(await store.acquireOrRenewLease("B", 60_000)).toBe(true);
    await store.releaseLease("B");
    expect(await store.isLeaseHeld()).toBe(false);
  });
});
