import { createStandalonePostgresContainer } from "@internal/testcontainers";
import type { AuditLogInput } from "@trigger.dev/plugins";
import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import { generateJWT } from "@trigger.dev/core/v3/jwt";
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Database from "~/db.server";
import type * as AuditLogs from "~/services/auditLogs/auditLogs.server";
import type * as HttpAsyncStorage from "~/services/httpAsyncStorage.server";
import type { EnvironmentVariableAvailability } from "~/v3/environmentVariables/availability";
import type * as Repository from "~/v3/environmentVariables/environmentVariablesRepository.server";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  enrollProxyOnlyValue,
} from "./fixtures/environmentVariablesFixtures";
import {
  enableAuditRecording,
  installAuditLogPlugin,
  uninstallAuditLogPlugin,
} from "./helpers/auditLogPlugin";

vi.setConfig({ testTimeout: 60_000 });

const RUNS_ONLY = { runs: true, builds: false };
const BUILDS_ONLY = { runs: false, builds: true };
const RUNS_AND_BUILDS = { runs: true, builds: true };

let container: Awaited<ReturnType<typeof createStandalonePostgresContainer>>;
let database: typeof Database;
let auditLogs: typeof AuditLogs;
let httpAsyncStorage: typeof HttpAsyncStorage;
let repositoryModule: typeof Repository;
let disableRecording: (() => Promise<void>) | undefined;
let recorded: Array<{ input: AuditLogInput }>;

beforeAll(async () => {
  container = await createStandalonePostgresContainer();
  vi.stubEnv("DATABASE_URL", container.url);
  vi.stubEnv("DIRECT_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_URL", container.url);
  vi.stubEnv("DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("RBAC_FORCE_FALLBACK", "1");
  vi.stubEnv("AUDIT_LOGS_RECORDING_ENABLED", "true");

  database = await import("~/db.server");
  auditLogs = await import("~/services/auditLogs/auditLogs.server");
  httpAsyncStorage = await import("~/services/httpAsyncStorage.server");
  repositoryModule =
    await import("~/v3/environmentVariables/environmentVariablesRepository.server");
  disableRecording = await enableAuditRecording();
}, 120_000);

afterAll(async () => {
  await disableRecording?.();
  uninstallAuditLogPlugin();
  await database?.$replica.$disconnect();
  await database?.prisma.$disconnect();
  await container?.container.stop();
  vi.unstubAllEnvs();
});

beforeEach(() => {
  delete (globalThis as any).__trigger_singletons?.auditEnvVarReadRollup;
  recorded = installAuditLogPlugin().recorded;
});

async function setup(options: { featureFlags?: Record<string, unknown> } = {}) {
  const prisma = database.prisma;
  const { user, organization, project, orgMember } = await createTestOrgProjectWithMember(prisma);
  if (options.featureFlags) {
    await prisma.organization.update({
      where: { id: organization.id },
      data: { featureFlags: options.featureFlags },
    });
  }
  await prisma.project.update({ where: { id: project.id }, data: { secretProxyEnabled: true } });
  const environment = (type: RuntimeEnvironmentType, slug: string) =>
    createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type,
      slug,
      orgMemberId: type === "DEVELOPMENT" ? orgMember.id : null,
    });
  const branchOf = async (parentEnvironmentId: string, name: string) => {
    const branch = await environment("PREVIEW", `preview-${name}`);
    return prisma.runtimeEnvironment.update({
      where: { id: branch.id },
      data: { parentEnvironmentId, branchName: name },
    });
  };
  const repository = new repositoryModule.EnvironmentVariablesRepository(prisma, database.$replica);

  async function set(
    environmentId: string,
    key: string,
    value: string,
    availability?: EnvironmentVariableAvailability,
    isSecret = false
  ) {
    const result = await repository.create(project.id, {
      override: true,
      environmentIds: [environmentId],
      variables: [{ key, value }],
      availability,
      isSecret,
      lastUpdatedBy: { type: "user", userId: user.id },
    });
    if (!result.success) throw new Error(result.error);
  }

  async function toVault(environmentId: string, key: string) {
    const variable = await prisma.environmentVariable.findFirstOrThrow({
      where: { projectId: project.id, key },
    });
    await enrollProxyOnlyValue(prisma, {
      environmentId,
      variableId: variable.id,
      allowedHosts: ["api.example.com"],
    });
  }

  async function keyWith(environmentId: string, scopes: string[]) {
    const key = `tr_prod_sk_${randomBytes(12).toString("hex")}`;
    await prisma.apiKey.create({
      data: {
        name: scopes.join(" "),
        keyHash: createHash("sha256").update(key).digest("hex"),
        lastFour: key.slice(-4),
        runtimeEnvironmentId: environmentId,
        createdByUserId: user.id,
        scopes,
      },
    });
    return key;
  }

  return { project, environment, branchOf, set, toVault, keyWith };
}

async function call(
  route: "build-envvars" | "envvars",
  projectRef: string,
  apiKey: string,
  branch?: string
): Promise<Response> {
  const { loader } =
    route === "build-envvars"
      ? await import("~/routes/api.v1.projects.$projectRef.build-envvars")
      : await import("~/routes/api.v1.projects.$projectRef.envvars");
  const path = `/api/v1/projects/${projectRef}/${route}`;
  try {
    return await httpAsyncStorage.runWithHttpContext(
      {
        requestId: `req_${randomBytes(4).toString("hex")}`,
        path,
        host: "localhost",
        method: "GET",
        abortController: new AbortController(),
      },
      () =>
        loader({
          request: new Request(`http://localhost${path}`, {
            headers: {
              Authorization: `Bearer ${apiKey}`,
              ...(branch ? { "x-trigger-branch": branch } : {}),
            },
          }),
          params: { projectRef },
          context: {},
        })
    );
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

async function buildVariables(projectRef: string, apiKey: string, branch?: string) {
  const response = await call("build-envvars", projectRef, apiKey, branch);
  expect(response.status).toBe(200);
  return (await response.json()) as {
    allowEmptyEnvironmentVariableValues: boolean;
    variables: Record<string, string>;
  };
}

describe("GET /api/v1/projects/:ref/build-envvars", () => {
  it("accepts a root key, read:buildEnvVars and read:envvars, and refuses other keys", async () => {
    const { project, environment, set, keyWith } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    await set(prod.id, "BUILD_TOKEN", "build-token-value");

    const scoped = {
      buildEnvVars: await keyWith(prod.id, ["read:buildEnvVars"]),
      envvars: await keyWith(prod.id, ["read:envvars"]),
      deployments: await keyWith(prod.id, ["read:deployments", "write:deployments"]),
    };

    for (const key of [prod.apiKey, scoped.buildEnvVars, scoped.envvars]) {
      const body = await buildVariables(project.externalRef, key);
      expect(body.variables.BUILD_TOKEN).toBe("build-token-value");
      expect(body.variables.TRIGGER_SECRET_KEY).toBe(key);
    }

    const refused = await call("build-envvars", project.externalRef, scoped.deployments);
    expect(refused.status).toBe(403);

    const missing = await call("build-envvars", project.externalRef, "tr_prod_unknown");
    expect(missing.status).toBe(401);

    for (const scopes of [["read:buildEnvVars"], ["read:envvars"]]) {
      const jwt = await generateJWT({
        secretKey: prod.apiKey,
        payload: { pub: true, sub: prod.id, scopes },
      });
      const response = await call("build-envvars", project.externalRef, jwt);
      expect(response.status).toBe(401);
    }
  });

  it("refuses a rotated root key in its grace window", async () => {
    const { project, environment } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    const rotated = `tr_prod_${randomBytes(12).toString("hex")}`;
    await database.prisma.revokedApiKey.create({
      data: {
        apiKey: rotated,
        runtimeEnvironmentId: prod.id,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });

    const response = await call("build-envvars", project.externalRef, rotated);
    expect(response.status).toBe(401);

    const { authenticateApiKeyWithScope } = await import("~/services/apiAuth.server");
    const buildScopeOnly = await authenticateApiKeyWithScope(
      new Request("http://localhost/", { headers: { Authorization: `Bearer ${rotated}` } }),
      { action: "read", resource: { type: "buildEnvVars" } }
    );
    expect(buildScopeOnly).toMatchObject({ ok: false, status: 401 });
  });

  it("returns only values available in builds, never Vault values or other names", async () => {
    const { project, environment, set, toVault } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    await set(prod.id, "BOTH_VALUE", "both", RUNS_AND_BUILDS);
    await set(prod.id, "BUILD_ONLY_VALUE", "build-only", BUILDS_ONLY);
    await set(prod.id, "RUN_ONLY_VALUE", "run-only-secret", RUNS_ONLY, true);
    await set(prod.id, "VAULT_VALUE", "vault-secret", RUNS_AND_BUILDS);
    await toVault(prod.id, "VAULT_VALUE");

    const response = await call("build-envvars", project.externalRef, prod.apiKey);
    const text = await response.text();
    for (const hidden of ["RUN_ONLY_VALUE", "run-only-secret", "VAULT_VALUE", "vault-secret"]) {
      expect(text).not.toContain(hidden);
    }
    const { variables } = JSON.parse(text);
    expect(variables.BOTH_VALUE).toBe("both");
    expect(variables.BUILD_ONLY_VALUE).toBe("build-only");

    const runs = await (await call("envvars", project.externalRef, prod.apiKey)).json();
    expect(runs.variables.RUN_ONLY_VALUE).toBe("run-only-secret");
    expect(Object.keys(runs.variables).sort()).toEqual(
      [...Object.keys(variables), "RUN_ONLY_VALUE"].sort()
    );
  });

  it("reads a branch's values over its parent's, with the effective setting", async () => {
    const { project, environment, branchOf, set, toVault } = await setup();
    const preview = await environment("PREVIEW", "preview");
    const branch = await branchOf(preview.id, "feature-a");
    await set(preview.id, "PARENT_BOTH", "parent-both", RUNS_AND_BUILDS);
    await set(preview.id, "PARENT_RUNS", "parent-runs", RUNS_ONLY);
    await set(preview.id, "OVERRIDDEN_TO_RUNS", "parent-overridden", RUNS_AND_BUILDS);
    await set(preview.id, "PARENT_VAULT", "parent-vault", RUNS_AND_BUILDS);
    await toVault(preview.id, "PARENT_VAULT");
    await set(branch.id, "OVERRIDDEN_TO_RUNS", "branch-runs", RUNS_ONLY);
    await set(branch.id, "PARENT_VAULT", "branch-under-vault", RUNS_AND_BUILDS);
    await set(branch.id, "BRANCH_BUILDS", "branch-builds", BUILDS_ONLY);

    const response = await call("build-envvars", project.externalRef, preview.apiKey, "feature-a");
    expect(response.status).toBe(200);
    const text = await response.text();
    for (const hidden of [
      "PARENT_RUNS",
      "parent-runs",
      "OVERRIDDEN_TO_RUNS",
      "parent-overridden",
      "branch-runs",
      "PARENT_VAULT",
      "parent-vault",
      "branch-under-vault",
    ]) {
      expect(text).not.toContain(hidden);
    }
    const { variables } = JSON.parse(text);
    expect(variables.PARENT_BOTH).toBe("parent-both");
    expect(variables.BRANCH_BUILDS).toBe("branch-builds");
  });

  it("refuses a Development key, pointing at /envvars", async () => {
    const { project, environment } = await setup();
    const dev = await environment("DEVELOPMENT", "dev");

    const response = await call("build-envvars", project.externalRef, dev.apiKey);
    expect(response.status).toBe(400);
    const { error } = await response.json();
    expect(error).toBe(
      `Development environments have no builds. Read Development variables from /api/v1/projects/${project.externalRef}/envvars.`
    );
    await auditLogs.auditLogs.flush();
    expect(recorded).toEqual([]);
  });

  it("returns the empty-values flag", async () => {
    const off = await setup();
    const offProd = await off.environment("PRODUCTION", "prod");
    expect(
      (await buildVariables(off.project.externalRef, offProd.apiKey))
        .allowEmptyEnvironmentVariableValues
    ).toBe(false);

    const on = await setup({ featureFlags: { allowEmptyEnvironmentVariableValues: true } });
    const onProd = await on.environment("PRODUCTION", "prod");
    await on.set(onProd.id, "EMPTY_VALUE", "", RUNS_AND_BUILDS);
    const body = await buildVariables(on.project.externalRef, onProd.apiKey);
    expect(body.allowEmptyEnvironmentVariableValues).toBe(true);
    expect(body.variables.EMPTY_VALUE).toBe("");
  });

  it("equals /envvars when every value is available in runs and builds", async () => {
    const { project, environment, branchOf, set, toVault } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    const staging = await environment("STAGING", "staging");
    const preview = await environment("PREVIEW", "preview");
    const branch = await branchOf(preview.id, "feature-b");
    await set(prod.id, "DATABASE_URL", "postgres://prod");
    await set(prod.id, "API_SECRET", "sk_prod", undefined, true);
    await set(prod.id, "OTEL_RESOURCE_ATTRIBUTES", "service.name=prod");
    await set(prod.id, "VAULT_TOKEN", "vault-prod");
    await toVault(prod.id, "VAULT_TOKEN");
    await set(staging.id, "DATABASE_URL", "postgres://staging");
    await set(preview.id, "DATABASE_URL", "postgres://preview");
    await set(preview.id, "API_SECRET", "sk_preview", undefined, true);
    await set(branch.id, "DATABASE_URL", "postgres://branch");
    await set(branch.id, "OTEL_RESOURCE_ATTRIBUTES", "service.name=branch");
    await set(preview.id, "CUSTOM_OTEL_RESOURCE_ATTRIBUTES", "service.name=parent");

    const cases = [
      { key: prod.apiKey, expected: "postgres://prod" },
      { key: staging.apiKey, expected: "postgres://staging" },
      { key: preview.apiKey, branch: "feature-b", expected: "postgres://branch" },
    ];
    for (const { key, branch: branchName, expected } of cases) {
      const runs = await (await call("envvars", project.externalRef, key, branchName)).json();
      const builds = await buildVariables(project.externalRef, key, branchName);
      expect(builds).toEqual(runs);
      expect(builds.variables.DATABASE_URL).toBe(expected);
    }
  });

  it("lets a branch value win when a rename maps its key and a parent key to one name", async () => {
    const { project, environment, branchOf, set } = await setup();
    const preview = await environment("PREVIEW", "preview");
    const branch = await branchOf(preview.id, "feature-c");
    await set(preview.id, "CUSTOM_OTEL_RESOURCE_ATTRIBUTES", "service.name=parent-custom");
    await set(preview.id, "OTEL_RESOURCE_ATTRIBUTES", "service.name=parent-otel");
    await set(branch.id, "CUSTOM_OTEL_RESOURCE_ATTRIBUTES", "service.name=branch-custom");

    const { variables } = await buildVariables(project.externalRef, preview.apiKey, "feature-c");
    expect(variables.CUSTOM_OTEL_RESOURCE_ATTRIBUTES).toBe("service.name=branch-custom");
  });

  it("answers another project's ref with the 404 body clients rely on", async () => {
    const { environment } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    const other = await setup();

    const response = await call("build-envvars", other.project.externalRef, prod.apiKey);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Project not found" });
  });

  it("records a rolled-up envvar.listed marked as a build read, apart from /envvars reads", async () => {
    const { project, environment, set } = await setup();
    const prod = await environment("PRODUCTION", "prod");
    await set(prod.id, "BUILD_TOKEN", "build-token-value");

    await buildVariables(project.externalRef, prod.apiKey);
    await buildVariables(project.externalRef, prod.apiKey);
    expect((await call("envvars", project.externalRef, prod.apiKey)).status).toBe(200);
    await auditLogs.auditLogs.flush();

    expect(recorded.map(({ input }) => input)).toEqual([
      expect.objectContaining({
        category: "envvars",
        action: "envvar.listed",
        environmentId: prod.id,
        target: { type: "environment", id: prod.id, name: "prod" },
        changes: { buildVariablesOnly: true },
      }),
      expect.objectContaining({ action: "envvar.listed", environmentId: prod.id }),
    ]);
    expect(recorded[1]!.input).not.toHaveProperty("changes");
    expect(JSON.stringify(recorded)).not.toContain("build-token-value");
  });
});
