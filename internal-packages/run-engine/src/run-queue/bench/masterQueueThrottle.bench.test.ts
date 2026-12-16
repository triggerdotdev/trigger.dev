/**
 * Master-queue consumer benchmark: how many dequeue-script calls (EVALSHA) and Redis
 * commands K consumer ticks cost on a shard where most queues cannot dequeue.
 *
 * One shard, 500 envs x 3 queues:
 *   - AT_LIMIT  (300): env running == env limit. The selection strategy already drops these.
 *   - QUEUE_CAP (150): each queue at its own concurrency limit (1) with a backlog.
 *   - CHURN      (45): env one slot short of its limit; between ticks the harness acks what
 *                      was dequeued, so every tick the env has exactly one free slot.
 *   - BUSY        (5): plenty of capacity, 20 messages per queue.
 *
 * Commands are counted from INFO commandstats taken around each tick only, so the harness's
 * own pops/acks between ticks are excluded. "dequeued" must match across code versions.
 *
 * Run: pnpm run test:bench src/run-queue/bench/masterQueueThrottle.bench.test.ts
 * The result lands as JSON in `.bench/run-queue-master-queue-throttle.json` at the repo root.
 * Knobs: BENCH_TICKS (default 20), BENCH_TICK_MS (500), BENCH_COOLOFF_MS (1000).
 * Tick:cooloff defaults to 1:2, the prod ratio (5s interval, 10s cooloff).
 */
import { redisTest } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { Logger } from "@trigger.dev/core/logger";
import { Decimal } from "@trigger.dev/database";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { describe } from "vitest";
import { FairQueueSelectionStrategy } from "../fairQueueSelectionStrategy.js";
import { RunQueue } from "../index.js";
import { RunQueueFullKeyProducer } from "../keyProducer.js";

vi.setConfig({ testTimeout: 900_000 });

const TICKS = Number(process.env.BENCH_TICKS ?? 20);
const TICK_MS = Number(process.env.BENCH_TICK_MS ?? 500);
const COOLOFF_MS = Number(process.env.BENCH_COOLOFF_MS ?? 1000);
const OUT_DIR = process.env.BENCH_OUT_DIR ?? join(process.cwd(), "..", "..", ".bench");
const KEY_PREFIX = "runqueue:bench:";
const keys = new RunQueueFullKeyProducer();

type Shape = {
  kind: string;
  count: number;
  envLimit: number;
  running: number;
  queueLimit?: number;
  backlog: number;
};
const SHAPES: Shape[] = [
  { kind: "at_limit", count: 300, envLimit: 5, running: 5, backlog: 2 },
  { kind: "queue_cap", count: 150, envLimit: 25, running: 0, queueLimit: 1, backlog: 5 },
  { kind: "churn", count: 45, envLimit: 5, running: 4, backlog: 10 },
  { kind: "busy", count: 5, envLimit: 100, running: 0, backlog: 20 },
];

function envFor(kind: string, i: number, limit: number) {
  return {
    id: `e_${kind}_${i}`,
    type: "PRODUCTION" as const,
    maximumConcurrencyLimit: limit,
    concurrencyLimitBurstFactor: new Decimal(1.0),
    project: { id: `p_${kind}_${i}` },
    organization: { id: `o_${kind}_${i}` },
  };
}

async function commandStats(queue: RunQueue): Promise<Map<string, number>> {
  const info = await queue.redis.info("commandstats");
  const stats = new Map<string, number>();
  for (const m of info.matchAll(/^cmdstat_([^:]+):calls=(\d+)/gm)) stats.set(m[1]!, Number(m[2]));
  return stats;
}

describe("master queue consumer benchmark", () => {
  redisTest("K ticks over a mostly-blocked shard", async ({ redisContainer }) => {
    const redis = {
      keyPrefix: KEY_PREFIX,
      host: redisContainer.getHost(),
      port: redisContainer.getPort(),
    };
    const queue = new RunQueue({
      name: "rq",
      tracer: trace.getTracer("rq"),
      logger: new Logger("RunQueue", "error"),
      defaultEnvConcurrency: 10,
      retryOptions: { maxAttempts: 5 },
      keys,
      shardCount: 1,
      masterQueueConsumersDisabled: true,
      masterQueueCooloffPeriodMs: COOLOFF_MS,
      // Both off by default; this bench measures the skip. A queue refused at its own limit
      // cools off at once only with wake-ups on too.
      masterQueueSkipRefusedEnabled: () => true,
      slotWakeupsEnabled: () => true,
      workerOptions: { disabled: true },
      queueSelectionStrategy: new FairQueueSelectionStrategy({
        redis,
        keys,
        seed: "bench",
        parentQueueLimit: 2000,
        defaultEnvConcurrencyLimit: 10,
        // prod defaults (RUN_ENGINE_*_BIAS)
        biases: {
          concurrencyLimitBias: 0.75,
          availableCapacityBias: 0.3,
          queueAgeRandomization: 0.25,
        },
      }),
      redis,
    });

    try {
      const drainEnvs: ReturnType<typeof envFor>[] = [];
      for (const shape of SHAPES) {
        for (let i = 0; i < shape.count; i++) {
          const env = envFor(shape.kind, i, shape.envLimit);
          if (shape.kind === "churn" || shape.kind === "busy") drainEnvs.push(env);
          await queue.updateEnvConcurrencyLimits(env);
          const fakeRunning = Array.from(
            { length: shape.running },
            (_, r) => `held_${env.id}_${r}`
          );
          if (fakeRunning.length)
            await queue.redis.sadd(keys.envCurrentConcurrencyKey(env), ...fakeRunning);
          for (let q = 0; q < 3; q++) {
            const name = `task/q${q}`;
            if (shape.queueLimit !== undefined) {
              await queue.updateQueueConcurrencyLimits(env, name, shape.queueLimit);
              const held = `held_${env.id}_q${q}`;
              await queue.redis.sadd(keys.queueCurrentConcurrencyKey(env, name), held);
              await queue.redis.sadd(keys.envCurrentConcurrencyKey(env), held);
            }
            await Promise.all(
              Array.from({ length: shape.backlog }, (_, m) =>
                queue.enqueueMessage({
                  env,
                  message: {
                    runId: `r_${env.id}_${q}_${m}`,
                    taskIdentifier: name,
                    orgId: env.organization.id,
                    projectId: env.project.id,
                    environmentId: env.id,
                    environmentType: env.type,
                    queue: name,
                    timestamp: Date.now() - 60_000,
                    attempt: 0,
                  },
                  workerQueue: env.id,
                  skipDequeueProcessing: true,
                })
              )
            );
          }
        }
      }

      let evalsha = 0;
      let total = 0;
      let tickMs = 0;
      let dequeued = 0;
      const dequeuedByEnv = new Map<string, number>();
      const startedAt = performance.now();

      for (let tick = 0; tick < TICKS; tick++) {
        const before = await commandStats(queue);
        const t0 = performance.now();
        await queue.processMasterQueueForEnvironment(drainEnvs[0]!.id, 10);
        tickMs += performance.now() - t0;
        const after = await commandStats(queue);
        for (const [cmd, calls] of after) {
          if (cmd === "info") continue;
          const delta = calls - (before.get(cmd) ?? 0);
          total += delta;
          if (cmd === "evalsha" || cmd === "eval") evalsha += delta;
        }

        // Harness: pop what reached the worker queues and ack it (frees the churn slots).
        for (const env of drainEnvs) {
          for (;;) {
            const msg = await queue.dequeueMessageFromWorkerQueue("bench", env.id, {
              blockingPop: false,
            });
            if (!msg) break;
            dequeued++;
            dequeuedByEnv.set(env.id, (dequeuedByEnv.get(env.id) ?? 0) + 1);
            await queue.acknowledgeMessage(
              { orgId: env.organization.id, environmentId: env.id, messageId: msg.messageId },
              { skipDequeueProcessing: true }
            );
          }
        }

        const next = startedAt + (tick + 1) * TICK_MS;
        const wait = next - performance.now();
        if (wait > 0) await setTimeout(wait);
      }

      const result = {
        ticks: TICKS,
        tickMs: TICK_MS,
        cooloffMs: COOLOFF_MS,
        evalshaCalls: evalsha,
        totalCommands: total,
        dequeued,
        tickWallMs: Math.round(tickMs),
      };
      await mkdir(OUT_DIR, { recursive: true });
      await writeFile(
        join(OUT_DIR, "run-queue-master-queue-throttle.json"),
        JSON.stringify(result, null, 2)
      );
      // A churn env whose ack silently missed stays at its limit and drops out of later
      // sweeps, which would read as a saving. Every ack must free its slot (back to the 4
      // held runs), and every churn env must take one run per tick.
      for (const env of drainEnvs) {
        if (!env.id.startsWith("e_churn_")) continue;
        expect(await queue.operationalCurrentConcurrencyOfEnvironment(env), env.id).toBe(4);
        expect(dequeuedByEnv.get(env.id) ?? 0, env.id).toBe(TICKS);
      }
    } finally {
      await queue.quit();
    }
  });
});
