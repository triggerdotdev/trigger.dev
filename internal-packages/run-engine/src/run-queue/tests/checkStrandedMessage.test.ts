import { createRedisClient } from "@internal/redis";
import { redisTest } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { Decimal } from "@trigger.dev/database";
import { setTimeout } from "node:timers/promises";
import { FairQueueSelectionStrategy } from "../fairQueueSelectionStrategy.js";
import {
  RunQueue,
  type RunQueueOptions,
  STRANDED_CHECK_MAX_WORKER_QUEUE_LENGTH,
} from "../index.js";
import { RunQueueFullKeyProducer } from "../keyProducer.js";
import type { InputPayload } from "../types.js";

const keyPrefix = "runqueue:test:";
const keys = new RunQueueFullKeyProducer();

const env = {
  id: "e1234",
  type: "PRODUCTION" as const,
  maximumConcurrencyLimit: 10,
  concurrencyLimitBurstFactor: new Decimal(2.0),
  project: { id: "p1234" },
  organization: { id: "o1234" },
};

const message: InputPayload = {
  runId: "r4321",
  taskIdentifier: "task/my-task",
  orgId: "o1234",
  projectId: "p1234",
  environmentId: "e1234",
  environmentType: "PRODUCTION",
  queue: "task/my-task",
  timestamp: Date.now(),
  attempt: 0,
};

vi.setConfig({ testTimeout: 60_000 });

function createQueue(host: string, port: number, meter?: RunQueueOptions["meter"]) {
  const redis = { keyPrefix, host, port };
  return new RunQueue({
    name: "rq",
    tracer: trace.getTracer("rq"),
    defaultEnvConcurrency: 25,
    dequeueBlockingTimeoutSeconds: 1,
    retryOptions: { maxAttempts: 5, minTimeoutInMs: 50, maxTimeoutInMs: 100 },
    keys,
    queueSelectionStrategy: new FairQueueSelectionStrategy({ redis, keys }),
    redis,
    meter,
  });
}

describe("RunQueue.checkStrandedMessage", () => {
  redisTest(
    "reports a popped run holding its slot as a suspect, and a run in the worker queue as not stranded",
    async ({ redisContainer }) => {
      const queue = createQueue(redisContainer.getHost(), redisContainer.getPort());
      const admin = createRedisClient({
        keyPrefix,
        host: redisContainer.getHost(),
        port: redisContainer.getPort(),
      });
      const check = () =>
        queue.checkStrandedMessage({
          orgId: message.orgId,
          environmentId: message.environmentId,
          messageId: message.runId,
          snapshotId: "s1",
          confirmAfterMs: 60_000,
        });
      try {
        await queue.enqueueMessage({ env, message, workerQueue: "main" });
        const deadline = performance.now() + 10_000;
        while ((await admin.llen(keys.workerQueueKey("main"))) === 0) {
          if (performance.now() > deadline) break;
          await setTimeout(20);
        }
        expect(
          await admin.llen(keys.workerQueueKey("main")),
          "message never reached the worker queue"
        ).toBe(1);

        expect(await check()).toBe("not_stranded");

        // Popping without a follow-up leaves the run holding its slot on no queue.
        const popped = await queue.dequeueMessageFromWorkerQueue("test", "main");
        expect(popped?.messageId).toBe(message.runId);

        expect(await check()).toBe("suspect");
      } finally {
        await queue.quit();
        await admin.quit();
      }
    }
  );

  redisTest(
    "with a legacy worker queue override, a run waiting where the fast path put it is not stranded",
    async ({ redisContainer }) => {
      // The fast path pushes to the message's own worker queue; dequeues resolve the override.
      vi.stubEnv(
        "RUN_ENGINE_WORKER_QUEUE_OVERRIDES",
        JSON.stringify({ workerQueue: { main: "overflow" } })
      );
      const queue = createQueue(redisContainer.getHost(), redisContainer.getPort());
      vi.unstubAllEnvs();
      const admin = createRedisClient({
        keyPrefix,
        host: redisContainer.getHost(),
        port: redisContainer.getPort(),
      });
      try {
        await queue.enqueueMessage({ env, message, workerQueue: "main", enableFastPath: true });
        expect(
          await admin.lpos(
            keys.workerQueueKey("main"),
            keys.messageKey(message.orgId, message.runId)
          ),
          "fast path did not push to the message's own worker queue"
        ).toBe(0);
        expect(await admin.llen(keys.workerQueueKey("overflow"))).toBe(0);

        // confirmAfterMs 0: a run seen stranded once would be confirmed at once.
        expect(
          await queue.checkStrandedMessage({
            orgId: message.orgId,
            environmentId: message.environmentId,
            messageId: message.runId,
            snapshotId: "s1",
            confirmAfterMs: 0,
          })
        ).toBe("not_stranded");
      } finally {
        await queue.quit();
        await admin.quit();
      }
    }
  );

  redisTest(
    "scans a worker queue up to the bound, and reports unknown past it, never stranded",
    async ({ redisContainer }) => {
      const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
      const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
      const provider = new MeterProvider({ readers: [reader] });
      const queue = createQueue(
        redisContainer.getHost(),
        redisContainer.getPort(),
        provider.getMeter("run-queue-test")
      );
      const admin = createRedisClient({
        keyPrefix,
        host: redisContainer.getHost(),
        port: redisContainer.getPort(),
      });
      const workerQueueKey = keys.workerQueueKey("main");
      const messageKey = keys.messageKey(message.orgId, message.runId);
      // With confirmAfterMs 0 a run seen stranded is confirmed at once.
      const check = () =>
        queue.checkStrandedMessage({
          orgId: message.orgId,
          environmentId: message.environmentId,
          messageId: message.runId,
          snapshotId: "s1",
          confirmAfterMs: 0,
        });
      const fillers = (count: number) => Array.from({ length: count }, (_, i) => `backlog:${i}`);
      try {
        await queue.enqueueMessage({ env, message, workerQueue: "main" });
        const deadline = performance.now() + 10_000;
        while ((await admin.llen(workerQueueKey)) === 0) {
          if (performance.now() > deadline) break;
          await setTimeout(20);
        }
        expect(
          await admin.lpos(workerQueueKey, messageKey),
          "message never reached the worker queue"
        ).toBe(0);

        // A healthy run deep in a list longer than the bound: not scanned, so unknown, not stranded.
        await admin.lpush(workerQueueKey, ...fillers(STRANDED_CHECK_MAX_WORKER_QUEUE_LENGTH));
        expect(await admin.lpos(workerQueueKey, messageKey)).toBe(
          STRANDED_CHECK_MAX_WORKER_QUEUE_LENGTH
        );
        expect(await check()).toBe("unknown");

        // Take the run off the list as a failed dequeue would: it keeps its slot, the list is all fillers.
        await admin.lrem(workerQueueKey, 0, messageKey);

        // A list of exactly the bound is scanned in full, so the run is found stranded.
        expect(await admin.llen(workerQueueKey)).toBe(STRANDED_CHECK_MAX_WORKER_QUEUE_LENGTH);
        expect(await check()).toBe("stranded");

        // One more entry and the scan is skipped: unknown, even though the run is stranded.
        await admin.rpush(workerQueueKey, "backlog:extra");
        expect(await check()).toBe("unknown");
        expect(await check()).toBe("unknown");

        // Once the backlog drains to the bound, the run is found stranded again.
        await admin.lpop(workerQueueKey);
        expect(await check()).toBe("stranded");

        // Each unknown is recorded with the list length, and no identifying attributes.
        await reader.forceFlush();
        const unknown = exporter
          .getMetrics()
          .flatMap((r) => r.scopeMetrics)
          .flatMap((s) => s.metrics)
          .find((m) => m.descriptor.name === "runqueue.stranded_check.unknown");
        expect(unknown?.dataPoints).toHaveLength(1);
        expect(unknown?.dataPoints[0]?.attributes).toEqual({});
        expect(unknown?.dataPoints[0]?.value).toMatchObject({
          count: 3,
          min: STRANDED_CHECK_MAX_WORKER_QUEUE_LENGTH + 1,
          max: STRANDED_CHECK_MAX_WORKER_QUEUE_LENGTH + 1,
        });
      } finally {
        await queue.quit();
        await admin.quit();
        await provider.shutdown();
      }
    }
  );
});
