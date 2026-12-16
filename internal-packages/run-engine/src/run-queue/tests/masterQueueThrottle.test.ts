import { setTimeout } from "node:timers/promises";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { createRedisClient } from "@internal/redis";
import { assertNonNullable, redisTest } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { Logger } from "@trigger.dev/core/logger";
import { Decimal } from "@trigger.dev/database";
import { FairQueueSelectionStrategy } from "../fairQueueSelectionStrategy.js";
import { RunQueue } from "../index.js";
import { RunQueueFullKeyProducer } from "../keyProducer.js";
import type { InputPayload } from "../types.js";

const keys = new RunQueueFullKeyProducer();
const KEY_PREFIX = "runqueue:test:";

type RedisContainer = { getHost(): string; getPort(): number };

type RunQueueOptions = ConstructorParameters<typeof RunQueue>[0];

function createQueue(redisContainer: RedisContainer, overrides: Partial<RunQueueOptions> = {}) {
  const redis = {
    keyPrefix: KEY_PREFIX,
    host: redisContainer.getHost(),
    port: redisContainer.getPort(),
  };

  return new RunQueue({
    name: "rq",
    tracer: trace.getTracer("rq"),
    defaultEnvConcurrency: 25,
    logger: new Logger("RunQueue", "warn"),
    retryOptions: { maxAttempts: 5, factor: 1.1, minTimeoutInMs: 100, maxTimeoutInMs: 1_000 },
    keys,
    masterQueueConsumersDisabled: true,
    processWorkerQueueDebounceMs: 50,
    queueSelectionStrategy: new FairQueueSelectionStrategy({ redis, keys }),
    redis,
    // Both are off by default; these tests cover them on unless a test overrides.
    masterQueueSkipRefusedEnabled: () => true,
    slotWakeupsEnabled: () => true,
    ...overrides,
  });
}

/** A meter to give a queue, and the runqueue.sweep.refused counts it has recorded so far. */
function refusalMetrics() {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
  const provider = new MeterProvider({ readers: [reader] });
  return {
    meter: provider.getMeter("run-queue-test"),
    shutdown: () => provider.shutdown(),
    /** Counts keyed by "reason/acted". */
    read: async () => {
      await reader.forceFlush();
      const metric = exporter
        .getMetrics()
        .flatMap((r) => r.scopeMetrics)
        .flatMap((s) => s.metrics)
        .findLast((m) => m.descriptor.name === "runqueue.sweep.refused");
      const counts: Record<string, number> = {};
      for (const point of metric?.dataPoints ?? []) {
        counts[`${point.attributes.reason}/${point.attributes.acted}`] = Number(point.value);
      }
      return counts;
    },
  };
}

function env(maximumConcurrencyLimit: number, burstFactor = 1.0) {
  return {
    id: "e1234",
    type: "PRODUCTION" as const,
    maximumConcurrencyLimit,
    concurrencyLimitBurstFactor: new Decimal(burstFactor),
    project: { id: "p1234" },
    organization: { id: "o1234" },
  };
}

function message(runId: string, queue: string, concurrencyKey?: string): InputPayload {
  return {
    runId,
    concurrencyKey,
    taskIdentifier: "task/my-task",
    orgId: "o1234",
    projectId: "p1234",
    environmentId: "e1234",
    environmentType: "PRODUCTION",
    queue,
    timestamp: Date.now(),
    attempt: 0,
  };
}

// Written directly: updateQueueConcurrencyLimits also schedules a processing job,
// which would dequeue in the background and race the ticks under test.
async function setQueueLimit(
  queue: RunQueue,
  e: ReturnType<typeof env>,
  name: string,
  limit: number
) {
  await queue.redis.set(keys.queueConcurrencyLimitKey(e, name), limit);
}

// Counts dequeue-script runs on the given queues during `action`, read from Redis MONITOR:
// each run is one EVAL (ioredis's first use on a connection) or EVALSHA whose first key is
// the queue (or, via extraQueueKeys, any other first key such as a CK index). The ECHO marker flushes the stream before counting stops.
async function countDequeueScriptCalls(
  redisContainer: RedisContainer,
  queue: RunQueue,
  e: ReturnType<typeof env>,
  queueNames: string[],
  action: () => Promise<void>,
  extraQueueKeys: string[] = []
): Promise<number> {
  const queueKeys = new Set(
    [...queueNames.map((name) => keys.queueKey(e, name)), ...extraQueueKeys].map(
      (key) => KEY_PREFIX + key
    )
  );
  const marker = `count-done-${Date.now()}-${Math.random()}`;
  const admin = createRedisClient({
    host: redisContainer.getHost(),
    port: redisContainer.getPort(),
  });
  const monitor = await admin.monitor();

  try {
    let count = 0;
    const done = new Promise<void>((resolve) => {
      monitor.on("monitor", (_time: string, args: string[]) => {
        const command = args[0]?.toLowerCase();
        if ((command === "eval" || command === "evalsha") && queueKeys.has(args[3] ?? "")) {
          count++;
        }
        if (command === "echo" && args[1] === marker) resolve();
      });
    });

    await action();
    await queue.redis.echo(marker);
    await done;

    return count;
  } finally {
    monitor.disconnect();
    admin.disconnect();
  }
}

describe("master queue consumer: skip queues the dequeue script would refuse", () => {
  redisTest(
    "stops calling an env's other queues in a tick once the env is at its limit",
    async ({ redisContainer }) => {
      // Catches: the consumer running the dequeue script on every queue of an env that is already full.
      const queue = createQueue(redisContainer);
      const e = env(1);

      try {
        await queue.updateEnvConcurrencyLimits(e);
        for (let i = 0; i < 5; i++) {
          await queue.enqueueMessage({
            env: e,
            message: message(`r${i}`, `task/q${i}`),
            workerQueue: e.id,
            skipDequeueProcessing: true,
          });
        }

        const calls = await countDequeueScriptCalls(
          redisContainer,
          queue,
          e,
          [0, 1, 2, 3, 4].map((i) => `task/q${i}`),
          () => queue.processMasterQueueForEnvironment(e.id, 10).then(() => {})
        );

        // First queue fills the env (limit 1); the next call reports 'env' and the
        // remaining three queues are skipped. Without the skip this is 5 calls.
        expect(calls).toBe(2);
        expect(await queue.lengthOfEnvQueue(e)).toBe(4);
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest(
    "cools off a queue at its own limit after one refused call, and an ack still dequeues the next run",
    async ({ redisContainer }) => {
      // Catches: a queue at its limit being polled every tick, or cooloff blocking the ack wake-up.
      const queue = createQueue(redisContainer);
      const e = env(25);

      try {
        await setQueueLimit(queue, e, "task/limited", 1);
        for (let i = 0; i < 3; i++) {
          await queue.enqueueMessage({
            env: e,
            message: message(`r${i}`, "task/limited"),
            workerQueue: e.id,
            skipDequeueProcessing: true,
          });
        }

        await queue.processMasterQueueForEnvironment(e.id, 10);
        const first = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        assertNonNullable(first);

        const calls = await countDequeueScriptCalls(
          redisContainer,
          queue,
          e,
          ["task/limited"],
          async () => {
            for (let tick = 0; tick < 5; tick++) {
              await queue.processMasterQueueForEnvironment(e.id, 10);
            }
          }
        );

        // One refused call, then cooloff. Without it, all 5 ticks call the script.
        expect(calls).toBe(1);
        expect(await queue.lengthOfQueue(e, "task/limited")).toBe(2);

        // The ack schedules processQueueForWorkerQueue, which ignores the cooloff.
        await queue.acknowledgeMessage({
          orgId: e.organization.id,
          environmentId: e.id,
          messageId: first.messageId,
        });

        const second = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        assertNonNullable(second);
        expect(await queue.lengthOfQueue(e, "task/limited")).toBe(1);
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest(
    "releaseAllConcurrency fills the freed slot while the queue is in cooloff",
    async ({ redisContainer }) => {
      // Catches: a slot freed by suspend/checkpoint waiting out the cooloff before a queued run moves.
      const queue = createQueue(redisContainer);
      const e = env(25);

      try {
        await setQueueLimit(queue, e, "task/limited", 1);
        for (let i = 0; i < 2; i++) {
          await queue.enqueueMessage({
            env: e,
            message: message(`r${i}`, "task/limited"),
            workerQueue: e.id,
            skipDequeueProcessing: true,
          });
        }

        await queue.processMasterQueueForEnvironment(e.id, 10);
        const first = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        assertNonNullable(first);

        // Second tick is refused at the queue limit and puts the queue into cooloff.
        const calls = await countDequeueScriptCalls(
          redisContainer,
          queue,
          e,
          ["task/limited"],
          async () => {
            await queue.processMasterQueueForEnvironment(e.id, 10);
            await queue.processMasterQueueForEnvironment(e.id, 10);
          }
        );
        expect(calls).toBe(1);

        // A suspend/checkpoint frees the slot without acking the run.
        await queue.releaseAllConcurrency({
          orgId: e.organization.id,
          environmentId: e.id,
          messageId: first.messageId,
        });

        // Blocking pop: the scheduled job runs after the debounce plus the worker's poll interval.
        const second = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        assertNonNullable(second);
        expect(second.messageId).toBe("r1");
        expect(await queue.lengthOfQueue(e, "task/limited")).toBe(0);
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest(
    "raising the queue limit fills the new slot while the queue is in cooloff",
    async ({ redisContainer }) => {
      // Catches: a raised queue limit not admitting queued runs until the cooloff expires.
      const queue = createQueue(redisContainer);
      const e = env(25);

      try {
        await setQueueLimit(queue, e, "task/limited", 1);
        for (let i = 0; i < 2; i++) {
          await queue.enqueueMessage({
            env: e,
            message: message(`r${i}`, "task/limited"),
            workerQueue: e.id,
            skipDequeueProcessing: true,
          });
        }

        await queue.processMasterQueueForEnvironment(e.id, 10);
        const first = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        assertNonNullable(first);
        expect(first.messageId).toBe("r0");

        const calls = await countDequeueScriptCalls(
          redisContainer,
          queue,
          e,
          ["task/limited"],
          async () => {
            await queue.processMasterQueueForEnvironment(e.id, 10);
            await queue.processMasterQueueForEnvironment(e.id, 10);
          }
        );
        expect(calls).toBe(1);

        await queue.updateQueueConcurrencyLimits(e, "task/limited", 2);

        const second = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        assertNonNullable(second);
        expect(second.messageId).toBe("r1");
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest(
    "with skip-refused off, a queue at its own limit is still called every tick",
    async ({ redisContainer }) => {
      // Catches: the global flag not switching the skip off, so it can't be rolled back at runtime.
      const queue = createQueue(redisContainer, { masterQueueSkipRefusedEnabled: () => false });
      const e = env(25);

      try {
        await setQueueLimit(queue, e, "task/limited", 1);
        for (let i = 0; i < 2; i++) {
          await queue.enqueueMessage({
            env: e,
            message: message(`r${i}`, "task/limited"),
            workerQueue: e.id,
            skipDequeueProcessing: true,
          });
        }

        await queue.processMasterQueueForEnvironment(e.id, 10);
        assertNonNullable(await queue.dequeueMessageFromWorkerQueue("c1", e.id));

        const calls = await countDequeueScriptCalls(
          redisContainer,
          queue,
          e,
          ["task/limited"],
          async () => {
            for (let tick = 0; tick < 5; tick++) {
              await queue.processMasterQueueForEnvironment(e.id, 10);
            }
          }
        );

        // The default threshold of 10 is not reached in 5 ticks, so every tick calls the script.
        expect(calls).toBe(5);
      } finally {
        await queue.quit();
      }
    }
  );

  async function parkKeyedQueueAtItsLimit(queue: RunQueue, e: ReturnType<typeof env>) {
    await setQueueLimit(queue, e, "task/keyed", 1);
    for (let i = 0; i < 2; i++) {
      await queue.enqueueMessage({
        env: e,
        message: message(`k${i}`, "task/keyed", "a"),
        workerQueue: e.id,
        skipDequeueProcessing: true,
      });
    }

    // The first sweep moves k0 and fills key a's only slot; the second comes back empty and,
    // with a threshold of 1, parks the queue for the 60 s cooloff.
    await queue.processMasterQueueForEnvironment(e.id, 10);
    const first = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
    assertNonNullable(first);
    expect(first.messageId).toBe("k0");
    await queue.processMasterQueueForEnvironment(e.id, 10);
  }

  redisTest(
    "raising the queue limit wakes its concurrency-key sub-queues while they are in cooloff",
    async ({ redisContainer }) => {
      // Catches: a limit change waking only the base queue, so keyed runs wait out the cooloff.
      const queue = createQueue(redisContainer, {
        masterQueueCooloffCountThreshold: 1,
        masterQueueCooloffPeriodMs: 60_000,
        dequeueBlockingTimeoutSeconds: 3,
      });
      const e = env(25);

      try {
        await parkKeyedQueueAtItsLimit(queue, e);

        await queue.updateQueueConcurrencyLimits(e, "task/keyed", 2);

        const second = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        expect(second?.messageId, "k1 was not moved after the queue limit was raised").toBe("k1");
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest(
    "raising a per-key override wakes that key's sub-queue while it is in cooloff",
    async ({ redisContainer }) => {
      // Catches: a per-key override raise not admitting the key's queued runs until the cooloff ends.
      const queue = createQueue(redisContainer, {
        concurrencyKeyLimitsEnabled: true,
        masterQueueCooloffCountThreshold: 1,
        masterQueueCooloffPeriodMs: 60_000,
        dequeueBlockingTimeoutSeconds: 3,
      });
      const e = env(25);

      try {
        await parkKeyedQueueAtItsLimit(queue, e);

        await queue.updateQueueConcurrencyKeyLimit(e, "task/keyed", "a", 2, 60);

        const second = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        expect(second?.messageId, "k1 was not moved after key a's override was raised").toBe("k1");
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest(
    "setting a queue limit that isn't a raise schedules no wake-up",
    async ({ redisContainer }) => {
      // Catches: every worker registration re-setting each queue's limit and waking every queue.
      const queue = createQueue(redisContainer);
      const e = env(25);
      // The concurrency-key dequeue script's first key is the queue's CK index, not the wildcard.
      const ckIndex = keys.ckIndexKeyFromQueue(keys.queueKey(e, "task/steady", "a"));

      try {
        await queue.enqueueMessage({
          env: e,
          message: message("s0", "task/steady"),
          workerQueue: e.id,
          skipDequeueProcessing: true,
        });

        const calls = await countDequeueScriptCalls(
          redisContainer,
          queue,
          e,
          ["task/steady"],
          async () => {
            await queue.updateQueueConcurrencyLimits(e, "task/steady", 3); // none before: a cap
            await queue.updateQueueConcurrencyLimits(e, "task/steady", 3); // unchanged
            await queue.updateQueueConcurrencyLimits(e, "task/steady", 2); // lowered
            // Past the debounce, the delayed concurrency-key wake and the job worker's polling.
            await setTimeout(3_500);
          },
          [ckIndex]
        );

        expect(calls).toBe(0);
        expect(await queue.lengthOfQueue(e, "task/steady")).toBe(1);
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest("removing a queue limit wakes the queue", async ({ redisContainer }) => {
    // Catches: a removed limit (now unlimited) leaving queued runs waiting for the sweep.
    const queue = createQueue(redisContainer, { dequeueBlockingTimeoutSeconds: 3 });
    const e = env(25);

    try {
      await setQueueLimit(queue, e, "task/limited", 1);
      for (let i = 0; i < 2; i++) {
        await queue.enqueueMessage({
          env: e,
          message: message(`r${i}`, "task/limited"),
          workerQueue: e.id,
          skipDequeueProcessing: true,
        });
      }

      await queue.processMasterQueueForEnvironment(e.id, 10);
      const first = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
      expect(first?.messageId).toBe("r0");
      await queue.processMasterQueueForEnvironment(e.id, 10); // refused at the limit: cooloff

      await queue.removeQueueConcurrencyLimits(e, "task/limited");

      const second = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
      expect(second?.messageId, "r1 was not moved after the queue limit was removed").toBe("r1");
    } finally {
      await queue.quit();
    }
  });

  redisTest(
    "a queue capped only by the env's base limit is not cooled off after one refusal",
    async ({ redisContainer }) => {
      // Catches: an env-capped queue parked at once, so an env limit raise leaves it waiting out
      // the cooloff (a raise of the env limit doesn't wake queues).
      const queue = createQueue(redisContainer);
      const e = env(2, 2.0); // base 2, burst 4: the env has room, the queue is capped at 2

      try {
        await queue.updateEnvConcurrencyLimits(e);
        for (let i = 0; i < 3; i++) {
          await queue.enqueueMessage({
            env: e,
            message: message(`c${i}`, "task/env-capped"),
            workerQueue: e.id,
            skipDequeueProcessing: true,
          });
        }

        await queue.processMasterQueueForEnvironment(e.id, 10);
        expect(await queue.lengthOfQueue(e, "task/env-capped")).toBe(1);

        const calls = await countDequeueScriptCalls(
          redisContainer,
          queue,
          e,
          ["task/env-capped"],
          async () => {
            for (let tick = 0; tick < 3; tick++) {
              await queue.processMasterQueueForEnvironment(e.id, 10);
            }
          }
        );

        // Not reported as a queue refusal, so the default threshold of 10 applies.
        expect(calls).toBe(3);
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest(
    "a release on a key refused moments ago still moves its next run",
    async ({ redisContainer }) => {
      // Catches: the release's wake running while the key's sub-queue is pushed back after a
      // refusal, finding nothing due, and leaving the run until the cooloff ends.
      const queue = createQueue(redisContainer, {
        masterQueueCooloffCountThreshold: 1,
        masterQueueCooloffPeriodMs: 60_000,
        dequeueBlockingTimeoutSeconds: 3,
      });
      const e = env(25);

      try {
        await parkKeyedQueueAtItsLimit(queue, e);

        // A checkpoint frees k0's slot straight after the refusal that pushed key a back.
        await queue.releaseAllConcurrency({
          orgId: e.organization.id,
          environmentId: e.id,
          messageId: "k0",
        });

        const second = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        expect(second?.messageId, "k1 was not moved after k0 released its slot").toBe("k1");
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest(
    "a pending limit-change wake doesn't swallow a later keyed release's wake",
    async ({ redisContainer }) => {
      // Catches: the limit change's delayed concurrency-key wake and the release's sharing a job
      // id, so the release's is dropped and the earlier one runs before the key's pushback ends.
      const queue = createQueue(redisContainer, {
        concurrencyKeyLimitsEnabled: true,
        dequeueBlockingTimeoutSeconds: 3,
      });
      const e = env(25);

      try {
        // The queue has room; key a's override caps it at one run. Written directly so it
        // schedules no wake of its own.
        await setQueueLimit(queue, e, "task/keyed", 5);
        await queue.redis.set(keys.queueConcurrencyKeyLimitKey(e, "task/keyed", "a"), 1);
        for (let i = 0; i < 2; i++) {
          await queue.enqueueMessage({
            env: e,
            message: message(`k${i}`, "task/keyed", "a"),
            workerQueue: e.id,
            skipDequeueProcessing: true,
          });
        }
        await queue.processMasterQueueForEnvironment(e.id, 10);
        const first = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        expect(first?.messageId).toBe("k0");

        // The raise doesn't free key a; its delayed wake is due in about 1.1 s.
        await queue.updateQueueConcurrencyLimits(e, "task/keyed", 6);

        // Key a is refused and pushed back 1 s, past that wake; then k0 frees its slot.
        await setTimeout(500);
        await queue.processMasterQueueForEnvironment(e.id, 10);
        await queue.releaseAllConcurrency({
          orgId: e.organization.id,
          environmentId: e.id,
          messageId: "k0",
        });

        const second = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        expect(second?.messageId, "k1 was not moved after k0 released its slot").toBe("k1");
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest(
    "refusals are counted with skip-refused off, so the saving can be measured first",
    async ({ redisContainer }) => {
      // Catches: runqueue.sweep.refused only recording when the flag is on.
      const metrics = refusalMetrics();
      const queue = createQueue(redisContainer, {
        masterQueueSkipRefusedEnabled: () => false,
        meter: metrics.meter,
      });
      const e = env(25);

      try {
        await setQueueLimit(queue, e, "task/limited", 1);
        for (let i = 0; i < 2; i++) {
          await queue.enqueueMessage({
            env: e,
            message: message(`r${i}`, "task/limited"),
            workerQueue: e.id,
            skipDequeueProcessing: true,
          });
        }

        await queue.processMasterQueueForEnvironment(e.id, 10); // moves r0, fills the slot
        for (let tick = 0; tick < 3; tick++) {
          await queue.processMasterQueueForEnvironment(e.id, 10); // refused at the queue limit
        }

        expect(await metrics.read()).toEqual({ "queue/false": 3 });
      } finally {
        await queue.quit();
        await metrics.shutdown();
      }
    }
  );

  redisTest(
    "with slot wake-ups unset, a limit raise and a release add no dequeue calls",
    async ({ redisContainer }) => {
      // Catches: the wake-ups running by default or while off, adding calls that can't be stopped.
      const queue = createQueue(redisContainer, { slotWakeupsEnabled: undefined });
      const e = env(25);

      try {
        await setQueueLimit(queue, e, "task/limited", 1);
        for (let i = 0; i < 2; i++) {
          await queue.enqueueMessage({
            env: e,
            message: message(`r${i}`, "task/limited"),
            workerQueue: e.id,
            skipDequeueProcessing: true,
          });
        }
        await queue.processMasterQueueForEnvironment(e.id, 10);
        const first = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        assertNonNullable(first);

        const ckIndex = keys.ckIndexKeyFromQueue(keys.queueKey(e, "task/limited", "a"));
        const calls = await countDequeueScriptCalls(
          redisContainer,
          queue,
          e,
          ["task/limited"],
          async () => {
            await queue.updateQueueConcurrencyLimits(e, "task/limited", 2);
            await queue.releaseAllConcurrency({
              orgId: e.organization.id,
              environmentId: e.id,
              messageId: first.messageId,
            });
            // Past the debounce, the delayed concurrency-key wake and the job worker's polling.
            await setTimeout(3_500);
          },
          [ckIndex]
        );

        expect(calls).toBe(0);
        expect(await queue.lengthOfQueue(e, "task/limited")).toBe(1);
      } finally {
        await queue.quit();
      }
    }
  );

  async function enqueueRuns(
    queue: RunQueue,
    e: ReturnType<typeof env>,
    name: string,
    count: number
  ) {
    for (let i = 0; i < count; i++) {
      await queue.enqueueMessage({
        env: e,
        message: message(`r${i}`, name),
        workerQueue: e.id,
        skipDequeueProcessing: true,
      });
    }
  }

  redisTest(
    "with skip-refused on but wake-ups off, a queue at its own limit keeps the cooloff ramp",
    async ({ redisContainer }) => {
      // Catches: parking a queue after one refusal when nothing would wake it before the cooloff ends.
      const metrics = refusalMetrics();
      const queue = createQueue(redisContainer, {
        slotWakeupsEnabled: undefined,
        meter: metrics.meter,
      });
      const e = env(25);

      try {
        await setQueueLimit(queue, e, "task/limited", 1);
        await enqueueRuns(queue, e, "task/limited", 2);
        await queue.processMasterQueueForEnvironment(e.id, 10); // moves r0, fills the slot

        const calls = await countDequeueScriptCalls(
          redisContainer,
          queue,
          e,
          ["task/limited"],
          async () => {
            for (let tick = 0; tick < 5; tick++) {
              await queue.processMasterQueueForEnvironment(e.id, 10);
            }
          }
        );

        // The default threshold of 10 is not reached in 5 ticks, so every tick calls the script.
        expect(calls).toBe(5);
        expect(await metrics.read()).toEqual({ "queue/false": 5 });
      } finally {
        await queue.quit();
        await metrics.shutdown();
      }
    }
  );

  redisTest("refusals the sweep acts on are counted as acted", async ({ redisContainer }) => {
    // Catches: acted refusals recorded under the wrong reason or as not acted.
    const metrics = refusalMetrics();
    const queue = createQueue(redisContainer, { meter: metrics.meter });
    const e = env(25);

    try {
      await setQueueLimit(queue, e, "task/limited", 1);
      await enqueueRuns(queue, e, "task/limited", 2);
      await queue.processMasterQueueForEnvironment(e.id, 10); // moves r0
      await queue.processMasterQueueForEnvironment(e.id, 10); // refused at the queue limit: parked

      expect(await metrics.read()).toEqual({ "queue/true": 1 });
    } finally {
      await queue.quit();
      await metrics.shutdown();
    }
  });

  redisTest("an env refusal the sweep acts on is counted as acted", async ({ redisContainer }) => {
    // Catches: env refusals not counted, or counted as not acted while the skip is on.
    const metrics = refusalMetrics();
    const queue = createQueue(redisContainer, { meter: metrics.meter });
    const e = env(1);

    try {
      await queue.updateEnvConcurrencyLimits(e);
      for (const name of ["task/q0", "task/q1"]) {
        await queue.enqueueMessage({
          env: e,
          message: message(`${name}-r`, name),
          workerQueue: e.id,
          skipDequeueProcessing: true,
        });
      }

      // The first queue fills the env's one slot; the next call is refused for the env.
      await queue.processMasterQueueForEnvironment(e.id, 10);

      expect(await metrics.read()).toEqual({ "env/true": 1 });
    } finally {
      await queue.quit();
      await metrics.shutdown();
    }
  });

  redisTest(
    "dead-lettering a run wakes its queue when wake-ups are on",
    async ({ redisContainer }) => {
      // Catches: a dead-lettered run's freed slot waiting out the cooloff before the next run moves.
      const queue = createQueue(redisContainer, {
        retryOptions: { maxAttempts: 1, factor: 1.1, minTimeoutInMs: 100, maxTimeoutInMs: 1_000 },
        dequeueBlockingTimeoutSeconds: 3,
      });
      const e = env(25);

      try {
        await setQueueLimit(queue, e, "task/limited", 1);
        await enqueueRuns(queue, e, "task/limited", 2);
        await queue.processMasterQueueForEnvironment(e.id, 10);
        const first = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        expect(first?.messageId).toBe("r0");
        await queue.processMasterQueueForEnvironment(e.id, 10); // refused at the limit: parked

        // Its only attempt failed, so the nack dead-letters it and frees its slot.
        expect(
          await queue.nackMessage({
            orgId: e.organization.id,
            environmentId: e.id,
            messageId: "r0",
          })
        ).toBe(false);

        const second = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        expect(second?.messageId, "r1 was not moved after r0 was dead-lettered").toBe("r1");
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest(
    "dead-lettering a run with wake-ups unset adds no dequeue calls",
    async ({ redisContainer }) => {
      // Catches: the dead-letter wake running while its flag is off.
      const queue = createQueue(redisContainer, {
        slotWakeupsEnabled: undefined,
        retryOptions: { maxAttempts: 1, factor: 1.1, minTimeoutInMs: 100, maxTimeoutInMs: 1_000 },
      });
      const e = env(25);

      try {
        await setQueueLimit(queue, e, "task/limited", 1);
        await enqueueRuns(queue, e, "task/limited", 2);
        await queue.processMasterQueueForEnvironment(e.id, 10);
        const first = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        expect(first?.messageId).toBe("r0");

        const calls = await countDequeueScriptCalls(
          redisContainer,
          queue,
          e,
          ["task/limited"],
          async () => {
            expect(
              await queue.nackMessage({
                orgId: e.organization.id,
                environmentId: e.id,
                messageId: "r0",
              })
            ).toBe(false);
            await setTimeout(1_500); // past the debounce and the job worker's polling
          }
        );

        expect(calls).toBe(0);
        expect(await queue.lengthOfQueue(e, "task/limited")).toBe(1);
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest(
    "raising an existing per-key override wakes that key's sub-queue",
    async ({ redisContainer }) => {
      // Catches: a raise from an existing override (not just a new one) leaving the key waiting.
      const queue = createQueue(redisContainer, {
        concurrencyKeyLimitsEnabled: true,
        masterQueueCooloffCountThreshold: 1,
        masterQueueCooloffPeriodMs: 60_000,
        dequeueBlockingTimeoutSeconds: 3,
      });
      const e = env(25);

      try {
        await queue.redis.set(keys.queueConcurrencyKeyLimitKey(e, "task/keyed", "a"), 1, "EX", 60);
        await parkKeyedQueueAtItsLimit(queue, e);

        await queue.updateQueueConcurrencyKeyLimit(e, "task/keyed", "a", 2, 60);

        const second = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        expect(second?.messageId, "k1 was not moved after key a's override went from 1 to 2").toBe(
          "k1"
        );
      } finally {
        await queue.quit();
      }
    }
  );

  redisTest("resuming a paused queue wakes it", async ({ redisContainer }) => {
    // Catches: a resumed queue (limit 0 to N) waiting out the cooloff the pause put it in.
    const queue = createQueue(redisContainer, { dequeueBlockingTimeoutSeconds: 3 });
    const e = env(25);

    try {
      await setQueueLimit(queue, e, "task/paused", 0);
      await enqueueRuns(queue, e, "task/paused", 1);
      await queue.processMasterQueueForEnvironment(e.id, 10); // refused at limit 0: parked

      await queue.updateQueueConcurrencyLimits(e, "task/paused", 1);

      const run = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
      expect(run?.messageId, "r0 was not moved after the queue was resumed").toBe("r0");
    } finally {
      await queue.quit();
    }
  });

  redisTest(
    "a limit raise still wakes a refused key when an ack wake for the queue is already pending",
    async ({ redisContainer }) => {
      // Catches: the delayed limit-change wake sharing the ack's job id, so the pending ack wake
      // (which runs before the refused key is due again) swallows it.
      const queue = createQueue(redisContainer, {
        masterQueueCooloffCountThreshold: 1,
        masterQueueCooloffPeriodMs: 60_000,
        dequeueBlockingTimeoutSeconds: 4,
      });
      const e = env(25);

      try {
        await setQueueLimit(queue, e, "task/keyed", 1);
        for (const [runId, key] of [
          ["a0", "a"],
          ["a1", "a"],
          ["b0", "b"],
        ]) {
          await queue.enqueueMessage({
            env: e,
            message: message(runId, "task/keyed", key),
            workerQueue: e.id,
            skipDequeueProcessing: true,
          });
        }

        // One run per key moves; the next sweep is refused for key a (pushed back for a second)
        // and parks the queue.
        await queue.processMasterQueueForEnvironment(e.id, 10);
        const moved = [
          await queue.dequeueMessageFromWorkerQueue("c1", e.id),
          await queue.dequeueMessageFromWorkerQueue("c1", e.id),
        ].map((m) => m?.messageId);
        expect(moved.sort()).toEqual(["a0", "b0"]);
        await queue.processMasterQueueForEnvironment(e.id, 10);

        // b0's ack schedules the queue's normal wake, which runs before key a is due again.
        await queue.acknowledgeMessage({
          orgId: e.organization.id,
          environmentId: e.id,
          messageId: "b0",
        });
        await queue.updateQueueConcurrencyLimits(e, "task/keyed", 2);

        const next = await queue.dequeueMessageFromWorkerQueue("c1", e.id);
        expect(next?.messageId, "a1 was not moved after the queue limit was raised").toBe("a1");
      } finally {
        await queue.quit();
      }
    }
  );
});
