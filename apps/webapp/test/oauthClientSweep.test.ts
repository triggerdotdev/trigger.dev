import { postgresTest } from "@internal/testcontainers";
import { expect } from "vitest";
import { sweepOAuthClients } from "~/services/oauth/clientSweep.server";

const NOW = new Date("2026-10-13T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const old = new Date(NOW.getTime() - 40 * DAY);

// Catches: dropping the grant or pending-code guard (the FK restrict then fails the sweep), sweeping fresh or non-DCR clients.
postgresTest("deletes only expired DCR clients without a grant", async ({ prisma }) => {
  const mk = (clientId: string, data: object) =>
    prisma.oAuthClient.create({
      data: { kind: "DCR", clientId, redirectUris: [], createdAt: old, updatedAt: old, ...data },
    });
  await mk("expired-unused", {});
  await mk("metadata-expired", { metadataExpiresAt: new Date(NOW.getTime() - DAY) });
  await mk("fresh", { updatedAt: new Date(NOW.getTime() - DAY) });
  await mk("metadata-live", { metadataExpiresAt: new Date(NOW.getTime() + DAY) });
  const pending = await mk("pending-code", {});
  await prisma.authorizationCode.create({
    data: { code: "pending-code-hash", oauthClientId: pending.id },
  });
  await mk("preregistered", { kind: "PREREGISTERED" });
  const granted = await mk("granted", {});
  const user = await prisma.user.create({
    data: { email: "client-sweep@example.com", authenticationMethod: "MAGIC_LINK" },
  });
  await prisma.personalAccessToken.create({
    data: {
      name: "mcp",
      encryptedToken: {},
      obfuscatedToken: "tr_pat_****",
      hashedToken: "client-sweep-pat",
      userId: user.id,
      oauthClientId: granted.id,
    },
  });

  expect(await sweepOAuthClients(prisma, NOW)).toEqual({ deleted: 2, failedChunks: 0 });

  const left = await prisma.oAuthClient.findMany({ select: { clientId: true } });
  expect(left.map((c) => c.clientId).sort()).toEqual([
    "fresh",
    "granted",
    "metadata-live",
    "pending-code",
    "preregistered",
  ]);
});

postgresTest("keeps sweeping in batches until no candidate remains", async ({ prisma }) => {
  await prisma.oAuthClient.createMany({
    data: Array.from({ length: 5 }, (_, i) => ({
      kind: "DCR" as const,
      clientId: `bulk-${i}`,
      redirectUris: [],
      createdAt: old,
      updatedAt: old,
    })),
  });

  expect(await sweepOAuthClients(prisma, NOW, { batchSize: 2 })).toEqual({
    deleted: 5,
    failedChunks: 0,
  });
  expect(await prisma.oAuthClient.count()).toBe(0);
});

postgresTest("moves past candidates it cannot delete within one run", async ({ prisma }) => {
  const ids = ["a-stuck-1", "a-stuck-2", "b-free-1", "b-free-2", "b-free-3"];
  await prisma.oAuthClient.createMany({
    data: ids.map((id) => ({
      id,
      kind: "DCR" as const,
      clientId: id,
      redirectUris: [],
      createdAt: old,
      updatedAt: old,
    })),
  });
  await prisma.$executeRawUnsafe(
    `CREATE TABLE "ClientHold" ("clientId" text REFERENCES "OAuthClient"(id) ON DELETE RESTRICT)`
  );
  await prisma.$executeRawUnsafe(`INSERT INTO "ClientHold" VALUES ('a-stuck-1'), ('a-stuck-2')`);

  expect(await sweepOAuthClients(prisma, NOW, { batchSize: 2, maxBatches: 3 })).toEqual({
    deleted: 3,
    failedChunks: 1,
  });
  const left = await prisma.oAuthClient.findMany({ select: { id: true }, orderBy: { id: "asc" } });
  expect(left.map((c) => c.id)).toEqual(["a-stuck-1", "a-stuck-2"]);
});

postgresTest("keeps a blocked client and deletes the same client unblocked", async ({ prisma }) => {
  const mk = (clientId: string) =>
    prisma.oAuthClient.create({
      data: { kind: "DCR", clientId, redirectUris: [], createdAt: old, updatedAt: old },
    });
  const blocked = await mk("blocked-unused");
  await mk("unblocked-unused");
  const organization = await prisma.organization.create({
    data: { title: "client-sweep-org", slug: "client-sweep-org" },
  });
  await prisma.mcpClientBlock.create({
    data: {
      organizationId: organization.id,
      oauthClientId: blocked.id,
      scope: "ORGANIZATION_CLIENT",
      scopeKey: "*",
    },
  });

  expect(await sweepOAuthClients(prisma, NOW)).toEqual({ deleted: 1, failedChunks: 0 });

  const left = await prisma.oAuthClient.findMany({ select: { clientId: true } });
  expect(left.map((c) => c.clientId)).toEqual(["blocked-unused"]);
  expect(await prisma.mcpClientBlock.count({ where: { oauthClientId: blocked.id } })).toBe(1);
});
