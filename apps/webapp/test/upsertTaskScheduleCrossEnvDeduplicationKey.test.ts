import { containerTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { describe, expect, vi } from "vitest";

vi.hoisted(() => {
  const fixtures: Record<string, string> = {
    DATABASE_URL: "postgresql://u:p@localhost:5432/x",
    DIRECT_URL: "postgresql://u:p@localhost:5432/x",
    MAGIC_LINK_SECRET: "0123456789abcdef",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
    DEPLOY_REGISTRY_HOST: "localhost",
    V4_DEPLOY_REGISTRY_HOST: "localhost",
    CLICKHOUSE_URL: "http://localhost:8123",
  };
  for (const [k, v] of Object.entries(fixtures)) process.env[k] ??= v;
});

vi.mock("~/v3/scheduleEngine.server", () => ({
  scheduleEngine: { registerNextTaskScheduleInstance: vi.fn(async () => undefined) },
}));
vi.mock("~/services/platform.v3.server", () => ({
  getLimit: vi.fn(async () => 1_000_000),
}));

import { ServiceValidationError } from "~/v3/services/baseService.server";
import { UpsertTaskScheduleService } from "~/v3/services/upsertTaskSchedule.server";

vi.setConfig({ testTimeout: 120_000 });

async function seed(prisma: PrismaClient) {
  const slug = `xenv_${Math.random().toString(36).slice(2, 10)}`;
  const organization = await prisma.organization.create({ data: { title: slug, slug } });
  const project = await prisma.project.create({
    data: { name: slug, slug, organizationId: organization.id, externalRef: slug },
  });
  const mkEnv = (s: string, type: "PRODUCTION" | "DEVELOPMENT") =>
    prisma.runtimeEnvironment.create({
      data: {
        slug: s,
        type,
        projectId: project.id,
        organizationId: organization.id,
        apiKey: `tr_${s}_${slug}`,
        pkApiKey: `pk_${s}_${slug}`,
        shortcode: `${s.slice(0, 1)}${slug.slice(5, 9)}`,
      },
    });
  const prodEnv = await mkEnv("prod", "PRODUCTION");
  const devEnv = await mkEnv("dev", "DEVELOPMENT");

  const worker = await prisma.backgroundWorker.create({
    data: {
      friendlyId: `worker_${slug}`,
      engine: "V2",
      contentHash: slug,
      sdkVersion: "1.0.0",
      cliVersion: "1.0.0",
      projectId: project.id,
      runtimeEnvironmentId: prodEnv.id,
      version: "20240101.1",
      metadata: {},
    },
  });
  await prisma.backgroundWorkerTask.create({
    data: {
      friendlyId: `task_${slug}`,
      slug: "my-scheduled-task",
      filePath: "a.ts",
      exportName: "a",
      workerId: worker.id,
      projectId: project.id,
      runtimeEnvironmentId: prodEnv.id,
      triggerSource: "SCHEDULED",
    },
  });
  return { project, prodEnv, devEnv };
}

describe("UpsertTaskScheduleService deduplication key across environments", () => {
  containerTest(
    "rejects a create from another environment and leaves the schedule untouched",
    async ({ prisma }) => {
      const { project, prodEnv, devEnv } = await seed(prisma);
      const service = new UpsertTaskScheduleService(prisma);

      await service.call(project.id, {
        taskIdentifier: "my-scheduled-task",
        cron: "0 0 * * *",
        environments: [prodEnv.id],
        deduplicationKey: "shared-key",
        externalId: "prod-external-id",
      });

      const devCall = service.call(project.id, {
        taskIdentifier: "my-scheduled-task",
        cron: "* * * * *",
        environments: [devEnv.id],
        deduplicationKey: "shared-key",
        externalId: "dev-external-id",
      });

      await expect(devCall).rejects.toBeInstanceOf(ServiceValidationError);
      await expect(devCall).rejects.toThrow("already exists in another environment");

      const rows = await prisma.taskSchedule.findMany({ where: { projectId: project.id } });
      expect(rows).toHaveLength(1);
      expect(rows[0].generatorExpression).toBe("0 0 * * *");
      expect(rows[0].externalId).toBe("prod-external-id");

      const instances = await prisma.taskScheduleInstance.findMany({
        where: { taskScheduleId: rows[0].id },
      });
      expect(instances).toHaveLength(1);
      expect(instances[0].environmentId).toBe(prodEnv.id);
    }
  );

  containerTest("still updates when the same environment reuses the key", async ({ prisma }) => {
    const { project, prodEnv } = await seed(prisma);
    const service = new UpsertTaskScheduleService(prisma);

    const created = await service.call(project.id, {
      taskIdentifier: "my-scheduled-task",
      cron: "0 0 * * *",
      environments: [prodEnv.id],
      deduplicationKey: "shared-key",
    });

    const updated = await service.call(project.id, {
      taskIdentifier: "my-scheduled-task",
      cron: "0 12 * * *",
      environments: [prodEnv.id],
      deduplicationKey: "shared-key",
      externalId: "updated-external-id",
    });

    expect(updated.id).toBe(created.id);

    const rows = await prisma.taskSchedule.findMany({ where: { projectId: project.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].generatorExpression).toBe("0 12 * * *");
    expect(rows[0].externalId).toBe("updated-external-id");

    const instances = await prisma.taskScheduleInstance.findMany({
      where: { taskScheduleId: rows[0].id },
    });
    expect(instances).toHaveLength(1);
    expect(instances[0].environmentId).toBe(prodEnv.id);
  });
});
