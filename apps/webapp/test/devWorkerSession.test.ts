import { postgresTest } from "@internal/testcontainers";
import { DEV_RUN_TOKENS_HEADER, DevWorkerSessionResponse } from "@trigger.dev/core/v3";
import { expect, vi } from "vitest";
import {
  createEnvironmentVariable,
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  createTestUser,
} from "./fixtures/environmentVariablesFixtures";
import { seedTestPAT } from "./helpers/seedTestPAT";

vi.setConfig({ testTimeout: 60_000 });

postgresTest(
  "dev sessions are scoped to the PAT user's branch and must be renewed with a live PAT",
  async ({ prisma, postgresContainer }) => {
    Object.assign(process.env, {
      DATABASE_URL: postgresContainer.getConnectionUri(),
      DIRECT_URL: postgresContainer.getConnectionUri(),
      RBAC_FORCE_FALLBACK: "true",
    });
    delete process.env.RUN_TOKEN_ISSUER_URL;
    delete process.env.DATABASE_READ_REPLICA_URL;

    const { action: issue } =
      await import("~/routes/api.v1.projects.$projectRef.dev-worker-session");
    const { loader: devConfig } = await import("~/routes/engine.v1.dev.config");
    const { loader: envvars } = await import("~/routes/api.v1.projects.$projectRef.envvars");
    const { authenticateApiKeyWithScope } = await import("~/services/apiAuth.server");
    const { mintRunToken } = await import("~/services/oidc/runToken.server");
    const { authenticateRunToken } = await import("~/services/oidc/runTokenAuth.server");
    const { EnvironmentVariablesRepository } =
      await import("~/v3/environmentVariables/environmentVariablesRepository.server");
    const { generateAdditionalApiKey, hashApiKey } = await import("~/utils/apiKeys");

    const { user, project, organization, orgMember } = await createTestOrgProjectWithMember(prisma);
    const { token: pat, id: patId } = await seedTestPAT(prisma, user.id);
    const outsider = await createTestUser(prisma);
    const { token: outsiderPat } = await seedTestPAT(prisma, outsider.id);
    const defaultDev = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      orgMemberId: orgMember.id,
      type: "DEVELOPMENT",
      slug: "dev",
    });
    const branch = "dev/feature";
    const branchEnv = await prisma.runtimeEnvironment.create({
      data: {
        type: "DEVELOPMENT",
        slug: "dev-feature",
        projectId: project.id,
        organizationId: organization.id,
        orgMemberId: orgMember.id,
        parentEnvironmentId: defaultDev.id,
        branchName: branch,
        apiKey: "branch-root",
        pkApiKey: "branch-public",
        shortcode: "branch-short",
      },
    });
    const repository = new EnvironmentVariablesRepository(prisma);
    await createEnvironmentVariable(repository, project.id, {
      environmentId: branchEnv.id,
      key: "TEST_VALUE",
      value: "branch-value",
      userId: user.id,
    });

    const params = { projectRef: project.externalRef };
    function req(path: string, token: string, targetBranch?: string, method = "GET") {
      return new Request(`http://localhost/${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          [DEV_RUN_TOKENS_HEADER]: "1",
          ...(targetBranch ? { "x-trigger-branch": targetBranch } : {}),
        },
      });
    }

    function mint(token: string, targetBranch?: string) {
      return issue({ request: req("session", token, targetBranch, "POST"), params, context: {} });
    }
    function config(token: string, targetBranch?: string) {
      return devConfig({ request: req("config", token, targetBranch), params: {}, context: {} });
    }

    expect((await mint(outsiderPat, branch)).status).toBeGreaterThanOrEqual(400);
    expect((await mint(pat, "missing")).status).toBe(404);
    const first = DevWorkerSessionResponse.parse(await (await mint(pat, branch)).json());
    expect(first.apiKey).not.toBe(defaultDev.apiKey);
    expect(first.apiKey).not.toBe(branchEnv.apiKey);
    expect(await (await config(first.apiKey, branch)).json()).toMatchObject({
      environmentId: branchEnv.id,
      requiresRunToken: true,
    });
    expect((await config(first.apiKey)).status).toBe(401);
    expect((await config(first.apiKey, "another")).status).toBe(401);
    expect((await mint(first.apiKey, branch)).status).toBe(401);
    const defaultSession = DevWorkerSessionResponse.parse(await (await mint(pat)).json());
    expect((await config(defaultSession.apiKey, branch)).status).toBe(401);

    const named = generateAdditionalApiKey("DEVELOPMENT");
    await prisma.apiKey.create({
      data: {
        name: "named key",
        keyHash: named.keyHash,
        lastFour: named.lastFour,
        runtimeEnvironmentId: defaultDev.id,
        scopes: ["write:devWorkers", "read:envvars"],
      },
    });
    await prisma.runtimeEnvironment.update({
      where: { id: defaultDev.id },
      data: { rootKeyInjectionDisabledAt: new Date() },
    });
    expect((await mint(named.apiKey, branch)).status).toBe(401);
    expect(await (await config(named.apiKey, branch)).json()).toMatchObject({
      useNamedKeyForTasks: true,
      requiresRunToken: false,
    });
    const sessionConfig = await (await config(first.apiKey, branch)).json();
    expect(sessionConfig.requiresRunToken).toBe(true);
    expect(sessionConfig.useNamedKeyForTasks).not.toBe(true);

    const denied = await authenticateApiKeyWithScope(req("deploy", first.apiKey, branch), {
      action: "write",
      resource: { type: "deployments" },
    });
    expect(denied).toMatchObject({ ok: false, status: 403 });

    const resolved = await envvars({
      request: req("envvars", first.apiKey, branch),
      params,
      context: {},
    });
    expect(resolved.status).toBe(200);
    const { variables } = await resolved.json();
    expect(variables).toMatchObject({ TEST_VALUE: "branch-value" });
    expect(variables).not.toHaveProperty("TRIGGER_SECRET_KEY");

    const runToken = await mintRunToken({
      organizationId: organization.id,
      projectId: project.id,
      environmentId: branchEnv.id,
      environmentType: "DEVELOPMENT",
      runFriendlyId: "run_dev",
      attemptNumber: 1,
      taskIdentifier: "test-task",
    });
    const runAuth = await authenticateRunToken(runToken);
    expect(runAuth).toMatchObject({ ok: true, environment: { id: branchEnv.id } });
    if (runAuth.ok) expect(runAuth.ability.can("trigger", { type: "tasks" })).toBe(true);
    expect((await config(runToken, branch)).status).toBe(403);

    await prisma.apiKey.update({
      where: { keyHash: hashApiKey(first.apiKey) },
      data: { expiresAt: new Date(0) },
    });
    expect((await config(first.apiKey, branch)).status).toBe(401);
    const renewed = DevWorkerSessionResponse.parse(await (await mint(pat, branch)).json());
    expect(renewed.apiKey).not.toBe(first.apiKey);
    expect((await config(renewed.apiKey, branch)).status).toBe(200);

    await prisma.runtimeEnvironment.update({
      where: { id: branchEnv.id },
      data: { archivedAt: new Date() },
    });
    expect((await config(renewed.apiKey, branch)).status).toBe(401);
    expect((await mint(pat, branch)).status).toBe(404);
    await prisma.personalAccessToken.update({
      where: { id: patId },
      data: { revokedAt: new Date() },
    });
    const revoked = await mint(pat);
    const unknownProject = await issue({
      request: req("session", pat, undefined, "POST"),
      params: { projectRef: "proj_missing" },
      context: {},
    });
    expect(revoked.status).toBe(401);
    expect(unknownProject.status).toBe(revoked.status);
    expect(await unknownProject.json()).toEqual(await revoked.json());
  }
);
