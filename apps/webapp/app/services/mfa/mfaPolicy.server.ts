import { redirect } from "@remix-run/server-runtime";
import { prisma } from "~/db.server";
import { redirectWithErrorMessage } from "~/models/message.server";
import { getImpersonationId, getImpersonationStaffGrant } from "~/services/impersonation.server";
import { getUserSession } from "~/services/sessionStorage.server";
import { sanitizeRedirectPath } from "~/utils";
import {
  isMfaSetupRequired,
  isMfaVerificationFresh,
  stepUpWindowMinutes,
} from "./mfaRequirement.server";
import type { MfaStepUpAction } from "~/utils/mfaStepUp";
import { accountSecurityPath, confirmBasicDetailsPath } from "~/utils/pathBuilder";

export const MFA_VERIFIED_AT_SESSION_KEY = "mfa-verified-at";

const MFA_VERIFY_PATH = "/mfa/verify";

const MFA_SETUP_PATH = "/mfa/setup";

// Everything a member locked out by an org's MFA requirement can still reach: the pages to set
// MFA up, the endpoint that sets it up, logout, and the onboarding page `_app` redirects to.
const SETUP_ALLOWED_PATHS = new Set([
  MFA_SETUP_PATH,
  accountSecurityPath(),
  "/resources/account/mfa/setup",
  "/resources/account/session-duration",
  "/logout",
  confirmBasicDetailsPath(),
]);

/** Sends a locked-out member to MFA setup from any page but the ones they need to set it up. */
export async function enforceMfaSetup(request: Request, userId: string): Promise<void> {
  const { pathname } = new URL(request.url);
  if (SETUP_ALLOWED_PATHS.has(pathname.replace(/\/$/, "") || "/")) return;
  if (!(await isMfaSetupRequired(userId))) return;
  throw redirect(`${MFA_SETUP_PATH}?${new URLSearchParams([["redirectTo", returnPath(request)]])}`);
}

// Where to come back to afterwards. A form post returns to the page it was posted from.
function returnPath(request: Request): string {
  const url = new URL(request.url);
  if (request.method === "GET") {
    url.searchParams.delete("_data");
    return sanitizeRedirectPath(`${url.pathname}${url.search}`);
  }
  const referer = request.headers.get("referer");
  const refererUrl = referer && URL.canParse(referer) ? new URL(referer) : undefined;
  if (refererUrl && refererUrl.origin === url.origin) {
    return sanitizeRedirectPath(`${refererUrl.pathname}${refererUrl.search}`);
  }
  return sanitizeRedirectPath(url.pathname);
}

/**
 * Throws a redirect to the MFA check when one of the user's orgs requires it for this action
 * and the session hasn't passed one within that org's window. Platform admins, and admins
 * impersonating, skip it. A staff member impersonating through a grant gets the check as
 * themselves: the impersonated member's org sets the window, the staff member's own code passes it. Call it in the loader and action of every route that serves the action.
 */
export async function requireRecentMfa(
  request: Request,
  options: {
    userId: string;
    action: MfaStepUpAction;
    organizationId?: string;
    /** Where to come back to when the request can't say: a form post with no referrer. */
    returnTo?: string;
  }
): Promise<void> {
  const state = await recentMfaState(request, options);
  if (state === "fresh") return;
  if (state === "setup") {
    throw await redirectWithErrorMessage(
      accountSecurityPath(),
      request,
      "Your organization requires multi-factor authentication for that page. Set it up to continue."
    );
  }

  const back = options.returnTo ? sanitizeRedirectPath(options.returnTo) : returnPath(request);
  throw redirect(`${MFA_VERIFY_PATH}?${new URLSearchParams([["redirectTo", back]])}`);
}

/** Whether `requireRecentMfa` would let this request through, without redirecting. */
export async function hasRecentMfa(
  request: Request,
  options: { userId: string; action: MfaStepUpAction; organizationId?: string }
): Promise<boolean> {
  return (await recentMfaState(request, options)) === "fresh";
}

async function recentMfaState(
  request: Request,
  options: { userId: string; action: MfaStepUpAction; organizationId?: string }
): Promise<"fresh" | "setup" | "verify"> {
  // Only a live impersonation of this user counts: a former admin's leftover cookie names someone else.
  let mfaUserId = options.userId;
  if ((await getImpersonationId(request)) === options.userId) {
    // An admin's session skips. A grant gives no MFA exemption, so the staff member is checked.
    if (!(await getImpersonationStaffGrant(request))) return "fresh";
    // Loaded here: auth.server pulls in the sign-in strategies and their env checks, which every
    // route importing this policy would otherwise load.
    const { authenticator } = await import("~/services/auth.server");
    const authUser = await authenticator.isAuthenticated(request);
    if (!authUser?.userId) return "verify";
    mfaUserId = authUser.userId;
  }

  const windowMinutes = await stepUpWindowMinutes(
    options.userId,
    options.action,
    options.organizationId
  );
  if (windowMinutes === undefined) return "fresh";

  const user = await prisma.user.findFirst({
    where: { id: mfaUserId },
    select: { mfaEnabledAt: true, admin: true },
  });
  if (user?.admin) return "fresh";
  if (!user?.mfaEnabledAt) return "setup";

  const session = await getUserSession(request);
  return isMfaVerificationFresh(session.get(MFA_VERIFIED_AT_SESSION_KEY), windowMinutes)
    ? "fresh"
    : "verify";
}
