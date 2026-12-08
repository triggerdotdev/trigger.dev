import { prisma } from "~/db.server";
import { env } from "~/env.server";

/**
 * Whether the in-dashboard AI agent is available to this user: on for everyone when
 * DASHBOARD_AGENT_ENABLED is set, and for admins and impersonators when
 * DASHBOARD_AGENT_ADMIN_PREVIEW is set. Must stay server-side.
 */
export async function canAccessDashboardAgent(options: {
  userId: string;
  // Omitted by a caller with no session (a background job, a token-authenticated route),
  // which is read off the user row instead so both answer the preview the same way.
  isAdmin?: boolean;
  isImpersonating: boolean;
}): Promise<boolean> {
  const { userId, isAdmin, isImpersonating } = options;

  if (env.DASHBOARD_AGENT_ENABLED === "1") return true;

  if (env.DASHBOARD_AGENT_ADMIN_PREVIEW === "1") {
    const admin =
      isAdmin ??
      (await prisma.user.findFirst({ where: { id: userId }, select: { admin: true } }))?.admin;
    return Boolean(admin || isImpersonating);
  }

  return false;
}
