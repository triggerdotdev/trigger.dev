import type { PrismaClient } from "@trigger.dev/database";
import { postgresTest } from "@internal/testcontainers";
import { describe, expect, it, vi } from "vitest";
import type * as DbServerModule from "~/db.server";
import { createReloadingRegistry } from "~/utils/reloadingRegistry.server";
import type { FeatureFlagCatalog } from "~/v3/featureFlags";
import { flags } from "~/v3/featureFlags.server";
import { remoteMcpOpen, userHasRemoteMcp } from "~/v3/canUseRemoteMcp.server";
import { createTestOrgProjectWithMember } from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const db = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));

vi.mock("~/db.server", async (importOriginal) => {
  const actual = await importOriginal<typeof DbServerModule>();
  const client = new Proxy(
    {},
    {
      get(_target, prop) {
        const value = (db.client as any)[prop];
        return typeof value === "function" ? value.bind(db.client) : value;
      },
    }
  );
  return { ...actual, prisma: client, $replica: client };
});

function registryOn(load: () => Promise<Partial<FeatureFlagCatalog>>) {
  return createReloadingRegistry<Partial<FeatureFlagCatalog>>({
    name: "test-remote-mcp-open",
    intervalMs: 10_000,
    autoStart: false,
    load,
  });
}

async function openWith(prisma: PrismaClient, globalFlags: Record<string, boolean>) {
  db.client = prisma;
  for (const [key, value] of Object.entries(globalFlags)) {
    await prisma.featureFlag.create({ data: { key, value } });
  }
  const registry = registryOn(() => flags());
  await registry.reload();
  return remoteMcpOpen(registry);
}

describe("remoteMcpOpen", () => {
  postgresTest("is closed when no global flag is set", async ({ prisma }) => {
    expect(await openWith(prisma, {})).toBe(false);
  });

  postgresTest("opens on the global hasRemoteMcp flag", async ({ prisma }) => {
    expect(await openWith(prisma, { hasRemoteMcp: true })).toBe(true);
  });

  postgresTest("opens on the global hasRemoteMcpEndpoints flag", async ({ prisma }) => {
    expect(await openWith(prisma, { hasRemoteMcpEndpoints: true })).toBe(true);
  });

  postgresTest("ignores an organization's hasRemoteMcpEndpoints", async ({ prisma }) => {
    const { organization } = await createTestOrgProjectWithMember(prisma);
    await prisma.organization.update({
      where: { id: organization.id },
      data: { featureFlags: { hasRemoteMcpEndpoints: true, hasRemoteMcp: true } },
    });
    expect(await openWith(prisma, {})).toBe(false);
  });

  it("is closed before the global flags have loaded", () => {
    const registry = registryOn(async () => ({ hasRemoteMcp: true }));
    expect(remoteMcpOpen(registry)).toBe(false);
  });

  it("is closed when loading the global flags fails", async () => {
    const registry = registryOn(async () => {
      throw new Error("database unavailable");
    });
    await expect(registry.reload()).rejects.toThrow("database unavailable");
    expect(remoteMcpOpen(registry)).toBe(false);
  });
});

describe("userHasRemoteMcp", () => {
  const cases = [
    {
      name: "member of an organization with the override on",
      flags: { hasRemoteMcp: true },
      expected: true,
    },
    {
      name: "not a member of that organization",
      flags: { hasRemoteMcp: true },
      member: false,
      expected: false,
    },
    {
      name: "that organization is deleted",
      flags: { hasRemoteMcp: true },
      deleted: true,
      expected: false,
    },
    {
      name: "global on, organization override off",
      flags: { hasRemoteMcp: false },
      global: true,
      expected: false,
    },
    { name: "global on, no organization override", flags: {}, global: true, expected: true },
  ];

  for (const c of cases) {
    postgresTest(c.name, async ({ prisma }) => {
      const { user, organization } = await createTestOrgProjectWithMember(prisma);
      await prisma.organization.update({
        where: { id: organization.id },
        data: { featureFlags: c.flags, deletedAt: c.deleted ? new Date() : null },
      });
      if (c.member === false) {
        await prisma.orgMember.deleteMany({ where: { organizationId: organization.id } });
      }
      if (c.global !== undefined) {
        await prisma.featureFlag.create({ data: { key: "hasRemoteMcp", value: c.global } });
      }
      expect(await userHasRemoteMcp(user.id, prisma)).toBe(c.expected);
    });
  }
});
