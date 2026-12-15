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

const ctx = vi.hoisted(() => ({
  prisma: undefined as unknown as PrismaClient,
  environment: undefined as unknown as { id: string; projectId: string },
  register: undefined as unknown as ReturnType<typeof vi.fn>,
  limit: 1_000_000,
}));

vi.mock("~/db.server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const proxy = new Proxy(
    {},
    {
      get: (_target, prop) => {
        const value = (ctx.prisma as unknown as Record<string, unknown>)[prop as string];
        return typeof value === "function" ? value.bind(ctx.prisma) : value;
      },
    }
  );
  return {
    ...actual,
    prisma: proxy,
    $replica: proxy,
    $transaction: (
      db: PrismaClient,
      fn: (tx: unknown) => Promise<unknown>,
      options?: Parameters<PrismaClient["$transaction"]>[1]
    ) => db.$transaction(fn as never, options),
  };
});
vi.mock("~/v3/scheduleEngine.server", () => ({
  scheduleEngine: {
    registerNextTaskScheduleInstance: (...args: unknown[]) => ctx.register(...args),
  },
}));
vi.mock("~/services/platform.v3.server", () => ({
  getLimit: vi.fn(async () => ctx.limit),
}));
vi.mock("~/services/logger.server", () => ({
  logger: { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
vi.mock("~/services/apiAuth.server", () => ({
  authenticateApiKeyWithScope: async () => ({
    ok: true,
    authentication: { credentialKind: "api_key", environment: ctx.environment },
  }),
}));

import { action } from "~/routes/api.v1.schedules";

vi.setConfig({ testTimeout: 120_000 });

async function seed(prisma: PrismaClient) {
  const slug = `sched_route_${Math.random().toString(36).slice(2, 10)}`;
  const organization = await prisma.organization.create({ data: { title: slug, slug } });
  const project = await prisma.project.create({
    data: { name: slug, slug, organizationId: organization.id, externalRef: slug },
  });
  const environment = await prisma.runtimeEnvironment.create({
    data: {
      slug: "prod",
      type: "PRODUCTION",
      projectId: project.id,
      organizationId: organization.id,
      apiKey: `tr_prod_${slug}`,
      pkApiKey: `pk_prod_${slug}`,
      shortcode: `p${slug.slice(-4)}`,
    },
  });
  const worker = await prisma.backgroundWorker.create({
    data: {
      friendlyId: `worker_${slug}`,
      engine: "V2",
      contentHash: slug,
      sdkVersion: "1.0.0",
      cliVersion: "1.0.0",
      projectId: project.id,
      runtimeEnvironmentId: environment.id,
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
      runtimeEnvironmentId: environment.id,
      triggerSource: "SCHEDULED",
    },
  });
  ctx.prisma = prisma;
  ctx.environment = { id: environment.id, projectId: project.id };
  ctx.register = vi.fn(async () => undefined);
  ctx.limit = 1_000_000;
  return { project, environment };
}

async function createSchedule(body: Record<string, unknown>) {
  const response = (await action({
    request: new Request("http://localhost/api/v1/schedules", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    params: {},
    context: {},
  } as never)) as Response;
  return { status: response.status, body: await response.json() };
}

const base = { task: "my-scheduled-task", cron: "0 0 * * *", deduplicationKey: "tf-key" };

describe("POST /api/v1/schedules", () => {
  containerTest("creates an active registered schedule by default", async ({ prisma }) => {
    const { project } = await seed(prisma);

    const result = await createSchedule(base);

    expect(result.status).toBe(200);
    expect(result.body.active).toBe(true);
    const rows = await prisma.taskSchedule.findMany({ where: { projectId: project.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].active).toBe(true);
    expect(ctx.register).toHaveBeenCalledTimes(1);
  });

  containerTest("creates an inactive schedule and still registers it", async ({ prisma }) => {
    const { project, environment } = await seed(prisma);

    const result = await createSchedule({ ...base, active: false });

    expect(result.status).toBe(200);
    expect(result.body.active).toBe(false);
    const rows = await prisma.taskSchedule.findMany({ where: { projectId: project.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].active).toBe(false);
    const instances = await prisma.taskScheduleInstance.findMany({
      where: { taskScheduleId: rows[0].id },
    });
    expect(instances).toHaveLength(1);
    expect(instances[0].environmentId).toBe(environment.id);
    expect(ctx.register).toHaveBeenCalledTimes(1);
  });

  containerTest("createOnly leaves nothing behind when registration fails", async ({ prisma }) => {
    const { project } = await seed(prisma);
    ctx.register = vi.fn(async () => {
      throw new Error("registration failed");
    });

    const failed = await createSchedule({ ...base, createOnly: true });

    expect(failed.status).toBe(500);
    expect(await prisma.taskSchedule.count({ where: { projectId: project.id } })).toBe(0);

    ctx.register = vi.fn(async () => undefined);
    const retried = await createSchedule({ ...base, createOnly: true });

    expect(retried.status).toBe(200);
    expect(ctx.register).toHaveBeenCalledTimes(1);
  });

  containerTest("a failed registration keeps a schedule updated meanwhile", async ({ prisma }) => {
    const { project } = await seed(prisma);
    let updated: { status: number } | undefined;
    ctx.register = vi.fn(async () => {
      ctx.register = vi.fn(async () => undefined);
      updated = await createSchedule({ ...base, externalId: "changed" });
      throw new Error("registration failed");
    });

    const failed = await createSchedule({ ...base, createOnly: true });

    expect(failed.status).toBe(500);
    expect(updated?.status).toBe(200);
    const rows = await prisma.taskSchedule.findMany({ where: { projectId: project.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].externalId).toBe("changed");
  });

  containerTest("createOnly reports a taken key before the quota", async ({ prisma }) => {
    await seed(prisma);
    expect((await createSchedule(base)).status).toBe(200);
    ctx.limit = 1;

    const taken = await createSchedule({ ...base, createOnly: true });
    const unused = await createSchedule({ ...base, deduplicationKey: "other", createOnly: true });

    expect(taken.status).toBe(409);
    expect(unused.status).toBe(422);
  });

  containerTest("createOnly creates when the key is new", async ({ prisma }) => {
    const { project } = await seed(prisma);

    const result = await createSchedule({ ...base, createOnly: true });

    expect(result.status).toBe(200);
    const rows = await prisma.taskSchedule.findMany({ where: { projectId: project.id } });
    expect(rows).toHaveLength(1);
    expect(ctx.register).toHaveBeenCalledTimes(1);
  });

  containerTest(
    "createOnly answers 409 and changes nothing when the key exists",
    async ({ prisma }) => {
      const { project } = await seed(prisma);
      await createSchedule({ ...base, externalId: "first" });
      const before = await prisma.taskSchedule.findMany({ where: { projectId: project.id } });
      ctx.register.mockClear();

      const result = await createSchedule({
        ...base,
        cron: "0 12 * * *",
        externalId: "second",
        createOnly: true,
      });

      expect(result.status).toBe(409);
      expect(result.body.error).toBe("A schedule with this deduplication key already exists");
      const after = await prisma.taskSchedule.findMany({ where: { projectId: project.id } });
      expect(after).toHaveLength(1);
      expect(after[0]).toEqual(before[0]);
      expect(after[0].generatorExpression).toBe("0 0 * * *");
      expect(after[0].externalId).toBe("first");
      expect(ctx.register).not.toHaveBeenCalled();
    }
  );

  containerTest("exactly one of two concurrent createOnly calls wins", async ({ prisma }) => {
    const { project } = await seed(prisma);

    const results = await Promise.all([
      createSchedule({ ...base, externalId: "a", createOnly: true }),
      createSchedule({ ...base, externalId: "b", createOnly: true }),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const rows = await prisma.taskSchedule.findMany({ where: { projectId: project.id } });
    expect(rows).toHaveLength(1);
    const instances = await prisma.taskScheduleInstance.findMany({
      where: { taskScheduleId: rows[0].id },
    });
    expect(instances).toHaveLength(1);
  });

  containerTest("without createOnly a repeated key still upserts", async ({ prisma }) => {
    const { project } = await seed(prisma);
    const first = await createSchedule({ ...base, externalId: "first" });

    const second = await createSchedule({ ...base, cron: "0 12 * * *", externalId: "second" });

    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    const rows = await prisma.taskSchedule.findMany({ where: { projectId: project.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].generatorExpression).toBe("0 12 * * *");
    expect(rows[0].externalId).toBe("second");
  });

  containerTest("active false on an existing key leaves it active", async ({ prisma }) => {
    const { project } = await seed(prisma);
    await createSchedule(base);

    const result = await createSchedule({ ...base, active: false });

    expect(result.status).toBe(200);
    expect(result.body.active).toBe(true);
    const rows = await prisma.taskSchedule.findMany({ where: { projectId: project.id } });
    expect(rows[0].active).toBe(true);
  });

  containerTest("rejects non-boolean active and createOnly", async ({ prisma }) => {
    await seed(prisma);

    expect((await createSchedule({ ...base, active: "no" })).status).toBe(400);
    expect((await createSchedule({ ...base, createOnly: "yes" })).status).toBe(400);
  });
});
