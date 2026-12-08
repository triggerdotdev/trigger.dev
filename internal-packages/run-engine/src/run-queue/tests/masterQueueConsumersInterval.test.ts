import { redisTest } from "@internal/testcontainers";
import type { StartedRedisContainer } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { Decimal } from "@trigger.dev/database";
import { setTimeout } from "node:timers/promises";
import { FairQueueSelectionStrategy } from "../fairQueueSelectionStrategy.js";
import {
  MASTER_QUEUE_CONSUMERS_INTERVAL,
  RunQueue,
  resolveMasterQueueConsumersIntervalMs,
} from "../index.js";
import { RunQueueFullKeyProducer } from "../keyProducer.js";
import type { InputPayload } from "../types.js";

const keys = new RunQueueFullKeyProducer();

const authenticatedEnvDev = {
  id: "e1234",
  type: "DEVELOPMENT" as const,
  maximumConcurrencyLimit: 10,
  concurrencyLimitBurstFactor: new Decimal(2.0),
  project: { id: "p1234" },
  organization: { id: "o1234" },
};

const messageDev: InputPayload = {
  runId: "r4321",
  taskIdentifier: "task/my-task",
  orgId: "o1234",
  projectId: "p1234",
  environmentId: "e4321",
  environmentType: "DEVELOPMENT",
  queue: "task/my-task",
  timestamp: Date.now(),
  attempt: 0,
};

function createQueue(
  redisContainer: StartedRedisContainer,
  intervalMs: () => number | undefined,
  intervalFallbackMs?: number
) {
  const redis = {
    keyPrefix: "runqueue:test:",
    host: redisContainer.getHost(),
    port: redisContainer.getPort(),
  };

  return new RunQueue({
    name: "rq",
    tracer: trace.getTracer("rq"),
    workers: 1,
    defaultEnvConcurrency: 25,
    dequeueBlockingTimeoutSeconds: 1,
    keys,
    queueSelectionStrategy: new FairQueueSelectionStrategy({ redis, keys }),
    redis,
    // One consumer, so every read of the interval comes from the same sweep loop.
    shardCount: 1,
    masterQueueConsumersIntervalMs: intervalMs,
    masterQueueConsumersIntervalFallbackMs: intervalFallbackMs,
  });
}

/** Records when the sweep loop reads its interval: once before every wait, i.e. once per sweep. */
function intervalReader(initialMs: number | "throw" | undefined) {
  const readTimes: number[] = [];
  const reader = {
    valueMs: initialMs,
    readTimes,
    read: () => {
      readTimes.push(performance.now());
      if (reader.valueMs === "throw") {
        throw new Error("flags unavailable");
      }
      return reader.valueMs;
    },
    gapsFrom(index: number) {
      return readTimes.slice(index + 1).map((time, i) => time - readTimes[index + i]!);
    },
    async waitForReads(count: number, timeoutMs: number) {
      const deadline = performance.now() + timeoutMs;
      while (readTimes.length < count && performance.now() < deadline) {
        await setTimeout(20);
      }
      expect(
        readTimes.length,
        `the sweep loop read its interval fewer than ${count} times`
      ).toBeGreaterThanOrEqual(count);
    },
  };
  return reader;
}

describe("RunQueue master queue consumers interval", () => {
  redisTest(
    "the sweep interval follows the function's value without a restart",
    { timeout: 30_000 },
    async ({ redisContainer }) => {
      const interval = intervalReader(500);
      const queue = createQueue(redisContainer, interval.read);

      try {
        // Skip the enqueue-triggered job so only a sweep can move the run to the worker queue.
        await queue.enqueueMessage({
          env: authenticatedEnvDev,
          message: messageDev,
          workerQueue: "main",
          skipDequeueProcessing: true,
        });

        const deadline = performance.now() + 5_000;
        let dequeued = await queue.dequeueMessageFromWorkerQueue("test_12345", "main");
        while (!dequeued && performance.now() < deadline) {
          dequeued = await queue.dequeueMessageFromWorkerQueue("test_12345", "main");
        }
        expect(dequeued?.messageId, "no sweep moved the run to the worker queue").toEqual(
          messageDev.runId
        );

        await interval.waitForReads(3, 5_000);
        const fastGaps = interval.gapsFrom(0);
        expect(Math.max(...fastGaps)).toBeLessThan(1_400);

        // Raise the interval. The wait already under way finishes first, then every wait is longer.
        interval.valueMs = 2_000;
        const raisedFrom = interval.readTimes.length;
        await interval.waitForReads(raisedFrom + 3, 10_000);
        const slowGaps = interval.gapsFrom(raisedFrom).slice(0, 2);
        for (const gap of slowGaps) {
          expect(gap).toBeGreaterThanOrEqual(1_950);
        }

        // Lower it again.
        interval.valueMs = 500;
        const loweredFrom = interval.readTimes.length;
        await interval.waitForReads(loweredFrom + 3, 10_000);
        const loweredGaps = interval.gapsFrom(loweredFrom).slice(0, 2);
        expect(Math.max(...loweredGaps)).toBeLessThan(1_400);
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest(
    "an interval below the minimum is raised to it",
    { timeout: 30_000 },
    async ({ redisContainer }) => {
      const interval = intervalReader(1);
      const queue = createQueue(redisContainer, interval.read);

      try {
        await interval.waitForReads(4, 5_000);
        for (const gap of interval.gapsFrom(0).slice(0, 3)) {
          expect(gap).toBeGreaterThanOrEqual(MASTER_QUEUE_CONSUMERS_INTERVAL.minOverrideMs - 50);
        }
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: a failing read speeding sweeps up to a short default, multiplying sweep load.
  redisTest(
    "a failing read keeps the last good interval, or the fallback before any good read",
    { timeout: 30_000 },
    async ({ redisContainer }) => {
      const interval = intervalReader("throw");
      const queue = createQueue(redisContainer, interval.read, 1_500);

      try {
        await interval.waitForReads(3, 10_000);
        for (const gap of interval.gapsFrom(0).slice(0, 2)) {
          expect(gap, "a failed first read didn't use the fallback").toBeGreaterThanOrEqual(1_450);
        }

        // One good read of 2s, then failures again: the loop keeps 2s, not the 1.5s fallback.
        interval.valueMs = 2_000;
        const goodFrom = interval.readTimes.length;
        await interval.waitForReads(goodFrom + 1, 5_000);
        interval.valueMs = "throw";
        await interval.waitForReads(goodFrom + 3, 10_000);
        for (const gap of interval.gapsFrom(goodFrom).slice(0, 2)) {
          expect(gap, "a failed read didn't keep the last good interval").toBeGreaterThanOrEqual(
            1_950
          );
        }
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: an operator value of hours (or Infinity, or a broken read) stalling or speeding up every
  // sweep. The upper bound is 60s, too long to observe in the loop above.
  test("clamps a dynamic interval and keeps the last good one when a read fails", () => {
    const { defaultMs, minOverrideMs, maxOverrideMs } = MASTER_QUEUE_CONSUMERS_INTERVAL;
    const fail = () => {
      throw new Error("flags unavailable");
    };

    expect(resolveMasterQueueConsumersIntervalMs(() => 15_000)).toBe(15_000);
    expect(resolveMasterQueueConsumersIntervalMs(() => 3_600_000)).toBe(maxOverrideMs);
    expect(resolveMasterQueueConsumersIntervalMs(() => 0)).toBe(minOverrideMs);

    // Before any good read: the fallback as given, else the default.
    const errors: unknown[] = [];
    const state = { fallbackMs: 5_000, onError: (error: unknown) => errors.push(error) };
    expect(resolveMasterQueueConsumersIntervalMs(() => Number.NaN, state)).toBe(5_000);
    expect(resolveMasterQueueConsumersIntervalMs(() => Number.POSITIVE_INFINITY, state)).toBe(
      5_000
    );
    expect(resolveMasterQueueConsumersIntervalMs(fail, state)).toBe(5_000);
    expect(errors).toHaveLength(1);
    expect(resolveMasterQueueConsumersIntervalMs(fail, { fallbackMs: 100 })).toBe(100);
    expect(resolveMasterQueueConsumersIntervalMs(fail)).toBe(defaultMs);

    // After a good read: that interval, not the fallback.
    expect(resolveMasterQueueConsumersIntervalMs(() => 20_000, state)).toBe(20_000);
    expect(resolveMasterQueueConsumersIntervalMs(() => Number.NaN, state)).toBe(20_000);
    expect(resolveMasterQueueConsumersIntervalMs(() => Number.POSITIVE_INFINITY, state)).toBe(
      20_000
    );
    expect(resolveMasterQueueConsumersIntervalMs(fail, state)).toBe(20_000);
    expect(errors).toHaveLength(2);

    // Catches: a configured interval outside the override bounds being clamped when no override is
    // set, changing the sweep rate on deploy for anyone who set it below 500ms or above 60s.
    for (const configuredMs of [250, 120_000]) {
      const noOverride = { fallbackMs: configuredMs };
      expect(resolveMasterQueueConsumersIntervalMs(() => undefined, noOverride)).toBe(configuredMs);

      // Set the override, then clear it: back to the configured interval as given.
      expect(resolveMasterQueueConsumersIntervalMs(() => 5_000, noOverride)).toBe(5_000);
      expect(resolveMasterQueueConsumersIntervalMs(() => undefined, noOverride)).toBe(configuredMs);
      // A failure after the clear keeps the configured interval, not the old override.
      expect(resolveMasterQueueConsumersIntervalMs(fail, noOverride)).toBe(configuredMs);
    }
    expect(resolveMasterQueueConsumersIntervalMs(() => undefined)).toBe(defaultMs);

    // A static value is used as given, as before.
    expect(resolveMasterQueueConsumersIntervalMs(100)).toBe(100);
    expect(resolveMasterQueueConsumersIntervalMs(undefined)).toBe(defaultMs);
  });
});
