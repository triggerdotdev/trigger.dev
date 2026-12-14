import { containerTestWithIsolatedRedis as containerTest } from "@internal/testcontainers";
import {
  batchStoreWaitpointId,
  RedisSnapshotStore,
  type SnapshotStoreDial,
} from "@internal/run-store";
import type { PrismaClient } from "@trigger.dev/database";
import type { RedisOptions } from "@internal/redis";
import type { RetryOptions } from "@trigger.dev/core/v3/schemas";
import {
  BatchId,
  deriveWaitpointIdFromAnchor,
  generateRunOpsId,
  parseWaitpointId,
} from "@trigger.dev/core/v3/isomorphic";
import { describe, expect, vi } from "vitest";
import type { RunEngine } from "../index.js";
import { deriveBatchWaitpointId } from "../waitpointCoordinator/runWaitpointId.js";
import { WaitpointStoreCoordinator } from "../waitpointCoordinator/storeCoordinator.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";
import { queryCounter } from "./utils/organizationFlagLookups.js";
import {
  dequeueAndStart,
  makeEngine,
  triggerRun,
} from "./utils/storeRunWaitpointLifecycleFixtures.js";
import {
  expectBatchResolvedOnce,
  newFriendlyId,
  setupBatchParent,
  storeBatchHarness,
  triggerItem,
} from "./utils/storeBatchHarness.js";

vi.setConfig({ testTimeout: 60_000 });

// Turning waitpointStoreEnabled off only stops NEW store waitpoints. Waitpoints already in the store
// are still completed through the store, and the runs blocked on them resume.
async function withStartedParent(
  prisma: PrismaClient,
  redisOptions: RedisOptions,
  body: (ctx: {
    engine: RunEngine;
    store: WaitpointStoreCoordinator;
    env: Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>;
    parentId: string;
    turnFlagOff: () => void;
    turnFlagOn: () => void;
    isFlagOn: () => boolean;
  }) => Promise<void>,
  retryOptions?: RetryOptions,
  dial?: SnapshotStoreDial
) {
  const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
  const store = new WaitpointStoreCoordinator({ redisOptions });
  let enabled = true;
  const engine = makeEngine(prisma, redisOptions, {
    store,
    snapshotStore,
    isWaitpointStoreEnabled: () => enabled,
    ...(dial && { resolveDial: () => dial }),
  });
  try {
    // Postgres-held snapshots link store ids FK-free, as in production.
    if (dial && dial !== "redis-only") {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "_completedWaitpoints" DROP CONSTRAINT IF EXISTS "_completedWaitpoints_B_fkey"`
      );
    }
    const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
    await setupBackgroundWorker(
      engine,
      env,
      ["parent-task", "child-task"],
      undefined,
      retryOptions
    );
    const parent = await triggerRun(engine, env, prisma, {
      friendlyId: `run_${generateRunOpsId()}`,
      taskIdentifier: "parent-task",
    });
    await dequeueAndStart(engine, "flag_off_parent");
    await body({
      engine,
      store,
      env,
      parentId: parent.id,
      turnFlagOff: () => (enabled = false),
      turnFlagOn: () => (enabled = true),
      isFlagOn: () => enabled,
    });
  } finally {
    await engine.quit();
    await store.quit();
    await snapshotStore.quit();
  }
}

async function expectResumedWith(engine: RunEngine, parentId: string, waitpointId: string) {
  await vi.waitFor(
    async () => {
      const resumed = await engine.getRunExecutionData({ runId: parentId });
      expect(
        resumed?.snapshot.executionStatus,
        "parent never resumed from its store waitpoint"
      ).toBe("EXECUTING");
      expect(resumed?.completedWaitpoints.map((w) => w.id)).toContain(waitpointId);
    },
    { timeout: 10_000 }
  );
}

// Stands in for a lagging replica: an unmarked read of the run cached while the flag was off.
async function cacheUnmarkedRead(
  engine: RunEngine,
  ctx: { turnFlagOff: () => void; turnFlagOn: () => void },
  runId: string,
  organizationId: string
) {
  ctx.turnFlagOff();
  expect(await engine.waitpointSystem.isRunMarked({ runId, organizationId })).toBe(false);
  ctx.turnFlagOn();
}

async function createStoreToken(
  engine: RunEngine,
  env: Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>
) {
  const { waitpoint } = await engine.createManualWaitpoint({
    environmentId: env.id,
    projectId: env.project.id,
    organizationId: env.organization.id,
    standaloneStoreEligible: true,
  });
  expect(parseWaitpointId(waitpoint.id).format).toBe("b32hexW");
  return waitpoint.id;
}

function blockOn(
  engine: RunEngine,
  env: Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>,
  runId: string,
  waitpointId: string
) {
  return engine.blockRunWithWaitpoint({
    runId,
    waitpoints: waitpointId,
    projectId: env.project.id,
    organizationId: env.organization.id,
  });
}

function completeToken(engine: RunEngine, organizationId: string, id: string) {
  return engine.completeWaitpoint({
    id,
    organizationId,
    onlyIfPending: true,
    output: { value: '{"approved":true}', type: "application/json", isError: false },
  });
}

// Blocks the parent on a store token and checkpoints it, so its resume goes through a dequeue.
async function checkpointOnStoreToken(
  engine: RunEngine,
  env: Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>,
  parentId: string
) {
  const token = await createStoreToken(engine, env);
  const blocked = await blockOn(engine, env, parentId, token);
  const checkpoint = await engine.createCheckpoint({
    runId: parentId,
    snapshotId: blocked.id,
    checkpoint: { type: "DOCKER", reason: "TEST_CHECKPOINT", location: "loc", imageRef: "img" },
  });
  expect(checkpoint.ok, "checkpoint was refused").toBe(true);
  return token;
}

async function dequeueCheckpointed(engine: RunEngine, consumerId: string) {
  return vi.waitFor(
    async () => {
      const d = await engine.dequeueFromWorkerQueue({
        blockingPopTimeoutSeconds: 1,
        consumerId,
        workerQueue: "main",
      });
      expect(d.length, "checkpointed parent was never requeued").toBe(1);
      return d;
    },
    { timeout: 10_000, interval: 100 }
  );
}

async function restoreFromCheckpoint(engine: RunEngine, consumerId: string) {
  const dequeued = await dequeueCheckpointed(engine, consumerId);
  return engine.continueRunExecution({
    runId: dequeued[0]!.run.id,
    snapshotId: dequeued[0]!.snapshot.id,
  });
}

const retriableError = {
  type: "BUILT_IN_ERROR" as const,
  name: "Error",
  message: "retry",
  stackTrace: "",
};

describe("waitpoint store flag turned off", () => {
  containerTest(
    "a parent blocked on a store RUN waitpoint resumes when its child completes after the flag is off",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(prisma, redisOptions, async (ctx) => {
        const { engine, store, env, parentId } = ctx;
        const child = await triggerRun(engine, env, prisma, {
          friendlyId: `run_${generateRunOpsId()}`,
          taskIdentifier: "child-task",
          parentTaskRunId: parentId,
          resumeParentOnCompletion: true,
        });
        const waitpointId = deriveWaitpointIdFromAnchor(child.id, "RUN")!;
        expect(
          (await engine.getRunExecutionData({ runId: parentId }))?.snapshot.executionStatus
        ).toBe("EXECUTING_WITH_WAITPOINTS");
        expect((await store.readCompletedRecords([waitpointId])).get(waitpointId)?.status).toBe(
          "PENDING"
        );

        ctx.turnFlagOff();

        const attempt = await dequeueAndStart(engine, "flag_off_child");
        expect(attempt.run.id).toBe(child.id);
        await engine.completeRunAttempt({
          runId: child.id,
          snapshotId: attempt.snapshot.id,
          completion: {
            id: child.id,
            ok: true,
            output: '{"ok":1}',
            outputType: "application/json",
          },
        });

        await vi.waitFor(
          async () =>
            expect(
              (await store.readCompletedRecords([waitpointId])).get(waitpointId)?.status,
              "store RUN waitpoint never completed"
            ).toBe("COMPLETED"),
          { timeout: 10_000 }
        );
        await expectResumedWith(engine, parentId, waitpointId);
        expect(
          await prisma.waitpoint.count({ where: { completedByTaskRunId: child.id } }),
          "the flag-off completion created a Postgres shadow waitpoint"
        ).toBe(0);
      });
    }
  );

  containerTest(
    "a parent blocked on a store DATETIME waitpoint resumes when it fires after the flag is off",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(prisma, redisOptions, async (ctx) => {
        const { engine, env, parentId } = ctx;
        const { waitpoint } = await engine.createDateTimeWaitpoint({
          runId: parentId,
          projectId: env.project.id,
          environmentId: env.id,
          organizationId: env.organization.id,
          completedAfter: new Date(Date.now() + 1_000),
        });
        expect(parseWaitpointId(waitpoint.id).format).toBe("b32hexW");
        await engine.blockRunWithWaitpoint({
          runId: parentId,
          waitpoints: waitpoint.id,
          projectId: env.project.id,
          organizationId: env.organization.id,
        });

        ctx.turnFlagOff();

        await expectResumedWith(engine, parentId, waitpoint.id);
      });
    }
  );

  containerTest(
    "a parent blocked on a store MANUAL token resumes when the token is completed after the flag is off",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(prisma, redisOptions, async (ctx) => {
        const { engine, env, parentId } = ctx;
        const { waitpoint } = await engine.createManualWaitpoint({
          environmentId: env.id,
          projectId: env.project.id,
          organizationId: env.organization.id,
          standaloneStoreEligible: true,
        });
        expect(parseWaitpointId(waitpoint.id).format).toBe("b32hexW");
        await engine.blockRunWithWaitpoint({
          runId: parentId,
          waitpoints: waitpoint.id,
          projectId: env.project.id,
          organizationId: env.organization.id,
        });

        ctx.turnFlagOff();

        await engine.completeWaitpoint({
          id: waitpoint.id,
          organizationId: env.organization.id,
          onlyIfPending: true,
          output: { value: '{"approved":true}', type: "application/json", isError: false },
        });
        await expectResumedWith(engine, parentId, waitpoint.id);
      });
    }
  );

  containerTest(
    "a parent that debounces onto an enabled-era child after the flag is off resumes with its output",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(prisma, redisOptions, async (ctx) => {
        const { engine, env, parentId } = ctx;
        const debounceKey = `late-${generateRunOpsId()}`;
        const child = await triggerRun(engine, env, prisma, {
          friendlyId: `run_${generateRunOpsId()}`,
          taskIdentifier: "child-task",
          parentTaskRunId: parentId,
          resumeParentOnCompletion: true,
          // Due shortly after the late parent has started, so that parent is dequeued first.
          debounce: { key: debounceKey, delay: "5s" },
          delayUntil: new Date(Date.now() + 5_000),
        });

        ctx.turnFlagOff();

        const lateParent = await triggerRun(engine, env, prisma, {
          friendlyId: `run_${generateRunOpsId()}`,
          taskIdentifier: "parent-task",
        });
        await dequeueAndStart(engine, "flag_off_debounce_parent");
        let debouncedBlockRun: unknown;
        const reused = await triggerRun(engine, env, prisma, {
          friendlyId: `run_${generateRunOpsId()}`,
          taskIdentifier: "child-task",
          parentTaskRunId: lateParent.id,
          resumeParentOnCompletion: true,
          debounce: { key: debounceKey, delay: "5s" },
          delayUntil: new Date(Date.now() + 5_000),
          onDebounced: async ({ blockRun }) => {
            debouncedBlockRun = blockRun;
            return undefined;
          },
        });
        expect(reused.id).toBe(child.id);
        // The store-id wait takes the native debounce path, which registers before the trace span.
        expect(typeof debouncedBlockRun, "the store-id debounce took the legacy path").toBe(
          "function"
        );

        const childAttempt = await dequeueAndStart(engine, "flag_off_debounce_child");
        expect(childAttempt.run.id).toBe(child.id);
        await engine.completeRunAttempt({
          runId: child.id,
          snapshotId: childAttempt.snapshot.id,
          completion: {
            id: child.id,
            ok: true,
            output: '{"ok":1}',
            outputType: "application/json",
          },
        });
        for (const runId of [parentId, lateParent.id]) {
          await expect
            .poll(
              async () =>
                (await engine.getRunExecutionData({ runId }))?.completedWaitpoints[0]?.output,
              {
                timeout: 10_000,
                interval: 50,
                message: `${runId} never resumed with the child output`,
              }
            )
            .toBe('{"ok":1}');
        }
      });
    }
  );

  containerTest(
    "a parent blocked on a store MANUAL token resumes when the token times out after the flag is off",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(prisma, redisOptions, async (ctx) => {
        const { engine, env, parentId } = ctx;
        const { waitpoint } = await engine.createManualWaitpoint({
          environmentId: env.id,
          projectId: env.project.id,
          organizationId: env.organization.id,
          standaloneStoreEligible: true,
          timeout: new Date(Date.now() + 1_500),
        });
        expect(parseWaitpointId(waitpoint.id).format).toBe("b32hexW");
        await blockOn(engine, env, parentId, waitpoint.id);

        ctx.turnFlagOff();

        await expectResumedWith(engine, parentId, waitpoint.id);
        const resumed = await engine.getRunExecutionData({ runId: parentId });
        expect(
          resumed?.completedWaitpoints.find((w) => w.id === waitpoint.id)?.outputIsError,
          "the timed-out token did not resume the parent with an error"
        ).toBe(true);
      });
    }
  );

  containerTest(
    "runs waiting from both eras resume after the flag is turned back on",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(prisma, redisOptions, async (ctx) => {
        const { engine, env, parentId } = ctx;
        const storeToken = await createStoreToken(engine, env);
        await blockOn(engine, env, parentId, storeToken);

        ctx.turnFlagOff();

        const offEraParent = await triggerRun(engine, env, prisma, {
          friendlyId: `run_${generateRunOpsId()}`,
          taskIdentifier: "parent-task",
        });
        await dequeueAndStart(engine, "flag_off_era_parent");
        const { waitpoint: legacyToken } = await engine.createManualWaitpoint({
          environmentId: env.id,
          projectId: env.project.id,
          organizationId: env.organization.id,
          standaloneStoreEligible: true,
        });
        expect(parseWaitpointId(legacyToken.id).format).not.toBe("b32hexW");
        await blockOn(engine, env, offEraParent.id, legacyToken.id);

        ctx.turnFlagOn();

        await completeToken(engine, env.organization.id, storeToken);
        await completeToken(engine, env.organization.id, legacyToken.id);
        await expectResumedWith(engine, parentId, storeToken);
        await expectResumedWith(engine, offEraParent.id, legacyToken.id);
      });
    }
  );

  containerTest(
    "an unmarked parent that waits on an enabled-era token after the flag is off resumes when it is completed",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(prisma, redisOptions, async (ctx) => {
        const { engine, env, parentId } = ctx;
        const token = await createStoreToken(engine, env);

        ctx.turnFlagOff();

        await blockOn(engine, env, parentId, token);
        await completeToken(engine, env.organization.id, token);
        await expectResumedWith(engine, parentId, token);
      });
    }
  );

  containerTest(
    "a parent marked after a cached unmarked read resumes with its store result after the flag is off",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(prisma, redisOptions, async (ctx) => {
        const { engine, env, parentId } = ctx;
        const organizationId = env.organization.id;
        await cacheUnmarkedRead(engine, ctx, parentId, organizationId);
        const token = await createStoreToken(engine, env);
        await blockOn(engine, env, parentId, token);

        ctx.turnFlagOff();

        await completeToken(engine, organizationId, token);
        await expectResumedWith(engine, parentId, token);
      });
    }
  );

  containerTest(
    "a child marked after a cached unmarked read resumes its parent with its output after the flag is off",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(prisma, redisOptions, async (ctx) => {
        const { engine, env, parentId } = ctx;
        const organizationId = env.organization.id;
        const child = await triggerRun(engine, env, prisma, {
          friendlyId: `run_${generateRunOpsId()}`,
          taskIdentifier: "child-task",
        });
        await cacheUnmarkedRead(engine, ctx, child.id, organizationId);
        // A late triggerAndWait: the child's store RUN waitpoint is created now, which marks it.
        const association = await engine.getOrCreateRunWaitpoint({
          runId: child.id,
          projectId: env.project.id,
          environmentId: env.id,
          organizationId,
          blockingParentRunId: parentId,
        });
        expect(association.id).toBe(deriveWaitpointIdFromAnchor(child.id, "RUN"));
        await engine.blockRunWithWaitpoint({
          runId: parentId,
          waitpoints: association.id,
          projectId: env.project.id,
          organizationId,
          blockOperation: await engine.waitpointSystem.buildStoreBlockOperation({
            runId: parentId,
            waitpointId: association.id,
            organizationId,
          }),
        });

        ctx.turnFlagOff();

        const attempt = await dequeueAndStart(engine, "flag_off_marked_child");
        expect(attempt.run.id).toBe(child.id);
        await engine.completeRunAttempt({
          runId: child.id,
          snapshotId: attempt.snapshot.id,
          completion: {
            id: child.id,
            ok: true,
            output: '{"ok":1}',
            outputType: "application/json",
          },
        });
        // Bounded below the 5s marker cache TTL, so a re-read after expiry cannot mask a miss.
        await expect
          .poll(
            async () =>
              (await engine.getRunExecutionData({ runId: parentId }))?.completedWaitpoints.find(
                (w) => w.id === association.id
              )?.output,
            { timeout: 3_000, interval: 50, message: "parent never resumed with the child output" }
          )
          .toBe('{"ok":1}');
      });
    }
  );

  containerTest(
    "a parent created after the flag is off resumes from an enabled-era child it attaches to (debounce or idempotency reuse)",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(prisma, redisOptions, async (ctx) => {
        const { engine, env, parentId } = ctx;
        const organizationId = env.organization.id;
        const child = await triggerRun(engine, env, prisma, {
          friendlyId: `run_${generateRunOpsId()}`,
          taskIdentifier: "child-task",
        });
        const association = await engine.getOrCreateRunWaitpoint({
          runId: child.id,
          projectId: env.project.id,
          environmentId: env.id,
          organizationId,
          blockingParentRunId: parentId,
        });
        expect(parseWaitpointId(association.id).format).toBe("b32hexW");
        await engine.blockRunWithWaitpoint({
          runId: parentId,
          waitpoints: association.id,
          projectId: env.project.id,
          organizationId,
          blockOperation: await engine.waitpointSystem.buildStoreBlockOperation({
            runId: parentId,
            waitpointId: association.id,
            organizationId,
          }),
        });

        ctx.turnFlagOff();

        const lateParent = await triggerRun(engine, env, prisma, {
          friendlyId: `run_${generateRunOpsId()}`,
          taskIdentifier: "parent-task",
        });
        const started = new Map<string, Awaited<ReturnType<typeof dequeueAndStart>>>();
        for (let i = 0; i < 2; i++) {
          const attempt = await dequeueAndStart(engine, `flag_off_late_parent_${i}`);
          started.set(attempt.run.id, attempt);
        }
        // The debounced or idempotent child already exists, so the late parent only attaches to it.
        await engine.blockRunWithWaitpoint({
          runId: lateParent.id,
          waitpoints: association.id,
          projectId: env.project.id,
          organizationId,
        });

        const childAttempt = started.get(child.id)!;
        await engine.completeRunAttempt({
          runId: child.id,
          snapshotId: childAttempt.snapshot.id,
          completion: {
            id: child.id,
            ok: true,
            output: '{"ok":1}',
            outputType: "application/json",
          },
        });
        for (const runId of [parentId, lateParent.id]) {
          await expect
            .poll(
              async () =>
                (await engine.getRunExecutionData({ runId }))?.completedWaitpoints.find(
                  (w) => w.id === association.id
                )?.output,
              {
                timeout: 10_000,
                interval: 50,
                message: `${runId} never resumed with the child output`,
              }
            )
            .toBe('{"ok":1}');
        }
      });
    }
  );

  containerTest(
    "a marked run cancelled after a cached unmarked read releases its store block after the flag is off",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(prisma, redisOptions, async (ctx) => {
        const { engine, store, env, parentId } = ctx;
        const organizationId = env.organization.id;
        await cacheUnmarkedRead(engine, ctx, parentId, organizationId);
        await blockOn(engine, env, parentId, await createStoreToken(engine, env));
        expect((await store.readBlockState(parentId)).blockId).toBeDefined();

        ctx.turnFlagOff();

        await engine.cancelRun({ runId: parentId, finalizeRun: true, reason: "flag off cancel" });
        expect(
          (await store.readBlockState(parentId)).blockId,
          "the cancelled run's store block was not released"
        ).toBeUndefined();
      });
    }
  );

  containerTest(
    "a marked run retried after a cached unmarked read abandons its store block and can wait again after the flag is off",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(prisma, redisOptions, async (ctx) => {
        const { engine, store, env, parentId } = ctx;
        const organizationId = env.organization.id;
        await cacheUnmarkedRead(engine, ctx, parentId, organizationId);
        const blocked = await blockOn(engine, env, parentId, await createStoreToken(engine, env));
        const nextToken = await createStoreToken(engine, env);

        ctx.turnFlagOff();

        const retried = await engine.completeRunAttempt({
          runId: parentId,
          snapshotId: blocked.id,
          completion: {
            ok: false,
            id: parentId,
            error: retriableError,
            retry: { timestamp: Date.now() + 50, delay: 50 },
          },
        });
        expect(retried.attemptStatus).toBe("RETRY_IMMEDIATELY");
        expect(
          (await store.readBlockState(parentId)).blockId,
          "the retried attempt's store block was not abandoned"
        ).toBeUndefined();
        await blockOn(engine, env, parentId, nextToken);
        await completeToken(engine, organizationId, nextToken);
        await expectResumedWith(engine, parentId, nextToken);
      });
    }
  );

  containerTest(
    "a marked run failing its last attempt after a cached unmarked read releases its store block after the flag is off",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(
        prisma,
        redisOptions,
        async (ctx) => {
          const { engine, store, env, parentId } = ctx;
          const organizationId = env.organization.id;
          await cacheUnmarkedRead(engine, ctx, parentId, organizationId);
          const blocked = await blockOn(engine, env, parentId, await createStoreToken(engine, env));

          ctx.turnFlagOff();

          const failed = await engine.completeRunAttempt({
            runId: parentId,
            snapshotId: blocked.id,
            completion: {
              ok: false,
              id: parentId,
              error: retriableError,
              retry: { timestamp: Date.now() + 50, delay: 50 },
            },
          });
          expect(failed.attemptStatus).toBe("RUN_FINISHED");
          expect(
            (await store.readBlockState(parentId)).blockId,
            "the failed run's store block was not released"
          ).toBeUndefined();
        },
        { maxAttempts: 1 }
      );
    }
  );

  containerTest(
    "a parent marked after another process cached it unmarked can wait on a store token after the flag is off",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(prisma, redisOptions, async (ctx) => {
        const { engine, store, env, parentId } = ctx;
        const organizationId = env.organization.id;
        // A second engine process with its own marker cache; its worker stays off so it only
        // serves the wait call below.
        const peerSnapshots = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
        const peer = makeEngine(prisma, redisOptions, {
          store,
          snapshotStore: peerSnapshots,
          isWaitpointStoreEnabled: () => ctx.isFlagOn(),
          workerDisabled: true,
        });
        try {
          await cacheUnmarkedRead(peer, ctx, parentId, organizationId);
          // This process marks the parent with a first store wait, and resumes it.
          const first = await createStoreToken(engine, env);
          await blockOn(engine, env, parentId, first);
          await completeToken(engine, organizationId, first);
          await expectResumedWith(engine, parentId, first);
          const second = await createStoreToken(engine, env);

          ctx.turnFlagOff();

          await blockOn(peer, env, parentId, second);
          await completeToken(engine, organizationId, second);
          await expectResumedWith(engine, parentId, second);
        } finally {
          await peer.quit();
          await peerSnapshots.quit();
        }
      });
    }
  );

  containerTest(
    "a parent blocked on a native store BATCH resumes when its items finish after the flag is off",
    async ({ prisma, redisOptions }) => {
      const h = await storeBatchHarness(prisma, redisOptions);
      try {
        const b = await setupBatchParent(h, 2);
        expect(parseWaitpointId(b.headerId).format).toBe("b32hexW");
        for (const index of [0, 1]) await triggerItem(h, h.engine, b, index);

        h.setStoreEnabled(false);

        await expectBatchResolvedOnce(h, b);
      } finally {
        await h.close();
      }
    }
  );

  containerTest(
    "a native BATCH header committed just before the flag turned off is recovered and resumes its parent",
    async ({ prisma, redisOptions }) => {
      const h = await storeBatchHarness(prisma, redisOptions);
      try {
        const { engine, env } = h;
        const parent = await triggerRun(engine, env, prisma, {
          friendlyId: newFriendlyId(),
          taskIdentifier: "parent-task",
        });
        await dequeueAndStart(engine, `parent-${parent.id}`);
        const { id: batchId, friendlyId } = BatchId.generate();
        await prisma.batchTaskRun.create({
          data: {
            id: batchId,
            friendlyId,
            runtimeEnvironmentId: env.id,
            runCount: 2,
            batchVersion: "runengine:v2",
            successfulRunCount: 0,
          },
        });
        // The producer dies on its first store command after the header commits, as the flag flips.
        h.faults.arm({
          mode: "throw",
          when: async () => {
            const batch = await prisma.batchTaskRun.findUniqueOrThrow({ where: { id: batchId } });
            if (!batchStoreWaitpointId(batch.options)) return false;
            h.setStoreEnabled(false);
            return true;
          },
        });
        await expect(
          h.producer.blockRunWithCreatedBatch({
            runId: parent.id,
            batchId,
            environmentId: env.id,
            projectId: env.project.id,
            organizationId: env.organization.id,
          })
        ).rejects.toThrow("injected store fault");

        await expect
          .poll(
            async () =>
              (await engine.getRunExecutionData({ runId: parent.id }))?.snapshot.executionStatus,
            { timeout: 10_000, interval: 50, message: "recovery never blocked the parent" }
          )
          .toBe("EXECUTING_WITH_WAITPOINTS");
        const b = { parent, batchId, headerId: deriveBatchWaitpointId(batchId)!, count: 2 };
        for (const index of [0, 1]) await triggerItem(h, engine, b, index);
        await expectBatchResolvedOnce(h, b);
      } finally {
        await h.close();
      }
    }
  );

  containerTest.for(["off", "dual-write", "redis-read"] as const)(
    "a checkpointed parent restored after the flag is off gets its store result (dial %s)",
    async (dial, { prisma, redisOptions }) => {
      await withStartedParent(
        prisma,
        redisOptions,
        async (ctx) => {
          const { engine, env, parentId } = ctx;
          const token = await checkpointOnStoreToken(engine, env, parentId);

          ctx.turnFlagOff();

          await completeToken(engine, env.organization.id, token);
          await restoreFromCheckpoint(engine, "flag_off_restore");
          await expectResumedWith(engine, parentId, token);
        },
        undefined,
        dial
      );
    }
  );

  containerTest(
    "a checkpointed parent whose QUEUED snapshot predates the stamp gets its store result after the flag is off",
    async ({ prisma, redisOptions }) => {
      await withStartedParent(
        prisma,
        redisOptions,
        async (ctx) => {
          const { engine, env, parentId } = ctx;
          const token = await checkpointOnStoreToken(engine, env, parentId);
          await completeToken(engine, env.organization.id, token);
          const queued = await vi.waitFor(
            async () => {
              const s = await prisma.taskRunExecutionSnapshot.findFirst({
                where: { runId: parentId },
                orderBy: { createdAt: "desc" },
              });
              expect(s?.executionStatus, "parent was never requeued").toBe("QUEUED");
              return s!;
            },
            { timeout: 10_000 }
          );
          // Written by a build before the stamp existed.
          await prisma.taskRunExecutionSnapshot.update({
            where: { id: queued.id },
            data: { metadata: {} },
          });

          ctx.turnFlagOff();

          await restoreFromCheckpoint(engine, "flag_off_prestamp_restore");
          await expectResumedWith(engine, parentId, token);
        },
        undefined,
        "off"
      );
    }
  );
  containerTest.for(["flag on", "flag off, pre-stamp"] as const)(
    "a checkpoint resume of a marked run reads its snapshot once in dequeue (%s)",
    async (mode, { postgresContainer, redisOptions }) => {
      const counter = queryCounter(
        postgresContainer.getConnectionUri(),
        (q) => q.startsWith("SELECT") && q.includes('FROM "public"."TaskRunExecutionSnapshot"')
      );
      try {
        await withStartedParent(
          counter.client,
          redisOptions,
          async (ctx) => {
            const { engine, env, parentId } = ctx;
            const token = await checkpointOnStoreToken(engine, env, parentId);
            await completeToken(engine, env.organization.id, token);
            const queued = await vi.waitFor(
              async () => {
                const s = await counter.client.taskRunExecutionSnapshot.findFirst({
                  where: { runId: parentId },
                  orderBy: { createdAt: "desc" },
                });
                expect(s?.executionStatus, "parent was never requeued").toBe("QUEUED");
                return s!;
              },
              { timeout: 10_000 }
            );
            if (mode !== "flag on") {
              await counter.client.taskRunExecutionSnapshot.update({
                where: { id: queued.id },
                data: { metadata: {} },
              });
              ctx.turnFlagOff();
            }
            const { result, lookups } = await counter.measure(() =>
              dequeueCheckpointed(engine, `snapshot_reads_${mode.replace(/\W/g, "_")}`)
            );
            expect(result[0]!.completedWaitpoints.map((w) => w.id)).toContain(token);
            expect(lookups).toBe(1);
          },
          undefined,
          "off"
        );
      } finally {
        await counter.client.$disconnect();
      }
    }
  );
});
