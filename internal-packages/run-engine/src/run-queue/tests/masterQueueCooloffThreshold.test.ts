import { redisTest } from "@internal/testcontainers";
import type { StartedRedisContainer } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { Decimal } from "@trigger.dev/database";
import { FairQueueSelectionStrategy } from "../fairQueueSelectionStrategy.js";
import { RunQueue } from "../index.js";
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
  environmentId: "e1234",
  environmentType: "DEVELOPMENT",
  queue: "task/my-task",
  timestamp: Date.now(),
  attempt: 0,
};

function createQueue(
  redisContainer: StartedRedisContainer,
  cooloffCountThreshold: number,
  cooloffPeriodMs = 60_000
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
    // The test runs every sweep itself, so it controls how many empty results the queue gets.
    masterQueueConsumersDisabled: true,
    masterQueueCooloffPeriodMs: cooloffPeriodMs,
    masterQueueCooloffCountThreshold: cooloffCountThreshold,
  });
}

/**
 * Leaves the queue at its concurrency limit with one run still queued, runs `emptySweeps` sweeps
 * (each returns nothing for the queue), frees the slot, and runs one more sweep. Returns whether
 * that sweep moved the queued run, i.e. whether the queue was not parked. `beforeEmptySweep` runs
 * before each empty sweep.
 */
async function queuedRunMovesAfterEmptySweeps(
  queue: RunQueue,
  emptySweeps: number,
  beforeEmptySweep?: (sweep: number) => Promise<void>
) {
  await queue.updateQueueConcurrencyLimits(authenticatedEnvDev, messageDev.queue, 1);

  for (const runId of ["r1", "r2"]) {
    await queue.enqueueMessage({
      env: authenticatedEnvDev,
      message: { ...messageDev, runId },
      workerQueue: "main",
      skipDequeueProcessing: true,
    });
  }

  // The first sweep moves r1 and fills the queue's only slot.
  await queue.processMasterQueueForEnvironment(authenticatedEnvDev.id);
  const first = await queue.dequeueMessageFromWorkerQueue("consumer", "main");
  expect(first?.messageId).toBe("r1");

  for (let sweep = 0; sweep < emptySweeps; sweep++) {
    await beforeEmptySweep?.(sweep);
    await queue.processMasterQueueForEnvironment(authenticatedEnvDev.id);
  }
  expect(await queue.currentConcurrencyOfQueue(authenticatedEnvDev, messageDev.queue)).toBe(1);

  // Free the slot without the ack's own dequeue, so only the next sweep can move r2.
  await queue.acknowledgeMessage(messageDev.orgId, "r1", { skipDequeueProcessing: true });
  await queue.processMasterQueueForEnvironment(authenticatedEnvDev.id);

  const second = await queue.dequeueMessageFromWorkerQueue("consumer", "main");
  return second?.messageId === "r2";
}

describe("RunQueue master queue cooloff threshold", () => {
  for (const threshold of [1, 3]) {
    // Catches: a threshold of N parking the queue only after N+1 empty results.
    redisTest(
      `a threshold of ${threshold} parks the queue after ${threshold} empty results`,
      async ({ redisContainer }) => {
        const queue = createQueue(redisContainer, threshold);
        try {
          expect(await queuedRunMovesAfterEmptySweeps(queue, threshold)).toBe(false);
        } finally {
          await queue.quit();
        }
      }
    );

    // Catches: the first empty result after a cooloff expires not being counted, so a queue still at
    // its limit takes N+1 empty results to park again.
    redisTest(
      `a threshold of ${threshold} parks the queue again after ${threshold} empty results once a cooloff expires`,
      async ({ redisContainer }) => {
        const cooloffPeriodMs = 60_000;
        const queue = createQueue(redisContainer, threshold, cooloffPeriodMs);
        try {
          // The first N empty sweeps park the queue. Move the clock past that cooloff, then run N
          // more; the clock stays put, so the second cooloff can't expire before the final sweep.
          const runMoved = await queuedRunMovesAfterEmptySweeps(
            queue,
            threshold * 2,
            async (sweep) => {
              if (sweep === threshold) {
                const pastCooloff = Date.now() + cooloffPeriodMs + 1_000;
                vi.useFakeTimers({ toFake: ["Date"], now: pastCooloff });
              }
            }
          );
          expect(runMoved).toBe(false);
        } finally {
          vi.useRealTimers();
          await queue.quit();
        }
      }
    );

    // Catches: parking a queue before it has had N empty results.
    redisTest(
      `a threshold of ${threshold} does not park the queue after ${threshold - 1} empty results`,
      async ({ redisContainer }) => {
        const queue = createQueue(redisContainer, threshold);
        try {
          expect(await queuedRunMovesAfterEmptySweeps(queue, threshold - 1)).toBe(true);
        } finally {
          await queue.quit();
        }
      }
    );
  }
});
