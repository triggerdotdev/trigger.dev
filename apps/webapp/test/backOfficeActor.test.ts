import { beforeEach, describe, expect, it, vi } from "vitest";

// Back office changes record who made them. In a Support Access session the session user is the
// customer, so the route must record the staff member behind it.

const STAFF = { id: "staff_real", admin: true };
const CUSTOMER = { id: "customer_impersonated", admin: false };
const ORG_ID = "org_back_office_actor";

const mocks = vi.hoisted(() => ({
  supportAccess: vi.fn(async (..._args: unknown[]) => ({ ok: true as const })),
  maxProjects: vi.fn(async (..._args: unknown[]) => ({ ok: true as const })),
}));

vi.mock("~/db.server", () => ({ prisma: {}, $replica: {} }));
vi.mock("~/services/routeBuilders/dashboardBuilder", () => ({
  dashboardAction: (_options: unknown, handler: unknown) => handler,
  dashboardLoader: (_options: unknown, handler: unknown) => handler,
}));
vi.mock("~/services/staffAccessRoute.server", () => ({
  realStaffUser: async () => STAFF,
  requireStaffAccess: async () => undefined,
  staffHolds: async () => true,
}));
vi.mock("~/components/admin/backOffice/SupportAccessSection.server", () => ({
  handleSupportAccessAction: mocks.supportAccess,
}));
vi.mock("~/components/admin/backOffice/MaxProjectsSection.server", () => ({
  handleMaxProjectsAction: mocks.maxProjects,
}));

import { MAX_PROJECTS_INTENT } from "~/components/admin/backOffice/MaxProjectsSection";
import { SUPPORT_ACCESS_INTENT } from "~/components/admin/backOffice/SupportAccessSection";
import { action } from "~/routes/admin.back-office.orgs.$orgId";

async function post(intent: string) {
  const request = new Request(`https://localhost/admin/back-office/orgs/${ORG_ID}`, {
    method: "POST",
    body: new URLSearchParams({ intent }),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  try {
    return (await (action as any)({ request, params: { orgId: ORG_ID }, user: CUSTOMER }))
      .status as number;
  } catch (thrown) {
    if (thrown instanceof Response) return thrown.status;
    throw thrown;
  }
}

describe("back office actions in a Support Access session", () => {
  beforeEach(() => vi.clearAllMocks());

  // Catches: the customer's id recorded as the one who changed their org's settings.
  it("records the staff member, not the session's customer", async () => {
    expect(await post(SUPPORT_ACCESS_INTENT)).toBe(302);
    expect(mocks.supportAccess).toHaveBeenCalledWith(expect.anything(), ORG_ID, STAFF.id);

    expect(await post(MAX_PROJECTS_INTENT)).toBe(302);
    expect(mocks.maxProjects).toHaveBeenCalledWith(expect.anything(), ORG_ID, STAFF.id);
  });
});
