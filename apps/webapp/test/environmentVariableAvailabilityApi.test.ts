import { createStandalonePostgresContainer } from "@internal/testcontainers";
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type * as Database from "~/db.server";
import type * as HttpAsyncStorage from "~/services/httpAsyncStorage.server";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  enrollProxyOnlyValue,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const RUNS_AND_BUILDS = { runs: true, builds: true };
const RUNS_ONLY = { runs: true, builds: false };
const BUILDS_ONLY = { runs: false, builds: true };

let container: Awaited<ReturnType<typeof createStandalonePostgresContainer>>;
let database: typeof Database;
let httpAsyncStorage: typeof HttpAsyncStorage;

beforeAll(async () => {
  container = await createStandalonePostgresContainer();
  vi.stubEnv("DATABASE_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_URL", container.url);
  vi.stubEnv("DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("SESSION_SECRET", "test-session-secret-for-env-var-availability");
  vi.stubEnv("RBAC_FORCE_FALLBACK", "1");

  database = await import("~/db.server");
  httpAsyncStorage = await import("~/services/httpAsyncStorage.server");
}, 120_000);

afterAll(async () => {
  await database?.$replica.$disconnect();
  await database?.prisma.$disconnect();
  await container?.container.stop();
  vi.unstubAllEnvs();
});

const listRoute = () => import("~/routes/api.v1.projects.$projectRef.envvars.$slug") as any;
const variableRoute = () =>
  import("~/routes/api.v1.projects.$projectRef.envvars.$slug.$name") as any;
const importRoute = () =>
  import("~/routes/api.v1.projects.$projectRef.envvars.$slug.import") as any;

type Environment = { id: string; slug: string; apiKey: string; branchName?: string | null };

async function setup() {
  const prisma = database.prisma;
  const { user, organization, project } = await createTestOrgProjectWithMember(prisma);
  const environment = (type: "DEVELOPMENT" | "PRODUCTION" | "PREVIEW", slug: string) =>
    createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type,
      slug,
    });
  const prod = await environment("PRODUCTION", "prod");
  const dev = await environment("DEVELOPMENT", "dev");
  const preview = await prisma.runtimeEnvironment.update({
    where: { id: (await environment("PREVIEW", "preview")).id },
    data: { isBranchableEnvironment: true },
  });
  const branchEnvironment = await prisma.runtimeEnvironment.update({
    where: { id: (await environment("PREVIEW", "preview-feat-x")).id },
    data: { parentEnvironmentId: preview.id, branchName: "feat-x" },
  });
  // A branch is reached with its Preview environment's key and the branch header.
  const branch = { ...branchEnvironment, apiKey: preview.apiKey };

  const slugOf = (env: Environment) => (env.branchName ? "preview" : env.slug);

  async function send(
    route: Promise<any>,
    env: Environment,
    method: string,
    path: string,
    params: Record<string, string>,
    body?: unknown
  ) {
    const module = await route;
    const handler = method === "GET" ? module.loader : module.action;
    const url = `http://localhost/api/v1/projects/${project.externalRef}/envvars/${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${env.apiKey}`,
      "content-type": "application/json",
      ...(env.branchName ? { "x-trigger-branch": env.branchName } : {}),
    };
    return httpAsyncStorage.runWithHttpContext(
      {
        requestId: `req_${Math.random().toString(36).slice(2, 8)}`,
        path: new URL(url).pathname,
        host: "localhost",
        method,
        abortController: new AbortController(),
      },
      () =>
        handler({
          request: new Request(url, {
            method,
            headers,
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
          params: { projectRef: project.externalRef, slug: slugOf(env), ...params },
          context: {},
        })
    );
  }

  const api = {
    create: (env: Environment, body: Record<string, unknown>) =>
      send(listRoute(), env, "POST", slugOf(env), {}, body),
    update: (env: Environment, name: string, body: Record<string, unknown>) =>
      send(variableRoute(), env, "PUT", `${slugOf(env)}/${name}`, { name }, body),
    import: (env: Environment, body: Record<string, unknown>) =>
      send(importRoute(), env, "POST", `${slugOf(env)}/import`, {}, body),
    async list(env: Environment) {
      const response = await send(listRoute(), env, "GET", slugOf(env), {});
      expect(response.status).toBe(200);
      return (await response.json()) as Array<{
        name: string;
        availability?: { runs: boolean; builds: boolean };
      }>;
    },
    async retrieve(env: Environment, name: string) {
      const response = await send(variableRoute(), env, "GET", `${slugOf(env)}/${name}`, { name });
      expect(response.status).toBe(200);
      return (await response.json()) as { availability?: { runs: boolean; builds: boolean } };
    },
  };

  async function stored(environmentId: string, key: string) {
    const value = await prisma.environmentVariableValue.findFirstOrThrow({
      where: { environmentId, variable: { projectId: project.id, key } },
      select: { availableInRuns: true, availableInBuilds: true },
    });
    return { runs: value.availableInRuns, builds: value.availableInBuilds };
  }

  async function moveToVault(environmentId: string, key: string) {
    const variable = await prisma.environmentVariable.findFirstOrThrow({
      where: { projectId: project.id, key },
    });
    await enrollProxyOnlyValue(prisma, {
      environmentId,
      variableId: variable.id,
      allowedHosts: ["api.example.com"],
    });
  }

  async function availabilityOf(env: Environment, key: string) {
    return (await api.list(env)).find((variable) => variable.name === key)?.availability;
  }

  /** Prod reached with an additional key holding only these scopes. */
  async function prodWithScopes(scopes: string[]) {
    const apiKey = `tr_prod_sk_${randomBytes(12).toString("hex")}`;
    await prisma.apiKey.create({
      data: {
        name: scopes.join(" "),
        keyHash: createHash("sha256").update(apiKey).digest("hex"),
        lastFour: apiKey.slice(-4),
        runtimeEnvironmentId: prod.id,
        createdByUserId: user.id,
        scopes,
      },
    });
    return { ...prod, apiKey };
  }

  return { prod, dev, preview, branch, api, stored, moveToVault, availabilityOf, prodWithScopes };
}

describe("POST /api/v1/projects/:ref/envvars/:slug", () => {
  it("creates a value available in runs and builds when the field is absent", async () => {
    const { prod, api, stored } = await setup();

    const response = await api.create(prod, { name: "API_URL", value: "https://a" });

    expect(response.status).toBe(200);
    expect(await stored(prod.id, "API_URL")).toEqual(RUNS_AND_BUILDS);
  });

  it("stores the sent setting, and an older client's write leaves it as it is", async () => {
    const { prod, api, stored } = await setup();

    expect(
      (await api.create(prod, { name: "TOKEN", value: "one", availability: RUNS_ONLY })).status
    ).toBe(200);
    expect(await stored(prod.id, "TOKEN")).toEqual(RUNS_ONLY);

    expect((await api.create(prod, { name: "TOKEN", value: "two" })).status).toBe(200);
    expect(await stored(prod.id, "TOKEN")).toEqual(RUNS_ONLY);

    expect(
      (await api.create(prod, { name: "TOKEN", value: "two", availability: BUILDS_ONLY })).status
    ).toBe(200);
    expect(await stored(prod.id, "TOKEN")).toEqual(BUILDS_ONLY);
  });

  it("refuses a value available nowhere and writes nothing", async () => {
    const { prod, api, availabilityOf } = await setup();

    const response = await api.create(prod, {
      name: "NOWHERE",
      value: "x",
      availability: { runs: false, builds: false },
    });

    expect(response.status).toBe(400);
    expect(await availabilityOf(prod, "NOWHERE")).toBeUndefined();
  });

  it("ignores the field for a value in Agent Vault", async () => {
    const { prod, api, stored, moveToVault } = await setup();
    await api.create(prod, { name: "VAULTED", value: "one" });
    await moveToVault(prod.id, "VAULTED");
    const before = await stored(prod.id, "VAULTED");

    const response = await api.create(prod, {
      name: "VAULTED",
      value: "two",
      availability: BUILDS_ONLY,
    });

    expect(response.status).toBe(200);
    expect(await stored(prod.id, "VAULTED")).toEqual(before);
  });
});

describe("PUT /api/v1/projects/:ref/envvars/:slug/:name", () => {
  it("changes the setting when sent and leaves it when absent", async () => {
    const { prod, api, stored } = await setup();
    await api.create(prod, { name: "API_URL", value: "https://a" });

    expect(
      (await api.update(prod, "API_URL", { value: "https://b", availability: RUNS_ONLY })).status
    ).toBe(200);
    expect(await stored(prod.id, "API_URL")).toEqual(RUNS_ONLY);

    expect((await api.update(prod, "API_URL", { value: "https://c" })).status).toBe(200);
    expect(await stored(prod.id, "API_URL")).toEqual(RUNS_ONLY);
  });

  it("refuses a value available nowhere and keeps the stored setting", async () => {
    const { prod, api, stored } = await setup();
    await api.create(prod, { name: "API_URL", value: "https://a", availability: RUNS_ONLY });

    const response = await api.update(prod, "API_URL", {
      value: "https://b",
      availability: { runs: false, builds: false },
    });

    expect(response.status).toBe(400);
    expect(await stored(prod.id, "API_URL")).toEqual(RUNS_ONLY);
  });

  it("ignores the field for a value in Agent Vault", async () => {
    const { prod, api, stored, moveToVault } = await setup();
    await api.create(prod, { name: "VAULTED", value: "one" });
    await moveToVault(prod.id, "VAULTED");
    const before = await stored(prod.id, "VAULTED");

    const response = await api.update(prod, "VAULTED", {
      value: "two",
      availability: BUILDS_ONLY,
    });

    expect(response.status).toBe(200);
    expect(await stored(prod.id, "VAULTED")).toEqual(before);
  });
});

describe("POST /api/v1/projects/:ref/envvars/:slug/import", () => {
  it("sets every imported value, and an import without the field changes nothing", async () => {
    const { prod, api, stored } = await setup();
    await api.create(prod, { name: "EXISTING", value: "one", availability: BUILDS_ONLY });

    expect(
      (
        await api.import(prod, {
          variables: { A: "a", B: "b" },
          override: true,
          availability: RUNS_ONLY,
        })
      ).status
    ).toBe(200);
    expect(await stored(prod.id, "A")).toEqual(RUNS_ONLY);
    expect(await stored(prod.id, "B")).toEqual(RUNS_ONLY);

    expect(
      (await api.import(prod, { variables: { EXISTING: "two", NEW: "n" }, override: true })).status
    ).toBe(200);
    expect(await stored(prod.id, "EXISTING")).toEqual(BUILDS_ONLY);
    expect(await stored(prod.id, "NEW")).toEqual(RUNS_AND_BUILDS);
  });

  it("does not fail on a value in Agent Vault and sets the others", async () => {
    const { prod, api, stored, moveToVault } = await setup();
    await api.create(prod, { name: "VAULTED", value: "one" });
    await moveToVault(prod.id, "VAULTED");
    const before = await stored(prod.id, "VAULTED");

    const response = await api.import(prod, {
      variables: { VAULTED: "two", PLAIN: "p" },
      override: true,
      availability: BUILDS_ONLY,
    });

    expect(response.status).toBe(200);
    expect(await stored(prod.id, "VAULTED")).toEqual(before);
    expect(await stored(prod.id, "PLAIN")).toEqual(BUILDS_ONLY);
  });

  it("applies the setting to a branch's values and to its parent's", async () => {
    const { preview, branch, api, stored } = await setup();

    const response = await api.import(branch, {
      variables: { BRANCH_KEY: "b" },
      parentVariables: { PARENT_KEY: "p" },
      override: true,
      availability: RUNS_ONLY,
    });

    expect(response.status).toBe(200);
    expect(await stored(branch.id, "BRANCH_KEY")).toEqual(RUNS_ONLY);
    expect(await stored(preview.id, "PARENT_KEY")).toEqual(RUNS_ONLY);
  });
});

describe("a Development value", () => {
  const DEVELOPMENT_ERROR =
    "Development has no builds, so a value there must be available in runs.";

  it("is refused as builds only on create, update and import, and nothing is written", async () => {
    const { dev, api, stored, availabilityOf } = await setup();
    await api.create(dev, { name: "LOCAL", value: "l", availability: RUNS_ONLY });

    const created = await api.create(dev, {
      name: "BUILD_ONLY",
      value: "b",
      availability: BUILDS_ONLY,
    });
    const updated = await api.update(dev, "LOCAL", { value: "m", availability: BUILDS_ONLY });
    const imported = await api.import(dev, {
      variables: { IMPORTED: "i", LOCAL: "n" },
      override: true,
      availability: BUILDS_ONLY,
    });

    for (const response of [created, updated, imported]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: DEVELOPMENT_ERROR });
    }
    expect(await availabilityOf(dev, "BUILD_ONLY")).toBeUndefined();
    expect(await availabilityOf(dev, "IMPORTED")).toBeUndefined();
    expect(await stored(dev.id, "LOCAL")).toEqual(RUNS_ONLY);
    expect((await api.retrieve(dev, "LOCAL")) as unknown).toMatchObject({ value: "l" });
  });

  it("accepts runs only and runs and builds", async () => {
    const { dev, api, stored } = await setup();

    expect((await api.create(dev, { name: "A", value: "a", availability: RUNS_ONLY })).status).toBe(
      200
    );
    expect((await api.update(dev, "A", { value: "b", availability: RUNS_AND_BUILDS })).status).toBe(
      200
    );
    expect(await stored(dev.id, "A")).toEqual(RUNS_AND_BUILDS);
  });
});

describe("reads", () => {
  it("list and retrieve report each value's setting", async () => {
    const { prod, api } = await setup();
    await api.create(prod, { name: "BOTH", value: "b" });
    await api.create(prod, { name: "RUNS", value: "r", availability: RUNS_ONLY });
    await api.create(prod, {
      name: "BUILDS",
      value: "x",
      isSecret: true,
      availability: BUILDS_ONLY,
    });

    const listed = Object.fromEntries(
      (await api.list(prod)).map((variable) => [variable.name, variable.availability])
    );

    expect(listed).toEqual({ BOTH: RUNS_AND_BUILDS, RUNS: RUNS_ONLY, BUILDS: BUILDS_ONLY });
    expect((await api.retrieve(prod, "RUNS")).availability).toEqual(RUNS_ONLY);
    expect((await api.retrieve(prod, "BUILDS")).availability).toEqual(BUILDS_ONLY);
  });

  it("reports a value in Secret Proxy as available in runs only", async () => {
    const { prod, api, moveToVault, availabilityOf } = await setup();
    await api.create(prod, { name: "PROXIED", value: "p", availability: BUILDS_ONLY });
    await moveToVault(prod.id, "PROXIED");

    expect(await availabilityOf(prod, "PROXIED")).toEqual(RUNS_ONLY);
    expect((await api.retrieve(prod, "PROXIED")).availability).toEqual(RUNS_ONLY);
  });

  it("reports a Development value as never available in builds", async () => {
    const { dev, api, stored, availabilityOf } = await setup();
    await api.create(dev, { name: "LOCAL", value: "l", availability: RUNS_AND_BUILDS });

    expect(await stored(dev.id, "LOCAL")).toEqual(RUNS_AND_BUILDS);
    expect(await availabilityOf(dev, "LOCAL")).toEqual(RUNS_ONLY);
  });

  it("reports a branch's inherited value with its parent's setting and its own value with its own", async () => {
    const { branch, api, availabilityOf } = await setup();
    expect(
      (
        await api.import(branch, {
          variables: {},
          parentVariables: { INHERITED: "p", OVERRIDDEN: "p" },
          override: true,
          availability: RUNS_ONLY,
        })
      ).status
    ).toBe(200);
    await api.create(branch, { name: "OVERRIDDEN", value: "b", availability: BUILDS_ONLY });

    expect(await availabilityOf(branch, "INHERITED")).toEqual(RUNS_ONLY);
    expect(await availabilityOf(branch, "OVERRIDDEN")).toEqual(BUILDS_ONLY);
  });
});

describe("a key that can only read build variables", () => {
  const DEPLOY_ONLY = [
    "read:deployments",
    "write:deployments",
    "read:buildEnvVars",
    "write:envvars",
  ];
  const BUILD_WRITES_ONLY = ["read:buildEnvVars", "write:buildEnvVars"];

  // Catches: a build flipping a variable it may not read to builds, then reading it.
  it.each([
    ["write:envvars", DEPLOY_ONLY],
    ["write:buildEnvVars", BUILD_WRITES_ONLY],
  ])(
    "with %s is refused when it sends the field on create, update or import, and writes nothing",
    async (_, scopes) => {
      const { prod, api, stored, prodWithScopes } = await setup();
      await api.create(prod, { name: "HIDDEN", value: "secret", availability: RUNS_ONLY });
      const build = await prodWithScopes(scopes);

      const responses = [
        await api.create(build, { name: "HIDDEN", value: "x", availability: RUNS_AND_BUILDS }),
        await api.update(build, "HIDDEN", { value: "x", availability: RUNS_AND_BUILDS }),
        await api.import(build, {
          variables: { HIDDEN: "x", FRESH: "f" },
          override: true,
          availability: RUNS_AND_BUILDS,
        }),
      ];

      for (const response of responses) {
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({
          error:
            "A key that can only read build variables cannot set where a variable is available.",
        });
      }
      expect(await stored(prod.id, "HIDDEN")).toEqual(RUNS_ONLY);
      expect(await database.prisma.environmentVariable.count({ where: { key: "FRESH" } })).toBe(0);
    }
  );

  it("writes without the field, and new names get the default", async () => {
    const { prod, api, stored, prodWithScopes } = await setup();
    const build = await prodWithScopes(DEPLOY_ONLY);

    expect((await api.create(build, { name: "CREATED", value: "c" })).status).toBe(200);
    expect((await api.import(build, { variables: { IMPORTED: "i" } })).status).toBe(200);
    expect((await api.update(build, "CREATED", { value: "c2" })).status).toBe(200);

    expect(await stored(prod.id, "CREATED")).toEqual(RUNS_AND_BUILDS);
    expect(await stored(prod.id, "IMPORTED")).toEqual(RUNS_AND_BUILDS);
  });

  it("does not affect a key that can read variables", async () => {
    const { prod, api, stored, prodWithScopes } = await setup();
    const key = await prodWithScopes(["read:envvars", "write:envvars", "read:buildEnvVars"]);

    const response = await api.create(key, { name: "SET", value: "s", availability: BUILDS_ONLY });

    expect(response.status).toBe(200);
    expect(await stored(prod.id, "SET")).toEqual(BUILDS_ONLY);
  });
});
