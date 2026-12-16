import type { AdminAuditController, AdminAuditEvent } from "@trigger.dev/plugins";
import { json } from "@remix-run/server-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";

// A staff page a grant opens is a use of that grant, so its page load is recorded with the grant.
// An admin's page load, which no grant opens, records nothing, as before.

const gate = vi.hoisted(() => ({ grantId: undefined as string | undefined }));

vi.mock("~/env.server", async () => {
  const { withLegacyEncryptionKeyring } = await import("./helpers/encryptionEnv");
  return {
    env: withLegacyEncryptionKeyring({
      ADMIN_AUDIT_ENABLED: true,
      ADMIN_DASHBOARD_ENABLED: true,
      SESSION_SECRET: "test-session-secret",
    }),
  };
});
vi.mock("~/db.server", () => ({ prisma: {}, $replica: {} }));
// The gate as it runs for a grant holder: it notes the grant that let the request in.
vi.mock("~/services/routeBuilders/dashboardBuilder.server", async () => {
  const { noteAdminRequest } = await import("~/services/adminAudit/adminAuditContext.server");
  return {
    authenticateAndAuthorize: async (request: Request) => {
      if (gate.grantId)
        noteAdminRequest(request, { captureBody: false, staffGrantId: gate.grantId });
      return { ok: true, params: {}, searchParams: {}, user: {}, ability: {}, context: {} };
    },
  };
});

// Loaded first: on import it installs the configured controller, which the test then replaces.
import "~/services/adminAudit/adminAudit.server";
import { setAdminAuditController } from "~/services/adminAudit/adminAuditContext.server";
import { dashboardLoader } from "~/services/routeBuilders/dashboardBuilder";

function collectingController(): AdminAuditController & { events: AdminAuditEvent[] } {
  const events: AdminAuditEvent[] = [];
  return { events, record: (event) => events.push(event), flush: async () => {} };
}

const loader = dashboardLoader(
  { authorization: { requireSuper: true, orStaff: "BACK_OFFICE_VIEW" } } as never,
  async () => json({ ok: true })
);

describe("granted staff page loads", () => {
  let controller: ReturnType<typeof collectingController>;
  beforeEach(() => {
    controller = collectingController();
    setAdminAuditController(Promise.resolve(controller));
  });

  // Catches: a grant used to read a staff page leaving no record that it was used.
  it("records a page load a grant let in, and not one without a grant", async () => {
    gate.grantId = undefined;
    await loader({ request: new Request("http://localhost/admin/orgs"), params: {}, context: {} });
    gate.grantId = "grant_1";
    await loader({ request: new Request("http://localhost/admin/users"), params: {}, context: {} });

    await vi.waitFor(() => expect(controller.events).toHaveLength(1));
    expect(controller.events[0]).toMatchObject({
      http: { method: "GET", path: "/admin/users", status: 200 },
    });
  });

  // Catches: a full page load recorded twice, once by the layout and once by the page.
  it("doesn't record a layout's load", async () => {
    gate.grantId = "grant_1";
    const layout = dashboardLoader(
      { authorization: { requireSuper: true, orStaff: "STAFF" }, layout: true } as never,
      async () => json({ ok: true })
    );
    await layout({ request: new Request("http://localhost/admin"), params: {}, context: {} });
    await loader({ request: new Request("http://localhost/admin/orgs"), params: {}, context: {} });
    await vi.waitFor(() => expect(controller.events).toHaveLength(1));
    expect(controller.events[0]).toMatchObject({ http: { path: "/admin/orgs" } });
  });
});
