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
  PENDING_CHANGE_LUA,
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
});
