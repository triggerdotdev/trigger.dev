import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  canManageBilling: true,
  blockReason: undefined as undefined | "plan_unavailable" | "managed_billing",
  setAddOn: vi.fn<(...args: any[]) => Promise<any>>(),
}));

vi.mock("~/services/routeBuilders/dashboardBuilder", () => {
  const wrap = (options: { context: (params: any) => Promise<any> }, handler: any) => {
    return async (args: any) =>
      handler({
        ...args,
        context: await options.context(args.params),
        user: { id: "user_1" },
        ability: {
          can: (action: string, resource: { type: string }) =>
            action === "manage" && resource.type === "billing" ? state.canManageBilling : true,
        },
      });
  };
  return { dashboardLoader: wrap, dashboardAction: wrap };
});

vi.mock("~/db.server", () => ({
  prisma: { organization: { findFirst: async () => ({ id: "org_1" }) } },
}));

vi.mock("~/services/platform.v3.server", () => ({
  getCurrentPlan: async () => ({}),
  getSelfServePurchaseBlockReason: () => state.blockReason,
}));

vi.mock("~/v3/services/setBranchesAddOn.server", () => ({
  SetBranchesAddOnService: class {
    call = state.setAddOn;
  },
}));

const { action } = await import("~/routes/resources.orgs.$organizationSlug.branches-addon");

async function submit(fields: Record<string, string>) {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  const response = (await action({
    request: new Request("http://localhost/resources/orgs/o/branches-addon", {
      method: "POST",
      body,
    }),
    params: { organizationSlug: "o" },
    context: {},
  } as any)) as Response;
  return { status: response.status, body: await response.json() };
}

describe("branches add-on route", () => {
  beforeEach(() => {
    state.canManageBilling = true;
    state.blockReason = undefined;
    state.setAddOn.mockReset();
    state.setAddOn.mockResolvedValue({ success: true });
  });

  it("purchases branches for a user who can manage billing", async () => {
    const result = await submit({ action: "purchase", amount: "5" });

    expect(result.body).toEqual({ ok: true });
    expect(state.setAddOn).toHaveBeenCalledWith({
      userId: "user_1",
      organizationId: "org_1",
      action: "purchase",
      amount: 5,
    });
  });

  it("refuses a purchase without billing permission", async () => {
    state.canManageBilling = false;

    const result = await submit({ action: "purchase", amount: "5" });

    expect(result.status).toBe(403);
    expect(state.setAddOn).not.toHaveBeenCalled();
  });

  it("still lets a user without billing permission request a quota increase", async () => {
    state.canManageBilling = false;

    const result = await submit({ action: "quota-increase", amount: "50" });

    expect(result.body).toEqual({ ok: true });
    expect(state.setAddOn).toHaveBeenCalledOnce();
  });

  it("refuses purchases for managed-billing orgs", async () => {
    state.blockReason = "managed_billing";

    const result = await submit({ action: "purchase", amount: "5" });

    expect(result.status).toBe(403);
    expect(state.setAddOn).not.toHaveBeenCalled();
  });
});
