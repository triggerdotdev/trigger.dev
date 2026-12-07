import { containerTestWithIsolatedRedis } from "@internal/testcontainers";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { setTimeout } from "node:timers/promises";
import seedrandom from "seedrandom";
import {
  createQueueAdmin,
  createSweepingEngine,
  isStranded,
  queueState,
  setupQueue,
  triggerRun,
  waitUntil,
} from "./helpers/strandedRunHarness.js";

vi.setConfig({ testTimeout: 60_000 });

const RUN_COUNT = 4;
const MAX_CHECKS_PER_SWEEP = 2;

/** The deferred-check count a meter has recorded so far. */
async function deferredChecks(
  reader: PeriodicExportingMetricReader,
  exporter: InMemoryMetricExporter
) {
  await reader.forceFlush();
  const deferred = exporter
    .getMetrics()
    .flatMap((r) => r.scopeMetrics)
    .flatMap((s) => s.metrics)
    .find((m) => m.descriptor.name === "run_engine.stranded_check.deferred");
  const points = deferred?.dataPoints ?? [];
  return Number(points[points.length - 1]?.value ?? 0);
}

// In a backlog nearly every admitted run is a stranded-run candidate, and each check costs a snapshot
// read and a worker-queue scan, so one sweep checks at most `strandedRunMaxChecksPerSweep` of them.
describe("concurrency sweeper stranded-check budget", () => {
  containerTestWithIsolatedRedis(
    "a sweep checks at most its budget; the rest are deferred, not requeued, and later sweeps reach them",
    async ({ prisma, redisOptions }) => {
      const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
      const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
      const provider = new MeterProvider({ readers: [reader] });
      // Confirmation 0: one check of a stranded run requeues it. The scheduled scan is pushed out a
      // year so only the sweeps this test drives run.
      const engine = createSweepingEngine(prisma, redisOptions, 0, {
        concurrencySweeper: {
          scanSchedule: "0 0 1 1 *",
          strandedRunMaxChecksPerSweep: MAX_CHECKS_PER_SWEEP,
          strandedRunSampleRandom: seedrandom("stranded-check-budget"),
        },
        meter: provider.getMeter("run-engine-test"),
      });
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine, RUN_COUNT);
        const runIds: string[] = [];
        for (let i = 1; i <= RUN_COUNT; i++) {
          runIds.push((await triggerRun(engine, prisma, environment, i)).id);
        }
        const states = () =>
          Promise.all(runIds.map((runId) => queueState(engine, admin, environment, runId)));
        expect(
          await waitUntil(async () => (await states()).every((s) => s.inWorkerQueue)),
          "runs never reached the worker queue"
        ).toBe(true);

        // Take every run off the worker queue as a dequeue that dies after the pop would.
        const workerQueueKey = engine.runQueue.keys.workerQueueKey("main");
        for (const runId of runIds) {
          await admin.lrem(
            workerQueueKey,
            0,
            engine.runQueue.keys.messageKey(environment.organization.id, runId)
          );
        }
        const strandedBefore = await states();
        expect(strandedBefore.every(isStranded)).toBe(true);

        // The callback the run queue calls for each page of a sweep.
        const sweepCallback = engine.runQueue.options.concurrencySweeper!.callback;
        const strandedCount = async () => (await states()).filter(isStranded).length;

        // Sweep 1, in two pages: only the budget is checked (and so requeued).
        await sweepCallback(runIds.slice(0, 2), { sequence: 1 });
        await sweepCallback(runIds.slice(2), { sequence: 1 });
        const afterFirst = await states();
        expect(afterFirst.filter(isStranded)).toHaveLength(RUN_COUNT - MAX_CHECKS_PER_SWEEP);
        // The deferred runs are untouched: still stranded, same attempt, no copy on any queue.
        for (const [i, state] of afterFirst.entries()) {
          if (isStranded(state)) expect(state).toEqual(strandedBefore[i]);
        }

        // A page from an older sweep that arrives late checks nothing.
        await sweepCallback(runIds, { sequence: 0 });
        expect(await strandedCount()).toBe(RUN_COUNT - MAX_CHECKS_PER_SWEEP);

        await reader.forceFlush();
        const deferred = exporter
          .getMetrics()
          .flatMap((r) => r.scopeMetrics)
          .flatMap((s) => s.metrics)
          .find((m) => m.descriptor.name === "run_engine.stranded_check.deferred");
        expect(deferred?.dataPoints).toHaveLength(1);
        expect(deferred?.dataPoints[0]?.attributes).toEqual({});
        // Two from sweep 1 and four from the late page.
        expect(deferred?.dataPoints[0]?.value).toBe(RUN_COUNT - MAX_CHECKS_PER_SWEEP + RUN_COUNT);

        // Later sweeps check a different sample each time, so the deferred runs are reached. Each
        // remaining run is checked with probability 1/2 per sweep; the seeded sampling makes the
        // number of sweeps fixed.
        let sequence = 1;
        let remaining = await strandedCount();
        while (remaining > 0 && sequence < 41) {
          sequence++;
          await sweepCallback(runIds, { sequence });
          const now = await strandedCount();
          expect(remaining - now).toBeLessThanOrEqual(MAX_CHECKS_PER_SWEEP);
          remaining = now;
        }
        expect(remaining, `runs still stranded after ${sequence} sweeps`).toBe(0);
      } finally {
        await engine.quit();
        await admin.quit();
        await provider.shutdown();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "at 10x the budget a suspect is rechecked the next sweep, on whichever process runs it: a stranded one is requeued, a healthy one is not",
    async ({ prisma, redisOptions }) => {
      const confirmMs = 50;
      // One seeded sequence shared by both processes, so the sampling is the same on every run.
      const random = seedrandom("stranded-check-suspects");
      // Two processes on the same Redis and database; the sweeps alternate between them, as the
      // scheduled sweep job lands on whichever process picks it up.
      const createEngine = () =>
        createSweepingEngine(prisma, redisOptions, confirmMs, {
          concurrencySweeper: {
            scanSchedule: "0 0 1 1 *",
            strandedRunMaxChecksPerSweep: 1,
            strandedRunSampleRandom: random,
          },
        });
      const engine = createEngine();
      const otherEngine = createEngine();
      const admin = createQueueAdmin(redisOptions);
      try {
        // Ten admitted runs (the environment's limit) against a budget of one check per sweep.
        const environment = await setupQueue(prisma, engine, 10);
        const runIds: string[] = [];
        for (let i = 1; i <= 10; i++) {
          runIds.push((await triggerRun(engine, prisma, environment, i)).id);
        }
        const state = (runId: string) => queueState(engine, admin, environment, runId);
        expect(
          await waitUntil(async () => {
            const states = await Promise.all(runIds.map(state));
            return states.every((s) => s.inWorkerQueue);
          }),
          "runs never reached the worker queue"
        ).toBe(true);

        // Three runs stranded for good, and one that is only off its list for a moment.
        const workerQueueKey = engine.runQueue.keys.workerQueueKey("main");
        const messageKey = (runId: string) =>
          engine.runQueue.keys.messageKey(environment.organization.id, runId);
        const stranded = runIds.slice(0, 3);
        const transient = runIds[3]!;
        for (const runId of [...stranded, transient]) {
          await admin.lrem(workerQueueKey, 0, messageKey(runId));
          expect(isStranded(await state(runId))).toBe(true);
        }

        const suspectsKey = engine.runQueue.keys.strandedSuspectsKey();
        const recordedSuspects = async () =>
          new Set((await admin.zrange(suspectsKey, 0, -1)).map((member) => member.split(":")[0]));
        const sweepCallbacks = [engine, otherEngine].map(
          (e) => e.runQueue.options.concurrencySweeper!.callback
        );

        const sightedAt = new Map<string, number>();
        const requeuedAt = new Map<string, number>();
        let transientRestored: Awaited<ReturnType<typeof state>> | undefined;
        let transientCleared = false;
        let sequence = 0;
        // About one sampled check per 10 candidates, so a first sighting takes ~10 sweeps per run.
        while ((requeuedAt.size < stranded.length || !transientCleared) && sequence < 200) {
          sequence++;
          // Past the confirmation window since the previous sweep.
          await setTimeout(confirmMs + 10);
          await sweepCallbacks[sequence % 2]!(runIds, { sequence });

          for (const runId of stranded) {
            if (requeuedAt.has(runId)) continue;
            if (isStranded(await state(runId))) {
              // The deadline: requeued on the sweep right after the first sighting.
              expect(
                sightedAt.get(runId),
                `run sighted at sweep ${sightedAt.get(runId)} still stranded at sweep ${sequence}`
              ).not.toBe(sequence - 1);
              continue;
            }
            requeuedAt.set(runId, sequence);
          }
          if (transientRestored && !transientCleared) {
            // Rechecked this sweep: found on its list, so the suspect is dropped and nothing moved.
            expect(await state(transient)).toEqual(transientRestored);
            expect(
              await admin.lpos(workerQueueKey, messageKey(transient), "COUNT", 0)
            ).toHaveLength(1);
            expect((await recordedSuspects()).has(transient), "transient suspect kept").toBe(false);
            transientCleared = true;
          }

          for (const runId of await recordedSuspects()) {
            if (sightedAt.has(runId)) continue;
            sightedAt.set(runId, sequence);
            if (runId === transient) {
              // Back on its list before the next sweep, as a dequeue that was only slow would be.
              await admin.rpush(workerQueueKey, messageKey(transient));
              transientRestored = await state(transient);
            }
          }
        }

        // The deadline: requeued on the sweep right after the first sighting, whatever the sampling.
        for (const runId of stranded) {
          expect(
            sightedAt.get(runId),
            `run ${runId} never sighted in ${sequence} sweeps`
          ).toBeDefined();
          expect(requeuedAt.get(runId), `run ${runId} sighted at ${sightedAt.get(runId)}`).toBe(
            sightedAt.get(runId)! + 1
          );
        }
        expect(transientCleared, `transient run sighted at ${sightedAt.get(transient)}`).toBe(true);
        expect(sightedAt.has(transient)).toBe(true);
      } finally {
        await engine.quit();
        await otherEngine.quit();
        await admin.quit();
      }
    }
  );
  containerTestWithIsolatedRedis(
    "with more suspects than the reserved half, the oldest are rechecked first",
    async ({ prisma, redisOptions }) => {
      const confirmMs = 500;
      // Budget 2: one check reserved for suspects, one for sampling, which never fires here.
      const engine = createSweepingEngine(prisma, redisOptions, confirmMs, {
        concurrencySweeper: {
          scanSchedule: "0 0 1 1 *",
          strandedRunMaxChecksPerSweep: 2,
          strandedRunSampleRandom: () => 0.99,
        },
      });
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine, 3);
        const runIds: string[] = [];
        for (let i = 1; i <= 3; i++) {
          runIds.push((await triggerRun(engine, prisma, environment, i)).id);
        }
        const state = (runId: string) => queueState(engine, admin, environment, runId);
        expect(
          await waitUntil(async () =>
            (await Promise.all(runIds.map(state))).every((s) => s.inWorkerQueue)
          ),
          "runs never reached the worker queue"
        ).toBe(true);

        // All three stranded, each already a suspect past its confirmation window; the first is
        // the oldest suspect and the last the newest.
        const workerQueueKey = engine.runQueue.keys.workerQueueKey("main");
        const suspectsKey = engine.runQueue.keys.strandedSuspectsKey();
        const firstSeen = Date.now() - 10 * confirmMs;
        for (const [i, runId] of runIds.entries()) {
          await admin.lrem(
            workerQueueKey,
            0,
            engine.runQueue.keys.messageKey(environment.organization.id, runId)
          );
          const data = await engine.getRunExecutionData({ runId });
          await admin.zadd(suspectsKey, firstSeen + i, `${runId}:${data!.snapshot.id}`);
          expect(isStranded(await state(runId))).toBe(true);
        }
        // A large previous sweep, so the sampled half checks nothing.
        await engine.runQueue.recordStrandedSweepCandidates(1_000);

        await engine.runQueue.options.concurrencySweeper!.callback(runIds, { sequence: 1 });

        const stranded = await Promise.all(
          runIds.map(async (runId) => isStranded(await state(runId)))
        );
        expect(stranded, "only the oldest suspect is rechecked and requeued").toEqual([
          false,
          true,
          true,
        ]);
      } finally {
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a suspect whose run is no longer a candidate is dropped after a full sweep and stops taking the budget",
    async ({ prisma, redisOptions }) => {
      // Budget 1, all of it reserved while a suspect is recorded. Confirmation 0: one check of a
      // stranded run requeues it. Any sample at rate 1 is taken.
      const engine = createSweepingEngine(prisma, redisOptions, 0, {
        concurrencySweeper: {
          scanSchedule: "0 0 1 1 *",
          strandedRunMaxChecksPerSweep: 1,
          strandedRunSampleRandom: () => 0.99,
        },
      });
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine, 1);
        const runId = (await triggerRun(engine, prisma, environment, 1)).id;
        const state = () => queueState(engine, admin, environment, runId);
        expect(
          await waitUntil(async () => (await state()).inWorkerQueue),
          "run never reached the worker queue"
        ).toBe(true);
        await admin.lrem(
          engine.runQueue.keys.workerQueueKey("main"),
          0,
          engine.runQueue.keys.messageKey(environment.organization.id, runId)
        );
        expect(isStranded(await state())).toBe(true);

        // A suspect left by a run that has since started: it holds no slot, so no sweep meets it.
        const suspectsKey = engine.runQueue.keys.strandedSuspectsKey();
        await admin.zadd(suspectsKey, Date.now() - 60_000, "run_started:snapshot_1");

        const sweep = () => engine.runQueue["scanConcurrencySets"]();
        await sweep();
        expect(await admin.zrange(suspectsKey, 0, -1), "started run's suspect kept").toEqual([]);
        // The first sweep's only check was reserved for that suspect; the next one samples.
        await sweep();
        expect(isStranded(await state()), "stranded run never checked").toBe(false);
      } finally {
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a sweep that fails on one set keeps the suspects it never met",
    async ({ prisma, redisOptions }) => {
      const engine = createSweepingEngine(prisma, redisOptions, 60_000, {
        concurrencySweeper: { scanSchedule: "0 0 1 1 *", strandedRunMaxChecksPerSweep: 2 },
      });
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine);
        const { id: runId } = await triggerRun(engine, prisma, environment, 1);
        expect(
          await waitUntil(
            async () => (await queueState(engine, admin, environment, runId)).inWorkerQueue
          ),
          "run never reached the worker queue"
        ).toBe(true);

        // A suspect the sweep will not meet, as if its run sat on the page that fails.
        const suspectsKey = engine.runQueue.keys.strandedSuspectsKey();
        const suspect = "run_unvisited:snapshot_1";
        await admin.zadd(suspectsKey, Date.now() - 60_000, suspect);
        // A second concurrency set holding the run, plus a member Postgres rejects (a NUL byte): that
        // set's page fails, while the run's own set completes and starts the sweep's budget.
        const concurrencySets = await admin.keys(
          engine.runQueue.keys.currentConcurrencySetKeyScanPattern()
        );
        expect(concurrencySets, "the run holds no concurrency slot").toHaveLength(1);
        const brokenSetKey = concurrencySets[0]!
          .slice((admin.options.keyPrefix ?? "").length)
          .replace(":queue:", ":queue:broken-");
        await admin.sadd(brokenSetKey, runId, "run_broken\u0000");

        const sweep = () => engine.runQueue["scanConcurrencySets"]();
        await sweep();
        expect(
          await admin.zrange(suspectsKey, 0, -1),
          "suspect dropped by a partial sweep"
        ).toEqual([suspect]);

        // Once a sweep completes, the unmet suspect is dropped.
        await admin.del(brokenSetKey);
        await sweep();
        expect(await admin.zrange(suspectsKey, 0, -1), "suspect kept after a full sweep").toEqual(
          []
        );
      } finally {
        await engine.quit();
        await admin.quit();
      }
    }
  );

  containerTestWithIsolatedRedis(
    "a process that has not swept before samples at the rate of the last sweep on any process",
    async ({ prisma, redisOptions }) => {
      const runCount = 10;
      const maxChecks = 4;
      const sweeper = {
        scanSchedule: "0 0 1 1 *",
        strandedRunMaxChecksPerSweep: maxChecks,
        // Below 1, above maxChecks / runCount: a sample is taken only at rate 1.
        strandedRunSampleRandom: () => 0.5,
      };
      const engine = createSweepingEngine(prisma, redisOptions, 60_000, {
        concurrencySweeper: sweeper,
      });
      const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
      const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
      const provider = new MeterProvider({ readers: [reader] });
      const freshEngine = createSweepingEngine(prisma, redisOptions, 60_000, {
        concurrencySweeper: sweeper,
        meter: provider.getMeter("run-engine-test"),
      });
      const admin = createQueueAdmin(redisOptions);
      try {
        const environment = await setupQueue(prisma, engine, runCount);
        const runIds: string[] = [];
        for (let i = 1; i <= runCount; i++) {
          runIds.push((await triggerRun(engine, prisma, environment, i)).id);
        }
        expect(
          await waitUntil(async () =>
            (
              await Promise.all(
                runIds.map((runId) => queueState(engine, admin, environment, runId))
              )
            ).every((s) => s.inWorkerQueue)
          ),
          "runs never reached the worker queue"
        ).toBe(true);

        // One process runs a full sweep, which records its candidate count when it completes.
        await engine.runQueue["scanConcurrencySets"]();
        expect(
          (await engine.runQueue.readStrandedSweepState(1)).lastSweepCandidates,
          "the completed sweep's candidate count"
        ).toBe(runCount);

        // The next sweep lands on a process that has never swept: it samples at maxChecks / runCount,
        // so none of the ten is checked, instead of the first four at rate 1.
        await freshEngine.runQueue.options.concurrencySweeper!.callback(runIds, { sequence: 1 });
        expect(await deferredChecks(reader, exporter)).toBe(runCount);
      } finally {
        await engine.quit();
        await freshEngine.quit();
        await admin.quit();
        await provider.shutdown();
      }
    }
  );
});
