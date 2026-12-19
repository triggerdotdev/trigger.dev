import { describe, expect, onTestFinished, vi } from "vitest";

// db.server + splitMode are mocked so the idempotency dedup client resolves to
// the container prisma passed into the concern (split stays off).
vi.mock("~/db.server", () => ({
  prisma: {},
  $replica: {},
  runOpsNewPrisma: {},
  runOpsLegacyPrisma: {},
}));

vi.mock("~/v3/runOpsMigration/splitMode.server", () => ({ isSplitEnabled: async () => false }));

vi.mock("~/services/platform.v3.server", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    getEntitlement: vi.fn(),
  };
});

import { RunEngine } from "@internal/run-engine";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "@internal/run-engine/tests";
import { assertNonNullable, containerTest } from "@internal/testcontainers";
import { trace } from "@opentelemetry/api";
import type { PrismaClient } from "@trigger.dev/database";
import { Redis, type RedisOptions } from "ioredis";
import { IdempotencyKeyConcern } from "~/runEngine/concerns/idempotencyKeys.server";
import { DefaultQueueManager } from "~/runEngine/concerns/queues.server";
import { TASK_TTL_OPT_OUT } from "~/runEngine/types";
import { RedisTaskMetadataCache } from "~/services/taskMetadataCache.server";
import { RunEngineTriggerTaskService } from "../../app/runEngine/services/triggerTask.server";
import {
  MockPayloadProcessor,
  MockTraceEventConcern,
  MockTriggerTaskValidator,
} from "./triggerTaskTestHelpers";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

async function setupTrigger(
  prisma: PrismaClient,
  redisOptions: RedisOptions,
  environmentType: "PRODUCTION" | "DEVELOPMENT",
  storedTaskTtl: string | null
) {
  const engine = new RunEngine({
    prisma,
    worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, pollIntervalMs: 100 },
    queue: { redis: redisOptions },
    runLock: { redis: redisOptions },
    machines: {
      defaultMachine: "small-1x",
      machines: {
        "small-1x": { name: "small-1x", cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
      },
      baseCostInCents: 0.0005,
    },
    defaultTtl: "7d",
    defaultMaxTtl: "14d",
    tracer: trace.getTracer("test", "0.0.0"),
  });
  onTestFinished(() => engine.quit());

  const environment = await setupAuthenticatedEnvironment(prisma, environmentType);
  const taskIdentifier = "ttl-task";
  const setup = await setupBackgroundWorker(engine, environment, taskIdentifier);

  const redis = new Redis(redisOptions);
  onTestFinished(() => redis.quit());
  const cache = new RedisTaskMetadataCache({ redis });
  await cache.populateByCurrentWorker(environment.id, setup.worker.id, [
    {
      slug: taskIdentifier,
      ttl: storedTaskTtl,
      triggerSource: "STANDARD",
      executionPolicy: null,
      gates: null,
      queueId: null,
      queueName: `task/${taskIdentifier}`,
    },
  ]);

  const service = new RunEngineTriggerTaskService({
    engine,
    prisma,
    payloadProcessor: new MockPayloadProcessor(),
    queueConcern: new DefaultQueueManager(prisma, engine, undefined, cache),
    idempotencyKeyConcern: new IdempotencyKeyConcern(prisma, engine, new MockTraceEventConcern()),
    validator: new MockTriggerTaskValidator(),
    traceEventConcern: new MockTraceEventConcern(),
    tracer: trace.getTracer("test", "0.0.0"),
    metadataMaximumSize: 1024 * 1024,
  });

  return async (options?: { ttl?: number | string }) => {
    const result = await service.call({
      taskId: taskIdentifier,
      environment,
      body: { payload: { test: "x" }, options },
    });
    assertNonNullable(result);
    return result.run.ttl;
  };
}

describe("RunEngineTriggerTaskService TTL resolution", () => {
  containerTest(
    "per-trigger ttl: 0 gets the maximum, no TTL gets the default",
    async ({ prisma, redisOptions }) => {
      const trigger = await setupTrigger(prisma, redisOptions, "PRODUCTION", null);

      expect(await trigger()).toBe("7d");
      expect(await trigger({ ttl: 0 })).toBe("14d");
      expect(await trigger({ ttl: "0" })).toBe("14d");
      expect(await trigger({ ttl: "0s" })).toBe("14d");
      expect(await trigger({ ttl: "0m" })).toBe("14d");
      expect(await trigger({ ttl: "10d" })).toBe("10d");
    }
  );

  containerTest(
    "a task deployed with ttl: 0 gets the maximum",
    async ({ prisma, redisOptions }) => {
      const trigger = await setupTrigger(prisma, redisOptions, "PRODUCTION", TASK_TTL_OPT_OUT);

      expect(await trigger()).toBe("14d");
      expect(await trigger({ ttl: "1h" })).toBe("1h");
    }
  );

  containerTest(
    "a task stored with a zero duration string TTL gets the maximum",
    async ({ prisma, redisOptions }) => {
      const trigger = await setupTrigger(prisma, redisOptions, "PRODUCTION", "0s");

      expect(await trigger()).toBe("14d");
      expect(await trigger({ ttl: "1h" })).toBe("1h");
    }
  );

  containerTest(
    "a dev task with ttl: 0 (stored as null) keeps the 10m dev TTL",
    async ({ prisma, redisOptions }) => {
      const trigger = await setupTrigger(prisma, redisOptions, "DEVELOPMENT", null);

      expect(await trigger()).toBe("10m");
    }
  );
});
