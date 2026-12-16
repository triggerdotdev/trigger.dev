/**
 * The dashboard agent's admin preview: admins and staff holding `ORG_ADMIN_UI` in the org. A grant
 * holder with only `IMPERSONATE` doesn't get it by impersonating.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: { DASHBOARD_AGENT_ENABLED: "0", DASHBOARD_AGENT_ADMIN_PREVIEW: "1" },
  findUser: vi.fn(),
  hasOrgAdminAccess: vi.fn(),
}));

vi.mock("~/env.server", () => ({ env: mocks.env }));
vi.mock("~/db.server", () => ({ prisma: { user: { findFirst: mocks.findUser } } }));
vi.mock("~/services/staffAccessRoute.server", () => ({
  hasOrgAdminAccess: mocks.hasOrgAdminAccess,
}));

const { canAccessDashboardAgent } = await import("~/v3/canAccessDashboardAgent.server");

const user = { id: "u_target", admin: false, email: "dev@acme.test", isImpersonating: true };
const session = { request: new Request("http://localhost/orgs/acme"), user, organization: "org_a" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.env.DASHBOARD_AGENT_ENABLED = "0";
  mocks.env.DASHBOARD_AGENT_ADMIN_PREVIEW = "1";
});

describe("canAccessDashboardAgent", () => {
  it("refuses a grant holder impersonating without ORG_ADMIN_UI", async () => {
    mocks.hasOrgAdminAccess.mockResolvedValue(false);
    expect(await canAccessDashboardAgent({ userId: user.id, isAdmin: false, session })).toBe(false);
    expect(mocks.hasOrgAdminAccess).toHaveBeenCalledWith(session.request, user, "org_a");
  });

  it("allows staff with ORG_ADMIN_UI in the org, and admins without asking", async () => {
    mocks.hasOrgAdminAccess.mockResolvedValue(true);
    expect(await canAccessDashboardAgent({ userId: user.id, isAdmin: false, session })).toBe(true);
    mocks.hasOrgAdminAccess.mockClear();
    expect(await canAccessDashboardAgent({ userId: user.id, isAdmin: true, session })).toBe(true);
    expect(mocks.hasOrgAdminAccess).not.toHaveBeenCalled();
  });

  it("answers from the user row with no session, and is off without the preview", async () => {
    mocks.findUser.mockResolvedValue({ admin: false });
    expect(await canAccessDashboardAgent({ userId: user.id })).toBe(false);
    mocks.env.DASHBOARD_AGENT_ADMIN_PREVIEW = "0";
    expect(await canAccessDashboardAgent({ userId: user.id, isAdmin: true, session })).toBe(false);
    mocks.env.DASHBOARD_AGENT_ENABLED = "1";
    expect(await canAccessDashboardAgent({ userId: user.id })).toBe(true);
  });
});
