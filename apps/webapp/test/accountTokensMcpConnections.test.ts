import type { OAuthClientKind, PrismaClient } from "@trigger.dev/database";
import { postgresTest } from "@internal/testcontainers";
import { describe, expect, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

const db = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));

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

import { loader } from "~/routes/account.tokens/route";
import { commitSession, getSession } from "~/services/sessionStorage.server";
import { testSqlDatabaseSchema } from "./helpers/sqlDatabaseSchema";

const suffix = () => Math.random().toString(36).slice(2, 10);

async function createUser(prisma: PrismaClient) {
  return prisma.user.create({
    data: { email: `${suffix()}@test.local`, authenticationMethod: "MAGIC_LINK" },
  });
}

async function createClient(
  prisma: PrismaClient,
  client: { kind: OAuthClientKind; displayName?: string; selfReportedName?: string }
) {
  return prisma.oAuthClient.create({ data: { clientId: `client-${suffix()}`, ...client } });
}

async function createToken(
  prisma: PrismaClient,
  userId: string,
  name: string,
  extra: { oauthClientId?: string; revokedAt?: Date } = {}
) {
  return prisma.personalAccessToken.create({
    data: {
      name,
      userId,
      encryptedToken: {},
      obfuscatedToken: "tr_pat_xxxx",
      hashedToken: suffix(),
      ...extra,
    },
  });
}

type ListedToken = {
  name: string;
  mcpClient: {
    kind: OAuthClientKind;
    name: string | null;
    displayName: string | null;
    selfReportedName: string | null;
    selfReported: boolean;
  } | null;
};

async function loadTokens(prisma: PrismaClient, userId: string) {
  db.client = prisma;
  const session = await getSession();
  session.set("user", { userId });
  const cookie = (await commitSession(session)).split(";")[0];
  const response = (await loader({
    request: new Request("http://localhost:3030/account/tokens", { headers: { Cookie: cookie } }),
    params: {},
    context: {},
  } as Parameters<typeof loader>[0])) as Response;
  const { personalAccessTokens } = (await response.json()) as {
    personalAccessTokens: (ListedToken & { blockedIn: string[] })[];
  };
  return personalAccessTokens;
}

async function listTokens(prisma: PrismaClient, userId: string) {
  return new Map((await loadTokens(prisma, userId)).map((token) => [token.name, token.mcpClient]));
}

describe("account tokens page, MCP connections", () => {
  postgresTest(
    "marks a connection with its client and leaves a plain token alone",
    async ({ prisma }) => {
      db.client = prisma;
      const user = await createUser(prisma);
      const client = await createClient(prisma, {
        kind: "PREREGISTERED",
        displayName: "Claude",
        selfReportedName: "Totally Claude",
      });
      await createToken(prisma, user.id, "grant", { oauthClientId: client.id });
      await createToken(prisma, user.id, "cli");

      const tokens = await listTokens(prisma, user.id);

      expect(tokens.get("grant")).toMatchObject({
        kind: "PREREGISTERED",
        name: "Claude",
        selfReported: false,
      });
      expect(tokens.get("cli")).toBeNull();
    }
  );

  postgresTest("flags a name only the client reported", async ({ prisma }) => {
    db.client = prisma;
    const user = await createUser(prisma);
    const client = await createClient(prisma, {
      kind: "DCR",
      selfReportedName: "<b>Trust me</b>",
    });
    await createToken(prisma, user.id, "grant", { oauthClientId: client.id });

    const tokens = await listTokens(prisma, user.id);

    expect(tokens.get("grant")).toMatchObject({
      kind: "DCR",
      name: "<b>Trust me</b>",
      displayName: null,
      selfReportedName: "<b>Trust me</b>",
      selfReported: true,
    });
  });

  postgresTest(
    "shows invisible characters in a client and token name as escapes",
    async ({ prisma }) => {
      db.client = prisma;
      const user = await createUser(prisma);
      const client = await createClient(prisma, {
        kind: "DCR",
        selfReportedName: "a\u{202E}b\u{200B}c\\u202e",
      });
      await createToken(prisma, user.id, "x\u{202E}y (MCP)", { oauthClientId: client.id });
      await createToken(prisma, user.id, "own\u{200B}name");

      const tokens = await loadTokens(prisma, user.id);

      const rows = tokens.map((t) => [t.name, t.mcpClient?.name ?? null] as const);
      expect(rows.sort(([a], [b]) => a.localeCompare(b))).toEqual(
        [
          ["x\\u202ey (MCP)", "a\\u202eb\\u200bc\\\\u202e"],
          ["own\u{200B}name", null],
        ].sort(([a], [b]) => a!.localeCompare(b!))
      );
    }
  );

  postgresTest("lists neither revoked connections nor another user's", async ({ prisma }) => {
    db.client = prisma;
    const user = await createUser(prisma);
    const other = await createUser(prisma);
    const client = await createClient(prisma, { kind: "CIMD", displayName: "Cursor" });
    await createToken(prisma, user.id, "revoked", {
      oauthClientId: client.id,
      revokedAt: new Date(),
    });
    await createToken(prisma, other.id, "theirs", { oauthClientId: client.id });

    expect([...(await listTokens(prisma, user.id)).keys()]).toEqual([]);
  });

  postgresTest(
    "names only the user's organizations that block a connection",
    async ({ prisma }) => {
      db.client = prisma;
      const user = await createUser(prisma);
      const colleague = await createUser(prisma);
      const org = (title: string, memberIds: string[], deletedAt?: Date) =>
        prisma.organization.create({
          data: {
            title,
            slug: suffix(),
            deletedAt,
            members: { create: memberIds.map((userId) => ({ userId })) },
          },
        });
      const mine = await org("Mine", [user.id, colleague.id]);
      const notMine = await org("Not mine", [colleague.id]);
      const gone = await org("Gone", [user.id], new Date());
      const client = (name: string) => createClient(prisma, { kind: "DCR", displayName: name });
      const blocked = await client("Blocked");
      const forEveryone = await client("For everyone");
      const colleagues = await client("Colleague's");
      const free = await client("Free");
      for (const [name, oauthClientId] of [
        ["blocked", blocked.id],
        ["for-everyone", forEveryone.id],
        ["colleagues", colleagues.id],
        ["free", free.id],
      ] as const) {
        await createToken(prisma, user.id, name, { oauthClientId });
      }
      await createToken(prisma, user.id, "cli");
      const block = (
        organizationId: string,
        oauthClientId: string,
        scope: "CONNECTION" | "ORGANIZATION_CLIENT",
        blockedUserId?: string
      ) =>
        prisma.mcpClientBlock.create({
          data: {
            organizationId,
            scope,
            oauthClientId,
            userId: blockedUserId,
            scopeKey: blockedUserId ?? "*",
          },
        });
      await block(mine.id, blocked.id, "CONNECTION", user.id);
      await block(notMine.id, blocked.id, "CONNECTION", user.id);
      await block(gone.id, blocked.id, "CONNECTION", user.id);
      await block(mine.id, forEveryone.id, "ORGANIZATION_CLIENT");
      await block(mine.id, colleagues.id, "CONNECTION", colleague.id);

      const tokens = await loadTokens(prisma, user.id);

      expect(Object.fromEntries(tokens.map((t) => [t.name, t.blockedIn]))).toEqual({
        blocked: ["Mine"],
        "for-everyone": ["Mine"],
        colleagues: [],
        free: [],
        cli: [],
      });
      expect(JSON.stringify(tokens)).not.toContain(blocked.id);
    }
  );

  postgresTest(
    "lists the tokens without block markers when blocks can't be read",
    async ({ prisma }) => {
      db.client = prisma;
      const user = await createUser(prisma);
      const client = await createClient(prisma, { kind: "DCR", displayName: "Claude" });
      await createToken(prisma, user.id, "grant", { oauthClientId: client.id });
      await createToken(prisma, user.id, "cli");
      await prisma.$executeRawUnsafe(`DROP TABLE "McpClientBlock"`);

      const tokens = await loadTokens(prisma, user.id);

      expect(Object.fromEntries(tokens.map((t) => [t.name, t.blockedIn]))).toEqual({
        grant: [],
        cli: [],
      });
    }
  );
});
