import { isPlatformCapability, type StaffCapability } from "@trigger.dev/plugins";
import { prisma } from "~/db.server";
import { env } from "~/env.server";
import { noteAdminRequest } from "~/services/adminAudit/adminAuditContext.server";
import { logger } from "~/services/logger.server";
import type { StaffRouteAccess } from "~/services/routeBuilders/dashboardBuilder";
import { getImpersonatorUserId } from "~/services/session.server";
import {
  getStaffAccessController,
  logStaffRefusal,
  requestMemo,
  staffAccess,
  staffCapabilities,
  type StaffAccessLevel,
} from "./staffAccess.server";
import {
  decidePageAccess,
  decideStaffDirectory,
  decideOrganizationsWithAccess,
  staffAccessUnavailableResponse,
  staffRouteOrganizationId,
  type StaffDirectory,
} from "./staffAccessDecision";

type RealUser = { id: string; admin: boolean };

/**
 * The signed-in staff member behind a request: the impersonator while impersonating, never the
 * impersonated user. Null when the impersonator's row is gone.
 */
export function realStaffUser(request: Request, sessionUser: RealUser): Promise<RealUser | null> {
  return requestMemo(request, `realStaffUser:${sessionUser.id}`, async () => {
    const impersonatorId = await getImpersonatorUserId(request);
    if (!impersonatorId || impersonatorId === sessionUser.id) return sessionUser;
    return prisma.user.findFirst({
      where: { id: impersonatorId },
      select: { id: true, admin: true },
    });
  });
}

/**
 * What the real user behind this request may do: `User.admin`, a live grant, or nothing. Asked
 * once per request for each org and capability, so a route's gate and its loader share an answer.
 * Platform capabilities act fleet-wide: the org is dropped. Nothing is put on the audit event, so
 * use this for what a page shows, and `staffAccessForRequest` for what the request does.
 */
export async function staffHolds(
  request: Request,
  sessionUser: RealUser,
  organizationId: string | null,
  capability: StaffCapability
): Promise<StaffAccessLevel> {
  const orgId = isPlatformCapability(capability) ? null : organizationId;
  const realUser = await realStaffUser(request, sessionUser);
  return realUser ? staffAccess(realUser, orgId, capability, request) : { level: "none" };
}

/** `staffHolds`, and a grant that allows the request is put on its admin audit event. */
export async function staffAccessForRequest(
  request: Request,
  sessionUser: RealUser,
  organizationId: string | null,
  capability: StaffCapability
): Promise<StaffAccessLevel> {
  const access = await staffHolds(request, sessionUser, organizationId, capability);
  if (access.level === "grant") {
    noteAdminRequest(request, { captureBody: false, staffGrantId: access.grantId });
  }
  return access;
}

/**
 * Whether the admin-only views and actions inside an org are open to this request: `User.admin`, an
 * admin impersonating, as before, or a staff grant holding `ORG_ADMIN_UI` in the org. Impersonating
 * is not enough by itself: a grantee holding only `IMPERSONATE` gets the member's view. Only an
 * account that could hold a grant asks the plugin (`mayHoldGrant`), so a customer's request adds
 * no query: the org layout asks this on every page. `act` puts the grant on the admin audit event:
 * pass it when the request does something, not only shows it. Pass the session user `requireUser`
 * returns.
 */
export async function hasOrgAdminAccess(
  request: Request,
  user: OrgAdminUser,
  /** The org id, or its slug from the route params (looked up only for a possible grantee). */
  organization: string | { slug: string } | undefined,
  use: "show" | "act" = "show"
): Promise<boolean> {
  if (user.admin) return true;
  if (user.isImpersonating && (await realStaffUser(request, user))?.admin) return true;
  if (!organization || !(await mayHaveOrgAdminAccess(user))) return false;
  const organizationId =
    typeof organization === "string"
      ? organization
      : (
          await prisma.organization.findFirst({
            where: { slug: organization.slug },
            select: { id: true },
          })
        )?.id;
  if (!organizationId) return false;
  const ask = use === "act" ? staffAccessForRequest : staffHolds;
  return (await ask(request, user, organizationId, "ORG_ADMIN_UI")).level !== "none";
}

type OrgAdminUser = { id: string; admin: boolean; email: string; isImpersonating: boolean };

/**
 * Whether a run's deleted logs are shown: an impersonating session with `ORG_ADMIN_UI` in the org,
 * like debug logs. Impersonating alone isn't enough. A customer's request asks nothing.
 */
export async function canSeeDeletedLogs(
  request: Request,
  user: OrgAdminUser,
  organization: string | { slug: string }
): Promise<boolean> {
  return user.isImpersonating && (await hasOrgAdminAccess(request, user, organization));
}

/**
 * False when `hasOrgAdminAccess` is sure to refuse, without a query: no plugin, or an account the
 * plugin says can't hold a grant. For a route that would have to look up the org first. A customer
 * gets false here.
 */
export async function mayHaveOrgAdminAccess(user: OrgAdminUser): Promise<boolean> {
  if (user.admin || user.isImpersonating) return true;
  if (!env.ADMIN_DASHBOARD_ENABLED) return false;
  const controller = await getStaffAccessController();
  return controller?.mayHoldGrant(user.email) ?? false;
}

/**
 * The "try again" answer for a refusal that only means the plugin couldn't answer, when the real
 * user could hold a grant. Undefined otherwise: a customer still gets the route's refusal, so an
 * outage doesn't show which routes exist. Looks the email up only on an outage.
 */
export async function staffOutageResponse(
  request: Request,
  sessionUser: RealUser,
  reason: string | undefined
): Promise<Response | undefined> {
  if (reason !== "plugin_error" && reason !== "plugin_timeout") return undefined;
  const realUser = await realStaffUser(request, sessionUser);
  if (!realUser) return undefined;
  const user = await prisma.user.findFirst({
    where: { id: realUser.id },
    select: { email: true },
  });
  const controller = await getStaffAccessController();
  return user && controller?.mayHoldGrant(user.email)
    ? staffAccessUnavailableResponse()
    : undefined;
}

/** Like `staffAccessForRequest`, but throws `refusal` when refused. */
export async function requireStaffAccess(
  request: Request,
  sessionUser: RealUser,
  organizationId: string | null,
  capability: StaffCapability,
  refusal: () => Response
): Promise<void> {
  const access = await staffAccessForRequest(request, sessionUser, organizationId, capability);
  if (access.level === "none") {
    logStaffRefusal({
      userId: sessionUser.id,
      path: new URL(request.url).pathname,
      capability,
      organizationId,
      reason: access.reason,
    });
    throw (await staffOutageResponse(request, sessionUser, access.reason)) ?? refusal();
  }
}

/** The orgs the admin lists may show to this request's real user. Asked once per request. */
export function staffDirectory(request: Request, sessionUser: RealUser): Promise<StaffDirectory> {
  return requestMemo(request, `staffDirectory:${sessionUser.id}`, async () => {
    const realUser = await realStaffUser(request, sessionUser);
    if (!realUser) return [];
    return decideStaffDirectory({
      realUser,
      capabilities: () => staffCapabilities(realUser, request),
    });
  });
}

/** The orgs where this request's real user holds an org capability: every org for an admin. */
export async function organizationsWithAccess(
  request: Request,
  sessionUser: RealUser,
  capability: "IMPERSONATE" | "BACK_OFFICE_VIEW"
): Promise<StaffDirectory> {
  const realUser = await realStaffUser(request, sessionUser);
  if (!realUser) return [];
  return decideOrganizationsWithAccess({
    realUser,
    capabilities: () => staffCapabilities(realUser, request),
    capability,
  });
}

/**
 * A grant opened the admin lists: the platform directory grant, or else one org grant whose orgs
 * the lists show, goes on the audit event. shortcut: a directory built from several org grants
 * names one of them, add a list to the audit actor if reviews need every one.
 */
async function noteDirectoryGrant(request: Request, realUser: { id: string; admin: boolean }) {
  const held = await staffCapabilities(realUser, request);
  const grantId =
    held.platform.PLATFORM_DIRECTORY?.grantId ??
    held.everyOrganization.BACK_OFFICE_VIEW?.grantId ??
    Object.values(held.organizations).find((c) => c.BACK_OFFICE_VIEW)?.BACK_OFFICE_VIEW?.grantId;
  if (grantId) noteAdminRequest(request, { captureBody: false, staffGrantId: grantId });
}

/**
 * The `orStaff` route builder option, for a user `requireSuper` refused. A list lets in a holder of
 * any of its entries. Org capabilities act in the org the route's own params name, and a route
 * that names none refuses. A refusal carries the reason for the refusal log: `plugin_timeout`
 * during an outage, not `no_grant`.
 */
export async function orStaffAllows(
  request: Request,
  sessionUser: RealUser,
  rawParams: unknown,
  orStaff: StaffRouteAccess | readonly StaffRouteAccess[]
): Promise<{ allowed: boolean; reason?: string }> {
  if (typeof orStaff !== "string") {
    let refused: { allowed: boolean; reason?: string } = { allowed: false };
    for (const entry of orStaff) {
      const answer = await orStaffAllows(request, sessionUser, rawParams, entry);
      if (answer.allowed) return answer;
      refused = answer;
    }
    return refused;
  }
  if (orStaff === "LISTS" || orStaff === "STAFF") {
    const directory = await staffDirectory(request, sessionUser);
    const realUser = await realStaffUser(request, sessionUser);
    if (directory === "all" || directory.length > 0) {
      if (orStaff === "LISTS" && realUser && !realUser.admin) {
        await noteDirectoryGrant(request, realUser);
      }
      return { allowed: true };
    }
    const unavailable = realUser
      ? (await staffCapabilities(realUser, request)).unavailable
      : undefined;
    if (orStaff === "LISTS") return { allowed: false, reason: unavailable ?? "no_grant" };
    const controller = await getStaffAccessController();
    if (!realUser || !controller) return { allowed: false, reason: unavailable ?? "no_grant" };
    const page = await decidePageAccess(controller, realUser.id, (message, fields) =>
      logger.error(message, fields)
    );
    return page.access === "none"
      ? { allowed: false, reason: page.reason ?? unavailable ?? "page_access_none" }
      : { allowed: true };
  }
  let organizationId: string | null = null;
  if (!isPlatformCapability(orStaff)) {
    const fromParams = staffRouteOrganizationId(rawParams);
    if (!fromParams) return { allowed: false, reason: "org_unresolved" };
    organizationId = fromParams;
  }
  const access = await staffAccessForRequest(request, sessionUser, organizationId, orStaff);
  return access.level === "none" ? { allowed: false, reason: access.reason } : { allowed: true };
}
