import { createRedisClient } from "@internal/redis";
import { redisTest } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { Logger } from "@trigger.dev/core/logger";
import { Decimal } from "@trigger.dev/database";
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
  queue.acknowledgeMessage(env.organization.id, runId, { skipDequeueProcessing: true });
/** The waiters zset of GATE's per-key pool `key`. */
const waiters = (gate = GATE, key = "A") =>
  `${KEY_PREFIX}${keys.queueKey(env, gate)}:ckWaiters:${key}`;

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
        // Ten not yet due, at one a second: 10s above the 1s floor's 1s, spread by a quarter either way.
        for (let i = 0; i < 5; i++) {
          const score = (await ckScore(redisContainer, `a-session-${i}`))!;
          expect(score).toBeGreaterThan(before + 7_000);
          expect(score).toBeLessThanOrEqual(Date.now() + 1000 + 9000 * 1.25);
        }
        const members = await raw(redisContainer, (redis) => redis.zrange(waiters(), 0, -1));
        expect(members).toHaveLength(5);
        expect(members[0]).toBe(`${keys.masterQueueKeyForShard(shard())}|${QUEUE}:ck:a-session-0`);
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
          messageId: "holder",
          skipDequeueProcessing: true,
        }),
    },
    "a release of all concurrency": {
      release: (queue) => queue.releaseAllConcurrency(env.organization.id, "holder"),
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
    const queue = createQueue(redisContainer, { rechecksPerSecond: 50 });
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
        expect(new Set(dequeueArgCounts)).toEqual(new Set([13 + 15]));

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
