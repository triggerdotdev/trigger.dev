import type { StaffAccessController } from "@trigger.dev/plugins";
import { env } from "~/env.server";
import { requireAdminDashboardEnabled } from "~/models/admin.server";
import { getUserById } from "~/models/user.server";
import { getImpersonationId } from "~/services/impersonation.server";
import { logger } from "~/services/logger.server";
import { requireUserId } from "~/services/session.server";
import { getStaffAccessController, logStaffRefusal } from "~/services/staffAccess.server";
import { decidePageAccess } from "~/services/staffAccessDecision";

/**
 * The plugin and the signed-in staff member, for `/admin/access`. `User.admin` always gets in;
 * anyone else needs the plugin's `pageAccess`, so staff without it can request and approve grants. Anyone
 * else, a deploy without the plugin, and a Support Access session get a 404: grants are managed as
 * yourself, never from a session that acts as a customer's member.
 */
export async function requireStaffAccessPage(
  request: Request
): Promise<{ controller: StaffAccessController; userId: string }> {
  requireAdminDashboardEnabled();
  const userId = await requireUserId(request);
  if (await getImpersonationId(request)) throw notFound();
  const controller = await getStaffAccessController();
  if (!controller) throw notFound();
  // `User.admin` always sees the page; the plugin still decides who approves.
  if ((await getUserById(userId))?.admin) return { controller, userId };
  const { access, reason } = await decidePageAccess(controller, userId, (message, fields) =>
    logger.error(message, fields)
  );
  if (access === "none") {
    logStaffRefusal({
      userId,
      path: new URL(request.url).pathname,
      reason: reason ?? "page_access_none",
    });
    throw notFound();
  }
  return { controller, userId };
}

/**
 * `/admin/access` when this user may open it, so a refusal or an ended session can send staff
 * there; null for anyone else, who would get a 404.
 */
export async function staffAccessPagePath(user: {
  id: string;
  admin: boolean;
}): Promise<string | null> {
  if (!env.ADMIN_DASHBOARD_ENABLED) return null;
  const controller = await getStaffAccessController();
  if (!controller) return null;
  if (user.admin) return STAFF_ACCESS_PATH;
  const { access } = await decidePageAccess(controller, user.id, (message, fields) =>
    logger.error(message, fields)
  );
  return access === "none" ? null : STAFF_ACCESS_PATH;
}

/**
 * `/admin/access` for staff who can request or approve grants, so one with no org of their own
 * lands there after sign-in instead of on "Create an Organization". Null for everyone else: an
 * account that can't hold a grant is answered without a query, so a customer's sign-in asks nothing.
 */
export async function staffLandingPath(user: {
  id: string;
  email: string;
}): Promise<string | null> {
  if (!env.ADMIN_DASHBOARD_ENABLED) return null;
  const controller = await getStaffAccessController();
  if (!controller?.mayHoldGrant(user.email)) return null;
  const { access } = await decidePageAccess(controller, user.id, (message, fields) =>
    logger.error(message, fields)
  );
  return access === "staff" || access === "approver" ? STAFF_ACCESS_PATH : null;
}

const STAFF_ACCESS_PATH = "/admin/access";

function notFound() {
  return new Response("Not Found", { status: 404 });
}
