import { TASK_TTL_OPT_OUT } from "~/runEngine/types";
import { ScheduleEngine } from "@internal/schedule-engine";
import { containerTest } from "@internal/testcontainers";
import {
  CreateBackgroundWorkerRequestBody,
  type BackgroundWorkerMetadata,
} from "@trigger.dev/core/v3";
import type { PrismaClient } from "@trigger.dev/database";
import { afterEach, describe, expect, vi } from "vitest";
import { env } from "~/env.server";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { FEATURE_FLAG } from "~/v3/featureFlags";
import { ServiceValidationError } from "~/v3/services/common.server";
import { deflateSync } from "node:zlib";
import {
  CreateBackgroundWorkerService,
  createWorkerResources,
  syncDeclarativeSchedules,
} from "~/v3/services/createBackgroundWorker.server";

vi.setConfig({ testTimeout: 60_000 });

function createTestScheduleEngine(
  prisma: PrismaClient,
  redis: ConstructorParameters<typeof ScheduleEngine>[0]["redis"]
) {
  return new ScheduleEngine({
    prisma,
    redis,
    worker: { concurrency: 1, disabled: true },
    distributionWindow: { seconds: 0 },
    schedulePhaseSecret: "sync-declarative-schedules-test",
    onTriggerScheduledTask: async () => ({ success: true }),
    isDevEnvironmentConnectedHandler: async () => true,
  });
}

const scheduleJobId = (instanceId: string) => `scheduled-task-instance:${instanceId}`;

type TasksArg = Parameters<typeof syncDeclarativeSchedules>[0];
type WorkerArg = Parameters<typeof syncDeclarativeSchedules>[1];
const noWorker = {} as unknown as WorkerArg;

async function seedProjectWithEnvs(prisma: PrismaClient) {
  const slug = `sds_${Math.random().toString(36).slice(2, 10)}`;
  const organization = await prisma.organization.create({ data: { title: slug, slug } });
  const project = await prisma.project.create({
    data: { name: slug, slug, organizationId: organization.id, externalRef: slug },
  });
  const mkEnv = (envSlug: string, type: "PRODUCTION" | "DEVELOPMENT") =>
    prisma.runtimeEnvironment.create({
      data: {
        slug: envSlug,
        type,
        projectId: project.id,
        organizationId: organization.id,
        apiKey: `tr_${envSlug}_${slug}`,
        pkApiKey: `pk_${envSlug}_${slug}`,
        shortcode: `${envSlug[0]}${slug.slice(0, 5)}`,
      },
    });
  const prodEnv = await mkEnv("prod", "PRODUCTION");
  const devEnv = await mkEnv("dev", "DEVELOPMENT");
  return { organization, project, prodEnv, devEnv };
}

function makeDeclarativeSchedule(
  prisma: PrismaClient,
  projectId: string,
  environmentIds: string[],
  taskIdentifier = "my-task"
) {
  return prisma.taskSchedule.create({
    data: {
      friendlyId: `sched_${Math.random().toString(36).slice(2, 10)}`,
      taskIdentifier,
      projectId,
      generatorExpression: "0 * * * *",
      generatorDescription: "every hour",
      type: "DECLARATIVE",
      instances: {
        create: environmentIds.map((environmentId) => ({ environmentId, projectId })),
      },
    },
    include: { instances: true },
  });
}

function countingPrisma(prisma: PrismaClient) {
  const counts = { instanceDeleteMany: 0, scheduleDelete: 0, scheduleDeleteMany: 0 };
  const client = prisma.$extends({
    query: {
      taskScheduleInstance: {
        deleteMany({ args, query }) {
          counts.instanceDeleteMany++;
          return query(args);
        },
      },
      taskSchedule: {
        delete({ args, query }) {
          counts.scheduleDelete++;
          return query(args);
        },
        deleteMany({ args, query }) {
          counts.scheduleDeleteMany++;
          return query(args);
        },
      },
    },
  });
  return { client: client as unknown as PrismaClient, counts };
}

const asEnv = (
  env: { id: string; projectId: string; type: string; organizationId?: string },
  featureFlags: unknown = {}
) =>
  ({
    ...env,
    organization: { id: env.organizationId, featureFlags },
  }) as unknown as AuthenticatedEnvironment;

function declarativeTasks(schedule: { cron: string; timezone: string; window?: string }): TasksArg {
  return [{ id: "my-task", schedule }] as TasksArg;
}

function workerMetadata(description: string) {
  return {
    contentHash: "duplicate-task-content",
    tasks: [
      {
        id: "duplicate-task",
        description,
        filePath: "src/trigger/duplicate-task.ts",
        exportName: "duplicateTask",
        queue: { name: "duplicate-task-queue" },
      },
    ],
    queues: [{ name: "duplicate-task-queue" }],
  } as unknown as BackgroundWorkerMetadata;
}

async function seedScheduledTask(
  prisma: PrismaClient,
  projectId: string,
  runtimeEnvironmentId: string
) {
  const worker = await prisma.backgroundWorker.create({
    data: {
      friendlyId: `worker_${runtimeEnvironmentId}`,
      contentHash: `hash_${runtimeEnvironmentId}`,
      version: "20260811.1",
      metadata: {},
      projectId,
      runtimeEnvironmentId,
    },
  });

  await prisma.backgroundWorkerTask.create({
    data: {
      friendlyId: `task_${runtimeEnvironmentId}`,
      slug: "my-task",
      filePath: "src/trigger/my-task.ts",
      workerId: worker.id,
      projectId,
      runtimeEnvironmentId,
      triggerSource: "SCHEDULED",
    },
  });
}

describe("worker task creation", () => {
  containerTest(
    "preserves one task when concurrent registration transactions target the same worker and slug",
    async ({ prisma }) => {
      const { project, devEnv } = await seedProjectWithEnvs(prisma);
      const worker = await prisma.backgroundWorker.create({
        data: {
          friendlyId: `worker_${devEnv.id}`,
          contentHash: "duplicate-task-content",
          version: "20260811.1",
          metadata: {},
          projectId: project.id,
          runtimeEnvironmentId: devEnv.id,
        },
      });
      const queue = await prisma.taskQueue.create({
        data: {
          friendlyId: `queue_${devEnv.id}`,
          name: "duplicate-task-queue",
          type: "NAMED",
          version: "V2",
          paused: true,
          projectId: project.id,
          runtimeEnvironmentId: devEnv.id,
        },
      });
      const environment = { ...asEnv(devEnv), project } as AuthenticatedEnvironment;

      const entries = await Promise.all(
        ["first registration", "second registration"].map((description) =>
          prisma.$transaction((tx) =>
            createWorkerResources(workerMetadata(description), worker, environment, tx)
          )
        )
      );

      expect(entries).toEqual([
        [
          {
            slug: "duplicate-task",
            ttl: null,
            triggerSource: "STANDARD",
            executionPolicy: null,
            queueId: queue.id,
            queueName: queue.name,
            gates: null,
            buffer: null,
          },
        ],
        [
          {
            slug: "duplicate-task",
            ttl: null,
            triggerSource: "STANDARD",
            executionPolicy: null,
            queueId: queue.id,
            queueName: queue.name,
            gates: null,
            buffer: null,
          },
        ],
      ]);

      const created = await prisma.backgroundWorkerTask.findUniqueOrThrow({
        where: { workerId_slug: { workerId: worker.id, slug: "duplicate-task" } },
      });
      expect(["first registration", "second registration"]).toContain(created.description);
      expect(await prisma.backgroundWorkerTask.count({ where: { workerId: worker.id } })).toBe(1);

      await prisma.$transaction((tx) =>
        createWorkerResources(workerMetadata("replacement"), worker, environment, tx)
      );

      const afterRetry = await prisma.backgroundWorkerTask.findUniqueOrThrow({
        where: { workerId_slug: { workerId: worker.id, slug: "duplicate-task" } },
      });
      expect(afterRetry.id).toBe(created.id);
      expect(afterRetry.description).toBe(created.description);
    }
  );

  containerTest(
    "a named limit colliding with a legacy queue in the limit/ namespace fails the deploy instead of repurposing the row",
    async ({ prisma }) => {
      const { project, devEnv } = await seedProjectWithEnvs(prisma);
      const worker = await prisma.backgroundWorker.create({
        data: {
          friendlyId: `worker_${devEnv.id}`,
          contentHash: "limit-collision-content",
          version: "20260811.1",
          metadata: {},
          projectId: project.id,
          runtimeEnvironmentId: devEnv.id,
        },
      });
      /** Slashes were historically legal in user queue names, so a QUEUE-role row can
       * already occupy the reserved name a declared limit would materialize under. */
      const legacyQueue = await prisma.taskQueue.create({
        data: {
          friendlyId: `queue_${devEnv.id}_legacy`,
          name: "limit/openai",
          type: "NAMED",
          version: "V2",
          concurrencyLimit: 7,
          projectId: project.id,
          runtimeEnvironmentId: devEnv.id,
        },
      });
      const environment = { ...asEnv(devEnv), project } as AuthenticatedEnvironment;

      const metadata = {
        contentHash: "limit-collision-content",
        tasks: [
          {
            id: "collision-task",
            filePath: "src/trigger/collision-task.ts",
            exportName: "collisionTask",
            concurrency: { limits: ["openai"] },
          },
        ],
        concurrencyLimits: [{ name: "openai", total: 5 }],
      } as unknown as BackgroundWorkerMetadata;

      await expect(
        prisma.$transaction((tx) => createWorkerResources(metadata, worker, environment, tx))
      ).rejects.toThrow(/collides with an existing queue/);

      const untouched = await prisma.taskQueue.findFirstOrThrow({
        where: { id: legacyQueue.id },
      });
      expect(untouched.role).toBe("QUEUE");
      expect(untouched.concurrencyLimit).toBe(7);
      expect(untouched.totalConcurrencyLimit).toBeNull();
    }
  );
});

describe("archived queues on deploy", () => {
  containerTest(
    "unarchives declared queues, keeps overrides, and leaves undeclared archived queues alone",
    async ({ prisma }) => {
      const { project, devEnv } = await seedProjectWithEnvs(prisma);
      const worker = await prisma.backgroundWorker.create({
        data: {
          friendlyId: `worker_${devEnv.id}`,
          contentHash: "archived-queue-content",
          version: "20260928.1",
          metadata: {},
          projectId: project.id,
          runtimeEnvironmentId: devEnv.id,
        },
      });
      const archivedAt = new Date("2026-09-01T00:00:00Z");
      const overriddenAt = new Date("2026-09-02T00:00:00Z");
      const declared = await prisma.taskQueue.create({
        data: {
          friendlyId: `queue_${devEnv.id}_declared`,
          name: "duplicate-task-queue",
          type: "NAMED",
          version: "V2",
          concurrencyLimit: 3,
          concurrencyLimitOverriddenAt: overriddenAt,
          concurrencyLimitBase: 10,
          archivedAt,
          projectId: project.id,
          runtimeEnvironmentId: devEnv.id,
        },
      });
      const undeclared = await prisma.taskQueue.create({
        data: {
          friendlyId: `queue_${devEnv.id}_undeclared`,
          name: "old-queue",
          type: "NAMED",
          version: "V2",
          archivedAt,
          projectId: project.id,
          runtimeEnvironmentId: devEnv.id,
        },
      });
      const environment = { ...asEnv(devEnv), project } as AuthenticatedEnvironment;

      await prisma.$transaction((tx) =>
        createWorkerResources(workerMetadata("redeploy"), worker, environment, tx)
      );

      const declaredAfter = await prisma.taskQueue.findUniqueOrThrow({
        where: { id: declared.id },
      });
      expect(declaredAfter.archivedAt).toBeNull();
      expect(declaredAfter.concurrencyLimit).toBe(3);
      expect(declaredAfter.concurrencyLimitOverriddenAt).toEqual(overriddenAt);

      const undeclaredAfter = await prisma.taskQueue.findUniqueOrThrow({
        where: { id: undeclared.id },
      });
      expect(undeclaredAfter.archivedAt).toEqual(archivedAt);
    }
  );
});

describe("sandbox task registration", () => {
  // Catches: a sandbox registering as a standard task (full access) when its config is lost or not
  // allowed, and a rejected registration leaving a worker that a same-content retry would accept.
  containerTest(
    "rejects sandboxes before persisting a worker and registers them once allowed",
    async ({ prisma }) => {
      const { project, devEnv } = await seedProjectWithEnvs(prisma);
      const body = (tasks: Record<string, unknown>[]) =>
        CreateBackgroundWorkerRequestBody.parse({
          localOnly: true,
          engine: "V2",
          metadata: {
            packageVersion: "4.8.10",
            contentHash: "sandbox-hash",
            tasks: tasks.map((task) => ({
              id: "coder",
              filePath: "src/trigger/coder.ts",
              exportName: "coder",
              ...task,
            })),
          },
        });
      const register = (tasks: Record<string, unknown>[], flags: unknown) =>
        new CreateBackgroundWorkerService(prisma, prisma).call(
          project.externalRef,
          { ...asEnv(devEnv, flags), project } as AuthenticatedEnvironment,
          body(tasks)
        );
      const sandbox = { triggerSource: "sandbox", sandbox: { envVars: ["API_KEY"] } };
      const scheduled = {
        id: "scheduled",
        triggerSource: "sandbox",
        sandbox: { triggerSource: "schedule", scopes: ["write:oidc"] },
      };
      const enabled = { [FEATURE_FLAG.sandboxTasks]: true };

      await expect(register([{ triggerSource: "sandbox" }], enabled)).rejects.toThrow(
        /dropped its sandbox configuration/
      );
      await expect(register([scheduled], {})).rejects.toThrow(/not enabled for this organization/);
      expect(await prisma.backgroundWorker.count({ where: { projectId: project.id } })).toBe(0);

      const worker = await register([sandbox, scheduled], enabled);
      const tasks = await prisma.backgroundWorkerTask.findMany({
        where: { workerId: worker.id },
        orderBy: { slug: "asc" },
      });
      const baseline = ["read:runPayloads:$run", "write:runOutputs:$run"];
      expect(tasks).toMatchObject([
        {
          slug: "coder",
          executionMode: "SANDBOX",
          triggerSource: "STANDARD",
          executionPolicy: { rootKey: false, scopes: baseline, envVars: ["API_KEY"] },
        },
        {
          slug: "scheduled",
          executionMode: "SANDBOX",
          triggerSource: "SCHEDULED",
          executionPolicy: { rootKey: false, scopes: [...baseline, "write:oidc"], envVars: [] },
        },
      ]);

      const identifiers = await prisma.taskIdentifier.findMany({
        where: { runtimeEnvironmentId: devEnv.id },
        select: { slug: true, currentTriggerSource: true },
        orderBy: { slug: "asc" },
      });
      expect(identifiers).toEqual([
        { slug: "coder", currentTriggerSource: "STANDARD" },
        { slug: "scheduled", currentTriggerSource: "SCHEDULED" },
      ]);
    }
  );
});

describe("source file size limits", () => {
  // Catches: an upload whose source inflates without bound, and a refused upload leaving rows behind.
  containerTest(
    "refuses oversized source before persisting anything and registers normal source",
    async ({ prisma }) => {
      const { project, devEnv } = await seedProjectWithEnvs(prisma);
      const environment = { ...asEnv(devEnv), project } as AuthenticatedEnvironment;
      const body = (contentHash: string, source: string | Buffer) =>
        ({
          engine: "V2",
          metadata: {
            contentHash,
            tasks: [{ id: "task-a", filePath: "src/trigger/a.ts", exportName: "a" }],
            sourceFiles: [
              {
                filePath: "src/trigger/a.ts",
                contentHash: `${contentHash}-file`,
                contents: deflateSync(source).toString("base64"),
                taskIds: ["task-a"],
              },
            ],
          },
        }) as Parameters<CreateBackgroundWorkerService["call"]>[2];
      const service = new CreateBackgroundWorkerService(prisma, prisma);

      const error = await service
        .call(
          project.externalRef,
          environment,
          body("oversized-hash", Buffer.alloc(64 * 1024 * 1024))
        )
        .catch((e) => e);

      expect(error).toBeInstanceOf(ServiceValidationError);
      expect(error.status).toBe(413);
      expect(error.message).toContain('"src/trigger/a.ts"');
      expect(await prisma.backgroundWorker.count({ where: { projectId: project.id } })).toBe(0);
      expect(await prisma.backgroundWorkerFile.count({ where: { projectId: project.id } })).toBe(0);

      await service.call(project.externalRef, environment, body("ok-hash", "export const a = 1;"));
      expect(await prisma.backgroundWorkerFile.count({ where: { projectId: project.id } })).toBe(1);
    }
  );
});

describe("declarative schedule preflight", () => {
  containerTest("rejects identical retries before persisting a worker", async ({ prisma }) => {
    const { project, devEnv } = await seedProjectWithEnvs(prisma);
    const schedule = await makeDeclarativeSchedule(prisma, project.id, [devEnv.id]);
    await prisma.taskSchedule.update({
      where: { id: schedule.id },
      data: { minimumWindowDurationSeconds: 3600 },
    });
    const environment = { ...asEnv(devEnv), project } as AuthenticatedEnvironment;
    const body = {
      engine: "V2",
      metadata: {
        contentHash: "rejected-schedule-hash",
        tasks: declarativeTasks({ cron: "*/5 * * * *", timezone: "UTC" }),
      },
    } as Parameters<CreateBackgroundWorkerService["call"]>[2];
    const service = new CreateBackgroundWorkerService(prisma, prisma);

    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(service.call(project.externalRef, environment, body)).rejects.toThrow(
        "Free plan is limited to hourly schedules or less"
      );
      expect(await prisma.backgroundWorker.count({ where: { projectId: project.id } })).toBe(0);
    }
    expect(await prisma.taskSchedule.findFirst({ where: { id: schedule.id } })).toMatchObject({
      generatorExpression: "0 * * * *",
      minimumWindowDurationSeconds: 3600,
    });

    // A worker left by the old write-before-validation path must not bypass the guard either.
    await prisma.backgroundWorker.create({
      data: {
        friendlyId: `worker_${devEnv.id}`,
        contentHash: body.metadata.contentHash,
        version: "20260811.1",
        metadata: {},
        projectId: project.id,
        runtimeEnvironmentId: devEnv.id,
      },
    });
    await expect(service.call(project.externalRef, environment, body)).rejects.toThrow(
      "Free plan is limited to hourly schedules or less"
    );
  });

  containerTest(
    "deletes excluded schedules without reading organization policy",
    async ({ prisma }) => {
      const { project, devEnv } = await seedProjectWithEnvs(prisma);
      await makeDeclarativeSchedule(prisma, project.id, [devEnv.id]);
      let organizationReads = 0;
      const client = prisma.$extends({
        query: {
          organization: {
            $allOperations({ args, query }) {
              organizationReads++;
              return query(args);
            },
          },
        },
      });
      // No preloaded organization: any attempted policy lookup would fail. The Prisma extension
      // observes real queries, including the default-window organization's database read.
      const tasks = [
        {
          id: "my-task",
          schedule: {
            cron: "0 * * * *",
            timezone: "UTC",
            environments: ["PRODUCTION"],
          },
        },
      ] as TasksArg;
      await syncDeclarativeSchedules(
        tasks,
        noWorker,
        devEnv as unknown as AuthenticatedEnvironment,
        client as unknown as PrismaClient
      );
      expect(organizationReads).toBe(0);
      expect(await prisma.taskSchedule.count({ where: { projectId: project.id } })).toBe(0);
    }
  );
});

describe("syncDeclarativeSchedules registration", () => {
  containerTest(
    "preserves an existing Redis job when declarative timing is unchanged",
    async ({ prisma, redisOptions }) => {
      const { project, prodEnv } = await seedProjectWithEnvs(prisma);
      const schedule = await makeDeclarativeSchedule(prisma, project.id, [prodEnv.id]);
      const updatedAt = schedule.updatedAt;
      await seedScheduledTask(prisma, project.id, prodEnv.id);
      const engine = createTestScheduleEngine(prisma, redisOptions);

      try {
        const jobId = scheduleJobId(schedule.instances[0].id);
        await engine.registerNextTaskScheduleInstance({ instanceId: schedule.instances[0].id });
        const before = await engine.getJob(jobId);

        await syncDeclarativeSchedules(
          declarativeTasks({ cron: "0 * * * *", timezone: "UTC" }),
          noWorker,
          asEnv(prodEnv),
          prisma,
          engine
        );

        expect(before).toBeDefined();
        expect(await engine.getJob(jobId)).toEqual(before);
        expect(
          await prisma.taskSchedule.findUniqueOrThrow({
            where: { id: schedule.id },
            select: { updatedAt: true },
          })
        ).toEqual({ updatedAt });
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "replaces the Redis job when declarative timing changes",
    async ({ prisma, redisOptions }) => {
      const { project, prodEnv } = await seedProjectWithEnvs(prisma);
      const schedule = await makeDeclarativeSchedule(prisma, project.id, [prodEnv.id]);
      await seedScheduledTask(prisma, project.id, prodEnv.id);
      const engine = createTestScheduleEngine(prisma, redisOptions);

      try {
        const jobId = scheduleJobId(schedule.instances[0].id);
        await engine.registerNextTaskScheduleInstance({ instanceId: schedule.instances[0].id });
        const before = await engine.getJob(jobId);

        await syncDeclarativeSchedules(
          declarativeTasks({ cron: "30 * * * *", timezone: "UTC", window: "30m" }),
          noWorker,
          asEnv(prodEnv),
          prisma,
          engine
        );

        expect(before).toBeDefined();
        expect(await engine.getJob(jobId)).not.toEqual(before);
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest("re-registers every instance when shared timing changes", async ({ prisma }) => {
    const { project, prodEnv, devEnv } = await seedProjectWithEnvs(prisma);
    await seedScheduledTask(prisma, project.id, prodEnv.id);
    const schedule = await makeDeclarativeSchedule(prisma, project.id, [prodEnv.id, devEnv.id]);
    const restrictedSchedule = await prisma.taskSchedule.update({
      where: { id: schedule.id },
      data: { minimumWindowDurationSeconds: 3600 },
      include: { instances: true },
    });
    const tasks = declarativeTasks({ cron: "0 * * * *", timezone: "UTC" });
    const registerNextTaskScheduleInstance = vi.fn(async () => undefined);
    const prepared = {
      existingDeclarativeSchedules: [restrictedSchedule],
      preparedTasks: [
        {
          task: tasks[0],
          existingSchedule: restrictedSchedule,
          minimumWindowDurationSeconds: null,
        },
      ],
      defaultWindowDurationSeconds: null,
    } as NonNullable<Parameters<typeof syncDeclarativeSchedules>[5]>;

    await syncDeclarativeSchedules(
      tasks,
      noWorker,
      asEnv(prodEnv),
      prisma,
      { registerNextTaskScheduleInstance },
      prepared
    );

    expect(registerNextTaskScheduleInstance).toHaveBeenCalledTimes(2);
    expect(
      registerNextTaskScheduleInstance.mock.calls
        .map(([options]) => options)
        .sort((a, b) => a.instanceId.localeCompare(b.instanceId))
    ).toEqual(
      restrictedSchedule.instances
        .map((instance) => ({ instanceId: instance.id, preserveExistingJob: false }))
        .sort((a, b) => a.instanceId.localeCompare(b.instanceId))
    );
  });
});

describe("syncDeclarativeSchedules quota", () => {
  containerTest(
    "replaces a schedule at the limit without deleting it before validation",
    async ({ prisma, redisOptions }) => {
      const { project, prodEnv } = await seedProjectWithEnvs(prisma);
      const old = await makeDeclarativeSchedule(prisma, project.id, [prodEnv.id], "old-task");
      await seedScheduledTask(prisma, project.id, prodEnv.id);
      const engine = createTestScheduleEngine(prisma, redisOptions);

      try {
        await expect(
          syncDeclarativeSchedules(
            declarativeTasks({ cron: "not-a-cron", timezone: "UTC" }),
            noWorker,
            asEnv(prodEnv),
            prisma,
            engine,
            undefined,
            1
          )
        ).rejects.toThrow("Invalid cron expression");
        expect(await prisma.taskSchedule.findUnique({ where: { id: old.id } })).not.toBeNull();

        await syncDeclarativeSchedules(
          declarativeTasks({ cron: "0 * * * *", timezone: "UTC" }),
          noWorker,
          asEnv(prodEnv),
          prisma,
          engine,
          undefined,
          1
        );

        expect(await prisma.taskSchedule.findUnique({ where: { id: old.id } })).toBeNull();
        expect(
          await prisma.taskSchedule.findFirst({
            where: { projectId: project.id, taskIdentifier: "my-task" },
          })
        ).not.toBeNull();
        expect(await prisma.taskScheduleInstance.count({ where: { projectId: project.id } })).toBe(
          1
        );
        const created = await prisma.taskSchedule.findFirstOrThrow({
          where: { projectId: project.id, taskIdentifier: "my-task" },
          include: { instances: true },
        });
        expect(await engine.getJob(scheduleJobId(created.instances[0].id))).toBeDefined();
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "rejects a later invalid schedule before writing an earlier replacement",
    async ({ prisma }) => {
      const { project, prodEnv } = await seedProjectWithEnvs(prisma);
      const old = await makeDeclarativeSchedule(prisma, project.id, [prodEnv.id], "old-task");
      await seedScheduledTask(prisma, project.id, prodEnv.id);
      const worker = await prisma.backgroundWorker.findFirstOrThrow({
        where: { projectId: project.id },
      });
      await prisma.backgroundWorkerTask.create({
        data: {
          friendlyId: `task_other_${prodEnv.id}`,
          slug: "other-task",
          filePath: "src/trigger/other-task.ts",
          workerId: worker.id,
          projectId: project.id,
          runtimeEnvironmentId: prodEnv.id,
          triggerSource: "SCHEDULED",
        },
      });
      const tasks = [
        { id: "my-task", schedule: { cron: "0 * * * *", timezone: "UTC" } },
        { id: "other-task", schedule: { cron: "0 * * * *", timezone: "Not/A_Timezone" } },
      ] as TasksArg;

      await expect(
        syncDeclarativeSchedules(tasks, noWorker, asEnv(prodEnv), prisma, undefined, undefined, 1)
      ).rejects.toThrow("Invalid IANA timezone");
      expect(await prisma.taskSchedule.findUnique({ where: { id: old.id } })).not.toBeNull();
      expect(await prisma.taskSchedule.count({ where: { projectId: project.id } })).toBe(1);

      tasks[1].schedule.timezone = "UTC";
      await expect(
        syncDeclarativeSchedules(tasks, noWorker, asEnv(prodEnv), prisma, undefined, undefined, 1)
      ).rejects.toThrow("You have created 1/1 schedules");
      expect(await prisma.taskSchedule.count({ where: { projectId: project.id } })).toBe(1);
    }
  );

  containerTest(
    "does not count development schedules toward projected quota",
    async ({ prisma, redisOptions }) => {
      const { project, devEnv } = await seedProjectWithEnvs(prisma);
      await seedScheduledTask(prisma, project.id, devEnv.id);
      const worker = await prisma.backgroundWorker.findFirstOrThrow({
        where: { projectId: project.id },
      });
      await prisma.backgroundWorkerTask.create({
        data: {
          friendlyId: `task_other_${devEnv.id}`,
          slug: "other-task",
          filePath: "src/trigger/other-task.ts",
          workerId: worker.id,
          projectId: project.id,
          runtimeEnvironmentId: devEnv.id,
          triggerSource: "SCHEDULED",
        },
      });
      const engine = createTestScheduleEngine(prisma, redisOptions);
      try {
        await syncDeclarativeSchedules(
          [
            { id: "my-task", schedule: { cron: "0 * * * *", timezone: "UTC" } },
            { id: "other-task", schedule: { cron: "0 * * * *", timezone: "UTC" } },
          ] as TasksArg,
          noWorker,
          asEnv(devEnv),
          prisma,
          engine,
          undefined,
          1
        );
        expect(await prisma.taskScheduleInstance.count({ where: { projectId: project.id } })).toBe(
          2
        );
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "serializes concurrent replacements at the limit",
    async ({ prisma, redisOptions }) => {
      const { project, prodEnv } = await seedProjectWithEnvs(prisma);
      await makeDeclarativeSchedule(prisma, project.id, [prodEnv.id], "old-task");
      await seedScheduledTask(prisma, project.id, prodEnv.id);
      const worker = await prisma.backgroundWorker.findFirstOrThrow({
        where: { projectId: project.id },
      });
      await prisma.backgroundWorkerTask.create({
        data: {
          friendlyId: `task_other_${prodEnv.id}`,
          slug: "other-task",
          filePath: "src/trigger/other-task.ts",
          workerId: worker.id,
          projectId: project.id,
          runtimeEnvironmentId: prodEnv.id,
          triggerSource: "SCHEDULED",
        },
      });
      const engine = createTestScheduleEngine(prisma, redisOptions);
      try {
        const results = await Promise.allSettled(
          ["my-task", "other-task"].map((id) =>
            syncDeclarativeSchedules(
              [{ id, schedule: { cron: "0 * * * *", timezone: "UTC" } }] as TasksArg,
              noWorker,
              asEnv(prodEnv),
              prisma,
              engine,
              undefined,
              1
            )
          )
        );
        expect(results.some((result) => result.status === "fulfilled")).toBe(true);
        expect(await prisma.taskScheduleInstance.count({ where: { projectId: project.id } })).toBe(
          1
        );
        expect(
          await prisma.taskSchedule.findFirstOrThrow({ where: { projectId: project.id } })
        ).toMatchObject({
          type: "DECLARATIVE",
        });
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "concurrent replacements with spare quota leave only the last declaration",
    async ({ prisma, redisOptions }) => {
      const { project, prodEnv } = await seedProjectWithEnvs(prisma);
      await makeDeclarativeSchedule(prisma, project.id, [prodEnv.id], "old-task");
      await seedScheduledTask(prisma, project.id, prodEnv.id);
      const worker = await prisma.backgroundWorker.findFirstOrThrow({
        where: { projectId: project.id },
      });
      await prisma.backgroundWorkerTask.create({
        data: {
          friendlyId: `task_other_${prodEnv.id}`,
          slug: "other-task",
          filePath: "src/trigger/other-task.ts",
          workerId: worker.id,
          projectId: project.id,
          runtimeEnvironmentId: prodEnv.id,
          triggerSource: "SCHEDULED",
        },
      });
      const engine = createTestScheduleEngine(prisma, redisOptions);
      try {
        await Promise.all(
          ["my-task", "other-task"].map((id) =>
            syncDeclarativeSchedules(
              [{ id, schedule: { cron: "0 * * * *", timezone: "UTC" } }] as TasksArg,
              noWorker,
              asEnv(prodEnv),
              prisma,
              engine,
              undefined,
              2
            )
          )
        );
        const schedules = await prisma.taskSchedule.findMany({
          where: { projectId: project.id },
          select: { taskIdentifier: true },
        });
        expect(schedules).toHaveLength(1);
        expect(["my-task", "other-task"]).toContain(schedules[0].taskIdentifier);
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest("does not borrow quota from another environment's instance", async ({ prisma }) => {
    const { project, prodEnv, devEnv } = await seedProjectWithEnvs(prisma);
    await prisma.runtimeEnvironment.update({
      where: { id: devEnv.id },
      data: { type: "PRODUCTION" },
    });
    const old = await makeDeclarativeSchedule(
      prisma,
      project.id,
      [prodEnv.id, devEnv.id],
      "old-task"
    );
    await seedScheduledTask(prisma, project.id, prodEnv.id);

    await expect(
      syncDeclarativeSchedules(
        declarativeTasks({ cron: "0 * * * *", timezone: "UTC" }),
        noWorker,
        asEnv(prodEnv),
        prisma,
        undefined,
        undefined,
        1
      )
    ).rejects.toThrow("You have created 1/1 schedules");

    expect(await prisma.taskSchedule.findUnique({ where: { id: old.id } })).not.toBeNull();
    expect(await prisma.taskScheduleInstance.count({ where: { projectId: project.id } })).toBe(2);
  });
});

describe("syncDeclarativeSchedules deletion path", () => {
  containerTest(
    "does not issue any instance delete when the env owns no instance of the missing schedules",
    async ({ prisma }) => {
      const { project, prodEnv, devEnv } = await seedProjectWithEnvs(prisma);

      for (let i = 0; i < 5; i++) {
        await makeDeclarativeSchedule(prisma, project.id, [prodEnv.id], `task-${i}`);
      }

      const { client, counts } = countingPrisma(prisma);
      await syncDeclarativeSchedules([], noWorker, asEnv(devEnv), client);

      expect(counts.instanceDeleteMany).toBe(0);
      expect(counts.scheduleDelete).toBe(0);

      const remaining = await prisma.taskScheduleInstance.count({
        where: { projectId: project.id },
      });
      expect(remaining).toBe(5);
    }
  );

  containerTest(
    "collapses N per-schedule instance deletes into a single batched deleteMany",
    async ({ prisma }) => {
      const { project, prodEnv, devEnv } = await seedProjectWithEnvs(prisma);

      for (let i = 0; i < 5; i++) {
        await makeDeclarativeSchedule(prisma, project.id, [prodEnv.id, devEnv.id], `task-${i}`);
      }

      const { client, counts } = countingPrisma(prisma);
      await syncDeclarativeSchedules([], noWorker, asEnv(devEnv), client);

      expect(counts.instanceDeleteMany).toBe(1);

      const devInstances = await prisma.taskScheduleInstance.count({
        where: { projectId: project.id, environmentId: devEnv.id },
      });
      expect(devInstances).toBe(0);

      const prodInstances = await prisma.taskScheduleInstance.count({
        where: { projectId: project.id, environmentId: prodEnv.id },
      });
      expect(prodInstances).toBe(5);

      const remainingSchedules = await prisma.taskSchedule.count({
        where: { projectId: project.id },
      });
      expect(remainingSchedules).toBe(5);
    }
  );

  containerTest(
    "deletes schedules whose only instance is in the current env",
    async ({ prisma }) => {
      const { project, devEnv } = await seedProjectWithEnvs(prisma);

      for (let i = 0; i < 3; i++) {
        await makeDeclarativeSchedule(prisma, project.id, [devEnv.id], `task-${i}`);
      }

      const { client } = countingPrisma(prisma);
      await syncDeclarativeSchedules([], noWorker, asEnv(devEnv), client);

      const schedules = await prisma.taskSchedule.count({ where: { projectId: project.id } });
      expect(schedules).toBe(0);
      const instances = await prisma.taskScheduleInstance.count({
        where: { projectId: project.id },
      });
      expect(instances).toBe(0);
    }
  );
});

describe("syncDeclarativeSchedules default window enrollment", () => {
  afterEach(() => {
    env.SCHEDULE_DEFAULT_WINDOW_ENABLED = false;
  });

  containerTest(
    "leaves a new declarative schedule NULL when the default window is off",
    async ({ prisma, redisOptions }) => {
      const { project, prodEnv } = await seedProjectWithEnvs(prisma);
      await seedScheduledTask(prisma, project.id, prodEnv.id);
      const engine = createTestScheduleEngine(prisma, redisOptions);

      try {
        await syncDeclarativeSchedules(
          declarativeTasks({ cron: "0 * * * *", timezone: "UTC" }),
          noWorker,
          asEnv(prodEnv),
          prisma,
          engine
        );

        const schedule = await prisma.taskSchedule.findFirstOrThrow({
          where: { projectId: project.id, taskIdentifier: "my-task" },
        });
        expect(schedule.defaultWindowDurationSeconds).toBeNull();
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "captures the 60m default on a new declarative schedule when the default window is on",
    async ({ prisma, redisOptions }) => {
      env.SCHEDULE_DEFAULT_WINDOW_ENABLED = true;
      const { project, prodEnv } = await seedProjectWithEnvs(prisma);
      await seedScheduledTask(prisma, project.id, prodEnv.id);
      const engine = createTestScheduleEngine(prisma, redisOptions);

      try {
        const warnings = await syncDeclarativeSchedules(
          declarativeTasks({ cron: "0 * * * *", timezone: "UTC" }),
          noWorker,
          asEnv(prodEnv),
          prisma,
          engine
        );

        const schedule = await prisma.taskSchedule.findFirstOrThrow({
          where: { projectId: project.id, taskIdentifier: "my-task" },
        });
        expect(schedule.defaultWindowDurationSeconds).toBe(3600);
        expect(warnings).toEqual([
          {
            code: "schedule_default_window",
            message: "Task `my-task` got the 60-minute default cron window.",
          },
        ]);
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "does not warn when a new declarative schedule already sets an explicit window",
    async ({ prisma, redisOptions }) => {
      env.SCHEDULE_DEFAULT_WINDOW_ENABLED = true;
      const { project, prodEnv } = await seedProjectWithEnvs(prisma);
      await seedScheduledTask(prisma, project.id, prodEnv.id);
      const engine = createTestScheduleEngine(prisma, redisOptions);

      try {
        const warnings = await syncDeclarativeSchedules(
          declarativeTasks({ cron: "0 * * * *", timezone: "UTC", window: "2h" }),
          noWorker,
          asEnv(prodEnv),
          prisma,
          engine
        );

        const schedule = await prisma.taskSchedule.findFirstOrThrow({
          where: { projectId: project.id, taskIdentifier: "my-task" },
        });
        expect(schedule.windowDurationSeconds).toBe(7200);
        expect(schedule.defaultWindowDurationSeconds).toBe(3600);
        expect(warnings).toEqual([]);
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "does not backfill or replace the job on a no-op redeploy of an enrolled schedule",
    async ({ prisma, redisOptions }) => {
      env.SCHEDULE_DEFAULT_WINDOW_ENABLED = true;
      const { project, prodEnv } = await seedProjectWithEnvs(prisma);
      await seedScheduledTask(prisma, project.id, prodEnv.id);
      const engine = createTestScheduleEngine(prisma, redisOptions);

      try {
        // First deploy enrolls the schedule.
        await syncDeclarativeSchedules(
          declarativeTasks({ cron: "0 * * * *", timezone: "UTC" }),
          noWorker,
          asEnv(prodEnv),
          prisma,
          engine
        );
        const created = await prisma.taskSchedule.findFirstOrThrow({
          where: { projectId: project.id, taskIdentifier: "my-task" },
          include: { instances: true },
        });
        expect(created.defaultWindowDurationSeconds).toBe(3600);

        const jobId = scheduleJobId(created.instances[0].id);
        const before = await engine.getJob(jobId);

        // Redeploy with no changes: the captured default is not backfilled again and the
        // pending Redis job is preserved because the resolved window is unchanged.
        const warnings = await syncDeclarativeSchedules(
          declarativeTasks({ cron: "0 * * * *", timezone: "UTC" }),
          noWorker,
          asEnv(prodEnv),
          prisma,
          engine
        );

        const after = await prisma.taskSchedule.findFirstOrThrow({
          where: { id: created.id },
        });
        expect(after.defaultWindowDurationSeconds).toBe(3600);
        expect(warnings).toEqual([]);
        expect(before).toBeDefined();
        expect(await engine.getJob(jobId)).toEqual(before);
      } finally {
        await engine.quit();
      }
    }
  );
});

describe("worker task TTL", () => {
  const registerTasks = async (
    prisma: PrismaClient,
    type: "PRODUCTION" | "DEVELOPMENT"
  ): Promise<Array<{ slug: string; ttl: string | null }>> => {
    const { project, prodEnv, devEnv } = await seedProjectWithEnvs(prisma);
    const env = type === "PRODUCTION" ? prodEnv : devEnv;
    const worker = await prisma.backgroundWorker.create({
      data: {
        friendlyId: `worker_ttl_${env.id}`,
        contentHash: "ttl-task-content",
        version: "20260811.1",
        metadata: {},
        projectId: project.id,
        runtimeEnvironmentId: env.id,
      },
    });
    const environment = { ...asEnv(env), project } as AuthenticatedEnvironment;
    const task = (id: string, ttl?: number | string) => ({
      id,
      filePath: `src/trigger/${id}.ts`,
      exportName: id,
      queue: { name: `task/${id}` },
      ...(ttl === undefined ? {} : { ttl }),
    });
    const metadata = {
      contentHash: "ttl-task-content",
      tasks: [
        task("opted-out", 0),
        task("opted-out-string", "0s"),
        task("no-ttl"),
        task("hour", 3600),
      ],
      queues: [],
    } as unknown as BackgroundWorkerMetadata;

    await prisma.$transaction((tx) => createWorkerResources(metadata, worker, environment, tx));

    return prisma.backgroundWorkerTask.findMany({
      where: { workerId: worker.id },
      select: { slug: true, ttl: true },
      orderBy: { slug: "asc" },
    });
  };

  containerTest("stores ttl: 0 as the opt-out marker outside dev", async ({ prisma }) => {
    expect(await registerTasks(prisma, "PRODUCTION")).toEqual([
      { slug: "hour", ttl: "1h" },
      { slug: "no-ttl", ttl: null },
      { slug: "opted-out", ttl: TASK_TTL_OPT_OUT },
      { slug: "opted-out-string", ttl: TASK_TTL_OPT_OUT },
    ]);
  });

  containerTest("stores ttl: 0 as null in dev", async ({ prisma }) => {
    expect(await registerTasks(prisma, "DEVELOPMENT")).toEqual([
      { slug: "hour", ttl: "1h" },
      { slug: "no-ttl", ttl: null },
      { slug: "opted-out", ttl: null },
      { slug: "opted-out-string", ttl: null },
    ]);
  });
});
