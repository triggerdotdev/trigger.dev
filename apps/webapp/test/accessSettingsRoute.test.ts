import { Prisma, $transaction as realTransaction } from "@trigger.dev/database";
import type { PrismaClient } from "@trigger.dev/database";
import { postgresTest } from "@internal/testcontainers";
import { describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

const db = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));

vi.mock("~/services/routeBuilders/dashboardBuilder", () => ({
  dashboardAction: (options: unknown, handler: object) => Object.assign(handler, { options }),
  dashboardLoader: (options: unknown, handler: object) => Object.assign(handler, { options }),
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

import { listToolConfirmationModes } from "~/mcp/policy/toolPolicy.server";
import { mcpWriteToolCatalogue } from "~/mcp/policy/catalogue.server";
import { accessPageContext as context } from "~/mcp/policy/accessContext.server";
import { accessAction, accessLoader } from "~/mcp/policy/accessPage.server";
import { canUseRemoteMcp } from "~/v3/canUseRemoteMcp.server";
import * as security from "~/routes/_app.orgs.$organizationSlug.settings.security/route";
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
const disabled = {
  loader: accessLoader({ ...open, mcpServerEnabled: false }),
  action: accessAction({ ...open, mcpServerEnabled: false }),
};
const closed = {
  loader: accessLoader({ ...open, remoteMcpOpen: () => false }),
  action: accessAction({ ...open, remoteMcpOpen: () => false }),
};
// The global switch off, the surface closed, or on for an organization without the feature flag.
const offCases = [
  { handlers: disabled, featureFlags: { hasRemoteMcp: true } },
  { handlers: closed, featureFlags: { hasRemoteMcp: true } },
  { handlers: { loader, action }, featureFlags: {} },
];

async function seed(prisma: PrismaClient, featureFlags: object = { hasRemoteMcp: true }) {
  db.client = prisma;
  const suffix = Math.random().toString(36).slice(2, 10);
  const owner = await prisma.user.create({
    data: {
      email: `owner-${suffix}@test.local`,
      authenticationMethod: "MAGIC_LINK",
      mfaEnabledAt: new Date(),
    },
  });
  const org = await prisma.organization.create({
    data: {
      title: suffix,
      slug: suffix,
      featureFlags,
      members: { create: { userId: owner.id, role: "ADMIN" } },
    },
  });
  return { owner, org };
}

async function mfaCookie(agoMs = 0) {
  const session = await getSession();
  session.set(MFA_VERIFIED_AT_SESSION_KEY, Date.now() - agoMs);
  return (await commitSession(session)).split(";")[0];
}

const requireSecurityStepUp = (prisma: PrismaClient, organizationId: string) =>
  prisma.organization.update({
    where: { id: organizationId },
    data: { mfaStepUpActions: ["organizationSecurity"], mfaStepUpWindowMinutes: 5 },
  });

async function impersonationCookie(userId: string, orgSlug: string) {
  const session = await setImpersonationId(userId, new Request("http://localhost:3030/"), {
    organizationSlugs: [orgSlug],
  });
  return (await commitImpersonationSession(session)).split(";")[0];
}

function post(slug: string, fields: Record<string, string>, cookie?: string) {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  return new Request(`http://localhost:3030/orgs/${slug}/settings/access`, {
    method: "POST",
    body,
    headers: cookie ? { Cookie: cookie } : {},
  });
}

const settle = (promise: Promise<Response>) =>
  promise.then(
    (response) => response,
    (thrown: unknown) => thrown as Response
  );

// Posts the revision a freshly rendered page would hold unless the fields name one.
const run = async (
  { owner, org }: Awaited<ReturnType<typeof seed>>,
  fields: Record<string, string>,
  cookie?: string
) => {
  const stored = (await listToolConfirmationModes(org.id)).get(fields.tool ?? "");
  const revision = stored?.updatedAt.toISOString() ?? "";
  return settle(
    (action as unknown as Handler)({
      request: post(org.slug, { intent: "setToolConfirmation", revision, ...fields }, cookie),
      params: { organizationSlug: org.slug },
      context: { organizationId: org.id },
      user: { id: owner.id },
    })
  );
};

const modesOf = async (organizationId: string) =>
  Object.fromEntries(
    [...(await listToolConfirmationModes(organizationId))].map(([tool, m]) => [tool, m.mode])
  );

const CONFLICT = "This setting was changed by someone else. Reload and try again.";

// What a freshly rendered page shows for an area: each switchable tool's revision.
async function shownRevisions(organizationId: string, area: string) {
  const modes = await listToolConfirmationModes(organizationId);
  return Object.fromEntries(
    mcpWriteToolCatalogue()
      .filter((t) => t.area === area && t.approval === "configurable" && t.orgConfigurable)
      .map((t) => [t.name, modes.get(t.name)?.updatedAt.toISOString() ?? ""])
  );
}

const runArea = (
  { owner, org }: Awaited<ReturnType<typeof seed>>,
  area: string,
  to: string,
  revisions: Record<string, string>,
  cookie?: string
) =>
  settle(
    (action as unknown as Handler)({
      request: post(
        org.slug,
        { intent: "setAreaConfirmation", area, to, revisions: JSON.stringify(revisions) },
        cookie
      ),
      params: { organizationSlug: org.slug },
      context: { organizationId: org.id },
      user: { id: owner.id },
    })
  );

const switchableIn = (area: string) =>
  mcpWriteToolCatalogue()
    .filter((t) => t.area === area && t.approval === "configurable" && t.orgConfigurable)
    .map((t) => t.name)
    .sort();

describe("Access settings", () => {
  it("is gated like the Security page", () => {
    const options = (handler: unknown) =>
      (handler as { options: { authorization: unknown } }).options;
    expect(options(loader).authorization).toEqual(options(security.loader).authorization);
    expect(options(action).authorization).toEqual(options(security.action).authorization);
  });

  postgresTest(
    "redirects the loader to the organization when remote MCP is off for it",
    async ({ prisma }) => {
      for (const { handlers, featureFlags } of offCases) {
        const seeded = await seed(prisma, featureFlags);
        await requireSecurityStepUp(prisma, seeded.org.id);
        const thrown = await settle(
          (handlers.loader as unknown as Handler)({
            request: new Request(`http://localhost:3030/orgs/${seeded.org.slug}/settings/access`),
            params: { organizationSlug: seeded.org.slug },
            context: { organizationId: seeded.org.id },
            user: { id: seeded.owner.id },
          })
        );
        expect(thrown.headers.get("Location")).toBe(`/orgs/${seeded.org.slug}`);
      }
    }
  );

  postgresTest(
    "redirects the action and writes nothing when remote MCP is off for it",
    async ({ prisma }) => {
      for (const { handlers, featureFlags } of offCases) {
        const seeded = await seed(prisma, featureFlags);
        await requireSecurityStepUp(prisma, seeded.org.id);
        const response = await settle(
          (handlers.action as unknown as Handler)({
            request: post(seeded.org.slug, {
              intent: "setToolConfirmation",
              tool: "cancel_run",
              from: "ask",
              to: "skip",
              revision: "",
            }),
            params: { organizationSlug: seeded.org.slug },
            context: { organizationId: seeded.org.id },
            user: { id: seeded.owner.id },
          })
        );
        expect(response.headers.get("Location")).toBe(`/orgs/${seeded.org.slug}`);
        expect(await modesOf(seeded.org.id)).toEqual({});
      }
    }
  );

  postgresTest("shows each tool's mode, ask when nothing is stored", async ({ prisma }) => {
    const seeded = await seed(prisma);
    await run(seeded, { tool: "cancel_run", from: "ask", to: "skip" }, await mfaCookie());

    const response = await (loader as unknown as Handler)({
      request: new Request(`http://localhost:3030/orgs/${seeded.org.slug}/settings/access`),
      params: { organizationSlug: seeded.org.slug },
      context: { organizationId: seeded.org.id },
      user: { id: seeded.owner.id },
    });
    const { areas } = (await response.json()) as {
      areas: { tools: { name: string; mode: string }[] }[];
    };
    const tools = new Map(areas.flatMap((a) => a.tools).map((t) => [t.name, t.mode]));
    expect(tools.get("cancel_run")).toBe("skip");
    expect(tools.get("replay_run")).toBe("ask");
  });

  postgresTest("one MFA check covers several changes inside the window", async ({ prisma }) => {
    const seeded = await seed(prisma);
    await requireSecurityStepUp(prisma, seeded.org.id);
    const cookie = await mfaCookie();

    const first = await run(seeded, { tool: "cancel_run", from: "ask", to: "skip" }, cookie);
    const second = await run(seeded, { tool: "replay_run", from: "ask", to: "skip" }, cookie);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await modesOf(seeded.org.id)).toEqual({ cancel_run: "skip", replay_run: "skip" });
  });

  postgresTest("asks again once the window has passed", async ({ prisma }) => {
    const seeded = await seed(prisma);
    await requireSecurityStepUp(prisma, seeded.org.id);

    const refused = await run(
      seeded,
      { tool: "cancel_run", from: "ask", to: "skip" },
      await mfaCookie(6 * 60_000)
    );

    expect(refused.headers.get("Location")).toMatch(/^\/mfa\/verify/);
    expect(await modesOf(seeded.org.id)).toEqual({});
  });

  postgresTest("asks for no MFA check when the organization requires none", async ({ prisma }) => {
    const seeded = await seed(prisma);

    const response = await run(seeded, { tool: "cancel_run", from: "ask", to: "skip" });

    expect(response.status).toBe(200);
    expect(await modesOf(seeded.org.id)).toEqual({ cancel_run: "skip" });
  });

  postgresTest("ignores an organization id posted in the form", async ({ prisma }) => {
    const seeded = await seed(prisma);
    const other = await seed(prisma);
    const fields = { tool: "cancel_run", from: "ask", to: "skip", organizationId: other.org.id };
    await run(seeded, fields, await mfaCookie());
    expect(await modesOf(seeded.org.id)).toEqual({ cancel_run: "skip" });
    expect(await modesOf(other.org.id)).toEqual({});
  });

  postgresTest("resolves only an organization the user belongs to", async ({ prisma }) => {
    const seeded = await seed(prisma);
    const other = await seed(prisma);
    const session = await getSession();
    session.set("user", { userId: seeded.owner.id });
    const cookie = (await commitSession(session)).split(";")[0];
    const resolve = (slug: string) =>
      context(
        { organizationSlug: slug },
        new Request(`http://localhost:3030/orgs/${slug}/settings/access`, {
          headers: { Cookie: cookie },
        })
      );
    expect(await resolve(seeded.org.slug)).toEqual({ organizationId: seeded.org.id });
    expect(await resolve(other.org.slug)).toEqual({});
  });

  postgresTest("lists only tools the organization can switch", async ({ prisma }) => {
    const seeded = await seed(prisma);
    await prisma.mcpToolPolicy.create({
      data: { organizationId: seeded.org.id, toolName: "delete_alert", mode: "SKIP" },
    });
    const response = await (loader as unknown as Handler)({
      request: new Request(`http://localhost:3030/orgs/${seeded.org.slug}/settings/access`),
      params: { organizationSlug: seeded.org.slug },
      context: { organizationId: seeded.org.id },
      user: { id: seeded.owner.id },
    });
    const { areas } = (await response.json()) as {
      areas: { tools: { name: string }[] }[];
    };
    const tools = areas.flatMap((a) => a.tools);
    const switchable = mcpWriteToolCatalogue()
      .filter((t) => t.approval === "configurable" && t.orgConfigurable)
      .map((t) => t.name);

    expect(tools.map((t) => t.name).sort()).toEqual(switchable.sort());
    expect(tools.map((t) => t.name)).not.toContain("delete_alert");
    expect(tools.map((t) => t.name)).not.toContain("create_project_in_org");
  });

  postgresTest.for(["delete_alert", "no_such_tool", "create_project_in_org"])(
    "refuses %s",
    async (tool, { prisma }) => {
      const seeded = await seed(prisma);
      const response = await run(seeded, { tool, from: "ask", to: "skip" }, await mfaCookie());
      expect(response.status).toBe(400);
      expect(await modesOf(seeded.org.id)).toEqual({});
    }
  );

  postgresTest("refuses a change based on a stale value", async ({ prisma }) => {
    const seeded = await seed(prisma);
    const response = await run(
      seeded,
      { tool: "cancel_run", from: "skip", to: "ask" },
      await mfaCookie()
    );
    expect(await response.json()).toMatchObject({
      ok: false,
      error: "This setting was changed by someone else. Reload and try again.",
    });
    expect(await modesOf(seeded.org.id)).toEqual({});
  });

  postgresTest("binds a change to the revision the page rendered", async ({ prisma }) => {
    const seeded = await seed(prisma);
    const cookie = await mfaCookie();
    const on = { tool: "cancel_run", from: "ask", to: "skip" };
    await run(seeded, on, cookie);
    const back = await run(seeded, { tool: "cancel_run", from: "skip", to: "ask" }, cookie);
    const stale = await run(seeded, { ...on, revision: "" }, cookie);

    expect({
      back: await back.json(),
      stale: await stale.json(),
      modes: await modesOf(seeded.org.id),
    }).toMatchObject({
      back: { ok: true },
      stale: { ok: false },
      modes: { cancel_run: "ask" },
    });
  });

  postgresTest("refuses changes while impersonating", async ({ prisma }) => {
    const seeded = await seed(prisma);
    // A fresh MFA check too, so only the impersonation refusal stands in the way.
    const cookie = `${await impersonationCookie(seeded.owner.id, seeded.org.slug)}; ${await mfaCookie()}`;
    const response = await run(seeded, { tool: "cancel_run", from: "ask", to: "skip" }, cookie);
    expect(await response.json()).toEqual({ ok: false });
    expect(await modesOf(seeded.org.id)).toEqual({});
  });

  postgresTest(
    "an area change sets every switchable tool of the area and nothing else",
    async ({ prisma }) => {
      const seeded = await seed(prisma);
      const revisions = {
        ...(await shownRevisions(seeded.org.id, "runs")),
        create_bulk_action: "",
        cancel_deployment: "",
      };

      const response = await runArea(seeded, "runs", "skip", revisions);

      expect(response.status).toBe(200);
      const modes = await modesOf(seeded.org.id);
      expect(Object.keys(modes).sort()).toEqual(switchableIn("runs"));
      expect(new Set(Object.values(modes))).toEqual(new Set(["skip"]));
    }
  );

  postgresTest("an area change from a stale page changes nothing", async ({ prisma }) => {
    const seeded = await seed(prisma);
    const stale = await shownRevisions(seeded.org.id, "runs");
    await run(seeded, { tool: "replay_run", from: "ask", to: "skip" });
    const before = await listToolConfirmationModes(seeded.org.id);

    const response = await runArea(seeded, "runs", "skip", stale);

    expect(await response.json()).toMatchObject({ ok: false, error: CONFLICT });
    expect(await listToolConfirmationModes(seeded.org.id)).toEqual(before);
  });

  postgresTest(
    "an area change over stored rows refuses a row changed since",
    async ({ prisma }) => {
      const seeded = await seed(prisma);
      await runArea(seeded, "runs", "skip", await shownRevisions(seeded.org.id, "runs"));
      const shown = await shownRevisions(seeded.org.id, "runs");
      await run(seeded, { tool: "cancel_run", from: "skip", to: "ask" });
      const before = await listToolConfirmationModes(seeded.org.id);

      const response = await runArea(seeded, "runs", "ask", shown);

      expect(await response.json()).toMatchObject({ ok: false, error: CONFLICT });
      expect(await listToolConfirmationModes(seeded.org.id)).toEqual(before);
    }
  );

  postgresTest("a row change leaves the rest of its area alone", async ({ prisma }) => {
    const seeded = await seed(prisma);
    await runArea(seeded, "runs", "skip", await shownRevisions(seeded.org.id, "runs"));

    await run(seeded, { tool: "cancel_run", from: "skip", to: "ask" });

    const modes = await modesOf(seeded.org.id);
    expect(modes.cancel_run).toBe("ask");
    expect(
      switchableIn("runs")
        .filter((t) => t !== "cancel_run")
        .map((t) => modes[t])
    ).toEqual(
      switchableIn("runs")
        .filter((t) => t !== "cancel_run")
        .map(() => "skip")
    );
  });

  postgresTest("an area change asks again once the MFA window has passed", async ({ prisma }) => {
    const seeded = await seed(prisma);
    await requireSecurityStepUp(prisma, seeded.org.id);

    const refused = await runArea(
      seeded,
      "runs",
      "skip",
      await shownRevisions(seeded.org.id, "runs"),
      await mfaCookie(6 * 60_000)
    );

    expect(refused.headers.get("Location")).toMatch(/^\/mfa\/verify/);
    expect(await modesOf(seeded.org.id)).toEqual({});
  });
});
