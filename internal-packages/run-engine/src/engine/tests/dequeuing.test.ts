import {
  assertNonNullable,
  containerTest,
  containerTestWithIsolatedRedis,
} from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import type { DequeuedMessage } from "@trigger.dev/core/v3";
import { generateFriendlyId } from "@trigger.dev/core/v3/isomorphic";
import type { PrismaClientOrTransaction } from "@trigger.dev/database";
import { expect } from "vitest";
import { setTimeout } from "node:timers/promises";
import type { MinimalAuthenticatedEnvironment } from "../../shared/index.js";
import { MASTER_QUEUE_DEFAULTS } from "../../run-queue/index.js";
import { RunEngine } from "../index.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";

vi.setConfig({ testTimeout: 60_000 });

describe("RunEngine dequeuing", () => {
  containerTest("Dequeues 5 runs", async ({ prisma, redisOptions }) => {
    const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");

    const engine = new RunEngine({
      prisma,
      worker: {
        redis: redisOptions,
        workers: 1,
        tasksPerWorker: 10,
        pollIntervalMs: 100,
      },
      queue: {
        redis: redisOptions,
        masterQueueConsumersDisabled: true,
        processWorkerQueueDebounceMs: 50,
      },
      runLock: {
        redis: redisOptions,
      },
      machines: {
        defaultMachine: "small-1x",
        machines: {
          "small-1x": {
            name: "small-1x" as const,
            cpu: 0.5,
            memory: 0.5,
            centsPerMs: 0.0001,
          },
        },
        baseCostInCents: 0.0005,
      },
      tracer: trace.getTracer("test", "0.0.0"),
    });

    try {
      const taskIdentifier = "test-task";

      //create background worker
      await setupBackgroundWorker(engine, authenticatedEnvironment, taskIdentifier);

      //trigger the runs
      const runs = await triggerRuns({
        engine,
        environment: authenticatedEnvironment,
        taskIdentifier,
        prisma,
        count: 10,
      });
      expect(runs.length).toBe(10);

      //dequeue
      await engine.runQueue.processMasterQueueForEnvironment(authenticatedEnvironment.id, 5);

      const dequeued: DequeuedMessage[] = [];
      for (let i = 0; i < 5; i++) {
        dequeued.push(
          ...(await engine.dequeueFromWorkerQueue({
            consumerId: "test_12345",
            workerQueue: "main",
          }))
        );
      }

      expect(dequeued.length).toBe(5);
    } finally {
      await engine.quit();
    }
  });

  containerTest(
    "Direct nack after dequeue clears concurrency and allows recovery",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");

      // Use a short heartbeat timeout so the stalled system recovers the run quickly
      const pendingExecutingTimeout = 1000;

      const engine = new RunEngine({
        prisma,
        worker: {
          redis: redisOptions,
          workers: 1,
          tasksPerWorker: 10,
          pollIntervalMs: 100,
        },
        queue: {
          redis: redisOptions,
          masterQueueConsumersDisabled: true,
          processWorkerQueueDebounceMs: 50,
        },
        runLock: {
          redis: redisOptions,
        },
        machines: {
          defaultMachine: "small-1x",
          machines: {
            "small-1x": {
              name: "small-1x" as const,
              cpu: 0.5,
              memory: 0.5,
              centsPerMs: 0.0001,
            },
          },
          baseCostInCents: 0.0005,
        },
        heartbeatTimeoutsMs: {
          PENDING_EXECUTING: pendingExecutingTimeout,
        },
        tracer: trace.getTracer("test", "0.0.0"),
      });

      try {
        const taskIdentifier = "test-task";

        // Setup background worker
        await setupBackgroundWorker(engine, authenticatedEnvironment, taskIdentifier);

        // Trigger a single run
        const runs = await triggerRuns({
          engine,
          environment: authenticatedEnvironment,
          taskIdentifier,
          prisma,
          count: 1,
        });
        expect(runs.length).toBe(1);
        const run = runs[0];

        // Process master queue to move run to worker queue
        await engine.runQueue.processMasterQueueForEnvironment(authenticatedEnvironment.id, 1);

        // Wait for processing
        await setTimeout(500);

        // Dequeue from worker queue - this puts run in concurrency sets and creates PENDING_EXECUTING snapshot
        const dequeued = await engine.dequeueFromWorkerQueue({
          consumerId: "test_12345",
          workerQueue: "main",
        });
        expect(dequeued.length).toBe(1);
        assertNonNullable(dequeued[0]);

        // Verify run is in PENDING_EXECUTING state
        const executionDataBefore = await engine.getRunExecutionData({ runId: run.id });
        assertNonNullable(executionDataBefore);
        expect(executionDataBefore.snapshot.executionStatus).toBe("PENDING_EXECUTING");

        // Verify run is in concurrency
        const envConcurrencyBefore =
          await engine.runQueue.currentConcurrencyOfEnvironment(authenticatedEnvironment);
        expect(envConcurrencyBefore).toBe(1);

        // Simulate DB failure fallback: call nackMessage directly via Redis
        // This is what happens when the catch block can't read from Postgres
        await engine.runQueue.nackMessage({
          orgId: authenticatedEnvironment.organization.id,
          environmentId: authenticatedEnvironment.id,
          messageId: run.id,
        });

        // Verify concurrency is cleared - this is the key fix!
        // Without this fix, the run would stay in concurrency sets forever
        const envConcurrencyAfter =
          await engine.runQueue.currentConcurrencyOfEnvironment(authenticatedEnvironment);
        expect(envConcurrencyAfter).toBe(0);

        // Verify the message is back in the queue
        const envQueueLength = await engine.runQueue.lengthOfEnvQueue(authenticatedEnvironment);
        expect(envQueueLength).toBe(1);

        // Wait for the stalled system to detect and recover the PENDING_EXECUTING run.
        // It calls tryNackAndRequeue, which updates Postgres state to QUEUED.
        const recoveryDeadline = performance.now() + 10_000;
        let executionDataAfterStall = await engine.getRunExecutionData({ runId: run.id });
        while (
          executionDataAfterStall?.snapshot.executionStatus !== "QUEUED" &&
          performance.now() < recoveryDeadline
        ) {
          await setTimeout(100);
          executionDataAfterStall = await engine.getRunExecutionData({ runId: run.id });
        }
        assertNonNullable(executionDataAfterStall);
        expect(
          executionDataAfterStall.snapshot.executionStatus,
          "the stalled system never moved the run back to QUEUED"
        ).toBe("QUEUED");

        // The requeue carries a randomized retry delay (2-4 s), so sweep until the run is due
        // and reaches the worker queue rather than sweeping once.
        const redequeueDeadline = performance.now() + 10_000;
        let dequeuedAgain: Awaited<ReturnType<typeof engine.dequeueFromWorkerQueue>> = [];
        while (dequeuedAgain.length === 0 && performance.now() < redequeueDeadline) {
          await engine.runQueue.processMasterQueueForEnvironment(authenticatedEnvironment.id, 1);
          dequeuedAgain = await engine.dequeueFromWorkerQueue({
            consumerId: "test_12345",
            workerQueue: "main",
            blockingPopTimeoutSeconds: 1,
          });
        }
        expect(dequeuedAgain.length, "the requeued run never reached the worker queue").toBe(1);
        assertNonNullable(dequeuedAgain[0]);
        expect(dequeuedAgain[0].run.id).toBe(run.id);
      } finally {
        await engine.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "passes the master-queue cooloff and dequeue-count options to the run queue",
    async ({ prisma, redisOptions }) => {
      const parkActive = () => true;
      const parkMaxMs = () => 30_000;
      const cooloffOverrides = () => ({ countThreshold: 1 });
      const ckMaxRunsPerKey = () => 5;
      const engine = new RunEngine({
        prisma,
        worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, pollIntervalMs: 100 },
        queue: {
          redis: redisOptions,
          masterQueueConsumersDisabled: true,
          masterQueueCooloffPeriodMs: 12_345,
          masterQueueCooloffCountThreshold: 3,
          masterQueueCooloffOverrides: cooloffOverrides,
          ckMaxRunsPerKey,
          masterQueueConsumerDequeueCount: 7,
          gateSkipAhead: {
            enabled: true,
            readMultiplier: 4,
            park: { active: parkActive, rechecksPerSecond: 20, maxMs: parkMaxMs },
          },
        },
        runLock: { redis: redisOptions },
        machines: {
          defaultMachine: "small-1x",
          machines: {
            "small-1x": { name: "small-1x" as const, cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
          },
          baseCostInCents: 0.0001,
        },
        tracer: trace.getTracer("test", "0.0.0"),
      });

      try {
        expect(engine.runQueue.options).toMatchObject({
          masterQueueCooloffPeriodMs: 12_345,
          masterQueueCooloffCountThreshold: 3,
          masterQueueConsumerDequeueCount: 7,
          gateSkipAhead: {
            enabled: true,
            readMultiplier: 4,
            park: { active: parkActive, rechecksPerSecond: 20, maxMs: parkMaxMs },
          },
        });
        // The webapp's runtime cooloff flags reach the sweep only through this option.
        expect(engine.runQueue.options.masterQueueCooloffOverrides).toBe(cooloffOverrides);
        expect(engine.runQueue.options.ckMaxRunsPerKey).toBe(ckMaxRunsPerKey);
      } finally {
        await engine.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "uses the run queue's master-queue defaults when the options are unset",
    async ({ prisma, redisOptions }) => {
      const engine = new RunEngine({
        prisma,
        worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, pollIntervalMs: 100 },
        queue: { redis: redisOptions, masterQueueConsumersDisabled: true },
        runLock: { redis: redisOptions },
        machines: {
          defaultMachine: "small-1x",
          machines: {
            "small-1x": { name: "small-1x" as const, cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
          },
          baseCostInCents: 0.0001,
        },
        tracer: trace.getTracer("test", "0.0.0"),
      });

      try {
        // Unset options must reach the run queue as undefined, so it falls back to its defaults.
        expect(engine.runQueue.options.masterQueueCooloffPeriodMs).toBeUndefined();
        expect(engine.runQueue.options.masterQueueCooloffCountThreshold).toBeUndefined();
        expect(engine.runQueue.options.masterQueueCooloffOverrides).toBeUndefined();
        expect(engine.runQueue.options.ckMaxRunsPerKey).toBeUndefined();
        expect(engine.runQueue.options.masterQueueConsumerDequeueCount).toBeUndefined();
        expect(engine.runQueue.options.gateSkipAhead).toBeUndefined();
        // The defaults the webapp env schema also uses. Changing them changes every deployment
        // that does not set the env vars.
        expect(MASTER_QUEUE_DEFAULTS).toEqual({
          cooloffPeriodMs: 10_000,
          cooloffCountThreshold: 10,
          consumerDequeueCount: 10,
        });
      } finally {
        await engine.quit();
      }
    }
  );
});

async function triggerRuns({
  engine,
  environment,
  taskIdentifier,
  prisma,
  count,
}: {
  engine: RunEngine;
  environment: MinimalAuthenticatedEnvironment;
  taskIdentifier: string;
  prisma: PrismaClientOrTransaction;
  count: number;
}) {
  const runs = [];
  for (let i = 0; i < count; i++) {
    runs[i] = await engine.trigger(
      {
        number: i,
        friendlyId: generateFriendlyId("run"),
        environment,
        taskIdentifier,
        payload: "{}",
        payloadType: "application/json",
        context: {},
        traceContext: {},
        traceId: "t12345",
        spanId: "s12345",
        workerQueue: "main",
        queue: `task/${taskIdentifier}`,
        isTest: false,
        tags: [],
      },
      prisma
    );
  }

  return runs;
}
