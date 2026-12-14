import { deriveRunWaitpointId } from "../waitpointCoordinator/runWaitpointId.js";
import { keyedWaitpointTest as containerTest } from "./utils/keyedWaitpointTest.js";
import {
  ActiveRunStore,
  hasStoreWaitpoints,
  MEMORYDB_SHARD_KEY,
  PostgresRunStore,
  RedisSnapshotStore,
  RoutingRunStore,
  SnapshotResidencyResolver,
  TaskRunExecutionSnapshotStore,
  type SnapshotStoreDial,
} from "@internal/run-store";
import type { CompletedWaitpoint } from "@trigger.dev/core/v3";
import {
  deriveWaitpointIdFromAnchor,
  generateFriendlyId,
  generateRunOpsId,
  generateRunOpsIdV2,
  RunId,
  generateWaitpointId,
  parseWaitpointId,
  WaitpointId,
} from "@trigger.dev/core/v3/isomorphic";
import {
  createRedisClient,
  createRedisClusterClient,
  type Cluster,
  type RedisOptions,
} from "@internal/redis";
import {
  hasLocalRedisServer,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { Logger } from "@trigger.dev/core/logger";
import { PrismaClient } from "@trigger.dev/database";
import { afterAll, beforeAll, describe, expect, vi } from "vitest";
import { generation3RunId } from "../../../../run-store/src/testFixtures/activeRunFixtures.js";
import {
  createCompletedWaitpointResolver,
  createStoreRunCompletedWaitpointResolver,
} from "../systems/completedWaitpointResolver.js";
import { LegacyPostgresWaitpointCoordinator } from "../waitpointCoordinator/legacyPostgresCoordinator.js";
import { WaitpointStoreCoordinator } from "../waitpointCoordinator/storeCoordinator.js";
import { runResultKey, waitpointKeys } from "../waitpointCoordinator/keys.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";
import {
  makeEngine,
  triggerRun,
  dequeueAndStart,
} from "./utils/storeRunWaitpointLifecycleFixtures.js";

vi.setConfig({ testTimeout: 60_000 });

describe("storeWaitpointLifecycleRouting", () => {
  describe("Store RUN waitpoint lifecycle (real RunEngine + MemoryDB)", () => {
    containerTest(
      "older parent preserves mixed legacy DATETIME and completed-before-registration shared RUN errors, and rejects missing/foreign results",
      async ({ prisma, redisOptions }) => {
        await prisma.$executeRawUnsafe(
          `ALTER TABLE "_completedWaitpoints" DROP CONSTRAINT IF EXISTS "_completedWaitpoints_B_fkey"`
        );
        const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
        const store = new WaitpointStoreCoordinator({ redisOptions });
        const engine = makeEngine(prisma, redisOptions, {
          store,
          snapshotStore,
          resolveDial: () => "off",
        });
        try {
          const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
          await setupBackgroundWorker(engine, env, ["parent-task"]);
          const parent = await triggerRun(engine, env, prisma, {
            friendlyId: `run_${generateRunOpsId()}`,
            taskIdentifier: "parent-task",
          });
          const attempt = await dequeueAndStart(engine, "mixed_late_parent");
          const sharedId = generateWaitpointId("RUN");
          const error = '{"type":"BUILT_IN_ERROR","message":"shared failure"}';
          const record = {
            id: sharedId,
            friendlyId: `waitpoint_${sharedId}`,
            type: "RUN" as const,
            environmentId: env.id,
            projectId: env.project.id,
            completedByTaskRunId: "shared_error_child",
            userProvidedIdempotencyKey: false,
            tags: [],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };
          await store.createIfAbsent({ record, status: "PENDING" });
          await store.complete({
            waitpointId: sharedId,
            completion: {
              completedAt: new Date().toISOString(),
              output: { inline: error },
              outputType: "application/json",
              outputIsError: true,
            },
          });
          const legacy = await prisma.waitpoint.create({
            data: {
              id: "csharedlegacydatetime00001",
              friendlyId: "waitpoint_legacy_datetime",
              type: "DATETIME",
              status: "COMPLETED",
              completedAfter: new Date(),
              completedAt: new Date(),
              projectId: env.project.id,
              environmentId: env.id,
              idempotencyKey: "legacy-date",
              userProvidedIdempotencyKey: false,
              output: "legacy-value",
              outputType: "text/plain",
            },
          });
          const blockOperation = await engine.waitpointSystem.buildStoreBlockOperation({
            runId: parent.id,
            waitpointId: sharedId,
            organizationId: env.organization.id,
          });
          await engine.blockRunWithWaitpoint({
            runId: parent.id,
            waitpoints: [legacy.id, sharedId],
            projectId: env.project.id,
            organizationId: env.organization.id,
            blockOperation,
          });
          await vi.waitFor(
            async () => {
              const data = await engine.getRunExecutionData({ runId: parent.id });
              expect(
                data?.snapshot.executionStatus,
                "run never reached the expected execution status"
              ).toBe("EXECUTING");
              expect(data?.completedWaitpoints).toHaveLength(2);
              expect(data?.completedWaitpoints.find((w) => w.id === sharedId)).toMatchObject({
                output: error,
                outputIsError: true,
                completedByTaskRun: { id: "shared_error_child" },
              });
              expect(data?.completedWaitpoints.find((w) => w.id === legacy.id)).toMatchObject({
                output: "legacy-value",
                type: "DATETIME",
              });
            },
            { timeout: 10_000, interval: 100 }
          );
          const resumed = (await engine.runStore.findLatestExecutionSnapshot(parent.id))!;
          await prisma.taskRunExecutionSnapshot.update({
            where: { id: resumed.id },
            data: {
              completedWaitpointOrder: [sharedId, legacy.id, sharedId],
            },
          });
          const ordered = (await engine.getRunExecutionData({ runId: parent.id }))!;
          expect(
            ordered.completedWaitpoints.filter((w) => w.id === sharedId).map((w) => w.index)
          ).toEqual([0, 2]);
          expect(ordered.completedWaitpoints.find((w) => w.id === legacy.id)?.index).toBe(1);
          const since = await engine.getSnapshotsSince({
            runId: parent.id,
            snapshotId: attempt.snapshot.id,
          });
          expect(since?.at(-1)?.completedWaitpoints.find((w) => w.id === sharedId)?.output).toBe(
            error
          );
          expect((await store.readBlockState(parent.id)).blockId).toBeUndefined();
          expect(await prisma.taskRunWaitpoint.count({ where: { taskRunId: parent.id } })).toBe(0);
          expect(await prisma.waitpoint.count({ where: { id: sharedId } })).toBe(0);
          // Corrupt durable references fail closed, including tenant mismatch, instead of returning a lossy result.
          const raw = createRedisClient(redisOptions);
          try {
            const retained = JSON.parse((await raw.hget(runResultKey(parent.id), sharedId))!);
            await raw.hset(
              runResultKey(parent.id),
              sharedId,
              JSON.stringify({ ...retained, record: { ...record, environmentId: "another-env" } })
            );
            await expect(engine.runStore.findLatestExecutionSnapshot(parent.id)).rejects.toThrow(
              "another environment"
            );
            await raw.hdel(runResultKey(parent.id), sharedId);
            await raw.del(waitpointKeys(sharedId).record);
            await expect(engine.runStore.findLatestExecutionSnapshot(parent.id)).rejects.toThrow(
              "No store waitpoint record"
            );
          } finally {
            raw.disconnect();
          }
        } finally {
          await engine.quit();
          await store.quit();

          await snapshotStore.quit();
        }
      }
    );

    containerTest(
      "Postgres and mirrored parents share one MemoryDB child through checkpoint/dequeue and selected snapshot reads",
      async ({ prisma, redisOptions }) => {
        await prisma.$executeRawUnsafe(
          `ALTER TABLE "_completedWaitpoints" DROP CONSTRAINT IF EXISTS "_completedWaitpoints_B_fkey"`
        );
        const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
        const store = new WaitpointStoreCoordinator({ redisOptions });
        let dial: SnapshotStoreDial = "off";
        const options = { store, snapshotStore, enabled: true, resolveDial: () => dial };
        const engine = makeEngine(prisma, redisOptions, options);
        try {
          const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
          await setupBackgroundWorker(engine, env, ["parent-task", "child-task"]);
          const parents: Array<{
            run: Awaited<ReturnType<typeof triggerRun>>;
            attempt: Awaited<ReturnType<typeof dequeueAndStart>>;
          }> = [];
          for (const mode of ["off", "dual-write", "redis-only"] as const) {
            dial = mode;
            const run = await triggerRun(engine, env, prisma, {
              friendlyId: `run_${generateRunOpsId()}`,
              taskIdentifier: "parent-task",
            });
            const attempt = await dequeueAndStart(engine, `shared_${mode}`);
            parents.push({ run, attempt });
          }
          const child = await triggerRun(engine, env, prisma, {
            friendlyId: `run_${generateRunOpsId()}`,
            taskIdentifier: "child-task",
            parentTaskRunId: parents[2]!.run.id,
            resumeParentOnCompletion: true,
          });
          const sharedId = deriveWaitpointIdFromAnchor(child.id, "RUN")!;
          expect(await store.probeWaitpointPresence(sharedId)).toBe("present");
          for (const { run } of parents.slice(0, 2)) {
            const blockOperation = await engine.waitpointSystem.buildStoreBlockOperation({
              runId: run.id,
              waitpointId: sharedId,
              organizationId: env.organization.id,
            });
            await engine.blockRunWithWaitpoint({
              runId: run.id,
              waitpoints: sharedId,
              projectId: env.project.id,
              organizationId: env.organization.id,
              expectedEnvironmentId: env.id,
              blockOperation,
            });
          }
          const old = parents[0]!;
          const blocked = (await engine.getRunExecutionData({ runId: old.run.id }))!.snapshot;
          const checkpoint = await engine.createCheckpoint({
            runId: old.run.id,
            snapshotId: blocked.id,
            checkpoint: {
              type: "DOCKER",
              reason: "TEST_CHECKPOINT",
              location: "shared-location",
              imageRef: "shared-image",
            },
          });
          expect(checkpoint.ok).toBe(true);
          const childAttempt = await dequeueAndStart(engine, "shared_child");
          await engine.completeRunAttempt({
            runId: child.id,
            snapshotId: childAttempt.snapshot.id,
            completion: {
              id: child.id,
              ok: true,
              output: '{"shared":true}',
              outputType: "application/json",
            },
          });
          await vi.waitFor(
            async () => {
              const oldData = await engine.getRunExecutionData({ runId: old.run.id });
              expect(
                oldData?.snapshot.executionStatus,
                "run never reached the expected execution status"
              ).toBe("QUEUED");
              expect(
                (await engine.getRunExecutionData({ runId: parents[1]!.run.id }))?.snapshot
                  .executionStatus
              ).toBe("EXECUTING");
            },
            { timeout: 10_000, interval: 100 }
          );
          const restored = (
            await vi.waitFor(
              async () => {
                const messages = await engine.dequeueFromWorkerQueue({
                  blockingPopTimeoutSeconds: 1,
                  consumerId: "shared_restored",
                  workerQueue: "main",
                });
                expect(messages, "waitpoint condition never settled: messages").toHaveLength(1);
                return messages;
              },
              { timeout: 10_000, interval: 100 }
            )
          )[0]!;
          expect(restored.checkpoint?.location).toBe("shared-location");
          expect(restored.completedWaitpoints).toMatchObject([
            { id: sharedId, completedByTaskRun: { id: child.id } },
          ]);
          expect(restored.completedWaitpoints[0]).not.toHaveProperty("output");
          await engine.startRunAttempt({ runId: old.run.id, snapshotId: restored.snapshot.id });
          for (const { run, attempt } of parents.slice(0, 2)) {
            const latest = (await engine.getRunExecutionData({ runId: run.id }))!;
            expect(latest.completedWaitpoints).toMatchObject([
              {
                id: sharedId,
                output: '{"shared":true}',
                outputIsError: false,
                completedByTaskRun: { id: child.id },
              },
            ]);
            const since = await engine.getSnapshotsSince({
              runId: run.id,
              snapshotId: attempt.snapshot.id,
              environmentId: env.id,
            });
            expect(since?.at(-1)?.completedWaitpoints).toMatchObject([
              { id: sharedId, output: '{"shared":true}', completedByTaskRun: { id: child.id } },
            ]);
            expect((await store.readBlockState(run.id)).blockId).toBeUndefined();
          }
          expect(await prisma.waitpoint.count({ where: { id: sharedId } })).toBe(0);
          options.enabled = false;
          // Catches: a rollback that stops marked parents reading their store-completed waitpoints.
          for (const { run } of parents.slice(0, 2)) {
            expect(
              (await engine.getRunExecutionData({ runId: run.id }))!.completedWaitpoints
            ).toMatchObject([
              { id: sharedId, output: '{"shared":true}', completedByTaskRun: { id: child.id } },
            ]);
          }
        } finally {
          await engine.quit();
          await store.quit();

          await snapshotStore.quit();
        }
      }
    );

    containerTest(
      "rollback keeps old store associations in the store and gives new runs Postgres waitpoints",
      async ({ prisma, redisOptions }) => {
        const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
        const store = new WaitpointStoreCoordinator({ redisOptions });
        const options = { store, snapshotStore, enabled: true };
        const engine = makeEngine(prisma, redisOptions, options);
        try {
          const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
          await setupBackgroundWorker(engine, env, ["parent-task", "child-task"]);
          const parent = await triggerRun(engine, env, prisma, {
            friendlyId: `run_${generateRunOpsId()}`,
            taskIdentifier: "parent-task",
          });
          await dequeueAndStart(engine, "rollback_parent");
          const child = await triggerRun(engine, env, prisma, {
            friendlyId: `run_${generateRunOpsId()}`,
            taskIdentifier: "child-task",
            parentTaskRunId: parent.id,
            resumeParentOnCompletion: true,
          });
          const storeId = deriveWaitpointIdFromAnchor(child.id, "RUN")!;
          expect(await store.probeWaitpointPresence(storeId)).toBe("present");
          options.enabled = false;
          const lookup = {
            projectId: env.project.id,
            environmentId: env.id,
            blockingParentRunId: parent.id,
            organizationId: env.organization.id,
          };
          // Catches: a rollback that strands or replaces a marked child's store association.
          expect((await engine.getOrCreateRunWaitpoint({ ...lookup, runId: child.id })).id).toBe(
            storeId
          );
          await expect(
            engine.waitpointSystem.buildStoreBlockOperation({
              runId: parent.id,
              waitpointId: storeId,
              organizationId: env.organization.id,
            })
          ).resolves.toMatchObject({ id: expect.stringMatching(`^block:${parent.id}:`) });
          expect(await prisma.waitpoint.count({ where: { completedByTaskRunId: child.id } })).toBe(
            0
          );

          // A disconnected real coordinator makes any store use by the new unmarked run fail.
          await store.quit();
          const fresh = await triggerRun(engine, env, prisma, {
            friendlyId: `run_${generateRunOpsId()}`,
            taskIdentifier: "child-task",
          });
          const waitpoint = await engine.getOrCreateRunWaitpoint({ ...lookup, runId: fresh.id });
          expect(parseWaitpointId(waitpoint.id).format).toBe("legacy");
          expect(await prisma.waitpoint.count({ where: { completedByTaskRunId: fresh.id } })).toBe(
            1
          );
          const freshRow = await prisma.taskRun.findUniqueOrThrow({ where: { id: fresh.id } });
          expect(hasStoreWaitpoints(freshRow.annotations)).toBe(false);
        } finally {
          await engine.quit();
          await store.quit();

          await snapshotStore.quit();
        }
      }
    );

    for (const dial of ["off", "dual-write", "redis-only"] as const) {
      for (const enabled of [false, true]) {
        containerTest(
          `RUN rollout is independent: TRES=${dial}, waitpoints=${enabled}`,
          async ({ prisma, redisOptions }) => {
            // Apply the existing production migration omitted by schema-push fixtures.
            await prisma.$executeRawUnsafe(
              `ALTER TABLE "_completedWaitpoints" DROP CONSTRAINT IF EXISTS "_completedWaitpoints_B_fkey"`
            );
            const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
            const store = new WaitpointStoreCoordinator({ redisOptions });
            let enabledOrganization: string | undefined;
            const options = {
              store,
              snapshotStore,
              resolveDial: () => dial,
              isWaitpointStoreEnabled: (organizationId: string) =>
                organizationId === enabledOrganization,
            };
            const engine = makeEngine(prisma, redisOptions, options);
            try {
              const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
              await setupBackgroundWorker(engine, env, ["parent-task", "child-task"]);

              const parent = await triggerRun(engine, env, prisma, {
                friendlyId:
                  dial === "off" ? RunId.generate().friendlyId : `run_${generateRunOpsId()}`,
                taskIdentifier: "parent-task",
              });
              await dequeueAndStart(engine, "c_parent");

              // This parent predates waitpoint opt-in; its snapshot home stays fixed.
              enabledOrganization = enabled ? env.organization.id : undefined;
              const route = await engine.runStore.readSnapshotRoute(parent.id, env.organization.id);
              expect(route?.residency).toBe(
                dial === "off" ? "postgres" : dial === "dual-write" ? "mirrored" : "redis-primary"
              );
              const control = await prisma.organization.create({
                data: { title: "Control", slug: "control" },
              });
              const controlPlan = await engine.waitpointSystem.planRunAssociatedWaitpoint({
                organizationId: control.id,
                projectId: env.project.id,
                environmentId: env.id,
                anchorRunId: generateRunOpsId(),
                parentRunId: parent.id,
              });
              expect(controlPlan.plan.residency).toBe("legacy");

              const child = await triggerRun(engine, env, prisma, {
                friendlyId:
                  dial === "off" ? RunId.generate().friendlyId : `run_${generateRunOpsId()}`,
                taskIdentifier: "child-task",
                parentTaskRunId: parent.id,
                resumeParentOnCompletion: true,
              });

              // The child's RUN waitpoint is a store record, NOT a Postgres row.
              const derivedId = deriveRunWaitpointId(child.id)!;
              expect(derivedId).toBeDefined();
              expect(await store.probeWaitpointPresence(derivedId)).toBe(
                enabled ? "present" : "absent"
              );
              const pgRow = await prisma.waitpoint.findFirst({
                where: { completedByTaskRunId: child.id },
              });
              if (enabled) expect(pgRow).toBeNull();
              else expect(pgRow).toMatchObject({ type: "RUN", status: "PENDING" });
              const dbChild = await prisma.taskRun.findFirst({
                where: { id: child.id },
                include: { associatedWaitpoint: true },
              });
              if (enabled) expect(dbChild?.associatedWaitpoint).toBeNull();
              else expect(dbChild?.associatedWaitpoint?.id).toBe(pgRow?.id);
              expect(dbChild ? hasStoreWaitpoints(dbChild.annotations) : undefined).toBe(enabled);
              // The parent is blocked on the store waitpoint.
              await vi.waitFor(
                async () => {
                  const ed = await engine.getRunExecutionData({ runId: parent.id });
                  expect(
                    ed?.snapshot.executionStatus,
                    "run never reached the expected execution status"
                  ).toBe("EXECUTING_WITH_WAITPOINTS");
                },
                { timeout: 10_000, interval: 100 }
              );

              // Drive the child to success. The success path resolves the store id by anchor and completes it.
              const childAttempt = await dequeueAndStart(engine, "c_child");
              await engine.completeRunAttempt({
                runId: child.id,
                snapshotId: childAttempt.snapshot.id,
                completion: {
                  id: child.id,
                  ok: true,
                  output: '{"result":"ok"}',
                  outputType: "application/json",
                },
              });

              const desc = await store.describeWaitpoint(derivedId);
              if (enabled) {
                expect(desc.outcome).toBe("exists");
                expect(desc.outcome === "exists" ? desc.status : undefined).toBe("COMPLETED");
              } else expect(desc.outcome).toBe("missing");

              // The durable fanout worker resumes the parent without a foreground delivery or repair call.
              await vi.waitFor(
                async () => {
                  const ed = await engine.getRunExecutionData({ runId: parent.id });
                  expect(
                    ed?.snapshot.executionStatus,
                    "run never reached the expected execution status"
                  ).toBe("EXECUTING");
                  expect(ed?.completedWaitpoints).toContainEqual(
                    expect.objectContaining({
                      id: enabled ? derivedId : pgRow!.id,
                      output: '{"result":"ok"}',
                      outputType: "application/json",
                      outputIsError: false,
                    })
                  );
                },
                { timeout: 10_000, interval: 100 }
              );

              // Still no Postgres Waitpoint row for the child after the whole cycle.
              expect(
                await prisma.waitpoint.count({ where: { completedByTaskRunId: child.id } })
              ).toBe(enabled ? 0 : 1);
              expect(await prisma.taskRunWaitpoint.count({ where: { taskRunId: parent.id } })).toBe(
                0
              );
              expect((await store.readBlockState(parent.id)).pendingIds).toEqual([]);
            } finally {
              await engine.quit();
              await store.quit();

              await snapshotStore.quit();
            }
          }
        );
      }
    }

    containerTest(
      "a terminal child failure completes the store RUN waitpoint and resumes the parent",
      async ({ prisma, redisOptions }) => {
        const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
        const store = new WaitpointStoreCoordinator({ redisOptions });
        const engine = makeEngine(prisma, redisOptions, { store, snapshotStore });
        try {
          const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
          const orgId = env.organization.id;
          await setupBackgroundWorker(engine, env, ["parent-task", "child-task"]);

          const parent = await triggerRun(engine, env, prisma, {
            friendlyId: `run_${generateRunOpsId()}`,
            taskIdentifier: "parent-task",
          });
          await dequeueAndStart(engine, "c_parent_f");

          const child = await triggerRun(engine, env, prisma, {
            friendlyId: `run_${generateRunOpsId()}`,
            taskIdentifier: "child-task",
            parentTaskRunId: parent.id,
            resumeParentOnCompletion: true,
          });
          const derivedId = deriveWaitpointIdFromAnchor(child.id, "RUN")!;
          await vi.waitFor(
            async () => {
              const ed = await engine.getRunExecutionData({ runId: parent.id });
              expect(
                ed?.snapshot.executionStatus,
                "run never reached the expected execution status"
              ).toBe("EXECUTING_WITH_WAITPOINTS");
            },
            { timeout: 10_000, interval: 100 }
          );

          // Fail the child terminally (no retry). The failure completion site resolves the store id and
          // completes it with the error envelope.
          const childAttempt = await dequeueAndStart(engine, "c_child_f");
          await engine.completeRunAttempt({
            runId: child.id,
            snapshotId: childAttempt.snapshot.id,
            completion: {
              id: child.id,
              ok: false,
              error: { type: "INTERNAL_ERROR", code: "TASK_RUN_CRASHED", message: "boom" },
            },
          });

          const desc = await store.describeWaitpoint(derivedId);
          expect(desc.outcome === "exists" ? desc.status : undefined).toBe("COMPLETED");

          const blockId = (await store.readBlockState(parent.id)).blockId!;
          await store.deliverCompletion({
            runId: parent.id,
            blockId,
            waitpointId: derivedId,
            completion: {
              completedAt: new Date().toISOString(),
              outputType: "application/json",
              outputIsError: true,
              output: { inline: "{}" },
            },
          });
          await engine.waitpointSystem.continueRunIfUnblocked({
            runId: parent.id,
            organizationId: orgId,
          });

          await vi.waitFor(
            async () => {
              const ed = await engine.getRunExecutionData({ runId: parent.id });
              expect(
                ed?.snapshot.executionStatus,
                "run never reached the expected execution status"
              ).toBe("EXECUTING");
            },
            { timeout: 10_000, interval: 100 }
          );
          expect(await prisma.waitpoint.count({ where: { completedByTaskRunId: child.id } })).toBe(
            0
          );
        } finally {
          await engine.quit();
          await store.quit();

          await snapshotStore.quit();
        }
      }
    );

    containerTest(
      "deploy-dark: a legacy engine keeps the Postgres associated waitpoint and writes no wp:v1 keys",
      async ({ prisma, redisOptions }) => {
        const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
        const store = new WaitpointStoreCoordinator({ redisOptions });
        const engine = makeEngine(prisma, redisOptions, { snapshotStore, store, enabled: false });
        const probe = createRedisClient(redisOptions);
        try {
          await store.quit(); // A disabled organization must work with an unavailable waitpoint store.
          const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
          await setupBackgroundWorker(engine, env, ["parent-task", "child-task"]);

          const parent = await triggerRun(engine, env, prisma, {
            friendlyId: `run_${generateRunOpsId()}`,
            taskIdentifier: "parent-task",
          });
          await dequeueAndStart(engine, "c_parent_d");

          const child = await triggerRun(engine, env, prisma, {
            friendlyId: `run_${generateRunOpsId()}`,
            taskIdentifier: "child-task",
            parentTaskRunId: parent.id,
            resumeParentOnCompletion: true,
            idempotencyKey: "dark-shared-child",
            debounce: { key: "dark-debounce", delay: "30s" },
            delayUntil: new Date(Date.now() + 30_000),
          });

          // Legacy: a Postgres associated-waitpoint row exists for the child.
          const dbChild = await prisma.taskRun.findFirst({
            where: { id: child.id },
            include: { associatedWaitpoint: true },
          });
          expect(dbChild?.associatedWaitpoint).not.toBeNull();
          expect(dbChild?.associatedWaitpoint?.type).toBe("RUN");

          const { waitpoint: datetime } = await engine.createDateTimeWaitpoint({
            runId: parent.id,
            projectId: env.project.id,
            environmentId: env.id,
            organizationId: env.organization.id,
            completedAfter: new Date(Date.now() + 60_000),
          });
          expect(await prisma.waitpoint.findUnique({ where: { id: datetime.id } })).toMatchObject({
            type: "DATETIME",
            status: "PENDING",
          });

          // TRES and the waitpoint client are both wired, but the flag keeps creation in Postgres.
          expect(await probe.keys("wp:v1*")).toEqual([]);
        } finally {
          probe.disconnect();
          await engine.quit();
          await store.quit();

          await snapshotStore.quit();
        }
      }
    );
  });

  containerTest(
    "batch scheduling carries trusted org context whatever the flag, with an unavailable native store",
    async ({ prisma, redisOptions }) => {
      const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
      const store = new WaitpointStoreCoordinator({ redisOptions });
      await store.quit();
      const enabledOrganizations = new Set<string>();
      const engine = makeEngine(prisma, redisOptions, {
        store,
        snapshotStore,
        workerDisabled: true,
        isWaitpointStoreEnabled: (organizationId) => enabledOrganizations.has(organizationId),
      });
      try {
        const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        const controlOrg = await prisma.organization.create({
          data: { title: "Disabled batch control", slug: "disabled-batch-control" },
        });
        // Exercise the real enqueue seam and read the serialized worker data, not an input spy.
        for (const [label, organizationId] of [
          ["disabled", env.organization.id],
          ["control", controlOrg.id],
          ["old-no-org", undefined],
        ] as const) {
          const batchId = `batch-${label}`;
          await engine.tryCompleteBatch({ batchId, organizationId });
          await engine.scheduleExpireBatch({
            batchId,
            organizationId,
            availableAt: new Date(Date.now() + 60_000),
          });
          // Catches: a flag-off batch job losing the org its store-era batch drains under.
          expect((await engine["worker"].getJob(`tryCompleteBatch:${batchId}`))!.item).toEqual({
            batchId,
            organizationId,
          });
          expect((await engine["worker"].getJob(`expireBatch:${batchId}`))!.item).toEqual({
            batchId,
            organizationId,
          });
        }
        enabledOrganizations.add(env.organization.id);
        const batchId = "batch-enabled";
        await engine.tryCompleteBatch({ batchId, organizationId: env.organization.id });
        await engine.scheduleExpireBatch({
          batchId,
          organizationId: env.organization.id,
          availableAt: new Date(Date.now() + 60_000),
        });
        for (const job of ["tryCompleteBatch", "expireBatch"]) {
          expect((await engine["worker"].getJob(`${job}:${batchId}`))!.item).toEqual({
            batchId,
            organizationId: env.organization.id,
          });
        }
        // Enabling one org leaves a control org's job context unchanged.
        await engine.tryCompleteBatch({
          batchId: "batch-control-after",
          organizationId: controlOrg.id,
        });
        expect(
          (await engine["worker"].getJob("tryCompleteBatch:batch-control-after"))!.item
        ).toEqual({ batchId: "batch-control-after", organizationId: controlOrg.id });
      } finally {
        await engine.quit();
        await snapshotStore.quit();
      }
    }
  );

  describe("Store DATETIME waitpoint lifecycle (real RunEngine + MemoryDB)", () => {
    containerTest(
      "disabled creation and scheduled legacy completion carry the org with an unavailable native store",
      async ({ prisma, redisOptions }) => {
        const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
        const store = new WaitpointStoreCoordinator({ redisOptions });
        await store.quit();
        const engine = makeEngine(prisma, redisOptions, { store, snapshotStore, enabled: false });
        try {
          const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
          const timeout = new Date(Date.now() + 1000);
          const manual = await engine.createManualWaitpoint({
            projectId: env.project.id,
            environmentId: env.id,
            organizationId: env.organization.id,
            timeout,
          });
          const manualJob = await engine["worker"].getJob(`finishWaitpoint.${manual.waitpoint.id}`);
          // Timeout jobs always carry the org, so the resume they trigger reads the run marker by org.
          expect(manualJob!.item).toEqual({
            waitpointId: manual.waitpoint.id,
            organizationId: env.organization.id,
            error: expect.any(String),
          });
          const dateTime = await engine.createDateTimeWaitpoint({
            projectId: env.project.id,
            environmentId: env.id,
            organizationId: env.organization.id,
            completedAfter: timeout,
          });
          const dateJob = await engine["worker"].getJob(`finishWaitpoint.${dateTime.waitpoint.id}`);
          expect(dateJob!.item).toEqual({
            waitpointId: dateTime.waitpoint.id,
            organizationId: env.organization.id,
          });
          // Present org context on an old finish job must also remain on the legacy path.
          await engine["worker"].enqueue({
            id: `finish-off-org:${dateTime.waitpoint.id}`,
            job: "finishWaitpoint",
            payload: { waitpointId: dateTime.waitpoint.id, organizationId: env.organization.id },
          });
          await expect
            .poll(
              async () =>
                prisma.waitpoint.findMany({
                  where: { id: { in: [manual.waitpoint.id, dateTime.waitpoint.id] } },
                  orderBy: { type: "asc" },
                  select: { type: true, status: true, outputIsError: true },
                }),
              {
                timeout: 5000,
                interval: 20,
                message: "disabled legacy timeout jobs never completed",
              }
            )
            .toEqual([
              { type: "DATETIME", status: "COMPLETED", outputIsError: false },
              { type: "MANUAL", status: "COMPLETED", outputIsError: true },
            ]);
        } finally {
          await engine.quit();
          await snapshotStore.quit();
        }
      }
    );

    for (const dial of ["off", "dual-write", "redis-only"] as const) {
      for (const enabled of [false, true]) {
        containerTest(
          `DATETIME rollout is independent: TRES=${dial}, waitpoints=${enabled}`,
          async ({ prisma, redisOptions }) => {
            await prisma.$executeRawUnsafe(
              `ALTER TABLE "_completedWaitpoints" DROP CONSTRAINT IF EXISTS "_completedWaitpoints_B_fkey"`
            );
            const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
            const store = new WaitpointStoreCoordinator({ redisOptions });
            let enabledOrganization: string | undefined;
            const engine = makeEngine(prisma, redisOptions, {
              store,
              snapshotStore,
              resolveDial: () => dial,
              isWaitpointStoreEnabled: (organizationId) => organizationId === enabledOrganization,
            });
            try {
              const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
              const orgId = env.organization.id;
              await setupBackgroundWorker(engine, env, ["waiter-task"]);

              const run = await triggerRun(engine, env, prisma, {
                friendlyId:
                  dial === "off" ? RunId.generate().friendlyId : `run_${generateRunOpsId()}`,
                taskIdentifier: "waiter-task",
              });
              await dequeueAndStart(engine, "c_waiter");

              enabledOrganization = enabled ? orgId : undefined;
              if (enabled && dial === "off") {
                const controlOrganization = await prisma.organization.create({
                  data: { title: "Control", slug: "control-datetime" },
                });
                const controlProject = await prisma.project.create({
                  data: {
                    name: "Control",
                    slug: "control",
                    externalRef: "control-datetime",
                    organizationId: controlOrganization.id,
                    defaultWorkerGroupId: env.project.defaultWorkerGroupId,
                  },
                });
                const controlEnvironment = await prisma.runtimeEnvironment.create({
                  data: {
                    type: "PRODUCTION",
                    slug: "control",
                    projectId: controlProject.id,
                    organizationId: controlOrganization.id,
                    apiKey: "control-key",
                    pkApiKey: "control-pk",
                    shortcode: "control-datetime",
                  },
                  include: { project: true, organization: true, orgMember: true },
                });
                const controlRun = await triggerRun(engine, controlEnvironment, prisma, {
                  friendlyId: RunId.generate().friendlyId,
                  taskIdentifier: "waiter-task",
                });
                const control = await engine.createDateTimeWaitpoint({
                  runId: controlRun.id,
                  projectId: controlProject.id,
                  environmentId: controlEnvironment.id,
                  organizationId: controlOrganization.id,
                  completedAfter: new Date(Date.now() + 60_000),
                  idempotencyKey: "control-datetime",
                });
                expect(parseWaitpointId(control.waitpoint.id).format).toBe("legacy");
                expect(await prisma.waitpoint.count({ where: { id: control.waitpoint.id } })).toBe(
                  1
                );
                expect(await store.probeWaitpointPresence(control.waitpoint.id)).toBe("absent");
              }
              // Keep the scheduling window short while the block is installed.
              const completedAfter = new Date(Date.now() + 1000);
              const { waitpoint, isCached } = await engine.createDateTimeWaitpoint({
                runId: run.id,
                projectId: env.project.id,
                environmentId: env.id,
                organizationId: orgId,
                completedAfter,
                idempotencyKey: "independent-datetime",
              });

              expect(isCached).toBe(false);
              expect(parseWaitpointId(waitpoint.id).format).toBe(enabled ? "b32hexW" : "legacy");
              expect(await store.probeWaitpointPresence(waitpoint.id)).toBe(
                enabled ? "present" : "absent"
              );
              expect(await prisma.waitpoint.count({ where: { id: waitpoint.id } })).toBe(
                enabled ? 0 : 1
              );

              const blockOperation = enabled
                ? await engine.waitpointSystem.buildStoreBlockOperation({
                    runId: run.id,
                    waitpointId: waitpoint.id,
                    organizationId: orgId,
                  })
                : undefined;
              await engine.blockRunWithWaitpoint({
                runId: run.id,
                waitpoints: waitpoint.id,
                projectId: env.project.id,
                organizationId: orgId,

                blockOperation,
              });

              const blocked = await engine.getRunExecutionData({ runId: run.id });
              expect(blocked?.snapshot.executionStatus).toBe("EXECUTING_WITH_WAITPOINTS");

              // The real scheduled completion and fanout must resume this run.
              await vi.waitFor(
                async () => {
                  const ed = await engine.getRunExecutionData({ runId: run.id });
                  expect(
                    ed?.snapshot.executionStatus,
                    "run never reached the expected execution status"
                  ).toBe("EXECUTING");
                  expect(ed?.completedWaitpoints).toContainEqual(
                    expect.objectContaining({
                      id: waitpoint.id,
                      type: "DATETIME",
                      outputIsError: false,
                    })
                  );
                },
                { timeout: 10_000, interval: 100 }
              );
              const replay = await engine.createDateTimeWaitpoint({
                runId: run.id,
                projectId: env.project.id,
                environmentId: env.id,
                organizationId: orgId,
                completedAfter: new Date(Date.now() + 60_000),
                idempotencyKey: "independent-datetime",
              });
              expect(replay.isCached).toBe(true);
              expect(replay.waitpoint.id).toBe(waitpoint.id);
              expect(replay.waitpoint.completedAfter).toEqual(completedAfter);
              expect((await store.readBlockState(run.id)).pendingIds).toEqual([]);
              expect(await prisma.taskRunWaitpoint.count({ where: { taskRunId: run.id } })).toBe(0);
            } finally {
              await engine.quit();
              await store.quit();

              await snapshotStore.quit();
            }
          }
        );
      }
    }

    containerTest(
      "keyed DATETIME preserves cached identities, deadlines and expiry in its owning store",
      async ({ prisma, redisOptions }) => {
        const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
        const store = new WaitpointStoreCoordinator({ redisOptions });
        const engine = makeEngine(prisma, redisOptions, {
          store,
          snapshotStore,
          resolveDial: () => "off",
        });
        try {
          const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
          const orgId = env.organization.id;
          await setupBackgroundWorker(engine, env, ["waiter-task"]);
          const run = await triggerRun(engine, env, prisma, {
            friendlyId: RunId.generate().friendlyId,
            taskIdentifier: "waiter-task",
          });
          await dequeueAndStart(engine, "c_waiter_idem");

          const base = {
            runId: run.id,
            projectId: env.project.id,
            environmentId: env.id,
            organizationId: orgId,
            completedAfter: new Date(Date.now() + 60_000),
          };

          // A changed request deadline cannot replace the first winner's deadline.
          const first = await engine.createDateTimeWaitpoint({ ...base, idempotencyKey: "dt-1" });
          const second = await engine.createDateTimeWaitpoint({
            ...base,
            completedAfter: new Date(0),
            idempotencyKey: "dt-1",
          });
          expect(second.isCached).toBe(true);
          expect(second.waitpoint.id).toBe(first.waitpoint.id);
          expect(second.waitpoint.completedAfter).toEqual(base.completedAfter);
          expect(parseWaitpointId(first.waitpoint.id).format).toBe("b32hexW");
          expect(await prisma.waitpoint.count({ where: { id: first.waitpoint.id } })).toBe(0);
          expect(await store.probeWaitpointPresence(first.waitpoint.id)).toBe("present");
          const tokenReuse = await engine.waitpointSystem.createManualWaitpoint({
            environmentId: env.id,
            projectId: env.project.id,
            organizationId: orgId,
            idempotencyKey: "dt-1",
          });
          expect(tokenReuse).toMatchObject({
            isCached: true,
            waitpoint: { id: first.waitpoint.id, type: "DATETIME" },
          });
          const old = await prisma.waitpoint.create({
            data: {
              ...WaitpointId.generate(),
              type: "DATETIME",
              environmentId: env.id,
              projectId: env.project.id,
              idempotencyKey: "old-pg",
              userProvidedIdempotencyKey: true,
              completedAfter: base.completedAfter,
            },
          });
          expect(
            (await engine.createDateTimeWaitpoint({ ...base, idempotencyKey: "old-pg" })).waitpoint
              .id
          ).toBe(old.id);

          const expiredPg = await prisma.waitpoint.create({
            data: {
              ...WaitpointId.generate(),
              type: "DATETIME",
              environmentId: env.id,
              projectId: env.project.id,
              idempotencyKey: "expired-pg",
              userProvidedIdempotencyKey: true,
              idempotencyKeyExpiresAt: new Date(Date.now() - 1000),
              completedAfter: base.completedAfter,
            },
          });
          const migrated = await engine.createDateTimeWaitpoint({
            ...base,
            idempotencyKey: "expired-pg",
          });
          expect(parseWaitpointId(migrated.waitpoint.id).format).toBe("b32hexW");
          const retired = await prisma.waitpoint.findUniqueOrThrow({ where: { id: expiredPg.id } });
          expect(retired.inactiveIdempotencyKey).toBe("expired-pg");
          expect(retired.idempotencyKey).not.toBe("expired-pg");
          expect(retired.completedAfter).toEqual(expiredPg.completedAfter);

          // Strict expiry still mints a fresh waitpoint once the key has expired.
          const expired = await engine.createDateTimeWaitpoint({
            ...base,
            idempotencyKey: "dt-exp",
            idempotencyKeyExpiresAt: new Date(Date.now() - 1000),
          });
          const afterExpiry = await engine.createDateTimeWaitpoint({
            ...base,
            idempotencyKey: "dt-exp",
          });
          expect(afterExpiry.waitpoint.id).not.toBe(expired.waitpoint.id);
          expect(afterExpiry.isCached).toBe(false);
        } finally {
          await engine.quit();
          await store.quit();

          await snapshotStore.quit();
        }
      }
    );
  });

  describe("a waiting parent's read of a completed child's output", () => {
    type Env = Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>;
    type Child = { id: string; waitpointId: string };
    type Variant = "continued" | "restored" | "started";
    const dials = ["off", "dual-write", "redis-only"] as const;
    const retryError = {
      type: "BUILT_IN_ERROR" as const,
      name: "UserError",
      message: "This is a user error",
      stackTrace: "Error: This is a user error\n    at <anonymous>:1:1",
    };

    // The production MemoryDB-cycle resolver, with pass-through spies on the child-output reads
    // (findRunsByIds of `output`), the waitpoint-store reads and the parent resumes.
    async function outputReads(
      prisma: PrismaClient,
      redisOptions: RedisOptions,
      dial: SnapshotStoreDial,
      isWaitpointStoreEnabled: () => boolean = () => true,
      shape: "v1" | "v3" = "v1"
    ) {
      const mint = () =>
        shape === "v3"
          ? `run_${generateRunOpsIdV2(MEMORYDB_SHARD_KEY)}`
          : `run_${generateRunOpsId()}`;
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "_completedWaitpoints" DROP CONSTRAINT IF EXISTS "_completedWaitpoints_B_fkey"`
      );
      const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
      const store = new WaitpointStoreCoordinator({ redisOptions });
      const delegate = new PostgresRunStore({ prisma, readOnlyPrisma: prisma });
      const runStore = new TaskRunExecutionSnapshotStore(delegate, {
        store: snapshotStore,
        mode: "redis-only",
        resolveDial: () => dial,
        residencyResolver: new SnapshotResidencyResolver({ store: snapshotStore }),
        resolveCompletedWaitpointsWithContext: createStoreRunCompletedWaitpointResolver(
          delegate,
          prisma,
          isWaitpointStoreEnabled
        ),
        logicalRunStoreRoute: "logical:1",
      });
      const engine = makeEngine(prisma, redisOptions, {
        store,
        snapshotStore,
        runStore,
        isWaitpointStoreEnabled,
      });
      const runReads = vi.spyOn(delegate, "findRunsByIds");
      const storeReads = vi.spyOn(store, "readCompletedRecords");
      const resume = engine.waitpointSystem.continueRunIfUnblocked.bind(engine.waitpointSystem);
      let resumesRunning = 0;
      let lastResumeAt = 0;
      vi.spyOn(engine.waitpointSystem, "continueRunIfUnblocked").mockImplementation(
        async (args) => {
          resumesRunning++;
          lastResumeAt = Date.now();
          try {
            return await resume(args);
          } finally {
            resumesRunning--;
            lastResumeAt = Date.now();
          }
        }
      );

      // Head reads that resolve no completed waitpoints, so waiting adds no counted read.
      async function head(runId: string) {
        if (dial === "redis-only") {
          const read = (await snapshotStore.getLatest(runId))!;
          return { id: read.id, executionStatus: String(read.entry.executionStatus) };
        }
        return (await prisma.taskRunExecutionSnapshot.findFirst({
          where: { runId, isValid: true },
          orderBy: { createdAt: "desc" },
        }))!;
      }

      // A phase ends once its call has returned and no counted read has arrived for 500 ms; the
      // resume also waits for the parent's head and for every continueRunIfUnblocked to go quiet.
      async function phase<T>(
        child: Child,
        call: () => Promise<T>,
        resumed?: { runId: string; status: string }
      ) {
        const r0 = runReads.mock.calls.length;
        const s0 = storeReads.mock.calls.length;
        const result = await call();
        let seen = -1;
        let quietSince = Date.now();
        await vi.waitFor(
          async () => {
            const n = runReads.mock.calls.length + storeReads.mock.calls.length;
            if (n !== seen || (resumed && resumesRunning > 0)) {
              seen = n;
              quietSince = Date.now();
            }
            if (resumed) {
              expect((await head(resumed.runId)).executionStatus).toBe(resumed.status);
            }
            const busyUntil = Math.max(quietSince, resumed ? lastResumeAt : 0) + 500;
            expect(Date.now(), "phase never went quiet").toBeGreaterThanOrEqual(busyUntil);
          },
          { timeout: 30_000, interval: 50 }
        );
        const childReads = runReads.mock.calls
          .slice(r0)
          .filter(
            ([ids, args]) =>
              ids.includes(child.id) && JSON.stringify(args) === '{"select":{"output":true}}'
          ).length;
        const waitpointReads = storeReads.mock.calls
          .slice(s0)
          .filter(([ids]) => ids.includes(child.waitpointId)).length;
        return { result, reads: [childReads, waitpointReads] };
      }

      // A started parent waiting on a new child; `restored` and `started` parents are checkpointed.
      async function waitingParent(env: Env, variant: Variant, label: string) {
        const parent = await triggerRun(engine, env, prisma, {
          friendlyId: mint(),
          taskIdentifier: "parent-task",
        });
        await dequeueAndStart(engine, `${label}_parent`);
        const run = await triggerRun(engine, env, prisma, {
          friendlyId: mint(),
          taskIdentifier: "child-task",
          parentTaskRunId: parent.id,
          resumeParentOnCompletion: true,
        });
        const child = { id: run.id, waitpointId: deriveRunWaitpointId(run.id)! };
        await vi.waitFor(
          async () =>
            expect((await head(parent.id)).executionStatus).toBe("EXECUTING_WITH_WAITPOINTS"),
          { timeout: 10_000, interval: 100 }
        );
        if (variant !== "continued") {
          const checkpoint = await engine.createCheckpoint({
            runId: parent.id,
            snapshotId: (await head(parent.id)).id,
            checkpoint: {
              type: "DOCKER",
              reason: "TEST_CHECKPOINT",
              location: `${label}-location`,
              imageRef: `${label}-image`,
            },
          });
          expect(checkpoint.ok).toBe(true);
        }
        const waiting = await head(parent.id);
        const childAttempt = await dequeueAndStart(engine, `${label}_child`);
        return { parent, child, waiting, childAttempt };
      }

      async function dequeueParent(parentId: string, consumerId: string) {
        return vi.waitFor(
          async () => {
            const messages = await engine.dequeueFromWorkerQueue({
              consumerId,
              workerQueue: "main",
              blockingPopTimeoutSeconds: 1,
            });
            expect(messages.map((m) => m.run.id)).toEqual([parentId]);
            return messages[0]!;
          },
          { timeout: 10_000, interval: 100 }
        );
      }

      function childEntries(list: CompletedWaitpoint[] | undefined, child: Child) {
        return (list ?? []).filter((w) => w.id === child.waitpointId);
      }

      function expectChildOutput(
        list: CompletedWaitpoint[] | undefined,
        child: Child,
        output: string
      ) {
        expect(childEntries(list, child)).toMatchObject([
          { completedByTaskRun: { id: child.id }, output },
        ]);
      }

      // Runs one item-2 variant and returns its read table: [child-output reads, waitpoint-store reads]
      // per phase, and for the resume whether it made any of each.
      async function variant(env: Env, name: Variant) {
        const { parent, child, waiting, childAttempt } = await waitingParent(env, name, name);
        const table: Record<string, unknown> = {};
        const resumed = await phase(
          child,
          () =>
            engine.completeRunAttempt({
              runId: child.id,
              snapshotId: childAttempt.snapshot.id,
              completion: {
                id: child.id,
                ok: true,
                output: '{"v":1}',
                outputType: "application/json",
              },
            }),
          { runId: parent.id, status: name === "continued" ? "EXECUTING" : "QUEUED" }
        );
        table.resume = resumed.reads.map((n) => n > 0);
        if (name !== "continued") {
          const dequeued = await phase(child, () => dequeueParent(parent.id, `${name}_restore`));
          const dequeuedEntries = childEntries(dequeued.result.completedWaitpoints, child);
          expect(dequeuedEntries).toMatchObject([{ completedByTaskRun: { id: child.id } }]);
          expect(dequeuedEntries[0]).not.toHaveProperty("output");
          table.dequeue = dequeued.reads;
          const snapshotId = dequeued.result.snapshot.id;
          const started = await phase(child, () =>
            name === "restored"
              ? engine.continueRunExecution({ runId: parent.id, snapshotId })
              : engine.startRunAttempt({ runId: parent.id, snapshotId })
          );
          table[name === "restored" ? "continue" : "start"] = started.reads;
        }
        const latest = await phase(child, () => engine.getRunExecutionData({ runId: parent.id }));
        expectChildOutput(latest.result?.completedWaitpoints, child, '{"v":1}');
        table.latest = latest.reads;
        const snapshotId = latest.result!.snapshot.id;
        const first = await phase(child, () =>
          engine.heartbeatRun({ runId: parent.id, snapshotId })
        );
        const second = await phase(child, () =>
          engine.heartbeatRun({ runId: parent.id, snapshotId })
        );
        // A heartbeat loads no completed waitpoints on any residency, so it reads no child output.
        expect(first.reads).toEqual([0, 0]);
        expect(second.reads).toEqual(first.reads);
        table.heartbeat = [first.reads, second.reads];
        const since = await phase(child, () =>
          engine.getSnapshotsSince({
            runId: parent.id,
            snapshotId: waiting.id,
            environmentId: env.id,
          })
        );
        expectChildOutput(since.result?.at(-1)?.completedWaitpoints, child, '{"v":1}');
        table.since = since.reads;
        await prisma.taskRun.update({
          where: { id: child.id },
          data: { output: '{"changed":true}' },
        });
        const changed = await phase(child, () => engine.getRunExecutionData({ runId: parent.id }));
        expectChildOutput(
          changed.result?.completedWaitpoints,
          child,
          shape === "v3" ? '{"v":1}' : '{"changed":true}'
        );
        expect(
          (await store.readCompletedRecords([child.waitpointId])).get(child.waitpointId)?.completion
            ?.output
        ).toEqual({ inline: '{"v":1}' });
        table.changed = changed.reads;
        let ending: { reads: number[] };
        if (name === "restored") {
          const manual = await engine.createManualWaitpoint({
            runId: parent.id,
            environmentId: env.id,
            projectId: env.project.id,
            organizationId: env.organization.id,
          });
          const blockOperation = await engine.waitpointSystem.buildStoreBlockOperation({
            runId: parent.id,
            waitpointId: manual.waitpoint.id,
            organizationId: env.organization.id,
          });
          ending = await phase(child, async () => {
            const blocked = await engine.blockRunWithWaitpoint({
              runId: parent.id,
              waitpoints: manual.waitpoint.id,
              projectId: env.project.id,
              organizationId: env.organization.id,
              blockOperation,
            });
            expect(blocked.executionStatus).toBe("EXECUTING_WITH_WAITPOINTS");
          });
        } else {
          ending = await phase(child, async () => {
            const done = await engine.completeRunAttempt({
              runId: parent.id,
              snapshotId: changed.result!.snapshot.id,
              completion:
                name === "continued"
                  ? { id: parent.id, ok: true, output: "{}", outputType: "application/json" }
                  : {
                      id: parent.id,
                      ok: false,
                      error: retryError,
                      retry: { timestamp: Date.now(), delay: 0 },
                    },
            });
            expect(done.attemptStatus).toBe(
              name === "continued" ? "RUN_FINISHED" : "RETRY_IMMEDIATELY"
            );
          });
        }
        table.ending = ending.reads;
        const after = await phase(child, () => engine.getRunExecutionData({ runId: parent.id }));
        expect(after.result?.completedWaitpoints).toEqual([]);
        expect(after.reads[0]).toBe(0);
        table.after = after.reads;
        return table;
      }

      return {
        engine,
        store,
        snapshotStore,
        phase,
        head,
        waitingParent,
        childEntries,
        variant,
        quit: async () => {
          await engine.quit();
          await store.quit();
          await snapshotStore.quit();
        },
      };
    }

    for (const dial of dials) {
      // Catches: a cached or once-only child output read, a read from the stale waitpoint copy, or
      // child reads that outlive the parent's next wait, retry or end.
      containerTest(
        `each read of a ${dial} parent's latest snapshot reads the child's run record until its next wait, retry or end`,
        async ({ prisma, redisOptions }) => {
          const h = await outputReads(prisma, redisOptions, dial);
          try {
            const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
            await setupBackgroundWorker(h.engine, env, ["parent-task", "child-task"]);
            const recorded = dial === "redis-only" ? cycleReads : hydratedReads;
            expect(await h.variant(env, "continued")).toEqual(recorded.continued);
            expect(await h.variant(env, "restored")).toEqual(recorded.restored);
            expect(await h.variant(env, "started")).toEqual(recorded.started);
          } finally {
            await h.quit();
          }
        }
      );
    }

    for (const dial of dials) {
      // Catches: any read of a parent's latest snapshot that takes a MemoryDB child's output from its run record.
      containerTest(
        `each read of a ${dial} parent's latest snapshot takes a MemoryDB child's output from its completed waitpoint`,
        async ({ prisma, redisOptions }) => {
          const h = await outputReads(prisma, redisOptions, dial, undefined, "v3");
          try {
            const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
            await setupBackgroundWorker(h.engine, env, ["parent-task", "child-task"]);
            const recorded = dial === "redis-only" ? memoryDbCycleReads : memoryDbHydratedReads;
            expect(await h.variant(env, "continued")).toEqual(recorded.continued);
            expect(await h.variant(env, "restored")).toEqual(recorded.restored);
            expect(await h.variant(env, "started")).toEqual(recorded.started);
          } finally {
            await h.quit();
          }
        }
      );
    }

    for (const [dial, shape] of dials.flatMap(
      (d) =>
        [
          [d, "v1"],
          [d, "v3"],
        ] as const
    )) {
      // Catches: a waitpoint record or parent receipt that drops, coerces or copies the child's
      // output differently from its run record (null, empty, inline or offloaded).
      containerTest(
        `the waitpoint store holds the run record's output string for each output form, ${dial} parent${shape === "v3" ? ", MemoryDB child" : ""}`,
        async ({ prisma, redisOptions }) => {
          const h = await outputReads(prisma, redisOptions, dial, undefined, shape);
          const raw = createRedisClient(redisOptions);
          try {
            const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
            await setupBackgroundWorker(h.engine, env, ["parent-task", "child-task"]);
            const observed: Record<string, unknown> = {};
            const childReads: Record<string, number> = {};
            for (const form of ["null", "empty", "inline", "offloaded"] as const) {
              const { parent, child, childAttempt } = await h.waitingParent(
                env,
                "continued",
                `form_${form}`
              );
              const { friendlyId } = await prisma.taskRun.findUniqueOrThrow({
                where: { id: child.id },
              });
              const sent = {
                null: { outputType: "application/json" },
                empty: { output: "", outputType: "text/plain" },
                inline: { output: '{"form":"inline"}', outputType: "application/json" },
                offloaded: {
                  output: `packets/${friendlyId}/output.json`,
                  outputType: "application/store",
                },
              }[form];
              await h.engine.completeRunAttempt({
                runId: child.id,
                snapshotId: childAttempt.snapshot.id,
                completion: { id: child.id, ok: true, ...sent },
              });
              await vi.waitFor(
                async () => expect((await h.head(parent.id)).executionStatus).toBe("EXECUTING"),
                { timeout: 10_000, interval: 100 }
              );
              const row = await prisma.taskRun.findUniqueOrThrow({
                where: { id: child.id },
                select: { output: true, outputType: true },
              });
              const record = (await h.store.readCompletedRecords([child.waitpointId])).get(
                child.waitpointId
              )!.completion!;
              if (form === "null") {
                expect(row.output).toBeNull();
                expect(record.output).toBeNull();
              } else {
                expect(row).toEqual(sent);
                expect(record.output).toEqual({ inline: row.output });
                expect(record.output && "inline" in record.output && record.output.inline).toBe(
                  row.output
                );
              }
              const receipt = JSON.parse(
                (await raw.hget(runResultKey(parent.id), child.waitpointId))!
              );
              expect([receipt.output, receipt.outputType]).toEqual([
                record.output,
                record.outputType,
              ]);
              const latest = await h.phase(child, () =>
                h.engine.getRunExecutionData({ runId: parent.id })
              );
              childReads[form] = latest.reads[0]!;
              const [entry] = h.childEntries(latest.result?.completedWaitpoints, child);
              if (form !== "null") {
                expect(entry).toMatchObject({ output: row.output, outputType: row.outputType });
              }
              observed[form] = {
                row: row.outputType,
                record: record.outputType,
                latest: [entry?.output?.replace(friendlyId, "<child>"), entry?.outputType],
              };
            }
            expect(observed).toEqual({
              null: {
                row: "application/json",
                record: "application/json",
                latest: [undefined, "application/json"],
              },
              empty: { row: "text/plain", record: "text/plain", latest: ["", "text/plain"] },
              inline: {
                row: "application/json",
                record: "application/json",
                latest: ['{"form":"inline"}', "application/json"],
              },
              offloaded: {
                row: "application/store",
                record: "application/store",
                latest: ["packets/<child>/output.json", "application/store"],
              },
            });
            if (shape === "v3") {
              expect(childReads).toEqual({ null: 0, empty: 0, inline: 0, offloaded: 0 });
            }
          } finally {
            raw.disconnect();
            await h.quit();
          }
        }
      );
    }

    // Catches: a child success that strands its store waitpoint, or drops its empty output, because
    // the waitpoint store flag was off at the success.
    containerTest(
      "with the waitpoint store flag off at a child's success, an empty output still completes its store waitpoint and resumes the parent",
      async ({ prisma, redisOptions }) => {
        let enabled = true;
        const h = await outputReads(prisma, redisOptions, "redis-only", () => enabled);
        const complete = vi.spyOn(h.store, "complete");
        try {
          const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
          await setupBackgroundWorker(h.engine, env, ["parent-task", "child-task"]);
          const { parent, child, childAttempt } = await h.waitingParent(
            env,
            "continued",
            "flag_off"
          );
          enabled = false;
          await h.engine.completeRunAttempt({
            runId: child.id,
            snapshotId: childAttempt.snapshot.id,
            completion: { id: child.id, ok: true, output: "", outputType: "text/plain" },
          });
          await vi.waitFor(
            async () => expect((await h.head(parent.id)).executionStatus).toBe("EXECUTING"),
            { timeout: 10_000, interval: 100 }
          );
          const described = await h.store.describeWaitpoint(child.waitpointId);
          expect({
            output: (await prisma.taskRun.findUniqueOrThrow({ where: { id: child.id } })).output,
            completeCalled: complete.mock.calls.some(
              ([args]) => args.waitpointId === child.waitpointId
            ),
            described: [described.outcome, described.outcome === "exists" && described.status],
            completion:
              (await h.store.readCompletedRecords([child.waitpointId])).get(child.waitpointId)
                ?.completion ?? null,
          }).toEqual({
            output: "",
            completeCalled: true,
            described: ["exists", "COMPLETED"],
            completion: {
              completedAt: expect.any(String),
              output: { inline: "" },
              outputIsError: false,
              outputType: "text/plain",
            },
          });
        } finally {
          await h.quit();
        }
      }
    );

    // Catches: a run id shape whose own waitpoint id is not derived, or does not read missing,
    // pending and completed as its child is triggered and succeeds.
    containerTest(
      "a run's own waitpoint is derived from its id and reads missing, pending, then completed",
      async ({ prisma, redisOptions }) => {
        const h = await outputReads(prisma, redisOptions, "off");
        try {
          const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
          await setupBackgroundWorker(h.engine, env, ["parent-task", "child-task"]);
          const shapes = {
            cuid: () => RunId.generate().friendlyId,
            old: () => generateFriendlyId("run"),
            v1: () => `run_${generateRunOpsId()}`,
            v2: () => `run_${generateRunOpsIdV2("a")}`,
            v3: () => `run_${generateRunOpsIdV2(MEMORYDB_SHARD_KEY)}`,
          };
          const describe = async (id: string) => {
            const d = await h.store.describeWaitpoint(id);
            return d.outcome === "exists" ? [d.outcome, d.status] : [d.outcome];
          };
          const succeed = async (runId: string, label: string) => {
            const attempt = await dequeueAndStart(h.engine, label);
            expect(attempt.run.id).toBe(runId);
            await h.engine.completeRunAttempt({
              runId,
              snapshotId: attempt.snapshot.id,
              completion: { id: runId, ok: true, output: "{}", outputType: "application/json" },
            });
          };
          const family = async (shape: keyof typeof shapes) => {
            const parent = await triggerRun(h.engine, env, prisma, {
              friendlyId: shapes[shape](),
              taskIdentifier: "parent-task",
            });
            await dequeueAndStart(h.engine, `own_${shape}_parent`);
            const friendlyId = shapes[shape]();
            const childId = RunId.fromFriendlyId(friendlyId);
            const waitpointId = deriveRunWaitpointId(childId);
            const trigger = () =>
              triggerRun(h.engine, env, prisma, {
                friendlyId,
                taskIdentifier: "child-task",
                parentTaskRunId: parent.id,
                resumeParentOnCompletion: true,
              });
            return { parent, childId, waitpointId, trigger };
          };
          for (const shape of ["cuid", "v1", "v2", "v3"] as const) {
            const { parent, childId, waitpointId, trigger } = await family(shape);
            expect(waitpointId).toEqual(expect.any(String));
            expect(await describe(waitpointId!)).toEqual(["missing"]);
            await trigger();
            expect((await h.store.readBlockState(parent.id)).pendingIds).toEqual([waitpointId]);
            expect(await describe(waitpointId!)).toEqual(["exists", "PENDING"]);
            await succeed(childId, `own_${shape}_child`);
            expect(await describe(waitpointId!)).toEqual(["exists", "COMPLETED"]);
          }
          const old = await family("old");
          expect(old.waitpointId).toBeUndefined();
          await old.trigger();
          const pgWaitpoint = () =>
            prisma.waitpoint.findFirst({
              where: { completedByTaskRunId: old.childId },
              select: { type: true, status: true },
            });
          const triggered = await pgWaitpoint();
          await succeed(old.childId, "own_old_child");
          expect([triggered, await pgWaitpoint()]).toEqual([
            { type: "RUN", status: "PENDING" },
            { type: "RUN", status: "COMPLETED" },
          ]);
          const lone = await triggerRun(h.engine, env, prisma, {
            friendlyId: shapes.v1(),
            taskIdentifier: "child-task",
          });
          await succeed(lone.id, "own_lone");
          expect(await describe(deriveRunWaitpointId(lone.id)!)).toEqual(["missing"]);
        } finally {
          await h.quit();
        }
      }
    );
  });
});

// [child-output reads, waitpoint-store reads] per phase; the resume as booleans. A heartbeat loads
// no completed waitpoints on any residency, so its rows are [0, 0].
// A Postgres-hydrating parent (off, dual-write) reads the waitpoint store at every read point too.
// Completing the child does not read its waitpoint back, so the resume reads the store only when
// the parent's cycle is in MemoryDB.
const hydratedReads = {
  continued: {
    resume: [false, false],
    latest: [1, 1],
    heartbeat: [
      [0, 0],
      [0, 0],
    ],
    since: [1, 1],
    changed: [1, 1],
    ending: [0, 0],
    after: [0, 0],
  },
  restored: {
    resume: [false, false],
    dequeue: [1, 1],
    continue: [1, 1],
    latest: [1, 1],
    heartbeat: [
      [0, 0],
      [0, 0],
    ],
    since: [1, 1],
    changed: [1, 1],
    ending: [0, 0],
    after: [0, 0],
  },
  started: {
    resume: [false, false],
    dequeue: [1, 1],
    start: [1, 1],
    latest: [1, 1],
    heartbeat: [
      [0, 0],
      [0, 0],
    ],
    since: [1, 1],
    changed: [1, 1],
    ending: [0, 0],
    after: [0, 0],
  },
};
// A MemoryDB-cycle parent (redis-only) reads its records from the cycle, not the waitpoint store.
// Its heartbeat, block and completion do not resolve the cycle, so they read no child output.
const cycleReads = {
  continued: {
    resume: [false, true],
    latest: [1, 0],
    heartbeat: [
      [0, 0],
      [0, 0],
    ],
    since: [1, 0],
    changed: [1, 0],
    ending: [0, 0],
    after: [0, 0],
  },
  restored: {
    resume: [false, true],
    dequeue: [1, 0],
    continue: [1, 0],
    latest: [1, 0],
    heartbeat: [
      [0, 0],
      [0, 0],
    ],
    since: [1, 0],
    changed: [1, 0],
    ending: [0, 0],
    after: [0, 0],
  },
  started: {
    resume: [false, true],
    dequeue: [1, 0],
    start: [1, 0],
    latest: [1, 0],
    heartbeat: [
      [0, 0],
      [0, 0],
    ],
    since: [1, 0],
    changed: [1, 0],
    ending: [0, 0],
    after: [0, 0],
  },
};

// A MemoryDB child (generation 3) keeps its output on its completed waitpoint: no phase reads the
// child's run record. A Postgres-hydrating parent still reads the waitpoint store at each read point.
const memoryDbHydratedReads = {
  continued: {
    resume: [false, false],
    latest: [0, 1],
    heartbeat: [
      [0, 0],
      [0, 0],
    ],
    since: [0, 1],
    changed: [0, 1],
    ending: [0, 0],
    after: [0, 0],
  },
  restored: {
    resume: [false, false],
    dequeue: [0, 1],
    continue: [0, 1],
    latest: [0, 1],
    heartbeat: [
      [0, 0],
      [0, 0],
    ],
    since: [0, 1],
    changed: [0, 1],
    ending: [0, 0],
    after: [0, 0],
  },
  started: {
    resume: [false, false],
    dequeue: [0, 1],
    start: [0, 1],
    latest: [0, 1],
    heartbeat: [
      [0, 0],
      [0, 0],
    ],
    since: [0, 1],
    changed: [0, 1],
    ending: [0, 0],
    after: [0, 0],
  },
};
// A MemoryDB-cycle parent of a MemoryDB child makes neither read after the resume.
const memoryDbCycleReads = {
  continued: {
    resume: [false, true],
    latest: [0, 0],
    heartbeat: [
      [0, 0],
      [0, 0],
    ],
    since: [0, 0],
    changed: [0, 0],
    ending: [0, 0],
    after: [0, 0],
  },
  restored: {
    resume: [false, true],
    dequeue: [0, 0],
    continue: [0, 0],
    latest: [0, 0],
    heartbeat: [
      [0, 0],
      [0, 0],
    ],
    since: [0, 0],
    changed: [0, 0],
    ending: [0, 0],
    after: [0, 0],
  },
  started: {
    resume: [false, true],
    dequeue: [0, 0],
    start: [0, 0],
    latest: [0, 0],
    heartbeat: [
      [0, 0],
      [0, 0],
    ],
    since: [0, 0],
    changed: [0, 0],
    ending: [0, 0],
    after: [0, 0],
  },
};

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
  "a MemoryDB root run waiting on Postgres-held waitpoints (real RunEngine)",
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

    const EDGE_WRITE =
      /(INSERT INTO|DELETE FROM)\s+("public"\.)?"(TaskRunWaitpoint|_WaitpointRunConnections)"/;

    // The engine on a routing store with the active run store under the MemoryDB key and an open
    // gate. Its Postgres stores and the engine use a client whose statements are logged; every
    // refusal of the active run store is recorded.
    function memoryDbEngine(
      prisma: PrismaClient,
      url: string,
      redisOptions: RedisOptions,
      isCapabilityReady?: () => boolean
    ) {
      const logged = new PrismaClient({
        datasources: { db: { url } },
        log: [{ emit: "event", level: "query" }],
      });
      const queries: Array<{ query: string; params: string }> = [];
      logged.$on("query", ({ query, params }) => queries.push({ query, params }));
      const refusals: string[] = [];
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
              return result instanceof Promise ? result.catch(record) : result;
            } catch (error) {
              return record(error);
            }
          };
        },
      });
      routing = new RoutingRunStore({
        new: new PostgresRunStore({ prisma: logged, readOnlyPrisma: logged }),
        legacy: new PostgresRunStore({ prisma: logged, readOnlyPrisma: logged }),
        shards: [{ key: MEMORYDB_SHARD_KEY, store: watched as unknown as ActiveRunStore }],
        memoryDbGate: {
          bornHere: () => false,
          organizationOpens: async () => true,
          archiveFlagsOn: async () => false,
        },
      });
      const store = new WaitpointStoreCoordinator({ redisOptions });
      const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
      const engine = makeEngine(logged, redisOptions, {
        store,
        enabled: true,
        snapshotStore,
        runStore: routing,
        isCapabilityReady,
      });
      const quit = async () => {
        await engine.quit();
        await store.quit();
        await snapshotStore.quit();
        await logged.$disconnect();
      };
      return { engine, routing, logged, queries, refusals, quit, prisma };
    }

    type Harness = ReturnType<typeof memoryDbEngine>;

    // Blocks a started generation 3 root on the waitpoint, completes it with an output, and checks
    // the run resumes with it while no edge of the run reaches Postgres.
    async function blockCompleteAndResume(
      h: Harness,
      env: Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>,
      waitpointId: string,
      complete: (output: string) => Promise<unknown>
    ) {
      const runId = generation3RunId();
      const run = await triggerRun(h.engine, env, h.prisma, {
        friendlyId: `run_${runId}`,
        taskIdentifier: "root-task",
      });
      expect(run.id).toBe(runId);
      const started = await dequeueAndStart(h.engine, `consumer_${runId}`);
      expect(started.run.id).toBe(runId);
      const blocked = await h.engine.blockRunWithWaitpoint({
        runId,
        waitpoints: waitpointId,
        projectId: env.projectId,
        organizationId: env.organizationId,
      });
      expect(blocked.executionStatus).toBe("EXECUTING_WITH_WAITPOINTS");
      const value = JSON.stringify({ resumedWith: waitpointId });
      await complete(value);

      await vi.waitFor(
        async () => {
          const resumed = await h.engine.getRunExecutionData({ runId });
          expect(resumed?.snapshot.executionStatus, "the run never resumed").toBe("EXECUTING");
          const resumedWith = resumed?.completedWaitpoints.find((w) => w.id === waitpointId);
          expect([resumedWith?.output, resumedWith?.outputIsError]).toEqual([value, false]);
        },
        { timeout: 15_000, interval: 100 }
      );
      expect(h.refusals, `the store refused: ${h.refusals.join(", ")}`).toEqual([]);
      // The log is live: the waitpoint's own row is read and written through the logged client.
      expect(h.queries.some(({ query }) => query.includes('"Waitpoint"'))).toBe(true);
      // No edge write names the run (the Postgres run's own edges are its own).
      expect(
        h.queries.filter(({ query, params }) => EDGE_WRITE.test(query) && params.includes(runId))
      ).toEqual([]);
      expect(await h.prisma.taskRunWaitpoint.count({ where: { taskRunId: runId } })).toBe(0);
      expect(await h.prisma.taskRun.findUnique({ where: { id: runId } })).toBeNull();
    }

    // Catches: a MemoryDB run blocked on a token made in Postgres before enrolment that never
    // resumes with the token's output, an edge of it written to Postgres, or a store refusal.
    containerTest(
      "resumes with the output of a Postgres token made before enrolment",
      async ({ prisma, postgresContainer, redisOptions }) => {
        let ready = false;
        const h = memoryDbEngine(
          prisma,
          postgresContainer.getConnectionUri(),
          redisOptions,
          () => ready
        );
        try {
          const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
          await setupBackgroundWorker(h.engine, env, ["root-task"]);
          const token = (
            await h.engine.createManualWaitpoint({
              environmentId: env.id,
              projectId: env.projectId,
            })
          ).waitpoint;
          expect(await prisma.waitpoint.count({ where: { id: token.id } })).toBe(1);
          ready = true;

          await blockCompleteAndResume(h, env, token.id, (value) =>
            h.engine.completeWaitpoint({ id: token.id, output: { value, isError: false } })
          );
        } finally {
          await h.quit();
        }
      }
    );

    // Catches: a MemoryDB run blocked on a Postgres run's run waitpoint that never resumes with
    // that run's output, an edge of it written to Postgres, or a store refusal.
    containerTest(
      "resumes with the output of a Postgres run's run waitpoint",
      async ({ prisma, postgresContainer, redisOptions }) => {
        const h = memoryDbEngine(prisma, postgresContainer.getConnectionUri(), redisOptions);
        try {
          const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
          await setupBackgroundWorker(h.engine, env, ["root-task"]);
          const postgresRun = await triggerRun(h.engine, env, prisma, {
            friendlyId: `run_${generateRunOpsId()}`,
            taskIdentifier: "root-task",
          });
          const postgresAttempt = await dequeueAndStart(h.engine, "postgres_run");
          expect(postgresAttempt.run.id).toBe(postgresRun.id);
          const legacy = new LegacyPostgresWaitpointCoordinator({
            runStore: () => h.routing,
            prisma: h.logged,
            logger: new Logger("storeWaitpointLifecycleRouting.test", "error"),
          });
          const runWaitpoint = await legacy.createAssociatedWaitpoint({
            runId: postgresRun.id,
            data: legacy.mintAssociatedWaitpointData({
              projectId: env.projectId,
              environmentId: env.id,
              anchorRunId: postgresRun.id,
            }),
          });
          expect(await prisma.waitpoint.count({ where: { id: runWaitpoint.id } })).toBe(1);

          // A run waitpoint completes when its run does, with the run's output: a waiting run
          // born in MemoryDB reads that output from the run, as any run with snapshots there does.
          await blockCompleteAndResume(h, env, runWaitpoint.id, (output) =>
            h.engine.completeRunAttempt({
              runId: postgresRun.id,
              snapshotId: postgresAttempt.snapshot.id,
              completion: {
                id: postgresRun.id,
                ok: true,
                output,
                outputType: "application/json",
              },
            })
          );
          expect(
            (await prisma.waitpoint.findUnique({ where: { id: runWaitpoint.id } }))?.status
          ).toBe("COMPLETED");
          // Its successful completion deletes no edges, as with the store off. A delete of the
          // Postgres run's edges shows the edge filter sees bound ids.
          const namesPostgresRun = () =>
            h.queries.some(
              ({ query, params }) => EDGE_WRITE.test(query) && params.includes(postgresRun.id)
            );
          expect(namesPostgresRun()).toBe(false);
          await legacy.clearRunBlockState({ runId: postgresRun.id });
          expect(namesPostgresRun()).toBe(true);
        } finally {
          await h.quit();
        }
      }
    );
  }
);
