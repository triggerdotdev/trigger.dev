import { createStandalonePostgresContainer } from "@internal/testcontainers";
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Database from "~/db.server";
import type * as Repository from "~/v3/environmentVariables/environmentVariablesRepository.server";
import {
  createEnvironmentVariable,
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

let container: Awaited<ReturnType<typeof createStandalonePostgresContainer>>;
let database: typeof Database;
let repositoryModule: typeof Repository;

beforeAll(async () => {
  container = await createStandalonePostgresContainer();
  vi.stubEnv("DATABASE_URL", container.url);
  vi.stubEnv("DIRECT_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_URL", container.url);
  vi.stubEnv("DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("RBAC_FORCE_FALLBACK", "1");

  database = await import("~/db.server");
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
  const prod = await createRuntimeEnvironment(prisma, {
    projectId: project.id,
    organizationId: organization.id,
    type: "PRODUCTION",
    slug: "prod",
  });
  const repository = new repositoryModule.EnvironmentVariablesRepository(prisma, database.$replica);
  await createEnvironmentVariable(repository, project.id, {
    environmentId: prod.id,
    key: "DATABASE_URL",
    value: "postgres://build-scope-host",
    userId: user.id,
  });
  const keyWith = async (scopes: string[]) => {
    const key = `tr_prod_sk_${randomBytes(12).toString("hex")}`;
    await prisma.apiKey.create({
      data: {
        name: scopes.join(" "),
        keyHash: createHash("sha256").update(key).digest("hex"),
        lastFour: key.slice(-4),
        runtimeEnvironmentId: prod.id,
        createdByUserId: user.id,
        scopes,
      },
    });
    return key;
  };
  return { project, keyWith };
}

async function status(response: Promise<Response>): Promise<number> {
  try {
    return (await response).status;
  } catch (thrown) {
    if (thrown instanceof Response) return thrown.status;
    throw thrown;
  }
}

describe("read:buildEnvVars on the env var API", () => {
  const deployOnlyFromCutoff = [
    "read:deployments",
    "write:deployments",
    "read:buildEnvVars",
    "write:buildEnvVars",
    "write:branches",
  ];

  // Catches: a build-scoped key reading every variable through a route that needs read:envvars.
  it("is refused on every route that needs read:envvars", async () => {
    const { project, keyWith } = await setup();
    const list = await import("~/routes/api.v1.projects.$projectRef.envvars");
    const listInEnvironment = await import("~/routes/api.v1.projects.$projectRef.envvars.$slug");
    const item = await import("~/routes/api.v1.projects.$projectRef.envvars.$slug.$name");

    const reads = (key: string) => {
      const request = () =>
        new Request("https://api.example.com/envvars", {
          headers: { Authorization: `Bearer ${key}` },
        });
      const params = { projectRef: project.externalRef, slug: "prod" };
      return Promise.all([
        status(list.loader({ request: request(), params, context: {} })),
        status(listInEnvironment.loader({ request: request(), params, context: {} })),
        status(
          item.loader({
            request: request(),
            params: { ...params, name: "DATABASE_URL" },
            context: {},
          })
        ),
      ]);
    };

    await expect(reads(await keyWith(["read:buildEnvVars"]))).resolves.toEqual([403, 403, 403]);
    await expect(reads(await keyWith(deployOnlyFromCutoff))).resolves.toEqual([403, 403, 403]);
    await expect(reads(await keyWith(["read:envvars"]))).resolves.toEqual([200, 200, 200]);
  });

  // Catches: a Deploy only key from the cutoff losing the variable sync its builds do.
  it("still lets a Deploy only key from the cutoff import variables", async () => {
    const { project, keyWith } = await setup();
    const upload = await import("~/routes/api.v1.projects.$projectRef.envvars.$slug.import");

    const imported = await upload.action({
      request: new Request("https://api.example.com/envvars/import", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await keyWith(deployOnlyFromCutoff)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ variables: { SYNCED_BY_BUILD: "value" } }),
      }),
      params: { projectRef: project.externalRef, slug: "prod" },
      context: {},
    });
    expect(imported.status).toBe(200);
  });
});
