// A runner heartbeat for a redis-primary run reads the latest snapshot from MemoryDB. If MemoryDB is
// briefly unavailable, the heartbeat must still extend the run's heartbeat job, otherwise an outage
// longer than the EXECUTING heartbeat timeout stalls (and crashes) every live run once MemoryDB is
// back. Expired state for a finished run is not an outage and must not extend anything. Real
// Postgres + real Redis, no mocks.
import { containerTestWithIsolatedRedis as containerTest } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { setTimeout } from "node:timers/promises";
import type { RedisOptions } from "@internal/redis";
import type { PrismaClient } from "@trigger.dev/database";
import { SnapshotId } from "@trigger.dev/core/v3/isomorphic";
import { expect } from "vitest";
import {
  PostgresRunStore,
  RedisSnapshotStore,
  SnapshotReadUnavailableError,
  SnapshotStateExpiredError,
  TaskRunExecutionSnapshotStore,
} from "@internal/run-store";
import { RunEngine } from "../index.js";
import { isFinalRunStatus } from "../statuses.js";
import { createCompletedWaitpointResolver } from "../systems/completedWaitpointResolver.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";

vi.setConfig({ testTimeout: 60_000 });

const taskIdentifier = "test-task";
const EXECUTING_HEARTBEAT_MS = 600_000;

type Env = Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>;

// Dev runs go to the environment's own worker queue, which the dev dequeue route reads.
const workerQueueFor = (env: Env) => (env.type === "DEVELOPMENT" ? env.id : "main");

function redisOnlyEngine(
  prisma: PrismaClient,
  redisOptions: RedisOptions,
  options: { completedTtlMs?: number; executingWithWaitpointsHeartbeatMs?: number } = {}
) {
  const snapshotStore = new RedisSnapshotStore({
    redisOptions,
    completedTtlMs: options.completedTtlMs ?? 60_000,
  });
  const delegate = new PostgresRunStore({ prisma, readOnlyPrisma: prisma });
  const engine = new RunEngine({
    prisma,
    store: new TaskRunExecutionSnapshotStore(delegate, {
      store: snapshotStore,
      mode: "redis-only",
      logicalRunStoreRoute: "logical:1",
      resolveCompletedWaitpoints: createCompletedWaitpointResolver(delegate),
    }),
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
    heartbeatTimeoutsMs: {
      EXECUTING: EXECUTING_HEARTBEAT_MS,
      ...(options.executingWithWaitpointsHeartbeatMs !== undefined && {
        EXECUTING_WITH_WAITPOINTS: options.executingWithWaitpointsHeartbeatMs,
      }),
    },
    tracer: trace.getTracer("test", "0.0.0"),
  });
  return { engine, snapshotStore };
}

async function triggerRun(engine: RunEngine, env: Env, prisma: PrismaClient, n: number) {
  return engine.trigger(
    {
      number: n,
      friendlyId: `run_hbunavail${n}`,
      environment: env,
      taskIdentifier,
      payload: "{}",
      payloadType: "application/json",
      context: {},
      traceContext: {},
      traceId: `t-hbunavail${n}`,
      spanId: `s-hbunavail${n}`,
      workerQueue: workerQueueFor(env),
      queue: `task/${taskIdentifier}`,
      isTest: false,
      tags: [],
    },
    prisma
  );
}

async function startRun(engine: RunEngine, env: Env, runId: string) {
  for (let i = 0; i < 25; i++) {
    await engine.runQueue.processMasterQueueForEnvironment(env.id, 5);
    const dequeued = await engine.dequeueFromWorkerQueue({
      consumerId: "test_hbunavail",
      workerQueue: workerQueueFor(env),
    });
    if (dequeued.length > 0) {
      expect(dequeued[0].run.id).toBe(runId);
      return engine.startRunAttempt({ runId, snapshotId: dequeued[0].snapshot.id });
    }
    await setTimeout(200);
  }
  throw new Error("run never reached the worker queue");
}

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (e) {
    return e;
  }
  throw new Error("expected the call to reject");
}

describe("a finished run whose snapshot state has expired", () => {
  // The row is read before the first call, so a write by any of them (a late heartbeat included) shows.
  async function expiredAnswers(
    engine: RunEngine,
    env: Env,
    runId: string,
    snapshotId: string,
    lateHeartbeat = false
  ) {
    const row = () =>
      engine.prisma.taskRun.findUniqueOrThrow({
        where: { id: runId },
        select: { status: true, updatedAt: true },
      });
    const before = await row();
    const heartbeat = lateHeartbeat
      ? await captureError(() => engine.heartbeatRun({ runId, snapshotId }))
      : undefined;
    const since = await engine.getSnapshotsSince({ runId, snapshotId, environmentId: env.id });
    const stalled = await captureError(() =>
      (engine as any).worker.jobs.heartbeatSnapshot({
        id: `heartbeatSnapshot.${runId}`,
        payload: { runId, snapshotId },
        attempt: 0,
        visibilityTimeoutMs: 30_000,
      })
    );
    return { before, heartbeat, since, stalled, after: await row() };
  }

  // Catches: a late heartbeat, snapshots-since or stalled-snapshot job on a successful run with
  // expired state that extends, answers or changes anything instead of failing as it does today.
  containerTest(
    "a successful run: a late heartbeat and the stalled-snapshot job reject, snapshots-since is null",
    async ({ prisma, redisOptions }) => {
      const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const { engine, snapshotStore } = redisOnlyEngine(prisma, redisOptions);
      try {
        await setupBackgroundWorker(engine, env, taskIdentifier);
        const run = await triggerRun(engine, env, prisma, 4);
        const attempt = await startRun(engine, env, run.id);
        const done = await engine.completeRunAttempt({
          runId: run.id,
          snapshotId: attempt.snapshot.id,
          completion: {
            id: run.id,
            ok: true,
            output: '{"done":true}',
            outputType: "application/json",
          },
        });
        expect(done.snapshot.executionStatus).toBe("FINISHED");

        await snapshotStore.dropRun(run.id);
        expect(await snapshotStore.getLatest(run.id)).toBeNull();

        const reschedule = vi.spyOn((engine as any).worker, "reschedule");
        const answers = await expiredAnswers(engine, env, run.id, attempt.snapshot.id, true);
        expect(answers.heartbeat).toBeInstanceOf(SnapshotStateExpiredError);
        expect(reschedule).not.toHaveBeenCalled();
        expect(answers.since).toBeNull();
        expect(answers.stalled).toBeInstanceOf(SnapshotStateExpiredError);
        expect(answers.after).toEqual(answers.before);
        expect(answers.after.status).toBe("COMPLETED_SUCCESSFULLY");
      } finally {
        await engine.quit();
        await snapshotStore.quit();
      }
    }
  );

  // Catches: snapshots-since or the stalled-snapshot job on a run cancelled before it started,
  // with expired state, answering or changing anything instead of failing as it does today.
  containerTest(
    "a run cancelled before it started: the stalled-snapshot job rejects, snapshots-since is null",
    async ({ prisma, redisOptions }) => {
      const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const { engine, snapshotStore } = redisOnlyEngine(prisma, redisOptions);
      try {
        await setupBackgroundWorker(engine, env, taskIdentifier);
        const run = await triggerRun(engine, env, prisma, 5);
        const cancelled = await engine.cancelRun({ runId: run.id, reason: "stop" });
        expect(cancelled.snapshot.executionStatus).toBe("FINISHED");

        await snapshotStore.dropRun(run.id);
        expect(await snapshotStore.getLatest(run.id)).toBeNull();

        const answers = await expiredAnswers(engine, env, run.id, cancelled.snapshot.id);
        expect(answers.since).toBeNull();
        expect(answers.stalled).toBeInstanceOf(SnapshotStateExpiredError);
        expect(answers.after).toEqual(answers.before);
        expect(answers.after.status).toBe("CANCELED");
      } finally {
        await engine.quit();
        await snapshotStore.quit();
      }
    }
  );
});

describe("heartbeatRun with the snapshot store unavailable", () => {
  containerTest(
    "an EXECUTING run's heartbeat job is still extended when MemoryDB is unavailable, and the call still fails",
    async ({ prisma, redisOptions }) => {
      const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const { engine, snapshotStore } = redisOnlyEngine(prisma, redisOptions);
      try {
        await setupBackgroundWorker(engine, env, taskIdentifier);
        const run = await triggerRun(engine, env, prisma, 1);
        const attempt = await startRun(engine, env, run.id);
        expect(attempt.snapshot.executionStatus).toBe("EXECUTING");

        const worker = (engine as any).worker;
        const jobId = `heartbeatSnapshot.${run.id}`;
        // Pull the heartbeat deadline close, so any extension is unambiguous.
        await worker.reschedule(jobId, new Date(Date.now() + 5_000));
        const before = await worker.getJob(jobId);
        expect(before).not.toBeNull();
        expect(before.timestamp.getTime()).toBeLessThan(Date.now() + 10_000);

        // The snapshot store's MemoryDB client goes away; the rest of the engine's Redis is fine.
        await snapshotStore.quit();

        const called = Date.now();
        const error = await captureError(() =>
          engine.heartbeatRun({ runId: run.id, snapshotId: attempt.snapshot.id })
        );
        expect(error).toBeInstanceOf(SnapshotReadUnavailableError);
        expect(error).not.toBeInstanceOf(SnapshotStateExpiredError);
        expect((error as SnapshotReadUnavailableError).retriable).toBe(true);

        const after = await worker.getJob(jobId);
        expect(after).not.toBeNull();
        expect(after.timestamp.getTime()).toBeGreaterThanOrEqual(called + EXECUTING_HEARTBEAT_MS);
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "a finished run with expired snapshot state is not extended",
    async ({ prisma, redisOptions }) => {
      const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const { engine, snapshotStore } = redisOnlyEngine(prisma, redisOptions);
      try {
        await setupBackgroundWorker(engine, env, taskIdentifier);
        const run = await triggerRun(engine, env, prisma, 2);
        const cancelled = await engine.cancelRun({ runId: run.id, reason: "stop" });
        expect(cancelled.snapshot.executionStatus).toBe("FINISHED");

        await snapshotStore.dropRun(run.id);
        expect(await snapshotStore.getLatest(run.id)).toBeNull();

        const reschedule = vi.spyOn((engine as any).worker, "reschedule");
        const error = await captureError(() =>
          engine.heartbeatRun({ runId: run.id, snapshotId: cancelled.snapshot.id })
        );
        expect(error).toBeInstanceOf(SnapshotStateExpiredError);
        expect(reschedule).not.toHaveBeenCalled();
      } finally {
        await engine.quit();
        await snapshotStore.quit();
      }
    }
  );

  // A dev run waiting on a child stalls when the machine running the CLI sleeps, the engine fails it,
  // and its snapshot state expires (shrunk here) before the CLI wakes and polls with its old snapshot.
  // Catches: that poll never answering FINISHED, so the CLI polls forever.
  containerTest(
    "a dev run that stalled while waiting and outlived its snapshot state reads as FINISHED when its CLI wakes",
    async ({ prisma, redisOptions }) => {
      const env = await setupAuthenticatedEnvironment(prisma, "DEVELOPMENT");
      const { engine, snapshotStore } = redisOnlyEngine(prisma, redisOptions, {
        completedTtlMs: 500,
        executingWithWaitpointsHeartbeatMs: 300,
      });
      try {
        await setupBackgroundWorker(engine, env, taskIdentifier);
        const run = await triggerRun(engine, env, prisma, 4);
        await startRun(engine, env, run.id);

        // The task waits on a child, and heartbeats while the laptop is awake.
        const { waitpoint } = await engine.createManualWaitpoint({
          environmentId: env.id,
          projectId: env.projectId,
        });
        const waiting = await engine.blockRunWithWaitpoint({
          runId: run.id,
          waitpoints: waitpoint.id,
          projectId: env.projectId,
          organizationId: env.organizationId,
        });
        expect(waiting.executionStatus).toBe("EXECUTING_WITH_WAITPOINTS");
        await engine.heartbeatRun({
          runId: run.id,
          snapshotId: waiting.id,
          organizationId: env.organizationId,
        });

        // The laptop sleeps: the heartbeats stop, and the engine fails the dev run without a retry.
        const runStatus = async () =>
          (await prisma.taskRun.findUniqueOrThrow({ where: { id: run.id } })).status;
        await expect
          .poll(async () => isFinalRunStatus(await runStatus()), {
            timeout: 10_000,
            interval: 50,
            message: "the stalled dev run never reached a final status",
          })
          .toBe(true);

        // The FINISHED entry armed the state's TTL, and the state expires.
        await expect
          .poll(() => snapshotStore.getLatest(run.id), {
            timeout: 10_000,
            interval: 50,
            message: "the finished run's snapshot state never expired",
          })
          .toBeNull();

        // The laptop wakes. The CLI's latest-snapshot poll, as the dev route calls it, must show the
        // run finished under a new snapshot id that parses, because only that stops the CLI.
        const latest = await engine.getRunExecutionData({
          runId: run.id,
          organizationId: env.organizationId,
        });
        expect(latest?.snapshot.executionStatus).toBe("FINISHED");
        expect(latest?.run.status).toBe(await runStatus());
        expect(latest!.snapshot.id).not.toBe(waiting.id);
        expect(SnapshotId.toId(latest!.snapshot.friendlyId)).toBe(latest!.snapshot.id);
        // Its heartbeat still finds no state to extend; the dev route answers it without an error.
        await expect(
          engine.heartbeatRun({
            runId: run.id,
            snapshotId: waiting.id,
            organizationId: env.organizationId,
          })
        ).rejects.toBeInstanceOf(SnapshotStateExpiredError);
      } finally {
        await engine.quit();
        await snapshotStore.quit();
      }
    }
  );

  // Catches: the FINISHED answer leaking a run to another environment, or a live run whose state was
  // lost reading as finished.
  containerTest(
    "expired snapshot state reads as FINISHED only for a final run in the caller's environment",
    async ({ prisma, redisOptions }) => {
      const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const { engine, snapshotStore } = redisOnlyEngine(prisma, redisOptions);
      try {
        await setupBackgroundWorker(engine, env, taskIdentifier);
        const finished = await triggerRun(engine, env, prisma, 5);
        const live = await triggerRun(engine, env, prisma, 6);
        await engine.cancelRun({ runId: finished.id, reason: "stop" });
        await snapshotStore.dropRun(finished.id);
        await snapshotStore.dropRun(live.id);

        expect(
          (await engine.getRunExecutionData({ runId: finished.id, environmentId: env.id }))
            ?.snapshot.executionStatus
        ).toBe("FINISHED");
        expect(
          await engine.getRunExecutionData({ runId: finished.id, environmentId: "another_env" })
        ).toBeNull();
        expect(await engine.getRunExecutionData({ runId: live.id })).toBeNull();
      } finally {
        await engine.quit();
        await snapshotStore.quit();
      }
    }
  );

  containerTest(
    "a healthy store extends the heartbeat exactly once",
    async ({ prisma, redisOptions }) => {
      const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const { engine, snapshotStore } = redisOnlyEngine(prisma, redisOptions);
      try {
        await setupBackgroundWorker(engine, env, taskIdentifier);
        const run = await triggerRun(engine, env, prisma, 3);
        const attempt = await startRun(engine, env, run.id);

        const reschedule = vi.spyOn((engine as any).worker, "reschedule");
        const called = Date.now();
        const result = await engine.heartbeatRun({
          runId: run.id,
          snapshotId: attempt.snapshot.id,
        });
        expect(result.snapshot.id).toBe(attempt.snapshot.id);
        expect(reschedule).toHaveBeenCalledTimes(1);
        const [jobId, availableAt] = reschedule.mock.calls[0] as [string, Date];
        expect(jobId).toBe(`heartbeatSnapshot.${run.id}`);
        expect(availableAt.getTime()).toBeGreaterThanOrEqual(called + EXECUTING_HEARTBEAT_MS);
      } finally {
        await engine.quit();
        await snapshotStore.quit();
      }
    }
  );
});
