// Resolving a resumed parent's completed waitpoints reads every child's TaskRun.output, so paths
// that never use them must not resolve them.
import { containerTestWithIsolatedRedis as containerTest } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { setTimeout } from "node:timers/promises";
import type { RedisOptions } from "@internal/redis";
import type { PrismaClient } from "@trigger.dev/database";
import { generateInternalId } from "@trigger.dev/core/v3/isomorphic";
import { expect } from "vitest";
import {
  PostgresRunStore,
  RedisSnapshotStore,
  TaskRunExecutionSnapshotStore,
} from "@internal/run-store";
import { RunEngine } from "../index.js";
import { createCompletedWaitpointResolver } from "../systems/completedWaitpointResolver.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";

vi.setConfig({ testTimeout: 60_000 });

const taskIdentifier = "test-task";

function redisOnlyEngine(prisma: PrismaClient, redisOptions: RedisOptions) {
  const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
  const delegate = new PostgresRunStore({ prisma, readOnlyPrisma: prisma });
  const engine = new RunEngine({
    prisma,
    store: new TaskRunExecutionSnapshotStore(delegate, {
      store: snapshotStore,
      mode: "redis-only",
      logicalRunStoreRoute: "logical:1",
      // Fails on a missing child row, so a resolving read is visible.
      resolveCompletedWaitpoints: createCompletedWaitpointResolver(delegate, prisma, true),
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
    tracer: trace.getTracer("test", "0.0.0"),
  });
  return { engine, snapshotStore };
}

describe("latest snapshot reads that do not use completed waitpoints", () => {
  containerTest(
    "a heartbeat on a parent resumed by a child never reads the child's output",
    async ({ prisma, redisOptions }) => {
      const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const { engine, snapshotStore } = redisOnlyEngine(prisma, redisOptions);
      try {
        await setupBackgroundWorker(engine, env, taskIdentifier);
        const run = await engine.trigger(
          {
            number: 1,
            friendlyId: "run_skipwp1",
            environment: env,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t-skipwp1",
            spanId: "s-skipwp1",
            workerQueue: "main",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
          },
          prisma
        );

        let started: Awaited<ReturnType<RunEngine["startRunAttempt"]>> | undefined;
        const deadline = performance.now() + 10_000;
        while (!started && performance.now() < deadline) {
          await engine.runQueue.processMasterQueueForEnvironment(env.id, 5);
          const dequeued = await engine.dequeueFromWorkerQueue({
            consumerId: "test_skipwp",
            workerQueue: "main",
          });
          if (dequeued.length > 0) {
            started = await engine.startRunAttempt({
              runId: run.id,
              snapshotId: dequeued[0].snapshot.id,
            });
          } else {
            await setTimeout(50);
          }
        }
        expect(started, "run never reached the worker queue").toBeDefined();
        const executing = started!.snapshot;

        // The head a resume leaves: completed by a child whose output lives only on the child's
        // TaskRun row. That row does not exist, so a read that resolves the cycle fails.
        const waitpointId = generateInternalId();
        const resumeId = generateInternalId();
        const resumedAt = new Date(executing.createdAt.getTime() + 1_000);
        await engine.runStore.createExecutionSnapshot({
          id: resumeId,
          createdAt: resumedAt,
          run: { id: run.id, status: "EXECUTING", attemptNumber: 1 },
          snapshot: { executionStatus: "EXECUTING", description: "Run was resumed" },
          previousSnapshotId: executing.id,
          environmentId: env.id,
          environmentType: env.type,
          projectId: env.project.id,
          organizationId: env.organization.id,
          completedWaitpoints: [{ id: waitpointId, index: 0 }],
          resolveCompletedWaitpointRecords: async () => [
            {
              id: waitpointId,
              friendlyId: `waitpoint_${waitpointId}`,
              type: "RUN",
              completedAt: resumedAt.toISOString(),
              outputType: "application/json",
              outputIsError: false,
              output: { deriveFromRun: true },
              completedByTaskRunId: generateInternalId(),
            },
          ],
        });

        const heartbeat = await engine.heartbeatRun({ runId: run.id, snapshotId: resumeId });
        expect(heartbeat.snapshot.id).toBe(resumeId);

        // The runner's execution data carries the outputs, so it still resolves them.
        expect(await engine.getRunExecutionData({ runId: run.id })).toBeNull();
      } finally {
        await engine.quit();
        await snapshotStore.quit();
      }
    }
  );
});
