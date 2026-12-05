import { containerTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { describe, expect, vi } from "vitest";
import { respondToCompromisedRootApiKey } from "~/models/compromisedApiKey.server";
import { hashApiKey } from "~/utils/apiKeys";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const noAudit = { record: () => {} };

async function waitForBlockedQuery(prisma: PrismaClient) {
  for (let i = 0; i < 100; i++) {
    const [{ n }] = await prisma.$queryRaw<
      Array<{ n: number }>
    >`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`;
    if (n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("The containment never waited on the row lock");
}

describe("a leaked root key in its rotation grace period", () => {
  // Catches: a containment that read the row before "Revoke now" and wrote its old deadline back,
  // letting the revoked key trigger again.
  containerTest("stays revoked when its owner revokes it mid-containment", async ({ prisma }) => {
    const { organization, project } = await createTestOrgProjectWithMember(prisma);
    const environment = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type: "PRODUCTION",
    });
    const leakedKey = environment.apiKey;
    const rotated = await prisma.revokedApiKey.create({
      data: {
        apiKey: leakedKey,
        runtimeEnvironmentId: environment.id,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
    });
    await prisma.runtimeEnvironment.update({
      where: { id: environment.id },
      data: { apiKey: `tr_prod_replacement_${Date.now()}` },
    });

    // "Revoke now" holds the row while the containment starts.
    const revokedAt = new Date(Date.now() - 1000);
    let containment: ReturnType<typeof respondToCompromisedRootApiKey> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.revokedApiKey.update({ where: { id: rotated.id }, data: { expiresAt: revokedAt } });
      containment = respondToCompromisedRootApiKey(
        { environmentId: environment.id, apiKeySha256: hashApiKey(leakedKey) },
        { prismaClient: prisma, auditLogs: noAudit }
      );
      await waitForBlockedQuery(prisma);
    });

    expect(await containment).toEqual({ outcome: "not_current" });
    const row = await prisma.revokedApiKey.findUniqueOrThrow({ where: { id: rotated.id } });
    expect(row.expiresAt).toEqual(revokedAt);
    expect(row.quarantinedAt).toBeNull();
  });
});
