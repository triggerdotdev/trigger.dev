import { RunEngine } from "@internal/run-engine";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "@internal/run-engine/tests";
import { containerTest } from "@internal/testcontainers";
import { trace } from "@opentelemetry/api";
import type { PrismaClient } from "@trigger.dev/database";
import plugin from "@trigger.dev/rbac";
import { createHash } from "node:crypto";
import { describe, expect, onTestFinished, vi } from "vitest";
import { TEST_ORG_FEATURE_FLAGS, uniqueId } from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

vi.hoisted(() => {
  Object.assign(process.env, {
    DATABASE_URL: "postgresql://unused:unused@localhost:5432/unused",
    DIRECT_URL: "postgresql://unused:unused@localhost:5432/unused",
    MAGIC_LINK_SECRET: "magic-link-secret-for-tests",
    SESSION_SECRET: "test-user-actor-secret",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
    DEPLOY_REGISTRY_HOST: "registry.test",
    V4_DEPLOY_REGISTRY_HOST: "registry.test",
    CLICKHOUSE_URL: "http://localhost:8123",
  });
});

const mocks = vi.hoisted(() => ({
  db: undefined as unknown as Record<string | symbol, unknown>,
  rbac: undefined as unknown as Record<string, (...args: any[]) => any>,
}));

vi.mock("~/mcp/confirm/storeInstance.server", () => import("./helpers/mcpConfirm"));
vi.mock("~/db.server", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  get sqlDatabaseSchema() {
    return testSqlDatabaseSchema;
  },
  $replica: new Proxy({}, { get: (_, prop) => mocks.db[prop] }),
  prisma: new Proxy({}, { get: (_, prop) => mocks.db[prop] }),
}));
vi.mock("~/services/rbac.server", () => ({
  rbac: new Proxy(
    {},
    {
      get:
        (_, prop: string) =>
        (...args: unknown[]) =>
          mocks.rbac[prop](...args),
    }
  ),
}));

import type { McpIdentity } from "~/mcp/types";
import { createTasksWriteTools } from "~/mcp/tools/tasksWrite.server";
import { IdempotencyKeyConcern } from "~/runEngine/concerns/idempotencyKeys.server";
import { DefaultQueueManager } from "~/runEngine/concerns/queues.server";
import { RunEngineTriggerTaskService } from "~/runEngine/services/triggerTask.server";
import { approveAll, expectPending, pending, resetConfirmations } from "./helpers/mcpConfirm";
import {
  MockPayloadProcessor,
  MockTraceEventConcern,
  MockTriggerTaskValidator,
} from "./engine/triggerTaskTestHelpers";
import { testSqlDatabaseSchema } from "./helpers/sqlDatabaseSchema";

describe("trigger_task through the run engine", () => {
  // Catches: an option dropped or renamed between the tool and the trigger service, or a ttl the caller did not pass replacing the task's own.
  containerTest(
    "stores the run with the options it was triggered with and the task's ttl unless one is passed",
    async ({ prisma, redisOptions }) => {
      mocks.db = prisma as unknown as Record<string | symbol, unknown>;
      mocks.rbac = plugin.create(
        { primary: prisma, replica: prisma },
        { forceFallback: true }
      ) as any;
      resetConfirmations({ autoApprove: true });

      const engine = new RunEngine({
        prisma,
        worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, pollIntervalMs: 100 },
        queue: { redis: redisOptions },
        runLock: { redis: redisOptions },
        machines: {
          defaultMachine: "small-1x",
          machines: {
            "small-1x": { name: "small-1x" as const, cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
          },
          baseCostInCents: 0.0005,
        },
        tracer: trace.getTracer("test", "0.0.0"),
      });
      onTestFinished(() => engine.quit());

      const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      await prisma.organization.update({
        where: { id: environment.organizationId },
        data: { featureFlags: TEST_ORG_FEATURE_FLAGS },
      });
      await setupBackgroundWorker(engine, environment, "test-task");
      await prisma.runtimeEnvironment.update({
        where: { id: environment.id },
        data: { slug: "prod" },
      });
      await prisma.backgroundWorkerTask.updateMany({
        where: { runtimeEnvironmentId: environment.id, slug: "test-task" },
        data: { ttl: "1h" },
      });
      const service = new RunEngineTriggerTaskService({
        engine,
        prisma,
        payloadProcessor: new MockPayloadProcessor(),
        queueConcern: new DefaultQueueManager(prisma, engine),
        idempotencyKeyConcern: new IdempotencyKeyConcern(
          prisma,
          engine,
          new MockTraceEventConcern()
        ),
        validator: new MockTriggerTaskValidator(),
        traceEventConcern: new MockTraceEventConcern(),
        tracer: trace.getTracer("test", "0.0.0"),
        metadataMaximumSize: 1024 * 1024,
      });

      const user = await prisma.user.create({
        data: { email: `${uniqueId("user")}@test.com`, authenticationMethod: "MAGIC_LINK" },
      });
      await prisma.orgMember.create({
        data: { userId: user.id, organizationId: environment.organizationId, role: "ADMIN" },
      });
      const pat = `tr_pat_${uniqueId("tok")}`;
      const token = await prisma.personalAccessToken.create({
        data: {
          name: "mcp",
          encryptedToken: {},
          obfuscatedToken: "tr_pat_****",
          hashedToken: createHash("sha256").update(pat).digest("hex"),
          userId: user.id,
        },
      });
      const identity: McpIdentity = { kind: "pat", userId: user.id, tokenId: token.id };
      const request = new Request("https://api.trigger.dev/mcp", {
        headers: { Authorization: `Bearer ${pat}` },
      });

      const trigger = createTasksWriteTools({
        triggerTask: async (taskId, env, body, triggerSource) => {
          const result = await service.call({
            taskId,
            environment: env,
            body,
            options: { triggerSource },
          });
          return result ? { id: result.run.friendlyId } : undefined;
        },
        isDevConnected: async () => true,
      }).find((t) => t.name === "trigger_task")!.handler;

      const stored = async (options: Record<string, unknown>) => {
        const result = await trigger(
          {
            projectRef: environment.project.externalRef,
            environment: "prod",
            taskId: "test-task",
            payload: {},
            options,
          },
          identity,
          request
        );
        const runId = result.content[0]!.text!.match(/run (run_\w+) created\./)![1];
        return prisma.taskRun.findFirstOrThrow({ where: { friendlyId: runId } });
      };

      const run = await stored({
        metadata: { user: { id: 7 } },
        priority: 30,
        concurrencyKey: "user-7",
      });
      expect(JSON.parse(run.metadata!)).toEqual({ user: { id: 7 } });
      expect(run.priorityMs).toBe(30_000);
      expect(run.concurrencyKey).toBe("user-7");
      expect({ declared: run.ttl, passed: (await stored({ ttl: "5m" })).ttl }).toEqual({
        declared: "1h",
        passed: "5m",
      });
    }
  );
});

async function triggerSetup(
  prisma: PrismaClient,
  redisOptions: any,
  tasks: string[],
  hasLiveIdempotentRun?: (taskId: string, environmentId: string, key: string) => Promise<boolean>
) {
  mocks.db = prisma as unknown as Record<string | symbol, unknown>;
  mocks.rbac = plugin.create({ primary: prisma, replica: prisma }, { forceFallback: true }) as any;
  resetConfirmations({ autoApprove: true });

  const engine = new RunEngine({
    prisma,
    worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, pollIntervalMs: 100 },
    queue: { redis: redisOptions },
    runLock: { redis: redisOptions },
    machines: {
      defaultMachine: "small-1x",
      machines: {
        "small-1x": { name: "small-1x" as const, cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
      },
      baseCostInCents: 0.0005,
    },
    tracer: trace.getTracer("test", "0.0.0"),
  });
  onTestFinished(() => engine.quit());

  const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
  await prisma.organization.update({
    where: { id: environment.organizationId },
    data: { featureFlags: TEST_ORG_FEATURE_FLAGS },
  });
  if (tasks.length > 0) await setupBackgroundWorker(engine, environment, tasks);
  await prisma.runtimeEnvironment.update({ where: { id: environment.id }, data: { slug: "prod" } });
  const service = new RunEngineTriggerTaskService({
    engine,
    prisma,
    payloadProcessor: new MockPayloadProcessor(),
    queueConcern: new DefaultQueueManager(prisma, engine),
    idempotencyKeyConcern: new IdempotencyKeyConcern(prisma, engine, new MockTraceEventConcern()),
    validator: new MockTriggerTaskValidator(),
    traceEventConcern: new MockTraceEventConcern(),
    tracer: trace.getTracer("test", "0.0.0"),
    metadataMaximumSize: 1024 * 1024,
  });

  const user = await prisma.user.create({
    data: { email: `${uniqueId("user")}@test.com`, authenticationMethod: "MAGIC_LINK" },
  });
  await prisma.orgMember.create({
    data: { userId: user.id, organizationId: environment.organizationId, role: "ADMIN" },
  });
  const pat = `tr_pat_${uniqueId("tok")}`;
  const token = await prisma.personalAccessToken.create({
    data: {
      name: "mcp",
      encryptedToken: {},
      obfuscatedToken: "tr_pat_****",
      hashedToken: createHash("sha256").update(pat).digest("hex"),
      userId: user.id,
    },
  });
  const identity: McpIdentity = { kind: "pat", userId: user.id, tokenId: token.id };
  const request = new Request("https://api.trigger.dev/mcp", {
    headers: { Authorization: `Bearer ${pat}` },
  });

  const handler = createTasksWriteTools({
    triggerTask: async (taskId, env, body, triggerSource) => {
      const result = await service.call({
        taskId,
        environment: env,
        body,
        options: { triggerSource },
      });
      return result ? { id: result.run.friendlyId } : undefined;
    },
    isDevConnected: async () => true,
    hasLiveIdempotentRun,
  }).find((t) => t.name === "trigger_task")!.handler;

  return {
    trigger: async (taskId: string, options?: { idempotencyKey: string }) => {
      const result = await handler(
        {
          projectRef: environment.project.externalRef,
          environment: "prod",
          taskId,
          payload: {},
          options,
        },
        identity,
        request
      );
      return { isError: result.isError ?? false, text: result.content[0]!.text! };
    },
    runs: () => prisma.taskRun.count({ where: { runtimeEnvironmentId: environment.id } }),
    promote: (taskIds: string[]) => setupBackgroundWorker(engine, environment, taskIds),
  };
}

describe("trigger_task refuses a task the environment cannot run", () => {
  containerTest(
    "refuses when the environment has no current version",
    async ({ prisma, redisOptions }) => {
      const { trigger, runs } = await triggerSetup(prisma, redisOptions, []);

      expect(await trigger("test-task")).toEqual({
        isError: true,
        text: "prod has no current version yet, so no task can be triggered. Deploy, or run the dev command for the dev environment. Nothing was triggered.",
      });
      expect(await runs()).toBe(0);
    }
  );

  containerTest(
    "refuses a task missing from the current version and triggers one in it",
    async ({ prisma, redisOptions }) => {
      const { trigger, runs } = await triggerSetup(prisma, redisOptions, ["test-task"]);

      const missing = await trigger("missing-task");
      expect(missing.isError).toBe(true);
      expect(missing.text).toMatch(
        /^Task missing-task was not found in version \S+ of prod, see list_tasks; nothing was triggered\.$/
      );
      expect(await runs()).toBe(0);

      expect((await trigger("test-task")).text).toMatch(/run run_\w+ created\./);
      expect(await runs()).toBe(1);
    }
  );

  containerTest(
    "refuses a task missing from the current version before a confirmation",
    async ({ prisma, redisOptions }) => {
      const { trigger, runs } = await triggerSetup(prisma, redisOptions, ["test-task"]);
      resetConfirmations({ autoApprove: false });

      const missing = await trigger("missing-task");

      expect(missing.text).toMatch(/^Task missing-task was not found in version \S+ of prod/);
      expect(pending()).toEqual([]);
      expect(await runs()).toBe(0);
    }
  );

  containerTest(
    "refuses an approved trigger once the task left the current version",
    async ({ prisma, redisOptions }) => {
      const { trigger, runs, promote } = await triggerSetup(prisma, redisOptions, ["test-task"]);
      resetConfirmations({ autoApprove: false });

      await expectPending(trigger("test-task"));
      await approveAll();
      await promote(["other-task"]);
      const approved = await trigger("test-task");

      expect(approved.isError).toBe(true);
      expect(approved.text).toMatch(/^Task test-task was not found in version \S+ of prod/);
      expect(await runs()).toBe(0);
    }
  );

  containerTest(
    "checks the version without reading the deployment's task list",
    async ({ prisma, redisOptions }) => {
      const { trigger } = await triggerSetup(prisma, redisOptions, ["test-task"]);
      const reads: string[] = [];
      mocks.db = prisma.$extends({
        query: {
          $allModels: {
            async $allOperations({ model, operation, args, query }) {
              reads.push(`${model}.${operation} ${JSON.stringify(args)}`);
              return query(args);
            },
          },
        },
      }) as unknown as Record<string | symbol, unknown>;

      expect((await trigger("test-task")).text).toMatch(/run run_\w+ created\./);
      expect(reads.some((read) => read.startsWith("WorkerDeploymentPromotion."))).toBe(true);
      expect(reads.filter((read) => read.includes('"tasks":true'))).toEqual([]);
    }
  );

  containerTest(
    "returns the existing run for an idempotent retry after the task left the version",
    async ({ prisma, redisOptions }) => {
      const { trigger, runs, promote } = await triggerSetup(prisma, redisOptions, ["test-task"]);
      const first = await trigger("test-task", { idempotencyKey: "order-1" });
      const runId = first.text.match(/run (run_\w+) created\./)![1];
      await promote(["other-task"]);

      const retried = await trigger("test-task", { idempotencyKey: "order-1" });
      const otherKey = await trigger("test-task", { idempotencyKey: "order-2" });
      await prisma.taskRun.updateMany({
        where: { friendlyId: runId },
        data: { idempotencyKeyExpiresAt: new Date(Date.now() - 1000) },
      });
      const expired = await trigger("test-task", { idempotencyKey: "order-1" });

      expect(retried).toEqual({
        isError: false,
        text: expect.stringContaining(`run ${runId} created.`),
      });
      expect(otherKey.text).toMatch(/^Task test-task was not found in version /);
      expect(expired.text).toMatch(/^Task test-task was not found in version /);
      expect(await runs()).toBe(1);
    }
  );

  containerTest(
    "refuses a retry whose run failed once the task left the version",
    async ({ prisma, redisOptions }) => {
      const { trigger, runs, promote } = await triggerSetup(prisma, redisOptions, ["test-task"]);
      const first = await trigger("test-task", { idempotencyKey: "order-1" });
      const runId = first.text.match(/run (run_\w+) created\./)![1];
      await promote(["other-task"]);
      await prisma.taskRun.updateMany({
        where: { friendlyId: runId },
        data: { status: "COMPLETED_WITH_ERRORS" },
      });

      const retried = await trigger("test-task", { idempotencyKey: "order-1" });

      expect(retried.text).toMatch(/^Task test-task was not found in version /);
      expect(await runs()).toBe(1);
    }
  );

  containerTest(
    "asks for confirmation of an idempotent retry after the task left the version",
    async ({ prisma, redisOptions }) => {
      const { trigger, runs, promote } = await triggerSetup(prisma, redisOptions, ["test-task"]);
      await trigger("test-task", { idempotencyKey: "order-1" });
      await promote(["other-task"]);
      resetConfirmations({ autoApprove: false });

      await expectPending(trigger("test-task", { idempotencyKey: "order-1" }));

      expect(pending()).toHaveLength(1);
      expect(await runs()).toBe(1);
    }
  );

  containerTest(
    "looks for a live idempotent run only when the task is not in the version",
    async ({ prisma, redisOptions }) => {
      const lookups: string[] = [];
      const { trigger } = await triggerSetup(
        prisma,
        redisOptions,
        ["test-task"],
        async (taskId) => {
          lookups.push(taskId);
          return false;
        }
      );
      resetConfirmations({ autoApprove: false });

      await expectPending(trigger("test-task", { idempotencyKey: "order-1" }));
      await approveAll();
      const created = await trigger("test-task", { idempotencyKey: "order-1" });

      expect(created.text).toMatch(/run run_\w+ created\./);
      expect(lookups).toEqual([]);
    }
  );
});
