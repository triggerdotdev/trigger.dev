import {
  NO_STAFF_CAPABILITIES,
  type StaffAccessController,
  type StaffAccessDecision,
  type StaffCapabilities,
} from "@trigger.dev/plugins";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionActor } from "~/services/adminAudit/sessionActor";
import {
  decidePageAccess,
  decideStaffAccess,
  decideStaffCapabilities,
  decideStaffDirectory,
  isStaffAccessUnavailable,
  keepsStaffImpersonation,
  staffSessionOutcome,
  lapsedStaffSessionMessage,
  lapsedStaffSessionResponse,
  observeStaffPluginCalls,
  type StaffPluginCall,
  staffRouteOrganizationId,
} from "~/services/staffAccessDecision";
import { observePluginLoaded, recordStaffPluginCall } from "~/services/staffAccessTelemetry.server";

const expiresAt = new Date("2030-01-01T00:00:00Z");

function controllerWith(
  check: (input: { userId: string; organizationId: string | null }) => Promise<StaffAccessDecision>
): StaffAccessController {
  return { check: vi.fn(check) } as unknown as StaffAccessController;
}

const grantFor = (userId: string) =>
  controllerWith(async (input) =>
    input.userId === userId && input.organizationId === "org_a"
      ? { allowed: true, grantId: "grant_1", expiresAt }
      : { allowed: false }
  );

function decide(
  realUser: { id: string; admin: boolean },
  controller: () => Promise<StaffAccessController | null>,
  timeoutMs?: number
) {
  const logError = vi.fn();
  const result = decideStaffAccess({
    realUser,
    organizationId: "org_a",
    capability: "IMPERSONATE",
    controller,
    logError,
    timeoutMs,
  });
  return { result, logError };
}

describe("staffAccess order", () => {
  it("lets an admin through without loading or asking the plugin", async () => {
    const load = vi.fn(async () => grantFor("someone"));
    const { result } = decide({ id: "admin", admin: true }, load);
    expect(await result).toEqual({ level: "platform" });
    expect(load).not.toHaveBeenCalled();
  });

  it("lets an admin through when the plugin is broken", async () => {
    const { result } = decide({ id: "admin", admin: true }, async () => {
      throw new Error("plugin broken");
    });
    expect(await result).toEqual({ level: "platform" });
  });

  it("refuses everyone else without a plugin", async () => {
    const { result, logError } = decide({ id: "staff", admin: false }, async () => null);
    expect(await result).toEqual({ level: "none", reason: "plugin_missing" });
    expect(logError).not.toHaveBeenCalled();
  });

  it("allows a live grant", async () => {
    const { result } = decide({ id: "staff", admin: false }, async () => grantFor("staff"));
    expect(await result).toEqual({ level: "grant", grantId: "grant_1", expiresAt });
  });

  it("refuses when the plugin refuses", async () => {
    const { result, logError } = decide({ id: "staff", admin: false }, async () =>
      grantFor("someone-else")
    );
    expect(await result).toEqual({ level: "none", reason: "no_grant" });
    expect(logError).not.toHaveBeenCalled();
  });

  it("refuses and logs when the plugin throws", async () => {
    const { result, logError } = decide({ id: "staff", admin: false }, async () =>
      controllerWith(async () => {
        throw new Error("database down");
      })
    );
    expect(await result).toEqual({ level: "none", reason: "plugin_error" });
    expect(logError).toHaveBeenCalledWith(
      "Staff access check failed",
      expect.objectContaining({ error: "database down", userId: "staff" })
    );
  });

  it("refuses and logs when the plugin is slow", async () => {
    const { result, logError } = decide(
      { id: "staff", admin: false },
      async () => controllerWith(() => new Promise(() => {})),
      20
    );
    expect(await result).toEqual({ level: "none", reason: "plugin_timeout" });
    expect(logError).toHaveBeenCalledWith(
      "Staff access check failed",
      expect.objectContaining({ error: "Staff access check timed out" })
    );
  });
});

describe("keeping a Support Access session", () => {
  const ask =
    (controller: StaffAccessController) =>
    (realUser: { id: string; admin: boolean }, organizationId: string) =>
      decideStaffAccess({
        realUser,
        organizationId,
        capability: "IMPERSONATE",
        controller: async () => controller,
        logError: () => {},
      });
  const sessionGrant = { grantId: "grant_1", organizationId: "org_a" };

  it("keeps it while the staff member's own grant is live", async () => {
    expect(
      await keepsStaffImpersonation({
        realUser: { id: "staff", admin: false },
        sessionGrant,
        staffAccess: ask(grantFor("staff")),
      })
    ).toEqual({ level: "grant", grantId: "grant_1", expiresAt });
  });

  it("never uses a grant the impersonated user holds", async () => {
    const controller = grantFor("customer");
    expect(
      await keepsStaffImpersonation({
        realUser: { id: "staff", admin: false },
        sessionGrant,
        staffAccess: ask(controller),
      })
    ).toEqual({ level: "none", reason: "no_grant" });
    expect(controller.check).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "staff", organizationId: "org_a" })
    );
  });

  it("ends it without a grant id in the cookie", async () => {
    expect(
      await keepsStaffImpersonation({
        realUser: { id: "staff", admin: false },
        sessionGrant: undefined,
        staffAccess: ask(grantFor("staff")),
      })
    ).toEqual({ level: "none", reason: "no_grant" });
  });
});

describe("a staff session when the plugin can't answer", () => {
  it("ends only on a real refusal and retries when the plugin is missing, broken or slow", () => {
    expect(staffSessionOutcome({ level: "grant", grantId: "g", expiresAt })).toBe("keep");
    expect(staffSessionOutcome({ level: "none", reason: "no_grant" })).toBe("end");
    expect(staffSessionOutcome({ level: "none" })).toBe("end");
    for (const reason of ["plugin_error", "plugin_timeout", "plugin_missing"]) {
      expect(staffSessionOutcome({ level: "none", reason })).toBe("retry");
    }
  });
});

const staff = { id: "staff", admin: false };

describe("orStaff org param", () => {
  it("reads only the route's own org param, never another one", () => {
    expect(staffRouteOrganizationId({ orgId: "org_a" })).toBe("org_a");
    expect(staffRouteOrganizationId({ organizationId: "org_a" })).toBe("org_a");
    expect(staffRouteOrganizationId({ projectParam: "org_a" })).toBeUndefined();
    expect(staffRouteOrganizationId({ orgId: "" })).toBeUndefined();
    expect(staffRouteOrganizationId(undefined)).toBeUndefined();
    // orgId wins over organizationId, so a second param can't swap the org in.
    expect(staffRouteOrganizationId({ orgId: "org_b", organizationId: "org_a" })).toBe("org_b");
  });
});

const held = (overrides: Partial<StaffCapabilities>): StaffCapabilities => ({
  ...NO_STAFF_CAPABILITIES,
  ...overrides,
});
const grant1 = { grantId: "grant_1", expiresAt };

describe("staffAccess from the request's capabilities", () => {
  const ask = (
    capabilities: StaffCapabilities,
    organizationId: string | null,
    capability: "IMPERSONATE" | "PLATFORM_OPS",
    tokenId?: string
  ) => {
    const controller = grantFor("staff");
    const result = decideStaffAccess({
      realUser: staff,
      organizationId,
      capability,
      tokenId,
      controller: async () => controller,
      capabilities: async () => capabilities,
      logError: vi.fn(),
    });
    return { result, controller };
  };

  it("answers from them without asking check", async () => {
    const yes = ask(
      held({ organizations: { org_a: { IMPERSONATE: grant1 } } }),
      "org_a",
      "IMPERSONATE"
    );
    expect(await yes.result).toEqual({ level: "grant", ...grant1 });
    const no = ask(
      held({ organizations: { org_b: { IMPERSONATE: grant1 } } }),
      "org_a",
      "IMPERSONATE"
    );
    expect(await no.result).toEqual({ level: "none", reason: "no_grant" });
    const platform = ask(held({ platform: { PLATFORM_OPS: grant1 } }), "org_a", "PLATFORM_OPS");
    expect(await platform.result).toEqual({ level: "grant", ...grant1 });
    const breakGlass = ask(
      held({ everyOrganization: { IMPERSONATE: grant1 } }),
      "org_c",
      "IMPERSONATE"
    );
    expect(await breakGlass.result).toEqual({ level: "grant", ...grant1 });
    for (const { controller } of [yes, no, platform, breakGlass]) {
      expect(controller.check).not.toHaveBeenCalled();
    }
  });

  it("asks check for an org a cut-short answer left out", async () => {
    const { result, controller } = ask(held({ complete: false }), "org_a", "IMPERSONATE");
    expect(await result).toEqual({ level: "grant", ...grant1 });
    expect(controller.check).toHaveBeenCalledOnce();
  });

  it("never answers a token request from them", async () => {
    const { result } = ask(
      held({ organizations: { org_a: { IMPERSONATE: grant1 } } }),
      "org_a",
      "IMPERSONATE",
      "pat_1"
    );
    expect(await result).toEqual({ level: "none", reason: "plugin_error" });
  });

  const lookup = (controller: StaffAccessController | null) =>
    decideStaffCapabilities({
      realUser: staff,
      controller: async () => controller,
      logError: vi.fn(),
      timeoutMs: 20,
    });
  const broken = {
    capabilities: vi.fn(async () => {
      throw new Error("down");
    }),
  } as unknown as StaffAccessController;
  const slow = {
    capabilities: vi.fn(() => new Promise(() => {})),
  } as unknown as StaffAccessController;

  it("allows nothing when the plugin is missing, throws or is slow, and says which", async () => {
    expect(await lookup(null)).toEqual({ ...NO_STAFF_CAPABILITIES, unavailable: "plugin_missing" });
    expect(await lookup(broken)).toEqual({ ...NO_STAFF_CAPABILITIES, unavailable: "plugin_error" });
    expect(await lookup(slow)).toEqual({ ...NO_STAFF_CAPABILITIES, unavailable: "plugin_timeout" });
  });

  it("reports an unavailable plugin as that, not as no grant", async () => {
    for (const [controller, reason] of [
      [broken, "plugin_error"],
      [slow, "plugin_timeout"],
      [null, "plugin_missing"],
    ] as const) {
      const access = await decideStaffAccess({
        realUser: staff,
        organizationId: "org_a",
        capability: "IMPERSONATE",
        controller: async () => controller,
        capabilities: () => lookup(controller),
        logError: vi.fn(),
      });
      expect(access).toEqual({ level: "none", reason });
      expect(isStaffAccessUnavailable(access)).toBe(true);
    }
    expect(isStaffAccessUnavailable({ level: "none", reason: "no_grant" })).toBe(false);
  });
});

describe("admin lists", () => {
  const directory = (realUser: { id: string; admin: boolean }, capabilities: StaffCapabilities) => {
    const lookup = vi.fn(async () => capabilities);
    return { result: decideStaffDirectory({ realUser, capabilities: lookup }), lookup };
  };

  it("shows every org to an admin without asking the plugin", async () => {
    const { result, lookup } = directory({ id: "admin", admin: true }, NO_STAFF_CAPABILITIES);
    expect(await result).toBe("all");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("shows only orgs with back office view to a grantee", async () => {
    const capabilities = held({
      organizations: { org_a: { BACK_OFFICE_VIEW: grant1 }, org_b: { IMPERSONATE: grant1 } },
    });
    expect(await directory(staff, capabilities).result).toEqual(["org_a"]);
  });

  it("shows every org under PLATFORM_DIRECTORY or a break-glass grant", async () => {
    expect(await directory(staff, held({ platform: { PLATFORM_DIRECTORY: grant1 } })).result).toBe(
      "all"
    );
    expect(
      await directory(staff, held({ everyOrganization: { BACK_OFFICE_VIEW: grant1 } })).result
    ).toBe("all");
  });

  it("shows nothing without grants", async () => {
    expect(await directory(staff, NO_STAFF_CAPABILITIES).result).toEqual([]);
  });
});

describe("grant page access", () => {
  it("passes the plugin's answer through, and refuses and logs when it throws", async () => {
    const logError = vi.fn();
    const answering = {
      pageAccess: vi.fn(async () => "approver"),
    } as unknown as StaffAccessController;
    expect(await decidePageAccess(answering, "staff", logError)).toEqual({ access: "approver" });
    const broken = {
      pageAccess: vi.fn(async () => {
        throw new Error("db down");
      }),
    } as unknown as StaffAccessController;
    expect(await decidePageAccess(broken, "staff", logError)).toEqual({
      access: "none",
      reason: "plugin_error",
    });
    expect(logError).toHaveBeenCalledWith("Staff access page check failed", {
      userId: "staff",
      error: "db down",
    });
  });

  it("refuses a slow plugin after the timeout and says so", async () => {
    const logError = vi.fn();
    const hung = {
      pageAccess: vi.fn(() => new Promise(() => {})),
    } as unknown as StaffAccessController;
    expect(await decidePageAccess(hung, "staff", logError, 20)).toEqual({
      access: "none",
      reason: "plugin_timeout",
    });
    expect(logError).toHaveBeenCalledWith(
      "Staff access page check failed",
      expect.objectContaining({ error: "Staff access page check timed out" })
    );
  });
});

describe("admin audit actor", () => {
  it("marks a grantee as not an admin and names the grant", () => {
    expect(
      sessionActor({
        userId: "staff",
        user: { email: "support@trigger.dev", admin: false },
        staffGrantId: "grant_1",
      })
    ).toMatchObject({ isAdmin: false, staffGrantId: "grant_1" });
  });

  it("marks an admin as an admin, with no grant", () => {
    const actor = sessionActor({ userId: "admin", user: { email: "a@trigger.dev", admin: true } });
    expect(actor).toMatchObject({ isAdmin: true });
    expect(actor).not.toHaveProperty("staffGrantId");
  });
});

describe("lapsedStaffSessionResponse", () => {
  const url = "https://cloud.example/orgs/acme/projects?tab=1";
  const ended = {
    setCookies: ["impersonation=; Max-Age=0", "__message=abc"],
    location: "/admin/access",
  };

  // Catches: a page load on a lapsed session leaving the grantee confined to the org, or without
  // saying why they are suddenly themselves.
  it("sends a page load to the staff access page, clearing the session and flashing why", () => {
    const response = lapsedStaffSessionResponse(new Request(url), ended);
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/admin/access");
    expect(response.headers.getSetCookie()).toEqual(ended.setCookies);
  });

  // Catches: a form post after revoke running as the member, or as the staff member instead.
  it("refuses any other method, clearing the session", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const response = lapsedStaffSessionResponse(new Request(url, { method }), ended);
      expect(response.status).toBe(403);
      expect(response.headers.get("Location")).toBeNull();
      expect(response.headers.getSetCookie()).toEqual(ended.setCookies);
    }
  });

  it("names the org and why the grant ended", () => {
    expect(lapsedStaffSessionMessage("Northwind Labs", "revoked")).toBe(
      "Your Support Access to Northwind Labs ended: the grant was revoked."
    );
    expect(lapsedStaffSessionMessage("Northwind Labs", "expired")).toBe(
      "Your Support Access to Northwind Labs ended: the grant expired."
    );
    expect(lapsedStaffSessionMessage(undefined, null)).toBe(
      "Your Support Access to that organization ended."
    );
  });
});

vi.mock("~/v3/tracer.server", () => ({ meter: {}, tracer: {} }));
vi.mock("~/env.server", () => ({ env: {} }));
vi.mock("~/services/staffAccess.server", () => ({ getStaffAccessController: async () => null }));

describe("plugin call telemetry", () => {
  afterEach(() => observeStaffPluginCalls(undefined));

  function observed() {
    const calls: StaffPluginCall[] = [];
    observeStaffPluginCalls((call) => calls.push(call));
    return calls;
  }

  it("counts every check by outcome: allowed, refused, error, timeout", async () => {
    const calls = observed();
    const staff = { id: "staff", admin: false };
    await decide(staff, async () => grantFor("staff")).result;
    await decide({ id: "other", admin: false }, async () => grantFor("staff")).result;
    await decide(staff, async () =>
      controllerWith(async () => {
        throw new Error("boom");
      })
    ).result;
    await decide(staff, async () => controllerWith(() => new Promise(() => {})), 20).result;
    expect(calls.map(({ call, outcome, grantId }) => ({ call, outcome, grantId }))).toEqual([
      { call: "check", outcome: "allowed", grantId: "grant_1" },
      { call: "check", outcome: "refused", grantId: undefined },
      { call: "check", outcome: "error", grantId: undefined },
      { call: "check", outcome: "timeout", grantId: undefined },
    ]);
    expect(calls.every((c) => c.capability === "IMPERSONATE" && c.startedAt > 0)).toBe(true);
  });

  it("names token checks, lookups and page checks, and never an admin", async () => {
    const calls = observed();
    const controller = {
      checkToken: async () => ({ allowed: false, reason: "token_not_bound" }),
      capabilities: async () => {
        throw new Error("boom");
      },
      pageAccess: async () => "none" as const,
    } as unknown as StaffAccessController;
    const realUser = { id: "staff", admin: false };
    await decideStaffAccess({
      realUser,
      organizationId: null,
      capability: "PLATFORM_OPS",
      tokenId: "pat_1",
      controller: async () => controller,
      logError: vi.fn(),
    });
    await decideStaffCapabilities({
      realUser,
      controller: async () => controller,
      logError: vi.fn(),
    });
    await decidePageAccess(controller, "staff", vi.fn());
    await decide({ id: "admin", admin: true }, async () => controller).result;
    expect(calls.map(({ call, outcome }) => `${call}:${outcome}`)).toEqual([
      "check_token:refused",
      "capabilities:error",
      "page_access:refused",
    ]);
  });

  it("a throwing observer never changes the decision", async () => {
    observeStaffPluginCalls(() => {
      throw new Error("exporter down");
    });
    const { result } = decide({ id: "staff", admin: false }, async () => grantFor("staff"));
    expect(await result).toMatchObject({ level: "grant", grantId: "grant_1" });
  });

  it("records a low-cardinality count and a span with the detail", () => {
    const add = vi.fn();
    const end = vi.fn();
    const startSpan = vi.fn(() => ({ end }));
    recordStaffPluginCall(
      {
        call: "check_token",
        outcome: "allowed",
        startedAt: 1_700_000_000_000,
        capability: "PLATFORM_OPS",
        grantId: "grant_1",
      },
      { add },
      { startSpan } as never
    );
    expect(add).toHaveBeenCalledWith(1, { call: "check_token", outcome: "allowed" });
    expect(startSpan).toHaveBeenCalledWith("staffAccess.check", {
      startTime: 1_700_000_000_000,
      attributes: {
        "staff_access.call": "check_token",
        "staff_access.outcome": "allowed",
        "staff_access.capability": "PLATFORM_OPS",
        "staff_access.grant_id": "grant_1",
      },
    });
    expect(end).toHaveBeenCalled();
  });
});

describe("plugin loaded gauge", () => {
  async function observedValue(controller: () => Promise<StaffAccessController | null>) {
    let callback: ((result: { observe(value: number): void }) => void) | undefined;
    const meter = {
      createObservableGauge: vi.fn(() => ({
        addCallback: (cb: typeof callback) => (callback = cb),
      })),
    };
    observePluginLoaded(meter as never, controller);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const seen: number[] = [];
    callback!({ observe: (value) => seen.push(value) });
    expect(meter.createObservableGauge).toHaveBeenCalledWith(
      "staff_access.plugin_loaded",
      expect.anything()
    );
    return seen;
  }

  it("observes 1 when the plugin loaded, 0 when it did not or failed", async () => {
    expect(await observedValue(async () => ({}) as StaffAccessController)).toEqual([1]);
    expect(await observedValue(async () => null)).toEqual([0]);
    expect(
      await observedValue(async () => {
        throw new Error("boom");
      })
    ).toEqual([0]);
  });

  it("observes nothing until the load settles", async () => {
    let callback: ((result: { observe(value: number): void }) => void) | undefined;
    observePluginLoaded(
      {
        createObservableGauge: () => ({ addCallback: (cb: typeof callback) => (callback = cb) }),
      } as never,
      () => new Promise(() => {})
    );
    const seen: number[] = [];
    callback!({ observe: (value) => seen.push(value) });
    expect(seen).toEqual([]);
  });
});
