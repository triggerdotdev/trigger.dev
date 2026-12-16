import { beforeEach, describe, expect, it, vi } from "vitest";

// A page gate whose grant check couldn't be answered: staff see "try again", not a 404 that reads
// as "no access". A customer still gets the refusal, so an outage doesn't show which routes exist.

const state = vi.hoisted(() => ({
  reason: "plugin_error" as string,
  emails: {
    staff_user: "sam@trigger.dev",
    customer_user: "pat@customer.test",
  } as Record<string, string>,
}));

vi.mock("~/db.server", () => ({
  prisma: {
    user: {
      findFirst: async ({ where }: { where: { id: string } }) =>
        state.emails[where.id] ? { email: state.emails[where.id] } : null,
    },
  },
}));
vi.mock("~/services/session.server", () => ({ getImpersonatorUserId: async () => undefined }));
vi.mock("~/services/staffAccess.server", () => ({
  getStaffAccessController: async () => ({
    mayHoldGrant: (email: string) => email.endsWith("@trigger.dev"),
  }),
  logStaffRefusal: () => undefined,
  requestMemo: (_request: Request, _key: string, compute: () => Promise<unknown>) => compute(),
  staffAccess: async () => ({ level: "none", reason: state.reason }),
  staffCapabilities: async () => ({}),
}));

import { requireStaffAccess } from "~/services/staffAccessRoute.server";

async function gate(userId: string) {
  try {
    await requireStaffAccess(
      new Request("http://localhost/admin/back-office"),
      { id: userId, admin: false },
      "org_1",
      "BACK_OFFICE_VIEW",
      () => new Response("Not found", { status: 404 })
    );
    return 200;
  } catch (thrown) {
    if (!(thrown instanceof Response)) throw thrown;
    return [thrown.status, thrown.headers.get("Retry-After")] as const;
  }
}

describe("page gates during a staff access outage", () => {
  beforeEach(() => {
    state.reason = "plugin_error";
  });

  // Catches: an outage answered with a 404, which staff read as a missing grant.
  it("answers try again to an account that could hold a grant", async () => {
    expect(await gate("staff_user")).toEqual([503, "5"]);
    state.reason = "plugin_timeout";
    expect(await gate("staff_user")).toEqual([503, "5"]);
  });

  it("still refuses a customer, and a refusal that isn't an outage", async () => {
    expect(await gate("customer_user")).toEqual([404, null]);
    state.reason = "no_grant";
    expect(await gate("staff_user")).toEqual([404, null]);
  });
});
