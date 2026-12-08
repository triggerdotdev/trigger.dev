import { containerTestWithIsolatedRedis } from "@internal/testcontainers";
import type { Redis } from "@internal/redis";
import type { PrismaClient } from "@trigger.dev/database";
import type { RunEngine } from "../index.js";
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
        const message = await engine.runQueue.readMessage(environment.organization.id, run.id);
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
