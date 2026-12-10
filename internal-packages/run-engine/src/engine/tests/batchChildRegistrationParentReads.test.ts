// Registering a batch child on a parent reads the parent's latest snapshot three times: the
// trigger's block operation (buildStoreBlockOperation), the batch admission (blockBatchChild) and
// the registration under the parent lock (blockRunWithWaitpoint). Each needs only the status, the
// cycle anchor and the route. With the parent checkpointed, a full read of a redis-primary head also
// reads its Postgres TaskRunCheckpoint row, so every child re-read the parent's checkpoint. And the
// block operation read had no org, so the snapshot store first probed Postgres for a snapshot row a
// redis-primary run never has. These reads must not happen, and the parent must still restore from
// its checkpoint once the batch completes.
// Real Postgres and Redis, a real RunEngine, and a real PostgresRunStore subclass that counts reads.
import { keyedWaitpointTest as containerTest } from "./utils/keyedWaitpointTest.js";
import {
  PostgresRunStore,
  RedisSnapshotStore,
  SnapshotResidencyResolver,
  TaskRunExecutionSnapshotStore,
  type SnapshotStoreDial,
} from "@internal/run-store";
import type { PrismaClient } from "@trigger.dev/database";
import type { RedisOptions } from "@internal/redis";
import { describe, expect, vi } from "vitest";
import { createStoreRunCompletedWaitpointResolver } from "../systems/completedWaitpointResolver.js";
import { WaitpointStoreCoordinator } from "../waitpointCoordinator/storeCoordinator.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";
import { makeEngine } from "./utils/storeRunWaitpointLifecycleFixtures.js";
import { itemPayload, setupBatchParent, triggerItem } from "./utils/storeBatchHarness.js";
import type { RunEngine } from "../index.js";

vi.setConfig({ testTimeout: 180_000 });

const CHILDREN = 4;

class CountingPostgresRunStore extends PostgresRunStore {
  checkpointReads = 0;
  readonly snapshotReads: { runId: string; checkpointLoaded: boolean }[] = [];

  override async findTaskRunCheckpointById(
    ...args: Parameters<PostgresRunStore["findTaskRunCheckpointById"]>
  ) {
    this.checkpointReads++;
    return super.findTaskRunCheckpointById(...args);
  }

  override async findLatestExecutionSnapshot(
    ...args: Parameters<PostgresRunStore["findLatestExecutionSnapshot"]>
  ) {
    const snapshot = await super.findLatestExecutionSnapshot(...args);
    this.snapshotReads.push({ runId: args[0], checkpointLoaded: !!snapshot?.checkpoint });
    return snapshot;
  }
}

async function setup(prisma: PrismaClient, redisOptions: RedisOptions, dial: SnapshotStoreDial) {
  const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
  const store = new WaitpointStoreCoordinator({ redisOptions });
  const delegate = new CountingPostgresRunStore({ prisma, readOnlyPrisma: prisma });
  const isWaitpointStoreEnabled = () => true;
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
  const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
  await setupBackgroundWorker(engine, env, ["parent-task", "child-task"]);
  return {
    engine,
    prisma,
    env,
    delegate,
    quit: async () => {
      await engine.quit();
      await store.quit();
      await snapshotStore.quit();
    },
  };
}

const headSnapshot = async (engine: RunEngine, runId: string) =>
  (await engine.getRunExecutionData({ runId }))!;

describe("batch child registration on a checkpointed parent", () => {
  const cases: { label: string; dial: SnapshotStoreDial }[] = [
    { label: "redis-primary parent", dial: "redis-only" },
    { label: "postgres parent", dial: "off" },
  ];

  for (const c of cases) {
    containerTest(
      `${c.label}: children do not read the parent's checkpoint, and the parent restores from it`,
      async ({ prisma, redisOptions }) => {
        const h = await setup(prisma, redisOptions, c.dial);
        try {
          const { engine, env } = h;
          const batch = await setupBatchParent(h, CHILDREN);
          const parentId = batch.parent.id;
          const waiting = await headSnapshot(engine, parentId);
          expect(waiting.snapshot.executionStatus).toBe("EXECUTING_WITH_WAITPOINTS");

          const created = await engine.createCheckpoint({
            runId: parentId,
            snapshotId: waiting.snapshot.id,
            checkpoint: {
              type: "DOCKER",
              reason: "TEST_CHECKPOINT",
              location: "loc",
              imageRef: "img",
            },
          });
          expect(created.ok).toBe(true);
          const suspended = await headSnapshot(engine, parentId);
          expect(suspended.snapshot.executionStatus).toBe("SUSPENDED");
          expect(suspended.checkpoint?.location).toBe("loc");

          // Trigger every item against the suspended, checkpointed parent.
          const checkpointReadsBefore = h.delegate.checkpointReads;
          const snapshotReadsBefore = h.delegate.snapshotReads.length;
          const children: string[] = [];
          for (let i = 0; i < CHILDREN; i++) {
            children.push((await triggerItem(h, engine, batch, i)).id);
          }
          const parentSnapshotReads = h.delegate.snapshotReads
            .slice(snapshotReadsBefore)
            .filter((r) => r.runId === parentId);

          if (c.dial === "redis-only") {
            // The redis-primary head names a Postgres checkpoint: no child reads it, and no child
            // probes Postgres for a parent snapshot row.
            expect(h.delegate.checkpointReads - checkpointReadsBefore).toBe(0);
            expect(parentSnapshotReads).toEqual([]);
          } else {
            // A Postgres parent's snapshot reads no longer join its checkpoint either.
            expect(parentSnapshotReads.length).toBeGreaterThan(0);
            expect(parentSnapshotReads.filter((r) => r.checkpointLoaded)).toEqual([]);
          }

          // Every child joined the wait: the parent is still suspended on the same cycle.
          const stillSuspended = await headSnapshot(engine, parentId);
          expect(stillSuspended.snapshot.id).toBe(suspended.snapshot.id);
          // A full read still returns the checkpoint.
          expect(stillSuspended.checkpoint?.location).toBe("loc");

          // The resume below never dequeues a Postgres-dial parent whose children joined while it was
          // suspended, with or without this change, so the restore is checked for the redis-primary
          // parent only.
          if (c.dial !== "redis-only") return;

          // Complete the children and the batch; the parent must be dequeued to restore from its
          // checkpoint.
          await prisma.batchTaskRun.update({
            where: { id: batch.batchId },
            data: { successfulRunCount: CHILDREN },
          });
          let parentMessage:
            | Awaited<ReturnType<RunEngine["dequeueFromWorkerQueue"]>>[number]
            | undefined;
          await vi.waitFor(
            async () => {
              const dequeued = await engine.dequeueFromWorkerQueue({
                consumerId: "children",
                workerQueue: "main",
                blockingPopTimeoutSeconds: 0.2,
              });
              for (const m of dequeued) {
                if (m.run.id === parentId) {
                  parentMessage = m;
                  continue;
                }
                const attempt = await engine.startRunAttempt({
                  runId: m.run.id,
                  snapshotId: m.snapshot.id,
                });
                await engine.completeRunAttempt({
                  runId: m.run.id,
                  snapshotId: attempt.snapshot.id,
                  completion: {
                    id: m.run.id,
                    ok: true,
                    output: itemPayload(children.indexOf(m.run.id)),
                    outputType: "application/json",
                  },
                });
              }
              await engine.tryCompleteBatch({
                batchId: batch.batchId,
                organizationId: env.organization.id,
              });
              expect(parentMessage).toBeDefined();
            },
            { timeout: 60_000, interval: 100 }
          );

          expect(parentMessage!.snapshot.executionStatus).toBe("PENDING_EXECUTING");
          expect(parentMessage!.checkpoint?.location).toBe("loc");
          expect(parentMessage!.checkpoint?.imageRef).toBe("img");
          await engine.continueRunExecution({
            runId: parentId,
            snapshotId: parentMessage!.snapshot.id,
          });
          const resumed = await headSnapshot(engine, parentId);
          expect(resumed.snapshot.executionStatus).toBe("EXECUTING");
          expect(
            resumed.completedWaitpoints
              .filter((w) => w.type === "RUN")
              .map((w) => w.output)
              .sort()
          ).toEqual(Array.from({ length: CHILDREN }, (_, i) => itemPayload(i)).sort());
        } finally {
          await h.quit();
        }
      }
    );
  }
});
