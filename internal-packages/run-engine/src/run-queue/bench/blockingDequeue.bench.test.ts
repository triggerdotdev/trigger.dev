/**
 * Connection-churn benchmark for blocking worker-queue dequeues.
 *
 * Drives RunQueue.dequeueMessageFromWorkerQueues (blockingPop: true) against a testcontainers
 * Redis with a password set, so each new connection pays AUTH like prod (no TLS here, so the
 * handshake cost prod pays is not measured). Two phases:
 *   - messages: BENCH_MESSAGES runs sit in the worker queue, popped by BENCH_CONCURRENCY loops
 *   - timeouts: BENCH_TIMEOUTS pops on an empty queue, each waiting out a 1s BLPOP
 *
 * For each phase it reports the Redis-side delta of total_connections_received and the
 * commandstats calls for auth / info / blpop / quit, Redis main-thread CPU per pop, plus wall time.
 * In the timeouts phase the CPU figure is mostly Redis background work over the seconds of waiting,
 * not pop cost; compare the messages phase. The info count excludes
 * the benchmark's own INFO snapshot.
 *
 * Run on demand: `pnpm run test:bench src/run-queue/bench/blockingDequeue.bench.test.ts`
 * Knobs (defaults): BENCH_MESSAGES (1000), BENCH_TIMEOUTS (50), BENCH_CONCURRENCY (10).
 */
import { createRedisClient, type Redis } from "@internal/redis";
import { redisTest } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { Decimal } from "@trigger.dev/database";
import { describe } from "vitest";
import { FairQueueSelectionStrategy } from "../fairQueueSelectionStrategy.js";
import { RunQueue } from "../index.js";
import { RunQueueFullKeyProducer } from "../keyProducer.js";

vi.setConfig({ testTimeout: 900_000 });

const MESSAGES = Number(process.env.BENCH_MESSAGES ?? 1000);
const TIMEOUTS = Number(process.env.BENCH_TIMEOUTS ?? 50);
const CONCURRENCY = Number(process.env.BENCH_CONCURRENCY ?? 10);
const PASSWORD = "bench";
const KEY_PREFIX = "runqueue:bench:";
const QUEUE = "task/bench-task";
const keys = new RunQueueFullKeyProducer();

const env = {
  id: "e-bench",
  type: "PRODUCTION" as const,
  maximumConcurrencyLimit: 100_000,
  concurrencyLimitBurstFactor: new Decimal(1.0),
  project: { id: "p-bench" },
  organization: { id: "o-bench" },
};

async function snapshot(admin: Redis) {
  const info = (await admin.call("INFO", "stats", "commandstats", "cpu")) as string;
  const cpu = (key: string) => Number(new RegExp(`${key}:([0-9.]+)`).exec(info)?.[1] ?? 0);
  const calls = (cmd: string) =>
    Number(new RegExp(`cmdstat_${cmd}:calls=(\\d+)`).exec(info)?.[1] ?? 0);
  return {
    connections: Number(/total_connections_received:(\d+)/.exec(info)![1]),
    auth: calls("auth"),
    info: calls("info"),
    blpop: calls("blpop"),
    quit: calls("quit"),
    mainThreadCpuSeconds: cpu("used_cpu_user_main_thread") + cpu("used_cpu_sys_main_thread"),
  };
}

async function runPhase(
  admin: Redis,
  phase: string,
  total: number,
  pop: () => Promise<unknown>,
  expectMessage: boolean
) {
  const before = await snapshot(admin);
  const startedAt = performance.now();
  let remaining = total;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (remaining > 0) {
        remaining--;
        const message = await pop();
        if (Boolean(message) !== expectMessage) {
          throw new Error(`benchmark invariant broken in ${phase}: unexpected pop result`);
        }
      }
    })
  );
  const wallMs = Math.round(performance.now() - startedAt);
  // Give the fire-and-forget QUITs of the old code time to land before reading the counters
  await new Promise((resolve) => setTimeout(resolve, 500));
  const after = await snapshot(admin);
  return {
    phase,
    pops: total,
    connections: after.connections - before.connections,
    auth: after.auth - before.auth,
    info: after.info - before.info - 1,
    blpop: after.blpop - before.blpop,
    quit: after.quit - before.quit,
    serverMainThreadCpuUsPerPop: Math.round(
      ((after.mainThreadCpuSeconds - before.mainThreadCpuSeconds) * 1e6) / total
    ),
    wallMs,
  };
}

describe("run-queue blocking dequeue connection benchmark", () => {
  redisTest("blocking pops with messages and with timeouts", async ({ redisContainer }) => {
    const host = redisContainer.getHost();
    const port = redisContainer.getPort();
    const admin = createRedisClient({ host, port });
    await admin.config("SET", "requirepass", PASSWORD);

    const redis = { keyPrefix: KEY_PREFIX, host, port, password: PASSWORD };
    const queue = new RunQueue({
      name: "rq",
      tracer: trace.getTracer("rq"),
      defaultEnvConcurrency: 100_000,
      keys,
      masterQueueConsumersDisabled: true,
      blockingPopPoolEnabled: () => true,
      blockingPopDeadlineEnabled: () => true,
      queueSelectionStrategy: new FairQueueSelectionStrategy({ redis, keys }),
      redis,
    });

    try {
      await queue.updateQueueConcurrencyLimits(env, QUEUE, 100_000);
      for (let i = 0; i < MESSAGES; i++) {
        await queue.enqueueMessage({
          env,
          message: {
            runId: `r${i}`,
            taskIdentifier: QUEUE,
            orgId: env.organization.id,
            projectId: env.project.id,
            environmentId: env.id,
            environmentType: env.type,
            queue: QUEUE,
            timestamp: Date.now() - 1000,
            attempt: 0,
          },
          workerQueue: "main",
        });
      }
      const workerQueueKey = keys.workerQueueKey("main");
      for (let i = 0; i < 1000 && (await queue.redis.llen(workerQueueKey)) < MESSAGES; i++) {
        await queue.processMasterQueueForEnvironment(env.id, MESSAGES);
      }
      expect(await queue.redis.llen(workerQueueKey)).toBe(MESSAGES);

      const pop = () =>
        queue.dequeueMessageFromWorkerQueues("bench", [{ queue: "main", weight: 1 }], {
          blockingPop: true,
          blockingPopTimeoutSeconds: 1,
        });

      const results = [
        await runPhase(admin, "messages", MESSAGES, pop, true),
        await runPhase(admin, "timeouts", TIMEOUTS, pop, false),
      ];
      // console.log output does not reach the terminal under this config, so write to stdout
      process.stdout.write(
        `\nblocking dequeue benchmark (concurrency ${CONCURRENCY})\n` +
          results.map((row) => JSON.stringify(row)).join("\n") +
          "\n"
      );
    } finally {
      await queue.quit();
      await admin.quit();
    }
  });
});
