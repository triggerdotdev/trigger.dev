import {
  createRedisClient,
  createRedisClusterClient,
  type Cluster,
  type RedisOptions,
} from "@internal/redis";
import {
  ActiveRunStore,
  MEMORYDB_SHARD_KEY,
  PostgresRunStore,
  RoutingRunStore,
} from "@internal/run-store";
import {
  containerTest,
  assertNonNullable,
  hasLocalRedisServer,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { generateRunOpsId } from "@trigger.dev/core/v3/isomorphic";
import type { PrismaClient } from "@trigger.dev/database";
import { afterAll, beforeAll, expect } from "vitest";
import { generation3RunId } from "../../../../run-store/src/testFixtures/activeRunFixtures.js";
import { RunEngine } from "../index.js";
import { setTimeout } from "timers/promises";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";

vi.setConfig({ testTimeout: 60_000 });

describe("RunEngine delays", () => {
  containerTest("Run start delayed", async ({ prisma, redisOptions }) => {
    //create environment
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
        baseCostInCents: 0.0001,
      },
      tracer: trace.getTracer("test", "0.0.0"),
    });

    try {
      const taskIdentifier = "test-task";

      //create background worker
      const _backgroundWorker = await setupBackgroundWorker(
        engine,
        authenticatedEnvironment,
        taskIdentifier
      );

      //trigger the run
      const run = await engine.trigger(
        {
          number: 1,
          friendlyId: "run_1234",
          environment: authenticatedEnvironment,
          taskIdentifier,
          payload: "{}",
          payloadType: "application/json",
          context: {},
          traceContext: {},
          traceId: "t12345",
          spanId: "s12345",
          workerQueue: "main",
          queue: "task/test-task",
          isTest: false,
          tags: [],
          delayUntil: new Date(Date.now() + 500),
        },
        prisma
      );

      //should be delayed but not queued yet
      const executionData = await engine.getRunExecutionData({ runId: run.id });
      assertNonNullable(executionData);
      expect(executionData.snapshot.executionStatus).toBe("DELAYED");

      //wait for 1 seconds
      await setTimeout(1_000);

      //should now be queued
      const executionData2 = await engine.getRunExecutionData({ runId: run.id });
      assertNonNullable(executionData2);
      expect(executionData2.snapshot.executionStatus).toBe("QUEUED");
    } finally {
      await engine.quit();
    }
  });

  containerTest("Rescheduling a delayed run", async ({ prisma, redisOptions }) => {
    //create environment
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
        baseCostInCents: 0.0001,
      },
      tracer: trace.getTracer("test", "0.0.0"),
    });

    try {
      const taskIdentifier = "test-task";

      //create background worker
      const _backgroundWorker = await setupBackgroundWorker(
        engine,
        authenticatedEnvironment,
        taskIdentifier
      );

      //trigger the run
      const run = await engine.trigger(
        {
          number: 1,
          friendlyId: "run_1234",
          environment: authenticatedEnvironment,
          taskIdentifier,
          payload: "{}",
          payloadType: "application/json",
          context: {},
          traceContext: {},
          traceId: "t12345",
          spanId: "s12345",
          workerQueue: "main",
          queue: "task/test-task",
          isTest: false,
          tags: [],
          delayUntil: new Date(Date.now() + 400),
        },
        prisma
      );

      //should be delayed but not queued yet
      const executionData = await engine.getRunExecutionData({ runId: run.id });
      assertNonNullable(executionData);
      expect(executionData.snapshot.executionStatus).toBe("DELAYED");

      const rescheduleTo = new Date(Date.now() + 1_500);
      const updatedRun = await engine.rescheduleDelayedRun({
        runId: run.id,
        delayUntil: rescheduleTo,
      });
      expect(updatedRun.delayUntil?.toISOString()).toBe(rescheduleTo.toISOString());

      //wait so the initial delay passes
      await setTimeout(1_000);

      //should still be delayed (rescheduled)
      const executionData2 = await engine.getRunExecutionData({ runId: run.id });
      assertNonNullable(executionData2);
      expect(executionData2.snapshot.executionStatus).toBe("DELAYED");

      //wait so the updated delay passes
      await setTimeout(1_750);

      //should now be queued
      const executionData3 = await engine.getRunExecutionData({ runId: run.id });
      assertNonNullable(executionData3);
      expect(executionData3.snapshot.executionStatus).toBe("QUEUED");
    } finally {
      await engine.quit();
    }
  });

  containerTest("Delayed run with a ttl", async ({ prisma, redisOptions }) => {
    //create environment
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
        ttlSystem: {
          pollIntervalMs: 100,
          batchSize: 10,
          batchMaxWaitMs: 100,
        },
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
        baseCostInCents: 0.0001,
      },
      tracer: trace.getTracer("test", "0.0.0"),
    });

    try {
      const taskIdentifier = "test-task";

      //create background worker
      const _backgroundWorker = await setupBackgroundWorker(
        engine,
        authenticatedEnvironment,
        taskIdentifier
      );

      // TTL only expires runs still queued waiting on a concurrency slot.
      // Once the delay elapses, the run gets enqueued; saturate env concurrency
      // so it stays queued so the new TTL path can expire it.
      await engine.runQueue.updateEnvConcurrencyLimits({
        ...authenticatedEnvironment,
        maximumConcurrencyLimit: 0,
      });

      const enqueuedAfterDelayTimes: number[] = [];
      engine.eventBus.on("runEnqueuedAfterDelay", () => {
        enqueuedAfterDelayTimes.push(Date.now());
      });

      //trigger the run
      const triggerTime = Date.now();
      const run = await engine.trigger(
        {
          number: 1,
          friendlyId: "run_1234",
          environment: authenticatedEnvironment,
          taskIdentifier,
          payload: "{}",
          payloadType: "application/json",
          context: {},
          traceContext: {},
          traceId: "t12345",
          spanId: "s12345",
          workerQueue: "main",
          queue: "task/test-task",
          isTest: false,
          tags: [],
          delayUntil: new Date(triggerTime + 1000),
          ttl: "2s",
        },
        prisma
      );

      //should be delayed but not queued yet
      const executionData = await engine.getRunExecutionData({ runId: run.id });
      assertNonNullable(executionData);
      expect(executionData.snapshot.executionStatus).toBe("DELAYED");
      expect(run.status).toBe("DELAYED");

      //wait so the delay elapses and the run is enqueued
      await setTimeout(2_500);

      //should now be queued
      const executionData2 = await engine.getRunExecutionData({ runId: run.id });
      assertNonNullable(executionData2);
      expect(executionData2.snapshot.executionStatus).toBe("QUEUED");

      const run2 = await prisma.taskRun.findFirstOrThrow({
        where: { id: run.id },
      });

      expect(run2.status).toBe("PENDING");

      // TTL is armed at queue-enter time (not from triggerTime). With a 2s TTL
      // and a 1s delay, the run becomes eligible to expire ~3s after trigger.
      // Confirm the TTL was not armed against triggerTime (i.e. didn't already
      // fire while still DELAYED), and that the run only expires after the
      // queue-enter timestamp + ttl has elapsed.
      expect(enqueuedAfterDelayTimes.length).toBe(1);
      const enqueuedAt = enqueuedAfterDelayTimes[0]!;
      expect(enqueuedAt - triggerTime).toBeGreaterThanOrEqual(1000);

      //wait so the TTL fires (counted from when the run was enqueued)
      await setTimeout(3_000);

      // Status comes from the DB; the batch TTL path does not create
      // execution snapshots, so getRunExecutionData may still show QUEUED.
      const run3 = await prisma.taskRun.findFirstOrThrow({
        where: { id: run.id },
      });

      expect(run3.status).toBe("EXPIRED");
      assertNonNullable(run3.expiredAt);
      // The expiry must happen after enqueue + ttl, not after trigger + ttl.
      // Allow a small tolerance for poll interval + batch wait.
      expect(run3.expiredAt.getTime()).toBeGreaterThanOrEqual(enqueuedAt + 2_000);
    } finally {
      await engine.quit();
    }
  });

  containerTest("Cancelling a delayed run", async ({ prisma, redisOptions }) => {
    //create environment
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
        baseCostInCents: 0.0001,
      },
      tracer: trace.getTracer("test", "0.0.0"),
    });

    try {
      const taskIdentifier = "test-task";

      //create background worker
      const _backgroundWorker = await setupBackgroundWorker(
        engine,
        authenticatedEnvironment,
        taskIdentifier
      );

      //trigger the run with a 1 second delay
      const run = await engine.trigger(
        {
          number: 1,
          friendlyId: "run_1234",
          environment: authenticatedEnvironment,
          taskIdentifier,
          payload: "{}",
          payloadType: "application/json",
          context: {},
          traceContext: {},
          traceId: "t12345",
          spanId: "s12345",
          workerQueue: "main",
          queue: "task/test-task",
          isTest: false,
          tags: [],
          delayUntil: new Date(Date.now() + 1000),
        },
        prisma
      );

      //verify it's delayed but not queued
      const executionData = await engine.getRunExecutionData({ runId: run.id });
      assertNonNullable(executionData);
      expect(executionData.snapshot.executionStatus).toBe("DELAYED");
      expect(run.status).toBe("DELAYED");

      //cancel the run
      await engine.cancelRun({
        runId: run.id,
        reason: "Cancelled by test",
      });

      //verify it's cancelled
      const executionData2 = await engine.getRunExecutionData({ runId: run.id });
      assertNonNullable(executionData2);
      expect(executionData2.snapshot.executionStatus).toBe("FINISHED");
      expect(executionData2.run.status).toBe("CANCELED");

      //wait past the original delay time
      await setTimeout(1500);

      //verify the run is still cancelled
      const executionData3 = await engine.getRunExecutionData({ runId: run.id });
      assertNonNullable(executionData3);
      expect(executionData3.snapshot.executionStatus).toBe("FINISHED");
      expect(executionData3.run.status).toBe("CANCELED");

      //attempt to dequeue - should get nothing
      await setTimeout(500);
      const dequeued = await engine.dequeueFromWorkerQueue({
        blockingPopTimeoutSeconds: 1,
        consumerId: "test_12345",
        workerQueue: "main",
      });

      expect(dequeued.length).toBe(0);

      //verify final state is still cancelled
      const executionData4 = await engine.getRunExecutionData({ runId: run.id });
      assertNonNullable(executionData4);
      expect(executionData4.snapshot.executionStatus).toBe("FINISHED");
      expect(executionData4.run.status).toBe("CANCELED");
    } finally {
      await engine.quit();
    }
  });

  containerTest(
    "enqueueDelayedRun respects rescheduled delayUntil",
    async ({ prisma, redisOptions }) => {
      // This test verifies the race condition fix where if delayUntil is updated
      // (e.g., by debounce reschedule) while the worker job is executing,
      // the run should NOT be enqueued at the original time.
      //
      // The race condition occurs when:
      // 1. Worker job is scheduled for T1
      // 2. rescheduleDelayedRun updates delayUntil to T2 in DB
      // 3. worker.reschedule() tries to update the job, but it's already dequeued
      // 4. Original worker job fires and calls enqueueDelayedRun
      //
      // Without the fix: Run would be enqueued at T1 (wrong!)
      // With the fix: enqueueDelayedRun checks delayUntil > now and skips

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
          baseCostInCents: 0.0001,
        },
        tracer: trace.getTracer("test", "0.0.0"),
      });

      try {
        const taskIdentifier = "test-task";

        await setupBackgroundWorker(engine, authenticatedEnvironment, taskIdentifier);

        // Create a delayed run with a short delay (300ms)
        const run = await engine.trigger(
          {
            number: 1,
            friendlyId: "run_1235",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t12345",
            spanId: "s12345",
            workerQueue: "main",
            queue: "task/test-task",
            isTest: false,
            tags: [],
            delayUntil: new Date(Date.now() + 300),
          },
          prisma
        );

        // Verify it's delayed
        const executionData = await engine.getRunExecutionData({ runId: run.id });
        assertNonNullable(executionData);
        expect(executionData.snapshot.executionStatus).toBe("DELAYED");

        // Simulate race condition: directly update delayUntil in the database to a future time
        // This simulates what happens when rescheduleDelayedRun updates the DB but the
        // worker.reschedule() call doesn't affect the already-dequeued job
        const newDelayUntil = new Date(Date.now() + 10_000); // 10 seconds in the future
        await prisma.taskRun.update({
          where: { id: run.id },
          data: { delayUntil: newDelayUntil },
        });

        // Wait past the original delay (500ms) so the worker job fires
        await setTimeout(500);

        // KEY ASSERTION: The run should still be DELAYED because the fix checks delayUntil > now
        // Without the fix, the run would be QUEUED here (wrong!)
        const executionData2 = await engine.getRunExecutionData({ runId: run.id });
        assertNonNullable(executionData2);
        expect(executionData2.snapshot.executionStatus).toBe("DELAYED");

        // Note: We don't test the run eventually becoming QUEUED here because we only
        // updated the DB (simulating the race). In the real scenario, rescheduleDelayedRun
        // would also reschedule the worker job to fire at the new delayUntil time.
      } finally {
        await engine.quit();
      }
    }
  );
});

function createDelaysTestEngine(
  prisma: PrismaClient,
  redisOptions: ConstructorParameters<typeof RunEngine>[0]["runLock"]["redis"],
  store?: RoutingRunStore
) {
  return new RunEngine({
    prisma,
    ...(store ? { store } : {}),
    worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, pollIntervalMs: 100 },
    queue: { redis: redisOptions },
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
}

/**
 * Triggers a delayed run, lets its enqueueDelayedRun job come due and be dequeued, and reschedules
 * the run while that job's handler is still in flight. Returns the run's execution status once it
 * reaches QUEUED, or its last status when it never does.
 */
async function rescheduleWhileEnqueueJobInFlight(
  engine: RunEngine,
  prisma: PrismaClient,
  runId: string
) {
  const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
  await setupBackgroundWorker(engine, environment, "test-task");
  await engine.trigger(
    {
      number: 1,
      friendlyId: `run_${runId}`,
      environment,
      taskIdentifier: "test-task",
      payload: "{}",
      payloadType: "application/json",
      context: {},
      traceContext: {},
      traceId: `t_${runId}`,
      spanId: `s_${runId}`,
      workerQueue: "main",
      queue: "task/test-task",
      isTest: false,
      tags: [],
      delayUntil: new Date(Date.now() + 200),
    },
    prisma
  );

  const jobId = `enqueueDelayedRun:${runId}`;
  // Holding the run lock parks the due job's handler at the lock: dequeued, not yet acked.
  await engine["runLock"].lock("test", [runId], async () => {
    // A dequeue moves the job's score out by its 30s visibility timeout.
    const isInFlight = async () =>
      ((await engine["worker"].getJob(jobId))?.timestamp.getTime() ?? 0) > Date.now() + 10_000;
    const deadline = performance.now() + 10_000;
    while (!(await isInFlight()) && performance.now() < deadline) await setTimeout(20);
    expect(await isInFlight(), "the enqueueDelayedRun job was never dequeued").toBe(true);
    const inFlightKey = (await engine["worker"].getJob(jobId))?.deduplicationKey;

    // Nested in the held lock, the reschedule commits before the in-flight handler reads the run.
    // 2s out: the handler's lock retries (about 0.2s, 0.5s, 1s, 1.6s) wake it before the new time.
    await engine.rescheduleDelayedRun({ runId, delayUntil: new Date(Date.now() + 2_000) });

    // The in-flight handler acks by its own key: the armed job must carry a different one, or the
    // ack deletes it. Checked while the handler is still parked, so it holds however slow the runner.
    const armedKey = (await engine["worker"].getJob(jobId))?.deduplicationKey;
    expect(inFlightKey, "the in-flight job has no deduplication key").toBeTruthy();
    expect(armedKey, "the rescheduled job shares the in-flight job's key").not.toBe(inFlightKey);
  });

  const deadline = performance.now() + 6_000;
  let status = (await engine.getRunExecutionData({ runId }))?.snapshot.executionStatus;
  while (status !== "QUEUED" && performance.now() < deadline) {
    await setTimeout(50);
    status = (await engine.getRunExecutionData({ runId }))?.snapshot.executionStatus;
  }
  return status;
}

describe("RunEngine delays: rescheduling while the enqueue job is in flight", () => {
  // Catches: the in-flight job's ack deleting the job the reschedule re-armed, leaving the run
  // DELAYED forever (a debounce push landing as the first delay expires).
  containerTest(
    "a run rescheduled while its enqueue job is in flight is queued at the new time",
    async ({ prisma, redisOptions }) => {
      const engine = createDelaysTestEngine(prisma, redisOptions);
      try {
        expect(
          await rescheduleWhileEnqueueJobInFlight(engine, prisma, generateRunOpsId()),
          "the rescheduled run never left DELAYED"
        ).toBe("QUEUED");
      } finally {
        await engine.quit();
      }
    }
  );
});

/**
 * Promotes a parked, delayed run with a stale delayUntil: the promotion reads the run, then waits at
 * the run lock while a debounce push moves the delay out. The promotion arms the run's enqueue job at
 * the old time. Returns the job as the early wakeup leaves it, and the run's status once it reaches
 * QUEUED, or its last status when it never does.
 */
async function promoteWithStaleDelay(
  engine: RunEngine,
  prisma: PrismaClient,
  redisOptions: RedisOptions,
  runId: string
) {
  const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
  // The run still parks with the worker registered; the deployment takes the run's id only after.
  const { worker } = await setupBackgroundWorker(engine, environment, "test-task");
  await engine.trigger(
    {
      number: 1,
      friendlyId: `run_${runId}`,
      environment,
      taskIdentifier: "test-task",
      payload: "{}",
      payloadType: "application/json",
      context: {},
      traceContext: {},
      traceId: `t_${runId}`,
      spanId: `s_${runId}`,
      queue: "task/test-task",
      isTest: false,
      tags: [],
      delayUntil: new Date(Date.now() + 60_000),
      annotations: {
        triggerSource: "sdk",
        triggerAction: "trigger",
        rootTriggerSource: "sdk",
        externalDeploymentId: "commit-stale",
      },
      parkedOnExternalDeploymentId: "commit-stale",
    },
    prisma
  );
  expect((await engine.runStore.findRun({ id: runId }))?.status).toBe("PENDING_VERSION");
  await prisma.workerDeployment.update({
    where: { workerId: worker.id },
    data: { externalId: "commit-stale" },
  });
  // The delay the promotion will read, set once setup is done so slow setup can't run it out.
  await engine.rescheduleDelayedRun({ runId, delayUntil: new Date(Date.now() + 1_500) });

  const jobId = `enqueueDelayedRun:${runId}`;
  let pushedDelayUntil = new Date();
  let lockHeld!: () => void;
  const isLockHeld = new Promise<void>((resolve) => (lockHeld = resolve));
  let promotionWaiting!: () => void;
  const isPromotionWaiting = new Promise<void>((resolve) => (promotionWaiting = resolve));
  // The holder pushes the delay once the promotion waits behind it, nested in the lock it holds.
  const holder = engine["runLock"].lock("test", [runId], async () => {
    lockHeld();
    await isPromotionWaiting;
    // The run is still parked, so the push arms no job: promotion is left to arm one.
    pushedDelayUntil = new Date(Date.now() + 3_000);
    await engine.rescheduleDelayedRun({ runId, delayUntil: pushedDelayUntil });
  });
  holder.catch(() => {});
  await isLockHeld;

  // Started outside the holder's lock context, so the promotion really waits for the lock.
  const monitorClient = createRedisClient(redisOptions);
  const monitor = await monitorClient.monitor();
  let promotion: Promise<unknown> = Promise.resolve();
  try {
    // Only redlock's acquire script runs EXISTS on the lock key: it counts the promotion's attempts
    // to take the lock, each made after it read the run's delayUntil.
    let lockAttempts = 0;
    monitor.on("monitor", (_time: string, args: string[]) => {
      if (args[0] === "exists" && args[1]?.endsWith(`runlock:${runId}`)) lockAttempts++;
    });
    promotion = engine.pendingVersionSystem.enqueueRunsForBackgroundWorker(worker.id, 0, [runId]);
    promotion.catch(() => {});
    await expect
      .poll(() => lockAttempts, {
        timeout: 10_000,
        interval: 10,
        message: "the promotion never waited for the run lock",
      })
      .toBeGreaterThanOrEqual(1);
    promotionWaiting();
    await holder;
    await promotion;
  } finally {
    // On a failed wait too, so neither outlives the test's engine.
    promotionWaiting();
    await Promise.allSettled([holder, promotion]);
    monitor.disconnect();
    monitorClient.disconnect();
  }
  expect((await engine.runStore.findRun({ id: runId }))?.status).toBe("DELAYED");

  // Wait for the early wakeup at the stale time to finish: its job is then gone or re-armed.
  const wakeupDone = async () => {
    const job = await engine["worker"].getJob(jobId);
    return job === null || job.timestamp.getTime() === pushedDelayUntil.getTime();
  };
  let deadline = performance.now() + 10_000;
  while (!(await wakeupDone()) && performance.now() < deadline) await setTimeout(20);
  const jobAfterEarlyWakeup = await engine["worker"].getJob(jobId);

  deadline = performance.now() + 8_000;
  let status = (await engine.getRunExecutionData({ runId }))?.snapshot.executionStatus;
  while (status !== "QUEUED" && performance.now() < deadline) {
    await setTimeout(50);
    status = (await engine.getRunExecutionData({ runId }))?.snapshot.executionStatus;
  }
  return { jobAfterEarlyWakeup, pushedDelayUntil, status };
}

async function expectStalePromotionStillQueued(
  result: Awaited<ReturnType<typeof promoteWithStaleDelay>>
) {
  expect(
    result.jobAfterEarlyWakeup?.timestamp.getTime(),
    "the early wakeup left no enqueue job at the pushed delayUntil"
  ).toBe(result.pushedDelayUntil.getTime());
  expect(result.status, "the promoted run never left DELAYED").toBe("QUEUED");
}

describe("RunEngine delays: a promotion that publishes a stale delayUntil", () => {
  // Catches: an early wakeup at the stale time that skips and acks the only job, leaving the run
  // DELAYED forever (a debounce push landing between the promotion's read and its lock).
  containerTest(
    "a promoted run whose delay was pushed during the promotion is queued at the pushed time",
    async ({ prisma, redisOptions }) => {
      const engine = createDelaysTestEngine(prisma, redisOptions);
      try {
        await expectStalePromotionStillQueued(
          await promoteWithStaleDelay(engine, prisma, redisOptions, generateRunOpsId())
        );
      } finally {
        await engine.quit();
      }
    }
  );
});

async function startActiveRunCluster(): Promise<{ cluster: LocalRedisCluster; client: Cluster }> {
  const cluster = await startLocalRedisCluster();
  const client = createRedisClusterClient({ nodes: cluster.nodes });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await client.set("{probe}ready", "1");
      return { cluster, client };
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await setTimeout(100);
    }
  }
}

describe.skipIf(!hasLocalRedisServer())(
  "RunEngine delays: rescheduling a MemoryDB run while its enqueue job is in flight",
  () => {
    let cluster: LocalRedisCluster;
    let redis: Cluster;

    // A cluster's start can outlast the default hook timeout on a loaded machine.
    beforeAll(async () => {
      ({ cluster, client: redis } = await startActiveRunCluster());
    }, 60_000);

    afterAll(async () => {
      await redis?.quit();
      await cluster?.stop();
    });

    // Catches: the same lost wakeup for a run the in-memory run store holds.
    containerTest(
      "a MemoryDB run rescheduled while its enqueue job is in flight is queued at the new time",
      async ({ prisma, redisOptions }) => {
        const routing = new RoutingRunStore({
          new: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
          legacy: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
          shards: [{ key: MEMORYDB_SHARD_KEY, store: new ActiveRunStore({ client: redis }) }],
          memoryDbGate: {
            bornHere: () => false,
            organizationOpens: async () => true,
            archiveFlagsOn: async () => false,
          },
        });
        const engine = createDelaysTestEngine(prisma, redisOptions, routing);
        try {
          const runId = generation3RunId();
          expect(
            await rescheduleWhileEnqueueJobInFlight(engine, prisma, runId),
            "the rescheduled run never left DELAYED"
          ).toBe("QUEUED");
          // The run lived in the in-memory run store, not Postgres.
          expect(await prisma.taskRun.findUnique({ where: { id: runId } })).toBeNull();
        } finally {
          await engine.quit();
        }
      }
    );
    // Catches: the same stale-promotion lost wakeup for a run the in-memory run store holds.
    containerTest(
      "a promoted MemoryDB run whose delay was pushed during the promotion is queued at the pushed time",
      async ({ prisma, redisOptions }) => {
        const routing = new RoutingRunStore({
          new: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
          legacy: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
          shards: [{ key: MEMORYDB_SHARD_KEY, store: new ActiveRunStore({ client: redis }) }],
          memoryDbGate: {
            bornHere: () => false,
            organizationOpens: async () => true,
            archiveFlagsOn: async () => false,
          },
        });
        const engine = createDelaysTestEngine(prisma, redisOptions, routing);
        try {
          const runId = generation3RunId();
          await expectStalePromotionStillQueued(
            await promoteWithStaleDelay(engine, prisma, redisOptions, runId)
          );
          expect(await prisma.taskRun.findUnique({ where: { id: runId } })).toBeNull();
        } finally {
          await engine.quit();
        }
      }
    );
  }
);
