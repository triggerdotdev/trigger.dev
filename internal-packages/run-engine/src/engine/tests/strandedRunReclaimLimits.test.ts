import { containerTestWithIsolatedRedis } from "@internal/testcontainers";
import type { Redis } from "@internal/redis";
import type { PrismaClient } from "@trigger.dev/database";
import type { RunEngine } from "../index.js";
import { snapshotRouteFromSnapshot } from "@internal/run-store";
import { getLatestExecutionSnapshot } from "../systems/executionSnapshotSystem.js";
import {
  createQueueAdmin,
  createSweepingEngine,
  dequeueWithin,
  exhaustRedisMemory,
  isStranded,
  queueState,
  restoreRedisMemory,
  setupQueue,
  triggerRun,
  waitUntil,
} from "./helpers/strandedRunHarness.js";

vi.setConfig({ testTimeout: 60_000 });

type Environment = Awaited<ReturnType<typeof setupQueue>>;

/** Strands `runId` the way a dequeue that fails after the pop does: Redis refuses the write. */
async function strand(
  engine: RunEngine,
  admin: Redis,
  environment: Environment,
  runId: string,
  workerQueue = "main"
) {
  const messageKey = engine.runQueue.keys.messageKey(environment.organization.id, runId);
  const workerQueueKey = engine.runQueue.keys.workerQueueKey(workerQueue);
  expect(
    await waitUntil(async () => (await admin.lpos(workerQueueKey, messageKey)) !== null),
    "run never reached the worker queue"
  ).toBe(true);

  await exhaustRedisMemory(admin);
  await expect(
    engine.dequeueFromWorkerQueue({
      consumerId: "test",
      workerQueue,
      blockingPopTimeoutSeconds: 1,
    })
  ).rejects.toThrow(/OOM/);
  await restoreRedisMemory(admin);
}

/**
 * Waits until the run has `status` and is fully finished: its FINISHED snapshot written and its slot
 * released. A failed run's status, snapshot and ack are written one after another.
 */
async function waitForFinished(
  engine: RunEngine,
  admin: Redis,
  environment: Environment,
  prisma: PrismaClient,
  runId: string,
  status: string
) {
  return waitUntil(async () => {
    const run = await prisma.taskRun.findUniqueOrThrow({ where: { id: runId } });
    if (run.status !== status) return false;
    const state = await queueState(engine, admin, environment, runId);
    return state.executionStatus === "FINISHED" && !state.holdsSlot;
  }, 15_000);
}

// A stranded run the sweeper finds is requeued, unless it is too old to start now: past its TTL it
// is expired, as the TTL system would have done, and past the maximum age it is failed.
describe("concurrency sweeper limits on reclaiming stranded runs", () => {
  containerTestWithIsolatedRedis(
    "a stranded run past its TTL is expired, not requeued",
    async ({ prisma, redisOptions }) => {
      // Confirmation takes longer than the TTL, so the TTL runs out while the run is stranded.
      const engine = createSweepingEngine(prisma, redisOptions, 4_000);
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine);
        const run = await triggerRun(engine, prisma, environment, 1, "main", "2s");
        await strand(engine, admin, environment, run.id);
        expect(isStranded(await queueState(engine, admin, environment, run.id))).toBe(true);
        const message = await engine.runQueue.readMessage({
          orgId: environment.organization.id,
          environmentId: environment.id,
          messageId: run.id,
        });
        expect(message?.ttlExpiresAt, "the queue armed no TTL deadline").toBeTypeOf("number");

        expect(
          await waitForFinished(engine, admin, environment, prisma, run.id, "EXPIRED"),
          "stranded run past its TTL was never expired"
        ).toBe(true);
        const after = await queueState(engine, admin, environment, run.id);
        expect(after.executionStatus).toBe("FINISHED");
        expect(after.holdsSlot, "the expired run still holds its slot").toBe(false);
        expect(after.inTaskQueue || after.inWorkerQueue, "the expired run was requeued").toBe(
          false
        );
      } finally {
        await restoreRedisMemory(admin).catch(() => {});
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a stranded run within its TTL is requeued, even with an older queue position",
    async ({ prisma, redisOptions }) => {
      const engine = createSweepingEngine(prisma, redisOptions);
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine);
        const run = await triggerRun(engine, prisma, environment, 1, "main", "1h");
        await strand(engine, admin, environment, run.id);
        // A promoted, debounced or child run keeps a queue position older than its publish. Its TTL
        // counts from the publish, so a position 2h back must not make the 1h TTL look spent.
        await prisma.taskRun.update({
          where: { id: run.id },
          data: { queueTimestamp: new Date(Date.now() - 2 * 60 * 60_000) },
        });

        const dequeued = await dequeueWithin(engine, 15_000);
        expect(
          dequeued.map((d) => d.run.id),
          "stranded run within its TTL was never requeued"
        ).toEqual([run.id]);
      } finally {
        await restoreRedisMemory(admin).catch(() => {});
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a requeued stranded run gets a new QUEUED snapshot, so its age restarts",
    async ({ prisma, redisOptions }) => {
      const engine = createSweepingEngine(prisma, redisOptions);
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine);
        const run = await triggerRun(engine, prisma, environment, 1);
        await strand(engine, admin, environment, run.id);
        const strandedAt = Date.now();
        const stranded = await prisma.taskRunExecutionSnapshot.findFirstOrThrow({
          where: { runId: run.id, isValid: true },
          orderBy: { createdAt: "desc" },
        });
        expect(stranded.executionStatus).toBe("QUEUED");

        expect(
          await waitUntil(async () => {
            const state = await queueState(engine, admin, environment, run.id);
            return state.inTaskQueue || state.inWorkerQueue;
          }, 15_000),
          "stranded run was never requeued"
        ).toBe(true);

        const latest = await prisma.taskRunExecutionSnapshot.findFirstOrThrow({
          where: { runId: run.id, isValid: true },
          orderBy: { createdAt: "desc" },
        });
        expect(latest.id, "the requeue wrote no snapshot").not.toBe(stranded.id);
        expect(latest.executionStatus).toBe("QUEUED");
        expect(latest.description).toBe("Requeued a run stranded after a failed dequeue");
        expect(latest.previousSnapshotId).toBe(stranded.id);
        expect(latest.createdAt.getTime()).toBeGreaterThan(stranded.createdAt.getTime());
        // The queue wait restarts at the requeue, so the time it was lost isn't reported as wait.
        const message = await engine.runQueue.readMessage({
          orgId: environment.organization.id,
          environmentId: environment.id,
          messageId: run.id,
        });
        expect(message?.eligibleAtMs ?? 0).toBeGreaterThanOrEqual(strandedAt);

        // The requeued run still starts.
        const dequeued = await dequeueWithin(engine, 15_000);
        expect(dequeued.map((d) => d.run.id)).toEqual([run.id]);
      } finally {
        await restoreRedisMemory(admin).catch(() => {});
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a requeued stranded run resuming from a checkpoint keeps its checkpoint and waitpoints",
    async ({ prisma, redisOptions }) => {
      const engine = createSweepingEngine(prisma, redisOptions);
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine);
        const run = await triggerRun(engine, prisma, environment, 1);

        // Start the run, block it on a waitpoint, checkpoint it, then complete the waitpoint so it
        // is queued to resume from the checkpoint.
        const [first] = await dequeueWithin(engine, 15_000);
        expect(first?.run.id, "run never dequeued").toBe(run.id);
        await engine.startRunAttempt({ runId: run.id, snapshotId: first!.snapshot.id });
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
        const checkpointed = await engine.createCheckpoint({
          runId: run.id,
          snapshotId: blocked.id,
          checkpoint: {
            type: "DOCKER",
            reason: "TEST_CHECKPOINT",
            location: "test-location",
            imageRef: "test-image-ref",
          },
        });
        expect(checkpointed.ok, "checkpoint was not created").toBe(true);
        await engine.completeWaitpoint({ id: waitpoint.id });

        // Dequeue the resume, then requeue it the way a handled dequeue failure does: the recovery
        // path passes the snapshot's checkpoint and waitpoints to tryNackAndRequeue, which leaves
        // the run PENDING with a QUEUED snapshot that still carries them.
        const [resumed] = await dequeueWithin(engine, 15_000);
        expect(resumed?.checkpoint, "the resume carried no checkpoint").toBeDefined();
        const preparing = await getLatestExecutionSnapshot(prisma, run.id);
        await engine.runAttemptSystem.tryNackAndRequeue({
          run: { id: run.id },
          environment: { id: environment.id, type: environment.type },
          orgId: environment.organizationId,
          projectId: environment.projectId,
          checkpointId: preparing.checkpointId ?? undefined,
          checkpointStore: preparing.checkpointStore,
          completedWaitpoints: preparing.completedWaitpoints,
          batchId: preparing.batchId ?? undefined,
          error: {
            type: "INTERNAL_ERROR",
            code: "TASK_RUN_DEQUEUED_MAX_RETRIES",
            message: "test",
          },
          snapshotRoute: snapshotRouteFromSnapshot(preparing),
          previousSnapshot: preparing,
        });
        const queued = await getLatestExecutionSnapshot(prisma, run.id);
        expect(queued.executionStatus).toBe("QUEUED");
        expect(queued.checkpointId, "the recovery requeue dropped the checkpoint").toBeTruthy();

        await strand(engine, admin, environment, run.id);
        expect(
          await waitUntil(async () => {
            const latest = await getLatestExecutionSnapshot(prisma, run.id);
            return latest.description === "Requeued a run stranded after a failed dequeue";
          }, 15_000),
          "stranded run was never requeued by the sweeper"
        ).toBe(true);

        const requeued = await getLatestExecutionSnapshot(prisma, run.id);
        expect(requeued.checkpointId, "the sweeper's requeue dropped the checkpoint").toBe(
          queued.checkpointId
        );
        expect(requeued.completedWaitpoints.map((w) => w.id)).toEqual([waitpoint.id]);

        // The next dequeue restores from the checkpoint with the waitpoint's output.
        const [restored] = await dequeueWithin(engine, 15_000);
        expect(restored?.run.id).toBe(run.id);
        expect(restored?.checkpoint, "the run would cold-start").toBeDefined();
        expect(restored?.completedWaitpoints.map((w) => w.id)).toEqual([waitpoint.id]);
      } finally {
        await restoreRedisMemory(admin).catch(() => {});
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a requeued stranded run that waits past its TTL is expired",
    async ({ prisma, redisOptions }) => {
      const engine = createSweepingEngine(prisma, redisOptions);
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine);
        const run = await triggerRun(engine, prisma, environment, 1, "main", "8s");
        await strand(engine, admin, environment, run.id);
        // Within its TTL when the sweeper finds it, so it is requeued, not expired.

        expect(
          await waitUntil(async () => {
            const state = await queueState(engine, admin, environment, run.id);
            return state.inTaskQueue || state.inWorkerQueue;
          }, 10_000),
          "stranded run was never requeued"
        ).toBe(true);
        const requeued = await prisma.taskRun.findUniqueOrThrow({ where: { id: run.id } });
        expect(requeued.status).toBe("PENDING");

        // Nothing dequeues it, so its TTL runs out while it waits.
        expect(
          await waitForFinished(engine, admin, environment, prisma, run.id, "EXPIRED"),
          "requeued run that waited past its TTL was never expired"
        ).toBe(true);
        const after = await queueState(engine, admin, environment, run.id);
        expect(after.inTaskQueue || after.inWorkerQueue, "the expired run is still queued").toBe(
          false
        );
      } finally {
        await restoreRedisMemory(admin).catch(() => {});
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a stranded run older than the maximum age is failed, not requeued",
    async ({ prisma, redisOptions }) => {
      const engine = createSweepingEngine(prisma, redisOptions, 1_000, {
        concurrencySweeper: { strandedRunMaxAgeMs: 0 },
      });
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine);
        const run = await triggerRun(engine, prisma, environment, 1);
        await strand(engine, admin, environment, run.id);

        expect(
          await waitForFinished(engine, admin, environment, prisma, run.id, "SYSTEM_FAILURE"),
          "stranded run past the maximum age was never failed"
        ).toBe(true);
        const after = await queueState(engine, admin, environment, run.id);
        expect(after.executionStatus).toBe("FINISHED");
        expect(after.holdsSlot, "the failed run still holds its slot").toBe(false);
        expect(after.inTaskQueue || after.inWorkerQueue, "the failed run was requeued").toBe(false);
      } finally {
        await restoreRedisMemory(admin).catch(() => {});
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a stranded run on a legacy worker queue is requeued onto its v2 queue",
    async ({ prisma, redisOptions }) => {
      const legacy = "us-east-1";
      const v2 = "us-east-1:v2:ondemand:fresh:container:stable";
      // Born before the cutover: an engine without the remap sends the run to the legacy queue.
      const before = createSweepingEngine(prisma, redisOptions, 1_000, {
        concurrencySweeper: { scanSchedule: "0 0 1 1 *" },
      });
      const admin = createQueueAdmin(redisOptions);
      let after: RunEngine | undefined;
      try {
        const environment = await setupQueue(prisma, before);
        const run = await triggerRun(before, prisma, environment, 1, legacy);
        await strand(before, admin, environment, run.id, legacy);
        await before.quit();

        after = createSweepingEngine(prisma, redisOptions, 1_000, {
          legacyWorkerQueuesOnV2: [legacy],
        });
        const dequeued = await dequeueWithin(after, 15_000, v2);
        expect(
          dequeued.map((d) => d.run.id),
          "stranded run was not requeued onto its v2 worker queue"
        ).toEqual([run.id]);
        expect(
          await admin.llen(after.runQueue.keys.workerQueueKey(legacy)),
          "the run went back to the legacy worker queue"
        ).toBe(0);
      } finally {
        await restoreRedisMemory(admin).catch(() => {});
        await before.quit().catch(() => {});
        await after?.quit();
        await admin.quit();
      }
    }
  );
});
