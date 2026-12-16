import { prisma } from "~/db.server";
import { env } from "~/env.server";
import { hasOrgAdminAccess } from "~/services/staffAccessRoute.server";

/**
 * Whether the in-dashboard AI agent is available to this user: on for everyone when
 * DASHBOARD_AGENT_ENABLED is set, and under DASHBOARD_AGENT_ADMIN_PREVIEW for admins, admins
 * impersonating and staff holding `ORG_ADMIN_UI` in the org. Impersonating alone is not enough:
 * the agent's tools haven't been reviewed for a grant holder with only `IMPERSONATE`. Must stay
 * server-side.
 */
export async function canAccessDashboardAgent(options: {
  userId: string;
  // Omitted by a caller with no session (a background job, a token-authenticated route),
  // which is read off the user row instead so both answer the preview the same way.
  isAdmin?: boolean;
  /** The request's session and org, to ask about the staff member behind it. None without one. */
  session?: {
    request: Request;
    user: { id: string; admin: boolean; email: string; isImpersonating: boolean };
    organization: string | { slug: string };
  };
}): Promise<boolean> {
  const { userId, isAdmin, session } = options;

  if (env.DASHBOARD_AGENT_ENABLED === "1") return true;

  if (env.DASHBOARD_AGENT_ADMIN_PREVIEW === "1") {
    const admin =
      isAdmin ??
      (await prisma.user.findFirst({ where: { id: userId }, select: { admin: true } }))?.admin;
    if (admin) return true;
    return session ? hasOrgAdminAccess(session.request, session.user, session.organization) : false;
  }

  return false;
}
