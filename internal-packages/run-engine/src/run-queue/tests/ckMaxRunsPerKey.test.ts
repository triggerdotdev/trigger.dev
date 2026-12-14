import { redisTest } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { Logger } from "@trigger.dev/core/logger";
import { Decimal } from "@trigger.dev/database";
import { setTimeout } from "node:timers/promises";
import { describe } from "vitest";
import { FairQueueSelectionStrategy } from "../fairQueueSelectionStrategy.js";
import { RunQueue, type RunQueueOptions } from "../index.js";
import { RunQueueFullKeyProducer } from "../keyProducer.js";
import type { DequeuedMessage, InputPayload } from "../types.js";

const keys = new RunQueueFullKeyProducer();
const QUEUE = "task/my-task";

const env = {
  id: "e1234",
  type: "DEVELOPMENT" as const,
  maximumConcurrencyLimit: 100,
  concurrencyLimitBurstFactor: new Decimal(2.0),
  project: { id: "p1234" },
  organization: { id: "o1234" },
};

function createQueue(
  redisContainer: any,
  opts: {
    maxRunsPerKey: () => number | undefined;
    gates?: boolean;
    workers?: boolean;
  }
) {
  const redis = {
    keyPrefix: "runqueue:test:",
    host: redisContainer.getHost(),
    port: redisContainer.getPort(),
  };
  const options: RunQueueOptions = {
    name: "rq",
    tracer: trace.getTracer("rq"),
    workers: 1,
    defaultEnvConcurrency: 25,
    logger: new Logger("RunQueue", "warn"),
    retryOptions: {
      maxAttempts: 5,
      factor: 1.1,
      minTimeoutInMs: 100,
      maxTimeoutInMs: 1_000,
      randomize: true,
    },
    keys,
    masterQueueConsumersDisabled: true,
    workerOptions: opts.workers
      ? { pollIntervalMs: 50, immediatePollIntervalMs: 20 }
      : { disabled: true },
    processWorkerQueueDebounceMs: 50,
    concurrencyKeyLimitsEnabled: true,
    gatesEnabled: opts.gates ?? false,
    ckMaxRunsPerKey: opts.maxRunsPerKey,
    queueSelectionStrategy: new FairQueueSelectionStrategy({ redis, keys }),
    redis,
  };
  return new RunQueue(options);
}

function makeMessage(overrides: Partial<InputPayload> = {}): InputPayload {
  return {
    runId: "r1",
    taskIdentifier: QUEUE,
    orgId: "o1234",
    projectId: "p1234",
    environmentId: "e1234",
    environmentType: "DEVELOPMENT",
    queue: QUEUE,
    timestamp: Date.now(),
    attempt: 0,
    ...overrides,
  };
}

/** Enqueues `count` runs on each key, keys in the order given, all due. */
async function enqueueKeyed(
  queue: RunQueue,
  perKey: Array<{ key: string; count: number; gates?: InputPayload["gates"] }>,
  opts: { skipDequeueProcessing?: boolean } = {}
) {
  const t0 = Date.now() - 100_000;
  let seq = 0;
  for (const { key, count, gates } of perKey) {
    for (let i = 0; i < count; i++) {
      await queue.enqueueMessage({
        env,
        message: makeMessage({
          runId: `${key}-${i}`,
          concurrencyKey: key,
          gates,
          timestamp: t0 + seq++,
        }),
        workerQueue: env.id,
        skipDequeueProcessing: opts.skipDequeueProcessing ?? true,
      });
    }
  }
}

const shard = keys.masterQueueShardForEnvironment(env.id, 2);

function dequeueOnce(queue: RunQueue, maxCount = 10) {
  return queue.testDequeueFromMasterQueue(shard, env.id, maxCount);
}

function countByKey(messages: DequeuedMessage[]) {
  const counts: Record<string, number> = {};
  for (const m of messages) {
    const key = m.message.concurrencyKey ?? "";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** The variant's ckIndex score, and the score of its oldest queued run. */
async function indexAndHeadScores(queue: RunQueue, key: string) {
  const variant = keys.queueKey(env, QUEUE, key);
  const ckIndexKey = keys.ckIndexKeyFromQueue(variant);
  const indexScore = await queue.redis.zscore(ckIndexKey, variant);
  const head = await queue.redis.zrange(variant, 0, 0, "WITHSCORES");
  return {
    indexScore: indexScore === null ? null : Number(indexScore),
    headScore: head[1] ? Number(head[1]) : null,
  };
}

vi.setConfig({ testTimeout: 60_000 });

describe("concurrency-key dequeue: max runs per key per call", () => {
  // Catches: one run a key per call whatever the key's free slots (the bug), and the setting
  // read once at startup rather than per call.
  redisTest(
    "one busy key fills the call once the setting is above 1",
    async ({ redisContainer }) => {
      let maxRunsPerKey: number | undefined = undefined;
      const queue = createQueue(redisContainer, { maxRunsPerKey: () => maxRunsPerKey });
      try {
        await queue.updateEnvConcurrencyLimits(env);
        await enqueueKeyed(queue, [{ key: "a", count: 30 }]);

        // Unset: one run a key, as before.
        expect((await dequeueOnce(queue)).length).toBe(1);

        maxRunsPerKey = 10;
        const served = await dequeueOnce(queue);
        expect(served.map((m) => m.messageId)).toEqual(
          Array.from({ length: 10 }, (_, i) => `a-${i + 1}`)
        );
        expect(await queue.lengthOfQueue(env, QUEUE, "a")).toBe(19);
        expect(await queue.currentConcurrencyOfQueue(env, QUEUE, "a")).toBe(11);

        // The key is re-scored at its new oldest run, so it is due again at once.
        const { indexScore, headScore } = await indexAndHeadScores(queue, "a");
        expect(indexScore).toBe(headScore);
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest("the setting caps one key's runs in a call", async ({ redisContainer }) => {
    const queue = createQueue(redisContainer, { maxRunsPerKey: () => 3 });
    try {
      await queue.updateEnvConcurrencyLimits(env);
      await enqueueKeyed(queue, [{ key: "a", count: 20 }]);
      expect((await dequeueOnce(queue)).length).toBe(3);
      expect(await queue.lengthOfQueue(env, QUEUE, "a")).toBe(17);
    } finally {
      await queue.quit();
    }
  });

  redisTest(
    "left-over budget is shared evenly across the keys that took a run",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { maxRunsPerKey: () => 10 });
      try {
        await queue.updateEnvConcurrencyLimits(env);
        await enqueueKeyed(queue, [
          { key: "a", count: 20 },
          { key: "b", count: 20 },
          { key: "c", count: 20 },
        ]);
        // First pass 1/1/1, then rounds of 2/2/2 and 1/0/0 share the 7 left.
        expect(countByKey(await dequeueOnce(queue))).toEqual({ a: 4, b: 3, c: 3 });
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: budget a key leaves unused in a round going only to the keys after it in that
  // round, so a later key ends up with more runs than an earlier one with the same backlog.
  redisTest(
    "budget a key leaves unused is shared by every busy key",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { maxRunsPerKey: () => 10 });
      try {
        await queue.updateEnvConcurrencyLimits(env);
        await enqueueKeyed(queue, [
          { key: "a", count: 20 },
          { key: "b", count: 1 },
          { key: "c", count: 1 },
          { key: "d", count: 20 },
        ]);
        expect(countByKey(await dequeueOnce(queue))).toEqual({ a: 4, b: 1, c: 1, d: 4 });
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a key whose only due run was just admitted read again in a top-up round, which
  // costs an extra SCARD and an empty ZRANGEBYSCORE a key on sparse traffic.
  redisTest(
    "keys with one due run cost no more Redis reads than with the setting at 1",
    async ({ redisContainer }) => {
      let maxRunsPerKey = 1;
      const queue = createQueue(redisContainer, { maxRunsPerKey: () => maxRunsPerKey });
      try {
        await queue.updateEnvConcurrencyLimits(env);
        const sparse = [
          { key: "a", count: 1 },
          { key: "b", count: 1 },
          { key: "c", count: 1 },
        ];
        const readsDuringDequeue = async () => {
          await enqueueKeyed(queue, sparse);
          await queue.redis.config("RESETSTAT");
          expect((await dequeueOnce(queue)).length).toBe(3);
          const stats = await queue.redis.info("commandstats");
          const calls = (command: string) =>
            Number(new RegExp(`cmdstat_${command}:calls=(\\d+)`).exec(stats)?.[1] ?? 0);
          return { scard: calls("scard"), zrangebyscore: calls("zrangebyscore") };
        };

        const atOne = await readsDuringDequeue();
        await queue.redis.flushdb();
        await queue.updateEnvConcurrencyLimits(env);
        maxRunsPerKey = 10;
        const atTen = await readsDuringDequeue();
        expect(atTen).toEqual(atOne);
        expect(atOne.zrangebyscore).toBeGreaterThan(0);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: the first pass changed for queues with more busy keys than the call's budget.
  redisTest(
    "with more busy keys than the budget, each key still takes one run",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { maxRunsPerKey: () => 10 });
      try {
        await queue.updateEnvConcurrencyLimits(env);
        const perKey = Array.from({ length: 12 }, (_, i) => ({
          key: `k${String(i).padStart(2, "0")}`,
          count: 5,
        }));
        await enqueueKeyed(queue, perKey);
        const counts = countByKey(await dequeueOnce(queue));
        expect(counts).toEqual(Object.fromEntries(perKey.slice(0, 10).map((p) => [p.key, 1])));
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest(
    "a key at its own limit passes the rest of the budget on",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { maxRunsPerKey: () => 10 });
      try {
        await queue.updateEnvConcurrencyLimits(env);
        // An override applies only under a queue limit.
        await queue.updateQueueConcurrencyLimits(env, QUEUE, 50);
        await queue.updateQueueConcurrencyKeyLimit(env, QUEUE, "a", 2, 60);
        await enqueueKeyed(queue, [
          { key: "a", count: 20 },
          { key: "b", count: 20 },
        ]);
        expect(countByKey(await dequeueOnce(queue))).toEqual({ a: 2, b: 8 });
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest("the per-key limit holds across calls", async ({ redisContainer }) => {
    const queue = createQueue(redisContainer, { maxRunsPerKey: () => 10 });
    try {
      await queue.updateEnvConcurrencyLimits(env);
      await queue.updateQueueConcurrencyLimits(env, QUEUE, 3);
      await enqueueKeyed(queue, [{ key: "a", count: 20 }]);
      expect((await dequeueOnce(queue)).length).toBe(3);
      expect((await dequeueOnce(queue)).length).toBe(0);
      expect(await queue.currentConcurrencyOfQueue(env, QUEUE, "a")).toBe(3);
    } finally {
      await queue.quit();
    }
  });

  redisTest("the environment's free slots cap the call", async ({ redisContainer }) => {
    const queue = createQueue(redisContainer, { maxRunsPerKey: () => 10 });
    try {
      // Limit 2 x burst 2 = 4 slots. Each key is also clamped to the env limit (2).
      await queue.updateEnvConcurrencyLimits({ ...env, maximumConcurrencyLimit: 2 });
      await enqueueKeyed(queue, [
        { key: "a", count: 20 },
        { key: "b", count: 20 },
        { key: "c", count: 20 },
      ]);
      expect(countByKey(await dequeueOnce(queue))).toEqual({ a: 2, b: 1, c: 1 });
      expect((await dequeueOnce(queue)).length).toBe(0);
    } finally {
      await queue.quit();
    }
  });

  redisTest(
    "a gate with two free slots admits two, then backs the key off",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer, { maxRunsPerKey: () => 10, gates: true });
      try {
        await queue.updateEnvConcurrencyLimits(env);
        await queue.updateQueueConcurrencyLimits(env, "shared-gate", 2);
        await enqueueKeyed(queue, [{ key: "a", count: 10, gates: [{ queue: "shared-gate" }] }]);
        const before = Date.now();
        expect((await dequeueOnce(queue)).length).toBe(2);
        expect(await queue.lengthOfQueue(env, QUEUE, "a")).toBe(8);
        // Blocked: re-scored into the future, not at its (past) head.
        const { indexScore } = await indexAndHeadScores(queue, "a");
        expect(indexScore).toBeGreaterThan(before);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a hot key held to one run per wake job. A full call makes the wake job go again.
  redisTest("the wake job drains a busy key without the sweep", async ({ redisContainer }) => {
    const queue = createQueue(redisContainer, { maxRunsPerKey: () => 10, workers: true });
    try {
      await queue.updateEnvConcurrencyLimits(env);
      await enqueueKeyed(queue, [{ key: "a", count: 50 }], { skipDequeueProcessing: false });
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && (await queue.lengthOfQueue(env, QUEUE, "a")) > 0) {
        await setTimeout(50);
      }
      expect(await queue.lengthOfQueue(env, QUEUE, "a")).toBe(0);
      expect(await queue.currentConcurrencyOfQueue(env, QUEUE, "a")).toBe(50);
    } finally {
      await queue.quit();
    }
  });
});
