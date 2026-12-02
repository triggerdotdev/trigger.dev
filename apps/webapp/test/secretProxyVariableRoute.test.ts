import { createStandalonePostgresContainer } from "@internal/testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type * as Database from "~/db.server";
import type * as PersonalAccessTokens from "~/services/personalAccessToken.server";
import type * as Repository from "~/v3/environmentVariables/environmentVariablesRepository.server";
import {
  createEnvironmentVariable,
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";

// The CLI's Secret Proxy write route through real auth and the real repository: only a user can
// write, the policy is stored, and no response carries the value.

vi.setConfig({ testTimeout: 60_000 });

const SECRET_VALUE = "sk_live_secret_proxy_route_value";

let container: Awaited<ReturnType<typeof createStandalonePostgresContainer>>;
let database: typeof Database;
let tokens: typeof PersonalAccessTokens;
let repositoryModule: typeof Repository;

beforeAll(async () => {
  container = await createStandalonePostgresContainer();
  vi.stubEnv("DATABASE_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_URL", container.url);
  vi.stubEnv("DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("RBAC_FORCE_FALLBACK", "true");

  database = await import("~/db.server");
  tokens = await import("~/services/personalAccessToken.server");
  repositoryModule =
    await import("~/v3/environmentVariables/environmentVariablesRepository.server");
}, 120_000);

afterAll(async () => {
  await database?.$replica.$disconnect();
  await database?.prisma.$disconnect();
  await container?.container.stop();
  vi.unstubAllEnvs();
});

async function setup() {
  const prisma = database.prisma;
  const { user, organization, project } = await createTestOrgProjectWithMember(prisma);
  await prisma.project.update({ where: { id: project.id }, data: { secretProxyEnabled: true } });
  const prod = await createRuntimeEnvironment(prisma, {
    projectId: project.id,
    organizationId: organization.id,
    type: "PRODUCTION",
    slug: "prod",
  });
  const pat = await tokens.createPersonalAccessToken({ name: "cli", userId: user.id });
  return { user, project, prod, pat: pat.token };
}

async function put(
  projectRef: string,
  name: string,
  bearer: string,
  body: unknown,
  headers: Record<string, string> = {}
) {
  const { action } =
    await import("~/routes/api.v1.projects.$projectRef.envvars.$slug.$name.secret-proxy");
  return action({
    request: new Request(
      `http://localhost/api/v1/projects/${projectRef}/envvars/prod/${name}/secret-proxy`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${bearer}`,
          "Content-Type": "application/json",
          ...headers,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }
    ),
    params: { projectRef, slug: "prod", name },
    context: {},
  });
}

async function storedValue(variableKey: string, environmentId: string) {
  return database.prisma.environmentVariableValue.findFirstOrThrow({
    where: { environmentId, variable: { key: variableKey } },
    select: { isProxyOnly: true, isSecret: true, proxyConfig: true },
  });
}

describe("PUT /api/v1/projects/:ref/envvars/:slug/:name/secret-proxy", () => {
  // Catches: task code widening a policy with the environment key it already holds.
  it("refuses the environment's API key", async () => {
    const { project, prod } = await setup();
    const response = await put(project.externalRef, "OPENAI_API_KEY", prod.apiKey, {
      value: SECRET_VALUE,
      allowedHosts: ["attacker.example.com"],
    });
    expect(response.status).toBe(403);
    expect(((await response.json()) as { error: string }).error).toMatch(/personal login/);
    expect(
      await database.prisma.environmentVariable.count({ where: { projectId: project.id } })
    ).toBe(0);
  });

  it("creates a value, then changes only the fields passed, never returning the value", async () => {
    const { project, prod, pat } = await setup();

    const created = await put(project.externalRef, "OPENAI_API_KEY", pat, {
      value: SECRET_VALUE,
      allowedHosts: ["api.openai.com"],
    });
    expect(created.status).toBe(200);
    expect(await created.text()).not.toContain(SECRET_VALUE);
    expect(await storedValue("OPENAI_API_KEY", prod.id)).toEqual({
      isProxyOnly: true,
      isSecret: true,
      proxyConfig: {
        allowedHosts: ["api.openai.com"],
        allowedHeaders: ["authorization", "x-api-key"],
      },
    });

    const headers = await put(project.externalRef, "OPENAI_API_KEY", pat, {
      allowedHeaders: ["x-custom-key"],
    });
    expect(headers.status).toBe(200);
    expect((await storedValue("OPENAI_API_KEY", prod.id)).proxyConfig).toEqual({
      allowedHosts: ["api.openai.com"],
      allowedHeaders: ["x-custom-key"],
    });
  });

  it("moves an existing value in, and needs domains to do it", async () => {
    const { user, project, prod, pat } = await setup();
    const repository = new repositoryModule.EnvironmentVariablesRepository(
      database.prisma,
      database.$replica
    );
    await createEnvironmentVariable(repository, project.id, {
      environmentId: prod.id,
      key: "STRIPE_KEY",
      value: SECRET_VALUE,
      userId: user.id,
    });

    const noDomains = await put(project.externalRef, "STRIPE_KEY", pat, {});
    expect(noDomains.status).toBe(400);
    expect((await storedValue("STRIPE_KEY", prod.id)).isProxyOnly).toBe(false);

    const moved = await put(project.externalRef, "STRIPE_KEY", pat, {
      allowedHosts: ["api.stripe.com"],
    });
    expect(moved.status).toBe(200);
    expect(await moved.text()).not.toContain(SECRET_VALUE);
    expect(await storedValue("STRIPE_KEY", prod.id)).toMatchObject({
      isProxyOnly: true,
      proxyConfig: { allowedHosts: ["api.stripe.com"] },
    });
  });

  // Catches: `--env prod --branch x` saving to Preview branch x instead of prod.
  it("refuses a branch for an environment that isn't preview", async () => {
    const { project, pat } = await setup();
    const response = await put(
      project.externalRef,
      "OPENAI_API_KEY",
      pat,
      { value: SECRET_VALUE, allowedHosts: ["api.openai.com"] },
      { "x-trigger-branch": "feature" }
    );
    expect(response.status).toBe(400);
    expect(
      await database.prisma.environmentVariable.count({ where: { projectId: project.id } })
    ).toBe(0);
  });

  it("answers a malformed body without echoing it", async () => {
    const { project, pat } = await setup();
    const response = await put(
      project.externalRef,
      "OPENAI_API_KEY",
      pat,
      `{"value":"${SECRET_VALUE}`
    );
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(SECRET_VALUE);
  });
});
