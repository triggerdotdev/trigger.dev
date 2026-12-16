/**
 * The admin-only views and actions inside an org (`ORG_ADMIN_UI`): admins and impersonators as
 * before, staff grant holders through the plugin, and nobody else. A customer's request makes no
 * plugin query and no database read, and the Secret Proxy Disable action asks
 * the plugin itself, so a forced UI can't get past it. Also the `orStaff` route option.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: { ADMIN_DASHBOARD_ENABLED: true },
  /** The plugin's own-org flag, as its `mayHoldGrant` reads it. */
  ownOrgs: false,
  findOrg: vi.fn(),
  findUser: vi.fn(),
  impersonatorId: undefined as string | undefined,
  staffAccess: vi.fn(),
  noteAdminRequest: vi.fn(),
  staffCapabilities: vi.fn(),
}));

vi.mock("~/db.server", () => ({
  prisma: { organization: { findFirst: mocks.findOrg }, user: { findFirst: mocks.findUser } },
  $replica: {},
  $transaction: vi.fn(),
}));
vi.mock("~/env.server", () => ({ env: mocks.env }));
vi.mock("~/services/logger.server", () => ({
  logger: { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
vi.mock("~/services/session.server", () => ({
  getImpersonatorUserId: vi.fn(async () => mocks.impersonatorId),
}));
vi.mock("~/services/adminAudit/adminAuditContext.server", () => ({
  noteAdminRequest: mocks.noteAdminRequest,
}));
vi.mock("~/services/staffAccess.server", () => ({
  staffAccess: mocks.staffAccess,
  staffCapabilities: mocks.staffCapabilities,
  requestMemo: (_request: Request, _key: string, compute: () => Promise<unknown>) => compute(),
  getStaffAccessController: vi.fn(async () => ({
    mayHoldGrant: (email: string) => mocks.ownOrgs || email.endsWith("@trigger.dev"),
  })),
}));

const { canSeeDeletedLogs, hasOrgAdminAccess, orStaffAllows } =
  await import("~/services/staffAccessRoute.server");
const { canDisableProjectVault } = await import("~/services/secretProxy/projectVault.server");

const expiresAt = new Date("2030-01-01T00:00:00Z");
const customer = { id: "u_c", admin: false, email: "dev@acme.test", isImpersonating: false };
const staff = { id: "u_s", admin: false, email: "support@trigger.dev", isImpersonating: false };
const request = () => new Request("http://localhost/orgs/acme");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.env.ADMIN_DASHBOARD_ENABLED = true;
  mocks.ownOrgs = false;
  mocks.impersonatorId = undefined;
  mocks.staffAccess.mockResolvedValue({ level: "none" });
});

describe("hasOrgAdminAccess", () => {
  it("a customer gets nothing without a plugin call or a query", async () => {
    expect(await hasOrgAdminAccess(request(), customer, "org_a")).toBe(false);
    expect(await hasOrgAdminAccess(request(), customer, { slug: "acme" })).toBe(false);
    expect(mocks.staffAccess).not.toHaveBeenCalled();
    expect(mocks.findOrg).not.toHaveBeenCalled();
  });

  it("admins and admins impersonating keep today's behavior without a plugin call", async () => {
    expect(await hasOrgAdminAccess(request(), { ...customer, admin: true }, "org_a")).toBe(true);
    mocks.impersonatorId = "u_admin";
    mocks.findUser.mockResolvedValue({ id: "u_admin", admin: true });
    expect(
      await hasOrgAdminAccess(request(), { ...customer, isImpersonating: true }, "org_a")
    ).toBe(true);
    expect(mocks.staffAccess).not.toHaveBeenCalled();
  });

  // Impersonating made the session admin-equivalent; a Support session grant (IMPERSONATE,
  // BACK_OFFICE_VIEW) then opened ORG_ADMIN_UI views and actions such as Secret Proxy Disable.
  it("a grantee impersonating needs their own ORG_ADMIN_UI, asked about the real user", async () => {
    mocks.impersonatorId = staff.id;
    mocks.findUser.mockResolvedValue({ id: staff.id, admin: false });
    const impersonated = { ...customer, isImpersonating: true };
    expect(await hasOrgAdminAccess(request(), impersonated, "org_a")).toBe(false);
    expect(await canDisableProjectVault(request(), impersonated, "org_a", "act")).toBe(false);
    expect(mocks.staffAccess).toHaveBeenCalledWith(
      { id: staff.id, admin: false },
      "org_a",
      "ORG_ADMIN_UI",
      expect.any(Request)
    );
    mocks.staffAccess.mockResolvedValue({ level: "grant", grantId: "grant_1", expiresAt });
    expect(await hasOrgAdminAccess(request(), impersonated, "org_a")).toBe(true);
  });

  it("a grantee without ORG_ADMIN_UI in the org sees nothing", async () => {
    expect(await hasOrgAdminAccess(request(), staff, "org_a")).toBe(false);
    expect(mocks.staffAccess).toHaveBeenCalledWith(
      { id: staff.id, admin: false, email: staff.email, isImpersonating: false },
      "org_a",
      "ORG_ADMIN_UI",
      expect.any(Request)
    );
  });

  it("a grant holding ORG_ADMIN_UI opens it, and only acts put the grant on the audit", async () => {
    mocks.staffAccess.mockResolvedValue({ level: "grant", grantId: "grant_1", expiresAt });
    expect(await hasOrgAdminAccess(request(), staff, "org_a")).toBe(true);
    expect(mocks.noteAdminRequest).not.toHaveBeenCalled();
    expect(await hasOrgAdminAccess(request(), staff, "org_a", "act")).toBe(true);
    expect(mocks.noteAdminRequest).toHaveBeenCalledWith(expect.any(Request), {
      captureBody: false,
      staffGrantId: "grant_1",
    });
  });

  it("looks up a slug only for a possible grantee", async () => {
    mocks.findOrg.mockResolvedValue({ id: "org_a" });
    mocks.staffAccess.mockResolvedValue({ level: "grant", grantId: "grant_1", expiresAt });
    expect(await hasOrgAdminAccess(request(), staff, { slug: "acme" })).toBe(true);
    expect(mocks.findOrg).toHaveBeenCalledTimes(1);
    mocks.findOrg.mockResolvedValue(null);
    expect(await hasOrgAdminAccess(request(), staff, { slug: "gone" })).toBe(false);
  });

  it("any account may hold a grant where own-org grants are on", async () => {
    mocks.ownOrgs = true;
    mocks.staffAccess.mockResolvedValue({ level: "grant", grantId: "grant_own", expiresAt });
    expect(await hasOrgAdminAccess(request(), customer, "org_a")).toBe(true);
  });

  it("asks nobody when the admin dashboard is off", async () => {
    mocks.env.ADMIN_DASHBOARD_ENABLED = false;
    mocks.staffAccess.mockResolvedValue({ level: "grant", grantId: "grant_1", expiresAt });
    expect(await hasOrgAdminAccess(request(), staff, "org_a")).toBe(false);
    expect(mocks.staffAccess).not.toHaveBeenCalled();
  });
});

describe("Secret Proxy Disable", () => {
  it("is refused server-side to a grantee without ORG_ADMIN_UI", async () => {
    expect(await canDisableProjectVault(request(), staff, "org_a", "act")).toBe(false);
    expect(mocks.staffAccess).toHaveBeenCalledWith(
      expect.objectContaining({ id: staff.id }),
      "org_a",
      "ORG_ADMIN_UI",
      expect.any(Request)
    );
  });

  it("is allowed to a grant holding ORG_ADMIN_UI, with the grant on the audit", async () => {
    mocks.staffAccess.mockResolvedValue({ level: "grant", grantId: "grant_1", expiresAt });
    expect(await canDisableProjectVault(request(), staff, "org_a", "act")).toBe(true);
    expect(mocks.noteAdminRequest).toHaveBeenCalledTimes(1);
  });

  it("is refused to a customer without a plugin call", async () => {
    expect(await canDisableProjectVault(request(), customer, "org_a", "act")).toBe(false);
    expect(mocks.staffAccess).not.toHaveBeenCalled();
  });
});

describe("orStaff", () => {
  // `staff` holds `capabilities` in org_a only.
  const holding = (capabilities: string[]) =>
    mocks.staffAccess.mockImplementation(
      async (user: { id: string }, organizationId: string | null, capability: string) =>
        user.id === staff.id && organizationId === "org_a" && capabilities.includes(capability)
          ? { level: "grant", grantId: "grant_1", expiresAt }
          : { level: "none" }
    );
  const allows = async (params: unknown, capability: Parameters<typeof orStaffAllows>[3]) =>
    (await orStaffAllows(request(), staff, params, capability)).allowed;

  it("allows the org the grant names, from orgId or organizationId", async () => {
    holding(["BACK_OFFICE_VIEW", "BACK_OFFICE_EDIT"]);
    expect(await allows({ orgId: "org_a" }, "BACK_OFFICE_VIEW")).toBe(true);
    expect(await allows({ organizationId: "org_a" }, "BACK_OFFICE_EDIT")).toBe(true);
    expect(mocks.noteAdminRequest).toHaveBeenCalledWith(expect.any(Request), {
      captureBody: false,
      staffGrantId: "grant_1",
    });
  });

  it("refuses a grant on another org", async () => {
    holding(["BACK_OFFICE_VIEW"]);
    expect(await allows({ orgId: "org_b" }, "BACK_OFFICE_VIEW")).toBe(false);
  });

  it("refuses a route whose own params name no org, without asking", async () => {
    holding(["BACK_OFFICE_VIEW"]);
    expect(await allows({ projectParam: "p", slug: "org_a" }, "BACK_OFFICE_VIEW")).toBe(false);
    expect(mocks.staffAccess).not.toHaveBeenCalled();
  });

  it("refuses the action to a VIEW-only grant", async () => {
    holding(["IMPERSONATE", "BACK_OFFICE_VIEW"]);
    expect(await allows({ orgId: "org_a" }, "BACK_OFFICE_VIEW")).toBe(true);
    expect(await allows({ orgId: "org_a" }, "BACK_OFFICE_EDIT")).toBe(false);
  });

  it("asks platform capabilities with no org, and lets a list pass on any entry", async () => {
    holding(["BACK_OFFICE_VIEW"]);
    expect(await allows({ orgId: "org_a" }, "PLATFORM_SECURITY")).toBe(false);
    expect(mocks.staffAccess).toHaveBeenCalledWith(
      staff,
      null,
      "PLATFORM_SECURITY",
      expect.any(Request)
    );
    expect(await allows({ orgId: "org_a" }, ["PLATFORM_SECURITY", "BACK_OFFICE_VIEW"])).toBe(true);
  });
});

describe("orStaff LISTS", () => {
  const caps = (over: object) => ({
    everyOrganization: {},
    organizations: {},
    platform: {},
    ...over,
  });
  const grant = (grantId: string) => ({ grantId, expiresAt });

  // Catches: a grant opening the user or org directory leaving no audit record of its use.
  it("puts the grant behind the directory on the audit", async () => {
    mocks.staffCapabilities.mockResolvedValue(
      caps({ organizations: { org_a: { BACK_OFFICE_VIEW: grant("grant_org") } } })
    );
    expect((await orStaffAllows(request(), staff, {}, "LISTS")).allowed).toBe(true);
    expect(mocks.noteAdminRequest).toHaveBeenLastCalledWith(expect.any(Request), {
      captureBody: false,
      staffGrantId: "grant_org",
    });

    mocks.staffCapabilities.mockResolvedValue(
      caps({ platform: { PLATFORM_DIRECTORY: grant("grant_dir") } })
    );
    expect((await orStaffAllows(request(), staff, {}, "LISTS")).allowed).toBe(true);
    expect(mocks.noteAdminRequest).toHaveBeenLastCalledWith(expect.any(Request), {
      captureBody: false,
      staffGrantId: "grant_dir",
    });
  });
});

// Deleted logs went to every impersonating session, a grantee holding only IMPERSONATE included.
describe("canSeeDeletedLogs", () => {
  it("needs an impersonating session with ORG_ADMIN_UI, and asks nothing for a customer", async () => {
    expect(await canSeeDeletedLogs(request(), customer, "org_a")).toBe(false);
    expect(mocks.staffAccess).not.toHaveBeenCalled();

    const grantee = { ...customer, isImpersonating: true };
    mocks.impersonatorId = staff.id;
    mocks.findUser.mockResolvedValue({ id: staff.id, admin: false });
    expect(await canSeeDeletedLogs(request(), grantee, "org_a")).toBe(false);
    mocks.staffAccess.mockResolvedValue({ level: "grant", grantId: "g1", expiresAt });
    expect(await canSeeDeletedLogs(request(), grantee, "org_a")).toBe(true);
  });
});
