import { isolatedRedisTest } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
  type MetricData,
} from "@opentelemetry/sdk-metrics";
import { Decimal } from "@trigger.dev/database";
import { setTimeout } from "node:timers/promises";
import { describe, expect, vi } from "vitest";
import { FairQueueSelectionStrategy } from "../fairQueueSelectionStrategy.js";
import { RunQueue, type RunQueueOptions } from "../index.js";
import { RunQueueScriptMetrics } from "../scriptMetrics.js";
import { RunQueueFullKeyProducer } from "../keyProducer.js";
import type { InputPayload } from "../types.js";

/**
 * Per-script call counts are tagged with the caller path, so the master-queue sweep and the
 * debounced wake-up job can be told apart even though both run the same dequeue script.
 */

const keys = new RunQueueFullKeyProducer();
const SHARD_COUNT = 2;
const QUEUE = "task/my-task";
const WORKER_QUEUE = "main";

const env = {
  id: "e1234",
  type: "PRODUCTION" as const,
  maximumConcurrencyLimit: 10,
  concurrencyLimitBurstFactor: new Decimal(1.0),
  project: { id: "p1234" },
  organization: { id: "o1234" },
};

function createQueue(
  redisContainer: { getHost(): string; getPort(): number },
  overrides: Partial<RunQueueOptions>
) {
  const redis = {
    keyPrefix: "runqueue:test:",
    host: redisContainer.getHost(),
    port: redisContainer.getPort(),
    // Production runs the run queue client with auto-pipelining, which re-enters script methods.
    enableAutoPipelining: true,
  };
  return new RunQueue({
    name: "rq",
    tracer: trace.getTracer("rq"),
    workers: 1,
    defaultEnvConcurrency: 25,
    keys,
    shardCount: SHARD_COUNT,
    masterQueueConsumersDisabled: true,
    dequeueBlockingTimeoutSeconds: 1,
    queueSelectionStrategy: new FairQueueSelectionStrategy({ redis, keys }),
    redis,
    scriptMetricsEnabled: true,
    ...overrides,
  });
}

function makeMessage(runId: string): InputPayload {
  const now = Date.now();
  return {
    runId,
    taskIdentifier: QUEUE,
    orgId: "o1234",
    projectId: "p1234",
    environmentId: env.id,
    environmentType: "PRODUCTION",
    queue: QUEUE,
    timestamp: now - 100,
    eligibleAtMs: now - 100,
    attempt: 0,
  };
}

function createMetrics() {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
  const provider = new MeterProvider({ readers: [reader] });

  /** Cumulative totals as of now: flush, then read the latest export. */
  async function collect(): Promise<Map<string, MetricData>> {
    await reader.forceFlush();
    const latest = exporter.getMetrics().at(-1);
    const metrics = latest?.scopeMetrics.flatMap((s) => s.metrics) ?? [];
    return new Map(metrics.map((m) => [m.descriptor.name, m]));
  }

  return { meter: provider.getMeter("run-queue-test"), collect, provider };
}

/** `[script, path, count]` for every script-call series. */
function scriptCalls(metrics: Map<string, MetricData>) {
  return (metrics.get("runqueue.script.calls")?.dataPoints ?? []).map((p) => [
    p.attributes.script,
    p.attributes.path,
    p.value,
  ]);
}

function histogramCountsByPath(metric: MetricData | undefined) {
  return Object.fromEntries(
    (metric?.dataPoints ?? []).map((p) => [
      String(p.attributes.path),
      (p.value as { count: number }).count,
    ])
  );
}

vi.setConfig({ testTimeout: 60_000 });

describe("RunQueue per-script metrics", () => {
  isolatedRedisTest(
    "the master-queue sweep produces dequeue counts tagged path=sweep",
    async ({ redisContainer }) => {
      const { meter, collect, provider } = createMetrics();
      const queue = createQueue(redisContainer, { meter, workerOptions: { disabled: true } });
      try {
        await queue.enqueueMessage({
          env,
          message: makeMessage("r1"),
          workerQueue: WORKER_QUEUE,
          skipDequeueProcessing: true,
        });

        await queue.processMasterQueueForEnvironment(env.id, 10);

        const popped = await queue.dequeueMessageFromWorkerQueue("consumer", WORKER_QUEUE, {
          blockingPop: false,
        });
        expect(popped?.messageId, "sweep never moved r1 to the worker queue").toBe("r1");

        const metrics = await collect();
        const calls = scriptCalls(metrics);

        expect(calls).toContainEqual(["dequeueMessagesFromQueue", "sweep", 1]);
        expect(calls.filter(([, path]) => path === "job")).toEqual([]);
        // Direct API calls keep the default path; the script name says what they were.
        expect(calls).toContainEqual(["enqueueMessage", "api", 1]);
        expect(calls).toContainEqual(["dequeueMessageFromWorkerQueueNonBlocking", "worker_pop", 1]);
        expect(calls).toContainEqual(["dequeueMessageFromKeyTracked", "worker_pop", 1]);

        // Every counted call also has a latency sample with the same attributes.
        const durationCounts = (metrics.get("runqueue.script.duration")?.dataPoints ?? []).map(
          (p) => [p.attributes.script, p.attributes.path, (p.value as { count: number }).count]
        );
        expect(durationCounts.toSorted()).toEqual(calls.toSorted());

        // The pre-existing dequeue histogram now carries the path too.
        expect(histogramCountsByPath(metrics.get("runqueue.dequeue.script.duration"))).toEqual({
          sweep: 1,
        });
        expect(histogramCountsByPath(metrics.get("runqueue.dequeue.wait"))).toEqual({ sweep: 1 });
      } finally {
        await queue.quit();
        await provider.shutdown();
      }
    }
  );

  isolatedRedisTest(
    "the wake-up job produces dequeue counts tagged path=job",
    async ({ redisContainer }) => {
      const { meter, collect, provider } = createMetrics();
      const queue = createQueue(redisContainer, {
        meter,
        processWorkerQueueDebounceMs: 0,
        workerOptions: { pollIntervalMs: 50, immediatePollIntervalMs: 20 },
      });
      try {
        await queue.enqueueMessage({
          env,
          message: makeMessage("r1"),
          workerQueue: WORKER_QUEUE,
        });

        const workerQueueKey = keys.workerQueueKey(WORKER_QUEUE);
        const deadline = performance.now() + 10_000;
        while ((await queue.redis.llen(workerQueueKey)) === 0 && performance.now() < deadline) {
          await setTimeout(20);
        }
        expect(
          await queue.redis.llen(workerQueueKey),
          "wake-up job never moved r1 to the worker queue"
        ).toBe(1);

        const metrics = await collect();
        const calls = scriptCalls(metrics);

        expect(calls).toContainEqual(["dequeueMessagesFromQueue", "job", 1]);
        expect(calls.filter(([, path]) => path === "sweep")).toEqual([]);
        expect(histogramCountsByPath(metrics.get("runqueue.dequeue.script.duration"))).toEqual({
          job: 1,
        });
        expect(histogramCountsByPath(metrics.get("runqueue.dequeue.wait"))).toEqual({ job: 1 });
      } finally {
        await queue.quit();
        await provider.shutdown();
      }
    }
  );

  isolatedRedisTest(
    "scripts queued on an explicit pipeline are counted once, without a duration",
    async ({ redisContainer }) => {
      const { meter, collect, provider } = createMetrics();
      const queue = createQueue(redisContainer, { meter, workerOptions: { disabled: true } });
      try {
        const pipeline = queue.redis.pipeline() as unknown as Record<
          string,
          (...args: unknown[]) => unknown
        > & { exec(): Promise<unknown> };
        // Only queued, never sent: counting happens when the command is queued.
        pipeline.enqueueMessage("k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8", "k9");

        const metrics = await collect();
        expect(scriptCalls(metrics)).toEqual([["enqueueMessage", "api", 1]]);
        expect(metrics.get("runqueue.script.duration")?.dataPoints ?? []).toEqual([]);
      } finally {
        await queue.quit();
        await provider.shutdown();
      }
    }
  );

  isolatedRedisTest(
    "the TTL consumer tags its expiry calls path=ttl",
    async ({ redisContainer }) => {
      const { meter, collect, provider } = createMetrics();
      const queue = createQueue(redisContainer, {
        meter,
        workerOptions: { disabled: true },
        ttlSystem: {
          shardCount: SHARD_COUNT,
          pollIntervalMs: 20,
          batchSize: 10,
          workerQueueSuffix: "ttl-worker:{queue:ttl-expiration:}queue",
          workerItemsSuffix: "ttl-worker:{queue:ttl-expiration:}items",
        },
      });
      try {
        await queue.enqueueMessage({
          env,
          message: { ...makeMessage("r1"), ttlExpiresAt: Date.now() + 60_000 },
          workerQueue: WORKER_QUEUE,
          skipDequeueProcessing: true,
        });

        const deadline = Date.now() + 10_000;
        let calls = scriptCalls(await collect());
        while (
          !calls.some(([script, path]) => script === "expireTtlRunsTracked" && path === "ttl")
        ) {
          expect(Date.now(), "the TTL consumer never polled").toBeLessThan(deadline);
          await setTimeout(20);
          calls = scriptCalls(await collect());
        }

        const expiryPaths = new Set(
          calls.filter(([script]) => String(script).startsWith("expireTtlRuns")).map(([, p]) => p)
        );
        expect(expiryPaths).toEqual(new Set(["ttl"]));
        // The enqueue that set the TTL is still a direct call.
        expect(calls).toContainEqual(["enqueueMessageWithTtl", "api", 1]);
      } finally {
        await queue.quit();
        await provider.shutdown();
      }
    }
  );

  isolatedRedisTest(
    "with scriptMetricsEnabled false nothing is recorded and the dequeue histogram has no path",
    async ({ redisContainer }) => {
      const { meter, collect, provider } = createMetrics();
      const queue = createQueue(redisContainer, {
        meter,
        scriptMetricsEnabled: false,
        workerOptions: { disabled: true },
      });
      const recordDequeueWait = vi.spyOn(RunQueueScriptMetrics.prototype, "recordDequeueWait");
      try {
        await queue.enqueueMessage({
          env,
          message: makeMessage("r1"),
          workerQueue: WORKER_QUEUE,
          skipDequeueProcessing: true,
        });
        await queue.processMasterQueueForEnvironment(env.id, 10);
        // A fast-path enqueue too: neither hand-off should prepare wait samples.
        await queue.enqueueMessage({
          env,
          message: makeMessage("r2"),
          workerQueue: WORKER_QUEUE,
          enableFastPath: true,
        });
        expect(
          recordDequeueWait,
          "disabled metrics still prepared wait samples"
        ).not.toHaveBeenCalled();
        const popped = await queue.dequeueMessageFromWorkerQueue("consumer", WORKER_QUEUE, {
          blockingPop: false,
        });
        expect(popped?.messageId, "sweep never moved r1 to the worker queue").toBe("r1");
        const fastPathed = await queue.dequeueMessageFromWorkerQueue("consumer", WORKER_QUEUE, {
          blockingPop: false,
        });
        expect(fastPathed?.messageId, "r2 did not take the fast path").toBe("r2");

        const metrics = await collect();
        expect(scriptCalls(metrics)).toEqual([]);
        expect(metrics.get("runqueue.dequeue.wait")?.dataPoints ?? []).toEqual([]);
        const dequeuePoints = metrics.get("runqueue.dequeue.script.duration")?.dataPoints ?? [];
        expect(dequeuePoints).toHaveLength(1);
        expect(dequeuePoints[0]?.attributes.path).toBeUndefined();
      } finally {
        recordDequeueWait.mockRestore();
        await queue.quit();
        await provider.shutdown();
      }
    }
  );

  isolatedRedisTest(
    "a fast-path enqueue records its hand-off wait on path=api",
    async ({ redisContainer }) => {
      const { meter, collect, provider } = createMetrics();
      const queue = createQueue(redisContainer, { meter, workerOptions: { disabled: true } });
      try {
        await queue.enqueueMessage({
          env,
          message: makeMessage("r1"),
          workerQueue: WORKER_QUEUE,
          enableFastPath: true,
        });
        expect(
          await queue.redis.llen(keys.workerQueueKey(WORKER_QUEUE)),
          "enqueue did not take the fast path"
        ).toBe(1);

        const metrics = await collect();
        expect(histogramCountsByPath(metrics.get("runqueue.dequeue.wait"))).toEqual({ api: 1 });
      } finally {
        await queue.quit();
        await provider.shutdown();
      }
    }
  );

  isolatedRedisTest(
    "a hand-off whose worker-queue push fails records no wait",
    async ({ redisContainer }) => {
      const { meter, collect, provider } = createMetrics();
      const queue = createQueue(redisContainer, { meter, workerOptions: { disabled: true } });
      try {
        await queue.enqueueMessage({
          env,
          message: makeMessage("r1"),
          workerQueue: WORKER_QUEUE,
          skipDequeueProcessing: true,
        });
        // A string at the worker-queue key makes RPUSH fail with WRONGTYPE.
        await queue.redis.set(keys.workerQueueKey(WORKER_QUEUE), "not-a-list");

        await queue.processMasterQueueForEnvironment(env.id, 10);

        const metrics = await collect();
        expect(scriptCalls(metrics), "the sweep never dequeued r1").toContainEqual([
          "dequeueMessagesFromQueue",
          "sweep",
          1,
        ]);
        expect(metrics.get("runqueue.dequeue.wait")?.dataPoints ?? []).toEqual([]);
      } finally {
        await queue.quit();
        await provider.shutdown();
      }
    }
  );
});
