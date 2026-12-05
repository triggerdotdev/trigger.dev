import { containerTest } from "@internal/testcontainers";
import { describe, expect, vi } from "vitest";
import { recordQuarantinedRootKeyUse } from "~/services/quarantinedApiKey.server";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

// The test passes its own client; the app's needs the full server env.
vi.mock("~/db.server", () => ({ prisma: {} }));

describe("a quarantined previous root key's last use", () => {
  // Catches: an owner unable to tell whether anything still uses the leaked key before revoking
  // it, and a write on every request with it.
  containerTest("is recorded, at most once a minute", async ({ prisma }) => {
    const { organization, project } = await createTestOrgProjectWithMember(prisma);
    const environment = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type: "PRODUCTION",
    });
    const previous = await prisma.revokedApiKey.create({
      data: {
        apiKey: environment.apiKey,
        runtimeEnvironmentId: environment.id,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        quarantinedAt: new Date(),
      },
    });
    const lastUsedAt = async () =>
      (await prisma.revokedApiKey.findUniqueOrThrow({ where: { id: previous.id } })).lastUsedAt;

    await recordQuarantinedRootKeyUse(previous.id, prisma);
    const first = await lastUsedAt();
    expect(first).not.toBeNull();

    await recordQuarantinedRootKeyUse(previous.id, prisma);
    expect(await lastUsedAt()).toEqual(first);

    const twoMinutesAgo = new Date(Date.now() - 120_000);
    await prisma.revokedApiKey.update({
      where: { id: previous.id },
      data: { lastUsedAt: twoMinutesAgo },
    });
    await recordQuarantinedRootKeyUse(previous.id, prisma);
    expect((await lastUsedAt())!.getTime()).toBeGreaterThan(twoMinutesAgo.getTime());
  });
});
