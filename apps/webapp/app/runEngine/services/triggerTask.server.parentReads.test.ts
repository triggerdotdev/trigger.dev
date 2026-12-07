// Split from triggerTask.server.test.ts (parent-read concerns) so CI's
// duration-based sharding can balance the container-heavy tests.
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import type * as RunStoreModule from "@internal/run-store";
import type * as GlobalFlagsRegistryModule from "~/v3/globalFlagsRegistry.server";
import type * as RunStoreServerModule from "~/v3/runStore.server";

// Mock the db prisma client. The service is constructed against a real
// testcontainer prisma instead — these empty singletons only satisfy the
// module-level imports of the production wiring (infrastructure boundary).
vi.mock("~/db.server", () => ({
  prisma: {},
  $replica: {},
  runOpsNewPrisma: {},
  runOpsLegacyPrisma: {},
  runOpsNewReplica: {},
  runOpsLegacyReplica: {},
}));
// Inherited harness boilerplate. The parent read under test takes the
// findRun(where, client) overload with this.prisma, so it does not consult this
// flag; the mock only satisfies other wiring imported transitively.
vi.mock("~/v3/runOpsMigration/splitMode.server", () => ({ isSplitEnabled: async () => false }));

vi.mock("~/services/platform.v3.server", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    getEntitlement: vi.fn(),
  };
});

// A case that sets the holder publishes its own list of unsupported groups; every other case, and
// the shipped-list assertions, read the real one.
const groupsHolder = vi.hoisted(() => ({ list: undefined as unknown }));
vi.mock("@internal/run-store", async (importOriginal) => {
  const actual = await importOriginal<typeof RunStoreModule>();
  return {
    ...actual,
    get MEMORYDB_UNSUPPORTED_GROUPS() {
      return groupsHolder.list ?? actual.MEMORYDB_UNSUPPORTED_GROUPS;
    },
  };
});

// A case that sets the holder answers the in-memory global flags; every other case reads the real
// registry.
const globalsHolder = vi.hoisted(() => ({
  flags: undefined as Record<string, unknown> | undefined,
}));
vi.mock("~/v3/globalFlagsRegistry.server", async (importOriginal) => {
  const actual = await importOriginal<typeof GlobalFlagsRegistryModule>();
  const real = actual.globalFlagsRegistry;
  return {
    ...actual,
    globalFlagsRegistry: {
      ...real,
      current: () => globalsHolder.flags ?? real.current(),
    },
  };
});

// The service and IdempotencyKeyConcern read parents through the runStore singleton. A case that
// sets the holder answers it with its own routing store; every other case keeps the real one.
// The routing switch is import-time config (both run-ops URLs set); this file runs with them unset,
// and the MemoryDB cases turn it on, as production has it wherever a store under m can exist.
const storeHolder = vi.hoisted(() => ({ store: undefined as unknown, routesByShard: false }));
vi.mock("~/v3/runStore.server", async (importOriginal) => {
  const actual = await importOriginal<typeof RunStoreServerModule>();
  return {
    ...actual,
    get runStore() {
      return storeHolder.store ?? actual.runStore;
    },
    get runStoreRoutesByShard() {
      return storeHolder.routesByShard;
    },
  };
});

import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "@internal/run-engine/tests";
import {
  MEMORYDB_SHARD_KEY,
  MEMORYDB_UNSUPPORTED_GROUPS,
  type MemoryDbBehaviourGroup,
  PostgresRunStore,
  RoutingRunStore,
} from "@internal/run-store";
import { assertNonNullable, containerTest } from "@internal/testcontainers";
import { trace } from "@opentelemetry/api";
import {
  classifyKind,
  generateRunOpsId,
  generateRunOpsIdV2,
  RunId,
} from "@trigger.dev/core/v3/isomorphic";
import type { PrismaClient } from "@trigger.dev/database";
import Redis from "ioredis";
import {
  MemoryDbTriggerRejected,
  refuseUnsupportedMemoryDbChild,
} from "~/v3/runOpsMigration/memoryDbRejection.server";
import { ServiceValidationError } from "~/v3/services/common.server";
import { DefaultTriggerTaskValidator } from "~/runEngine/validators/triggerTaskValidator";
import type { ParentRunValidationParams } from "~/runEngine/types";
import { IdempotencyKeyConcern } from "~/runEngine/concerns/idempotencyKeys.server";
import { DefaultQueueManager } from "~/runEngine/concerns/queues.server";
import { RunEngineTriggerTaskService } from "./triggerTask.server";
import {
  buildEngine,
  CapturingParentRunValidator,
  countingRunStore,
  MockPayloadProcessor,
  MockTraceEventConcern,
} from "./triggerTask.server.test.helpers";

vi.setConfig({ testTimeout: 60_000 }); // 60 seconds timeout

describe("RunEngineTriggerTaskService parent reads", () => {
  containerTest(
    "resolves the parent run through the run-ops store by minted run id",
    async ({ prisma, redisOptions }) => {
      const engine = buildEngine(prisma, redisOptions);

      try {
        const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        const taskIdentifier = "test-task";
        await setupBackgroundWorker(engine, environment, taskIdentifier);

        const validator = new CapturingParentRunValidator();
        const triggerTaskService = new RunEngineTriggerTaskService({
          engine,
          prisma,
          payloadProcessor: new MockPayloadProcessor(),
          queueConcern: new DefaultQueueManager(prisma, engine),
          idempotencyKeyConcern: new IdempotencyKeyConcern(
            prisma,
            engine,
            new MockTraceEventConcern()
          ),
          validator,
          traceEventConcern: new MockTraceEventConcern(),
          tracer: trace.getTracer("test", "0.0.0"),
          metadataMaximumSize: 1024 * 1024 * 1,
        });

        // Trigger a ROOT run first to create a real parent TaskRun.
        const parentResult = await triggerTaskService.call({
          taskId: taskIdentifier,
          environment,
          body: { payload: { kind: "parent" } },
        });
        assertNonNullable(parentResult);

        // Trigger a CHILD pointing at the parent's friendlyId. The service must
        // resolve the parent via runStore.findRun (minted RunId, env-scoped).
        const childResult = await triggerTaskService.call({
          taskId: taskIdentifier,
          environment,
          body: {
            payload: { kind: "child" },
            options: { parentRunId: parentResult.run.friendlyId },
          },
        });
        assertNonNullable(childResult);

        // The capturing validator observed the resolved parent — proving the
        // read ran (against the container DB) and returned the right row.
        expect(validator.capturedParentRun).not.toBe("unset");
        const capturedParent = validator.capturedParentRun;
        assertNonNullable(capturedParent);
        expect(capturedParent.id).toBe(parentResult.run.id);
        expect(capturedParent.friendlyId).toBe(parentResult.run.friendlyId);

        // depth and root carry through — proving parentRun.depth and the parent
        // id were read off the resolved row and threaded into the child.
        const parentRow = await prisma.taskRun.findUniqueOrThrow({
          where: { id: parentResult.run.id },
        });
        const childRow = await prisma.taskRun.findUniqueOrThrow({
          where: { id: childResult.run.id },
        });

        expect(childRow.depth).toBe(parentRow.depth + 1);
        expect(childRow.parentTaskRunId).toBe(parentRow.id);
        expect(childRow.rootTaskRunId).toBe(parentRow.id);
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "scopes the parent lookup to the run's environment (cross-env parent is not resolved)",
    async ({ prisma, redisOptions }) => {
      const engine = buildEngine(prisma, redisOptions);

      try {
        // Two independent authenticated environments. The setup helper hardcodes
        // several globally-unique fields (org/project slug, env apiKey/pkApiKey,
        // worker-group token hash), so rename envA's before the second call to
        // avoid unique-constraint collisions.
        const envA = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        await prisma.organization.update({
          where: { id: envA.organizationId },
          data: { slug: `${envA.organization.slug}-a` },
        });
        await prisma.project.update({
          where: { id: envA.projectId },
          data: { slug: `${envA.project.slug}-a`, externalRef: `${envA.project.externalRef}-a` },
        });
        await prisma.runtimeEnvironment.update({
          where: { id: envA.id },
          data: { apiKey: `${envA.apiKey}-a`, pkApiKey: `${envA.pkApiKey}-a` },
        });
        await prisma.workerGroupToken.updateMany({
          where: { tokenHash: "token_hash" },
          data: { tokenHash: "token_hash_a" },
        });
        await prisma.workerInstanceGroup.updateMany({
          where: { masterQueue: "default" },
          data: { masterQueue: "default_a" },
        });
        const envB = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        expect(envA.id).not.toBe(envB.id);
        expect(envA.organizationId).not.toBe(envB.organizationId);

        const taskIdentifier = "test-task";
        await setupBackgroundWorker(engine, envA, taskIdentifier);
        await setupBackgroundWorker(engine, envB, taskIdentifier);

        const validator = new CapturingParentRunValidator();
        const triggerTaskService = new RunEngineTriggerTaskService({
          engine,
          prisma,
          payloadProcessor: new MockPayloadProcessor(),
          queueConcern: new DefaultQueueManager(prisma, engine),
          idempotencyKeyConcern: new IdempotencyKeyConcern(
            prisma,
            engine,
            new MockTraceEventConcern()
          ),
          validator,
          traceEventConcern: new MockTraceEventConcern(),
          tracer: trace.getTracer("test", "0.0.0"),
          metadataMaximumSize: 1024 * 1024 * 1,
        });

        // A real parent run in envA.
        const parentResult = await triggerTaskService.call({
          taskId: taskIdentifier,
          environment: envA,
          body: { payload: { kind: "parent" } },
        });
        assertNonNullable(parentResult);

        // Trigger a child in envB pointing at the envA parent's friendlyId. The
        // env guard in runStore.findRun's `where` rejects the cross-env parent
        // in a single query, so the resolved parentRun is null.
        const childResult = await triggerTaskService.call({
          taskId: taskIdentifier,
          environment: envB,
          body: {
            payload: { kind: "child" },
            options: { parentRunId: parentResult.run.friendlyId },
          },
        });
        assertNonNullable(childResult);

        // validateParentRun was called with no resolved parent.
        expect(validator.capturedParentRun).not.toBe("unset");
        expect(validator.capturedParentRun ?? null).toBeNull();

        // The child still triggered, at the root depth with no parent linkage —
        // confirming the cross-env parent was dropped, not silently joined.
        const childRow = await prisma.taskRun.findUniqueOrThrow({
          where: { id: childResult.run.id },
        });
        expect(childRow.depth).toBe(0);
        expect(childRow.parentTaskRunId).toBeNull();
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest("a root trigger issues no parent lookup", async ({ prisma, redisOptions }) => {
    const engine = buildEngine(prisma, redisOptions);

    try {
      const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const taskIdentifier = "test-task";
      await setupBackgroundWorker(engine, environment, taskIdentifier);

      const validator = new CapturingParentRunValidator();
      const triggerTaskService = new RunEngineTriggerTaskService({
        engine,
        prisma,
        payloadProcessor: new MockPayloadProcessor(),
        queueConcern: new DefaultQueueManager(prisma, engine),
        idempotencyKeyConcern: new IdempotencyKeyConcern(
          prisma,
          engine,
          new MockTraceEventConcern()
        ),
        validator,
        traceEventConcern: new MockTraceEventConcern(),
        tracer: trace.getTracer("test", "0.0.0"),
        metadataMaximumSize: 1024 * 1024 * 1,
      });

      // Trigger with NO parentRunId.
      const result = await triggerTaskService.call({
        taskId: taskIdentifier,
        environment,
        body: { payload: { kind: "root" } },
      });
      assertNonNullable(result);

      // The validator ran but received no resolved parent: the parent read was
      // skipped because no parentRunId was supplied.
      expect(validator.capturedParentRun).not.toBe("unset");
      expect(validator.capturedParentRun).toBeUndefined();

      const runRow = await prisma.taskRun.findUniqueOrThrow({
        where: { id: result.run.id },
      });
      expect(runRow.depth).toBe(0);
      expect(runRow.parentTaskRunId).toBeNull();
    } finally {
      await engine.quit();
    }
  });
});

type Engine = ReturnType<typeof buildEngine>;

// The real parent-status check; everything else as CapturingParentRunValidator answers.
class ParentStatusValidator extends CapturingParentRunValidator {
  validateParentRun(params: ParentRunValidationParams) {
    return new DefaultTriggerTaskValidator().validateParentRun(params);
  }
}

function buildService(
  prisma: PrismaClient,
  engine: Engine,
  validator: CapturingParentRunValidator = new CapturingParentRunValidator()
) {
  return new RunEngineTriggerTaskService({
    engine,
    prisma,
    payloadProcessor: new MockPayloadProcessor(),
    queueConcern: new DefaultQueueManager(prisma, engine),
    idempotencyKeyConcern: new IdempotencyKeyConcern(prisma, engine, new MockTraceEventConcern()),
    validator,
    traceEventConcern: new MockTraceEventConcern(),
    tracer: trace.getTracer("test", "0.0.0"),
    metadataMaximumSize: 1024 * 1024 * 1,
  });
}

// A routing store whose MemoryDB key holds a counting stand-in over the container's database.
function routingWithStandIn(prisma: PrismaClient) {
  const calls: string[] = [];
  const standIn = countingRunStore(calls, new PostgresRunStore({ prisma, readOnlyPrisma: prisma }));
  const store = new RoutingRunStore({
    new: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
    legacy: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
    shards: [{ key: MEMORYDB_SHARD_KEY, store: standIn, aliasOf: "new" }],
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
  throw new Error("expected the trigger to be refused");
}

// The service reads the parent by id with its writer client, which the routing store sends to the
// owning store as a read on its primary: the stand-in's one expected call.
const PARENT_READ = ["findRunOnPrimary"];

function memoryDbRunFriendlyId() {
  return RunId.toFriendlyId(generateRunOpsIdV2(MEMORYDB_SHARD_KEY));
}

describe("RunEngineTriggerTaskService children of MemoryDB runs", () => {
  beforeEach(() => {
    storeHolder.routesByShard = true;
  });
  afterEach(() => {
    storeHolder.routesByShard = false;
  });

  // Catches: a child of a MemoryDB parent that is created, blocks its parent or claims a debounce key.
  containerTest(
    "refuses every kind of child of a MemoryDB parent before anything is written",
    async ({ prisma, redisOptions }) => {
      const engine = buildEngine(prisma, redisOptions);
      const redis = new Redis(redisOptions);
      const { calls, store } = routingWithStandIn(prisma);
      storeHolder.store = store;

      try {
        const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        const taskIdentifier = "test-task";
        await setupBackgroundWorker(engine, environment, taskIdentifier);
        const service = buildService(prisma, engine);

        // The parent: a root with a caller-supplied MemoryDB id is created, not refused.
        const parentFriendlyId = memoryDbRunFriendlyId();
        const parent = await service.call({
          taskId: taskIdentifier,
          environment,
          body: { payload: { kind: "parent" } },
          options: { runFriendlyId: parentFriendlyId },
        });
        assertNonNullable(parent);
        expect(parent.run.friendlyId).toBe(parentFriendlyId);

        const keyedEnvironment = {
          ...environment,
          organization: {
            ...environment.organization,
            featureFlags: { idempotencyStoreEnabled: true },
          },
        };

        const cases: Array<{
          name: string;
          environment?: typeof environment;
          options?: Record<string, unknown>;
          serviceOptions?: Record<string, unknown>;
          groups: MemoryDbBehaviourGroup[];
        }> = [
          { name: "plain", groups: ["parentAndChild"] },
          {
            name: "waiting",
            options: { resumeParentOnCompletion: true },
            groups: ["parentAndChild"],
          },
          {
            name: "delayed",
            options: { delay: "1h" },
            groups: ["parentAndChild", "delayAndRescheduling"],
          },
          {
            name: "debounced",
            options: { debounce: { key: "d1", delay: "5s" } },
            groups: ["parentAndChild", "delayAndRescheduling", "debounce"],
          },
          {
            name: "keyed in the body",
            options: { idempotencyKey: "k-body" },
            groups: ["parentAndChild", "idempotencyKeyFields"],
          },
          {
            name: "keyed in the service options",
            serviceOptions: { idempotencyKey: "k-options" },
            groups: ["parentAndChild", "idempotencyKeyFields"],
          },
          {
            name: "token",
            serviceOptions: { oneTimeUseToken: "token-1" },
            groups: ["parentAndChild", "idempotencyKeyFields"],
          },
          {
            name: "keyed with the idempotency flag on",
            environment: keyedEnvironment,
            options: { idempotencyKey: "k-flag" },
            groups: ["parentAndChild", "idempotencyKeyFields"],
          },
        ];

        await prisma.organization.update({
          where: { id: environment.organizationId },
          data: { featureFlags: { idempotencyStoreEnabled: true } },
        });

        for (const testCase of cases) {
          const before = await rowCounts(prisma);
          calls.length = 0;

          const error = await rejectionOf(
            service.call({
              taskId: taskIdentifier,
              environment: testCase.environment ?? environment,
              body: {
                payload: { kind: testCase.name },
                options: { parentRunId: parentFriendlyId, ...testCase.options },
              },
              options: testCase.serviceOptions,
            })
          );

          expect(error, testCase.name).toBeInstanceOf(MemoryDbTriggerRejected);
          expect(error, testCase.name).toBeInstanceOf(ServiceValidationError);
          const rejected = error as MemoryDbTriggerRejected;
          expect(rejected.message, testCase.name).toContain(parentFriendlyId);
          expect(rejected.groups, testCase.name).toEqual(testCase.groups);
          expect(await rowCounts(prisma), testCase.name).toEqual(before);
          expect(calls, testCase.name).toEqual(PARENT_READ);
          expect(await redis.keys("*debounce:*"), testCase.name).toEqual([]);
        }
      } finally {
        storeHolder.store = undefined;
        await redis.quit();
        await engine.quit();
      }
    }
  );

  // Catches: an idempotency-key check (a cached answer or a cleared key) before the refusal.
  containerTest(
    "refuses a keyed child of a MemoryDB parent before the idempotency-key check",
    async ({ prisma, redisOptions }) => {
      const engine = buildEngine(prisma, redisOptions);
      const { calls, store } = routingWithStandIn(prisma);
      storeHolder.store = store;

      try {
        const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        const taskIdentifier = "test-task";
        await setupBackgroundWorker(engine, environment, taskIdentifier);
        const service = buildService(prisma, engine);

        const parentFriendlyId = memoryDbRunFriendlyId();
        const parent = await service.call({
          taskId: taskIdentifier,
          environment,
          body: { payload: { kind: "parent" } },
          options: { runFriendlyId: parentFriendlyId },
        });
        assertNonNullable(parent);

        const cached = await service.call({
          taskId: taskIdentifier,
          environment,
          body: { payload: { kind: "cached" }, options: { idempotencyKey: "k-cached" } },
        });
        assertNonNullable(cached);

        let before = await rowCounts(prisma);
        calls.length = 0;
        const cachedError = await rejectionOf(
          service.call({
            taskId: taskIdentifier,
            environment,
            body: {
              payload: { kind: "child" },
              options: {
                parentRunId: parentFriendlyId,
                idempotencyKey: "k-cached",
                resumeParentOnCompletion: true,
              },
            },
          })
        );
        expect(cachedError).toBeInstanceOf(MemoryDbTriggerRejected);
        expect(await rowCounts(prisma)).toEqual(before);
        expect(calls).toEqual(PARENT_READ);

        const expiring = await service.call({
          taskId: taskIdentifier,
          environment,
          body: { payload: { kind: "expiring" }, options: { idempotencyKey: "k-expired" } },
        });
        assertNonNullable(expiring);
        await prisma.taskRun.update({
          where: { id: expiring.run.id },
          data: { idempotencyKeyExpiresAt: new Date(Date.now() - 60_000) },
        });

        before = await rowCounts(prisma);
        calls.length = 0;
        const expiredError = await rejectionOf(
          service.call({
            taskId: taskIdentifier,
            environment,
            body: {
              payload: { kind: "child" },
              options: { parentRunId: parentFriendlyId, idempotencyKey: "k-expired" },
            },
          })
        );
        expect(expiredError).toBeInstanceOf(MemoryDbTriggerRejected);
        expect(await rowCounts(prisma)).toEqual(before);
        expect(calls).toEqual(PARENT_READ);
        const expiredRow = await prisma.taskRun.findFirst({ where: { id: expiring.run.id } });
        assertNonNullable(expiredRow);
        expect(expiredRow.idempotencyKey).toBe("k-expired");
      } finally {
        storeHolder.store = undefined;
        await engine.quit();
      }
    }
  );

  // Catches: a refusal that reaches children of runs that are not in MemoryDB.
  containerTest(
    "creates children of cuid and generation 1 parents as before",
    async ({ prisma, redisOptions }) => {
      const engine = buildEngine(prisma, redisOptions);
      const { calls, store } = routingWithStandIn(prisma);
      storeHolder.store = store;

      try {
        const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        const taskIdentifier = "test-task";
        await setupBackgroundWorker(engine, environment, taskIdentifier);
        const service = buildService(prisma, engine);

        const parents = [
          { name: "cuid", runFriendlyId: undefined, kind: "cuid" },
          {
            name: "generation 1",
            runFriendlyId: RunId.toFriendlyId(generateRunOpsId()),
            kind: "runOpsId",
          },
        ] as const;

        for (const parentShape of parents) {
          const parent = await service.call({
            taskId: taskIdentifier,
            environment,
            body: { payload: { kind: "parent" } },
            options: parentShape.runFriendlyId ? { runFriendlyId: parentShape.runFriendlyId } : {},
          });
          assertNonNullable(parent);
          expect(classifyKind(parent.run.id), parentShape.name).toBe(parentShape.kind);

          calls.length = 0;
          const child = await service.call({
            taskId: taskIdentifier,
            environment,
            body: { payload: { kind: "child" }, options: { parentRunId: parent.run.friendlyId } },
          });
          assertNonNullable(child);

          const childRow = await prisma.taskRun.findFirst({ where: { id: child.run.id } });
          assertNonNullable(childRow);
          expect(childRow.parentTaskRunId, parentShape.name).toBe(parent.run.id);
          expect(classifyKind(child.run.id), parentShape.name).toBe(parentShape.kind);
          expect(calls, parentShape.name).toEqual([]);
        }
      } finally {
        storeHolder.store = undefined;
        await engine.quit();
      }
    }
  );

  // Catches: a child refused for a parent id shaped for MemoryDB when the run store does not route
  // by shard (self-hosting with the run-ops URLs unset), where no store under m can exist.
  containerTest(
    "with a run store that does not route by shard, creates children of an m-shaped parent as before",
    async ({ prisma, redisOptions }) => {
      const engine = buildEngine(prisma, redisOptions);
      storeHolder.store = new PostgresRunStore({ prisma, readOnlyPrisma: prisma });
      storeHolder.routesByShard = false;

      try {
        const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        const taskIdentifier = "test-task";
        await setupBackgroundWorker(engine, environment, taskIdentifier);
        const service = buildService(prisma, engine);

        const parentFriendlyId = memoryDbRunFriendlyId();
        const parent = await service.call({
          taskId: taskIdentifier,
          environment,
          body: { payload: { kind: "parent" } },
          options: { runFriendlyId: parentFriendlyId },
        });
        assertNonNullable(parent);

        const cases: Array<{ name: string; options?: Record<string, unknown> }> = [
          { name: "plain" },
          { name: "delayed", options: { delay: "1h" } },
          { name: "keyed", options: { idempotencyKey: "k-plain-store" } },
        ];
        for (const testCase of cases) {
          const child = await service.call({
            taskId: taskIdentifier,
            environment,
            body: {
              payload: { kind: testCase.name },
              options: { parentRunId: parentFriendlyId, ...testCase.options },
            },
          });
          assertNonNullable(child);
          const childRow = await prisma.taskRun.findFirst({ where: { id: child.run.id } });
          assertNonNullable(childRow);
          expect(childRow.parentTaskRunId, testCase.name).toBe(parent.run.id);
        }
      } finally {
        storeHolder.store = undefined;
        await engine.quit();
      }
    }
  );

  // Catches: a change for an organisation with residency on and the active run store flag off.
  containerTest(
    "with residency on and the active run store off, children behave as before and the id still refuses",
    async ({ prisma, redisOptions }) => {
      const engine = buildEngine(prisma, redisOptions);
      const { calls, store } = routingWithStandIn(prisma);
      storeHolder.store = store;

      try {
        const setup = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        const featureFlags = {
          runResidencyEnabled: true,
          waitpointStoreEnabled: true,
          checkpointStoreEnabled: true,
          clickhouseFeedEnabled: true,
          realtimeNativeOnly: true,
          idempotencyStoreEnabled: true,
          batchStoreEnabled: true,
          archiveStoreEnabled: true,
          outflowEnabled: true,
          activeRunStoreEnabled: false,
        };
        await prisma.organization.update({
          where: { id: setup.organizationId },
          data: { featureFlags },
        });
        const environment = { ...setup, organization: { ...setup.organization, featureFlags } };
        const taskIdentifier = "test-task";
        await setupBackgroundWorker(engine, environment, taskIdentifier);
        const service = buildService(prisma, engine);

        const generation1Parent = await service.call({
          taskId: taskIdentifier,
          environment,
          body: { payload: { kind: "parent" } },
          options: { runFriendlyId: RunId.toFriendlyId(generateRunOpsId()) },
        });
        assertNonNullable(generation1Parent);
        calls.length = 0;
        const child = await service.call({
          taskId: taskIdentifier,
          environment,
          body: {
            payload: { kind: "child" },
            options: { parentRunId: generation1Parent.run.friendlyId },
          },
        });
        assertNonNullable(child);
        expect(classifyKind(child.run.id)).toBe("runOpsId");
        const childRow = await prisma.taskRun.findFirst({ where: { id: child.run.id } });
        assertNonNullable(childRow);
        expect(childRow.parentTaskRunId).toBe(generation1Parent.run.id);
        expect(calls).toEqual([]);

        // A MemoryDB parent born while the flag was on is still refused: the id is the marker.
        const memoryDbParentId = memoryDbRunFriendlyId();
        const memoryDbParent = await service.call({
          taskId: taskIdentifier,
          environment,
          body: { payload: { kind: "parent" } },
          options: { runFriendlyId: memoryDbParentId },
        });
        assertNonNullable(memoryDbParent);
        const before = await rowCounts(prisma);
        calls.length = 0;
        const error = await rejectionOf(
          service.call({
            taskId: taskIdentifier,
            environment,
            body: { payload: { kind: "child" }, options: { parentRunId: memoryDbParentId } },
          })
        );
        expect(error).toBeInstanceOf(MemoryDbTriggerRejected);
        expect((error as MemoryDbTriggerRejected).groups).toEqual(["parentAndChild"]);
        expect(await rowCounts(prisma)).toEqual(before);
        expect(calls).toEqual(PARENT_READ);
      } finally {
        storeHolder.store = undefined;
        await engine.quit();
      }
    }
  );

  // Catches: the refusal answering before the parent's validation, where a waiting child of a
  // finished parent gets the validator's answer.
  containerTest(
    "keeps the parent validation's answer for a waiting child of a finished MemoryDB parent",
    async ({ prisma, redisOptions }) => {
      const engine = buildEngine(prisma, redisOptions);
      const { calls, store } = routingWithStandIn(prisma);
      storeHolder.store = store;

      try {
        const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        const taskIdentifier = "test-task";
        await setupBackgroundWorker(engine, environment, taskIdentifier);
        const service = buildService(prisma, engine, new ParentStatusValidator());

        const parentFriendlyId = memoryDbRunFriendlyId();
        const parent = await service.call({
          taskId: taskIdentifier,
          environment,
          body: { payload: { kind: "parent" } },
          options: { runFriendlyId: parentFriendlyId },
        });
        assertNonNullable(parent);
        await prisma.taskRun.update({
          where: { id: parent.run.id },
          data: { status: "COMPLETED_SUCCESSFULLY" },
        });

        const before = await rowCounts(prisma);
        calls.length = 0;
        const waiting = await rejectionOf(
          service.call({
            taskId: taskIdentifier,
            environment,
            body: {
              payload: { kind: "child" },
              options: { parentRunId: parentFriendlyId, resumeParentOnCompletion: true },
            },
          })
        );
        expect(waiting).toBeInstanceOf(ServiceValidationError);
        expect(waiting).not.toBeInstanceOf(MemoryDbTriggerRejected);
        expect((waiting as Error).message).toBe(
          `Cannot trigger ${taskIdentifier} as the parent run has a status of COMPLETED_SUCCESSFULLY`
        );

        // A child that does not wait passes the validation and is refused.
        const notWaiting = await rejectionOf(
          service.call({
            taskId: taskIdentifier,
            environment,
            body: { payload: { kind: "child" }, options: { parentRunId: parentFriendlyId } },
          })
        );
        expect(notWaiting).toBeInstanceOf(MemoryDbTriggerRejected);
        expect(await rowCounts(prisma)).toEqual(before);
        expect(calls).toEqual([...PARENT_READ, ...PARENT_READ]);
      } finally {
        storeHolder.store = undefined;
        await engine.quit();
      }
    }
  );

  // Catches: the service's flag input bound to anything but the organisation's idempotency flag.
  containerTest(
    "reads the organisation's idempotency flag for a keyed or token child when the list allows keys",
    async ({ prisma, redisOptions }) => {
      const engine = buildEngine(prisma, redisOptions);
      const { store } = routingWithStandIn(prisma);
      storeHolder.store = store;
      groupsHolder.list = ["parentAndChild"];

      try {
        const setup = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        const taskIdentifier = "test-task";
        await setupBackgroundWorker(engine, setup, taskIdentifier);
        const service = buildService(prisma, engine);

        const parentFriendlyId = memoryDbRunFriendlyId();
        const parent = await service.call({
          taskId: taskIdentifier,
          environment: setup,
          body: { payload: { kind: "parent" } },
          options: { runFriendlyId: parentFriendlyId },
        });
        assertNonNullable(parent);

        const outcomes: Record<string, unknown> = {};
        for (const flagOn of [true, false]) {
          const featureFlags = { idempotencyStoreEnabled: flagOn };
          await prisma.organization.update({
            where: { id: setup.organizationId },
            data: { featureFlags },
          });
          const environment = { ...setup, organization: { ...setup.organization, featureFlags } };
          for (const [kind, serviceOptions, options] of [
            ["keyed", {}, { idempotencyKey: `k-${flagOn}` }],
            ["token", { oneTimeUseToken: `token-${flagOn}` }, {}],
          ] as const) {
            const error = await rejectionOf(
              service.call({
                taskId: taskIdentifier,
                environment,
                body: { payload: { kind }, options: { parentRunId: parentFriendlyId, ...options } },
                options: serviceOptions,
              })
            );
            expect(error).toBeInstanceOf(MemoryDbTriggerRejected);
            outcomes[`${kind} flag ${flagOn ? "on" : "off"}`] = (
              error as MemoryDbTriggerRejected
            ).groups;
          }
        }
        expect(outcomes).toEqual({
          "keyed flag on": ["parentAndChild"],
          "token flag on": ["parentAndChild"],
          "keyed flag off": ["parentAndChild", "idempotencyKeyFields"],
          "token flag off": ["parentAndChild", "idempotencyKeyFields"],
        });
      } finally {
        groupsHolder.list = undefined;
        storeHolder.store = undefined;
        await engine.quit();
      }
    }
  );

  // Catches: a flag input that reads only the organisation's override and misses the global default.
  containerTest(
    "reads the idempotency flag's global default when the organisation has no override",
    async ({ prisma, redisOptions }) => {
      const engine = buildEngine(prisma, redisOptions);
      const { store } = routingWithStandIn(prisma);
      storeHolder.store = store;
      groupsHolder.list = ["parentAndChild"];

      try {
        const setup = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
        const taskIdentifier = "test-task";
        await setupBackgroundWorker(engine, setup, taskIdentifier);
        const service = buildService(prisma, engine);

        const parentFriendlyId = memoryDbRunFriendlyId();
        const parent = await service.call({
          taskId: taskIdentifier,
          environment: setup,
          body: { payload: { kind: "parent" } },
          options: { runFriendlyId: parentFriendlyId },
        });
        assertNonNullable(parent);

        const outcomes: Record<string, unknown> = {};
        for (const [name, globals, overrides] of [
          ["global on, no override", { idempotencyStoreEnabled: true }, {}],
          ["global off, no override", { idempotencyStoreEnabled: false }, {}],
          [
            "global on, override off",
            { idempotencyStoreEnabled: true },
            { idempotencyStoreEnabled: false },
          ],
        ] as const) {
          globalsHolder.flags = globals;
          await prisma.organization.update({
            where: { id: setup.organizationId },
            data: { featureFlags: overrides },
          });
          const environment = {
            ...setup,
            organization: { ...setup.organization, featureFlags: overrides },
          };
          for (const [kind, serviceOptions, options] of [
            ["keyed", {}, { idempotencyKey: `k-${name}` }],
            ["token", { oneTimeUseToken: `token-${name}` }, {}],
          ] as const) {
            const error = await rejectionOf(
              service.call({
                taskId: taskIdentifier,
                environment,
                body: { payload: { kind }, options: { parentRunId: parentFriendlyId, ...options } },
                options: serviceOptions,
              })
            );
            expect(error).toBeInstanceOf(MemoryDbTriggerRejected);
            outcomes[`${kind}: ${name}`] = (error as MemoryDbTriggerRejected).groups;
          }
        }
        expect(outcomes).toEqual({
          "keyed: global on, no override": ["parentAndChild"],
          "token: global on, no override": ["parentAndChild"],
          "keyed: global off, no override": ["parentAndChild", "idempotencyKeyFields"],
          "token: global off, no override": ["parentAndChild", "idempotencyKeyFields"],
          "keyed: global on, override off": ["parentAndChild", "idempotencyKeyFields"],
          "token: global on, override off": ["parentAndChild", "idempotencyKeyFields"],
        });
      } finally {
        globalsHolder.flags = undefined;
        groupsHolder.list = undefined;
        storeHolder.store = undefined;
        await engine.quit();
      }
    }
  );

  describe("the rule, group by group", () => {
    const memoryDbParent = () => {
      const id = generateRunOpsIdV2(MEMORYDB_SHARD_KEY);
      return { id, friendlyId: RunId.toFriendlyId(id) };
    };
    const none = { keyed: false, token: false, delayed: false, debounced: false };
    const kinds = {
      plain: none,
      delayed: { ...none, delayed: true },
      debounced: { ...none, debounced: true },
      keyed: { ...none, keyed: true },
      token: { ...none, token: true },
      keyedAndDelayed: { ...none, keyed: true, delayed: true },
    };
    type Kind = keyof typeof kinds;
    const kindNames = Object.keys(kinds) as Kind[];

    // Runs the rule for every kind; returns the refused groups (or null) and the flag reads per kind.
    function outcomes(args: {
      parent: { id: string; friendlyId: string };
      unsupportedGroups?: readonly MemoryDbBehaviourGroup[];
      flagOn?: boolean;
    }) {
      const result = {} as Record<Kind, { groups: MemoryDbBehaviourGroup[] | null; reads: number }>;
      for (const kind of kindNames) {
        let reads = 0;
        let groups: MemoryDbBehaviourGroup[] | null = null;
        try {
          refuseUnsupportedMemoryDbChild({
            parentRun: args.parent,
            ...kinds[kind],
            unsupportedGroups: args.unsupportedGroups,
            isIdempotencyFlagOn:
              args.flagOn === undefined
                ? undefined
                : () => {
                    reads++;
                    return args.flagOn!;
                  },
          });
        } catch (error) {
          expect(error).toBeInstanceOf(MemoryDbTriggerRejected);
          expect((error as Error).message).toContain(args.parent.friendlyId);
          groups = [...(error as MemoryDbTriggerRejected).groups];
        }
        result[kind] = { groups, reads };
      }
      return result;
    }

    // Catches: a group refused that the list leaves out, or one admitted that it names (a debounced
    // child needs delays too).
    it("refuses exactly the groups the list names, and reads the flag only when the list allows keys", () => {
      const parent = memoryDbParent();
      const allowed = { groups: null, reads: 0 };
      const read = (groups: MemoryDbBehaviourGroup[] | null) => ({ groups, reads: 1 });

      expect(outcomes({ parent, unsupportedGroups: [], flagOn: true })).toEqual({
        plain: allowed,
        delayed: allowed,
        debounced: allowed,
        keyed: read(null),
        token: read(null),
        keyedAndDelayed: read(null),
      });
      expect(outcomes({ parent, unsupportedGroups: [], flagOn: false })).toEqual({
        plain: allowed,
        delayed: allowed,
        debounced: allowed,
        keyed: read(["idempotencyKeyFields"]),
        token: read(["idempotencyKeyFields"]),
        keyedAndDelayed: read(["idempotencyKeyFields"]),
      });
      expect(outcomes({ parent, unsupportedGroups: ["parentAndChild"], flagOn: true })).toEqual({
        plain: { groups: ["parentAndChild"], reads: 0 },
        delayed: { groups: ["parentAndChild"], reads: 0 },
        debounced: { groups: ["parentAndChild"], reads: 0 },
        keyed: read(["parentAndChild"]),
        token: read(["parentAndChild"]),
        keyedAndDelayed: read(["parentAndChild"]),
      });
      expect(
        outcomes({ parent, unsupportedGroups: ["delayAndRescheduling"], flagOn: true })
      ).toEqual({
        plain: allowed,
        delayed: { groups: ["delayAndRescheduling"], reads: 0 },
        // A debounce delay is also an initial delay.
        debounced: { groups: ["delayAndRescheduling"], reads: 0 },
        keyed: read(null),
        token: read(null),
        keyedAndDelayed: read(["delayAndRescheduling"]),
      });
      expect(outcomes({ parent, unsupportedGroups: ["debounce"], flagOn: true })).toEqual({
        plain: allowed,
        delayed: allowed,
        debounced: { groups: ["debounce"], reads: 0 },
        keyed: read(null),
        token: read(null),
        keyedAndDelayed: read(null),
      });
      expect(
        outcomes({ parent, unsupportedGroups: ["idempotencyKeyFields"], flagOn: true })
      ).toEqual({
        plain: allowed,
        delayed: allowed,
        debounced: allowed,
        keyed: { groups: ["idempotencyKeyFields"], reads: 0 },
        token: { groups: ["idempotencyKeyFields"], reads: 0 },
        keyedAndDelayed: { groups: ["idempotencyKeyFields"], reads: 0 },
      });
    });

    // Catches: a group dropped from the shipped list, the list admitting a kind, or the flag read
    // although every child is refused.
    it("with the shipped list, refuses every kind and never reads the flag", () => {
      expect(MEMORYDB_UNSUPPORTED_GROUPS).toEqual([
        "parentAndChild",
        "batchMembership",
        "idempotencyKeyFields",
        "delayAndRescheduling",
        "debounce",
      ]);
      const parent = memoryDbParent();
      expect(
        outcomes({ parent, unsupportedGroups: MEMORYDB_UNSUPPORTED_GROUPS, flagOn: true })
      ).toEqual({
        plain: { groups: ["parentAndChild"], reads: 0 },
        delayed: { groups: ["parentAndChild", "delayAndRescheduling"], reads: 0 },
        debounced: { groups: ["parentAndChild", "delayAndRescheduling", "debounce"], reads: 0 },
        keyed: { groups: ["parentAndChild", "idempotencyKeyFields"], reads: 0 },
        token: { groups: ["parentAndChild", "idempotencyKeyFields"], reads: 0 },
        keyedAndDelayed: {
          groups: ["parentAndChild", "idempotencyKeyFields", "delayAndRescheduling"],
          reads: 0,
        },
      });
      // The default list is the shipped one.
      expect(outcomes({ parent, flagOn: true })).toEqual(
        outcomes({ parent, unsupportedGroups: MEMORYDB_UNSUPPORTED_GROUPS, flagOn: true })
      );
    });

    // Catches: a refusal keyed on anything but a MemoryDB parent id.
    it("never refuses or reads the flag for a parent that is not in MemoryDB", () => {
      const parents = [
        RunId.generate(),
        // A cuid whose last characters spell the MemoryDB tail: still a legacy id.
        { id: `c${"a".repeat(22)}m2`, friendlyId: "" },
        { id: generateRunOpsId(), friendlyId: "" },
        { id: generateRunOpsIdV2("a"), friendlyId: "" },
      ].map((p) => ({ id: p.id, friendlyId: p.friendlyId || RunId.toFriendlyId(p.id) }));
      const lists: Array<readonly MemoryDbBehaviourGroup[]> = [
        [],
        ["parentAndChild"],
        ["idempotencyKeyFields"],
        MEMORYDB_UNSUPPORTED_GROUPS,
      ];
      for (const parent of parents) {
        for (const unsupportedGroups of lists) {
          for (const flagOn of [true, false]) {
            for (const outcome of Object.values(outcomes({ parent, unsupportedGroups, flagOn }))) {
              expect(outcome).toEqual({ groups: null, reads: 0 });
            }
          }
        }
      }
    });

    // Catches: a refusal for an m-shaped parent when the run store does not route by shard.
    it("never refuses or reads the flag when the run store does not route by shard", () => {
      storeHolder.routesByShard = false;
      const lists: Array<readonly MemoryDbBehaviourGroup[]> = [[], MEMORYDB_UNSUPPORTED_GROUPS];
      for (const unsupportedGroups of lists) {
        for (const flagOn of [true, false, undefined]) {
          const result = outcomes({ parent: memoryDbParent(), unsupportedGroups, flagOn });
          for (const outcome of Object.values(result)) {
            expect(outcome).toEqual({ groups: null, reads: 0 });
          }
        }
      }
    });

    // Catches: an unbound flag input that admits keyed or token children.
    it("with no flag input and an empty list, refuses keyed and token children", () => {
      const result = outcomes({ parent: memoryDbParent(), unsupportedGroups: [] });
      expect(result.keyed.groups).toEqual(["idempotencyKeyFields"]);
      expect(result.token.groups).toEqual(["idempotencyKeyFields"]);
      expect(result.keyedAndDelayed.groups).toEqual(["idempotencyKeyFields"]);
      expect(result.plain.groups).toBeNull();
      expect(result.delayed.groups).toBeNull();
      expect(result.debounced.groups).toBeNull();
    });
  });
});
