import { Prisma, $transaction as realTransaction } from "@trigger.dev/database";
import type { PrismaClient } from "@trigger.dev/database";
import { postgresTest } from "@internal/testcontainers";
import { describe, expect, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

const db = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));

vi.mock("~/services/routeBuilders/dashboardBuilder", () => ({
  dashboardAction: (_options: unknown, handler: unknown) => handler,
  dashboardLoader: (_options: unknown, handler: unknown) => handler,
}));

vi.mock("~/db.server", () => ({
  get prisma() {
    return db.client;
  },
  get $replica() {
    return db.client;
  },
  get webhookPrisma() {
    return db.client;
  },
  get webhookReplica() {
    return db.client;
  },
  get webhookPartitionPrisma() {
    return db.client;
  },
  get sqlDatabaseSchema() {
    return Prisma.sql([`public`]);
  },
  $transaction: (client: PrismaClient, nameOrFn: unknown, fnOrOptions?: unknown) => {
    const fn = (typeof nameOrFn === "function" ? nameOrFn : fnOrOptions) as Parameters<
      typeof realTransaction
    >[1];
    return realTransaction(client, fn, () => {});
  },
}));

import { mcpWriteToolCatalogue } from "~/mcp/policy/catalogue.server";
import { accessAction, accessLoader } from "~/mcp/policy/accessPage.server";
import { canUseRemoteMcp } from "~/v3/canUseRemoteMcp.server";
import { commitImpersonationSession, setImpersonationId } from "~/services/impersonation.server";
import { MFA_VERIFIED_AT_SESSION_KEY } from "~/services/mfa/mfaPolicy.server";
import { commitSession, getSession } from "~/services/sessionStorage.server";

type Handler = (args: {
  request: Request;
  params: { organizationSlug: string };
  context: { organizationId?: string };
  user: { id: string };
}) => Promise<Response>;

const open = { mcpServerEnabled: true, canUseRemoteMcp, remoteMcpOpen: () => true };
const loader = accessLoader(open);
const action = accessAction(open);

const suffix = () => Math.random().toString(36).slice(2, 10);

// An organization whose owner has MFA and one member who connected an MCP client.
async function seed(prisma: PrismaClient) {
  db.client = prisma;
  const owner = await prisma.user.create({
    data: {
      email: `owner-${suffix()}@test.local`,
      authenticationMethod: "MAGIC_LINK",
      mfaEnabledAt: new Date(),
    },
  });
  const member = await prisma.user.create({
    data: { email: `member-${suffix()}@test.local`, authenticationMethod: "MAGIC_LINK" },
  });
  const slug = suffix();
  const org = await prisma.organization.create({
    data: {
      title: slug,
      slug,
      featureFlags: { hasRemoteMcp: true },
      members: {
        create: [
          { userId: owner.id, role: "ADMIN" },
          { userId: member.id, role: "MEMBER" },
        ],
      },
    },
  });
  const client = await prisma.oAuthClient.create({
    data: { clientId: `client-${suffix()}`, kind: "DCR", displayName: "Claude" },
  });
  const grant = await prisma.personalAccessToken.create({
    data: {
      name: "grant",
      userId: member.id,
      oauthClientId: client.id,
      encryptedToken: {},
      obfuscatedToken: "tr_pat_xxxx",
      hashedToken: suffix(),
      expiresAt: new Date(Date.now() + 86_400_000),
      lastAccessedAt: new Date(),
    },
  });
  return { owner, member, org, client, grant };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

async function mfaCookie() {
  const session = await getSession();
  session.set(MFA_VERIFIED_AT_SESSION_KEY, Date.now());
  return (await commitSession(session)).split(";")[0];
}

async function impersonationCookie(userId: string, orgSlug: string) {
  const session = await setImpersonationId(userId, new Request("http://localhost:3030/"), {
    organizationSlugs: [orgSlug],
  });
  return (await commitImpersonationSession(session)).split(";")[0];
}

const run = ({ owner, org }: Seeded, fields: Record<string, string>, cookie?: string) => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return (action as unknown as Handler)({
    request: new Request(`http://localhost:3030/orgs/${org.slug}/settings/access`, {
      method: "POST",
      body,
      headers: cookie ? { Cookie: cookie } : {},
    }),
    params: { organizationSlug: org.slug },
    context: { organizationId: org.id },
    user: { id: owner.id },
  }).then(
    (response) => response,
    (thrown: unknown) => thrown as Response
  );
};

async function load({ owner, org }: Seeded) {
  const response = await (loader as unknown as Handler)({
    request: new Request(`http://localhost:3030/orgs/${org.slug}/settings/access`),
    params: { organizationSlug: org.slug },
    context: { organizationId: org.id },
    user: { id: owner.id },
  });
  return (await response.json()) as {
    mcpAccess: {
      allowMcp: boolean;
      revision: string;
      connections: {
        userId: string;
        oauthClientId: string;
        isMember: boolean;
        userName: string | null;
        userEmail: string | null;
        block: unknown;
      }[];
    };
  };
}

async function stateOf(prisma: PrismaClient, organizationId: string) {
  const [policy, blocks] = await Promise.all([
    prisma.mcpOrganizationPolicy.findFirst({
      where: { organizationId },
      select: { allowMcp: true, allowConnections: true, allowPersonalTokens: true },
    }),
    prisma.mcpClientBlock.findMany({
      where: { organizationId },
      select: { scope: true, userId: true, oauthClientId: true },
    }),
  ]);
  return { policy, blocks };
}

const blockClient = (prisma: PrismaClient, s: Seeded) =>
  prisma.mcpClientBlock.create({
    data: {
      organizationId: s.org.id,
      scope: "ORGANIZATION_CLIENT",
      oauthClientId: s.client.id,
      scopeKey: "*",
      blockedById: s.owner.id,
    },
  });

const blockConnection = (prisma: PrismaClient, s: Seeded) =>
  prisma.mcpClientBlock.create({
    data: {
      organizationId: s.org.id,
      scope: "CONNECTION",
      userId: s.member.id,
      oauthClientId: s.client.id,
      scopeKey: s.member.id,
      blockedById: s.owner.id,
    },
  });

const NOT_CONNECTED = "This client is not connected in this organization.";
const CONFLICT = "This setting was changed by someone else. Reload and try again.";

const INTENTS = ["setMcpSwitch", "blockConnection", "unblock"] as const;

// A valid request for each intent; unblock gets a block to remove.
async function validFields(prisma: PrismaClient, s: Seeded, intent: (typeof INTENTS)[number]) {
  switch (intent) {
    case "setMcpSwitch":
      return { name: "allowMcp", enabled: "false", revision: "" };
    case "blockConnection":
      return { oauthClientId: s.client.id, userId: s.member.id };
    case "unblock":
      return { blockId: (await blockConnection(prisma, s)).id };
  }
}

describe("Access settings, remote MCP access", () => {
  postgresTest.for(INTENTS)(
    "%s asks for MFA first when the organization requires it",
    async (intent, { prisma }) => {
      const s = await seed(prisma);
      await prisma.organization.update({
        where: { id: s.org.id },
        data: { mfaStepUpActions: ["organizationSecurity"] },
      });
      const fields = await validFields(prisma, s, intent);
      const before = await stateOf(prisma, s.org.id);

      const response = await run(s, { intent, ...fields });

      expect(response.headers.get("Location")).toMatch(/^\/mfa\/verify/);
      expect(await stateOf(prisma, s.org.id)).toEqual(before);
    }
  );

  postgresTest.for(INTENTS)("%s is refused while impersonating", async (intent, { prisma }) => {
    const s = await seed(prisma);
    const fields = await validFields(prisma, s, intent);
    const before = await stateOf(prisma, s.org.id);
    const cookie = `${await impersonationCookie(s.owner.id, s.org.slug)}; ${await mfaCookie()}`;

    const response = await run(s, { intent, ...fields }, cookie);

    expect(await response.json()).toEqual({ ok: false });
    expect(await stateOf(prisma, s.org.id)).toEqual(before);
  });

  postgresTest.for(["allowConnections", "allowPersonalTokens", "allowEverything"])(
    "refuses the %s switch and writes nothing",
    async (name, { prisma }) => {
      const s = await seed(prisma);
      await prisma.mcpOrganizationPolicy.create({ data: { organizationId: s.org.id } });
      const before = await stateOf(prisma, s.org.id);

      const response = await run(
        s,
        {
          intent: "setMcpSwitch",
          name,
          enabled: "false",
          revision: (await load(s)).mcpAccess.revision,
        },
        await mfaCookie()
      );

      expect(response.status).toBe(400);
      expect(await stateOf(prisma, s.org.id)).toEqual(before);
    }
  );

  postgresTest("refuses a switch change bound to an earlier revision", async ({ prisma }) => {
    const s = await seed(prisma);
    const cookie = await mfaCookie();
    const set = (name: string, enabled: string, revision: string) =>
      run(s, { intent: "setMcpSwitch", name, enabled, revision }, cookie);
    await set("allowMcp", "false", "");
    const earlier = (await load(s)).mcpAccess.revision;
    await set("allowMcp", "true", earlier);

    const response = await set("allowMcp", "false", earlier);

    expect(await response.json()).toEqual({ ok: false, error: CONFLICT });
    expect((await stateOf(prisma, s.org.id)).policy).toEqual({
      allowMcp: true,
      allowConnections: true,
      allowPersonalTokens: true,
    });
  });

  postgresTest("refuses a switch change from a stale page", async ({ prisma }) => {
    const s = await seed(prisma);
    const cookie = await mfaCookie();
    await run(
      s,
      { intent: "setMcpSwitch", name: "allowMcp", enabled: "false", revision: "" },
      cookie
    );

    const response = await run(
      s,
      { intent: "setMcpSwitch", name: "allowMcp", enabled: "true", revision: "" },
      cookie
    );

    expect(await response.json()).toEqual({ ok: false, error: CONFLICT });
    expect((await stateOf(prisma, s.org.id)).policy).toEqual({
      allowMcp: false,
      allowConnections: true,
      allowPersonalTokens: true,
    });
  });

  postgresTest("never touches another organization's settings", async ({ prisma }) => {
    const s = await seed(prisma);
    const other = await seed(prisma);
    const otherBlock = await blockConnection(prisma, other);
    const cookie = await mfaCookie();

    await run(
      s,
      {
        intent: "blockConnection",
        oauthClientId: other.client.id,
        userId: other.member.id,
        organizationId: other.org.id,
      },
      cookie
    );
    const unblocked = await run(
      s,
      { intent: "unblock", blockId: otherBlock.id, organizationId: other.org.id },
      cookie
    );

    expect(await unblocked.json()).toEqual({ ok: false, error: CONFLICT });
    expect((await stateOf(prisma, other.org.id)).blocks).toEqual([
      { scope: "CONNECTION", userId: other.member.id, oauthClientId: other.client.id },
    ]);
    expect((await stateOf(prisma, s.org.id)).blocks).toEqual([]);
  });

  postgresTest.for(["blockClient", "blockClientById"])(
    "refuses the removed %s intent",
    async (intent, { prisma }) => {
      const s = await seed(prisma);

      const response = await run(
        s,
        { intent, oauthClientId: s.client.id, clientId: s.client.clientId },
        await mfaCookie()
      );

      expect(response.status).toBe(400);
      expect((await stateOf(prisma, s.org.id)).blocks).toEqual([]);
    }
  );

  postgresTest("leaves a client-wide block in place", async ({ prisma }) => {
    const s = await seed(prisma);
    const clientWide = await blockClient(prisma, s);

    const response = await run(s, { intent: "unblock", blockId: clientWide.id }, await mfaCookie());

    expect(await response.json()).toEqual({ ok: false, error: CONFLICT });
    expect((await stateOf(prisma, s.org.id)).blocks).toEqual([
      { scope: "ORGANIZATION_CLIENT", userId: null, oauthClientId: s.client.id },
    ]);
  });

  postgresTest("answers neutrally when blocking a non-member's connection", async ({ prisma }) => {
    const s = await seed(prisma);
    const other = await seed(prisma);
    await prisma.personalAccessToken.update({
      where: { id: other.grant.id },
      data: { oauthClientId: s.client.id },
    });

    const response = await run(
      s,
      { intent: "blockConnection", oauthClientId: s.client.id, userId: other.member.id },
      await mfaCookie()
    );

    expect(await response.json()).toEqual({ ok: false, error: NOT_CONNECTED });
    expect((await stateOf(prisma, s.org.id)).blocks).toEqual([]);
  });

  postgresTest(
    "answers neutrally for a client only a removed member connected",
    async ({ prisma }) => {
      const s = await seed(prisma);
      await prisma.orgMember.deleteMany({
        where: { organizationId: s.org.id, userId: s.member.id },
      });

      const response = await run(
        s,
        { intent: "blockConnection", oauthClientId: s.client.id, userId: s.member.id },
        await mfaCookie()
      );

      expect(await response.json()).toEqual({ ok: false, error: NOT_CONNECTED });
      expect((await stateOf(prisma, s.org.id)).blocks).toEqual([]);
    }
  );

  postgresTest("shows a former member's connection without who they are", async ({ prisma }) => {
    const s = await seed(prisma);
    await prisma.user.update({ where: { id: s.member.id }, data: { name: "Former Member" } });
    await prisma.mcpClientBlock.create({
      data: {
        organizationId: s.org.id,
        scope: "CONNECTION",
        userId: s.member.id,
        oauthClientId: s.client.id,
        scopeKey: s.member.id,
        blockedById: s.owner.id,
      },
    });
    await prisma.orgMember.deleteMany({ where: { organizationId: s.org.id, userId: s.member.id } });

    const page = await load(s);

    expect(page.mcpAccess.connections).toMatchObject([
      { userId: s.member.id, isMember: false, userName: null, userEmail: null },
    ]);
    const json = JSON.stringify(page);
    expect(json).not.toContain("Former Member");
    expect(json).not.toContain(s.member.email);
  });

  postgresTest("sends nothing about a blocker or changer who has left", async ({ prisma }) => {
    const s = await seed(prisma);
    const leaver = await prisma.user.create({
      data: {
        email: `leaver-${suffix()}@test.local`,
        name: "Leaver Name",
        authenticationMethod: "MAGIC_LINK",
        orgMemberships: { create: { organizationId: s.org.id, role: "ADMIN" } },
      },
    });
    await prisma.mcpClientBlock.create({
      data: {
        organizationId: s.org.id,
        scope: "CONNECTION",
        userId: s.member.id,
        oauthClientId: s.client.id,
        scopeKey: s.member.id,
        blockedById: leaver.id,
      },
    });
    await prisma.mcpToolPolicy.create({
      data: {
        organizationId: s.org.id,
        toolName: "cancel_run",
        mode: "SKIP",
        updatedById: leaver.id,
      },
    });
    await prisma.orgMember.deleteMany({ where: { organizationId: s.org.id, userId: leaver.id } });

    const json = JSON.stringify(await load(s));

    expect(json).toContain(s.member.id);
    for (const leaked of [leaver.id, leaver.email, "Leaver Name"]) {
      expect(json).not.toContain(leaked);
    }
  });

  postgresTest("answers neutrally for a client not connected here", async ({ prisma }) => {
    const s = await seed(prisma);
    const stranger = await prisma.oAuthClient.create({
      data: { clientId: `client-${suffix()}`, kind: "CIMD" },
    });

    const response = await run(
      s,
      { intent: "blockConnection", oauthClientId: stranger.id, userId: s.member.id },
      await mfaCookie()
    );

    expect(await response.json()).toEqual({ ok: false, error: NOT_CONNECTED });
    expect((await stateOf(prisma, s.org.id)).blocks).toEqual([]);
  });

  postgresTest("shows the access switch and connections, nothing more", async ({ prisma }) => {
    const s = await seed(prisma);

    const { mcpAccess } = await load(s);

    expect(mcpAccess.allowMcp).toBe(true);
    expect(mcpAccess).not.toHaveProperty("switches");
    expect(mcpAccess).not.toHaveProperty("clients");
    expect(mcpAccess.connections).toMatchObject([
      { userId: s.member.id, oauthClientId: s.client.id, block: null },
    ]);
    const json = JSON.stringify(mcpAccess);
    for (const key of ["lastAccessedAt", "lastUsedAt", "expiresAt", "scope"]) {
      expect(json).not.toContain(`"${key}":`);
    }
  });

  postgresTest("shows MCP access as off once it is turned off", async ({ prisma }) => {
    const s = await seed(prisma);
    await run(
      s,
      { intent: "setMcpSwitch", name: "allowMcp", enabled: "false", revision: "" },
      await mfaCookie()
    );

    expect((await load(s)).mcpAccess.allowMcp).toBe(false);
  });

  postgresTest(
    "an area change leaves rows already on the chosen side as they are",
    async ({ prisma }) => {
      const s = await seed(prisma);
      const runsTools = mcpWriteToolCatalogue()
        .filter((t) => t.area === "runs" && t.approval === "configurable" && t.orgConfigurable)
        .map((t) => t.name);
      const at = new Date("2026-01-01T00:00:00.000Z");
      const stored = (toolName: string, mode: "ASK" | "SKIP") =>
        prisma.mcpToolPolicy.create({
          data: {
            organizationId: s.org.id,
            toolName,
            mode,
            updatedById: s.member.id,
            updatedAt: at,
          },
        });
      await stored("cancel_run", "SKIP");
      await stored("add_run_tags", "ASK");
      const revisions = Object.fromEntries(
        runsTools.map((tool) => [
          tool,
          tool === "cancel_run" || tool === "add_run_tags" ? at.toISOString() : "",
        ])
      );

      const response = await run(
        s,
        {
          intent: "setAreaConfirmation",
          area: "runs",
          to: "ask",
          revisions: JSON.stringify(revisions),
        },
        await mfaCookie()
      );

      expect(response.status).toBe(200);
      const rows = await prisma.mcpToolPolicy.findMany({
        where: { organizationId: s.org.id },
        select: { toolName: true, mode: true, updatedById: true, updatedAt: true },
        orderBy: { toolName: "asc" },
      });
      expect(
        rows.map(({ updatedAt, ...row }) => ({
          ...row,
          kept: updatedAt.getTime() === at.getTime(),
        }))
      ).toEqual([
        { toolName: "add_run_tags", mode: "ASK", updatedById: s.member.id, kept: true },
        { toolName: "cancel_run", mode: "ASK", updatedById: s.owner.id, kept: false },
      ]);
    }
  );

  postgresTest(
    "an area change refuses a stale row that is already on the chosen side",
    async ({ prisma }) => {
      const s = await seed(prisma);
      const runsTools = mcpWriteToolCatalogue()
        .filter((t) => t.area === "runs" && t.approval === "configurable" && t.orgConfigurable)
        .map((t) => t.name);
      await prisma.mcpToolPolicy.create({
        data: { organizationId: s.org.id, toolName: "add_run_tags", mode: "ASK" },
      });
      const revisions = Object.fromEntries(runsTools.map((tool) => [tool, ""]));
      const before = await prisma.mcpToolPolicy.findMany({ where: { organizationId: s.org.id } });

      const response = await run(
        s,
        {
          intent: "setAreaConfirmation",
          area: "runs",
          to: "ask",
          revisions: JSON.stringify(revisions),
        },
        await mfaCookie()
      );

      expect(await response.json()).toEqual({ ok: false, error: CONFLICT });
      expect(await prisma.mcpToolPolicy.findMany({ where: { organizationId: s.org.id } })).toEqual(
        before
      );
    }
  );
});
