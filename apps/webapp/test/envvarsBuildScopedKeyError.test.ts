import { createStandalonePostgresContainer } from "@internal/testcontainers";
import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Database from "~/db.server";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

let container: Awaited<ReturnType<typeof createStandalonePostgresContainer>>;
let database: typeof Database;

beforeAll(async () => {
  container = await createStandalonePostgresContainer();
  vi.stubEnv("DATABASE_URL", container.url);
  vi.stubEnv("DIRECT_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_URL", container.url);
  vi.stubEnv("DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("CONTROL_PLANE_DATABASE_READ_REPLICA_URL", container.url);
  vi.stubEnv("RBAC_FORCE_FALLBACK", "1");

  database = await import("~/db.server");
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
  const keyWith = async (scopes: string[], revokedAt?: Date) => {
    const key = `tr_prod_sk_${randomBytes(12).toString("hex")}`;
    await prisma.apiKey.create({
      data: {
        revokedAt,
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
  const list = async (key: string) => {
    const route = await import("~/routes/api.v1.projects.$projectRef.envvars");
    const response = await route.loader({
      request: new Request("https://api.example.com/envvars", {
        headers: { Authorization: `Bearer ${key}` },
      }),
      params: { projectRef: project.externalRef },
      context: {},
    });
    return { status: response.status, body: await response.json() };
  };
  return { keyWith, list };
}

const deployWithNewerCli = {
  error:
    "This API key can only read build variables. To deploy with it, use trigger.dev CLI v4.10.0 or later.",
};

describe("GET /api/v1/projects/:projectRef/envvars error text", () => {
  // Catches: an older CLI deploying with a build-scoped key seeing a bare "Unauthorized".
  it("tells a build-scoped key to upgrade the CLI", async () => {
    const { keyWith, list } = await setup();

    await expect(
      list(
        await keyWith([
          "read:deployments",
          "write:deployments",
          "read:buildEnvVars",
          "write:envvars",
          "write:branches",
        ])
      )
    ).resolves.toEqual({ status: 403, body: deployWithNewerCli });
  });

  // Catches: CLI advice for a build-scoped key that cannot deploy with any CLI.
  it("leaves out the CLI advice for a build-scoped key that cannot deploy", async () => {
    const { keyWith, list } = await setup();

    await expect(list(await keyWith(["read:buildEnvVars"]))).resolves.toEqual({
      status: 403,
      body: { error: "This API key can only read build variables." },
    });
  });

  // Catches: the upgrade text reaching keys that cannot read build variables either.
  it("keeps the existing errors for other keys", async () => {
    const { keyWith, list } = await setup();

    await expect(list(await keyWith(["read:runs", "write:envvars"]))).resolves.toEqual({
      status: 403,
      body: { error: "Unauthorized" },
    });
    await expect(list(`tr_prod_sk_${randomBytes(12).toString("hex")}`)).resolves.toEqual({
      status: 401,
      body: { error: "Invalid API key" },
    });
    await expect(list(await keyWith(["read:buildEnvVars"], new Date()))).resolves.toEqual({
      status: 401,
      body: { error: "Invalid API key" },
    });
    await expect(list(await keyWith(["read:envvars"]))).resolves.toMatchObject({
      status: 200,
      body: { variables: expect.any(Object) },
    });
  });
});
