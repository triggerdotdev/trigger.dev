import type { PrismaClient } from "@trigger.dev/database";
import { describe, expect, vi } from "vitest";
import type * as RbacModule from "~/services/rbac.server";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const ctx = vi.hoisted(() => ({
  prisma: undefined as unknown as PrismaClient,
  withoutManageProject: false,
  userActorUserId: undefined as string | undefined,
  enabled: true,
}));

vi.mock("~/db.server", () => {
  const client = () => ctx.prisma as unknown as Record<string, unknown>;
  const proxy = new Proxy(
    {},
    {
      get: (_target, prop) => {
        const value = client()[prop as string];
        return typeof value === "function" ? value.bind(ctx.prisma) : value;
      },
    }
  );
  return {
    prisma: proxy,
    $replica: proxy,
    $transaction: (
      db: PrismaClient,
      _name: string,
      fn: (tx: unknown) => Promise<unknown>,
      options?: Parameters<PrismaClient["$transaction"]>[1]
    ) => db.$transaction(fn as never, options),
    sqlDatabaseSchema: undefined,
  };
});
vi.mock("~/env.server", async () => {
  const { withLegacyEncryptionKeyring } = await import("./helpers/encryptionEnv");
  return {
    env: withLegacyEncryptionKeyring({
      SESSION_SECRET: "test-session-secret-for-trusted-publishing-api",
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
      RBAC_FORCE_FALLBACK: true,
    }),
  };
});
vi.mock("~/services/logger.server", () => ({
  logger: { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
vi.mock("~/services/trustedDeploys/enabled.server", () => ({
  isTrustedDeploysEnabled: () => ctx.enabled,
}));
vi.mock("~/services/rbac.server", async (importOriginal) => {
  const actual = await importOriginal<typeof RbacModule>();
  const { buildJwtAbility } = await import("@trigger.dev/rbac");
  const rbac = new Proxy(actual.rbac, {
    get(target, prop) {
      if (prop === "authenticateUserActor") {
        return async () => ({
          ok: true,
          userId: ctx.userActorUserId,
          subject: { type: "userActorToken" },
          ability: { can: () => true },
        });
      }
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
import { signUserActorToken } from "@trigger.dev/rbac";
import {
  action as replaceAction,
  loader as getConfig,
} from "~/routes/api.v1.projects.$projectRef.trusted-publishing";
import { action as environmentAction } from "~/routes/api.v1.projects.$projectRef.trusted-publishing.environments.$env";
import { action as repositoryAction } from "~/routes/api.v1.projects.$projectRef.trusted-publishing.repository";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";
import { seedTestPAT } from "./helpers/seedTestPAT";

async function seed(prisma: PrismaClient) {
  ctx.prisma = prisma;
  ctx.withoutManageProject = false;
  ctx.enabled = true;
  const seeded = await createTestOrgProjectWithMember(prisma);
  const production = await createRuntimeEnvironment(prisma, {
    projectId: seeded.project.id,
    organizationId: seeded.organization.id,
    type: "PRODUCTION",
  });
  const pat = await seedTestPAT(prisma, seeded.user.id);
  return { ...seeded, production, token: pat.token, patId: pat.id };
}

type Call = { status: number; body: any };

async function call(
  handler: (args: any) => Promise<Response>,
  path: string,
  params: Record<string, string>,
  token: string,
  method: string,
  body?: unknown
): Promise<Call> {
  const response = await handler({
    request: new Request(`https://api.trigger.dev/api/v1/projects/${params.projectRef}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    params,
    context: {},
  });
  return { status: response.status, body: await response.json() };
}

const repository = { repositoryOwner: "example", repositoryName: "loadgen" };
const policy = {
  scope: "BRANCH",
  scopeValue: "main",
  additionalClaims: { event_name: ["push", "workflow_dispatch"] },
};

describe("trusted publishing API", () => {
  postgresTest("configures a repository and a production grant", async ({ prisma }) => {
    const { project, token } = await seed(prisma);
    const projectRef = project.externalRef;

    const empty = await call(getConfig, "/trusted-publishing", { projectRef }, token, "GET");
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ repository: null, environments: { prod: null } });

    const savedRepository = await call(
      repositoryAction,
      "/trusted-publishing/repository",
      { projectRef },
      token,
      "PUT",
      repository
    );
    expect(savedRepository.status).toBe(200);
    expect(savedRepository.body.repository).toMatchObject({
      ...repository,
      issuer: "https://token.actions.githubusercontent.com",
      repositoryId: null,
    });

    const grant = await call(
      environmentAction,
      "/trusted-publishing/environments/prod",
      { projectRef, env: "prod" },
      token,
      "PUT",
      policy
    );
    expect(grant.status).toBe(200);
    expect(grant.body.environments.prod).toMatchObject({ enabled: true, ...policy });

    const deleted = await call(
      environmentAction,
      "/trusted-publishing/environments/prod",
      { projectRef, env: "prod" },
      token,
      "DELETE"
    );
    expect(deleted.status).toBe(200);
    expect(deleted.body.environments).toEqual({ prod: null });
  });

  postgresTest(
    "a repository change disables grants until they are saved again",
    async ({ prisma }) => {
      const { project, token } = await seed(prisma);
      const projectRef = project.externalRef;
      await call(
        repositoryAction,
        "/trusted-publishing/repository",
        { projectRef },
        token,
        "PUT",
        repository
      );
      await call(
        environmentAction,
        "/trusted-publishing/environments/prod",
        { projectRef, env: "prod" },
        token,
        "PUT",
        policy
      );

      const moved = await call(
        repositoryAction,
        "/trusted-publishing/repository",
        { projectRef },
        token,
        "PUT",
        { ...repository, repositoryName: "other" }
      );
      expect(moved.body.environments.prod.enabled).toBe(false);

      const resaved = await call(
        environmentAction,
        "/trusted-publishing/environments/prod",
        { projectRef, env: "prod" },
        token,
        "PUT",
        policy
      );
      expect(resaved.status).toBe(200);
      expect(resaved.body.environments.prod.enabled).toBe(true);
    }
  );

  postgresTest("refuses environment-scoped tokens", async ({ prisma }) => {
    const { project, user, production, patId } = await seed(prisma);
    const projectRef = project.externalRef;
    ctx.userActorUserId = user.id;
    const bearer = await signUserActorToken("test-session-secret-for-trusted-publishing-api", {
      userId: user.id,
      client: "cli",
      pat: patId,
      environmentId: production.id,
    });

    const write = await call(
      repositoryAction,
      "/trusted-publishing/repository",
      { projectRef },
      bearer,
      "PUT",
      repository
    );
    expect(write.status).toBe(403);
    expect(await prisma.trustedDeployRepository.count()).toBe(0);
  });

  postgresTest(
    "rejects grants without a repository, unknown environments and bad policies",
    async ({ prisma }) => {
      const { project, token } = await seed(prisma);
      const projectRef = project.externalRef;
      const env = (name: string, body: unknown) =>
        call(
          environmentAction,
          `/trusted-publishing/environments/${name}`,
          { projectRef, env: name },
          token,
          "PUT",
          body
        );

      expect((await env("prod", policy)).status).toBe(409);
      await call(
        repositoryAction,
        "/trusted-publishing/repository",
        { projectRef },
        token,
        "PUT",
        repository
      );
      expect((await env("staging", policy)).status).toBe(404);
      expect((await env("dev", policy)).status).toBe(400);
      expect((await env("prod", { scope: "ANY", scopeValue: "main" })).status).toBe(400);
      expect((await env("prod", { ...policy, enabled: true })).status).toBe(400);
      expect((await env("prod", { ...policy, additionalClaims: null })).status).toBe(400);
      expect(
        (
          await call(
            repositoryAction,
            "/trusted-publishing/repository",
            { projectRef },
            token,
            "PUT",
            { repositoryOwner: "bad owner", repositoryName: "x" }
          )
        ).status
      ).toBe(400);
    }
  );

  postgresTest("refuses callers who cannot manage the project", async ({ prisma }) => {
    const { project, token } = await seed(prisma);
    const outsider = await createTestOrgProjectWithMember(prisma);
    const outsiderToken = (await seedTestPAT(prisma, outsider.user.id)).token;
    const projectRef = project.externalRef;

    const notMember = await call(
      repositoryAction,
      "/trusted-publishing/repository",
      { projectRef },
      outsiderToken,
      "PUT",
      repository
    );
    expect(notMember.status).toBe(404);

    ctx.withoutManageProject = true;
    const capped = await call(
      repositoryAction,
      "/trusted-publishing/repository",
      { projectRef },
      token,
      "PUT",
      repository
    );
    expect(capped.status).toBe(403);
    expect(await prisma.trustedDeployRepository.count({ where: { projectId: project.id } })).toBe(
      0
    );
  });

  describe("atomic replace", () => {
    const stagingPolicy = { scope: "ANY" };
    const put = (projectRef: string, token: string, body: unknown) =>
      call(replaceAction, "/trusted-publishing", { projectRef }, token, "PUT", body);

    async function seedWithStaging(prisma: PrismaClient) {
      const seeded = await seed(prisma);
      const staging = await createRuntimeEnvironment(prisma, {
        projectId: seeded.project.id,
        organizationId: seeded.organization.id,
        type: "STAGING",
      });
      return { ...seeded, staging };
    }

    const strip = (body: any) => ({
      repository: { ...body.repository, updatedAt: undefined },
      environments: Object.fromEntries(
        Object.entries(body.environments).map(([name, grant]: [string, any]) => [
          name,
          grant ? { ...grant, updatedAt: undefined } : grant,
        ])
      ),
    });

    postgresTest("configures an unconfigured project in one call", async ({ prisma }) => {
      const { project, token } = await seedWithStaging(prisma);
      const result = await put(project.externalRef, token, {
        repository,
        environments: { staging: stagingPolicy, prod: policy },
      });
      expect(result.status).toBe(200);
      expect(result.body.repository).toMatchObject(repository);
      expect(result.body.environments.prod).toMatchObject({ enabled: true, ...policy });
      expect(result.body.environments.staging).toMatchObject({
        enabled: true,
        scope: "ANY",
        scopeValue: null,
        additionalClaims: {},
      });
    });

    postgresTest("replaces an existing configuration", async ({ prisma }) => {
      const { project, token } = await seedWithStaging(prisma);
      const projectRef = project.externalRef;
      await put(projectRef, token, {
        repository,
        environments: { staging: stagingPolicy, prod: policy },
      });

      const replaced = await put(projectRef, token, {
        repository: { ...repository, repositoryName: "other" },
        environments: { prod: { scope: "TAG", scopeValue: "v*" } },
      });
      expect(replaced.status).toBe(200);
      expect(replaced.body.repository.repositoryName).toBe("other");
      expect(replaced.body.environments.staging).toBeNull();
      expect(replaced.body.environments.prod).toMatchObject({
        enabled: true,
        scope: "TAG",
        scopeValue: "v*",
        additionalClaims: {},
      });
      expect(await prisma.trustedDeployEnvironment.count()).toBe(1);
    });

    postgresTest("sending the same body twice changes nothing", async ({ prisma }) => {
      const { project, token } = await seedWithStaging(prisma);
      const body = {
        repository,
        environments: { staging: stagingPolicy, prod: policy },
      };
      const first = await put(project.externalRef, token, body);
      const second = await put(project.externalRef, token, body);
      expect(second.status).toBe(200);
      expect(strip(second.body)).toEqual(strip(first.body));
      expect(second.body.environments.prod.enabled).toBe(true);
      expect(second.body.environments.staging.enabled).toBe(true);
    });

    postgresTest("omitted, empty and null environments delete every grant", async ({ prisma }) => {
      const { project, token } = await seedWithStaging(prisma);
      const projectRef = project.externalRef;
      const full = { repository, environments: { staging: stagingPolicy, prod: policy } };

      await put(projectRef, token, full);
      const empty = await put(projectRef, token, { repository, environments: {} });
      expect(empty.status).toBe(200);
      expect(empty.body.environments).toEqual({ staging: null, prod: null });

      await put(projectRef, token, full);
      const omitted = await put(projectRef, token, { repository });
      expect(omitted.body.environments).toEqual({ staging: null, prod: null });

      await put(projectRef, token, full);
      const nulled = await put(projectRef, token, {
        repository,
        environments: { staging: null, prod: null },
      });
      expect(nulled.body.environments).toEqual({ staging: null, prod: null });
      expect(await prisma.trustedDeployEnvironment.count()).toBe(0);
      expect(await prisma.trustedDeployRepository.count()).toBe(1);
    });

    postgresTest("a missing environment changes nothing", async ({ prisma }) => {
      const { project, token } = await seed(prisma);
      const projectRef = project.externalRef;
      await put(projectRef, token, { repository, environments: { prod: policy } });
      const before = await call(getConfig, "/trusted-publishing", { projectRef }, token, "GET");

      const result = await put(projectRef, token, {
        repository: { ...repository, repositoryName: "other" },
        environments: { prod: { scope: "ANY" }, staging: stagingPolicy },
      });
      expect(result.status).toBe(404);
      expect(result.body.error).toBe("Environment staging not found");

      const after = await call(getConfig, "/trusted-publishing", { projectRef }, token, "GET");
      expect(after.body).toEqual(before.body);
      expect(await prisma.trustedDeployEnvironment.count()).toBe(1);
    });

    postgresTest("invalid bodies change nothing", async ({ prisma }) => {
      const { project, token } = await seedWithStaging(prisma);
      const projectRef = project.externalRef;
      await put(projectRef, token, { repository, environments: { prod: policy } });
      const before = await call(getConfig, "/trusted-publishing", { projectRef }, token, "GET");
      const moved = { ...repository, repositoryName: "other" };

      const bodies = [
        { repository: moved, environments: { staging: stagingPolicy, prod: { scope: "BRANCH" } } },
        { repository: moved, environments: { prod: { ...policy, enabled: true } } },
        { repository: moved, environments: { prod: { ...policy, additionalClaims: null } } },
        { repository: moved, environments: { dev: stagingPolicy } },
        { repository: moved, environments: { prod: policy }, extra: true },
        { repository: { ...moved, enabled: true } },
        { repository: { repositoryOwner: "bad owner", repositoryName: "x" } },
        { environments: { prod: policy } },
      ];
      for (const body of bodies) {
        expect((await put(projectRef, token, body)).status).toBe(400);
      }
      const invalidJson = await replaceAction({
        request: new Request(
          `https://api.trigger.dev/api/v1/projects/${projectRef}/trusted-publishing`,
          {
            method: "PUT",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: "{",
          }
        ),
        params: { projectRef },
        context: {},
      } as any);
      expect(invalidJson.status).toBe(400);

      const after = await call(getConfig, "/trusted-publishing", { projectRef }, token, "GET");
      expect(after.body).toEqual(before.body);
    });

    postgresTest("applies the same authorization as the other routes", async ({ prisma }) => {
      const { project, user, production, patId, token } = await seed(prisma);
      const projectRef = project.externalRef;
      const body = { repository, environments: { prod: policy } };
      const outsider = await createTestOrgProjectWithMember(prisma);
      const outsiderToken = (await seedTestPAT(prisma, outsider.user.id)).token;

      expect((await put(projectRef, outsiderToken, body)).status).toBe(404);

      ctx.userActorUserId = user.id;
      const bearer = await signUserActorToken("test-session-secret-for-trusted-publishing-api", {
        userId: user.id,
        client: "cli",
        pat: patId,
        environmentId: production.id,
      });
      expect((await put(projectRef, bearer, body)).status).toBe(403);

      ctx.withoutManageProject = true;
      expect((await put(projectRef, token, body)).status).toBe(403);

      ctx.withoutManageProject = false;
      ctx.enabled = false;
      expect((await put(projectRef, token, body)).status).toBe(404);

      expect(await prisma.trustedDeployRepository.count({ where: { projectId: project.id } })).toBe(
        0
      );
      expect(await prisma.trustedDeployEnvironment.count()).toBe(0);
    });
  });

  postgresTest("is hidden when trusted deploys are off", async ({ prisma }) => {
    const { project, token } = await seed(prisma);
    ctx.enabled = false;
    const result = await call(
      getConfig,
      "/trusted-publishing",
      { projectRef: project.externalRef },
      token,
      "GET"
    );
    expect(result.status).toBe(404);
  });
});
