import { containerTest } from "@internal/testcontainers";
import { describe, expect, it, vi } from "vitest";
import { securityContactEmails, selectSecurityContacts } from "~/services/securityContacts.server";
import {
  createTestOrgProjectWithMember,
  createTestUser,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

// Without the RBAC plugin nobody has an RBAC role; Cloud's effective roles are the plugin's to test.
describe("security contacts without the RBAC plugin", () => {
  // Catches: a security email reaching every member, or no one.
  containerTest("are the organization's legacy admins", async ({ prisma }) => {
    const { organization, user: admin } = await createTestOrgProjectWithMember(prisma);
    const member = await createTestUser(prisma);
    await prisma.orgMember.create({
      data: { organizationId: organization.id, userId: member.id, role: "MEMBER" },
    });

    expect(await securityContactEmails(organization.id, { prismaClient: prisma })).toEqual([
      admin.email,
    ]);
  });
});

// Cloud resolves each member's effective role in the RBAC plugin (its own tests cover the legacy
// mapping); this is what the webapp does with the roles it gets back.
describe("security contacts by RBAC role", () => {
  const system = (name: string) => ({ name, isSystem: true });

  // Catches: recipients picked by the stale legacy role instead of the effective one.
  it("follow the effective role, not the legacy membership role", () => {
    const members = [
      { userId: "promoted_owner", role: "MEMBER" },
      { userId: "admin", role: "MEMBER" },
      { userId: "demoted_developer", role: "ADMIN" },
      { userId: "custom_role_named_owner", role: "ADMIN" },
    ];
    const roles = new Map([
      ["promoted_owner", system("Owner")],
      ["admin", system("Admin")],
      ["demoted_developer", system("Developer")],
      ["custom_role_named_owner", { name: "Owner", isSystem: false }],
    ]);

    expect(selectSecurityContacts(members, roles).map((m) => m.userId)).toEqual([
      "promoted_owner",
      "admin",
    ]);
  });
});
