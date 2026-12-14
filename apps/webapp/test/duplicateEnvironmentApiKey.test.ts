import { containerTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import rbacPlugin from "@trigger.dev/rbac";
import { expect, vi } from "vitest";
import { createEnvironmentApiKey, duplicateEnvironmentApiKey } from "~/models/api-key.server";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const DAY_MS = 24 * 60 * 60 * 1000;

type PolicyInput = {
  presetId: string;
  taskIdentifiers?: string[];
  capabilities?: Record<string, string>;
};

// Stands in for the access plugin: custom keys get one scope per capability and task.
function customPolicyController() {
  return {
    prepareApiKeyPolicy: vi.fn(async ({ presetId, taskIdentifiers, capabilities }: PolicyInput) => {
      if (presetId !== "CUSTOM") {
        return { ok: false as const, error: "This preset was deleted" };
      }
      return {
        ok: true as const,
        policy: {
          presetId: "CUSTOM",
          scopes: [
            ...Object.entries(capabilities ?? {}).map(([area, level]) => `${level}:${area}`),
            ...(taskIdentifiers ?? []).map((task) => `trigger:tasks:${task}`),
          ],
        },
      };
    }),
    describeApiKeyPolicy: vi.fn(async ({ scopes }: { scopes: string[] }) => {
      const tasks = scopes.filter((scope) => scope.startsWith("trigger:tasks:"));
      return {
        capabilities: Object.fromEntries(
          scopes
            .filter((scope) => !tasks.includes(scope))
            .map((scope) => scope.split(":").reverse() as [string, string])
        ),
        taskIdentifiers: tasks.map((scope) => scope.slice("trigger:tasks:".length)),
      };
    }),
  };
}

async function setup(prisma: PrismaClient, type: "PRODUCTION" | "PREVIEW" = "PRODUCTION") {
  const { project, user } = await createTestOrgProjectWithMember(prisma);
  const environment = await createRuntimeEnvironment(prisma, {
    projectId: project.id,
    organizationId: project.organizationId,
    type,
    slug: uniqueId("env"),
  });
  await prisma.taskIdentifier.create({
    data: { runtimeEnvironmentId: environment.id, projectId: project.id, slug: "send-email" },
  });
  return { user, environment };
}

containerTest(
  "duplicates a custom key's access, tasks, note, IP ranges and lifetime under a new secret",
  async ({ prisma }) => {
    const { user, environment } = await setup(prisma);
    const controller = customPolicyController();
    const source = await createEnvironmentApiKey(
      {
        environmentId: environment.id,
        taskEnvironmentId: environment.id,
        userId: user.id,
        name: "Stripe webhooks",
        description: "Rotates quarterly",
        expiresAt: new Date(Date.now() + 30 * DAY_MS),
        presetId: "CUSTOM",
        capabilities: { runs: "read" },
        taskIdentifiers: ["send-email"],
        allowedIpRanges: ["203.0.113.0/24"],
      },
      { prismaClient: prisma, rbacController: controller }
    );
    // Halfway through its life: the copy gets the full 30 days again, not the 15 that are left.
    await prisma.apiKey.update({
      where: { id: source.apiKey.id },
      data: {
        createdAt: new Date(Date.now() - 15 * DAY_MS),
        expiresAt: new Date(Date.now() + 15 * DAY_MS),
      },
    });

    const copy = await duplicateEnvironmentApiKey(
      {
        environmentId: environment.id,
        userId: user.id,
        apiKeyId: source.apiKey.id,
      },
      { prismaClient: prisma, rbacController: controller }
    );

    expect(copy.plaintext).not.toBe(source.plaintext);
    expect(copy.apiKey.id).not.toBe(source.apiKey.id);
    expect(copy.apiKey.keyHash).not.toBe(source.apiKey.keyHash);
    expect(copy.apiKey).toMatchObject({
      name: "Stripe webhooks (copy)",
      description: "Rotates quarterly",
      presetId: "CUSTOM",
      scopes: source.apiKey.scopes,
      allowedIpRanges: source.apiKey.allowedIpRanges,
      createdByUserId: user.id,
      revokedAt: null,
    });
    const lifetimeDays = (copy.apiKey.expiresAt!.getTime() - Date.now()) / DAY_MS;
    expect(lifetimeDays).toBeGreaterThan(30);
    expect(lifetimeDays).toBeLessThanOrEqual(31);
    expect(copy.apiKey.expiresAt!.getTime() % DAY_MS).toBe(0);
  }
);

containerTest("duplicates a full-access key that never expires", async ({ prisma }) => {
  const { user, environment } = await setup(prisma);
  const fallback = rbacPlugin.create({ primary: prisma, replica: prisma }, { forceFallback: true });
  const options = { prismaClient: prisma, rbacController: fallback };
  const source = await createEnvironmentApiKey(
    {
      environmentId: environment.id,
      taskEnvironmentId: environment.id,
      userId: user.id,
      name: "n".repeat(64),
      presetId: "FULL_ACCESS",
    },
    options
  );

  const copy = await duplicateEnvironmentApiKey(
    {
      environmentId: environment.id,
      userId: user.id,
      apiKeyId: source.apiKey.id,
    },
    options
  );

  expect(copy.apiKey).toMatchObject({
    name: `${"n".repeat(57)} (copy)`,
    presetId: null,
    scopes: ["admin"],
    expiresAt: null,
    allowedIpRanges: [],
  });
});

containerTest(
  "refuses to duplicate a key whose access can't be granted to a new key",
  async ({ prisma }) => {
    const { user, environment } = await setup(prisma);
    const controller = customPolicyController();
    const source = await createEnvironmentApiKey(
      {
        environmentId: environment.id,
        taskEnvironmentId: environment.id,
        userId: user.id,
        name: "Legacy",
        presetId: "CUSTOM",
        capabilities: { runs: "read" },
      },
      { prismaClient: prisma, rbacController: controller }
    );
    // The stored key holds a scope that new keys are no longer given.
    await prisma.apiKey.update({
      where: { id: source.apiKey.id },
      data: { scopes: ["read:runs", "write:retired-area"] },
    });
    controller.describeApiKeyPolicy.mockResolvedValueOnce({
      capabilities: { runs: "read" },
      taskIdentifiers: [],
    });

    await expect(
      duplicateEnvironmentApiKey(
        {
          environmentId: environment.id,
          userId: user.id,
          apiKeyId: source.apiKey.id,
        },
        { prismaClient: prisma, rbacController: controller }
      )
    ).rejects.toThrow("can't be copied");

    await expect(
      prisma.apiKey.count({ where: { runtimeEnvironmentId: environment.id } })
    ).resolves.toBe(1);
  }
);

containerTest(
  "refuses to duplicate a revoked key or another environment's key",
  async ({ prisma }) => {
    const { user, environment } = await setup(prisma);
    const other = await setup(prisma);
    const fallback = rbacPlugin.create(
      { primary: prisma, replica: prisma },
      { forceFallback: true }
    );
    const options = { prismaClient: prisma, rbacController: fallback };
    const create = (target: typeof other) =>
      createEnvironmentApiKey(
        {
          environmentId: target.environment.id,
          taskEnvironmentId: target.environment.id,
          userId: target.user.id,
          name: "Backend",
          presetId: "FULL_ACCESS",
        },
        options
      );
    const revoked = await create({ user, environment });
    await prisma.apiKey.update({
      where: { id: revoked.apiKey.id },
      data: { revokedAt: new Date() },
    });
    const foreign = await create(other);
    const duplicate = (apiKeyId: string) =>
      duplicateEnvironmentApiKey(
        {
          environmentId: environment.id,
          userId: user.id,
          apiKeyId,
        },
        options
      );

    // Catches: a page loaded while the key still worked handing out its full access afterwards.
    const expired = await create({ user, environment });
    await prisma.apiKey.update({
      where: { id: expired.apiKey.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const quarantined = await create({ user, environment });
    await prisma.apiKey.update({
      where: { id: quarantined.apiKey.id },
      data: { quarantinedAt: new Date(), quarantineExpiresAt: new Date(Date.now() + DAY_MS) },
    });

    await expect(duplicate(revoked.apiKey.id)).rejects.toThrow("revoked");
    await expect(duplicate(expired.apiKey.id)).rejects.toThrow("expired");
    await expect(duplicate(quarantined.apiKey.id)).rejects.toThrow("quarantined");
    await expect(duplicate(foreign.apiKey.id)).rejects.toThrow("no longer exists");
    await expect(prisma.apiKey.count()).resolves.toBe(4);
  }
);

containerTest(
  "duplicates a preview key from a branch that doesn't have its task",
  async ({ prisma }) => {
    const { user, environment: parent } = await setup(prisma, "PREVIEW");
    await prisma.taskIdentifier.deleteMany({ where: { runtimeEnvironmentId: parent.id } });
    const branch = async () => {
      const created = await createRuntimeEnvironment(prisma, {
        projectId: parent.projectId,
        organizationId: parent.organizationId,
        type: "PREVIEW",
      });
      return prisma.runtimeEnvironment.update({
        where: { id: created.id },
        data: { parentEnvironmentId: parent.id },
      });
    };
    const withTask = await branch();
    // A sibling branch without the task, like the one the page may be showing.
    await branch();
    await prisma.taskIdentifier.create({
      data: { runtimeEnvironmentId: withTask.id, projectId: parent.projectId, slug: "send-email" },
    });
    const controller = customPolicyController();
    const source = await createEnvironmentApiKey(
      {
        environmentId: parent.id,
        taskEnvironmentId: withTask.id,
        userId: user.id,
        name: "Preview deploys",
        presetId: "CUSTOM",
        capabilities: { runs: "read" },
        taskIdentifiers: ["send-email"],
      },
      { prismaClient: prisma, rbacController: controller }
    );

    const copy = await duplicateEnvironmentApiKey(
      {
        environmentId: parent.id,
        userId: user.id,
        apiKeyId: source.apiKey.id,
      },
      { prismaClient: prisma, rbacController: controller }
    );

    expect(copy.apiKey.scopes).toEqual(source.apiKey.scopes);
  }
);
