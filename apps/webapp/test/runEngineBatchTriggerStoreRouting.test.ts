import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import type * as RunStoreServer from "~/v3/runStore.server";

// Redirect the module-level db client to the per-test container prisma so the worker-path
// env resolution (`findEnvironmentById`/`controlPlaneResolver`, which read `~/db.server`)
// hits the real container DB. The DB itself is never mocked — only the module binding is
// pointed at the container client created by the fixture.
const dbHolder = vi.hoisted(() => ({ prisma: undefined as any }));
vi.mock("~/db.server", () => ({
  get prisma() {
    return dbHolder.prisma;
  },
  get $replica() {
    return dbHolder.prisma;
  },
}));

// The routing switch is import-time config (both run-ops URLs set); this file runs with them unset.
// The MemoryDB cases turn it on, as production has it wherever a store under m can exist.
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
import { BatchId, generateRunOpsIdV2, resolveShard, RunId } from "@trigger.dev/core/v3/isomorphic";
import type { PrismaClient } from "@trigger.dev/database";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { env } from "~/env.server";
import { RunEngineBatchTriggerService } from "../app/runEngine/services/batchTrigger.server";
import { countingRunStore } from "../app/runEngine/services/triggerTask.server.test.helpers";
import { MemoryDbTriggerRejected } from "../app/v3/runOpsMigration/memoryDbRejection.server";

vi.setConfig({ testTimeout: 120_000 });

function buildEngine(prisma: PrismaClient, redisOptions: any, store?: RoutingRunStore) {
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

function batchCreateData(params: {
  id: string;
  friendlyId: string;
  runtimeEnvironmentId: string;
  runCount: number;
  payload: string;
}) {
  return {
    id: params.id,
    friendlyId: params.friendlyId,
    runtimeEnvironmentId: params.runtimeEnvironmentId,
    runCount: params.runCount,
    runIds: [] as string[],
    payload: params.payload,
    payloadType: "application/json",
    options: {},
    batchVersion: "runengine:v1",
  };
}

describe("RunEngineBatchTriggerService store routing", () => {
  // The service issues BatchTaskRun create/find/update through `this._engine.runStore`.
  // With an injected RoutingRunStore whose NEW slot is a PostgresRunStore, those calls
  // land on the run-ops store (born on NEW), not on a separate `this._prisma` path.
  containerTest(
    "create/find/update route through the injected run-ops store",
    async ({ prisma, redisOptions }) => {
      dbHolder.prisma = prisma;
      const runStore = new RoutingRunStore({
        new: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
        legacy: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
      });
      const engine = buildEngine(prisma, redisOptions, runStore);

      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");

      const service = new RunEngineBatchTriggerService("sequential", prisma, engine);

      // The service holds the injected routing store.
      expect(service["_engine"].runStore).toBe(runStore);

      // (create) Born on the run-ops store and present in the DB.
      const { id, friendlyId } = BatchId.generate();
      const created = await service["_engine"].runStore.createBatchTaskRun(
        batchCreateData({
          id,
          friendlyId,
          runtimeEnvironmentId: authenticatedEnvironment.id,
          runCount: 1,
          payload: "[]",
        })
      );
      expect(created.id).toBe(id);
      expect(await prisma.batchTaskRun.findUnique({ where: { id } })).not.toBeNull();

      // (find + update) Drive the worker entrypoint with an empty payload so no child runs
      // are triggered: the path exercises findBatchTaskRunById -> findEnvironmentById ->
      // inline-payload parse -> updateBatchTaskRun, all through the store.
      await service.processBatchTaskRun({
        batchId: id,
        processingId: "0",
        range: { start: 0, count: 50 },
        attemptCount: 0,
        strategy: "sequential",
      });

      // The update routed through the store ran (processingJobsCount incremented by the 0
      // processed items; runIds untouched). The row is the one written to the run-ops DB.
      const after = await prisma.batchTaskRun.findUnique({ where: { id } });
      expect(after).not.toBeNull();
      expect(after!.processingJobsCount).toBe(0);
      expect(after!.runIds).toEqual([]);

      await engine.quit();
    }
  );

  // Single-DB passthrough (self-host collapse): with no `store` injected, the engine
  // defaults to a PostgresRunStore over the one client, byte-identical to pre-routing.
  containerTest(
    "single-DB passthrough uses the default PostgresRunStore",
    async ({ prisma, redisOptions }) => {
      dbHolder.prisma = prisma;
      const engine = buildEngine(prisma, redisOptions);

      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");

      const service = new RunEngineBatchTriggerService("sequential", prisma, engine);

      // The default store is a plain PostgresRunStore (no RoutingRunStore, no second client).
      expect(service["_engine"].runStore).toBeInstanceOf(PostgresRunStore);
      expect(service["_engine"].runStore).not.toBeInstanceOf(RoutingRunStore);

      const { id, friendlyId } = BatchId.generate();
      await service["_engine"].runStore.createBatchTaskRun(
        batchCreateData({
          id,
          friendlyId,
          runtimeEnvironmentId: authenticatedEnvironment.id,
          runCount: 1,
          payload: "[]",
        })
      );

      await service.processBatchTaskRun({
        batchId: id,
        processingId: "0",
        range: { start: 0, count: 50 },
        attemptCount: 0,
        strategy: "sequential",
      });

      const after = await prisma.batchTaskRun.findUnique({ where: { id } });
      expect(after).not.toBeNull();
      expect(after!.processingJobsCount).toBe(0);

      await engine.quit();
    }
  );
});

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

function routingWithStandIn(prisma: PrismaClient) {
  const calls: string[] = [];
  const store = new RoutingRunStore({
    new: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
    legacy: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
    shards: [
      {
        key: MEMORYDB_SHARD_KEY,
        store: countingRunStore(calls, new PostgresRunStore({ prisma, readOnlyPrisma: prisma })),
        aliasOf: "new",
      },
    ],
  });
  return { calls, store };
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

// A waiting batch reads its parent by id once; one that does not wait may read it at most once.
function expectOnlyParentReads(calls: string[], waiting: boolean) {
  if (waiting) {
    expect(calls).toEqual(["findRun"]);
  } else {
    expect(calls.length).toBeLessThanOrEqual(1);
    expect(calls.every((call) => call === "findRun")).toBe(true);
  }
}

// A local HTTP endpoint as the object store: it records every request and answers 200. The batch
// service takes no object-store settings of its own (it uploads through objectStore.server, which
// reads them from env), so the case points env at the endpoint and restores it on close.
async function recordingObjectStore() {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    req.resume();
    req.on("end", () => res.writeHead(200).end());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const saved = {
    OBJECT_STORE_BASE_URL: env.OBJECT_STORE_BASE_URL,
    OBJECT_STORE_BUCKET: env.OBJECT_STORE_BUCKET,
    OBJECT_STORE_ACCESS_KEY_ID: env.OBJECT_STORE_ACCESS_KEY_ID,
    OBJECT_STORE_SECRET_ACCESS_KEY: env.OBJECT_STORE_SECRET_ACCESS_KEY,
    OBJECT_STORE_REGION: env.OBJECT_STORE_REGION,
    OBJECT_STORE_DEFAULT_PROTOCOL: env.OBJECT_STORE_DEFAULT_PROTOCOL,
  };
  Object.assign(env, {
    OBJECT_STORE_BASE_URL: `http://127.0.0.1:${port}`,
    OBJECT_STORE_BUCKET: "packets",
    OBJECT_STORE_ACCESS_KEY_ID: "test-access-key",
    OBJECT_STORE_SECRET_ACCESS_KEY: "test-secret-key",
    OBJECT_STORE_REGION: "us-east-1",
    OBJECT_STORE_DEFAULT_PROTOCOL: undefined,
  });
  return {
    requests,
    close: async () => {
      Object.assign(env, saved);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("batches of MemoryDB runs", () => {
  beforeEach(() => {
    routing.byShard = true;
  });
  afterEach(() => {
    routing.byShard = false;
  });

  // Catches: a batch of a MemoryDB run created, or its parent blocked, by the version 2 endpoint.
  containerTest(
    "RunEngineBatchTriggerService refuses a MemoryDB batch before anything is written",
    async ({ prisma, redisOptions }) => {
      dbHolder.prisma = prisma;
      const { calls, store } = routingWithStandIn(prisma);
      const engine = buildEngine(prisma, redisOptions, store);

      try {
        const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        const parentRunId = await seedMemoryDbParent(prisma, environment);
        const service = new RunEngineBatchTriggerService("sequential", prisma, engine);

        for (const resumeParentOnCompletion of [true, false]) {
          const before = await rowCounts(prisma);
          calls.length = 0;
          const error = await rejectionOf(
            service.call(environment, {
              items: [{ task: "test-task", payload: { n: 1 } }],
              parentRunId,
              resumeParentOnCompletion,
            })
          );
          expect(error).toBeInstanceOf(MemoryDbTriggerRejected);
          expect((error as MemoryDbTriggerRejected).groups).toEqual([]);
          expect(await rowCounts(prisma)).toEqual(before);
          expectOnlyParentReads(calls, resumeParentOnCompletion);
        }
      } finally {
        await engine.quit();
      }
    }
  );

  // Catches: a payload offloaded to the object store before a MemoryDB batch is refused.
  containerTest(
    "RunEngineBatchTriggerService refuses a MemoryDB batch before offloading its payload",
    async ({ prisma, redisOptions }) => {
      dbHolder.prisma = prisma;
      const { store } = routingWithStandIn(prisma);
      const engine = buildEngine(prisma, redisOptions, store);
      const objectStore = await recordingObjectStore();

      try {
        const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        const parentRunId = await seedMemoryDbParent(prisma, environment);
        const service = new RunEngineBatchTriggerService("sequential", prisma, engine);
        // Over the offload threshold, so the batch payload would be uploaded.
        const payload = { blob: "x".repeat(env.TASK_PAYLOAD_OFFLOAD_THRESHOLD + 1) };

        const before = await rowCounts(prisma);
        const error = await rejectionOf(
          service.call(environment, {
            items: [{ task: "test-task", payload }],
            parentRunId,
            resumeParentOnCompletion: false,
          })
        );
        expect(error).toBeInstanceOf(MemoryDbTriggerRejected);
        expect(await rowCounts(prisma)).toEqual(before);
        expect(objectStore.requests).toEqual([]);
      } finally {
        await objectStore.close();
        await engine.quit();
      }
    }
  );

  // Catches: a batch of an m-shaped parent refused when the run store does not route by shard
  // (self-hosting with the run-ops URLs unset), where the base mints its batch id from the parent's
  // shape and creates the batch in the one Postgres store.
  containerTest(
    "with a run store that does not route by shard, creates a batch of an m-shaped parent as before",
    async ({ prisma, redisOptions }) => {
      dbHolder.prisma = prisma;
      routing.byShard = false;
      const engine = buildEngine(prisma, redisOptions);

      try {
        const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        const parentRunId = await seedMemoryDbParent(prisma, environment);
        const service = new RunEngineBatchTriggerService("sequential", prisma, engine);

        const result = await service.call(environment, {
          items: [],
          parentRunId,
          resumeParentOnCompletion: false,
        });

        expect(resolveShard(result.id)).toBe(MEMORYDB_SHARD_KEY);
        const batch = await prisma.batchTaskRun.findFirst({ where: { friendlyId: result.id } });
        expect(batch).not.toBeNull();
      } finally {
        await engine.quit();
      }
    }
  );
});
