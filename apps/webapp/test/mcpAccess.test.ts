import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, vi } from "vitest";
import {
  blockMcpClient,
  blockMcpClientByClientId,
  decideMcpAccess,
  getMcpOrganizationPolicy,
  listMcpClients,
  listMcpConnections,
  mcpBlockingOrganizations,
  mcpRefusedOrganizationIds,
  setMcpOrganizationPolicy,
  unblockMcpClient,
} from "~/mcp/policy/mcpAccess.server";
import { mcpAccessRefusal } from "~/mcp/gate/accessRefusal.server";
import type { McpIdentity } from "~/mcp/types";
import { sweepOAuthClients } from "~/services/oauth/clientSweep.server";
import { registerClient } from "~/services/oauth/clients.server";
import {
  createTestOrgProjectWithMember,
  createTestUser,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";
import { testSqlDatabaseSchema } from "./helpers/sqlDatabaseSchema";

const db = vi.hoisted(() => ({ client: null as unknown }));
vi.mock("~/db.server", () => ({
  get prisma() {
    return db.client;
  },
  get $replica() {
    return db.client;
  },
  get sqlDatabaseSchema() {
    return testSqlDatabaseSchema;
  },
}));

const register = async (prisma: PrismaClient, name: string, redirectUri: string) => {
  db.client = prisma;
  const result = await registerClient({ redirect_uris: [redirectUri], client_name: name });
  if (!result.ok) throw new Error(result.body.error_description);
  return prisma.oAuthClient.findFirstOrThrow({
    where: { clientId: String(result.body.client_id) },
  });
};

const client = (prisma: PrismaClient, name = "Client") =>
  prisma.oAuthClient.create({
    data: { kind: "DCR", clientId: uniqueId("client"), displayName: name },
  });

const grant = (
  prisma: PrismaClient,
  userId: string,
  oauthClientId: string | null,
  data: {
    revokedAt?: Date;
    expiresAt?: Date;
    idleTimeoutSeconds?: number;
    lastAccessedAt?: Date;
  } = {}
) =>
  prisma.personalAccessToken.create({
    data: {
      name: "mcp",
      encryptedToken: {},
      obfuscatedToken: "tr_pat_****",
      hashedToken: uniqueId("hash"),
      userId,
      oauthClientId,
      ...data,
    },
  });

const uat = (userId: string, sourceTokenId: string): McpIdentity => ({
  kind: "uat",
  userId,
  sourceTokenId,
});

const MIGRATION = resolve(
  __dirname,
  "../../../internal-packages/database/prisma/migrations/20261127130000_add_mcp_access_control/migration.sql"
);

async function applyAccessMigration(prisma: PrismaClient) {
  for (const statement of readFileSync(MIGRATION, "utf8").split(/;\n\s*\n/)) {
    if (statement.trim()) await prisma.$executeRawUnsafe(statement);
  }
}

const join = (prisma: PrismaClient, organizationId: string, userId: string) =>
  prisma.orgMember.create({ data: { organizationId, userId } });

const reasonOf = async (prisma: PrismaClient, organizationId: string, identity: McpIdentity) => {
  const decision = await decideMcpAccess(organizationId, identity, prisma);
  return decision.allowed ? "allowed" : decision.reason;
};

describe("MCP organization access", () => {
  postgresTest("refuses in the stated order with each refusal's text", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const c = await client(prisma);
    const token = await grant(prisma, user.id, c.id);
    const plain = await grant(prisma, user.id, null);
    const oauth = uat(user.id, token.id);
    const pat: McpIdentity = { kind: "pat", userId: user.id, tokenId: plain.id };
    await prisma.mcpOrganizationPolicy.create({
      data: {
        organizationId: organization.id,
        allowMcp: false,
        allowConnections: false,
        allowPersonalTokens: false,
      },
    });
    const block = (scope: "CONNECTION" | "ORGANIZATION_CLIENT") =>
      blockMcpClient(
        scope === "CONNECTION"
          ? {
              organizationId: organization.id,
              oauthClientId: c.id,
              scope,
              userId: user.id,
              blockedById: user.id,
            }
          : { organizationId: organization.id, oauthClientId: c.id, scope, blockedById: user.id },
        prisma
      );
    await block("ORGANIZATION_CLIENT");
    await block("CONNECTION");
    const allow = (data: object) =>
      prisma.mcpOrganizationPolicy.update({ where: { organizationId: organization.id }, data });
    const unblock = (scope: "CONNECTION" | "ORGANIZATION_CLIENT") =>
      prisma.mcpClientBlock.deleteMany({ where: { organizationId: organization.id, scope } });

    const steps: string[] = [];
    const texts: string[] = [];
    const record = async (identity: McpIdentity) => {
      const decision = await decideMcpAccess(organization.id, identity, prisma);
      steps.push(decision.allowed ? "allowed" : decision.reason);
      if (!decision.allowed) texts.push(mcpAccessRefusal(decision));
    };
    await record(oauth);
    await record(pat);
    await allow({ allowMcp: true });
    await record(oauth);
    await record(pat);
    await allow({ allowConnections: true, allowPersonalTokens: true });
    await record(oauth);
    await unblock("ORGANIZATION_CLIENT");
    await record(oauth);
    await unblock("CONNECTION");
    await record(oauth);

    expect(steps).toEqual([
      "org_mcp_disabled",
      "org_mcp_disabled",
      "org_connections_disabled",
      "org_pat_disabled",
      "client_blocked",
      "connection_blocked",
      "allowed",
    ]);
    const unfenced = texts.map((t) =>
      t.replace(/<untrusted-data[^>]*>[^<]*<\/untrusted-data[^>]*>/, "ORG")
    );
    expect(new Set(unfenced)).toEqual(
      new Set([
        "Organization ORG does not allow MCP access. Nothing changed.",
        "Organization ORG does not allow MCP connections. Nothing changed.",
        "Organization ORG does not allow MCP access with personal tokens. Nothing changed.",
        "Organization ORG has blocked this MCP client for all its members. Nothing changed.",
        "Organization ORG has blocked your connection through this MCP client. Nothing changed.",
      ])
    );
    expect(texts[0]).toContain(organization.slug);
  });

  postgresTest(
    "a connection block survives a new grant for the same client",
    async ({ prisma }) => {
      const { organization, user } = await createTestOrgProjectWithMember(prisma);
      const c = await client(prisma);
      const first = await grant(prisma, user.id, c.id);
      await blockMcpClient(
        {
          organizationId: organization.id,
          oauthClientId: c.id,
          scope: "CONNECTION",
          userId: user.id,
          blockedById: user.id,
        },
        prisma
      );
      const second = await grant(prisma, user.id, c.id);

      expect([
        await reasonOf(prisma, organization.id, uat(user.id, first.id)),
        await reasonOf(prisma, organization.id, uat(user.id, second.id)),
      ]).toEqual(["connection_blocked", "connection_blocked"]);
    }
  );

  postgresTest(
    "a client block covers later grants and other members, in that organization only",
    async ({ prisma }) => {
      const a = await createTestOrgProjectWithMember(prisma);
      const b = await createTestOrgProjectWithMember(prisma, { userId: a.user.id });
      const other = await createTestUser(prisma);
      await join(prisma, a.organization.id, other.id);
      const c = await client(prisma);
      await grant(prisma, a.user.id, c.id);
      await blockMcpClient(
        {
          organizationId: a.organization.id,
          oauthClientId: c.id,
          scope: "ORGANIZATION_CLIENT",
          blockedById: a.user.id,
        },
        prisma
      );
      const later = await grant(prisma, a.user.id, c.id);
      const otherGrant = await grant(prisma, other.id, c.id);

      expect({
        later: await reasonOf(prisma, a.organization.id, uat(a.user.id, later.id)),
        otherMember: await reasonOf(prisma, a.organization.id, uat(other.id, otherGrant.id)),
        otherOrganization: await reasonOf(prisma, b.organization.id, uat(a.user.id, later.id)),
        refused: [
          ...(await mcpRefusedOrganizationIds(
            [a.organization.id, b.organization.id],
            uat(a.user.id, later.id),
            prisma
          )),
        ],
      }).toEqual({
        later: "client_blocked",
        otherMember: "client_blocked",
        otherOrganization: "allowed",
        refused: [a.organization.id],
      });
    }
  );

  postgresTest(
    "a block applies through the caller's own token, in its own organization",
    async ({ prisma }) => {
      const a = await createTestOrgProjectWithMember(prisma);
      const b = await createTestOrgProjectWithMember(prisma, { userId: a.user.id });
      const other = await createTestUser(prisma);
      await join(prisma, a.organization.id, other.id);
      const c = await client(prisma);
      const own = await grant(prisma, a.user.id, c.id);
      await blockMcpClient(
        {
          organizationId: a.organization.id,
          oauthClientId: c.id,
          scope: "CONNECTION",
          userId: a.user.id,
          blockedById: a.user.id,
        },
        prisma
      );
      await blockMcpClient(
        {
          organizationId: a.organization.id,
          oauthClientId: c.id,
          scope: "ORGANIZATION_CLIENT",
          blockedById: a.user.id,
        },
        prisma
      );

      expect({
        borrowedToken: await reasonOf(prisma, a.organization.id, uat(other.id, own.id)),
        otherOrganization: await reasonOf(prisma, b.organization.id, uat(a.user.id, own.id)),
      }).toEqual({ borrowedToken: "allowed", otherOrganization: "allowed" });
    }
  );

  postgresTest(
    "no rows allow everything; a personal token answers only to the switches",
    async ({ prisma }) => {
      const { organization, user } = await createTestOrgProjectWithMember(prisma);
      const c = await client(prisma);
      const token = await grant(prisma, user.id, c.id);
      const pat: McpIdentity = { kind: "pat", userId: user.id, tokenId: token.id };
      const before = {
        uat: await reasonOf(prisma, organization.id, uat(user.id, token.id)),
        pat: await reasonOf(prisma, organization.id, pat),
        policy: await getMcpOrganizationPolicy(organization.id, prisma),
      };
      for (const scope of ["CONNECTION", "ORGANIZATION_CLIENT"] as const) {
        await blockMcpClient(
          scope === "CONNECTION"
            ? {
                organizationId: organization.id,
                oauthClientId: c.id,
                scope,
                userId: user.id,
                blockedById: user.id,
              }
            : { organizationId: organization.id, oauthClientId: c.id, scope, blockedById: user.id },
          prisma
        );
      }
      const blocked = await reasonOf(prisma, organization.id, pat);
      await setMcpOrganizationPolicy(
        {
          organizationId: organization.id,
          revision: null,
          changes: { allowConnections: false },
          userId: user.id,
        },
        prisma
      );
      const connectionsOff = await reasonOf(prisma, organization.id, pat);

      expect({ before, blocked, connectionsOff }).toEqual({
        before: {
          uat: "allowed",
          pat: "allowed",
          policy: {
            allowMcp: true,
            allowConnections: true,
            allowPersonalTokens: true,
            revision: null,
          },
        },
        blocked: "allowed",
        connectionsOff: "allowed",
      });
    }
  );

  postgresTest("a write based on an older revision is a conflict", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const rendered = new Date("2020-01-01T00:00:00.000Z");
    await prisma.mcpOrganizationPolicy.create({
      data: { organizationId: organization.id, updatedAt: rendered },
    });
    const write = (revision: Date | null, allowMcp: boolean) =>
      setMcpOrganizationPolicy(
        { organizationId: organization.id, revision, changes: { allowMcp }, userId: user.id },
        prisma
      );
    const off = await write(rendered, false);
    const on = await write(
      (await getMcpOrganizationPolicy(organization.id, prisma)).revision,
      true
    );

    expect({
      off,
      on: on.ok,
      stale: await write(rendered, false),
      noRowSeen: await write(null, false),
      allowMcp: (await getMcpOrganizationPolicy(organization.id, prisma)).allowMcp,
    }).toEqual({
      off: {
        ok: true,
        before: { allowMcp: true, allowConnections: true, allowPersonalTokens: true },
        after: { allowMcp: false, allowConnections: true, allowPersonalTokens: true },
      },
      on: true,
      stale: { ok: false, reason: "conflict" },
      noRowSeen: { ok: false, reason: "conflict" },
      allowMcp: true,
    });
  });

  postgresTest("the tables keep their own rules", async ({ prisma }) => {
    const a = await createTestOrgProjectWithMember(prisma);
    const b = await createTestOrgProjectWithMember(prisma);
    const c = await client(prisma);
    const outsider = await createTestUser(prisma);
    const elsewhere = await client(prisma, "elsewhere");
    await grant(prisma, a.user.id, c.id);
    await grant(prisma, b.user.id, elsewhere.id);
    await grant(prisma, outsider.id, c.id);
    await setMcpOrganizationPolicy(
      {
        organizationId: a.organization.id,
        revision: null,
        changes: { allowMcp: false },
        userId: a.user.id,
      },
      prisma
    );
    await blockMcpClient(
      {
        organizationId: a.organization.id,
        oauthClientId: c.id,
        scope: "ORGANIZATION_CLIENT",
        blockedById: a.user.id,
      },
      prisma
    );
    const block = await prisma.mcpClientBlock.findFirstOrThrow({
      where: { organizationId: a.organization.id },
    });

    // Test databases are built from the Prisma schema, which cannot hold the CHECK; re-running the
    // migration over them adds it, and proves the migration can be re-run after a partial apply.
    await applyAccessMigration(prisma);
    const nullUser = await prisma.$executeRaw`
      INSERT INTO "McpClientBlock" ("id", "organizationId", "scope", "oauthClientId", "scopeKey")
      VALUES (${uniqueId("block")}, ${a.organization.id}, 'CONNECTION', ${c.id}, '*')`.then(
      () => "created",
      (e: unknown) => (String(e).includes("McpClientBlock_scope_check") ? "rejected" : String(e))
    );
    const notConnected = await blockMcpClient(
      {
        organizationId: a.organization.id,
        oauthClientId: c.id,
        scope: "CONNECTION",
        userId: outsider.id,
        blockedById: a.user.id,
      },
      prisma
    );
    const block_ = (oauthClientId: string) =>
      blockMcpClient(
        {
          organizationId: a.organization.id,
          oauthClientId,
          scope: "ORGANIZATION_CLIENT",
          blockedById: a.user.id,
        },
        prisma
      );
    const unknownClient = await block_("no-such-client");
    const connectedElsewhere = await block_(elsewhere.id);
    await blockMcpClient(
      {
        organizationId: a.organization.id,
        oauthClientId: c.id,
        scope: "CONNECTION",
        userId: a.user.id,
        blockedById: a.user.id,
      },
      prisma
    );
    const connectionBlock = await prisma.mcpClientBlock.findFirstOrThrow({
      where: { organizationId: a.organization.id, scope: "CONNECTION" },
    });
    const unblocked = await unblockMcpClient(
      { organizationId: a.organization.id, blockId: connectionBlock.id },
      prisma
    );
    const duplicate = await blockMcpClient(
      {
        organizationId: a.organization.id,
        oauthClientId: c.id,
        scope: "ORGANIZATION_CLIENT",
        blockedById: a.user.id,
      },
      prisma
    );
    const fromOtherOrg = await unblockMcpClient(
      { organizationId: b.organization.id, blockId: block.id },
      prisma
    );
    await prisma.organization.delete({ where: { id: a.organization.id } });

    expect({
      nullUser,
      notConnected,
      unknownClient,
      connectedElsewhere,
      unblocked,
      duplicate,
      fromOtherOrg,
      policiesLeft: await prisma.mcpOrganizationPolicy.count({
        where: { organizationId: a.organization.id },
      }),
      blocksLeft: await prisma.mcpClientBlock.count({
        where: { organizationId: a.organization.id },
      }),
    }).toEqual({
      nullUser: "rejected",
      notConnected: { ok: false, reason: "not_connected" },
      unknownClient: { ok: false, reason: "not_connected" },
      connectedElsewhere: { ok: false, reason: "not_connected" },
      unblocked: {
        ok: true,
        block: {
          id: connectionBlock.id,
          scope: "CONNECTION",
          userId: a.user.id,
          oauthClientId: c.id,
          blockedById: a.user.id,
          createdAt: connectionBlock.createdAt,
        },
      },
      duplicate: { ok: false, reason: "conflict" },
      fromOtherOrg: { ok: false, reason: "conflict" },
      policiesLeft: 0,
      blocksLeft: 0,
    });
  });

  postgresTest("lists only current members' live grants and blocked pairs", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const member = await createTestUser(prisma);
    const outsider = await createTestUser(prisma);
    await join(prisma, organization.id, member.id);
    const gone = await createTestUser(prisma);
    await join(prisma, organization.id, gone.id);
    const [live, revoked, expired, blockedOnly, outsiders, goneClient] = await Promise.all(
      ["live", "revoked", "expired", "blockedOnly", "outsiders", "goneClient"].map((n) =>
        client(prisma, n)
      )
    );
    const firstGrant = await grant(prisma, user.id, live!.id);
    await grant(prisma, user.id, live!.id);
    await grant(prisma, member.id, live!.id);
    await grant(prisma, user.id, revoked!.id, { revokedAt: new Date() });
    await grant(prisma, user.id, expired!.id, { expiresAt: new Date(Date.now() - 1000) });
    await grant(prisma, outsider.id, outsiders!.id);
    await grant(prisma, member.id, blockedOnly!.id, { revokedAt: new Date() });
    await grant(prisma, gone.id, goneClient!.id);
    for (const [userId, oauthClientId] of [
      [member.id, blockedOnly!.id],
      [gone.id, goneClient!.id],
    ] as const) {
      await blockMcpClient(
        {
          organizationId: organization.id,
          oauthClientId,
          scope: "CONNECTION",
          userId,
          blockedById: user.id,
        },
        prisma
      );
    }
    await blockMcpClient(
      {
        organizationId: organization.id,
        oauthClientId: revoked!.id,
        scope: "ORGANIZATION_CLIENT",
        blockedById: user.id,
      },
      prisma
    );
    await prisma.orgMember.deleteMany({
      where: { organizationId: organization.id, userId: gone.id },
    });
    const clients = await listMcpClients(organization.id, prisma);
    const { connections, nextCursor } = await listMcpConnections(organization.id, null, prisma);
    const forbidden = ["lastAccessedAt", "lastUsedAt", "expiresAt", "scopes"];

    expect({
      clients: clients.map((c) => [c.displayName, c.memberCount, c.blockId !== null]),
      connections: connections
        .map((c) => [
          c.clientDisplayName,
          c.userId === user.id
            ? "user"
            : c.isMember
              ? "member"
              : `removed:${c.userName}:${c.userEmail}`,
          c.block?.scope ?? null,
        ])
        .sort(),
      firstConnected: connections.find((c) => c.userId === user.id)?.firstConnectedAt,
      nextCursor,
      forbidden: [...clients, ...connections].flatMap((row) =>
        forbidden.filter((key) => key in row)
      ),
    }).toEqual({
      clients: [
        ["live", 2, false],
        ["revoked", 0, true],
      ],
      connections: [
        ["blockedOnly", "member", "CONNECTION"],
        ["goneClient", "removed:null:null", "CONNECTION"],
        ["live", "member", null],
        ["live", "user", null],
      ],
      firstConnected: firstGrant.createdAt,
      nextCursor: null,
      forbidden: [],
    });
  });

  postgresTest(
    "blocks a client for everyone by its public id before anyone connects",
    async ({ prisma }) => {
      const { organization, user } = await createTestOrgProjectWithMember(prisma);
      const c = await client(prisma, "pre-emptive");
      const block = (clientId: string) =>
        blockMcpClientByClientId(
          { organizationId: organization.id, clientId, blockedById: user.id },
          prisma
        );

      const unknown = await block("no-such-public-id");
      const blocked = await block(`  ${c.clientId} `);
      const again = await block(c.clientId);
      const listed = (await listMcpClients(organization.id, prisma)).map((x) => [
        x.id,
        x.memberCount,
        !!x.blockId,
      ]);
      const later = await grant(prisma, user.id, c.id);

      expect({
        unknown,
        blocked,
        again,
        rows: await prisma.mcpClientBlock.count({ where: { organizationId: organization.id } }),
        listed,
        later: await reasonOf(prisma, organization.id, uat(user.id, later.id)),
      }).toEqual({
        unknown: { ok: false, reason: "unknown_client" },
        blocked: { ok: true },
        again: { ok: false, reason: "conflict" },
        rows: 1,
        listed: [[c.id, 0, true]],
        later: "client_blocked",
      });
    }
  );

  postgresTest("finds a metadata-URL client however its URL is typed", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const stored = `https://${uniqueId("host").toLowerCase()}.example/`;
    await prisma.oAuthClient.create({ data: { kind: "CIMD", clientId: stored } });
    const typed = stored.replace(".example/", ".EXAMPLE").replace("https:", "HTTPS:");

    expect(
      await blockMcpClientByClientId(
        { organizationId: organization.id, clientId: typed, blockedById: user.id },
        prisma
      )
    ).toEqual({ ok: true });
  });

  postgresTest("works when the schema is not on the search path", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const [connected, fresh] = await Promise.all([client(prisma, "a"), client(prisma, "b")]);
    const token = await grant(prisma, user.id, connected.id);
    const [{ db }] = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
    await prisma.$executeRawUnsafe(`ALTER DATABASE "${db}" SET search_path TO pg_catalog`);
    await prisma.$disconnect();

    const decision = await reasonOf(prisma, organization.id, uat(user.id, token.id));
    const refused = await mcpRefusedOrganizationIds(
      [organization.id],
      uat(user.id, token.id),
      prisma
    );
    const blocked = await blockMcpClient(
      {
        organizationId: organization.id,
        oauthClientId: connected.id,
        scope: "CONNECTION",
        userId: user.id,
        blockedById: user.id,
      },
      prisma
    );
    const byId = await blockMcpClientByClientId(
      { organizationId: organization.id, clientId: fresh.clientId, blockedById: user.id },
      prisma
    );
    const clients = await listMcpClients(organization.id, prisma);
    const { connections } = await listMcpConnections(organization.id, null, prisma);

    expect({
      decision,
      refused: [...refused],
      blocked,
      byId,
      clients: clients.map((c) => [c.displayName, c.memberCount, c.blockId !== null]),
      connections: connections.map((c) => [c.clientDisplayName, c.block?.scope]),
    }).toEqual({
      decision: "allowed",
      refused: [],
      blocked: { ok: true },
      byId: { ok: true },
      clients: [
        ["a", 1, false],
        ["b", 0, true],
      ],
      connections: [["a", "CONNECTION"]],
    });
  });

  postgresTest("reads expiry the same in any session time zone", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const minute = 60_000;
    const now = Date.now();
    const cases = {
      "fixed-inside": { expiresAt: new Date(now + 5 * minute) },
      "fixed-outside": { expiresAt: new Date(now - 5 * minute) },
      "idle-inside": { idleTimeoutSeconds: 600, lastAccessedAt: new Date(now - 5 * minute) },
      "idle-outside": { idleTimeoutSeconds: 240, lastAccessedAt: new Date(now - 5 * minute) },
    };
    for (const [name, data] of Object.entries(cases)) {
      await grant(prisma, user.id, (await client(prisma, name)).id, data);
    }
    const listed = async () =>
      (await listMcpClients(organization.id, prisma)).map((c) => c.displayName).sort();

    const inUtc = await listed();
    const [{ db }] = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
    await prisma.$executeRawUnsafe(`ALTER DATABASE "${db}" SET timezone TO 'Pacific/Kiritimati'`);
    await prisma.$disconnect();
    const [{ zone }] = await prisma.$queryRaw<
      { zone: string }[]
    >`SELECT current_setting('TimeZone') AS zone`;
    const inKiritimati = await listed();

    expect({ inUtc, zone, inKiritimati }).toEqual({
      inUtc: ["fixed-inside", "idle-inside"],
      zone: "Pacific/Kiritimati",
      inKiritimati: ["fixed-inside", "idle-inside"],
    });
  });

  postgresTest("treats a grant past its idle timeout as gone", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const [idle, active] = await Promise.all([client(prisma, "idle"), client(prisma, "active")]);
    const hourAgo = new Date(Date.now() - 3_600_000);
    await grant(prisma, user.id, idle.id, { idleTimeoutSeconds: 60, lastAccessedAt: hourAgo });
    await grant(prisma, user.id, active.id, { idleTimeoutSeconds: 7200, lastAccessedAt: hourAgo });

    const clients = await listMcpClients(organization.id, prisma);
    const { connections } = await listMcpConnections(organization.id, null, prisma);

    expect(clients.map((c) => [c.displayName, c.memberCount])).toEqual([["active", 1]]);
    expect(connections.map((c) => c.clientDisplayName)).toEqual(["active"]);
  });

  postgresTest("counts each client's members separately", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const member = await createTestUser(prisma);
    await join(prisma, organization.id, member.id);
    const [shared, solo] = await Promise.all([
      client(prisma, "a-shared"),
      client(prisma, "b-solo"),
    ]);
    await grant(prisma, user.id, shared.id);
    await grant(prisma, user.id, shared.id);
    await grant(prisma, member.id, shared.id);
    await grant(prisma, member.id, solo.id);

    const clients = await listMcpClients(organization.id, prisma);

    expect(clients.map((c) => [c.displayName, c.memberCount])).toEqual([
      ["a-shared", 2],
      ["b-solo", 1],
    ]);
  });

  postgresTest("pages connections without repeats or gaps", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    for (const name of ["one", "two", "three"]) {
      await grant(prisma, user.id, (await client(prisma, name)).id);
    }
    const first = await listMcpConnections(organization.id, null, prisma, 2);
    const second = await listMcpConnections(organization.id, first.nextCursor, prisma, 2);
    const names = (page: typeof first) => page.connections.map((c) => c.clientDisplayName);

    expect({
      first: names(first).length,
      second: names(second).length,
      all: [...names(first), ...names(second)].sort(),
      end: second.nextCursor,
    }).toEqual({ first: 2, second: 1, all: ["one", "three", "two"], end: null });
  });
});

describe("MCP client families", () => {
  const orgBlock = (organizationId: string, oauthClientId: string, blockedById: string) => ({
    organizationId,
    oauthClientId,
    scope: "ORGANIZATION_CLIENT" as const,
    blockedById,
  });

  postgresTest(
    "a client block covers the same client registered on another port only",
    async ({ prisma }) => {
      const { organization, user } = await createTestOrgProjectWithMember(prisma);
      const first = await register(prisma, "Claude Code", "http://localhost:1111/cb");
      await grant(prisma, user.id, first.id);
      await blockMcpClient(orgBlock(organization.id, first.id, user.id), prisma);
      const connect = async (name: string, redirectUri: string) => {
        const c = await register(prisma, name, redirectUri);
        const token = await grant(prisma, user.id, c.id);
        return {
          id: c.id,
          reason: await reasonOf(prisma, organization.id, uat(user.id, token.id)),
        };
      };
      const otherPort = await connect("Claude Code", "http://localhost:2222/cb");
      const otherName = await connect("Codex", "http://localhost:2222/cb");
      const otherPath = await connect("Claude Code", "http://localhost:2222/other");
      const blocking = await mcpBlockingOrganizations(
        user.id,
        [otherPort.id, otherName.id],
        prisma
      );

      expect({
        reasons: [otherPort.reason, otherName.reason, otherPath.reason],
        blocking: [...blocking.keys()],
      }).toEqual({
        reasons: ["client_blocked", "allowed", "allowed"],
        blocking: [otherPort.id],
      });
    }
  );

  postgresTest(
    "a connection block covers that member's new registration only",
    async ({ prisma }) => {
      const { organization, user } = await createTestOrgProjectWithMember(prisma);
      const other = await createTestUser(prisma);
      await join(prisma, organization.id, other.id);
      const first = await register(prisma, "Claude Code", "http://localhost:1111/cb");
      await grant(prisma, user.id, first.id);
      await blockMcpClient(
        {
          organizationId: organization.id,
          oauthClientId: first.id,
          scope: "CONNECTION",
          userId: user.id,
          blockedById: user.id,
        },
        prisma
      );
      const second = await register(prisma, "Claude Code", "http://localhost:2222/cb");
      const own = await grant(prisma, user.id, second.id);
      const others = await grant(prisma, other.id, second.id);

      expect({
        own: await reasonOf(prisma, organization.id, uat(user.id, own.id)),
        other: await reasonOf(prisma, organization.id, uat(other.id, others.id)),
      }).toEqual({ own: "connection_blocked", other: "allowed" });
    }
  );

  postgresTest(
    "one unblock clears every block of the family; a new block of it conflicts",
    async ({ prisma }) => {
      const { organization, user } = await createTestOrgProjectWithMember(prisma);
      const first = await register(prisma, "Claude Code", "http://localhost:1111/cb");
      const second = await register(prisma, "Claude Code", "http://localhost:2222/cb");
      // Registrations from before family keys, each blocked on its own.
      await prisma.oAuthClient.updateMany({
        where: { id: { in: [first.id, second.id] } },
        data: { familyKey: null },
      });
      const firstToken = await grant(prisma, user.id, first.id);
      const secondToken = await grant(prisma, user.id, second.id);
      const byRow = await blockMcpClient(orgBlock(organization.id, first.id, user.id), prisma);
      const byClientId = await blockMcpClientByClientId(
        { organizationId: organization.id, clientId: second.clientId, blockedById: user.id },
        prisma
      );
      await register(prisma, "Claude Code", "http://localhost:1111/cb");
      await register(prisma, "Claude Code", "http://localhost:2222/cb");
      const third = await register(prisma, "Claude Code", "http://localhost:3333/cb");
      await grant(prisma, user.id, third.id);
      const thirdBlock = await blockMcpClient(orgBlock(organization.id, third.id, user.id), prisma);
      const block = await prisma.mcpClientBlock.findFirstOrThrow({
        where: { oauthClientId: first.id },
      });
      const unblocked = await unblockMcpClient(
        { organizationId: organization.id, blockId: block.id },
        prisma
      );

      expect({
        byRow,
        byClientId,
        thirdBlock,
        unblocked: unblocked.ok,
        first: await reasonOf(prisma, organization.id, uat(user.id, firstToken.id)),
        second: await reasonOf(prisma, organization.id, uat(user.id, secondToken.id)),
        blocksLeft: await prisma.mcpClientBlock.count({
          where: { organizationId: organization.id },
        }),
      }).toEqual({
        byRow: { ok: true },
        byClientId: { ok: true },
        thirdBlock: { ok: false, reason: "conflict" },
        unblocked: true,
        first: "allowed",
        second: "allowed",
        blocksLeft: 0,
      });
    }
  );

  postgresTest(
    "lists a family once, counting its members across registrations",
    async ({ prisma }) => {
      const { organization, user } = await createTestOrgProjectWithMember(prisma);
      const other = await createTestUser(prisma);
      await join(prisma, organization.id, other.id);
      const first = await register(prisma, "Claude Code", "http://localhost:1111/cb");
      const second = await register(prisma, "Claude Code", "http://localhost:2222/cb");
      await grant(prisma, user.id, first.id);
      await grant(prisma, user.id, second.id);
      await grant(prisma, other.id, second.id);

      const clients = await listMcpClients(organization.id, prisma);
      const { connections } = await listMcpConnections(organization.id, null, prisma);

      expect({
        clients: clients.map((c) => [c.selfReportedName, c.memberCount]),
        connections: connections.length,
      }).toEqual({ clients: [["Claude Code", 2]], connections: 2 });
    }
  );

  postgresTest(
    "blocking another registration of a blocked family by its public id conflicts",
    async ({ prisma }) => {
      const { organization, user } = await createTestOrgProjectWithMember(prisma);
      const first = await register(prisma, "Claude Code", "http://localhost:1111/cb");
      await grant(prisma, user.id, first.id);
      await blockMcpClient(orgBlock(organization.id, first.id, user.id), prisma);
      const second = await register(prisma, "Claude Code", "http://localhost:2222/cb");

      expect(
        await blockMcpClientByClientId(
          { organizationId: organization.id, clientId: second.clientId, blockedById: user.id },
          prisma
        )
      ).toEqual({ ok: false, reason: "conflict" });
    }
  );

  postgresTest(
    "a client blocked before family keys stays blocked after the sweep fills them",
    async ({ prisma }) => {
      const { organization, user } = await createTestOrgProjectWithMember(prisma);
      const legacy = await register(prisma, "Claude Code", "http://localhost:1111/cb");
      await prisma.oAuthClient.update({ where: { id: legacy.id }, data: { familyKey: null } });
      await grant(prisma, user.id, legacy.id);
      await blockMcpClient(orgBlock(organization.id, legacy.id, user.id), prisma);
      await sweepOAuthClients(prisma);
      const next = await register(prisma, "Claude Code", "http://localhost:2222/cb");
      const token = await grant(prisma, user.id, next.id);

      expect(await reasonOf(prisma, organization.id, uat(user.id, token.id))).toBe(
        "client_blocked"
      );
    }
  );

  postgresTest("a client without a family key is its own family", async ({ prisma }) => {
    const { organization, user } = await createTestOrgProjectWithMember(prisma);
    const [blocked, unrelated] = await Promise.all([client(prisma, "a"), client(prisma, "b")]);
    const blockedToken = await grant(prisma, user.id, blocked.id);
    const unrelatedToken = await grant(prisma, user.id, unrelated.id);
    await blockMcpClient(orgBlock(organization.id, blocked.id, user.id), prisma);

    expect([
      await reasonOf(prisma, organization.id, uat(user.id, blockedToken.id)),
      await reasonOf(prisma, organization.id, uat(user.id, unrelatedToken.id)),
    ]).toEqual(["client_blocked", "allowed"]);
  });
});
