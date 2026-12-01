// The outflow's reader of its partition streams: the group, a bounded claim, and the settles.
// Single-node Redis from testcontainers; slot behaviour on a throwaway local cluster.
import {
  createRedisClient,
  createRedisClusterClient,
  type Cluster,
  type RedisClient,
  type RedisOptions,
} from "@internal/redis";
import {
  hasLocalRedisServer,
  redisTest,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { Logger } from "@trigger.dev/core/logger";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OUTFLOW_MARK_LUA, outflowMarkKey, outflowStreamKey } from "./outflowMark.js";
import { OutflowStream } from "./outflowStream.js";
import { runToPartition } from "./snapshotKeys.js";
import { callsBetween, commandCalls, type CommandCalls } from "./testFixtures/redisCommandStats.js";

const SET_MARK = `${OUTFLOW_MARK_LUA}
outflowSetMark(KEYS[1], KEYS[2], ARGV[1], ARGV[2])
return 1`;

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
    outflowStreamKey(runToPartition(runId)),
    runId,
    organizationId
  );
}

async function streamIds(redis: RedisClient, partition: number): Promise<string[]> {
  const rows = await redis.xrange(outflowStreamKey(partition), "-", "+");
  return rows.map((row) => row[0]);
}

async function pendingIds(redis: RedisClient, partition: number): Promise<string[]> {
  const rows = (await redis.xpending(
    outflowStreamKey(partition),
    "outflow",
    "-",
    "+",
    2000
  )) as Array<[string]>;
  return rows.map((row) => row[0]);
}

// Every command that ran between two snapshots, with its count. The later snapshot counts the
// earlier one's INFO.
function commandsBetween(before: CommandCalls, after: CommandCalls) {
  return Object.fromEntries(
    Object.keys(after)
      .map((command) => [command, callsBetween(before, after, command)] as const)
      .filter(([, calls]) => calls !== 0)
  );
}

// Every single-node case: the stream is read without SCAN or KEYS.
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

describe("outflow stream", () => {
  // Catches: a claim that reads more than its count, issues any command but one read, or parses an
  // entry wrong.
  redisTest("claims at most its count in one read", async ({ redisOptions }) => {
    await withRedis(redisOptions, async (redis) => {
      const stream = new OutflowStream(redis);
      const partition = 17;
      const runIds = idsInPartition(partition, 1000, "outflowclaim");
      const pipeline = redis.pipeline();
      for (const runId of runIds) {
        pipeline.eval(
          SET_MARK,
          2,
          outflowMarkKey(runId),
          outflowStreamKey(partition),
          runId,
          `org_${runId}`
        );
      }
      await pipeline.exec();

      await expect(stream.claim(partition, "c1", 100)).rejects.toThrow(/NOGROUP/);
      await stream.ensureGroup(partition);
      await stream.ensureGroup(partition);

      const before = await commandCalls(redis);
      const claim = await stream.claim(partition, "c1", 100);
      const after = await commandCalls(redis);
      expect(commandsBetween(before, after)).toEqual({ xreadgroup: 1, info: 1 });
      expect(claim.entries).toHaveLength(100);
      expect(claim.malformed).toEqual([]);
      const summary = (await redis.xpending(outflowStreamKey(partition), "outflow")) as unknown[];
      expect(Number(summary[0])).toBe(100);
      for (const entry of claim.entries) {
        expect(entry.partition).toBe(partition);
        expect(entry.organizationId).toBe(`org_${entry.runId}`);
        expect(await redis.get(outflowMarkKey(entry.runId))).toBe(entry.entryId);
      }
      expect(claim.entries.map((entry) => entry.runId)).toEqual(runIds.slice(0, 100));
      const next = await stream.claim(partition, "c1", 7);
      expect(next.entries.map((entry) => entry.runId)).toEqual(runIds.slice(100, 107));

      const empty = 18;
      await stream.ensureGroup(empty);
      expect(await stream.claim(empty, "c1", 100)).toEqual({ entries: [], malformed: [] });
    });
  });

  // Catches: a malformed entry left pending with no owner, or settled so that a mark is left naming a
  // deleted entry and the run is never listed again.
  redisTest("settles and reports each malformed entry", async ({ redisOptions }) => {
    await withRedis(redisOptions, async (redis) => {
      const warned: Array<{ message: string; fields?: Record<string, unknown> }> = [];
      const logger = new (class extends Logger {
        override warn(message: string, ...args: Array<Record<string, unknown> | undefined>) {
          warned.push({ message, fields: args[0] });
        }
      })("OutflowStreamTest", "warn");
      const stream = new OutflowStream(redis, { logger });
      const partition = 40;
      const key = outflowStreamKey(partition);
      const [good1, good2, noOrganizationRun, emptyOrganizationRun] = idsInPartition(
        partition,
        4,
        "outflowmalformed"
      );
      const [otherRun] = idsInPartition(41, 1, "outflowother");
      await setMark(redis, otherRun!, "org_other");
      const otherMark = await redis.get(outflowMarkKey(otherRun!));

      await setMark(redis, good1!, "org_a");
      const noOrganization = (await redis.xadd(key, "*", "runId", noOrganizationRun!)) as string;
      await setMark(redis, good2!, "org_a");
      const noRun = (await redis.xadd(key, "*", "organizationId", "org_a")) as string;
      const otherPartition = (await redis.xadd(
        key,
        "*",
        "runId",
        otherRun!,
        "organizationId",
        "org_other"
      )) as string;
      // Stands for a caller that broke the rule: an empty organisation id, and the mark naming it.
      const emptyOrganization = (await redis.eval(
        `local id = redis.call('XADD', KEYS[2], '*', 'runId', ARGV[1], 'organizationId', '')
redis.call('SET', KEYS[1], id)
return id`,
        2,
        outflowMarkKey(emptyOrganizationRun!),
        key,
        emptyOrganizationRun!
      )) as string;

      await stream.ensureGroup(partition);
      const claim = await stream.claim(partition, "c1", 100);

      expect(claim.entries.map((entry) => entry.runId)).toEqual([good1, good2]);
      const malformedIds = [noOrganization, noRun, otherPartition, emptyOrganization];
      expect(claim.malformed).toEqual(
        malformedIds.map((entryId) => ({ entryId, partition, streamKey: key }))
      );
      expect(warned.map((log) => log.fields)).toEqual(
        malformedIds.map((entryId) => ({ streamKey: key, entryId }))
      );
      const remaining = await streamIds(redis, partition);
      const pending = await pendingIds(redis, partition);
      for (const entryId of malformedIds) {
        expect(remaining).not.toContain(entryId);
        expect(pending).not.toContain(entryId);
      }
      expect(pending).toEqual(claim.entries.map((entry) => entry.entryId));
      expect(await redis.get(outflowMarkKey(otherRun!))).toBe(otherMark);

      expect(await redis.exists(outflowMarkKey(emptyOrganizationRun!))).toBe(0);
      await setMark(redis, emptyOrganizationRun!, "org_a");
      const relisted = (await redis.xrange(key, "-", "+")) as Array<[string, string[]]>;
      const forRun = relisted.filter(([, fields]) => fields[1] === emptyOrganizationRun);
      expect(forRun).toHaveLength(1);
      expect(await redis.get(outflowMarkKey(emptyOrganizationRun!))).toBe(forRun[0]![0]);
    });
  });

  // Catches: a not-held run's entry left pending because another consumer holds it, a settle that is
  // not safe to repeat, or an entry the mark names left behind.
  redisTest(
    "settles a not-held run's entry whichever consumer holds it",
    async ({ redisOptions }) => {
      await withRedis(redisOptions, async (redis) => {
        const stream = new OutflowStream(redis);
        const partition = 50;
        const key = outflowStreamKey(partition);
        const [runId, stoppedRun] = idsInPartition(partition, 2, "outflownotheld");
        await setMark(redis, runId!, "org_a");
        await stream.ensureGroup(partition);
        const [entry] = (await stream.claim(partition, "c1", 10)).entries;
        await redis.xautoclaim(key, "outflow", "c2", 0, "0");
        const owners = (await redis.xpending(key, "outflow", "-", "+", 10)) as Array<
          [string, string]
        >;
        expect(owners).toEqual([[entry!.entryId, "c2", expect.anything(), expect.anything()]]);

        await stream.clearAndSettle(entry!);
        expect(await streamIds(redis, partition)).toEqual([]);
        expect(await pendingIds(redis, partition)).toEqual([]);
        expect(await redis.exists(outflowMarkKey(runId!))).toBe(0);
        await stream.clearAndSettle(entry!);
        expect(await streamIds(redis, partition)).toEqual([]);
        expect(await redis.exists(outflowMarkKey(runId!))).toBe(0);

        // A stopped script left an entry with no mark; the run's mark names its later entry.
        await redis.xadd(key, "*", "runId", stoppedRun!, "organizationId", "org_a");
        await setMark(redis, stoppedRun!, "org_a");
        const claimed = (await stream.claim(partition, "c1", 10)).entries;
        expect(claimed).toHaveLength(2);
        expect(await redis.get(outflowMarkKey(stoppedRun!))).toBe(claimed[1]!.entryId);
        await stream.clearAndSettle(claimed[0]!);
        expect(await streamIds(redis, partition)).toEqual([]);
        expect(await pendingIds(redis, partition)).toEqual([]);
        expect(await redis.exists(outflowMarkKey(stoppedRun!))).toBe(0);
      });
    }
  );
});

describe.skipIf(!hasLocalRedisServer() || process.env.RUN_REDIS_CLUSTER_TEST !== "1")(
  "outflow stream on a cluster",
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

    // Catches: a claim or settle script whose keys a cluster spreads over more than one slot.
    it("claims and settles in one slot per script", async () => {
      const stream = new OutflowStream(client);
      const runIds = Array.from({ length: 64 }, (_, i) => `outflowcluster${i}`);
      const partitions = [...new Set(runIds.map(runToPartition))];
      expect(partitions.length).toBeGreaterThanOrEqual(32);
      for (const runId of runIds) await setMark(client, runId, "org_a");
      const [foreign] = idsInPartition((partitions[0]! + 1) % 256, 1, "outflowforeign");
      await client.xadd(
        outflowStreamKey(partitions[0]!),
        "*",
        "runId",
        foreign!,
        "organizationId",
        "org_a"
      );

      let entries = 0;
      let malformed = 0;
      for (const partition of partitions) {
        await stream.ensureGroup(partition);
        const claim = await stream.claim(partition, "c1", 100);
        malformed += claim.malformed.length;
        for (const entry of claim.entries) {
          await stream.clearAndSettle(entry);
          entries++;
        }
      }
      expect(entries).toBe(64);
      expect(malformed).toBe(1);
      for (const partition of partitions) expect(await streamIds(client, partition)).toEqual([]);
    });
  }
);
