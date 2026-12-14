import { createRedisClient } from "@internal/redis";
import { redisTest } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { Logger } from "@trigger.dev/core/logger";
import { Decimal } from "@trigger.dev/database";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect } from "vitest";
import { FairQueueSelectionStrategy } from "../fairQueueSelectionStrategy.js";
import { RunQueue } from "../index.js";
import { RunQueueFullKeyProducer } from "../keyProducer.js";
import type { InputPayload } from "../types.js";

const keys = new RunQueueFullKeyProducer();

const env = {
  id: "e1234",
  type: "DEVELOPMENT" as const,
  maximumConcurrencyLimit: 100_000,
  concurrencyLimitBurstFactor: new Decimal(2.0),
  project: { id: "p1234" },
  organization: { id: "o1234" },
};

const QUEUE = "task/my-task";
const OTHER_QUEUE = "task/other-task";
const GATE = "tenant-gate";
const GATE_B = "second-gate";
const KEY_PREFIX = "runqueue:test:";
const A = [{ queue: GATE, concurrencyKey: "A" }];
const B = [{ queue: GATE_B, concurrencyKey: "B" }];

type Gates = Array<{ queue: string; concurrencyKey?: string }>;
type Park = {
  rechecksPerSecond?: number;
  maxMs?: number;
  /** The runtime switch; on when omitted, not passed at all when null. */
  active?: (() => boolean) | null;
};

function createQueue(
  redisContainer: any,
  park?: Park,
  skipAhead = true,
  overrides: Record<string, unknown> = {}
) {
  const redis = {
    keyPrefix: KEY_PREFIX,
    host: redisContainer.getHost(),
    port: redisContainer.getPort(),
  };
  return new RunQueue({
    name: "rq",
    tracer: trace.getTracer("rq"),
    workers: 1,
    defaultEnvConcurrency: 100_000,
    logger: new Logger("RunQueue", "error"),
    retryOptions: {
      maxAttempts: 5,
      factor: 1.1,
      minTimeoutInMs: 100,
      maxTimeoutInMs: 1000,
      randomize: true,
    },
    keys,
    masterQueueConsumersDisabled: true,
    workerOptions: { disabled: true },
    totalConcurrencyEnabled: true,
    gatesEnabled: true,
    gateSkipAhead: {
      enabled: skipAhead,
      park: park && {
        active: park.active === null ? undefined : (park.active ?? (() => true)),
        rechecksPerSecond: park.rechecksPerSecond,
        maxMs: () => park.maxMs,
      },
    },
    queueSelectionStrategy: new FairQueueSelectionStrategy({ redis, keys }),
    redis,
    ...overrides,
  } as any) as any;
}

async function enqueue(
  queue: any,
  runId: string,
  session: string,
  timestamp: number,
  gates?: Gates,
  extra: Partial<InputPayload> = {},
  queueName = QUEUE
) {
  const message: InputPayload = {
    runId,
    taskIdentifier: queueName,
    orgId: env.organization.id,
    projectId: env.project.id,
    environmentId: env.id,
    environmentType: "DEVELOPMENT",
    queue: queueName,
    concurrencyKey: session,
    timestamp,
    attempt: 0,
    gates,
    ...extra,
  };
  await queue.enqueueMessage({ env, message, workerQueue: env.id, skipDequeueProcessing: true });
}

async function raw<T>(redisContainer: any, fn: (redis: any) => Promise<T>): Promise<T> {
  const redis = createRedisClient({
    host: redisContainer.getHost(),
    port: redisContainer.getPort(),
  });
  try {
    return await fn(redis);
  } finally {
    await redis.quit();
  }
}

const shard = () => keys.masterQueueShardForEnvironment(env.id, 2);
const masterKey = () => `${KEY_PREFIX}${keys.masterQueueKeyForShard(shard())}`;
const ckIndex = (queueName = QUEUE) =>
  `${KEY_PREFIX}${keys.ckIndexKeyFromQueue(keys.queueKey(env, queueName))}`;
const pool = (gate = GATE, key = "A") =>
  `${KEY_PREFIX}${keys.queueKey(env, gate)}:ck:${key}:currentConcurrency`;
const ack = (queue: any, runId: string) =>
  queue.acknowledgeMessage(
    { orgId: env.organization.id, environmentId: env.id, messageId: runId },
    { skipDequeueProcessing: true }
  );
/** The waiters zset of GATE's per-key pool `key`. */
const waiters = (gate = GATE, key = "A") =>
  `${KEY_PREFIX}${keys.queueKey(env, gate)}:ckWaiters:${key}`;
/** The environment's parked marker, set by every park; wakes return at once without it. */
const gateParked = () => `${KEY_PREFIX}${keys.queueKey(env, GATE).split(":queue:")[0]}:gateParked`;
/** The busy marker of GATE's per-key pool `key`, set by parks at or above the park rate. */
const parkBusy = (gate = GATE, key = "A") =>
  `${KEY_PREFIX}${keys.queueKey(env, gate)}:ckParkBusy:${key}`;

/** The sub-queue's ckIndex score, or null when it is not in the index. */
const ckScore = (redisContainer: any, session: string) =>
  raw(redisContainer, async (redis) => {
    const score = await redis.zscore(ckIndex(), keys.queueKey(env, QUEUE, session));
    return score === null ? null : Number(score);
  });

/** A dequeue that reads the master queue as it stands, so a sub-queue is only read once due. */
async function dequeue(queue: any): Promise<string[]> {
  return (await queue.testDequeueFromMasterQueue(shard(), env.id, 10)).map((m: any) => m.messageId);
}

/** A dequeue of `queueName` with its master-queue entry and every sub-queue made due. */
async function dequeueDue(queue: any, redisContainer: any, queueName = QUEUE): Promise<string[]> {
  await raw(redisContainer, async (redis) => {
    const now = Date.now();
    for (const name of await redis.zrangebyscore(ckIndex(queueName), now, "+inf")) {
      if (!name.includes(":ck:idle-")) await redis.zadd(ckIndex(queueName), now - 60_000, name);
    }
    await redis.zadd(masterKey(), 0, keys.toCkWildcard(keys.queueKey(env, queueName, "any")));
  });
  return dequeue(queue);
}

/** Dequeues until something is served or the deadline passes. */
async function dequeueUntilServed(queue: any, deadlineMs: number): Promise<string[]> {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const served = await dequeue(queue);
    if (served.length > 0 || Date.now() > deadline) return served;
    await sleep(50);
  }
}

/** A run on `holderQueue` holds the one slot of `gates`' pool. */
async function hold(
  queue: any,
  redisContainer: any,
  runId = "holder",
  gates: Gates = A,
  holderQueue = OTHER_QUEUE,
  extra: Partial<InputPayload> = {}
) {
  await queue.updateQueueConcurrencyLimits(env, QUEUE, 50);
  await queue.updateQueueConcurrencyLimits(env, OTHER_QUEUE, 50);
  await enqueue(queue, runId, `hold-${runId}`, Date.now() - 500_000, gates, extra, holderQueue);
  expect(await dequeueDue(queue, redisContainer, holderQueue)).toEqual([runId]);
}

/**
 * Ten idle sub-queues on QUEUE not due for an hour, so a queue parking at one re-check a
 * second parks a blocked sub-queue for about ten seconds.
 */
const addIdleSubQueues = (redisContainer: any) =>
  raw(redisContainer, async (redis) => {
    for (let i = 0; i < 10; i++) {
      await redis.zadd(ckIndex(), Date.now() + 3_600_000, keys.queueKey(env, QUEUE, `idle-${i}`));
    }
  });

/** GATE's pool A (limit 1) is held, and `blocked` sessions a0, a1, ... of QUEUE wait on it. */
async function blockTenantA(
  queue: any,
  redisContainer: any,
  blocked: number,
  holderQueue = OTHER_QUEUE,
  holderExtra: Partial<InputPayload> = {}
) {
  await queue.updateQueueConcurrencyLimits(env, GATE, 1);
  await hold(queue, redisContainer, "holder", A, holderQueue, holderExtra);
  await addIdleSubQueues(redisContainer);
  const t0 = Date.now() - 100_000;
  for (let i = 0; i < blocked; i++) await enqueue(queue, `a${i}`, `a-session-${i}`, t0 + i, A);
}

/** A meter to give a queue, and the gate park metrics it has recorded so far. */
function parkMetrics() {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
  const provider = new MeterProvider({ readers: [reader] });
  const metric = (name: string) =>
    exporter
      .getMetrics()
      .flatMap((r) => r.scopeMetrics)
      .flatMap((s) => s.metrics)
      .findLast((m) => m.descriptor.name === name);
  /** A counter's totals keyed by one attribute. */
  const byAttribute = (name: string, attribute: string) => {
    const counts: Record<string, number> = {};
    for (const point of metric(name)?.dataPoints ?? []) {
      counts[String(point.attributes[attribute])] = Number(point.value);
    }
    return counts;
  };
  return {
    meter: provider.getMeter("run-queue-test"),
    shutdown: () => provider.shutdown(),
    read: async () => {
      await reader.forceFlush();
      const backlog = metric("runqueue.gate.park.backlog")?.dataPoints[0]?.value as
        | { count: number; min?: number; max?: number }
        | undefined;
      return {
        blocks: byAttribute("runqueue.gate.park.blocks", "outcome"),
        length: byAttribute("runqueue.gate.park.length", "bucket"),
        backlog: backlog
          ? { count: backlog.count, min: backlog.min, max: backlog.max }
          : { count: 0 },
      };
    },
  };
}

/**
 * A tracer that records each span's attributes by name and otherwise does what the global
 * (no-op) tracer does, so a test can read what a dequeue put on its span.
 */
function recordingTracer() {
  const base = trace.getTracer("rq");
  const spans: Array<Record<string, unknown>> = [];
  const tracer = {
    startSpan: base.startSpan.bind(base),
    startActiveSpan: (name: string, ...args: any[]) => {
      const fn = args[args.length - 1];
      return (base.startActiveSpan as any)(name, ...args.slice(0, -1), (span: any) => {
        const seen: Record<string, unknown> = { name };
        spans.push(seen);
        const recording: any = new Proxy(span, {
          get(target, prop) {
            if (prop === "setAttribute") {
              return (key: string, value: unknown) => {
                seen[key] = value;
                return recording;
              };
            }
            if (prop === "setAttributes") {
              return (attributes: Record<string, unknown>) => {
                Object.assign(seen, attributes);
                return recording;
              };
            }
            const value = target[prop];
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        return fn(recording);
      });
    },
  };
  return { tracer, spans };
}

const waitersKeys = (redisContainer: any): Promise<string[]> =>
  raw(redisContainer, (redis) => redis.keys(`${KEY_PREFIX}*aiters*`));

describe("gate park", () => {
  // Catches: a blocked sub-queue kept on the 1s retry, or parked without waiting on its pool.
  redisTest(
    "a blocked sub-queue is parked by backlog size and waits on its pool",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
      try {
        await blockTenantA(queue, redisContainer, 5);
        const before = Date.now();
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        // Fifteen waiting (ten not yet due plus the five read) at one a second: 15s, its 14s above
        // the 1s floor spread by a quarter either way.
        for (let i = 0; i < 5; i++) {
          const score = (await ckScore(redisContainer, `a-session-${i}`))!;
          expect(score).toBeGreaterThan(before + 11_000);
          expect(score).toBeLessThanOrEqual(Date.now() + 1000 + 14_000 * 1.25);
        }
        const members = await raw(redisContainer, (redis) => redis.zrange(waiters(), 0, -1));
        expect(members).toHaveLength(5);
        expect(members[0]).toBe(`${keys.masterQueueKeyForShard(shard())}|${QUEUE}:ck:a-session-0`);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a block on a queue with a small backlog parked anyway, paying for a waiter entry
  // and its upkeep for a park no longer than the retry.
  redisTest(
    "a block on a queue with fewer waiting than the park rate keeps the 1s retry and records no waiter",
    async ({ redisContainer }) => {
      // Ten waiting, below the default rate of 50.
      const queue = createQueue(redisContainer, {});
      try {
        await blockTenantA(queue, redisContainer, 5);
        const before = Date.now();
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        for (let i = 0; i < 5; i++) {
          const score = (await ckScore(redisContainer, `a-session-${i}`))!;
          expect(score).toBeGreaterThanOrEqual(before + 1000);
          expect(score).toBeLessThanOrEqual(Date.now() + 1000);
        }
        expect(await waitersKeys(redisContainer)).toEqual([]);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: the threshold set too high, so a backlog at the park rate is not parked.
  redisTest(
    "a block on a queue with at least the park rate waiting is parked",
    async ({ redisContainer }) => {
      // Ten waiting at five a second: a 2s park, spread by a quarter either way above the floor.
      const queue = createQueue(redisContainer, { rechecksPerSecond: 5 });
      try {
        await blockTenantA(queue, redisContainer, 3);
        const before = Date.now();
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        for (let i = 0; i < 3; i++) {
          const score = (await ckScore(redisContainer, `a-session-${i}`))!;
          expect(score).toBeGreaterThan(before + 1000);
        }
        expect(await raw(redisContainer, (redis) => redis.zcard(waiters()))).toBe(3);
        // The pool is busy for twice the longest park (60s by default).
        const busyTtl = await raw(redisContainer, (redis) => redis.pttl(parkBusy()));
        expect(busyTtl).toBeGreaterThan(110_000);
        expect(busyTtl).toBeLessThanOrEqual(120_000);

        // A marker with more than one longest park left is not rewritten by the next park; one
        // with less is renewed to two.
        await raw(redisContainer, (redis) => redis.pexpire(parkBusy(), 90_000));
        await enqueue(queue, "a3", "a-session-3", Date.now() - 50_000, A);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        expect(await raw(redisContainer, (redis) => redis.pttl(parkBusy()))).toBeLessThanOrEqual(
          90_000
        );
        await raw(redisContainer, (redis) => redis.pexpire(parkBusy(), 30_000));
        await enqueue(queue, "a4", "a-session-4", Date.now() - 50_000, A);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        expect(await raw(redisContainer, (redis) => redis.pttl(parkBusy()))).toBeGreaterThan(
          110_000
        );
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: the threshold moved from "fewer than the rate" to "at most the rate", so a queue
  // with exactly the rate waiting records no waiter (both park and retry last 1s there).
  redisTest(
    "a block on a queue with exactly the park rate waiting is parked",
    async ({ redisContainer }) => {
      // Eleven at eleven a second: ten idle waiting plus the one blocked sub-queue being read.
      const queue = createQueue(redisContainer, { rechecksPerSecond: 11 });
      try {
        await blockTenantA(queue, redisContainer, 1);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        expect(await raw(redisContainer, (redis) => redis.zcard(waiters()))).toBe(1);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a backlog blocked all at once counted as nothing waiting (its retries come due
  // together, so the not-yet-due count stays near zero), so it never parks and is never woken.
  redisTest(
    "a backlog blocked all at once at or above the park rate is parked and woken",
    async ({ redisContainer }) => {
      // Default rate 50: 60 blocked plus the helper's 10 idle sub-queues.
      const queue = createQueue(redisContainer, {});
      try {
        await blockTenantA(queue, redisContainer, 60);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        // A second round as a consumer reads it a second later: all 60 are due together.
        await sleep(1_100);
        expect(await dequeue(queue)).toEqual([]);
        expect(await raw(redisContainer, (redis) => redis.zcard(waiters()))).toBe(60);

        await ack(queue, "holder");
        expect(await dequeue(queue)).toEqual(["a0"]);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: sub-queues this dequeue already backed off at their own key limit counted twice
  // (once as read, once as not yet due), so a lone gate block below the rate parks and marks
  // its pool busy instead of taking the retry.
  redisTest(
    "sub-queues backed off earlier in the dequeue are counted once towards the park rate",
    async ({ redisContainer }) => {
      // Default rate 50: 25 sub-queues at their own key limit, then one gate-blocked sub-queue.
      const queue = createQueue(redisContainer, {});
      try {
        await queue.updateQueueConcurrencyLimits(env, GATE, 1);
        await hold(queue, redisContainer);
        await queue.updateQueueConcurrencyLimits(env, QUEUE, 1);
        const t0 = Date.now() - 100_000;
        for (let i = 0; i < 25; i++) {
          await enqueue(queue, `s${i}-1`, `self-${i}`, t0 + i);
          await enqueue(queue, `s${i}-2`, `self-${i}`, t0 + 100 + i);
        }
        // Admit each key's first run, so every key sits at its own limit of one.
        const admitted: string[] = [];
        for (let pass = 0; pass < 10 && admitted.length < 25; pass++) {
          admitted.push(...(await dequeueDue(queue, redisContainer)));
        }
        expect(admitted.sort()).toEqual(Array.from({ length: 25 }, (_, i) => `s${i}-1`).sort());
        await enqueue(queue, "a0", "a-session-0", t0 + 200, A);

        // One dequeue reads the 25 keys first (older scores), backs each off into the future at
        // its own limit, then reaches a0, blocked at the full pool. 25 backed off plus a0 itself
        // is 26 waiting: below the rate, so a0 takes the retry.
        await raw(redisContainer, async (redis) => {
          const now = Date.now();
          for (let i = 0; i < 25; i++) {
            await redis.zadd(ckIndex(), now - 60_000 + i, keys.queueKey(env, QUEUE, `self-${i}`));
          }
          await redis.zadd(ckIndex(), now - 30_000, keys.queueKey(env, QUEUE, "a-session-0"));
          await redis.zadd(masterKey(), 0, keys.toCkWildcard(keys.queueKey(env, QUEUE, "any")));
        });
        expect(await dequeue(queue)).toEqual([]);
        // Every self key was read and backed off, so a0 really came after them.
        for (let i = 0; i < 25; i++) {
          expect(await ckScore(redisContainer, `self-${i}`)).toBeGreaterThan(Date.now());
        }
        expect(await waitersKeys(redisContainer)).toEqual([]);
        expect(await raw(redisContainer, (redis) => redis.exists(parkBusy()))).toBe(0);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: the retry below the rate scheduled past the head's TTL, holding back the runs
  // behind an expiring head for up to a second when a park would not have.
  redisTest(
    "a block below the park rate retries no later than the head's TTL",
    async ({ redisContainer }) => {
      // Ten waiting, below the default rate of 50.
      const queue = createQueue(redisContainer, {});
      try {
        await blockTenantA(queue, redisContainer, 0);
        const ttlExpiresAt = Date.now() + 400;
        await enqueue(queue, "a0", "a-session-0", Date.now() - 50_000, A, { ttlExpiresAt });
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        const score = (await ckScore(redisContainer, "a-session-0"))!;
        expect(score).toBeLessThanOrEqual(ttlExpiresAt);
        expect(await waitersKeys(redisContainer)).toEqual([]);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: the last keys of a draining backlog dropped to the 1s retry once wakes have popped
  // its waiters empty, so freed slots sit idle until the retry comes round; or parks below the
  // rate keeping the pool busy for good.
  redisTest(
    "a busy pool keeps parking its keys below the park rate after its waiters are emptied, without extending the marker",
    async ({ redisContainer }) => {
      // Ten waiting at five a second parks and creates the pool's waiters.
      const queue = createQueue(redisContainer, { rechecksPerSecond: 5 });
      try {
        await blockTenantA(queue, redisContainer, 3);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        expect(await raw(redisContainer, (redis) => redis.zcard(waiters()))).toBe(3);

        // The backlog drains below the rate, wakes have popped its waiters empty (Redis then
        // removes the zset), a new key blocks, and the busy marker has 5s left.
        await raw(redisContainer, async (redis) => {
          for (let i = 0; i < 10; i++) {
            await redis.zrem(ckIndex(), keys.queueKey(env, QUEUE, `idle-${i}`));
          }
          await redis.del(waiters());
          await redis.pexpire(parkBusy(), 5_000);
        });
        await enqueue(queue, "a3", "a-session-3", Date.now() - 50_000, A);
        const before = Date.now();
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);

        const members: string[] = await raw(redisContainer, (redis) =>
          redis.zrange(waiters(), 0, -1)
        );
        expect(members).toHaveLength(4);
        expect(members.some((m) => m.endsWith(":ck:a-session-3"))).toBe(true);
        // Parked for the 1s floor; the marker left as it was; the recreated waiters expire.
        const score = (await ckScore(redisContainer, "a-session-3"))!;
        expect(score).toBeGreaterThanOrEqual(before + 1000);
        expect(score).toBeLessThanOrEqual(Date.now() + 1000);
        expect(await raw(redisContainer, (redis) => redis.pttl(parkBusy()))).toBeLessThanOrEqual(
          5_000
        );
        const waitersTtl = await raw(redisContainer, (redis) => redis.pttl(waiters()));
        expect(waitersTtl).toBeGreaterThan(0);
        expect(waitersTtl).toBeLessThanOrEqual(120_000);

        await ack(queue, "holder");
        expect(await dequeue(queue)).toEqual(["a0"]);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a pool that stays in parking once its busy marker has expired, paying for waiter
  // entries on a backlog below the rate.
  redisTest(
    "a pool whose busy marker has expired returns to the 1s retry below the park rate",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 5 });
      try {
        await blockTenantA(queue, redisContainer, 3);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        expect(await raw(redisContainer, (redis) => redis.zcard(waiters()))).toBe(3);

        await raw(redisContainer, async (redis) => {
          for (let i = 0; i < 10; i++) {
            await redis.zrem(ckIndex(), keys.queueKey(env, QUEUE, `idle-${i}`));
          }
          await redis.del(parkBusy(), waiters());
        });
        const before = Date.now();
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);

        // Back on the retry: no waiter recorded, so no waiters zset.
        expect(await waitersKeys(redisContainer)).toEqual([]);
        for (let i = 0; i < 3; i++) {
          const score = (await ckScore(redisContainer, `a-session-${i}`))!;
          expect(score).toBeGreaterThanOrEqual(before + 1000);
          expect(score).toBeLessThanOrEqual(Date.now() + 1000);
        }
        expect(await raw(redisContainer, (redis) => redis.exists(parkBusy()))).toBe(0);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a park that does not mark its environment, or marks it for less time than its
  // waiters live, so a later release skips a wake a waiter is still owed.
  redisTest(
    "a park marks its environment parked for at least as long as its waiters live",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
      try {
        await blockTenantA(queue, redisContainer, 1);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        const [markerTtl, waitersTtl] = await raw(redisContainer, async (redis) => [
          await redis.pttl(gateParked()),
          await redis.pttl(waiters()),
        ]);
        expect(markerTtl).toBeGreaterThan(110_000);
        expect(markerTtl).toBeLessThanOrEqual(120_000);
        expect(markerTtl).toBeGreaterThanOrEqual(waitersTtl);

        // A longer mark, from parks under a longer longest park, is never shortened.
        await raw(redisContainer, (redis) => redis.pexpire(gateParked(), 600_000));
        await enqueue(queue, "a1", "a-session-1", Date.now() - 50_000, A);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        expect(await raw(redisContainer, (redis) => redis.pttl(gateParked()))).toBeGreaterThan(
          590_000
        );
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a release that pops the pools' waiters without first checking that anything in its
  // environment is parked, the two wasted commands a release paid when nothing parks.
  redisTest(
    "a release in an environment with nothing parked does not wake",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
      try {
        await blockTenantA(queue, redisContainer, 1);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        const parkedUntil = (await ckScore(redisContainer, "a-session-0"))!;
        // The mark is gone (as once every park has expired); the waiter entry is left in place.
        await raw(redisContainer, (redis) => redis.del(gateParked()));

        await ack(queue, "holder");
        expect(await dequeue(queue)).toEqual([]);
        expect(await ckScore(redisContainer, "a-session-0")).toBe(parkedUntil);
        expect(await raw(redisContainer, (redis) => redis.zcard(waiters()))).toBe(1);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a wake that depends on the backlog at release time, stranding keys parked while
  // the backlog was large.
  redisTest(
    "a run parked while its queue's backlog was large is woken after the backlog shrinks",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
      try {
        await blockTenantA(queue, redisContainer, 1);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        expect(await raw(redisContainer, (redis) => redis.zcard(waiters()))).toBe(1);
        await raw(redisContainer, async (redis) => {
          for (let i = 0; i < 10; i++) {
            await redis.zrem(ckIndex(), keys.queueKey(env, QUEUE, `idle-${i}`));
          }
        });

        await ack(queue, "holder");
        expect(await dequeue(queue)).toEqual(["a0"]);
      } finally {
        await queue.quit();
      }
    }
  );

  const releases: Record<
    string,
    {
      holderQueue?: string;
      extra?: Partial<InputPayload>;
      release: (queue: any) => Promise<unknown>;
    }
  > = {
    "an ack on another queue": { release: (queue) => ack(queue, "holder") },
    "an ack on the same queue": { holderQueue: QUEUE, release: (queue) => ack(queue, "holder") },
    "a nack": {
      release: (queue) =>
        queue.nackMessage({
          orgId: env.organization.id,
          environmentId: env.id,
          messageId: "holder",
          retryAt: Date.now() + 60_000,
          skipDequeueProcessing: true,
        }),
    },
    "a nack to the dead-letter queue": {
      extra: { attempt: 4 },
      release: (queue) =>
        queue.nackMessage({
          orgId: env.organization.id,
          environmentId: env.id,
          messageId: "holder",
          skipDequeueProcessing: true,
        }),
    },
    "a release of all concurrency": {
      release: (queue) =>
        queue.releaseAllConcurrency({
          orgId: env.organization.id,
          environmentId: env.id,
          messageId: "holder",
        }),
    },
    "a clear from the concurrency sets": {
      release: (queue) =>
        queue.clearMessageFromConcurrencySets({
          runId: "holder",
          orgId: env.organization.id,
          queue: OTHER_QUEUE,
          concurrencyKey: "hold-holder",
          env,
        }),
    },
    "a re-enqueue of the held run": {
      release: (queue) =>
        enqueue(queue, "holder", "hold-holder", Date.now() + 60_000, A, {}, OTHER_QUEUE),
    },
  };
  for (const [name, { holderQueue, extra, release }] of Object.entries(releases)) {
    // Catches: a release path that frees the slot without waking the run parked on it.
    redisTest(`${name} wakes the run parked on the pool`, async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
      try {
        await blockTenantA(queue, redisContainer, 1, holderQueue, extra);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        expect(await dequeue(queue)).toEqual([]);

        await release(queue);
        expect(await dequeue(queue)).toEqual(["a0"]);
      } finally {
        await queue.quit();
      }
    });
  }

  // Catches: a release waking every waiter into admission, or woken runs not parked again.
  redisTest(
    "one freed slot in a shared pool admits exactly one waiter",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
      try {
        await blockTenantA(queue, redisContainer, 5);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        // Parked in one call, they come due spread out rather than together.
        const parked = await Promise.all(
          [0, 1, 2, 3, 4].map((i) => ckScore(redisContainer, `a-session-${i}`))
        );
        expect(new Set(parked).size).toBe(5);
        expect(
          Math.max(...(parked as number[])) - Math.min(...(parked as number[]))
        ).toBeGreaterThan(1_000);

        await ack(queue, "holder");
        expect(await dequeue(queue)).toEqual(["a0"]);
        // The slot was taken, so nothing past the three woken is made due.
        for (const i of [3, 4]) {
          expect(await ckScore(redisContainer, `a-session-${i}`)).toBeGreaterThan(
            Date.now() + 5_000
          );
        }
        expect(await dequeue(queue)).toEqual([]);
        for (const i of [1, 2, 3, 4]) {
          expect(await ckScore(redisContainer, `a-session-${i}`)).toBeGreaterThan(
            Date.now() + 5_000
          );
        }
        expect(await raw(redisContainer, (redis) => redis.zcard(`${waiters()}`))).toBe(4);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a release spending its wakes on dead waiter entries and leaving a live waiter parked.
  redisTest("a wake skips dead waiter entries", async ({ redisContainer }) => {
    const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
    try {
      await blockTenantA(queue, redisContainer, 4);
      expect(await dequeueDue(queue, redisContainer)).toEqual([]);
      // The three oldest parked runs are cancelled; their entries stay at the front of the list.
      for (const id of ["a0", "a1", "a2"]) await ack(queue, id);
      expect(await raw(redisContainer, (redis) => redis.zcard(waiters()))).toBe(4);

      await ack(queue, "holder");
      expect(await dequeue(queue)).toEqual(["a3"]);
    } finally {
      await queue.quit();
    }
  });

  // Catches: one release dropping an unbounded number of dead entries inside one script.
  redisTest("a wake drops at most 20 dead entries", async ({ redisContainer }) => {
    const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
    try {
      await blockTenantA(queue, redisContainer, 26);
      expect(await dequeueDue(queue, redisContainer)).toEqual([]);
      for (let i = 0; i < 25; i++) await ack(queue, `a${i}`);

      // Seven pops of three: 21 dead entries dropped, then it stops; the live one waits for its park.
      await ack(queue, "holder");
      expect(await raw(redisContainer, (redis) => redis.zcard(waiters()))).toBe(5);
    } finally {
      await queue.quit();
    }
  });

  // Catches: a wake putting a cancelled run's sub-queue back in the index.
  redisTest(
    "a wake does not bring back a sub-queue whose parked run was removed",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
      try {
        await blockTenantA(queue, redisContainer, 1);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        await ack(queue, "a0");
        expect(await ckScore(redisContainer, "a-session-0")).toBeNull();

        await ack(queue, "holder");
        expect(await ckScore(redisContainer, "a-session-0")).toBeNull();
        expect(await raw(redisContainer, (redis) => redis.exists(`${waiters()}`))).toBe(0);
        expect(await dequeue(queue)).toEqual([]);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a park outliving its head's TTL, holding up the run behind the expired head.
  redisTest("a park ends at the head's TTL", async ({ redisContainer }) => {
    const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
    try {
      await queue.updateQueueConcurrencyLimits(env, GATE, 1);
      await hold(queue, redisContainer);
      await addIdleSubQueues(redisContainer);
      const ttlExpiresAt = Date.now() + 1500;
      await enqueue(queue, "x", "sx", Date.now() - 100_000, A, { ttlExpiresAt });
      await enqueue(queue, "y", "sx", Date.now() - 99_000);
      expect(await dequeueDue(queue, redisContainer)).toEqual([]);
      expect(await ckScore(redisContainer, "sx")).toBe(ttlExpiresAt);

      expect(await dequeueUntilServed(queue, 5_000)).toEqual(["y"]);
      expect(Date.now()).toBeGreaterThanOrEqual(ttlExpiresAt);
    } finally {
      await queue.quit();
    }
  });

  // Catches: slots a reconcile prunes from a leaked pool staying unused until the park ends.
  redisTest("a reconcile prune wakes the runs parked on the pool", async ({ redisContainer }) => {
    const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
    try {
      await queue.updateQueueConcurrencyLimits(env, GATE, 2);
      await queue.updateQueueConcurrencyLimits(env, GATE_B, 1);
      await hold(queue, redisContainer, "h1");
      await hold(queue, redisContainer, "h2");
      await hold(queue, redisContainer, "hold-b", B);
      await addIdleSubQueues(redisContainer);
      await enqueue(queue, "a0", "a-session-0", Date.now() - 100_000, A);
      expect(await dequeueDue(queue, redisContainer)).toEqual([]);

      // Both holders vanish without a release; the next run to meet the pool prunes them.
      await raw(redisContainer, (redis) =>
        redis.del(
          `${KEY_PREFIX}${keys.messageKey(env.organization.id, "h1")}`,
          `${KEY_PREFIX}${keys.messageKey(env.organization.id, "h2")}`,
          `${pool()}:reconcileLock`
        )
      );
      // b0, read just before s2, parks on GATE_B's pool; s2 must not inherit that park.
      await enqueue(queue, "b0", "b0", Date.now() - 2000, B);
      await enqueue(queue, "s2", "s2", Date.now() - 1000, A);
      // s2's own check prunes, which blocks it this once; it keeps the 1s retry for the slot left.
      expect(await dequeue(queue)).toEqual([]);
      expect(await dequeue(queue)).toEqual(["a0"]);
      expect(await dequeueUntilServed(queue, 3_000)).toEqual(["s2"]);
    } finally {
      await queue.quit();
    }
  });

  // Catches: a woken run that needs a second, full gate keeping the slot it was woken for from the next waiter.
  redisTest(
    "a woken run blocked at another gate passes the slot on",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
      try {
        await queue.updateQueueConcurrencyLimits(env, GATE, 1);
        await queue.updateQueueConcurrencyLimits(env, GATE_B, 1);
        await hold(queue, redisContainer, "holder", A);
        await hold(queue, redisContainer, "hold-b", B);
        await addIdleSubQueues(redisContainer);
        // Three runs needing both gates, older than one needing only A: a release wakes those three.
        const t0 = Date.now() - 100_000;
        for (let i = 0; i < 3; i++)
          await enqueue(queue, `x${i}`, `x-session-${i}`, t0 + i, [...A, ...B]);
        await enqueue(queue, "w", "w-session", t0 + 10, A);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);

        await ack(queue, "holder");
        expect(await dequeue(queue)).toEqual([]);
        expect(await dequeue(queue)).toEqual(["w"]);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a run whose waiter entry is lost staying parked past its park time.
  redisTest(
    "a run whose waiter entry is lost is admitted when its park ends",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1, maxMs: 2_000 });
      try {
        await blockTenantA(queue, redisContainer, 1);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        const parkedUntil = (await ckScore(redisContainer, "a-session-0"))!;
        expect(parkedUntil).toBeGreaterThan(Date.now());
        await raw(redisContainer, (redis) => redis.del(`${waiters()}`));

        await ack(queue, "holder");
        expect(await dequeue(queue)).toEqual([]);
        expect(await dequeueUntilServed(queue, 5_000)).toEqual(["a0"]);
        expect(Date.now()).toBeGreaterThanOrEqual(parkedUntil);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: the longest park read once at construction, or its default lost when the flag is unset.
  redisTest(
    "the longest park is read on every parking dequeue and defaults to 60s",
    async ({ redisContainer }) => {
      let maxMs: number | undefined = 2_000;
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
      queue.gatePark.maxMs = () => maxMs;
      try {
        await blockTenantA(queue, redisContainer, 5);
        // 200 more sub-queues not yet due, so the backlog alone would park for over 200s.
        await raw(redisContainer, async (redis) => {
          for (let i = 0; i < 200; i++) {
            await redis.zadd(
              ckIndex(),
              Date.now() + 3_600_000,
              keys.queueKey(env, QUEUE, `idle-x${i}`)
            );
          }
        });
        const scores = async () => {
          const out: number[] = [];
          for (let i = 0; i < 5; i++) out.push((await ckScore(redisContainer, `a-session-${i}`))!);
          return out;
        };

        let before = Date.now();
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        for (const score of await scores()) expect(score).toBeLessThanOrEqual(Date.now() + 2_000);

        maxMs = 8_000;
        before = Date.now();
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        for (const score of await scores()) {
          expect(score).toBeGreaterThan(before + 5_000);
          expect(score).toBeLessThanOrEqual(Date.now() + 8_000);
        }

        maxMs = undefined;
        before = Date.now();
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        for (const score of await scores()) {
          expect(score).toBeGreaterThan(before + 40_000);
          expect(score).toBeLessThanOrEqual(Date.now() + 60_000);
        }
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a later park with a shorter longest park cutting the expiry of waiters parked under a
  // longer one, so a freed slot no longer wakes them.
  redisTest(
    "lowering the longest park keeps earlier waiters' expiry",
    async ({ redisContainer }) => {
      let maxMs = 300_000;
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
      queue.gatePark.maxMs = () => maxMs;
      try {
        await blockTenantA(queue, redisContainer, 1);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        const ttl = () => raw(redisContainer, (redis) => redis.pttl(waiters()));
        expect(await ttl()).toBeGreaterThan(590_000);

        maxMs = 2_000;
        await enqueue(queue, "a1", "a-session-1", Date.now() - 50_000, A);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        expect(await raw(redisContainer, (redis) => redis.zcard(waiters()))).toBe(2);
        expect(await ttl()).toBeGreaterThan(590_000);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: an enqueue behind a parked head rewriting the key's index entry to the head's
  // timestamp, which makes the key due again on every new run while its gate stays full.
  redisTest(
    "a run added behind a parked head leaves the park in place",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1 }, true, {
        ttlSystem: {
          shardCount: 2,
          pollIntervalMs: 60_000,
          batchSize: 100,
          consumersDisabled: true,
        },
      });
      try {
        await blockTenantA(queue, redisContainer, 1);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        const parkedUntil = (await ckScore(redisContainer, "a-session-0"))!;
        expect(parkedUntil).toBeGreaterThan(Date.now() + 5_000);

        await enqueue(queue, "a0-later", "a-session-0", Date.now(), A);
        expect(await ckScore(redisContainer, "a-session-0")).toBe(parkedUntil);
        // The same through the enqueue path for runs with a TTL.
        await enqueue(queue, "a0-ttl", "a-session-0", Date.now(), A, {
          ttlExpiresAt: Date.now() + 600_000,
        });
        expect(await ckScore(redisContainer, "a-session-0")).toBe(parkedUntil);
        expect(await dequeue(queue)).toEqual([]);

        // A run older than the head becomes the head, so the key is due again at its timestamp.
        const older = Date.now() - 200_000;
        await enqueue(queue, "a0-older", "a-session-0", older, A);
        expect(await ckScore(redisContainer, "a-session-0")).toBe(older);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a wake counting a waiter whose key no longer has the head it parked with (its head
  // was removed and a later run sits there), so three such entries use up a release's wakes.
  redisTest("a wake skips waiters whose key's head has changed", async ({ redisContainer }) => {
    const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
    try {
      await blockTenantA(queue, redisContainer, 4);
      expect(await dequeueDue(queue, redisContainer)).toEqual([]);
      expect(await raw(redisContainer, (redis) => redis.zcard(waiters()))).toBe(4);

      // The three oldest waiters lose their head; each key keeps a run scheduled for later.
      for (let i = 0; i < 3; i++) {
        await enqueue(queue, `later-${i}`, `a-session-${i}`, Date.now() + 600_000);
        await ack(queue, `a${i}`);
      }

      await ack(queue, "holder");
      expect(await dequeue(queue)).toEqual(["a3"]);
    } finally {
      await queue.quit();
    }
  });

  // Catches: waiter entries with no expiry, or one entry per park instead of one per sub-queue.
  redisTest(
    "a pool's waiters hold one entry per sub-queue and expire",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1, maxMs: 60_000 });
      try {
        await blockTenantA(queue, redisContainer, 5);
        for (let pass = 0; pass < 3; pass++)
          expect(await dequeueDue(queue, redisContainer)).toEqual([]);

        expect(await waitersKeys(redisContainer)).toEqual([`${waiters()}`]);
        const [count, ttl] = await raw(redisContainer, async (redis) => [
          await redis.zcard(`${waiters()}`),
          await redis.pttl(`${waiters()}`),
        ]);
        expect(count).toBe(5);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(120_000);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: blocked sub-queues re-read in proportion to the backlog rather than at the park rate.
  redisTest("a large backlog is re-read at about the park rate", async ({ redisContainer }) => {
    const rate = 50;
    const queue = createQueue(redisContainer, { rechecksPerSecond: rate });
    try {
      await queue.updateQueueConcurrencyLimits(env, GATE, 1);
      await hold(queue, redisContainer);
      const t0 = Date.now() - 100_000;
      for (let from = 0; from < 2000; from += 100) {
        await Promise.all(
          Array.from({ length: 100 }, (_, j) =>
            enqueue(queue, `a${from + j}`, `a-session-${from + j}`, t0 + from + j, A)
          )
        );
      }
      const scores = () =>
        raw(redisContainer, async (redis) => {
          const flat: string[] = await redis.zrange(ckIndex(), 0, -1, "WITHSCORES");
          return new Map(flat.flatMap((v, i) => (i % 2 === 0 ? [[v, flat[i + 1]]] : [])));
        });
      const dequeueFor = async (ms: number) => {
        const until = Date.now() + ms;
        while (Date.now() < until) expect(await dequeue(queue)).toEqual([]);
      };

      await dequeueFor(3_000);
      const before = await scores();
      const windowSec = 3;
      await dequeueFor(windowSec * 1000);
      const after = await scores();
      const reread = [...after].filter(([name, score]) => before.get(name) !== score).length;
      expect(after.size).toBe(2000);
      expect(reread).toBeLessThanOrEqual(2 * rate * windowSec);
    } finally {
      await queue.quit();
    }
  });

  // Catches: a pool's waiters list sharing its key with a sub-queue whose concurrency key spells it out.
  redisTest("a sub-queue named like a pool's waiters is left alone", async ({ redisContainer }) => {
    const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
    try {
      await blockTenantA(queue, redisContainer, 1);
      const session = "A:currentConcurrency:waiters";
      await enqueue(queue, "victim", session, Date.now() + 600_000, undefined, {}, GATE);
      const victimQueue = `${KEY_PREFIX}${keys.queueKey(env, GATE, session)}`;
      const victim = () =>
        raw(redisContainer, async (redis) => [
          await redis.zrange(victimQueue, 0, -1),
          await redis.pttl(victimQueue),
        ]);
      expect(await dequeueDue(queue, redisContainer)).toEqual([]);
      expect(await victim()).toEqual([["victim"], -1]);

      await ack(queue, "holder");
      expect(await dequeue(queue)).toEqual(["a0"]);
      expect(await victim()).toEqual([["victim"], -1]);
    } finally {
      await queue.quit();
    }
  });

  // Catches: a run blocked at a total limit never woken when the group frees a slot.
  redisTest(
    "a freed slot in a total pool wakes the run parked on it",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
      try {
        await queue.updateQueueConcurrencyLimits(env, GATE, 50);
        await queue.updateQueueTotalConcurrencyLimits(env, GATE, 1);
        await hold(queue, redisContainer);
        await addIdleSubQueues(redisContainer);
        await enqueue(queue, "a0", "a-session-0", Date.now() - 100_000, [
          { queue: GATE, concurrencyKey: "B" },
        ]);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        const groupWaiters = `${KEY_PREFIX}${keys.queueKey(env, GATE)}:groupWaiters`;
        expect(await raw(redisContainer, (redis) => redis.zcard(groupWaiters))).toBe(1);

        await ack(queue, "holder");
        expect(await dequeue(queue)).toEqual(["a0"]);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a pool that stays full keeping a waiter for every sub-queue that ever parked on it.
  redisTest("a pool keeps its oldest 1000 waiters", async ({ redisContainer }) => {
    // A rate the ten idle sub-queues already reach, so the first call parks rather than retries.
    const queue = createQueue(redisContainer, { rechecksPerSecond: 1 });
    try {
      await blockTenantA(queue, redisContainer, 0);
      const t0 = Date.now() - 100_000;
      const dequeueAsQueued = async () => {
        await raw(redisContainer, (redis) =>
          redis.zadd(masterKey(), 0, keys.toCkWildcard(keys.queueKey(env, QUEUE, "any")))
        );
        return dequeue(queue);
      };
      for (let from = 0; from < 1010; from += 101) {
        await Promise.all(
          Array.from({ length: 101 }, (_, j) =>
            enqueue(queue, `a${from + j}`, `a-session-${from + j}`, t0 + from + j, A)
          )
        );
      }
      // Each call reads 300 due sub-queues; parked ones stay parked.
      for (let pass = 0; pass < 5; pass++) expect(await dequeueAsQueued()).toEqual([]);

      const members: string[] = await raw(redisContainer, (redis) =>
        redis.zrange(waiters(), 0, -1)
      );
      expect(members).toHaveLength(1000);
      expect(members[0]).toMatch(/:ck:a-session-0$/);
      expect(members[999]).toMatch(/:ck:a-session-999$/);
    } finally {
      await queue.quit();
    }
  });

  // Catches: a slot freed by a run of the gate's own queue stranding the run parked on it.
  redisTest(
    "a slot freed by the gate's own queue is found when the park ends",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1, maxMs: 2_000 });
      try {
        // The holder is a run of GATE itself on key A, so its slot is pool A and no gate release frees it.
        await queue.updateQueueConcurrencyLimits(env, GATE, 1);
        await queue.updateQueueConcurrencyLimits(env, QUEUE, 50);
        await enqueue(queue, "holder", "A", Date.now() - 500_000, undefined, {}, GATE);
        expect(await dequeueDue(queue, redisContainer, GATE)).toEqual(["holder"]);
        await addIdleSubQueues(redisContainer);
        await enqueue(queue, "a0", "a-session-0", Date.now() - 100_000, A);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        const parkedUntil = (await ckScore(redisContainer, "a-session-0"))!;

        await ack(queue, "holder");
        expect(await dequeueUntilServed(queue, 5_000)).toEqual(["a0"]);
        expect(Date.now()).toBeGreaterThanOrEqual(parkedUntil);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: the runtime switch ignored, so a queue built with parking parks while it is off.
  redisTest(
    "while the runtime switch is off, a blocked sub-queue keeps its 1s retry",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1, active: () => false });
      try {
        await blockTenantA(queue, redisContainer, 1);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        expect(await ckScore(redisContainer, "a-session-0")).toBeLessThanOrEqual(Date.now() + 1000);
        expect(await waitersKeys(redisContainer)).toEqual([]);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a call made while the switch is off running a parking script, or a parking queue's
  // base scripts differing from a queue built without parking.
  redisTest(
    "while the runtime switch is off, every call runs the script a queue without parking runs",
    async ({ redisContainer }) => {
      let on = false;
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1, active: () => on });
      const plain = createQueue(redisContainer);
      const parkCalls: string[] = [];
      try {
        const scripts = (q: any) =>
          Object.fromEntries(
            Object.entries(q.redis.scriptsSet).map(([name, s]: [string, any]) => [name, s.sha])
          );
        const base = scripts(plain);
        const installed = scripts(queue);
        const variants = Object.keys(installed).filter((name) => name.endsWith("GatePark"));
        expect(variants).toHaveLength(17);
        for (const name of Object.keys(base)) expect(installed[name]).toBe(base[name]);
        expect(Object.keys(installed).sort()).toEqual([...Object.keys(base), ...variants].sort());
        for (const name of variants) {
          const original = queue.redis[name].bind(queue.redis);
          queue.redis[name] = (...args: unknown[]) => {
            parkCalls.push(name);
            return original(...args);
          };
        }

        // The base dequeue gets exactly its own arguments: 13 keys and 15 ARGV, no park rate or max.
        const dequeueArgCounts: number[] = [];
        const baseDequeue = queue.redis.dequeueMessagesFromCkQueueTracked.bind(queue.redis);
        queue.redis.dequeueMessagesFromCkQueueTracked = (...args: unknown[]) => {
          dequeueArgCounts.push(args.filter((a) => typeof a !== "function").length);
          return baseDequeue(...args);
        };

        await blockTenantA(queue, redisContainer, 1);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        await ack(queue, "holder");
        expect(await dequeueUntilServed(queue, 3_000)).toEqual(["a0"]);
        expect(parkCalls).toEqual([]);
        expect(dequeueArgCounts.length).toBeGreaterThan(0);
        // 13 keys; 18 args: 14 base, 2 worker queue push, max runs per key, metricsEnabled.
        expect(new Set(dequeueArgCounts)).toEqual(new Set([13 + 18]));

        on = true;
        await ack(queue, "a0");
        expect(parkCalls).toEqual(["acknowledgeMessageCkTrackedGatePark"]);
      } finally {
        await queue.quit();
        await plain.quit();
      }
    }
  );

  // Catches: the switch read once at startup rather than per call.
  redisTest(
    "the runtime switch takes effect on the next dequeue, both ways",
    async ({ redisContainer }) => {
      let on = false;
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1, active: () => on });
      try {
        await blockTenantA(queue, redisContainer, 2);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        expect(await ckScore(redisContainer, "a-session-0")).toBeLessThanOrEqual(Date.now() + 1000);
        expect(await waitersKeys(redisContainer)).toEqual([]);

        on = true;
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        expect(await ckScore(redisContainer, "a-session-0")).toBeGreaterThan(Date.now() + 5_000);
        expect(await raw(redisContainer, (redis) => redis.zcard(waiters()))).toBe(2);

        // Off again: a newly blocked key is not parked, and the parked ones stay parked.
        on = false;
        await enqueue(queue, "a2", "a-session-2", Date.now() - 1000, A);
        expect(await dequeue(queue)).toEqual([]);
        expect(await ckScore(redisContainer, "a-session-2")).toBeLessThanOrEqual(Date.now() + 1000);
        expect(await ckScore(redisContainer, "a-session-0")).toBeGreaterThan(Date.now() + 5_000);
        expect(await raw(redisContainer, (redis) => redis.zcard(waiters()))).toBe(2);

        // A release runs the base script, so it does not wake a key parked before the switch went
        // off; that key comes due when its park ends.
        await ack(queue, "holder");
        expect(await dequeue(queue)).toEqual([]);
        expect(await ckScore(redisContainer, "a-session-0")).toBeGreaterThan(Date.now() + 5_000);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a key parked before the switch went off stranded when no release wakes it.
  redisTest(
    "a key parked before the switch went off comes due when its park ends",
    async ({ redisContainer }) => {
      let on = true;
      const queue = createQueue(redisContainer, {
        rechecksPerSecond: 1,
        maxMs: 2_000,
        active: () => on,
      });
      try {
        await blockTenantA(queue, redisContainer, 1);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        const parkedUntil = (await ckScore(redisContainer, "a-session-0"))!;
        expect(parkedUntil).toBeGreaterThan(Date.now());

        on = false;
        await ack(queue, "holder");
        expect(await dequeue(queue)).toEqual([]);
        expect(await dequeueUntilServed(queue, 5_000)).toEqual(["a0"]);
        expect(Date.now()).toBeGreaterThanOrEqual(parkedUntil);
      } finally {
        await queue.quit();
      }
    }
  );

  for (const setup of [
    { name: "skip-ahead is off", park: { rechecksPerSecond: 1 }, skipAhead: false },
    {
      name: "parking has no switch",
      park: { rechecksPerSecond: 1, active: null },
      skipAhead: true,
    },
  ]) {
    // Catches: parking switched on by its knobs alone, or without the skip-ahead it builds on.
    redisTest(
      `a blocked sub-queue keeps its 1s retry when ${setup.name}`,
      async ({ redisContainer }) => {
        const queue = createQueue(redisContainer, setup.park, setup.skipAhead);
        const plain = createQueue(redisContainer, undefined, setup.skipAhead);
        try {
          // The same scripts as a queue never given the option.
          const shas = (q: any) =>
            Object.entries(q.redis.scriptsSet).map(
              ([name, s]: [string, any]) => `${name} ${s.sha}`
            );
          expect(shas(queue)).toEqual(shas(plain));
          await blockTenantA(queue, redisContainer, 1);
          expect(await dequeueDue(queue, redisContainer)).toEqual([]);
          expect(await ckScore(redisContainer, "a-session-0")).toBeLessThanOrEqual(
            Date.now() + 1000
          );
          expect(await waitersKeys(redisContainer)).toEqual([]);
        } finally {
          await queue.quit();
          await plain.quit();
        }
      }
    );
  }

  // Catches: a park, a below-rate retry or a no-pool retry not counted, or counted as another
  // outcome; the backlog not recorded once per call; a park counted in the wrong length bucket.
  redisTest(
    "parks and retries are counted by outcome, with the backlog and park length",
    async ({ redisContainer }) => {
      const below = parkMetrics();
      // Fifteen waiting (ten not yet due plus the five read), below the default rate of 50.
      const queue = createQueue(redisContainer, {}, true, { meter: below.meter });
      try {
        await blockTenantA(queue, redisContainer, 5);
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        expect(await below.read()).toEqual({
          blocks: { retried_below_rate: 5 },
          length: {},
          backlog: { count: 1, min: 15, max: 15 },
        });
      } finally {
        await queue.quit();
        await below.shutdown();
      }

      await raw(redisContainer, (redis) => redis.flushall());
      const atRate = parkMetrics();
      // Thirteen waiting at five a second: a 2.6s park, spread by a quarter either way above the
      // 1s floor, so each is between 2.2s and 3s.
      const parking = createQueue(redisContainer, { rechecksPerSecond: 5 }, true, {
        meter: atRate.meter,
      });
      try {
        await blockTenantA(parking, redisContainer, 3);
        expect(await dequeueDue(parking, redisContainer)).toEqual([]);
        expect(await atRate.read()).toEqual({
          blocks: { parked: 3 },
          length: { le_5s: 3 },
          backlog: { count: 1, min: 13, max: 13 },
        });
      } finally {
        await parking.quit();
        await atRate.shutdown();
      }

      await raw(redisContainer, (redis) => redis.flushall());
      const longPark = parkMetrics();
      // Thirteen waiting at one a second: 13s spread by a quarter, between 10s and 16s, and none
      // above 30s; a 20s longest park caps none of them.
      const slow = createQueue(redisContainer, { rechecksPerSecond: 1, maxMs: 20_000 }, true, {
        meter: longPark.meter,
      });
      try {
        await blockTenantA(slow, redisContainer, 3);
        expect(await dequeueDue(slow, redisContainer)).toEqual([]);
        const { blocks, length } = await longPark.read();
        expect(blocks).toEqual({ parked: 3 });
        // The spread by candidate is fixed: about 13.7s, 11.4s and 15.1s.
        expect(length).toEqual({ le_15s: 2, le_30s: 1 });
      } finally {
        await slow.quit();
        await longPark.shutdown();
      }

      await raw(redisContainer, (redis) => redis.flushall());
      const off = parkMetrics();
      // Parking switched off: the base script, which reports nothing.
      const offQueue = createQueue(
        redisContainer,
        { rechecksPerSecond: 5, active: () => false },
        true,
        { meter: off.meter }
      );
      try {
        await blockTenantA(offQueue, redisContainer, 3);
        expect(await dequeueDue(offQueue, redisContainer)).toEqual([]);
        expect(await off.read()).toEqual({ blocks: {}, length: {}, backlog: { count: 0 } });
      } finally {
        await offQueue.quit();
        await off.shutdown();
      }
    }
  );

  // Catches: the 1s retry of a block with no pool to wait on (its own check just pruned the
  // pool) not counted, or counted as a below-rate retry.
  redisTest(
    "a block at a pool its check just pruned is counted as a no-pool retry",
    async ({ redisContainer }) => {
      const metrics = parkMetrics();
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1 }, true, {
        meter: metrics.meter,
      });
      try {
        await queue.updateQueueConcurrencyLimits(env, GATE, 1);
        await hold(queue, redisContainer, "h1");
        await addIdleSubQueues(redisContainer);
        // The holder vanishes without a release; the next run to meet the pool prunes it.
        await raw(redisContainer, (redis) =>
          redis.del(
            `${KEY_PREFIX}${keys.messageKey(env.organization.id, "h1")}`,
            `${pool()}:reconcileLock`
          )
        );
        await enqueue(queue, "s", "s", Date.now() - 1000, A);
        expect(await dequeue(queue)).toEqual([]);
        expect(await metrics.read()).toEqual({
          blocks: { retried_no_pool: 1 },
          length: {},
          backlog: { count: 0 },
        });
      } finally {
        await queue.quit();
        await metrics.shutdown();
      }
    }
  );

  // Catches: a park at the 1s floor (a busy pool below the rate) counted in the wrong length bucket.
  redisTest("a park at the 1s floor is counted as le_1s", async ({ redisContainer }) => {
    const metrics = parkMetrics();
    // Thirteen waiting at five a second parks three and marks the pool busy.
    const queue = createQueue(redisContainer, { rechecksPerSecond: 5 }, true, {
      meter: metrics.meter,
    });
    try {
      await blockTenantA(queue, redisContainer, 3);
      expect(await dequeueDue(queue, redisContainer)).toEqual([]);
      // The backlog drains below the rate while the pool is still busy: its blocks park for
      // the 1s floor.
      await raw(redisContainer, async (redis) => {
        for (let i = 0; i < 10; i++) {
          await redis.zrem(ckIndex(), keys.queueKey(env, QUEUE, `idle-${i}`));
        }
      });
      await enqueue(queue, "a3", "a-session-3", Date.now() - 50_000, A);
      expect(await dequeueDue(queue, redisContainer)).toEqual([]);
      const { blocks, length } = await metrics.read();
      // dequeueDue makes the three parked keys due again, so the second call parks all four,
      // each for the floor.
      expect(blocks).toEqual({ parked: 7 });
      expect(length).toEqual({ le_5s: 3, le_1s: 4 });
    } finally {
      await queue.quit();
      await metrics.shutdown();
    }
  });

  // Catches: parks near the longest park counted in a shorter bucket, so a backlog reaching
  // gateParkMaxMs does not show.
  redisTest("parks longer than 30s are counted as gt_30s", async ({ redisContainer }) => {
    const metrics = parkMetrics();
    // Forty waiting at one a second: 40s spread by a quarter above the 1s floor, so between
    // 30.25s and 49.75s, under the 60s longest park.
    const queue = createQueue(redisContainer, { rechecksPerSecond: 1 }, true, {
      meter: metrics.meter,
    });
    try {
      await blockTenantA(queue, redisContainer, 30);
      expect(await dequeueDue(queue, redisContainer)).toEqual([]);
      expect(await metrics.read()).toEqual({
        blocks: { parked: 30 },
        length: { gt_30s: 30 },
        backlog: { count: 1, min: 40, max: 40 },
      });
    } finally {
      await queue.quit();
      await metrics.shutdown();
    }
  });

  // Catches: a park cut short at its head's TTL counted at its uncut length.
  redisTest(
    "a park cut short at its head's TTL is counted at the cut length",
    async ({ redisContainer }) => {
      const metrics = parkMetrics();
      const traced = recordingTracer();
      const queue = createQueue(redisContainer, { rechecksPerSecond: 1 }, true, {
        meter: metrics.meter,
        tracer: traced.tracer,
      });
      try {
        await queue.updateQueueConcurrencyLimits(env, GATE, 1);
        await hold(queue, redisContainer);
        await addIdleSubQueues(redisContainer);
        // Eleven waiting at one a second would park 8s to 13.5s; the TTL cuts it to 1.5s.
        await enqueue(queue, "x", "sx", Date.now() - 100_000, A, {
          ttlExpiresAt: Date.now() + 1500,
        });
        expect(await dequeueDue(queue, redisContainer)).toEqual([]);
        const { blocks, length } = await metrics.read();
        expect(blocks).toEqual({ parked: 1 });
        expect(length).toEqual({ le_5s: 1 });
        const span = traced.spans.find((s) => s.gate_park_parked !== undefined);
        expect(span?.gate_park_max_ms).toBeGreaterThan(0);
        expect(span?.gate_park_max_ms).toBeLessThanOrEqual(1500);
      } finally {
        await queue.quit();
        await metrics.shutdown();
      }
    }
  );

  // Catches: park counts, the backlog or the longest park missing from the dequeue span, or
  // under the wrong attribute names.
  redisTest("the dequeue span carries the call's park counts", async ({ redisContainer }) => {
    const below = recordingTracer();
    // Fifteen waiting, below the default rate of 50: five retries.
    const queue = createQueue(redisContainer, {}, true, { tracer: below.tracer });
    try {
      await blockTenantA(queue, redisContainer, 5);
      expect(await dequeueDue(queue, redisContainer)).toEqual([]);
      const span = below.spans.find((s) => s.gate_park_retried_below_rate !== undefined);
      expect(span).toMatchObject({ gate_park_retried_below_rate: 5, gate_park_backlog: 15 });
      expect(span).not.toHaveProperty("gate_park_parked");
      expect(span).not.toHaveProperty("gate_park_max_ms");
    } finally {
      await queue.quit();
    }

    await raw(redisContainer, (redis) => redis.flushall());
    const atRate = recordingTracer();
    // Thirteen waiting at five a second: three parks of 2.2s to 3s.
    const parking = createQueue(redisContainer, { rechecksPerSecond: 5 }, true, {
      tracer: atRate.tracer,
    });
    try {
      await blockTenantA(parking, redisContainer, 3);
      expect(await dequeueDue(parking, redisContainer)).toEqual([]);
      const span = atRate.spans.find((s) => s.gate_park_parked !== undefined);
      expect(span).toMatchObject({ gate_park_parked: 3, gate_park_backlog: 13 });
      expect(span?.gate_park_max_ms).toBeGreaterThanOrEqual(2200);
      expect(span?.gate_park_max_ms).toBeLessThanOrEqual(3000);
    } finally {
      await parking.quit();
    }
  });

  // Catches: a gate block during a top-up round counting none of the sub-queues still to be
  // read in the call, so a backlog that should park takes the 1s retry without a waiter.
  redisTest(
    "a gate block during top-up counts the sub-queues still to be read",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { rechecksPerSecond: 3 }, true, {
        ckMaxRunsPerKey: () => 10,
      });
      try {
        await queue.updateQueueConcurrencyLimits(env, QUEUE, 50);
        await queue.updateQueueConcurrencyLimits(env, GATE, 6);
        const t0 = Date.now() - 100_000;
        for (let k = 0; k < 4; k++) {
          for (let i = 0; i < 5; i++) {
            await enqueue(queue, `s${k}-${i}`, `s${k}`, t0 + k * 10 + i, A);
          }
        }
        // The first pass admits one run a key (4 of the pool's 6). The top-up round admits one
        // more for s0 and s1, then s2 blocks with s3 still to read and s0, s1 due for another
        // round: 3 waiting, at the rate, so s2 and s3 park on the pool, as do s0 and s1 when
        // their next round finds the pool full.
        const served = await dequeueDue(queue, redisContainer);
        expect(served.sort()).toEqual(["s0-0", "s0-1", "s1-0", "s1-1", "s2-0", "s3-0"]);
        expect(await raw(redisContainer, (redis) => redis.zcard(waiters()))).toBe(4);
      } finally {
        await queue.quit();
      }
    }
  );
});

// A slot freed on another queue: a release schedules processing of its own queue only, so
// without this the woken key waits for the master queue sweep. Here there is no sweep at all.
describe("gate park, woken queue processing", () => {
  function createProcessingQueue(redisContainer: any, parking: boolean) {
    return createQueue(redisContainer, { rechecksPerSecond: 1, active: () => parking }, true, {
      processWorkerQueueDebounceMs: 50,
      workerOptions: { pollIntervalMs: 50, immediatePollIntervalMs: 10 },
    });
  }

  /** Pops the worker queue until a0 arrives or withinMs passes; returns what it popped. */
  async function popUntilA0(queue: any, withinMs: number): Promise<string[]> {
    const popped: string[] = [];
    const deadline = performance.now() + withinMs;
    while (performance.now() < deadline && !popped.includes("a0")) {
      const message = await queue.dequeueMessageFromWorkerQueue("test", env.id, {
        blockingPop: false,
      });
      if (message) popped.push(message.messageId);
      else await sleep(20);
    }
    return popped;
  }

  const releases: Array<{
    name: string;
    holderExtra?: Partial<InputPayload>;
    release: (queue: any) => Promise<unknown>;
  }> = [
    {
      name: "ack",
      release: (queue) =>
        queue.acknowledgeMessage({
          orgId: env.organization.id,
          environmentId: env.id,
          messageId: "holder",
        }),
    },
    {
      name: "nack",
      release: (queue) =>
        queue.nackMessage({
          orgId: env.organization.id,
          environmentId: env.id,
          messageId: "holder",
          retryAt: Date.now() + 600_000,
        }),
    },
    {
      // maxAttempts is 5, so a nack at attempt 4 dead-letters the holder.
      name: "dead-letter nack",
      holderExtra: { attempt: 4 },
      release: (queue) =>
        queue.nackMessage({
          orgId: env.organization.id,
          environmentId: env.id,
          messageId: "holder",
        }),
    },
    {
      name: "releaseAllConcurrency",
      release: (queue) =>
        queue.releaseAllConcurrency({
          orgId: env.organization.id,
          environmentId: env.id,
          messageId: "holder",
        }),
    },
  ];

  for (const { name, holderExtra, release } of releases) {
    // Catches: a release not scheduling processing of the queues its wake made due.
    redisTest(
      `a key woken on another queue by ${name} is processed without the sweep`,
      async ({ redisContainer }) => {
        const queue = createProcessingQueue(redisContainer, true);
        try {
          await blockTenantA(queue, redisContainer, 1, OTHER_QUEUE, holderExtra);
          expect(await dequeueDue(queue, redisContainer)).toEqual([]);
          await release(queue);
          expect(await popUntilA0(queue, 3_000), "a0 never reached the worker queue").toContain(
            "a0"
          );
        } finally {
          await queue.quit();
        }
      }
    );
  }

  // Catches: woken queues processed with parking off, where the base scripts must run unchanged.
  redisTest("with parking off, nothing processes the other queue", async ({ redisContainer }) => {
    const queue = createProcessingQueue(redisContainer, false);
    try {
      await blockTenantA(queue, redisContainer, 1);
      expect(await dequeueDue(queue, redisContainer)).toEqual([]);
      await queue.acknowledgeMessage({
        orgId: env.organization.id,
        environmentId: env.id,
        messageId: "holder",
      });
      expect(await popUntilA0(queue, 600)).toEqual([]);
    } finally {
      await queue.quit();
    }
  });

  // Catches: a caller's skipDequeueProcessing ignored for the queues its release woke.
  redisTest("skipDequeueProcessing schedules no woken queue", async ({ redisContainer }) => {
    const queue = createProcessingQueue(redisContainer, true);
    try {
      await blockTenantA(queue, redisContainer, 1);
      expect(await dequeueDue(queue, redisContainer)).toEqual([]);
      await queue.acknowledgeMessage(
        { orgId: env.organization.id, environmentId: env.id, messageId: "holder" },
        {
          skipDequeueProcessing: true,
        }
      );
      expect(await popUntilA0(queue, 600)).toEqual([]);
      // The wake itself still happened: the key is due again for the next sweep. A plain dequeue
      // reads the scores the release left behind, without forcing anything due.
      expect(await dequeue(queue)).toEqual(["a0"]);
    } finally {
      await queue.quit();
    }
  });
});

// During a deploy, queues with parking (new) and without it (old, the scripts as before) share one Redis.
describe("gate park, mixed versions", () => {
  // Catches: a run parked by a new queue stranded past its park time when an old queue frees the slot.
  redisTest(
    "a release from an old queue leaves the run to its park time",
    async ({ redisContainer }) => {
      const parking = createQueue(redisContainer, { rechecksPerSecond: 1, maxMs: 2_000 });
      const old = createQueue(redisContainer);
      try {
        await blockTenantA(parking, redisContainer, 1);
        expect(await dequeueDue(parking, redisContainer)).toEqual([]);
        const parkedUntil = (await ckScore(redisContainer, "a-session-0"))!;

        await ack(old, "holder");
        expect(await dequeue(parking)).toEqual([]);
        expect(await dequeueUntilServed(parking, 5_000)).toEqual(["a0"]);
        expect(Date.now()).toBeGreaterThanOrEqual(parkedUntil);
      } finally {
        await parking.quit();
        await old.quit();
      }
    }
  );

  // Catches: a new queue's release failing on, or waiting for, a run an old queue blocked.
  redisTest(
    "a run blocked by an old queue is served after a new queue's release",
    async ({ redisContainer }) => {
      const parking = createQueue(redisContainer, { rechecksPerSecond: 1 });
      const old = createQueue(redisContainer);
      try {
        await blockTenantA(old, redisContainer, 1);
        expect(await dequeueDue(old, redisContainer)).toEqual([]);
        expect(await ckScore(redisContainer, "a-session-0")).toBeLessThanOrEqual(Date.now() + 1000);

        await ack(parking, "holder");
        expect(await waitersKeys(redisContainer)).toEqual([]);
        expect(await dequeueUntilServed(parking, 3_000)).toEqual(["a0"]);
      } finally {
        await parking.quit();
        await old.quit();
      }
    }
  );
});
