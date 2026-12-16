// Drives the real /admin/access action through withAdminAudit and asserts on the recorded admin
// audit events: who acted, which action, its form fields, what it changed and the outcome. Only
// the page gate (the plugin and its signed-in user) and the user lookup are substituted.
import type {
  AdminAuditController,
  AdminAuditEvent,
  AdminPageActionInput,
  AdminPageActionResult,
} from "@trigger.dev/plugins";
import { describe, expect, it, vi } from "vitest";

vi.mock("~/env.server", async () => {
  const { withLegacyEncryptionKeyring } = await import("./helpers/encryptionEnv");
  return {
    env: withLegacyEncryptionKeyring({
      ADMIN_AUDIT_ENABLED: true,
      ADMIN_DASHBOARD_ENABLED: true,
      APP_ORIGIN: "http://localhost:3030",
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
      SESSION_SECRET: "test-session-secret",
      MAGIC_LINK_SECRET: "test-magic-link-secret",
      REQUIRE_PLUGINS: undefined,
    }),
  };
});

const staff = { id: "user_staff", email: "staff@example.com", admin: false };

vi.mock("~/db.server", () => ({
  prisma: { user: { findFirst: async () => ({ email: staff.email, admin: staff.admin }) } },
  $replica: {},
}));

// The plugin stand-in: answers every action the way the staff-access plugin does, with the grant
// it created or changed in `audit`, and refuses the intent "refused".
const handled: AdminPageActionInput[] = [];
const grantAudit = {
  grantId: "grant_1",
  granteeId: staff.id,
  scope: "ORG",
  organizationId: "org_1",
  capabilities: ["IMPERSONATE", "BACK_OFFICE_VIEW"],
  expiresAt: "2030-01-01T00:00:00.000Z",
};
vi.mock("~/services/staffAccessPages.server", () => ({
  requireStaffAccessPage: async () => ({
    userId: staff.id,
    controller: {
      handleAdminAction: async (input: AdminPageActionInput): Promise<AdminPageActionResult> => {
        handled.push(input);
        if (input.intent === "refused") return { ok: false, errors: { reason: ["Too short."] } };
        const audit = input.fields.patId
          ? { ...grantAudit, tokenId: input.fields.patId }
          : grantAudit;
        return { ok: true, message: "Done.", audit };
      },
    },
  }),
}));

import { action } from "~/routes/admin.access";
import { setAdminAuditController } from "~/services/adminAudit/adminAuditContext.server";
import { commitSession, getUserSession } from "~/services/sessionStorage.server";

function collectingController(): AdminAuditController & { events: AdminAuditEvent[] } {
  const events: AdminAuditEvent[] = [];
  return { events, record: (event) => events.push(event), flush: async () => {} };
}

async function post(fields: Record<string, string>): Promise<number> {
  const session = await getUserSession(new Request("http://localhost/"));
  session.set("user", { userId: staff.id });
  const cookie = (await commitSession(session)).split(";")[0];
  const request = new Request("http://localhost/admin/access", {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
  try {
    const response = (await (action as any)({ request, params: {}, context: {} })) as Response;
    return response.status;
  } catch (thrown) {
    return thrown instanceof Response ? thrown.status : 500;
  }
}

// Every action on the grants page, with the fields its form posts.
const ACTIONS: Record<string, Record<string, string>> = {
  request: {
    organization: "acme",
    preset: "support",
    duration: "28800",
    reason: "https://example.com/thread/1",
  },
  "request-platform": { job: "llm-pricing", duration: "28800", reason: "pricing update" },
  approve: { grantId: "grant_1" },
  decline: { grantId: "grant_1" },
  cancel: { grantId: "grant_1" },
  revoke: { grantId: "grant_1" },
  "break-glass": { incident: "https://example.com/incident/1", duration: "43200" },
  "own-orgs": { reason: "bot account", duration: "7776000" },
  "bind-token": { grantId: "grant_1", patId: "pat_1" },
  "unbind-token": { grantId: "grant_1", patId: "pat_1" },
};

describe("/admin/access admin audit", () => {
  /** Catches: a grant action that leaves no record, or one that can't be tied to its grant. */
  it("records each action with the real user, its fields, the grant it changed and the status", async () => {
    const audit = collectingController();
    setAdminAuditController(Promise.resolve(audit));

    for (const [intent, fields] of Object.entries(ACTIONS)) {
      expect(await post({ intent: `plugin:${intent}`, ...fields })).toBe(302);
    }

    await vi.waitFor(() => expect(audit.events).toHaveLength(Object.keys(ACTIONS).length));
    expect(handled.map((h) => h.intent)).toEqual(Object.keys(ACTIONS));
    for (const [intent, fields] of Object.entries(ACTIONS)) {
      const event = audit.events.find((e) => e.bodySummary?.intent === `plugin:${intent}`);
      expect(event, intent).toMatchObject({
        activity: "dashboard_action",
        actor: { kind: "user_session", userId: staff.id, email: staff.email, isAdmin: false },
        http: { method: "POST", path: "/admin/access", status: 302 },
        bodySummary: { ...fields, result: { grantId: "grant_1", scope: "ORG" } },
      });
    }
    // The bound token's id is a row id, kept readable (a field named like `tokenId` is redacted).
    const bind = audit.events.find((e) => e.bodySummary?.intent === "plugin:bind-token");
    expect(bind?.bodySummary).toMatchObject({ patId: "pat_1", result: { tokenId: "pat_1" } });
  });

  /** Catches: refused attempts going unrecorded, or recorded as if they changed a grant. */
  it("records a refused action with its fields, a 400 and no result", async () => {
    const audit = collectingController();
    setAdminAuditController(Promise.resolve(audit));

    expect(await post({ intent: "plugin:refused", reason: "x" })).toBe(400);

    await vi.waitFor(() => expect(audit.events).toHaveLength(1));
    expect(audit.events[0]).toMatchObject({
      http: { status: 400 },
      bodySummary: { intent: "plugin:refused", reason: "x" },
    });
    expect(audit.events[0]!.bodySummary).not.toHaveProperty("result");
  });
});
