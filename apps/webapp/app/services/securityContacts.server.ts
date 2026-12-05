import type { PrismaClient } from "@trigger.dev/database";
import type { Role } from "@trigger.dev/plugins";
import { prisma } from "~/db.server";
import { rbac } from "~/services/rbac.server";

/** Owners and Admins handle the organization's security: leaked keys, quarantines, notices. */
export function isSecurityContactRole(role: Pick<Role, "name" | "isSystem"> | null): boolean {
  return !!role && role.isSystem && (role.name === "Owner" || role.name === "Admin");
}

/**
 * The email addresses of the organization's Owners and Admins, by their effective RBAC role. With no
 * RBAC plugin (self-hosted) nobody has a role, so the legacy ADMIN membership role decides instead.
 */
export async function securityContactEmails(
  organizationId: string,
  { prismaClient = prisma }: { prismaClient?: PrismaClient } = {}
): Promise<string[]> {
  const members = await prismaClient.orgMember.findMany({
    where: { organizationId },
    select: { userId: true, role: true, user: { select: { email: true } } },
  });
  const roles = await rbac.getUserRoles(
    members.map((m) => m.userId),
    organizationId
  );

  return [...new Set(selectSecurityContacts(members, roles).map((m) => m.user.email))];
}

/**
 * Members whose effective role is Owner or Admin. A member with no RBAC role (no plugin) counts
 * when their legacy membership role is ADMIN.
 */
export function selectSecurityContacts<M extends { userId: string; role: string }>(
  members: M[],
  roles: Map<string, Pick<Role, "name" | "isSystem"> | null>
): M[] {
  return members.filter((m) => {
    const role = roles.get(m.userId) ?? null;
    return role ? isSecurityContactRole(role) : m.role === "ADMIN";
  });
}
