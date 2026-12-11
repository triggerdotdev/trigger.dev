import { createRedisClient } from "@internal/redis";
import { setTimeout } from "node:timers/promises";
import { isolatedRedisTest, redisTest } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { Decimal } from "@trigger.dev/database";
import { FairQueueSelectionStrategy } from "../fairQueueSelectionStrategy.js";
import { RunQueue } from "../index.js";
import { RunQueueFullKeyProducer } from "../keyProducer.js";
import type { InputPayload } from "../types.js";
import { WorkerQueueResolver } from "../workerQueueResolver.js";
import { Logger } from "@trigger.dev/core/logger";

const keyPrefix = "runqueue:test:";
const keys = new RunQueueFullKeyProducer();
const taskQueue = "task/my-task";

const env = {
  id: "e1234",
  type: "PRODUCTION" as const,
  maximumConcurrencyLimit: 100,
  concurrencyLimitBurstFactor: new Decimal(1.0),
  project: { id: "p1234" },
  organization: { id: "o1234" },
};

function message(runId: string): InputPayload {
  return {
    runId,
    taskIdentifier: taskQueue,
    orgId: env.organization.id,
    projectId: env.project.id,
    environmentId: env.id,
    environmentType: "PRODUCTION",
    queue: taskQueue,
    timestamp: Date.now(),
    attempt: 0,
  };
}

/** RPUSH calls Redis has refused since its stats were last reset. */
async function failedPushes(admin: ReturnType<typeof createRedisClient>) {
  const stats = await admin.info("commandstats");
  const match = /cmdstat_rpush:.*failed_calls=(\d+)/.exec(stats);
  return match ? Number(match[1]) : 0;
}

function createQueue(
  redisOptions: { host: string; port: number },
  workerQueueOverrides?: string,
  withTtl = false
) {
  const redis = { keyPrefix, ...redisOptions };
  return new RunQueue({
    name: "rq",
    tracer: trace.getTracer("rq"),
    workers: 1,
    defaultEnvConcurrency: 100,
    dequeueBlockingTimeoutSeconds: 1,
    masterQueueConsumersDisabled: true,
    retryOptions: { maxAttempts: 5, factor: 1.1, minTimeoutInMs: 50, maxTimeoutInMs: 200 },
    keys,
    queueSelectionStrategy: new FairQueueSelectionStrategy({ redis, keys }),
    redis,
    workerQueueOverrides,
    // Runs with a TTL go through the separate *WithTtl enqueue scripts.
    ttlSystem: withTtl
      ? {
          consumersDisabled: true,
          workerQueueSuffix: "ttl-worker:{queue:ttl-expiration:}queue",
          workerItemsSuffix: "ttl-worker:{queue:ttl-expiration:}items",
        }
      : undefined,
  });
}

vi.setConfig({ testTimeout: 60_000 });

describe("RunQueue worker queue push", () => {
  /**
   * Every run is either in its task queue holding no slot, or on the worker queue exactly once
   * holding a slot.
   */
  async function expectNoLeakedRuns(
    admin: ReturnType<typeof createRedisClient>,
    runIds: string[],
    workerQueueName: string,
    taskQueueKey: string
  ) {
    const holdingSlot = await admin.smembers(keys.envCurrentConcurrencyKey(env));
    const workerQueueKey = keys.workerQueueKey(workerQueueName);
    const onWorkerQueue =
      (await admin.type(workerQueueKey)) === "list"
        ? await admin.lrange(workerQueueKey, 0, -1)
        : [];
    const inTaskQueue = await admin.zrange(taskQueueKey, 0, -1);
    const pushed = (runId: string) =>
      onWorkerQueue.includes(keys.messageKey(env.organization.id, runId));

    expect(
      holdingSlot.filter((runId) => !pushed(runId)),
      "hold a slot, on no worker queue"
    ).toEqual([]);
    expect(
      runIds.filter((runId) => !pushed(runId) && !inTaskQueue.includes(runId)),
      "in neither their task queue nor a worker queue"
    ).toEqual([]);
    expect(
      runIds.filter((runId) => pushed(runId) && inTaskQueue.includes(runId)),
      "queued and pushed"
    ).toEqual([]);
    expect(
      runIds.filter((runId) => pushed(runId) && !holdingSlot.includes(runId)),
      "pushed without holding a slot"
    ).toEqual([]);
    expect(new Set(onWorkerQueue).size, "pushed more than once").toBe(onWorkerQueue.length);
  }

  // Redis refuses memory-growing writes once maxmemory is hit, but a script that has already
  // written keeps going. The dequeue script takes the slot, so a push made afterwards in a
  // separate call fails and the run holds a slot without being in any queue.
  isolatedRedisTest(
    "no run holds a concurrency slot off its worker queue when Redis is out of memory",
    async ({ redisContainer }) => {
      const redisOptions = { host: redisContainer.getHost(), port: redisContainer.getPort() };
      const admin = createRedisClient({ keyPrefix, ...redisOptions });
      const queue = createQueue(redisOptions);
      const runIds = Array.from({ length: 10 }, (_, i) => `r${i}`);

      try {
        for (const runId of runIds) {
          await queue.enqueueMessage({
            env,
            message: message(runId),
            workerQueue: "us-east-1",
            skipDequeueProcessing: true,
          });
        }
        // Nothing may be admitted before Redis runs out of memory, or the test proves nothing.
        expect(await admin.zcard(keys.queueKey(env, taskQueue))).toBe(runIds.length);

        await admin.config("SET", "maxmemory-policy", "noeviction");
        await admin.config("SET", "maxmemory", "1");
        await queue.processMasterQueueForEnvironment(env.id, 10).catch(() => {});
        await admin.config("SET", "maxmemory", "0");

        await expectNoLeakedRuns(admin, runIds, "us-east-1", keys.queueKey(env, taskQueue));
      } finally {
        await admin.config("SET", "maxmemory", "0").catch(() => {});
        await queue.quit();
        await admin.quit();
      }
    }
  );

  // A push that fails inside the script must not leave the slot taken: Redis keeps a script's
  // earlier writes when a later command fails.
  for (const concurrencyKey of [undefined, "ck-a"]) {
    redisTest(
      `no run holds a concurrency slot off its worker queue when the push is refused (${
        concurrencyKey ? "concurrency key queue" : "plain queue"
      })`,
      async ({ redisContainer }) => {
        const redisOptions = { host: redisContainer.getHost(), port: redisContainer.getPort() };
        const admin = createRedisClient({ keyPrefix, ...redisOptions });
        const queue = createQueue(redisOptions);
        // Queued in the reverse of their ID order: runs that tie on one score come back in ID
        // order, so a lost order shows.
        const runIds = ["r2", "r1", "r0"];
        const taskQueueKey = keys.queueKey(env, taskQueue, concurrencyKey);
        const queuedAt = Date.now() - 1_000;

        try {
          for (const [i, runId] of runIds.entries()) {
            await queue.enqueueMessage({
              env,
              message: { ...message(runId), concurrencyKey, timestamp: queuedAt + i },
              workerQueue: "us-east-1",
              skipDequeueProcessing: true,
            });
          }

          // Any key of the wrong type makes RPUSH fail with WRONGTYPE.
          await admin.set(keys.workerQueueKey("us-east-1"), "not a list");
          await admin.config("RESETSTAT");
          await queue.processMasterQueueForEnvironment(env.id, 10).catch(() => {});

          await expectNoLeakedRuns(admin, runIds, "us-east-1", taskQueueKey);
          expect(await admin.zcard(taskQueueKey)).toBe(runIds.length);
          // One push per worker queue per call: once it refuses, later runs for it are deferred
          // without a push.
          expect(await failedPushes(admin), "refused pushes in one call").toBe(1);

          // Once the key is fixed, the same runs dequeue normally after their retry delay.
          await admin.del(keys.workerQueueKey("us-east-1"));
          const deadline = performance.now() + 10_000;
          while (
            (await admin.llen(keys.workerQueueKey("us-east-1"))) < runIds.length &&
            performance.now() < deadline
          ) {
            await queue.processMasterQueueForEnvironment(env.id, 10);
            await setTimeout(100);
          }
          expect(
            await admin.llen(keys.workerQueueKey("us-east-1")),
            "runs never dequeued after the worker queue was fixed"
          ).toBe(runIds.length);
          await expectNoLeakedRuns(admin, runIds, "us-east-1", taskQueueKey);
          if (!concurrencyKey) {
            // Runs refused in the same call keep their order. A concurrency key queue reads one
            // run per key per call, so it has no such batch.
            expect(await admin.lrange(keys.workerQueueKey("us-east-1"), 0, -1)).toEqual(
              runIds.map((runId) => keys.messageKey(env.organization.id, runId))
            );
          }
        } finally {
          await queue.quit();
          await admin.quit();
        }
      }
    );
  }

  // Concurrency key variants refused in one call keep their order: the index takes each run's own
  // retry deadline. Key names sort opposite to the runs' order, so a shared deadline shows.
  redisTest(
    "concurrency key variants refused in the same call keep their order",
    async ({ redisContainer }) => {
      const redisOptions = { host: redisContainer.getHost(), port: redisContainer.getPort() };
      const admin = createRedisClient({ keyPrefix, ...redisOptions });
      const queue = createQueue(redisOptions);
      const runs = [
        { runId: "older", concurrencyKey: "ck-z" },
        { runId: "newer", concurrencyKey: "ck-a" },
      ];
      const workerQueueKey = keys.workerQueueKey("us-east-1");
      const queuedAt = Date.now() - 1_000;

      try {
        for (const [i, { runId, concurrencyKey }] of runs.entries()) {
          await queue.enqueueMessage({
            env,
            message: { ...message(runId), concurrencyKey, timestamp: queuedAt + i },
            workerQueue: "us-east-1",
            skipDequeueProcessing: true,
          });
        }

        const retryScores = async () =>
          Promise.all(
            runs.map(({ runId, concurrencyKey }) =>
              admin.zscore(keys.queueKey(env, taskQueue, concurrencyKey), runId)
            )
          );

        await admin.set(workerQueueKey, "not a list");
        const refusedAt = Date.now();
        await queue.processMasterQueueForEnvironment(env.id, 10).catch(() => {});
        // Both runs must have been refused and deferred, or the order below proves nothing.
        expect(
          (await retryScores()).every((score) => score !== null && Number(score) > refusedAt),
          "both runs deferred to a retry deadline"
        ).toBe(true);
        await admin.del(workerQueueKey);

        // Wait until both deferred runs are due, then dequeue them together.
        const deadline = performance.now() + 10_000;
        while (
          (await retryScores()).some((score) => Number(score) > Date.now()) &&
          performance.now() < deadline
        ) {
          await setTimeout(20);
        }
        expect(
          (await retryScores()).every((score) => Number(score) <= Date.now()),
          "deferred runs never became due"
        ).toBe(true);
        await queue.processMasterQueueForEnvironment(env.id, 10);

        expect(await admin.lrange(workerQueueKey, 0, -1)).toEqual(
          runs.map(({ runId }) => keys.messageKey(env.organization.id, runId))
        );
      } finally {
        await queue.quit();
        await admin.quit();
      }
    }
  );

  // Runs whose push keeps failing must not pin the read window: a run for a healthy worker
  // queue queued behind them still starts.
  // Concurrency key arrivals go through a separate enqueue script when they have a TTL. Runs that
  // finish on a backed-off key rebuild its index score too.
  for (const [concurrencyKeys, arrivalsWithTtl, acksBetweenCalls] of [
    [false, false, false],
    [true, false, false],
    [true, true, false],
    [true, false, true],
  ]) {
    redisTest(
      `a refused destination does not starve runs for a healthy one (${
        concurrencyKeys ? "concurrency key queue" : "plain queue"
      }${arrivalsWithTtl ? ", arrivals with TTL" : ""}${
        acksBetweenCalls ? ", runs finishing on the refused keys" : ""
      })`,
      async ({ redisContainer }) => {
        const redisOptions = { host: redisContainer.getHost(), port: redisContainer.getPort() };
        const admin = createRedisClient({ keyPrefix, ...redisOptions });
        const queue = createQueue(redisOptions, undefined, arrivalsWithTtl);
        // A plain call reads maxCount runs; a concurrency key call reads 3 x maxCount sub-queues.
        const maxCount = concurrencyKeys ? 1 : 5;
        const refusedRunIds = Array.from(
          { length: concurrencyKeys ? 3 : maxCount },
          (_, i) => `refused-${i}`
        );
        const startedAt = Date.now();
        const calls = 3;
        const runningRunId = (call: number, i: number) => `running-${call}-${i}`;

        try {
          if (acksBetweenCalls) {
            // Runs already started on each refused key, one to finish after each call.
            for (let call = 0; call < calls; call++) {
              for (const [i] of refusedRunIds.entries()) {
                await queue.enqueueMessage({
                  env,
                  message: {
                    ...message(runningRunId(call, i)),
                    timestamp: startedAt - 20_000 + call,
                    concurrencyKey: `ck-${i}`,
                  },
                  workerQueue: "started",
                  skipDequeueProcessing: true,
                });
              }
            }
            const started = calls * refusedRunIds.length;
            const deadline = performance.now() + 10_000;
            while (
              (await admin.llen(keys.workerQueueKey("started"))) < started &&
              performance.now() < deadline
            ) {
              await queue.processMasterQueueForEnvironment(env.id, 10);
            }
            expect(
              await admin.llen(keys.workerQueueKey("started")),
              "runs to finish were never started"
            ).toBe(started);
          }

          for (const [i, runId] of refusedRunIds.entries()) {
            await queue.enqueueMessage({
              env,
              message: {
                ...message(runId),
                timestamp: startedAt - 10_000 + i,
                concurrencyKey: concurrencyKeys ? `ck-${i}` : undefined,
              },
              workerQueue: "refusing",
              skipDequeueProcessing: true,
            });
            // A backlog older than the healthy run: once the head is deferred, the next run in
            // the sub-queue is due, and a new arrival must not put that score back in the index.
            if (concurrencyKeys) {
              for (let backlog = 1; backlog <= 3; backlog++) {
                await queue.enqueueMessage({
                  env,
                  message: {
                    ...message(`${runId}-backlog-${backlog}`),
                    timestamp: startedAt - 9_000 + i * 10 + backlog,
                    concurrencyKey: `ck-${i}`,
                  },
                  workerQueue: "refusing",
                  skipDequeueProcessing: true,
                });
              }
            }
          }
          await queue.enqueueMessage({
            env,
            message: {
              ...message("healthy"),
              timestamp: startedAt - 5_000,
              concurrencyKey: concurrencyKeys ? "ck-healthy" : undefined,
            },
            workerQueue: "healthy",
            skipDequeueProcessing: true,
          });
          await admin.set(keys.workerQueueKey("refusing"), "not a list");

          for (let call = 0; call < calls; call++) {
            await queue.processMasterQueueForEnvironment(env.id, maxCount).catch(() => {});
            // New arrivals for the refusing destination must not make its runs due again.
            for (const [i] of refusedRunIds.entries()) {
              await queue.enqueueMessage({
                env,
                message: {
                  ...message(`arrival-${call}-${i}`),
                  concurrencyKey: concurrencyKeys ? `ck-${i}` : undefined,
                  ...(arrivalsWithTtl ? { ttlExpiresAt: Date.now() + 60_000 } : {}),
                },
                workerQueue: "refusing",
                skipDequeueProcessing: true,
              });
            }
            // A run finishing on a refused key must not make its due backlog due again. It comes
            // after the arrivals, whose enqueue would otherwise restore the backoff.
            if (acksBetweenCalls) {
              for (const [i] of refusedRunIds.entries()) {
                await queue.acknowledgeMessage({
                  orgId: env.organization.id,
                  environmentId: env.id,
                  messageId: runningRunId(call, i),
                });
              }
            }
          }

          expect(await admin.lrange(keys.workerQueueKey("healthy"), 0, -1)).toEqual([
            keys.messageKey(env.organization.id, "healthy"),
          ]);
          const holdingSlot = await admin.smembers(keys.envCurrentConcurrencyKey(env));
          expect(holdingSlot, "only the healthy run holds a slot").toEqual(["healthy"]);
        } finally {
          await queue.quit();
          await admin.quit();
        }
      }
    );
  }

  // The enqueue fast path skips the task queue when nothing in it is due. It must also push
  // before taking the slot, or a refused push leaves the new run holding a slot on no queue.
  for (const withTtl of [false, true])
    for (const concurrencyKey of [undefined, "ck-a"]) {
      redisTest(
        `a refused fast-path push queues the run instead of taking a slot (${
          concurrencyKey ? "concurrency key queue" : "plain queue"
        }${withTtl ? ", with TTL" : ""})`,
        async ({ redisContainer }) => {
          const redisOptions = { host: redisContainer.getHost(), port: redisContainer.getPort() };
          const admin = createRedisClient({ keyPrefix, ...redisOptions });
          const queue = createQueue(redisOptions, undefined, withTtl);
          const taskQueueKey = keys.queueKey(env, taskQueue, concurrencyKey);
          const ttl = withTtl ? { ttlExpiresAt: Date.now() + 60_000 } : {};
          const enqueue = (runId: string) =>
            queue.enqueueMessage({
              env,
              message: { ...message(runId), concurrencyKey, ...ttl },
              workerQueue: "us-east-1",
              skipDequeueProcessing: true,
              enableFastPath: true,
            });

          try {
            // Control: with a healthy worker queue the run skips the task queue.
            await enqueue("fast");
            expect(await admin.lrange(keys.workerQueueKey("us-east-1"), 0, -1)).toEqual([
              keys.messageKey(env.organization.id, "fast"),
            ]);
            expect(await admin.zcard(taskQueueKey), "the fast path was not taken").toBe(0);
            await queue.acknowledgeMessage({
              orgId: env.organization.id,
              environmentId: env.id,
              messageId: "fast",
            });

            await admin.set(keys.workerQueueKey("us-east-1"), "not a list");
            await enqueue("refused");

            expect(await admin.smembers(keys.envCurrentConcurrencyKey(env))).toEqual([]);
            expect(await admin.zrange(taskQueueKey, 0, -1)).toEqual(["refused"]);

            // Once the key is fixed the queued run dequeues normally.
            await admin.del(keys.workerQueueKey("us-east-1"));
            await queue.processMasterQueueForEnvironment(env.id, 10);
            await expectNoLeakedRuns(admin, ["refused"], "us-east-1", taskQueueKey);
            expect(await admin.llen(keys.workerQueueKey("us-east-1"))).toBe(1);
          } finally {
            await queue.quit();
            await admin.quit();
          }
        }
      );
    }

  redisTest(
    "the dequeue scripts pick the same worker queue as WorkerQueueResolver",
    async ({ redisContainer }) => {
      const redisOptions = { host: redisContainer.getHost(), port: redisContainer.getPort() };
      const admin = createRedisClient({ keyPrefix, ...redisOptions });
      const overrides = JSON.stringify({
        environmentId: { "e-env-wins": "env-override" },
        projectId: { "p-override": "project-override", "p-env-wins": "project-loses" },
        orgId: { "o-override": "org-override" },
        workerQueue: {
          "us-east-1": "queue-override",
          "us-east-1:v2:pinned": "queue-override",
          "us-empty": "",
        },
      });
      const queue = createQueue(redisOptions, overrides);
      const resolver = new WorkerQueueResolver({
        logger: new Logger("test", "error"),
        overrideConfig: overrides,
      });

      const envProject = { ...env, id: "e-project", project: { id: "p-override" } };
      const envWins = { ...env, id: "e-env-wins", project: { id: "p-env-wins" } };
      const envOrg = { ...env, id: "e-org", organization: { id: "o-override" } };
      const envDev = { ...env, id: "e-dev", type: "DEVELOPMENT" as const };
      const cases = [
        { runId: "plain", env, workerQueue: "us-west-2", expected: "us-west-2" },
        { runId: "queue-override", env, workerQueue: "us-east-1", expected: "queue-override" },
        {
          runId: "versioned",
          env,
          workerQueue: "us-east-1:v2:pinned",
          expected: "us-east-1:v2:pinned",
        },
        { runId: "empty-override", env, workerQueue: "us-empty", expected: "us-empty" },
        {
          runId: "project-override",
          env: envProject,
          workerQueue: "us-west-2",
          expected: "project-override",
        },
        {
          runId: "env-over-project",
          env: envWins,
          workerQueue: "us-west-2",
          expected: "env-override",
        },
        {
          runId: "env-vs-versioned",
          env: envWins,
          workerQueue: "us-east-1:v2:pinned",
          expected: "us-east-1:v2:pinned",
        },
        { runId: "org-override", env: envOrg, workerQueue: "us-west-2", expected: "org-override" },
        {
          runId: "ck",
          env,
          workerQueue: "us-east-1",
          concurrencyKey: "ck-a",
          expected: "queue-override",
        },
        {
          runId: "v1",
          env,
          workerQueue: "ignored",
          v1MasterQueue: "us-nyc-3",
          expected: "us-nyc-3",
        },
        {
          runId: "v1-dev",
          env: envDev,
          workerQueue: "ignored",
          v1MasterQueue: "us-nyc-3",
          expected: "e-dev",
        },
      ];

      try {
        for (const c of cases) {
          const payload = {
            ...message(c.runId),
            orgId: c.env.organization.id,
            projectId: c.env.project.id,
            environmentId: c.env.id,
            environmentType: c.env.type,
            concurrencyKey: c.concurrencyKey,
          };
          await queue.enqueueMessage({
            env: c.env,
            message: payload,
            workerQueue: c.workerQueue,
            skipDequeueProcessing: true,
          });

          const messageKey = keys.messageKey(c.env.organization.id, c.runId);
          const stored = JSON.parse((await admin.get(messageKey))!);
          if (c.v1MasterQueue) {
            stored.version = "1";
            stored.masterQueues = [c.v1MasterQueue];
            delete stored.workerQueue;
            await admin.set(messageKey, JSON.stringify(stored));
          }
          expect(resolver.getWorkerQueueFromMessage(stored), `resolver for ${c.runId}`).toBe(
            c.expected
          );

          await queue.processMasterQueueForEnvironment(c.env.id, 10);
          expect(
            await admin.lrange(keys.workerQueueKey(c.expected), 0, -1),
            `${c.runId} is not on ${c.expected}`
          ).toContain(messageKey);
        }

        // The pushed entry is what a worker pops.
        const dequeued = await queue.dequeueMessageFromWorkerQueue("c1", "org-override");
        expect(dequeued?.messageId).toBe("org-override");
      } finally {
        await queue.quit();
        await admin.quit();
      }
    }
  );
});
