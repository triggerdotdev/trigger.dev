/**
 * `/@/runs/<id>` maps any run on the platform to its org, so only a real admin may use it. A grant
 * holder impersonating one org is not an admin.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  user: { id: "u_target", admin: false, isImpersonating: true },
  realUser: null as { id: string; admin: boolean } | null,
  findRun: vi.fn(),
}));

vi.mock("~/db.server", () => ({ prisma: {} }));
vi.mock("~/models/admin.server", () => ({ requireAdminDashboardEnabled: () => undefined }));
vi.mock("~/models/message.server", () => ({
  redirectWithErrorMessage: async (path: string) =>
    new Response(null, { status: 302, headers: { Location: path } }),
}));
vi.mock("~/services/session.server", () => ({ requireUser: async () => mocks.user }));
vi.mock("~/services/staffAccessRoute.server", () => ({
  realStaffUser: async () => mocks.realUser,
}));
vi.mock("~/v3/runStore.server", () => ({ runStore: { findRun: mocks.findRun } }));
vi.mock("~/v3/runOpsMigration/controlPlaneResolver.server", () => ({ controlPlaneResolver: {} }));
vi.mock("~/v3/mollifier/syntheticRedirectInfo.server", () => ({
  findBufferedRunRedirectInfo: vi.fn(),
}));

const { loader } = await import("~/routes/@.runs.$runParam");

const call = () =>
  loader({
    request: new Request("http://localhost/@/runs/run_other"),
    params: { runParam: "run_other" },
    context: {},
  } as never);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.user = { id: "u_target", admin: false, isImpersonating: true };
});

describe("/@/runs/<id>", () => {
  it("refuses a grant holder impersonating an org, before looking the run up", async () => {
    mocks.realUser = { id: "u_staff", admin: false };
    const response = (await call()) as Response;
    expect(response.headers.get("Location")).toBe("/");
    expect(mocks.findRun).not.toHaveBeenCalled();
  });

  it("lets a real admin look the run up, impersonating or not", async () => {
    mocks.realUser = { id: "u_admin", admin: true };
    mocks.findRun.mockResolvedValue(null);
    await call().catch(() => undefined);
    expect(mocks.findRun).toHaveBeenCalled();
  });
});
