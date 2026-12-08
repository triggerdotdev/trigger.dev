import { containerTestWithIsolatedRedis } from "@internal/testcontainers";
import { spawn } from "node:child_process";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { STRANDED_CHECK_MAX_WORKER_QUEUE_LENGTH } from "../../run-queue/index.js";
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

// A dequeue that fails after popping a run from its worker queue leaves the run QUEUED, holding its
// concurrency slot, on no queue. Each test strands a run with a real fault, checks the strand, and
// then checks the concurrency sweeper requeues the run so it can start.
describe("concurrency sweeper reclaims stranded runs", () => {
  for (const blockingPop of [true, false]) {
    containerTestWithIsolatedRedis(
      `Redis running out of memory right after the pop (blockingPop: ${blockingPop})`,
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

          // The pop still succeeds (it frees memory); the write that marks the run dequeued is refused.
          await exhaustRedisMemory(admin);
          await expect(
            engine.dequeueFromWorkerQueue({
              consumerId: "test",
              workerQueue: "main",
              blockingPop,
              blockingPopTimeoutSeconds: 1,
            })
          ).rejects.toThrow(/OOM/);
          await restoreRedisMemory(admin);
          expect(isStranded(await queueState(engine, admin, environment, run.id))).toBe(true);

          const dequeued = await dequeueWithin(engine, 15_000);
          expect(
            dequeued.map((d) => d.run.id),
            "stranded run was never requeued"
          ).toEqual([run.id]);
        } finally {
          await restoreRedisMemory(admin).catch(() => {});
          await engine.quit();
          await admin.quit();
        }
      }
    );
  }

  containerTestWithIsolatedRedis(
    "a run stranded behind a worker queue too long to scan is requeued once the list drains",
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

        await exhaustRedisMemory(admin);
        await expect(
          engine.dequeueFromWorkerQueue({
            consumerId: "test",
            workerQueue: "main",
            blockingPopTimeoutSeconds: 1,
          })
        ).rejects.toThrow(/OOM/);
        await restoreRedisMemory(admin);

        const workerQueueKey = engine.runQueue.keys.workerQueueKey("main");
        await admin.rpush(
          workerQueueKey,
          ...Array.from(
            { length: STRANDED_CHECK_MAX_WORKER_QUEUE_LENGTH + 1 },
            (_, i) => `backlog:${i}`
          )
        );
        const stranded = await queueState(engine, admin, environment, run.id);
        expect(isStranded(stranded)).toBe(true);

        // Too long to scan, so whether the run is in the list is unknown. Proving nothing happens:
        // four sweeps, each past the 1s confirmation window.
        await setTimeout(4_000);
        expect(await queueState(engine, admin, environment, run.id)).toEqual(stranded);

        // The backlog drains: the run is found stranded and requeued.
        await admin.del(workerQueueKey);
        const dequeued = await dequeueWithin(engine, 15_000);
        expect(
          dequeued.map((d) => d.run.id),
          "stranded run was never requeued"
        ).toEqual([run.id]);
      } finally {
        await restoreRedisMemory(admin).catch(() => {});
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "the dequeuing process is killed after the pop",
    async ({ prisma, redisOptions, postgresContainer }) => {
      const engine = createSweepingEngine(prisma, redisOptions);
      const admin = createQueueAdmin(redisOptions);
      let releaseRunLock = () => {};
      let child: ReturnType<typeof spawn> | undefined;
      try {
        const environment = await setupQueue(prisma, engine);
        const run = await triggerRun(engine, prisma, environment, 1);
        expect(
          await waitUntil(
            async () => (await queueState(engine, admin, environment, run.id)).inWorkerQueue
          ),
          "run never reached the worker queue"
        ).toBe(true);

        // Hold the run lock so the other process parks right after its pop, before any Postgres write.
        await new Promise<void>((lockHeld) => {
          void (engine as any).runLock.lock("test", [run.id], async () => {
            lockHeld();
            await new Promise<void>((release) => (releaseRunLock = release));
          });
        });

        child = spawn(
          process.execPath,
          ["--import", "tsx", path.join(__dirname, "helpers", "dequeueOnceProcess.ts")],
          {
            env: {
              ...process.env,
              DEQUEUE_ONCE_DATABASE_URL: postgresContainer.getConnectionUri(),
              DEQUEUE_ONCE_REDIS_OPTIONS: JSON.stringify(redisOptions),
            },
            // The package's own tsx: the repo root has an older one that can't load the engine.
            cwd: path.join(__dirname, "..", "..", ".."),
            stdio: "ignore",
          }
        );
        expect(
          await waitUntil(
            async () => (await queueState(engine, admin, environment, run.id)).markedDequeued,
            30_000
          ),
          "the other process never popped the run"
        ).toBe(true);
        const exited = new Promise((resolve) => child!.once("exit", resolve));
        child.kill("SIGKILL");
        await exited;
        releaseRunLock();
        expect(isStranded(await queueState(engine, admin, environment, run.id))).toBe(true);

        const dequeued = await dequeueWithin(engine, 15_000);
        expect(
          dequeued.map((d) => d.run.id),
          "stranded run was never requeued"
        ).toEqual([run.id]);
      } finally {
        releaseRunLock();
        child?.kill("SIGKILL");
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a Postgres error while starting the run, then Redis failing during the recovery",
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

        // The UPDATE that locks the run fails slowly, so Redis can run out of memory before the
        // dequeue's recovery tries to requeue the run.
        await prisma.$executeRawUnsafe(`
          CREATE FUNCTION fail_run_lock() RETURNS trigger AS $$
          BEGIN
            IF OLD."lockedAt" IS NULL AND NEW."lockedAt" IS NOT NULL THEN
              PERFORM pg_sleep(1.5);
              RAISE EXCEPTION 'injected failure';
            END IF;
            RETURN NEW;
          END $$ LANGUAGE plpgsql;`);
        await prisma.$executeRawUnsafe(
          `CREATE TRIGGER fail_run_lock BEFORE UPDATE ON "TaskRun" FOR EACH ROW EXECUTE FUNCTION fail_run_lock();`
        );
        const dequeue = engine
          .dequeueFromWorkerQueue({ consumerId: "test", workerQueue: "main" })
          .catch((error: Error) => error);
        expect(
          await waitUntil(
            async () => (await queueState(engine, admin, environment, run.id)).markedDequeued
          ),
          "run was never popped"
        ).toBe(true);
        await exhaustRedisMemory(admin);
        expect(await dequeue).toBeInstanceOf(Error);
        await restoreRedisMemory(admin);
        await prisma.$executeRawUnsafe(`DROP TRIGGER fail_run_lock ON "TaskRun";`);
        expect(isStranded(await queueState(engine, admin, environment, run.id))).toBe(true);

        const dequeued = await dequeueWithin(engine, 15_000);
        expect(
          dequeued.map((d) => d.run.id),
          "stranded run was never requeued"
        ).toEqual([run.id]);
      } finally {
        await restoreRedisMemory(admin).catch(() => {});
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a run on its last dequeue attempt is failed before its slot is released, so a failed write is retried",
    async ({ prisma, redisOptions }) => {
      const queueMetricOps: string[] = [];
      // Confirmation 0: one sighting of a stranded run reclaims it.
      const engine = createSweepingEngine(prisma, redisOptions, 0, {
        queueMetrics: {
          enabledSync: () => true,
          sampledSync: () => false,
          emit: (_shardKey, fields) => queueMetricOps.push(String(fields.op)),
          emitGauge: () => {},
        },
      });
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine);
        const run = await triggerRun(engine, prisma, environment, 1);
        const state = () => queueState(engine, admin, environment, run.id);
        expect(
          await waitUntil(async () => (await state()).inWorkerQueue),
          "run never reached the worker queue"
        ).toBe(true);

        // The first write that marks the run failed errors. A sequence counts the attempt, since it
        // is not rolled back with the failed transaction.
        await prisma.$executeRawUnsafe(`CREATE SEQUENCE fail_run_once_seq;`);
        await prisma.$executeRawUnsafe(`
          CREATE FUNCTION fail_run_once() RETURNS trigger AS $$
          BEGIN
            IF NEW.status::text = 'SYSTEM_FAILURE' AND OLD.status::text <> 'SYSTEM_FAILURE'
              AND nextval('fail_run_once_seq') = 1 THEN
              RAISE EXCEPTION 'injected failure';
            END IF;
            RETURN NEW;
          END $$ LANGUAGE plpgsql;`);
        await prisma.$executeRawUnsafe(
          `CREATE TRIGGER fail_run_once BEFORE UPDATE ON "TaskRun" FOR EACH ROW EXECUTE FUNCTION fail_run_once();`
        );

        // The run's last dequeue attempt (the harness allows 10), then strand it off its worker queue.
        const messageKey = engine.runQueue.keys.messageKey(environment.organization.id, run.id);
        const message = JSON.parse((await admin.get(messageKey))!);
        await admin.set(messageKey, JSON.stringify({ ...message, attempt: 9 }));
        await admin.lrem(engine.runQueue.keys.workerQueueKey("main"), 0, messageKey);
        expect(isStranded(await state())).toBe(true);

        expect(
          await waitUntil(async () => {
            const [{ is_called }] = await prisma.$queryRawUnsafe<{ is_called: boolean }[]>(
              `SELECT is_called FROM fail_run_once_seq;`
            );
            return is_called;
          }, 15_000),
          "the sweep never tried to fail the run"
        ).toBe(true);

        // The failed write left the run holding its slot, so a later sweep finds it and fails it.
        expect(
          await waitUntil(async () => {
            const { status } = await prisma.taskRun.findUniqueOrThrow({ where: { id: run.id } });
            return status === "SYSTEM_FAILURE" && !(await state()).holdsSlot;
          }, 15_000),
          "run was never failed, or still holds its slot"
        ).toBe(true);
        // Queue metrics count it as dead-lettered, as they would a run the nack dead-lettered. The
        // sweeper emits after systemFailure returns, which can be after the slot is released.
        expect(
          await waitUntil(async () => queueMetricOps.includes("dlq"), 15_000),
          "the sweep never counted the run as dead-lettered"
        ).toBe(true);
        expect(queueMetricOps.filter((op) => op === "dlq")).toHaveLength(1);
      } finally {
        await engine.quit();
        await admin.quit();
      }
    }
  );
});
