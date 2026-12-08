import { createRedisClusterClient, type Cluster } from "@internal/redis";
import {
  ActiveRunStore,
  MEMORYDB_SHARD_KEY,
  outflowMarkKey,
  PostgresRunStore,
  RedisSnapshotStore,
  RoutingRunStore,
} from "@internal/run-store";
import {
  containerTest,
  hasLocalRedisServer,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { deriveWaitpointIdFromAnchor, generateFriendlyId } from "@trigger.dev/core/v3/isomorphic";
import { afterAll, beforeAll, expect } from "vitest";
import { activeRunRecordKey } from "../../../../run-store/src/activeRunStore/keys.js";
import { generation3RunId } from "../../../../run-store/src/testFixtures/activeRunFixtures.js";
import { RunEngine } from "../index.js";
import type { EventBusEventArgs } from "../eventBus.js";
import { createCompletedWaitpointResolver } from "../systems/completedWaitpointResolver.js";
import { WaitpointStoreCoordinator } from "../waitpointCoordinator/storeCoordinator.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";
import {
  dequeueAndStart,
  makeEngine,
  triggerRun,
} from "./utils/storeRunWaitpointLifecycleFixtures.js";

vi.setConfig({ testTimeout: 60_000 });

describe("RunEngine.createFailedTaskRun", () => {
  containerTest(
    "emits runFailed so the alert pipeline wakes up",
    async ({ prisma, redisOptions }) => {
      // The mollifier drainer (and batch-trigger over-limit path) call
      // createFailedTaskRun to write a terminal SYSTEM_FAILURE PG row
      // for runs that never actually executed. Without an explicit
      // runFailed emit, the row lands silently — the
      // runEngineHandlers' `runFailed` listener (which enqueues
      // PerformTaskRunAlertsService) never fires, so customers'
      // configured TASK_RUN alert channels miss the failure entirely.
      //
      // Regression intent: if the emit is removed or moved out of
      // createFailedTaskRun's success path, this test fails. The
      // shape assertions pin the fields the alert delivery service
      // reads from the event payload (run.id, run.status, error,
      // attemptNumber=0 as the never-ran-marker).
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
        const failedEvents: EventBusEventArgs<"runFailed">[0][] = [];
        engine.eventBus.on("runFailed", (event) => {
          failedEvents.push(event);
        });

        const friendlyId = generateFriendlyId("run");
        const taskIdentifier = "drainer-terminal-test";

        const failed = await engine.createFailedTaskRun({
          friendlyId,
          environment: {
            id: authenticatedEnvironment.id,
            type: authenticatedEnvironment.type,
            project: { id: authenticatedEnvironment.project.id },
            organization: { id: authenticatedEnvironment.organization.id },
          },
          taskIdentifier,
          payload: "{}",
          payloadType: "application/json",
          error: {
            type: "STRING_ERROR",
            raw: "Mollifier drainer terminal failure: synthetic engine.trigger panic",
          },
          traceId: "0123456789abcdef0123456789abcdef",
          spanId: "fedcba9876543210",
        });

        expect(failed.status).toBe("SYSTEM_FAILURE");

        expect(failedEvents).toHaveLength(1);
        const event = failedEvents[0];
        expect(event.run.id).toBe(failed.id);
        expect(event.run.status).toBe("SYSTEM_FAILURE");
        expect(event.run.spanId).toBe("fedcba9876543210");
        // attemptNumber=0 is the marker that the run never executed —
        // it's a synthesised terminal failure, not an exhausted-retries
        // failure. Downstream consumers can use this to distinguish.
        expect(event.run.attemptNumber).toBe(0);
        expect(event.run.usageDurationMs).toBe(0);
        expect(event.run.costInCents).toBe(0);
        expect(event.run.error).toEqual({
          type: "STRING_ERROR",
          raw: "Mollifier drainer terminal failure: synthetic engine.trigger panic",
        });
        expect(event.organization.id).toBe(authenticatedEnvironment.organization.id);
        expect(event.project.id).toBe(authenticatedEnvironment.project.id);
        expect(event.environment.id).toBe(authenticatedEnvironment.id);
      } finally {
        await engine.quit();
      }
    }
  );

  // The TriggerFailedTaskService.call() path wraps createFailedTaskRun
  // inside `repository.traceEvent({ incomplete: false, isError: true })`
  // which already writes the completion row for the (traceId, spanId).
  // Emitting `runFailed` from here would cause the
  // `completeFailedRunEvent` handler to race a second write against
  // the same span — the `emitRunFailedEvent: false` opt-out is what
  // suppresses the emit. The PG row + alert side stay correct because
  // the caller enqueues `PerformTaskRunAlertsService.enqueue(run.id)`
  // directly after the trace event closes.
  containerTest(
    "emitRunFailedEvent: false suppresses the bus emit but still creates the PG row",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");

      const engine = new RunEngine({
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
          baseCostInCents: 0.0005,
        },
        tracer: trace.getTracer("test", "0.0.0"),
      });

      try {
        const failedEvents: EventBusEventArgs<"runFailed">[0][] = [];
        engine.eventBus.on("runFailed", (event) => {
          failedEvents.push(event);
        });

        const friendlyId = generateFriendlyId("run");
        const failed = await engine.createFailedTaskRun({
          friendlyId,
          environment: {
            id: authenticatedEnvironment.id,
            type: authenticatedEnvironment.type,
            project: { id: authenticatedEnvironment.project.id },
            organization: { id: authenticatedEnvironment.organization.id },
          },
          taskIdentifier: "outer-trace-event-test",
          payload: "{}",
          payloadType: "application/json",
          error: { type: "STRING_ERROR", raw: "outer trace event manages span" },
          traceId: "0123456789abcdef0123456789abcdef",
          spanId: "fedcba9876543210",
          emitRunFailedEvent: false,
        });

        // PG row landed (caller still gets a usable TaskRun).
        expect(failed.status).toBe("SYSTEM_FAILURE");
        expect(failed.friendlyId).toBe(friendlyId);

        // Bus emit was suppressed.
        expect(failedEvents).toHaveLength(0);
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
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

describe.skipIf(!hasLocalRedisServer())(
  "RunEngine.createFailedTaskRun for a MemoryDB child",
  () => {
    let cluster: LocalRedisCluster;
    let redis: Cluster;

    beforeAll(async () => {
      ({ cluster, client: redis } = await startActiveRunCluster());
    });

    afterAll(async () => {
      await redis?.quit();
      await cluster?.stop();
    });

    // Catches: a born-failed child of a MemoryDB parent that is not created final in MemoryDB, is
    // written to Postgres, is left unlisted for the outflow or with a lifetime, or whose waiting parent
    // does not resume with the error; or a store refusal on the engine's path.
    containerTest(
      "is created final and its waiting parent resumes with the error",
      async ({ prisma, redisOptions }) => {
        // Every refusal the engine meets, with the operation and its detail.
        const refusals: string[] = [];
        // The outflow's mark of each run born final, read as soon as its create returns.
        const markedAtCreate = new Map<string, string | null>();
        let routing: RoutingRunStore;
        const memoryDb = new ActiveRunStore({
          client: redis,
          resolveCompletedWaitpointsWithContext: (args) =>
            createCompletedWaitpointResolver(routing)(args),
        });
        const watched = new Proxy(memoryDb, {
          get(target, key) {
            const value = Reflect.get(target, key, target);
            if (typeof value !== "function") return value;
            return (...args: unknown[]) => {
              const record = (error: unknown) => {
                if ((error as Error)?.name === "ActiveRunStoreUnsupportedError") {
                  refusals.push(`${String(key)} (${(error as { detail?: string }).detail ?? ""})`);
                }
                throw error;
              };
              try {
                const result = value.apply(target, args);
                if (key === "createFailedRun" && result instanceof Promise) {
                  return result.then(async (run: { id: string }) => {
                    markedAtCreate.set(run.id, await redis.get(outflowMarkKey(run.id)));
                    return run;
                  }, record);
                }
                return result instanceof Promise ? result.catch(record) : result;
              } catch (error) {
                return record(error);
              }
            };
          },
        });
        routing = new RoutingRunStore({
          new: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
          legacy: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
          // No residency gate: every operation of this path names its run, so the router routes it
          // by id and asks no organisation flag.
          shards: [{ key: MEMORYDB_SHARD_KEY, store: watched as unknown as ActiveRunStore }],
        });
        const store = new WaitpointStoreCoordinator({ redisOptions });
        const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
        const engine = makeEngine(prisma, redisOptions, {
          store,
          enabled: true,
          snapshotStore,
          runStore: routing,
        });
        try {
          const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
          await setupBackgroundWorker(engine, env, ["parent-task", "child-task"]);
          const parent = await triggerRun(engine, env, prisma, {
            friendlyId: `run_${generation3RunId()}`,
            taskIdentifier: "parent-task",
          });
          await dequeueAndStart(engine, "born_failed_parent");

          const childId = generation3RunId();
          const error = { type: "STRING_ERROR" as const, raw: "failed during trigger" };
          const child = await engine.createFailedTaskRun({
            friendlyId: `run_${childId}`,
            environment: env,
            taskIdentifier: "child-task",
            parentTaskRunId: parent.id,
            resumeParentOnCompletion: true,
            error,
          });
          expect(refusals, `the store refused: ${refusals.join(", ")}`).toEqual([]);
          expect(child.id).toBe(childId);

          expect((await engine.runStore.findRun({ id: childId }))?.status).toBe("SYSTEM_FAILURE");
          expect(await prisma.taskRun.findUnique({ where: { id: childId } })).toBeNull();
          expect(markedAtCreate.get(childId), "marked when createFailedRun returned").toEqual(
            expect.any(String)
          );
          expect(await redis.get(outflowMarkKey(childId))).not.toBeNull();
          expect(await redis.pttl(activeRunRecordKey(childId))).toBe(-1);

          const waitpointId = deriveWaitpointIdFromAnchor(childId, "RUN")!;
          const completed = (await store.readCompletedRecords([waitpointId])).get(waitpointId);
          expect([completed?.status, completed?.completion?.outputIsError]).toEqual([
            "COMPLETED",
            true,
          ]);

          await vi.waitFor(
            async () => {
              const resumed = await engine.getRunExecutionData({ runId: parent.id });
              expect(
                resumed?.snapshot.executionStatus,
                "the parent never resumed: executionStatus"
              ).toBe("EXECUTING");
              const resumedWith = resumed?.completedWaitpoints.find((w) => w.id === waitpointId);
              expect(resumedWith?.outputIsError).toBe(true);
              expect(JSON.parse(resumedWith!.output!)).toMatchObject(error);
            },
            { timeout: 10_000, interval: 100 }
          );

          const cancelled = await engine.cancelRun({
            runId: childId,
            organizationId: env.organization.id,
            bulkActionId: "bulk_1",
          });
          expect(cancelled.alreadyFinished).toBe(true);
          expect(
            (
              await engine.runStore.findRun(
                { id: childId },
                { select: { bulkActionGroupIds: true } }
              )
            )?.bulkActionGroupIds
          ).toEqual(["bulk_1"]);
          expect(refusals, `the store refused: ${refusals.join(", ")}`).toEqual([]);
        } finally {
          await engine.quit();
          await store.quit();
          await snapshotStore.quit();
        }
      }
    );
  }
);
