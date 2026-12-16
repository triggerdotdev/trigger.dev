import type { PrismaClient } from "@trigger.dev/database";
import { containerTest } from "@internal/testcontainers";
import { describe, expect, vi } from "vitest";
import { redirectWithImpersonation } from "~/models/admin.server";
import { commitSession, getSession } from "~/services/sessionStorage.server";
import { staffAccess } from "~/services/staffAccess.server";
import type * as StaffAccessServer from "~/services/staffAccess.server";
import type * as DbServer from "~/db.server";
import { getUserId } from "~/services/session.server";
import {
  type AdminAuditRequestState,
  runWithAdminAuditState,
} from "~/services/adminAudit/adminAuditContext.server";

// getUserId reads the test's database.
const holder = vi.hoisted(() => ({
  prisma: undefined as unknown as Record<string | symbol, unknown>,
}));
vi.mock("~/db.server", async (importOriginal) => {
  const actual = await importOriginal<typeof DbServer>();
  const prisma = new Proxy({}, { get: (_target, prop) => holder.prisma[prop] });
  return { ...actual, prisma, $replica: prisma };
});

// A grantee's Support Access session still obeys the org's own mode: DISALLOW refuses
// every grantee, break-glass included, and REQUIRES_REQUEST needs the customer's approval. The
// plugin answers the grant question; this stands in for its answer for each scope.
vi.mock("~/services/staffAccess.server", async (importOriginal) => ({
  ...(await importOriginal<typeof StaffAccessServer>()),
  staffAccess: vi.fn(),
}));

vi.setConfig({ testTimeout: 30_000 });

const SCOPES = ["ORG", "OWN_ORGS", "ALL_ORGS"] as const;

function suffix() {
  return Math.random().toString(36).slice(2, 10);
}

async function seed(prisma: PrismaClient, mode: "ALLOW" | "REQUIRES_REQUEST" | "DISALLOW") {
  holder.prisma = prisma as unknown as Record<string | symbol, unknown>;
  const staff = await prisma.user.create({
    data: {
      email: `oncall-${suffix()}@trigger.dev`,
      authenticationMethod: "MAGIC_LINK",
      mfaEnabledAt: new Date(),
    },
  });
  const member = await prisma.user.create({
    data: { email: `member-${suffix()}@test.local`, authenticationMethod: "MAGIC_LINK" },
  });
  const org = await prisma.organization.create({
    data: {
      title: "Acme",
      slug: `acme-${suffix()}`,
      supportAccessMode: mode,
      members: { create: [{ userId: member.id }] },
    },
  });
  return { staff, member, org };
}

async function signedIn(staff: { id: string }) {
  const session = await getSession();
  session.set("user", { userId: staff.id });
  return (await commitSession(session)).split(";")[0]!;
}

/** The grantee, signed in as themselves, starts Support Access as the org's member. */
async function start(prisma: PrismaClient, staff: { id: string }, userId: string, slug: string) {
  const cookie = await signedIn(staff);
  return redirectWithImpersonation(
    new Request("http://localhost:3030/admin", { method: "POST", headers: { Cookie: cookie } }),
    { userId, organizationSlug: slug, path: `/orgs/${slug}` },
    { id: staff.id, admin: false },
    prisma
  );
}

function grantFor(scope: (typeof SCOPES)[number]) {
  vi.mocked(staffAccess).mockResolvedValue({
    level: "grant",
    grantId: `grant_${scope}`,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
}

describe.each(SCOPES)("Support Access modes for a %s grantee", (scope) => {
  containerTest("ALLOW starts a session", async ({ prisma }) => {
    grantFor(scope);
    const { staff, member, org } = await seed(prisma, "ALLOW");

    const response = await start(prisma, staff, member.id, org.slug);

    expect(response.headers.get("location")).toBe(`/orgs/${org.slug}`);
    expect(await prisma.impersonationAuditLog.count({ where: { targetId: member.id } })).toBe(1);
  });

  containerTest("DISALLOW refuses", async ({ prisma }) => {
    grantFor(scope);
    const { staff, member, org } = await seed(prisma, "DISALLOW");

    const response = await start(prisma, staff, member.id, org.slug);

    expect(response.headers.get("location")).toBe("/admin");
    expect(response.headers.get("set-cookie") ?? "").not.toContain("impersonat");
    expect(await prisma.impersonationAuditLog.count({ where: { targetId: member.id } })).toBe(0);
  });

  containerTest("REQUIRES_REQUEST refuses without the customer's approval", async ({ prisma }) => {
    grantFor(scope);
    const { staff, member, org } = await seed(prisma, "REQUIRES_REQUEST");

    const response = await start(prisma, staff, member.id, org.slug);

    expect(response.headers.get("location")).toBe(
      `/admin/orgs?search=${org.slug}&supportAccessRequest=1`
    );
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(await prisma.impersonationAuditLog.count({ where: { targetId: member.id } })).toBe(0);
  });

  containerTest("REQUIRES_REQUEST starts once the customer approves", async ({ prisma }) => {
    grantFor(scope);
    const { staff, member, org } = await seed(prisma, "REQUIRES_REQUEST");
    await prisma.supportAccessRequest.create({
      data: {
        organizationId: org.id,
        requestedById: staff.id,
        reason: "incident",
        status: "APPROVED",
        approvedById: member.id,
        approvedAt: new Date(),
        expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
      },
    });

    const response = await start(prisma, staff, member.id, org.slug);

    expect(response.headers.get("location")).toBe(`/orgs/${org.slug}`);
    expect(await prisma.impersonationAuditLog.count({ where: { targetId: member.id } })).toBe(1);
  });
});

// Catches: a grant holder acting as an admin, and so with the admin's powers.
describe("a grantee never impersonates an admin", () => {
  containerTest("refuses to start a session as an admin", async ({ prisma }) => {
    grantFor("ORG");
    const { staff, member, org } = await seed(prisma, "ALLOW");
    await prisma.user.update({ where: { id: member.id }, data: { admin: true } });

    const response = await start(prisma, staff, member.id, org.slug);

    expect(response.headers.get("location")).toBe("/");
    expect(response.headers.get("set-cookie") ?? "").not.toContain("__impersonate");
    expect(await prisma.impersonationAuditLog.count({ where: { targetId: member.id } })).toBe(0);
  });

  containerTest("stops acting as the target once it becomes an admin", async ({ prisma }) => {
    grantFor("ORG");
    const { staff, member, org } = await seed(prisma, "ALLOW");
    const response = await start(prisma, staff, member.id, org.slug);
    const impersonation = (response.headers.get("set-cookie") ?? "").split(";")[0]!;
    const cookie = `${await signedIn(staff)}; ${impersonation}`;
    const asSession = () =>
      getUserId(
        new Request(`http://localhost:3030/orgs/${org.slug}`, { headers: { Cookie: cookie } })
      );

    expect(await asSession()).toBe(member.id);
    await prisma.user.update({ where: { id: member.id }, data: { admin: true } });
    expect(await asSession()).toBe(staff.id);
  });
});

// Catches: a session kept by a second grant after its first was revoked, audited under the revoked one.
describe("a session another grant keeps", () => {
  containerTest("audits under the grant that keeps it", async ({ prisma }) => {
    grantFor("ORG");
    const { staff, member, org } = await seed(prisma, "ALLOW");
    const response = await start(prisma, staff, member.id, org.slug);
    const impersonation = (response.headers.get("set-cookie") ?? "").split(";")[0]!;
    const cookie = `${await signedIn(staff)}; ${impersonation}`;
    grantFor("ALL_ORGS");

    const state: AdminAuditRequestState = {};
    const userId = await runWithAdminAuditState(state, () =>
      getUserId(
        new Request(`http://localhost:3030/orgs/${org.slug}`, { headers: { Cookie: cookie } })
      )
    );

    expect(userId).toBe(member.id);
    expect(state.staffGrantId).toBe("grant_ALL_ORGS");
  });
});

// Catches: a timed session past its end that keeps the browser in the customer's org, unaudited.
describe("a timed session past its end", () => {
  containerTest("ends on the next request and records the stop", async ({ prisma }) => {
    vi.mocked(staffAccess).mockResolvedValue({
      level: "grant",
      grantId: "grant_short",
      expiresAt: new Date(Date.now() + 1_500),
    });
    const { staff, member, org } = await seed(prisma, "ALLOW");
    const response = await start(prisma, staff, member.id, org.slug);
    const impersonation = (response.headers.get("set-cookie") ?? "").split(";")[0]!;
    const cookie = `${await signedIn(staff)}; ${impersonation}`;
    // The grant is still live: only the session's recorded end has passed.
    grantFor("ORG");
    await new Promise((resolve) => setTimeout(resolve, 1_600));

    const ended = await getUserId(
      new Request("http://localhost:3030/", { headers: { Cookie: cookie } })
    ).then(
      () => undefined,
      (thrown: unknown) => thrown
    );

    expect(ended).toBeInstanceOf(Response);
    expect((ended as Response).status).toBe(302);
    const cleared = ((ended as Response).headers.get("set-cookie") ?? "").split(";")[0]!;
    const after = `${await signedIn(staff)}; ${cleared}`;
    expect(
      await getUserId(new Request("http://localhost:3030/", { headers: { Cookie: after } }))
    ).toBe(staff.id);
    expect(
      await prisma.impersonationAuditLog.count({ where: { targetId: member.id, action: "STOP" } })
    ).toBe(1);
  });
});
