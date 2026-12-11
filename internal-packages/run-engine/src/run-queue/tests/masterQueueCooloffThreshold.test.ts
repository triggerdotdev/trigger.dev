import { redisTest } from "@internal/testcontainers";
import type { StartedRedisContainer } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { Decimal } from "@trigger.dev/database";
import { FairQueueSelectionStrategy } from "../fairQueueSelectionStrategy.js";
import {
  MASTER_QUEUE_COOLOFF_OVERRIDE_BOUNDS,
  type MasterQueueCooloffRead,
  type MasterQueueCooloffState,
  RunQueue,
  resolveMasterQueueCooloffSettings,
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
  environmentId: "e1234",
  environmentType: "DEVELOPMENT",
  queue: "task/my-task",
  timestamp: Date.now(),
  attempt: 0,
};

function createQueue(
  redisContainer: StartedRedisContainer,
  cooloffCountThreshold: number,
  cooloffPeriodMs = 60_000,
  cooloffOverrides?: MasterQueueCooloffRead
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
    masterQueueCooloffOverrides: cooloffOverrides,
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
  beforeEmptySweep?: (sweep: number) => Promise<void>,
  queueName = messageDev.queue
) {
  await queue.updateQueueConcurrencyLimits(authenticatedEnvDev, queueName, 1);
  const [firstRunId, secondRunId] = [`${queueName}-r1`, `${queueName}-r2`];

  for (const runId of [firstRunId, secondRunId]) {
    await queue.enqueueMessage({
      env: authenticatedEnvDev,
      message: { ...messageDev, queue: queueName, runId },
      workerQueue: "main",
      skipDequeueProcessing: true,
    });
  }

  // The first sweep moves r1 and fills the queue's only slot.
  await queue.processMasterQueueForEnvironment(authenticatedEnvDev.id);
  const first = await queue.dequeueMessageFromWorkerQueue("consumer", "main");
  expect(first?.messageId).toBe(firstRunId);

  for (let sweep = 0; sweep < emptySweeps; sweep++) {
    await beforeEmptySweep?.(sweep);
    await queue.processMasterQueueForEnvironment(authenticatedEnvDev.id);
  }
  expect(await queue.currentConcurrencyOfQueue(authenticatedEnvDev, queueName)).toBe(1);

  // Free the slot without the ack's own dequeue, so only the next sweep can move the second run.
  await queue.acknowledgeMessage(
    { orgId: messageDev.orgId, environmentId: messageDev.environmentId, messageId: firstRunId },
    { skipDequeueProcessing: true }
  );
  await queue.processMasterQueueForEnvironment(authenticatedEnvDev.id);

  const second = await queue.dequeueMessageFromWorkerQueue("consumer", "main");
  return second?.messageId === secondRunId;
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

describe("RunQueue master queue cooloff overrides", () => {
  const configured = { countThreshold: 10, periodMs: 10_000 };

  it("uses the configured settings when there is no read function", () => {
    expect(resolveMasterQueueCooloffSettings(configured, undefined)).toEqual(configured);
  });

  it("uses the configured value for each setting the read leaves undefined", () => {
    expect(resolveMasterQueueCooloffSettings(configured, () => ({ countThreshold: 1 }))).toEqual({
      countThreshold: 1,
      periodMs: 10_000,
    });
    expect(resolveMasterQueueCooloffSettings(configured, () => undefined)).toEqual(configured);
  });

  it("clamps an override to the bounds", () => {
    const bounds = MASTER_QUEUE_COOLOFF_OVERRIDE_BOUNDS;
    expect(
      resolveMasterQueueCooloffSettings(configured, () => ({ countThreshold: 0, periodMs: 1 }))
    ).toEqual({ countThreshold: bounds.minCountThreshold, periodMs: bounds.minPeriodMs });
    expect(
      resolveMasterQueueCooloffSettings(configured, () => ({
        countThreshold: 1_000,
        periodMs: 10_000_000,
      }))
    ).toEqual({ countThreshold: bounds.maxCountThreshold, periodMs: bounds.maxPeriodMs });
  });

  // Catches: a failing flag read changing the cooloff mid-incident.
  it("keeps the last good settings when the read throws or returns a non-finite value", () => {
    const state: MasterQueueCooloffState = {};
    const errors: unknown[] = [];
    state.onError = (error) => errors.push(error);

    resolveMasterQueueCooloffSettings(
      configured,
      () => ({ countThreshold: 2, periodMs: 5_000 }),
      state
    );

    expect(
      resolveMasterQueueCooloffSettings(
        configured,
        () => {
          throw new Error("flags unavailable");
        },
        state
      )
    ).toEqual({ countThreshold: 2, periodMs: 5_000 });
    expect(errors).toHaveLength(1);

    expect(
      resolveMasterQueueCooloffSettings(configured, () => ({ countThreshold: Number.NaN }), state)
    ).toEqual({ countThreshold: 2, periodMs: 10_000 });
  });

  it("uses the configured settings when the first read throws", () => {
    expect(
      resolveMasterQueueCooloffSettings(configured, () => {
        throw new Error("flags unavailable");
      })
    ).toEqual(configured);
  });

  // Catches: the override not reaching the sweep, or being read only at startup.
  redisTest(
    "an override changes the threshold without a restart, and clearing it restores the configured one",
    async ({ redisContainer }) => {
      let override: number | undefined;
      const queue = createQueue(redisContainer, 10, 60_000, () => ({ countThreshold: override }));
      try {
        // Configured 10: one empty result doesn't park the queue.
        expect(await queuedRunMovesAfterEmptySweeps(queue, 1, undefined, "task/before")).toBe(true);

        override = 1;
        expect(await queuedRunMovesAfterEmptySweeps(queue, 1, undefined, "task/during")).toBe(
          false
        );

        override = undefined;
        expect(await queuedRunMovesAfterEmptySweeps(queue, 1, undefined, "task/after")).toBe(true);
      } finally {
        await queue.quit();
      }
    }
  );

  // Catches: parking with the configured period instead of the sweep's overridden one.
  redisTest(
    "an override changes how long a parked queue is skipped",
    async ({ redisContainer }) => {
      // Configured 60 s; the override shortens it to 1 s.
      const queue = createQueue(redisContainer, 1, 60_000, () => ({ periodMs: 1_000 }));
      try {
        await queue.updateQueueConcurrencyLimits(authenticatedEnvDev, messageDev.queue, 1);
        for (const runId of ["r1", "r2"]) {
          await queue.enqueueMessage({
            env: authenticatedEnvDev,
            message: { ...messageDev, runId },
            workerQueue: "main",
            skipDequeueProcessing: true,
          });
        }

        await queue.processMasterQueueForEnvironment(authenticatedEnvDev.id); // moves r1
        const parked = await queue.processMasterQueueForEnvironment(authenticatedEnvDev.id);
        expect(parked).toMatchObject({ cooloffParkedQueues: 1 });

        // Past the overridden 1 s, well inside the configured 60 s.
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1_500 });
        const afterPeriod = await queue.processMasterQueueForEnvironment(authenticatedEnvDev.id);
        expect(afterPeriod).toMatchObject({ attemptedQueues: 1, cooloffSkippedQueues: 0 });
      } finally {
        vi.useRealTimers();
        await queue.quit();
      }
    }
  );

  // Catches: the sweep not reporting skipped and parked queues, which the rollout is measured by.
  redisTest("a sweep reports the queues it parked and skipped", async ({ redisContainer }) => {
    const queue = createQueue(redisContainer, 10, 60_000, () => ({ countThreshold: 1 }));
    try {
      await queue.updateQueueConcurrencyLimits(authenticatedEnvDev, messageDev.queue, 1);
      for (const runId of ["r1", "r2"]) {
        await queue.enqueueMessage({
          env: authenticatedEnvDev,
          message: { ...messageDev, runId },
          workerQueue: "main",
          skipDequeueProcessing: true,
        });
      }

      const moved = await queue.processMasterQueueForEnvironment(authenticatedEnvDev.id);
      expect(moved).toMatchObject({
        attemptedQueues: 1,
        messagesDequeued: 1,
        cooloffParkedQueues: 0,
      });

      const parked = await queue.processMasterQueueForEnvironment(authenticatedEnvDev.id);
      expect(parked).toMatchObject({
        attemptedQueues: 1,
        messagesDequeued: 0,
        cooloffParkedQueues: 1,
      });

      const skipped = await queue.processMasterQueueForEnvironment(authenticatedEnvDev.id);
      expect(skipped).toMatchObject({ attemptedQueues: 0, cooloffSkippedQueues: 1 });
    } finally {
      await queue.quit();
    }
  });
});
