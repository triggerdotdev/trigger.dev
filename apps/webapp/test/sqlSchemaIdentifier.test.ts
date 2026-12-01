import { createStandalonePostgresContainer } from "@internal/testcontainers";
import { PrismaClient } from "@trigger.dev/database";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type * as Database from "~/db.server";

let database: typeof Database | undefined;
let client: PrismaClient;
let container: Awaited<ReturnType<typeof createStandalonePostgresContainer>>;

beforeAll(async () => {
  container = await createStandalonePostgresContainer();
  client = new PrismaClient({ datasourceUrl: container.url });
  vi.stubEnv("MAGIC_LINK_SECRET", "sql-schema-identifier-test");
  vi.stubEnv("ENCRYPTION_KEY", "test-encryption-key-for-e2e!!!!!");
  vi.stubEnv("DEPLOY_REGISTRY_HOST", "registry.example.com");
  vi.stubEnv("CLICKHOUSE_URL", "http://localhost:19123");
}, 120_000);

afterEach(async () => {
  // Prisma cannot connect when the schema name has a double quote, so its disconnect may throw.
  await database?.$replica.$disconnect().catch(() => undefined);
  await database?.prisma.$disconnect().catch(() => undefined);
  database = undefined;
});

afterAll(async () => {
  await client?.$disconnect();
  await container?.container.stop();
  vi.unstubAllEnvs();
});

function urlWithSchema(schema: string | undefined, databaseName?: string) {
  const url = new URL(container.url);
  if (databaseName !== undefined) url.pathname = `/${databaseName}`;
  if (schema !== undefined) url.searchParams.set("schema", schema);
  return url.href;
}

async function importDbServer(schema: string | undefined, controlPlaneUrl?: string) {
  vi.stubEnv("DATABASE_URL", urlWithSchema(schema));
  vi.stubEnv("DIRECT_URL", urlWithSchema(schema));
  vi.stubEnv("CONTROL_PLANE_DATABASE_URL", controlPlaneUrl);
  delete (globalThis as { __trigger_singletons?: unknown }).__trigger_singletons;
  vi.resetModules();
  database = await import("~/db.server");
  return database;
}

describe("sqlDatabaseSchema", () => {
  it.each([
    { schema: "Tenant-Data", quoted: `"Tenant-Data"` },
    { schema: 'Tenant-"Quoted', quoted: `"Tenant-""Quoted"` },
    { schema: undefined, quoted: `"public"` },
  ])(
    "reaches the table in schema $quoted",
    async ({ schema, quoted }) => {
      await client.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS ${quoted}`);
      await client.$executeRawUnsafe(`CREATE TABLE ${quoted}."Thing" ("id" text)`);
      await client.$executeRawUnsafe(`INSERT INTO ${quoted}."Thing" VALUES ('${quoted}')`);

      const { sqlDatabaseSchema } = await importDbServer(schema);
      const rows = await client.$queryRaw<
        { id: string }[]
      >`SELECT "id" FROM ${sqlDatabaseSchema}."Thing"`;

      expect(rows).toEqual([{ id: quoted }]);
    },
    60_000
  );

  it("names the control-plane schema on the control-plane client", async () => {
    await client.$executeRawUnsafe(`CREATE DATABASE control_plane`);
    const controlPlaneUrl = urlWithSchema("Control-Plane", "control_plane");
    const controlPlane = new PrismaClient({ datasourceUrl: controlPlaneUrl });
    try {
      await controlPlane.$executeRawUnsafe(`CREATE SCHEMA "Control-Plane"`);
      await controlPlane.$executeRawUnsafe(`CREATE TABLE "Control-Plane"."Thing" ("id" text)`);
      await controlPlane.$executeRawUnsafe(`INSERT INTO "Control-Plane"."Thing" VALUES ('cp')`);
    } finally {
      await controlPlane.$disconnect();
    }

    const { prisma, sqlDatabaseSchema } = await importDbServer("Other", controlPlaneUrl);
    const rows = await prisma.$queryRaw<
      { id: string }[]
    >`SELECT "id" FROM ${sqlDatabaseSchema}."Thing"`;

    expect(rows).toEqual([{ id: "cp" }]);
  }, 60_000);
});
