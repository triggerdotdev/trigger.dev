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
  organizationId: "",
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
vi.mock("~/services/platform.v3.server", () => ({
  getCurrentPlan: vi.fn(async () => null),
  getLimit: vi.fn(async () => 1_000),
}));
vi.mock("~/services/logger.server", () => ({
  logger: { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
vi.mock("~/services/apiAuth.server", () => ({
  authenticateRequestWithScopedApiKey: async () => ({
    ok: true,
    authentication: {
      type: "organizationAccessToken",
      result: { organizationId: ctx.organizationId },
    },
  }),
}));
vi.mock("~/services/realtime/environmentSignals.server", () => ({
  deleteEnvironmentSignalStreams: vi.fn(async () => undefined),
}));
vi.mock("~/presenters/v3/DevPresence.server", () => ({
  devPresence: {
    getRecentBranchIds: vi.fn(async () => new Map()),
    isConnectedMany: vi.fn(async () => new Map()),
  },
}));
vi.mock("~/services/environmentVariableApiAccess.server", () => ({
  authorizePatEnvironmentAccess: async () => null,
}));

import { action } from "~/routes/api.v1.projects.$projectRef.branches";
import { ArchiveBranchService } from "~/services/archiveBranch.server";
import { getLimit } from "~/services/platform.v3.server";
import { UpsertBranchService } from "~/services/upsertBranch.server";

vi.setConfig({ testTimeout: 120_000 });

async function seed(prisma: PrismaClient) {
  const slug = `branch_route_${Math.random().toString(36).slice(2, 10)}`;
  const organization = await prisma.organization.create({ data: { title: slug, slug } });
  const project = await prisma.project.create({
    data: { name: slug, slug, organizationId: organization.id, externalRef: slug },
  });
  const previewRoot = await prisma.runtimeEnvironment.create({
    data: {
      slug: "preview",
      type: "PREVIEW",
      isBranchableEnvironment: true,
      projectId: project.id,
      organizationId: organization.id,
      apiKey: `tr_preview_${slug}`,
      pkApiKey: `pk_preview_${slug}`,
      shortcode: `pv${slug.slice(-4)}`,
    },
  });
  ctx.prisma = prisma;
  ctx.organizationId = organization.id;
  return { organization, project, previewRoot };
}

async function createBranch(projectRef: string, body: Record<string, unknown>) {
  const response = (await action({
    request: new Request(`http://localhost/api/v1/projects/${projectRef}/branches`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    params: { projectRef },
    context: {},
  } as never)) as Response;
  return { status: response.status, body: await response.json() };
}

const base = { env: "preview", branch: "feature-x" };

describe("POST /api/v1/projects/:projectRef/branches", () => {
  containerTest("without createOnly a second call returns the same branch", async ({ prisma }) => {
    const { project, previewRoot } = await seed(prisma);

    const first = await createBranch(project.externalRef, base);
    const second = await createBranch(project.externalRef, base);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    expect(
      await prisma.runtimeEnvironment.count({ where: { parentEnvironmentId: previewRoot.id } })
    ).toBe(1);
  });

  containerTest("createOnly creates a branch for a new name", async ({ prisma }) => {
    const { project, previewRoot } = await seed(prisma);

    const result = await createBranch(project.externalRef, { ...base, createOnly: true });

    expect(result.status).toBe(200);
    const rows = await prisma.runtimeEnvironment.findMany({
      where: { parentEnvironmentId: previewRoot.id },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(result.body.id);
    expect(rows[0].branchName).toBe("feature-x");
  });

  containerTest(
    "createOnly answers 409 and leaves the existing branch unchanged",
    async ({ prisma }) => {
      const { project, previewRoot } = await seed(prisma);
      const first = await createBranch(project.externalRef, {
        ...base,
        git: { commitSha: "aaaaaaa" },
      });
      const before = await prisma.runtimeEnvironment.findMany({
        where: { parentEnvironmentId: previewRoot.id },
      });

      const result = await createBranch(project.externalRef, {
        ...base,
        git: { commitSha: "bbbbbbb" },
        createOnly: true,
      });

      expect(first.status).toBe(200);
      expect(result.status).toBe(409);
      expect(result.body.error).toBe('A branch named "feature-x" already exists');
      const after = await prisma.runtimeEnvironment.findMany({
        where: { parentEnvironmentId: previewRoot.id },
      });
      expect(after).toHaveLength(1);
      expect(after[0]).toEqual(before[0]);
    }
  );

  containerTest("exactly one of several concurrent createOnly calls wins", async ({ prisma }) => {
    const { project, previewRoot } = await seed(prisma);

    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        createBranch(project.externalRef, { ...base, createOnly: true })
      )
    );

    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409, 409]);
    expect(
      await prisma.runtimeEnvironment.count({ where: { parentEnvironmentId: previewRoot.id } })
    ).toBe(1);
  });

  containerTest(
    "createOnly on an archived name creates a new branch and keeps the archived one",
    async ({ prisma }) => {
      const { project, organization, previewRoot } = await seed(prisma);
      const first = await createBranch(project.externalRef, base);
      await new ArchiveBranchService(prisma).call(
        { type: "orgId", organizationId: organization.id },
        { environmentId: first.body.id }
      );

      const result = await createBranch(project.externalRef, { ...base, createOnly: true });

      expect(result.status).toBe(200);
      expect(result.body.id).not.toBe(first.body.id);
      const archived = await prisma.runtimeEnvironment.findUniqueOrThrow({
        where: { id: first.body.id },
      });
      expect(archived.archivedAt).not.toBeNull();
      const active = await prisma.runtimeEnvironment.findMany({
        where: { parentEnvironmentId: previewRoot.id, archivedAt: null },
      });
      expect(active.map((row) => row.id)).toEqual([result.body.id]);
    }
  );

  containerTest(
    "createOnly at the dev branch limit is refused and does not archive a stale branch",
    async ({ prisma }) => {
      const { project, organization } = await seed(prisma);
      const user = await prisma.user.create({
        data: { email: `${project.slug}@example.com`, authenticationMethod: "MAGIC_LINK" },
      });
      const orgMember = await prisma.orgMember.create({
        data: { organizationId: organization.id, userId: user.id },
      });
      const devRoot = await prisma.runtimeEnvironment.create({
        data: {
          slug: "dev",
          type: "DEVELOPMENT",
          projectId: project.id,
          organizationId: organization.id,
          orgMemberId: orgMember.id,
          apiKey: `tr_dev_${project.slug}`,
          pkApiKey: `pk_dev_${project.slug}`,
          shortcode: `dv${project.slug.slice(-4)}`,
        },
      });
      const stale = await prisma.runtimeEnvironment.create({
        data: {
          slug: "dev-stale",
          type: "DEVELOPMENT",
          branchName: "stale",
          projectId: project.id,
          organizationId: organization.id,
          orgMemberId: orgMember.id,
          parentEnvironmentId: devRoot.id,
          apiKey: `tr_dev_stale_${project.slug}`,
          pkApiKey: `pk_dev_stale_${project.slug}`,
          shortcode: `dev-stale-${project.slug.slice(-4)}`,
          createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
        },
      });
      vi.mocked(getLimit).mockResolvedValue(2);

      try {
        const service = new UpsertBranchService(prisma);
        const orgFilter = { type: "userMembership" as const, userId: user.id };
        const options = { projectId: project.id, env: "development" as const, branchName: "fresh" };

        const result = await service.call(orgFilter, options, { createOnly: true });

        expect(result.success).toBe(false);
        expect(result).not.toHaveProperty("conflict");
        expect(result).toMatchObject({ error: expect.stringContaining("used all 2 of 2") });
        expect(
          (await prisma.runtimeEnvironment.findUniqueOrThrow({ where: { id: stale.id } }))
            .archivedAt
        ).toBeNull();
        expect(
          await prisma.runtimeEnvironment.count({ where: { parentEnvironmentId: devRoot.id } })
        ).toBe(1);
      } finally {
        vi.mocked(getLimit).mockResolvedValue(1_000);
      }
    }
  );

  containerTest("rejects a non-boolean createOnly", async ({ prisma }) => {
    const { project } = await seed(prisma);

    expect((await createBranch(project.externalRef, { ...base, createOnly: "yes" })).status).toBe(
      400
    );
  });
});
