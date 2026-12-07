import { describe, expect, vi } from "vitest";
import type * as RunStoreServer from "~/v3/runStore.server";

// Point the module-level db client and engine at the per-test container's. CreateBatchService
// takes only prisma and uses the module engine.
const dbHolder = vi.hoisted(() => ({ prisma: undefined as any }));
vi.mock("~/db.server", () => ({
  get prisma() {
    return dbHolder.prisma;
  },
  get $replica() {
    return dbHolder.prisma;
  },
}));
const engineHolder = vi.hoisted(() => ({ engine: undefined as unknown }));
vi.mock("~/v3/runEngine.server", () => ({
  get engine() {
    return engineHolder.engine;
  },
}));
// The routing switch is import-time config (both run-ops URLs set); this file runs with them unset.
// A phase that needs the routing store's parent look-up turns it on here.
const routing = vi.hoisted(() => ({ byShard: false }));
vi.mock("~/v3/runStore.server", async (importOriginal) => ({
  ...(await importOriginal<typeof RunStoreServer>()),
  get runStoreRoutesByShard() {
    return routing.byShard;
  },
}));

import { RunEngine } from "@internal/run-engine";
import { setupAuthenticatedEnvironment } from "@internal/run-engine/tests";
import { MEMORYDB_SHARD_KEY, PostgresRunStore, RoutingRunStore } from "@internal/run-store";
import { containerTestWithIsolatedRedis as containerTest } from "@internal/testcontainers";
import { trace } from "@opentelemetry/api";
import { generateRunOpsIdV2, resolveShard, RunId } from "@trigger.dev/core/v3/isomorphic";
import type { PrismaClient } from "@trigger.dev/database";
import type { RedisOptions } from "ioredis";
import { countingRunStore } from "../app/runEngine/services/triggerTask.server.test.helpers";

vi.setConfig({ testTimeout: 120_000 });

// The batch rate limiter's Redis client is built from env at import, so the env points at the
// container before the dynamic import (as pauseEnvironment.server.test.ts). One case per file:
// the first import fixes the client.
async function loadService(redisOptions: RedisOptions) {
  process.env.RATE_LIMIT_REDIS_HOST = redisOptions.host;
  process.env.RATE_LIMIT_REDIS_PORT = String(redisOptions.port);
  process.env.RATE_LIMIT_REDIS_TLS_DISABLED = "true";
  const [
    { CreateBatchService },
    { BatchRateLimitExceededError, getBatchLimits },
    { MemoryDbTriggerRejected },
  ] = await Promise.all([
    import("~/runEngine/services/createBatch.server"),
    import("~/runEngine/concerns/batchLimits.server"),
    import("~/v3/runOpsMigration/memoryDbRejection.server"),
  ]);
  return {
    CreateBatchService,
    BatchRateLimitExceededError,
    getBatchLimits,
    MemoryDbTriggerRejected,
  };
}

function buildEngine(prisma: PrismaClient, redisOptions: RedisOptions, store?: RoutingRunStore) {
  return new RunEngine({
    prisma,
    ...(store ? { store } : {}),
    worker: {
      redis: redisOptions,
      workers: 1,
      tasksPerWorker: 10,
      pollIntervalMs: 100,
      disabled: true,
    },
    queue: { redis: redisOptions },
    runLock: { redis: redisOptions },
    machines: {
      defaultMachine: "small-1x",
      machines: {
        "small-1x": { name: "small-1x" as const, cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
      },
      baseCostInCents: 0.0005,
    },
    batchQueue: { redis: redisOptions },
    tracer: trace.getTracer("test", "0.0.0"),
  });
}

type Environment = Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>;

// A MemoryDB parent in the caller's environment, held where the stand-in under m reads it.
async function seedMemoryDbParent(prisma: PrismaClient, environment: Environment) {
  const id = generateRunOpsIdV2(MEMORYDB_SHARD_KEY);
  const friendlyId = RunId.toFriendlyId(id);
  await prisma.taskRun.create({
    data: {
      id,
      engine: "V2",
      status: "EXECUTING",
      friendlyId,
      taskIdentifier: "my-task",
      payload: '{"hello":"world"}',
      payloadType: "application/json",
      traceId: "trace_1",
      spanId: "span_1",
      queue: "task/my-task",
      runtimeEnvironmentId: environment.id,
      projectId: environment.projectId,
      organizationId: environment.organizationId,
      environmentType: environment.type,
      isTest: false,
      taskEventStore: "taskEvent",
    },
  });
  return friendlyId;
}

async function rowCounts(prisma: PrismaClient) {
  return {
    taskRun: await prisma.taskRun.count(),
    waitpoint: await prisma.waitpoint.count(),
    taskRunWaitpoint: await prisma.taskRunWaitpoint.count(),
    batchTaskRun: await prisma.batchTaskRun.count(),
  };
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the batch to be refused");
}

describe("CreateBatchService batches of MemoryDB runs", () => {
  // Catches: a batch of a MemoryDB run created, its parent blocked, or the environment's batch
  // quota spent, by the streaming endpoint; or one refused when the run store does not route by
  // shard (self-hosting with the run-ops URLs unset), where the base creates it in the one Postgres
  // store. One case: see loadService.
  containerTest(
    "refuses a MemoryDB batch before the rate limiter only when the run store routes by shard",
    async ({ prisma, redisOptions }) => {
      const { CreateBatchService, getBatchLimits, MemoryDbTriggerRejected } =
        await loadService(redisOptions);
      dbHolder.prisma = prisma;
      const calls: string[] = [];
      const store = new RoutingRunStore({
        new: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
        legacy: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
        shards: [
          {
            key: MEMORYDB_SHARD_KEY,
            store: countingRunStore(
              calls,
              new PostgresRunStore({ prisma, readOnlyPrisma: prisma })
            ),
            aliasOf: "new",
          },
        ],
      });
      const routingEngine = buildEngine(prisma, redisOptions, store);
      const singleStoreEngine = buildEngine(prisma, redisOptions);

      try {
        const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        const parentRunId = await seedMemoryDbParent(prisma, environment);
        const { rateLimiter } = await getBatchLimits(environment.organization);

        // A run store that does not route by shard: the batch is created, as on the base.
        routing.byShard = false;
        engineHolder.engine = singleStoreEngine;
        const created = await new CreateBatchService(prisma).call(environment, {
          runCount: 1,
          parentRunId,
          resumeParentOnCompletion: false,
        });
        expect(resolveShard(created.id)).toBe(MEMORYDB_SHARD_KEY);
        expect(
          await prisma.batchTaskRun.findFirst({ where: { friendlyId: created.id } })
        ).not.toBeNull();

        // The routing store: refused after the parent's one look-up, before the rate limiter and
        // before anything is written.
        routing.byShard = true;
        engineHolder.engine = routingEngine;
        const service = new CreateBatchService(prisma);
        for (const resumeParentOnCompletion of [true, false]) {
          const before = await rowCounts(prisma);
          const quotaBefore = await rateLimiter.getRemaining(environment.id);
          calls.length = 0;
          const error = await rejectionOf(
            service.call(environment, { runCount: 5, parentRunId, resumeParentOnCompletion })
          );
          expect(error).toBeInstanceOf(MemoryDbTriggerRejected);
          expect((error as InstanceType<typeof MemoryDbTriggerRejected>).groups).toEqual([]);
          expect(await rowCounts(prisma)).toEqual(before);
          expect(await rateLimiter.getRemaining(environment.id)).toBe(quotaBefore);
          expect(calls).toEqual(["findRun"]);
        }
      } finally {
        routing.byShard = false;
        engineHolder.engine = undefined;
        dbHolder.prisma = undefined;
        await routingEngine.quit();
        await singleStoreEngine.quit();
      }
    }
  );
});
