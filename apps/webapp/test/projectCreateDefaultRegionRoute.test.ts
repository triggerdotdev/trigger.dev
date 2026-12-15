import type { PrismaClient } from "@trigger.dev/database";
import { describe, expect, vi } from "vitest";
import type * as ProjectModule from "~/models/project.server";
import type * as RbacModule from "~/services/rbac.server";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ctx = vi.hoisted(() => ({
  prisma: undefined as unknown as PrismaClient,
  withoutManageProject: false,
  replicaLagsOnProjects: false,
  createProjectError: undefined as Error | undefined,
}));

vi.mock("~/db.server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const primary = (prop: string | symbol) => {
    const value = (ctx.prisma as unknown as Record<string, unknown>)[prop as string];
    return typeof value === "function" ? value.bind(ctx.prisma) : value;
  };
  const proxy = new Proxy(
    {},
    {
      get: (_target, prop) => primary(prop),
      has: (_target, prop) => prop in ctx.prisma,
    }
  );
  const replica = new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === "project" && ctx.replicaLagsOnProjects
          ? { findFirst: async () => null }
          : primary(prop),
    }
  );
  return { ...actual, prisma: proxy, $replica: replica };
});
vi.mock("~/env.server", async (importOriginal) => {
  const { env } = await importOriginal<{ env: Record<string, unknown> }>();
  return { env: { ...env, RBAC_FORCE_FALLBACK: true } };
});
vi.mock("~/services/logger.server", () => ({
  logger: { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
vi.mock("~/models/project.server", async (importOriginal) => {
  const actual = await importOriginal<typeof ProjectModule>();
  return {
    ...actual,
    createProject: (...args: Parameters<typeof actual.createProject>) => {
      if (ctx.createProjectError) return Promise.reject(ctx.createProjectError);
      return actual.createProject(...args);
    },
  };
});
vi.mock("~/services/rbac.server", async (importOriginal) => {
  const actual = await importOriginal<typeof RbacModule>();
  const { buildJwtAbility } = await import("@trigger.dev/rbac");
  const rbac = new Proxy(actual.rbac, {
    get(target, prop) {
      if (prop !== "authenticatePat") {
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (...args: Parameters<typeof target.authenticatePat>) => {
        const result = await target.authenticatePat(...args);
        if (!ctx.withoutManageProject || !result.ok) return result;
        return { ...result, ability: buildJwtAbility(["read:projects"]) };
      };
    },
  });
  return { ...actual, rbac };
});

import { postgresTest } from "@internal/testcontainers";
import { ExceededProjectLimitError } from "~/models/project.server";
import { action } from "~/routes/api.v1.orgs.$orgParam.projects";
import { createTestOrgProjectWithMember, uniqueId } from "./fixtures/environmentVariablesFixtures";
import { seedTestPAT } from "./helpers/seedTestPAT";

async function seed(prisma: PrismaClient) {
  ctx.prisma = prisma;
  ctx.withoutManageProject = false;
  ctx.replicaLagsOnProjects = false;
  ctx.createProjectError = undefined;
  const seeded = await createTestOrgProjectWithMember(prisma);
  await prisma.organization.update({
    where: { id: seeded.organization.id },
    data: { isActivated: true },
  });
  const group = (name: string) =>
    prisma.workerInstanceGroup.create({
      data: {
        type: "MANAGED",
        name,
        masterQueue: uniqueId(name),
        token: { create: { tokenHash: uniqueId("hash") } },
      },
    });
  const east = await group("us-east-1");
  const west = await group("eu-west-1");
  await prisma.featureFlag.create({
    data: { key: "defaultWorkerInstanceGroupId", value: east.id },
  });
  const pat = await seedTestPAT(prisma, seeded.user.id);
  return { ...seeded, west, token: pat.token };
}

async function createProject(
  orgParam: string,
  token: string,
  body: { name: string; defaultRegion?: string }
) {
  const response = await action({
    request: new Request(`https://api.trigger.dev/api/v1/orgs/${orgParam}/projects`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    params: { orgParam },
    context: {},
  } as any);
  return { status: response.status, body: (await response.json()) as any };
}

function projectsNamed(prisma: PrismaClient, name: string) {
  return prisma.project.findMany({ where: { name } });
}

describe("POST /api/v1/orgs/:orgParam/projects with defaultRegion", () => {
  postgresTest("creates a project with no region when none is sent", async ({ prisma }) => {
    const { organization, token } = await seed(prisma);
    ctx.withoutManageProject = true;

    const result = await createProject(organization.slug, token, { name: "Plain" });

    expect(result.status).toBe(200);
    expect(result.body.defaultRegion).toBeNull();
    const [project] = await projectsNamed(prisma, "Plain");
    expect(project?.defaultWorkerGroupId).toBeNull();
  });

  postgresTest("sets the region and reports it when the caller may manage", async ({ prisma }) => {
    const { organization, west, token } = await seed(prisma);

    const result = await createProject(organization.slug, token, {
      name: "Regional",
      defaultRegion: "eu-west-1",
    });

    expect(result.status).toBe(200);
    expect(result.body.defaultRegion).toBe("eu-west-1");
    const [project] = await projectsNamed(prisma, "Regional");
    expect(project?.defaultWorkerGroupId).toBe(west.id);
  });

  postgresTest("sets the region while the replica has not seen the project", async ({ prisma }) => {
    const { organization, west, token } = await seed(prisma);
    ctx.replicaLagsOnProjects = true;

    const result = await createProject(organization.slug, token, {
      name: "Lagging",
      defaultRegion: "eu-west-1",
    });

    expect(result.status).toBe(200);
    const [project] = await projectsNamed(prisma, "Lagging");
    expect(project?.defaultWorkerGroupId).toBe(west.id);
  });

  postgresTest(
    "refuses a caller who cannot manage projects and creates nothing",
    async ({ prisma }) => {
      const { organization, token } = await seed(prisma);
      ctx.withoutManageProject = true;

      const result = await createProject(organization.slug, token, {
        name: "Refused",
        defaultRegion: "eu-west-1",
      });

      expect(result.status).toBe(403);
      expect(result.body).toMatchObject({
        error: "Unauthorized. Missing permission: manage:project",
        code: "unauthorized",
        type: "authorization",
      });
      expect(await projectsNamed(prisma, "Refused")).toHaveLength(0);
    }
  );

  postgresTest("rejects an unknown region and leaves no project", async ({ prisma }) => {
    const { organization, token } = await seed(prisma);

    const result = await createProject(organization.slug, token, {
      name: "Nowhere",
      defaultRegion: "mars-1",
    });

    expect(result.status).toBe(400);
    expect(result.body).toEqual({
      error: "Region 'mars-1' not found",
      availableRegions: ["eu-west-1", "us-east-1"],
    });
    expect(await projectsNamed(prisma, "Nowhere")).toHaveLength(0);
    expect(await prisma.runtimeEnvironment.count({ where: { project: { name: "Nowhere" } } })).toBe(
      0
    );
  });

  postgresTest("reports the project limit when the organization is at it", async ({ prisma }) => {
    const { organization, token } = await seed(prisma);
    const message = "This organization has reached the maximum number of projects (3).";
    ctx.createProjectError = new ExceededProjectLimitError(message);

    const result = await createProject(organization.slug, token, { name: "Over" });

    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: message });
  });

  postgresTest("keeps the generic error for internal failures", async ({ prisma }) => {
    const { organization, token } = await seed(prisma);
    ctx.createProjectError = new Error("Error getting current plan");

    const result = await createProject(organization.slug, token, { name: "Broken" });

    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: "Failed to create project" });
    expect(JSON.stringify(result.body)).not.toContain("plan");
  });
});
