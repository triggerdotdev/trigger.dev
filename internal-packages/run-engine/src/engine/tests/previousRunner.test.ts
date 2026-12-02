import { containerTestWithIsolatedRedis } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import type { DequeuedMessage } from "@trigger.dev/core/v3";
import { runnerIdForAttempt, runnerIdForRestore } from "@trigger.dev/core/v3/isomorphic";
import { setTimeout } from "node:timers/promises";
import { expect } from "vitest";
import { RunEngine } from "../index.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";

type RedisOptions = ConstructorParameters<typeof RunEngine>[0]["queue"]["redis"];
type Prisma = ConstructorParameters<typeof RunEngine>[0]["prisma"];

function engineFor(prisma: Prisma, redisOptions: RedisOptions) {
  return new RunEngine({
    prisma,
    worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, pollIntervalMs: 100 },
    queue: {
      redis: redisOptions,
      masterQueueConsumersDisabled: true,
      processWorkerQueueDebounceMs: 50,
    },
    runLock: { redis: redisOptions },
    machines: {
      defaultMachine: "small-1x",
      machines: {
        "small-1x": { name: "small-1x" as const, cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
      },
      baseCostInCents: 0.0001,
    },
    // A retry with no delay stays on its runner; any delay sends it back through the queue.
    retryWarmStartThresholdMs: 100,
    tracer: trace.getTracer("test", "0.0.0"),
  });
}

async function dequeueOne(
  engine: RunEngine,
  environmentId: string,
  runnerId: string,
  what: string
): Promise<DequeuedMessage> {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    await engine.runQueue.processMasterQueueForEnvironment(environmentId);
    const [message] = await engine.dequeueFromWorkerQueue({
      consumerId: "test_12345",
      workerQueue: "main",
      runnerId,
      blockingPopTimeoutSeconds: 1,
    });
    if (message) return message;
    await setTimeout(50);
  }
  throw new Error(`${what} was never dequeued`);
}

const userError = {
  type: "BUILT_IN_ERROR" as const,
  name: "Error",
  message: "Retry me",
  stackTrace: "Error: Retry me",
};

async function failForRetry(
  engine: RunEngine,
  runId: string,
  snapshotId: string,
  runnerId: string
) {
  const delay = 100;
  const failed = await engine.completeRunAttempt({
    runId,
    snapshotId,
    runnerId,
    completion: {
      ok: false,
      id: runId,
      error: userError,
      retry: { timestamp: Date.now() + delay, delay },
    },
  });
  expect(failed.attemptStatus).toBe("RETRY_QUEUED");
}

async function triggerRun(
  engine: RunEngine,
  environment: Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>,
  taskIdentifier: string
) {
  return engine.trigger(
    {
      number: 1,
      friendlyId: "run_1234",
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
    engine.prisma
  );
}

describe("RunEngine previous runner on dequeue", () => {
  containerTestWithIsolatedRedis(
    "a retry names the runner the platform created for the previous attempt, the first attempt names none",
    async ({ prisma, redisOptions }) => {
      const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = engineFor(prisma, redisOptions);
      try {
        const taskIdentifier = "test-task";
        await setupBackgroundWorker(engine, environment, taskIdentifier);
        const run = await triggerRun(engine, environment, taskIdentifier);

        const first = await dequeueOne(engine, environment.id, "runner-dequeuer", "first attempt");
        expect(first.run.attemptNumber).toBe(1);
        expect(first).not.toHaveProperty("previousRunnerId");

        // The workload reports another run's runner; the name must not come from what it reports.
        const spoofed = "runner-someotherrun";
        const attempt = await engine.startRunAttempt({
          runId: run.id,
          snapshotId: first.snapshot.id,
          runnerId: spoofed,
        });
        await failForRetry(engine, run.id, attempt.snapshot.id, spoofed);

        const retry = await dequeueOne(engine, environment.id, "runner-dequeuer", "retry");
        expect(retry.run.attemptNumber).toBe(2);
        expect(retry.previousRunnerId).toBe(runnerIdForAttempt(run.friendlyId, 1));

        // A start released before it ran does not change which attempt ran last.
        const released = await engine.releaseRun({
          runId: run.id,
          snapshotId: retry.snapshot.id,
          reason: "never started",
          runnerId: spoofed,
        });
        expect(released).toMatchObject({ ok: true, requeued: true });
        const again = await dequeueOne(engine, environment.id, "runner-dequeuer", "released retry");
        expect(again.previousRunnerId).toBe(runnerIdForAttempt(run.friendlyId, 1));

        const second = await engine.startRunAttempt({
          runId: run.id,
          snapshotId: again.snapshot.id,
          runnerId: spoofed,
        });
        await failForRetry(engine, run.id, second.snapshot.id, spoofed);
        const third = await dequeueOne(engine, environment.id, "runner-dequeuer", "third attempt");
        expect(third.previousRunnerId).toBe(runnerIdForAttempt(run.friendlyId, 2));
      } finally {
        await engine.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a resume names no previous runner, and a retry after it names the restored runner",
    async ({ prisma, redisOptions }) => {
      const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = engineFor(prisma, redisOptions);
      try {
        const taskIdentifier = "test-task";
        await setupBackgroundWorker(engine, environment, taskIdentifier);
        const run = await triggerRun(engine, environment, taskIdentifier);

        const first = await dequeueOne(engine, environment.id, "runner-dequeuer", "first attempt");
        await engine.startRunAttempt({ runId: run.id, snapshotId: first.snapshot.id });
        const { waitpoint } = await engine.createManualWaitpoint({
          environmentId: environment.id,
          projectId: environment.projectId,
        });
        const blocked = await engine.blockRunWithWaitpoint({
          runId: run.id,
          waitpoints: waitpoint.id,
          projectId: environment.projectId,
          organizationId: environment.organizationId,
        });
        const checkpoint = await engine.createCheckpoint({
          runId: run.id,
          snapshotId: blocked.id,
          checkpoint: {
            type: "DOCKER",
            reason: "TEST_CHECKPOINT",
            location: "test-location",
            imageRef: "test-image-ref",
          },
        });
        expect(checkpoint.ok).toBe(true);
        await engine.completeWaitpoint({ id: waitpoint.id });

        const resumed = await dequeueOne(engine, environment.id, "runner-dequeuer", "resume");
        expect(resumed.checkpoint).toBeDefined();
        expect(resumed).not.toHaveProperty("previousRunnerId");

        const continued = await engine.continueRunExecution({
          runId: run.id,
          snapshotId: resumed.snapshot.id,
          runnerId: "runner-someotherrun",
        });
        await failForRetry(engine, run.id, continued.snapshot.id, "runner-someotherrun");
        const retry = await dequeueOne(engine, environment.id, "runner-dequeuer", "retry");
        expect(retry.previousRunnerId).toBe(
          runnerIdForRestore(run.friendlyId, resumed.checkpoint!.id)
        );
      } finally {
        await engine.quit();
      }
    }
  );
  containerTestWithIsolatedRedis(
    "a retry after an in-place retry names the runner both attempts ran on",
    async ({ prisma, redisOptions }) => {
      const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = engineFor(prisma, redisOptions);
      try {
        const taskIdentifier = "test-task";
        await setupBackgroundWorker(engine, environment, taskIdentifier);
        const run = await triggerRun(engine, environment, taskIdentifier);

        const first = await dequeueOne(engine, environment.id, "runner-dequeuer", "first attempt");
        const attempt1 = await engine.startRunAttempt({
          runId: run.id,
          snapshotId: first.snapshot.id,
        });
        const inPlace = await engine.completeRunAttempt({
          runId: run.id,
          snapshotId: attempt1.snapshot.id,
          completion: {
            ok: false,
            id: run.id,
            error: userError,
            retry: { timestamp: Date.now(), delay: 0 },
          },
        });
        expect(inPlace.attemptStatus).toBe("RETRY_IMMEDIATELY");
        const attempt2 = await engine.startRunAttempt({
          runId: run.id,
          snapshotId: inPlace.snapshot.id,
        });
        expect(attempt2.run.attemptNumber).toBe(2);
        await failForRetry(engine, run.id, attempt2.snapshot.id, "runner-someotherrun");

        const retry = await dequeueOne(engine, environment.id, "runner-dequeuer", "third attempt");
        expect(retry.run.attemptNumber).toBe(3);
        expect(retry.previousRunnerId).toBe(runnerIdForAttempt(run.friendlyId, 1));
      } finally {
        await engine.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a retry after a restore that never resumed names the runner that last ran",
    async ({ prisma, redisOptions }) => {
      const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = engineFor(prisma, redisOptions);
      try {
        const taskIdentifier = "test-task";
        await setupBackgroundWorker(engine, environment, taskIdentifier, undefined, {
          maxAttempts: 3,
          factor: 1,
          minTimeoutInMs: 100,
          maxTimeoutInMs: 100,
          randomize: false,
        });
        const run = await triggerRun(engine, environment, taskIdentifier);

        const first = await dequeueOne(engine, environment.id, "runner-dequeuer", "first attempt");
        await engine.startRunAttempt({ runId: run.id, snapshotId: first.snapshot.id });
        const { waitpoint } = await engine.createManualWaitpoint({
          environmentId: environment.id,
          projectId: environment.projectId,
        });
        const blocked = await engine.blockRunWithWaitpoint({
          runId: run.id,
          waitpoints: waitpoint.id,
          projectId: environment.projectId,
          organizationId: environment.organizationId,
        });
        const checkpoint = await engine.createCheckpoint({
          runId: run.id,
          snapshotId: blocked.id,
          checkpoint: {
            type: "DOCKER",
            reason: "TEST_CHECKPOINT",
            location: "test-location",
            imageRef: "test-image-ref",
          },
        });
        expect(checkpoint.ok).toBe(true);
        await engine.completeWaitpoint({ id: waitpoint.id });

        const resumed = await dequeueOne(engine, environment.id, "runner-dequeuer", "resume");
        const failed = await engine.reportRestoreOutcome({
          runId: run.id,
          snapshotId: resumed.snapshot.id,
          outcome: "fail",
          reason: "SnapshotNotFound",
        });
        expect(failed).toEqual({ ok: true, outcome: "fail" });

        const retry = await dequeueOne(engine, environment.id, "runner-dequeuer", "retry");
        expect(retry.checkpoint).toBeUndefined();
        expect(retry.previousRunnerId).toBe(runnerIdForAttempt(run.friendlyId, 1));
      } finally {
        await engine.quit();
      }
    }
  );
});
