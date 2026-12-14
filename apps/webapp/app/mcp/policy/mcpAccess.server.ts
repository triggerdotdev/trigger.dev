import { Prisma } from "@trigger.dev/database";
import cuid from "cuid";
import { prisma, sqlDatabaseSchema, type PrismaClientOrTransaction } from "~/db.server";
import { hasRemoteMcp } from "~/v3/remoteMcpFlag";
import { FEATURE_FLAG } from "~/v3/featureFlags";
import type { McpAccessDecision } from "../gate/accessRefusal.server";
import type { McpIdentity } from "../types";
import { orgFlags } from "~/v3/featureFlags.server";

type McpAccessRefusalReason = Extract<McpAccessDecision, { allowed: false }>["reason"];

type AccessRow = {
  organizationId: string;
  slug: string;
  featureFlags: unknown;
  remoteMcpGlobal: unknown;
  allowMcp: boolean;
  allowConnections: boolean;
  allowPersonalTokens: boolean;
  clientBlocked: boolean;
  connectionBlocked: boolean;
};

// Blocks of this organization and scope on any registration in the family of the client `c` picked
// by `client`. A null family key stands for the row's own id.
const familyBlocks = (
  organizationId: string | Prisma.Sql,
  scope: "ORGANIZATION_CLIENT" | "CONNECTION",
  scopeKey: string,
  client: Prisma.Sql
) => Prisma.sql`
  SELECT b."id" FROM ${sqlDatabaseSchema}."McpClientBlock" b
  JOIN ${sqlDatabaseSchema}."OAuthClient" bc ON bc."id" = b."oauthClientId"
  JOIN ${sqlDatabaseSchema}."OAuthClient" c ON COALESCE(c."familyKey", c."id") = COALESCE(bc."familyKey", bc."id")
  WHERE ${client} AND b."organizationId" = ${organizationId}
    AND b."scope"::text = ${scope} AND b."scopeKey" = ${scopeKey}`;

// One primary read per call. The client comes from the source PAT, never from the token's claims;
// a `pat` identity has no OAuth client, so no block applies to it.
function accessRows(
  organizationIds: string[],
  identity: McpIdentity,
  db: PrismaClientOrTransaction
): Promise<AccessRow[]> {
  const sourceTokenId = identity.kind === "uat" ? identity.sourceTokenId : null;
  const org = Prisma.sql`o."id"`;
  const tokenClient = Prisma.sql`c."id" = tok."oauthClientId"`;
  return db.$queryRaw<AccessRow[]>`
    SELECT o."id" AS "organizationId", o."slug", o."featureFlags",
      (SELECT f."value" FROM ${sqlDatabaseSchema}."FeatureFlag" f
        WHERE f."key" = ${FEATURE_FLAG.hasRemoteMcp}) AS "remoteMcpGlobal",
      COALESCE(p."allowMcp", true) AS "allowMcp",
      COALESCE(p."allowConnections", true) AS "allowConnections",
      COALESCE(p."allowPersonalTokens", true) AS "allowPersonalTokens",
      EXISTS (${familyBlocks(org, "ORGANIZATION_CLIENT", "*", tokenClient)}) AS "clientBlocked",
      EXISTS (${familyBlocks(org, "CONNECTION", identity.userId, tokenClient)}) AS "connectionBlocked"
    FROM ${sqlDatabaseSchema}."Organization" o
    LEFT JOIN ${sqlDatabaseSchema}."McpOrganizationPolicy" p ON p."organizationId" = o."id"
    LEFT JOIN LATERAL (
      SELECT t."oauthClientId" FROM ${sqlDatabaseSchema}."PersonalAccessToken" t
      WHERE t."id" = ${sourceTokenId}::text AND t."userId" = ${identity.userId}
    ) tok ON true
    WHERE o."id" = ANY(${organizationIds}::text[])`;
}

function decide(row: AccessRow, identity: McpIdentity): McpAccessDecision {
  const refuse = (reason: McpAccessRefusalReason): McpAccessDecision => ({
    allowed: false,
    reason,
    organizationSlug: row.slug,
  });
  if (
    !hasRemoteMcp(
      orgFlags({ id: row.organizationId, featureFlags: row.featureFlags }),
      row.remoteMcpGlobal
    )
  )
    return refuse("remote_mcp_not_enabled");
  if (!row.allowMcp) return refuse("org_mcp_disabled");
  if (identity.kind === "uat" && !row.allowConnections) return refuse("org_connections_disabled");
  if (identity.kind === "pat" && !row.allowPersonalTokens) return refuse("org_pat_disabled");
  if (row.clientBlocked) return refuse("client_blocked");
  if (row.connectionBlocked) return refuse("connection_blocked");
  return { allowed: true };
}

/** Throws when the organization is missing or the read fails; the caller must then refuse. */
export async function decideMcpAccess(
  organizationId: string,
  identity: McpIdentity,
  db: PrismaClientOrTransaction = prisma
): Promise<McpAccessDecision> {
  const [row] = await accessRows([organizationId], identity, db);
  if (!row) throw new Error("Organization not found");
  return decide(row, identity);
}

/** Which of these organizations refuse this caller, in one read. Missing organizations count as refused. */
export async function mcpRefusedOrganizationIds(
  organizationIds: string[],
  identity: McpIdentity,
  db: PrismaClientOrTransaction = prisma
): Promise<Set<string>> {
  if (organizationIds.length === 0) return new Set();
  const rows = await accessRows(organizationIds, identity, db);
  const allowed = new Set(
    rows.filter((row) => decide(row, identity).allowed).map((row) => row.organizationId)
  );
  return new Set(organizationIds.filter((id) => !allowed.has(id)));
}

export type McpOrganizationSwitches = {
  allowMcp: boolean;
  allowConnections: boolean;
  allowPersonalTokens: boolean;
};

const DEFAULT_SWITCHES: McpOrganizationSwitches = {
  allowMcp: true,
  allowConnections: true,
  allowPersonalTokens: true,
};

const switchesSelect = { allowMcp: true, allowConnections: true, allowPersonalTokens: true };

export async function getMcpOrganizationPolicy(
  organizationId: string,
  db: PrismaClientOrTransaction = prisma
): Promise<McpOrganizationSwitches & { revision: Date | null }> {
  const row = await db.mcpOrganizationPolicy.findFirst({
    where: { organizationId },
    select: { ...switchesSelect, updatedAt: true },
  });
  if (!row) return { ...DEFAULT_SWITCHES, revision: null };
  const { updatedAt, ...switches } = row;
  return { ...switches, revision: updatedAt };
}

type Conflict = { ok: false; reason: "conflict" };
const CONFLICT: Conflict = { ok: false, reason: "conflict" };

/** Writes only while the row is still at `revision` (null: no row yet). */
export async function setMcpOrganizationPolicy(
  i: {
    organizationId: string;
    revision: Date | null;
    changes: Partial<McpOrganizationSwitches>;
    userId: string;
  },
  db: PrismaClientOrTransaction = prisma
): Promise<
  { ok: true; before: McpOrganizationSwitches; after: McpOrganizationSwitches } | Conflict
> {
  if (i.revision === null) {
    const after = { ...DEFAULT_SWITCHES, ...i.changes };
    const inserted = await db.mcpOrganizationPolicy.createMany({
      data: [{ organizationId: i.organizationId, ...after, updatedById: i.userId }],
      skipDuplicates: true,
    });
    return inserted.count === 1 ? { ok: true, before: DEFAULT_SWITCHES, after } : CONFLICT;
  }

  const current = await db.mcpOrganizationPolicy.findFirst({
    where: { organizationId: i.organizationId, updatedAt: i.revision },
    select: switchesSelect,
  });
  if (!current) return CONFLICT;
  const after = { ...current, ...i.changes };
  const updated = await db.mcpOrganizationPolicy.updateMany({
    where: { organizationId: i.organizationId, updatedAt: i.revision },
    data: { ...after, updatedById: i.userId },
  });
  return updated.count === 1 ? { ok: true, before: current, after } : CONFLICT;
}

/**
 * Blocks only a client a current member has connected (any grant, revoked or not, so a revoked
 * connection stays blockable). One guarded insert: an unknown client id is `not_connected`, never
 * a foreign-key error, so it reveals nothing about other organizations' clients.
 */
export async function blockMcpClient(
  i: {
    organizationId: string;
    oauthClientId: string;
    blockedById: string;
  } & ({ scope: "ORGANIZATION_CLIENT" } | { scope: "CONNECTION"; userId: string }),
  db: PrismaClientOrTransaction = prisma
): Promise<{ ok: true } | Conflict | { ok: false; reason: "not_connected" }> {
  const userId = i.scope === "CONNECTION" ? i.userId : null;
  const scopeKey = userId ?? "*";
  const forUser = userId ? Prisma.sql`AND t."userId" = ${userId}` : Prisma.empty;
  const blocked = familyBlocks(
    i.organizationId,
    i.scope,
    scopeKey,
    Prisma.sql`c."id" = ${i.oauthClientId}`
  );
  const inserted = await db.$executeRaw`
    INSERT INTO ${sqlDatabaseSchema}."McpClientBlock"
      ("id", "organizationId", "scope", "userId", "oauthClientId", "scopeKey", "blockedById")
    SELECT ${cuid()}, ${i.organizationId}, ${i.scope}::${sqlDatabaseSchema}."McpClientBlockScope", ${userId}::text,
      ${i.oauthClientId}, ${scopeKey}, ${i.blockedById}
    WHERE EXISTS (
      SELECT 1 FROM ${sqlDatabaseSchema}."PersonalAccessToken" t
      JOIN ${sqlDatabaseSchema}."OrgMember" m ON m."userId" = t."userId" AND m."organizationId" = ${i.organizationId}
      WHERE t."oauthClientId" = ${i.oauthClientId} ${forUser}
    ) AND NOT EXISTS (${blocked})
    ON CONFLICT ("organizationId", "oauthClientId", "scopeKey") DO NOTHING`;
  if (inserted === 1) return { ok: true };
  return (await anyRow(blocked, db)) ? CONFLICT : { ok: false, reason: "not_connected" };
}

async function anyRow(query: Prisma.Sql, db: PrismaClientOrTransaction): Promise<boolean> {
  const [row] = await db.$queryRaw<{ found: boolean }[]>`SELECT EXISTS (${query}) AS "found"`;
  return row?.found === true;
}

// The column has no limit; metadata-URL client ids are URLs, so allow a long one.
const PUBLIC_CLIENT_ID_MAX = 2048;

// The OAuth flow stores a metadata-URL client id as `new URL(id).href`; match that form.
function normalizedClientId(clientId: string): string {
  if (!/^https?:\/\//i.test(clientId) || !URL.canParse(clientId)) return clientId;
  return new URL(clientId).href;
}

/**
 * Blocks a client for every member before anyone has connected it, named by its public OAuth
 * client id. `unknown_client` only says the id isn't registered anywhere; public ids are public.
 */
export async function blockMcpClientByClientId(
  i: { organizationId: string; clientId: string; blockedById: string },
  db: PrismaClientOrTransaction = prisma
): Promise<{ ok: true } | Conflict | { ok: false; reason: "unknown_client" }> {
  const clientId = normalizedClientId(i.clientId.trim());
  if (!clientId || clientId.length > PUBLIC_CLIENT_ID_MAX) {
    return { ok: false, reason: "unknown_client" };
  }
  const blocked = familyBlocks(
    i.organizationId,
    "ORGANIZATION_CLIENT",
    "*",
    Prisma.sql`c."clientId" = ${clientId}`
  );
  const inserted = await db.$executeRaw`
    INSERT INTO ${sqlDatabaseSchema}."McpClientBlock"
      ("id", "organizationId", "scope", "userId", "oauthClientId", "scopeKey", "blockedById")
    SELECT ${cuid()}, ${i.organizationId}, 'ORGANIZATION_CLIENT', NULL, n."id", '*', ${i.blockedById}
    FROM ${sqlDatabaseSchema}."OAuthClient" n
    WHERE n."clientId" = ${clientId} AND NOT EXISTS (${blocked})
    ON CONFLICT ("organizationId", "oauthClientId", "scopeKey") DO NOTHING`;
  if (inserted === 1) return { ok: true };
  return (await anyRow(blocked, db)) ? CONFLICT : { ok: false, reason: "unknown_client" };
}

const blockFacts = {
  id: true,
  scope: true,
  userId: true,
  oauthClientId: true,
  blockedById: true,
  createdAt: true,
} as const;

export async function unblockMcpClient(
  i: { organizationId: string; blockId: string },
  db: PrismaClientOrTransaction = prisma
): Promise<
  | {
      ok: true;
      block: Prisma.McpClientBlockGetPayload<{ select: typeof blockFacts }>;
    }
  | Conflict
> {
  const found = await db.mcpClientBlock.findFirst({
    where: { id: i.blockId, organizationId: i.organizationId },
    select: { ...blockFacts, scopeKey: true },
  });
  if (!found) return CONFLICT;
  const { scopeKey, ...block } = found;
  const family = familyBlocks(
    i.organizationId,
    block.scope,
    scopeKey,
    Prisma.sql`c."id" = ${block.oauthClientId}`
  );
  const deleted = await db.$executeRaw`
    DELETE FROM ${sqlDatabaseSchema}."McpClientBlock" WHERE "id" IN (${family})`;
  return deleted > 0 ? { ok: true, block } : CONFLICT;
}

// A live OAuth grant of a current member: not revoked, past neither its fixed nor its idle expiry
// (the rule of personalAccessTokenExpiry). Activity columns only filter, never leave the query:
// they reflect the member's use in other organizations too.
const liveGrants = (organizationId: string) => Prisma.sql`
  SELECT t."userId", t."oauthClientId", t."createdAt"
  FROM ${sqlDatabaseSchema}."PersonalAccessToken" t
  JOIN ${sqlDatabaseSchema}."OrgMember" m ON m."userId" = t."userId" AND m."organizationId" = ${organizationId}
  WHERE t."oauthClientId" IS NOT NULL AND t."revokedAt" IS NULL
    AND (t."expiresAt" IS NULL OR t."expiresAt" > (now() AT TIME ZONE 'UTC'))
    AND (t."idleTimeoutSeconds" IS NULL
      OR COALESCE(t."lastAccessedAt", t."createdAt") + t."idleTimeoutSeconds" * interval '1 second' > (now() AT TIME ZONE 'UTC'))`;

export type McpClientListItem = {
  id: string;
  displayName: string | null;
  selfReportedName: string | null;
  kind: string;
  memberCount: number;
  blockId: string | null;
};

export function listMcpClients(
  organizationId: string,
  db: PrismaClientOrTransaction = prisma
): Promise<McpClientListItem[]> {
  return db.$queryRaw<McpClientListItem[]>`
    WITH live AS (${liveGrants(organizationId)}),
    blocks AS (
      SELECT "id", "oauthClientId", "createdAt" FROM ${sqlDatabaseSchema}."McpClientBlock"
      WHERE "organizationId" = ${organizationId} AND "scope" = 'ORGANIZATION_CLIENT'
    ),
    clients AS (
      SELECT c."id", c."displayName", c."selfReportedName", c."kind", c."createdAt",
        COALESCE(c."familyKey", c."id") AS "family"
      FROM ${sqlDatabaseSchema}."OAuthClient" c
      WHERE c."id" IN (SELECT "oauthClientId" FROM live UNION SELECT "oauthClientId" FROM blocks)
    ),
    families AS (
      SELECT DISTINCT ON ("family") * FROM clients ORDER BY "family", "createdAt" DESC, "id"
    ),
    counts AS (
      SELECT k."family", count(DISTINCT l."userId")::int AS "memberCount"
      FROM live l JOIN clients k ON k."id" = l."oauthClientId"
      GROUP BY k."family"
    ),
    blocked AS (
      SELECT DISTINCT ON (k."family") k."family", b."id"
      FROM blocks b JOIN clients k ON k."id" = b."oauthClientId"
      ORDER BY k."family", b."createdAt", b."id"
    )
    SELECT f."id", f."displayName", f."selfReportedName", f."kind"::text AS "kind",
      COALESCE(n."memberCount", 0) AS "memberCount",
      b."id" AS "blockId"
    FROM families f
    LEFT JOIN counts n ON n."family" = f."family"
    LEFT JOIN blocked b ON b."family" = f."family"
    ORDER BY f."displayName" NULLS LAST, f."id"`;
}

export type McpConnectionCursor = { userId: string; familyKey: string };

export type McpConnectionListItem = {
  userId: string;
  /** False for a person removed from the organization whose connection block is kept; only the id is shown then. */
  isMember: boolean;
  userName: string | null;
  userEmail: string | null;
  oauthClientId: string;
  clientDisplayName: string | null;
  clientSelfReportedName: string | null;
  firstConnectedAt: Date | null;
  block: {
    id: string;
    scope: "CONNECTION" | "ORGANIZATION_CLIENT";
    blockedById: string | null;
    blockedByName: string | null;
    blockedAt: Date;
  } | null;
};

export async function listMcpConnections(
  organizationId: string,
  cursor: McpConnectionCursor | null,
  db: PrismaClientOrTransaction = prisma,
  pageSize = 50
): Promise<{ connections: McpConnectionListItem[]; nextCursor: McpConnectionCursor | null }> {
  const after = cursor
    ? Prisma.sql`WHERE (p."userId", p."family") > (${cursor.userId}, ${cursor.familyKey})`
    : Prisma.empty;
  const rows = await db.$queryRaw<
    (Omit<McpConnectionListItem, "block"> & {
      family: string;
      blockId: string | null;
      blockScope: "CONNECTION" | "ORGANIZATION_CLIENT" | null;
      blockedById: string | null;
      blockedByName: string | null;
      blockedAt: Date | null;
    })[]
  >`
    WITH live AS (
      SELECT g."userId", COALESCE(gc."familyKey", gc."id") AS "family",
        min(g."createdAt") AS "firstConnectedAt",
        (array_agg(g."oauthClientId" ORDER BY g."createdAt" DESC, g."oauthClientId"))[1] AS "oauthClientId"
      FROM (${liveGrants(organizationId)}) g
      JOIN ${sqlDatabaseSchema}."OAuthClient" gc ON gc."id" = g."oauthClientId"
      GROUP BY g."userId", COALESCE(gc."familyKey", gc."id")
    ),
    blocks AS (
      SELECT b.*, COALESCE(bc."familyKey", bc."id") AS "family"
      FROM ${sqlDatabaseSchema}."McpClientBlock" b
      JOIN ${sqlDatabaseSchema}."OAuthClient" bc ON bc."id" = b."oauthClientId"
      WHERE b."organizationId" = ${organizationId}
    ),
    connection_blocks AS (
      SELECT DISTINCT ON ("userId", "family") * FROM blocks WHERE "scope" = 'CONNECTION'
      ORDER BY "userId", "family", "createdAt", "id"
    ),
    client_blocks AS (
      SELECT DISTINCT ON ("family") * FROM blocks WHERE "scope" = 'ORGANIZATION_CLIENT'
      ORDER BY "family", "createdAt", "id"
    ),
    pairs AS (
      SELECT "userId", "family" FROM live
      UNION
      SELECT "userId", "family" FROM connection_blocks
    )
    SELECT p."userId", p."family", (m."id" IS NOT NULL) AS "isMember",
      CASE WHEN m."id" IS NOT NULL THEN COALESCE(u."displayName", u."name") END AS "userName",
      CASE WHEN m."id" IS NOT NULL THEN u."email" END AS "userEmail",
      c."id" AS "oauthClientId", c."displayName" AS "clientDisplayName",
      c."selfReportedName" AS "clientSelfReportedName", l."firstConnectedAt",
      COALESCE(cb."id", ob."id") AS "blockId",
      COALESCE(cb."scope", ob."scope")::text AS "blockScope",
      COALESCE(cb."blockedById", ob."blockedById") AS "blockedById",
      COALESCE(bu."displayName", bu."name", bu."email") AS "blockedByName",
      COALESCE(cb."createdAt", ob."createdAt") AS "blockedAt"
    FROM pairs p
    JOIN ${sqlDatabaseSchema}."User" u ON u."id" = p."userId"
    LEFT JOIN ${sqlDatabaseSchema}."OrgMember" m ON m."userId" = p."userId" AND m."organizationId" = ${organizationId}
    LEFT JOIN live l ON l."userId" = p."userId" AND l."family" = p."family"
    LEFT JOIN connection_blocks cb ON cb."userId" = p."userId" AND cb."family" = p."family"
    LEFT JOIN client_blocks ob ON ob."family" = p."family"
    JOIN ${sqlDatabaseSchema}."OAuthClient" c ON c."id" = COALESCE(l."oauthClientId", cb."oauthClientId")
    LEFT JOIN ${sqlDatabaseSchema}."User" bu ON bu."id" = COALESCE(cb."blockedById", ob."blockedById")
    ${after}
    ORDER BY p."userId", p."family"
    LIMIT ${pageSize + 1}`;

  const page = rows.slice(0, pageSize);
  const last = page.at(-1);
  return {
    connections: page.map(
      ({
        family: _family,
        blockId,
        blockScope,
        blockedById,
        blockedByName,
        blockedAt,
        ...connection
      }) => ({
        ...connection,
        block:
          blockId && blockScope && blockedAt
            ? { id: blockId, scope: blockScope, blockedById, blockedByName, blockedAt }
            : null,
      })
    ),
    nextCursor:
      rows.length > pageSize && last ? { userId: last.userId, familyKey: last.family } : null,
  };
}

/**
 * For each of the user's OAuth clients, the titles of the organizations the user belongs to that
 * block it for them: their own connection block, or a block of the client for every member.
 */
export async function mcpBlockingOrganizations(
  userId: string,
  oauthClientIds: string[],
  db: PrismaClientOrTransaction = prisma
): Promise<Map<string, string[]>> {
  if (oauthClientIds.length === 0) return new Map();
  const rows = await db.$queryRaw<{ oauthClientId: string; title: string }[]>`
    SELECT DISTINCT c."id" AS "oauthClientId", o."title"
    FROM ${sqlDatabaseSchema}."McpClientBlock" b
    JOIN ${sqlDatabaseSchema}."Organization" o ON o."id" = b."organizationId" AND o."deletedAt" IS NULL
    JOIN ${sqlDatabaseSchema}."OrgMember" m ON m."organizationId" = o."id" AND m."userId" = ${userId}
    JOIN ${sqlDatabaseSchema}."OAuthClient" bc ON bc."id" = b."oauthClientId"
    JOIN ${sqlDatabaseSchema}."OAuthClient" c ON COALESCE(c."familyKey", c."id") = COALESCE(bc."familyKey", bc."id")
    WHERE c."id" = ANY(${oauthClientIds}::text[])
      AND (
        (b."scope" = 'ORGANIZATION_CLIENT' AND b."scopeKey" = '*')
        OR (b."scope" = 'CONNECTION' AND b."scopeKey" = ${userId})
      )
    ORDER BY o."title"`;
  const byClient = new Map<string, string[]>();
  for (const { oauthClientId, title } of rows) {
    byClient.set(oauthClientId, [...(byClient.get(oauthClientId) ?? []), title]);
  }
  return byClient;
}
