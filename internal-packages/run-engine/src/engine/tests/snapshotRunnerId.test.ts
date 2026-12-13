import { assertNonNullable, containerTestWithIsolatedRedis } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import type { RedisOptions } from "@internal/redis";
import {
  PostgresRunStore,
  RedisSnapshotStore,
  SnapshotResidencyResolver,
  TaskRunExecutionSnapshotStore,
  type TaskRunExecutionSnapshotStoreMode,
} from "@internal/run-store";
import type { PrismaClient } from "@trigger.dev/database";
import { setTimeout } from "node:timers/promises";
import { describe, expect, vi } from "vitest";
import { RunEngine } from "../index.js";
import { createCompletedWaitpointResolver } from "../systems/completedWaitpointResolver.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";

vi.setConfig({ testTimeout: 60_000 });

const taskIdentifier = "test-task";
const runnerId = "runner-snapshot-1";
const MODES: TaskRunExecutionSnapshotStoreMode[] = ["dual-write", "redis-read", "redis-only"];

function createEngine(
  prisma: PrismaClient,
  redisOptions: RedisOptions,
  mode: TaskRunExecutionSnapshotStoreMode
) {
  const delegate = new PostgresRunStore({ prisma, readOnlyPrisma: prisma });
  const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
  const store = new TaskRunExecutionSnapshotStore(delegate, {
    store: snapshotStore,
    mode,
    resolveDial: () => mode,
    residencyResolver: new SnapshotResidencyResolver({ store: snapshotStore }),
    resolveCompletedWaitpoints: createCompletedWaitpointResolver(delegate),
    logicalRunStoreRoute: "logical:1",
  });

  const engine = new RunEngine({
    prisma,
    store,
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
    tracer: trace.getTracer("test", "0.0.0"),
  });

  return { engine, snapshotStore };
}

async function dequeueOne(engine: RunEngine) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const [dequeued] = await engine.dequeueFromWorkerQueue({
      consumerId: "test_snapshot_runner",
      workerQueue: "main",
      blockingPopTimeoutSeconds: 1,
    });
    if (dequeued) return dequeued;
    await setTimeout(50);
  }
  throw new Error("the run was never dequeued");
}

async function latestSnapshot(engine: RunEngine, runId: string) {
  const data = await engine.getRunExecutionData({ runId });
  assertNonNullable(data);
  return data.snapshot;
}

describe.each(MODES)("snapshot runnerId in execution data, %s snapshot store", (mode) => {
  containerTestWithIsolatedRedis(
    "exposes the runner id on the snapshots of an attempt, across a waitpoint",
    async ({ prisma, redisOptions }) => {
      const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const { engine, snapshotStore } = createEngine(prisma, redisOptions, mode);

      try {
        await setupBackgroundWorker(engine, environment, taskIdentifier);
        const run = await engine.trigger(
          {
            number: 1,
            friendlyId: `run_${Math.random().toString(36).slice(2, 10)}`,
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
        await engine.runQueue.processMasterQueueForEnvironment(environment.id, 1);
        const dequeued = await dequeueOne(engine);

        const beforeStart = await latestSnapshot(engine, run.id);
        expect(beforeStart.executionStatus).toBe("PENDING_EXECUTING");
        expect(beforeStart.runnerId).toBeUndefined();

        const started = await engine.startRunAttempt({
          runId: run.id,
          snapshotId: dequeued.snapshot.id,
          runnerId,
        });
        expect(started.snapshot.runnerId).toBe(runnerId);
        expect(await latestSnapshot(engine, run.id)).toMatchObject({
          id: started.snapshot.id,
          executionStatus: "EXECUTING",
          runnerId,
        });

        const { waitpoint } = await engine.createManualWaitpoint({
          environmentId: environment.id,
          projectId: environment.projectId,
        });
        await engine.blockRunWithWaitpoint({
          runId: run.id,
          waitpoints: waitpoint.id,
          projectId: environment.projectId,
          organizationId: environment.organizationId,
        });
        expect(await latestSnapshot(engine, run.id)).toMatchObject({
          executionStatus: "EXECUTING_WITH_WAITPOINTS",
          runnerId,
        });

        await engine.completeWaitpoint({ id: waitpoint.id });
        await vi.waitFor(
          async () => {
            expect(await latestSnapshot(engine, run.id)).toMatchObject({
              executionStatus: "EXECUTING",
              runnerId,
            });
          },
          { timeout: 10_000, interval: 50 }
        );

        const since = await engine.getSnapshotsSince({
          runId: run.id,
          snapshotId: dequeued.snapshot.id,
        });
        assertNonNullable(since);
        expect(
          since.map((data) => [data.snapshot.executionStatus, data.snapshot.runnerId])
        ).toEqual([
          ["EXECUTING", runnerId],
          ["EXECUTING_WITH_WAITPOINTS", runnerId],
          ["EXECUTING", runnerId],
        ]);
      } finally {
        await engine.quit();
        await snapshotStore.quit();
      }
    }
  );
});
