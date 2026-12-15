import { afterEach, describe, expect, vi } from "vitest";
import type * as PlatformModule from "~/services/platform.v3.server";

// Points the global client at the fixture's database; nothing else is replaced.
const db = vi.hoisted(() => ({ client: null as any }));

vi.mock("~/db.server", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get prisma() {
    return db.client;
  },
  get $replica() {
    return db.client;
  },
}));

const platform = vi.hoisted(() => ({
  limitFailure: null as Error | null,
}));

vi.mock("~/services/platform.v3.server", async (importOriginal) => {
  const actual = await importOriginal<typeof PlatformModule>();
  return {
    ...actual,
    getDefaultEnvironmentConcurrencyLimit: (
      ...args: Parameters<typeof actual.getDefaultEnvironmentConcurrencyLimit>
    ) => {
      if (platform.limitFailure) throw platform.limitFailure;
      return actual.getDefaultEnvironmentConcurrencyLimit(...args);
    },
  };
});

import { postgresTest } from "@internal/testcontainers";
import { createProject } from "~/models/project.server";
import { hashApiKey } from "~/utils/apiKeys";
import {
  createTestOrgProjectWithMember,
  createTestUser,
} from "./fixtures/environmentVariablesFixtures";
import { installAuditLogPlugin, uninstallAuditLogPlugin } from "./helpers/auditLogPlugin";

vi.setConfig({ testTimeout: 60_000 });

afterEach(() => {
  uninstallAuditLogPlugin();
  platform.limitFailure = null;
});

describe("project creation failure", () => {
  postgresTest("leaves no project behind when an environment fails", async ({ prisma }) => {
    db.client = prisma;
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const projectsBefore = await prisma.project.count({
      where: { organizationId: organization.id },
    });
    const failure = new Error("Error getting current plan");
    platform.limitFailure = failure;

    await expect(
      createProject({
        organizationSlug: organization.slug,
        name: "Doomed",
        userId: user.id,
        version: "v2",
      })
    ).rejects.toBe(failure);

    expect(await prisma.project.count({ where: { organizationId: organization.id } })).toBe(
      projectsBefore
    );
    expect(await prisma.project.count({ where: { name: "Doomed" } })).toBe(0);
    expect(await prisma.runtimeEnvironment.count({ where: { project: { name: "Doomed" } } })).toBe(
      0
    );
  });

  postgresTest("creates the project with its environments on success", async ({ prisma }) => {
    db.client = prisma;
    const { organization, user } = await createTestOrgProjectWithMember(prisma);

    const project = await createProject({
      organizationSlug: organization.slug,
      name: "Healthy",
      userId: user.id,
      version: "v2",
    });

    const types = (
      await prisma.runtimeEnvironment.findMany({
        where: { projectId: project.id },
        select: { type: true },
      })
    ).map((environment) => environment.type);
    expect(types).toEqual(expect.arrayContaining(["PRODUCTION", "DEVELOPMENT"]));
  });
});

describe("project creation fingerprints", () => {
  // Catches: the root keys of a new project's environments being saved with no creator.
  postgresTest(
    "saves every new environment's root key with the user who created the project",
    async ({ prisma }) => {
      db.client = prisma;
      const { organization, user: creator } = await createTestOrgProjectWithMember(prisma);
      const otherMember = await createTestUser(prisma);
      await prisma.orgMember.create({
        data: { organizationId: organization.id, userId: otherMember.id, role: "MEMBER" },
      });
      const { saved } = installAuditLogPlugin();

      const project = await createProject({
        organizationSlug: organization.slug,
        name: "Fingerprinted",
        userId: creator.id,
        version: "v2",
      });

      const environments = await prisma.runtimeEnvironment.findMany({
        where: { projectId: project.id },
        select: { apiKey: true, type: true },
      });
      expect(environments.filter((environment) => environment.type === "DEVELOPMENT")).toHaveLength(
        2
      );
      expect(saved.map((fingerprint) => fingerprint.hash).sort()).toEqual(
        environments.map((environment) => hashApiKey(environment.apiKey)).sort()
      );
      for (const fingerprint of saved) {
        expect(fingerprint).toMatchObject({
          kind: "root_api_key",
          projectId: project.id,
          createdBy: { type: "user", id: creator.id },
        });
      }
    }
  );
});
