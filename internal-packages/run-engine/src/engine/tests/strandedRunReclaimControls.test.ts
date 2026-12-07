import { containerTestWithIsolatedRedis } from "@internal/testcontainers";
import { setTimeout } from "node:timers/promises";
import { STRANDED_CHECK_MAX_WORKER_QUEUE_LENGTH } from "../../run-queue/index.js";
import {
  createQueueAdmin,
  createSweepingEngine,
  exhaustRedisMemory,
  isStranded,
  queueState,
  restoreRedisMemory,
  setupQueue,
  triggerRun,
  waitUntil,
} from "./helpers/strandedRunHarness.js";

vi.setConfig({ testTimeout: 60_000 });

describe("concurrency sweeper leaves healthy runs alone", () => {
  containerTestWithIsolatedRedis(
    "with stranded-run reclaim off, a stranded run is left alone",
    async ({ prisma, redisOptions }) => {
      const engine = createSweepingEngine(prisma, redisOptions, 1_000, {
        concurrencySweeper: { strandedRunReclaimEnabled: () => false },
      });
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine);
        const run = await triggerRun(engine, prisma, environment, 1);
        expect(
          await waitUntil(
            async () => (await queueState(engine, admin, environment, run.id)).inWorkerQueue
          ),
          "run never reached the worker queue"
        ).toBe(true);

        await exhaustRedisMemory(admin);
        await expect(
          engine.dequeueFromWorkerQueue({
            consumerId: "test",
            workerQueue: "main",
            blockingPopTimeoutSeconds: 1,
          })
        ).rejects.toThrow(/OOM/);
        await restoreRedisMemory(admin);
        const stranded = await queueState(engine, admin, environment, run.id);
        expect(isStranded(stranded)).toBe(true);

        // Proving nothing happens: four sweeps, each past the 1s confirmation window.
        await setTimeout(4_000);

        expect(await queueState(engine, admin, environment, run.id)).toEqual(stranded);
        expect(
          await admin.exists(engine.runQueue.keys.strandedSuspectsKey()),
          "the sweeper recorded a suspect with reclaim off"
        ).toBe(0);
      } finally {
        await restoreRedisMemory(admin).catch(() => {});
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a run waiting in the worker queue and an executing run are never requeued",
    async ({ prisma, redisOptions }) => {
      const engine = createSweepingEngine(prisma, redisOptions);
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine, 2);
        const first = await triggerRun(engine, prisma, environment, 1);
        const second = await triggerRun(engine, prisma, environment, 2);
        expect(
          await waitUntil(async () => {
            const states = await Promise.all(
              [first.id, second.id].map((id) => queueState(engine, admin, environment, id))
            );
            return states.every((state) => state.inWorkerQueue);
          }),
          "runs never reached the worker queue"
        ).toBe(true);

        const [dequeued] = await engine.dequeueFromWorkerQueue({
          consumerId: "test",
          workerQueue: "main",
        });
        await engine.startRunAttempt({ runId: dequeued.run.id, snapshotId: dequeued.snapshot.id });
        const executingId = dequeued.run.id;
        const waitingId = executingId === first.id ? second.id : first.id;
        const executingBefore = await queueState(engine, admin, environment, executingId);
        const waitingBefore = await queueState(engine, admin, environment, waitingId);
        expect(executingBefore.executionStatus).toBe("EXECUTING");
        expect(waitingBefore.inWorkerQueue).toBe(true);

        // Proving nothing happens: four sweeps, each past the 1s confirmation window.
        await setTimeout(4_000);

        expect(await queueState(engine, admin, environment, executingId)).toEqual(executingBefore);
        expect(await queueState(engine, admin, environment, waitingId)).toEqual(waitingBefore);
      } finally {
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a run deeper in its worker queue than the scan bound is not requeued",
    async ({ prisma, redisOptions }) => {
      const engine = createSweepingEngine(prisma, redisOptions);
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine);
        const run = await triggerRun(engine, prisma, environment, 1);
        expect(
          await waitUntil(
            async () => (await queueState(engine, admin, environment, run.id)).inWorkerQueue
          ),
          "run never reached the worker queue"
        ).toBe(true);

        // A backlog ahead of the run, longer than the stranded check scans.
        const workerQueueKey = engine.runQueue.keys.workerQueueKey("main");
        const backlog = Array.from(
          { length: STRANDED_CHECK_MAX_WORKER_QUEUE_LENGTH + 1 },
          (_, i) => `backlog:${i}`
        );
        await admin.lpush(workerQueueKey, ...backlog);
        const before = await queueState(engine, admin, environment, run.id);

        // Proving nothing happens: four sweeps, each past the 1s confirmation window.
        await setTimeout(4_000);

        expect(await queueState(engine, admin, environment, run.id)).toEqual(before);
        const messageKey = engine.runQueue.keys.messageKey(environment.organization.id, run.id);
        expect(
          await admin.lpos(workerQueueKey, messageKey, "COUNT", 0),
          "the run was requeued, so a second copy is in the worker queue"
        ).toEqual([backlog.length]);
      } finally {
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a run popped by a dequeue that is still starting it is not requeued",
    async ({ prisma, redisOptions }) => {
      // Between its pop and taking the run lock, a healthy dequeue looks stranded. The confirmation
      // window keeps the sweeper from requeueing it.
      const engine = createSweepingEngine(prisma, redisOptions, 10_000);
      const admin = createQueueAdmin(redisOptions);
      let releaseRunLock = () => {};
      try {
        const environment = await setupQueue(prisma, engine);
        const run = await triggerRun(engine, prisma, environment, 1);
        expect(
          await waitUntil(
            async () => (await queueState(engine, admin, environment, run.id)).inWorkerQueue
          ),
          "run never reached the worker queue"
        ).toBe(true);

        await new Promise<void>((lockHeld) => {
          void (engine as any).runLock.lock("test", [run.id], async () => {
            lockHeld();
            await new Promise<void>((release) => (releaseRunLock = release));
          });
        });
        const dequeue = engine.dequeueFromWorkerQueue({ consumerId: "test", workerQueue: "main" });
        expect(
          await waitUntil(
            async () => (await queueState(engine, admin, environment, run.id)).markedDequeued
          ),
          "run was never popped"
        ).toBe(true);

        // Proving nothing happens: three sweeps see the run off its queues.
        await setTimeout(3_000);
        releaseRunLock();

        const dequeued = await dequeue;
        expect(dequeued.map((d) => d.run.id)).toEqual([run.id]);
        const state = await queueState(engine, admin, environment, run.id);
        expect(state).toMatchObject({
          executionStatus: "PENDING_EXECUTING",
          holdsSlot: true,
          inTaskQueue: false,
          inWorkerQueue: false,
          messageAttempt: 0,
        });
      } finally {
        releaseRunLock();
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a duplicate delivery of a starting or executing run keeps its slot and does not fail it",
    async ({ prisma, redisOptions }) => {
      const engine = createSweepingEngine(prisma, redisOptions);
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine);
        const run = await triggerRun(engine, prisma, environment, 1);
        expect(
          await waitUntil(
            async () => (await queueState(engine, admin, environment, run.id)).inWorkerQueue
          ),
          "run never reached the worker queue"
        ).toBe(true);
        const [dequeued] = await engine.dequeueFromWorkerQueue({
          consumerId: "test",
          workerQueue: "main",
        });

        const keys = engine.runQueue.keys;
        const deliverAgain = () =>
          admin.rpush(
            keys.workerQueueKey("main"),
            keys.messageKey(environment.organization.id, run.id)
          );
        const dequeueDuplicate = () =>
          engine.dequeueFromWorkerQueue({
            consumerId: "test",
            workerQueue: "main",
            blockingPopTimeoutSeconds: 1,
          });

        await deliverAgain();
        expect(await dequeueDuplicate()).toEqual([]);
        expect(await queueState(engine, admin, environment, run.id)).toMatchObject({
          executionStatus: "PENDING_EXECUTING",
          holdsSlot: true,
        });

        await engine.startRunAttempt({ runId: run.id, snapshotId: dequeued.snapshot.id });
        await deliverAgain();
        expect(await dequeueDuplicate()).toEqual([]);
        expect(await queueState(engine, admin, environment, run.id)).toMatchObject({
          executionStatus: "EXECUTING",
          holdsSlot: true,
        });
        const row = await prisma.taskRun.findUniqueOrThrow({ where: { id: run.id } });
        expect(row.status).toBe("EXECUTING");
      } finally {
        await engine.quit();
        await admin.quit();
      }
    }
  );
});
