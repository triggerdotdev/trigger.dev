import { redirect } from "@remix-run/node";
import { prisma, type PrismaClientOrTransaction } from "~/db.server";
import { getUserById } from "~/models/user.server";
import { getHttpContext } from "./httpAsyncStorage.server";
import { sanitizeRedirectPath } from "~/utils";
import { extractClientIp } from "~/utils/extractClientIp.server";
import { authenticator } from "./auth.server";
import {
  getImpersonationId,
  getImpersonationStaffGrant,
  getImpersonationState,
  getSupportAccessDenial,
  getSupportAccessOrgSlugs,
  isSupportAccessSessionOver,
} from "./impersonation.server";
import { logStaffRefusal, staffAccess, staffGrantEnd } from "./staffAccess.server";
import {
  keepsStaffImpersonation,
  staffAccessUnavailableResponse,
  staffSessionOutcome,
  lapsedStaffSessionMessage,
  lapsedStaffSessionResponse,
} from "./staffAccessDecision";
import {
  commitSession as commitMessageSession,
  getSession as getMessageSession,
  redirectWithErrorMessage,
  setErrorMessage,
} from "~/models/message.server";
import { type SupportAccessDenial } from "~/utils/impersonationState";
import { checkSession } from "./accessPolicy.server";
import { noteSessionAuthentication } from "./auditLogs/auditContext.server";
import { noteAdminRequest } from "./adminAudit/adminAuditContext.server";
import { logger } from "./logger.server";
import { enforceMfaSetup } from "./mfa/mfaPolicy.server";
import {
  DEFAULT_SESSION_DURATION_SECONDS,
  getSessionTimes,
  revokeSession,
  SESSION_EXPIRES_AT_KEY,
  SESSION_ISSUED_AT_KEY,
  sessionEndReason,
  sessionWindowEnd,
} from "./sessionDuration.server";
import { commitSession, getUserSession } from "./sessionStorage.server";
import { revalidateSsoSession } from "./ssoSessionRevalidation.server";
import { claimStaffSessionEnd } from "./staffSessionEnd.server";

/**
 * Logs the user out when their session has lived past `User.nextSessionEnd`.
 *
 * The deadline is written at login (and any time the effective duration is
 * recomputed — see `commitAuthenticatedSession`) and shortened in bulk when
 * an admin lowers an org cap (see the admin `session-duration` route).
 * `getUserId` enforces it on every authenticated request, including
 * `requireUserId`-only routes and single-route data requests, so a session past
 * its deadline can't keep calling actions (such as minting a personal access
 * token) without a page navigation. Impersonation paths enforce against the
 * admin's deadline, so a `requireUserId`-only route can't keep operating as the
 * impersonation target after the admin's session has expired or their admin
 * role was revoked.
 *
 * `nextSessionEnd === null` means "no enforced deadline" — applies to legacy
 * sessions from before this feature shipped. The default `User.sessionDuration`
 * is 1 year (matching the cookie's `Max-Age`), so a null deadline is
 * functionally identical to "natural cookie expiry" for users with default
 * settings. Every path that produces a sub-default effective duration —
 * fresh login, user setting change, admin cap change — also writes
 * `nextSessionEnd`, so there is no realistic state where an unenforced null
 * masks a tighter cap.
 */
export async function maybeAutoLogout(
  request: Request,
  user: { id: string; nextSessionEnd: Date | null },
  impersonatedUserId: string | null = null
): Promise<void> {
  if (user.nextSessionEnd === null) return;
  if (Date.now() <= user.nextSessionEnd.getTime()) return;
  // Don't redirect to /logout when we're already on /logout — root.tsx's
  // loader runs for every route (including /logout itself), so without this
  // guard an expired session would redirect to /logout in a loop and the
  // route's own loader (which destroys the session cookie) would never run.
  if (new URL(request.url).pathname === "/logout") return;

  // HIPAA audit trail: structured log lands in CloudWatch via stdout. Use
  // the stable `event` field to filter/aggregate auto-logout events.
  // `sourceIp` uses ALB's appended (last) X-Forwarded-For element, not the
  // first one, since the leading element is client-supplied and spoofable.
  logger.info("Auto-logout: session exceeded effective duration", {
    event: "session.auto_logout",
    userId: user.id,
    impersonatedUserId,
    nextSessionEnd: user.nextSessionEnd.toISOString(),
    requestPath: new URL(request.url).pathname,
    sourceIp: extractClientIp(request.headers.get("x-forwarded-for")),
  });
  return endSession(request);
}

// Pages outside a Support Access session go back to its org; data requests get a 403.
// Never-allowed pages get a 403 too, since the session's org can redirect to them.
async function supportAccessDenialResponse(request: Request, denial: SupportAccessDenial) {
  const url = new URL(request.url);
  const isResourceRequest = /^\/(?:resources|api)\//i.test(url.pathname);
  const isPageNavigation =
    request.method === "GET" && !(isResourceRequest && url.searchParams.has("_data"));
  if (!isPageNavigation || denial.reason === "never_allowed") {
    return new Response("Outside this Support Access session", { status: 403 });
  }
  const { homeSlug } = denial;
  if (!homeSlug) return redirect("/@");
  if (url.pathname === "/") return redirect(`/orgs/${homeSlug}`);
  return redirectWithErrorMessage(
    `/orgs/${homeSlug}`,
    request,
    "That page is outside this Support Access session."
  );
}

/**
 * The admin's own user id while they impersonate someone, otherwise undefined. The
 * impersonation cookie holds the target's id; this reads the signed-in admin instead.
 */
export async function getImpersonatorUserId(request: Request): Promise<string | undefined> {
  if (!(await getImpersonationId(request))) return undefined;
  const authUser = await authenticator.isAuthenticated(request);
  return authUser?.userId;
}

// Only an admin may act as an admin: a grant holder impersonating one would get the admin's powers.
async function impersonatesAdmin(
  request: Request,
  realUserId: string,
  impersonatedUserId: string
): Promise<boolean> {
  const target = await getUserById(impersonatedUserId);
  if (target && !target.admin) return false;
  logStaffRefusal({
    userId: realUserId,
    reason: "target_is_admin",
    path: new URL(request.url).pathname,
  });
  return true;
}

export async function getUserId(request: Request): Promise<string | undefined> {
  await endOverSupportAccessSession(request);
  const staffUser = await endLapsedStaffSession(request);
  const impersonatedUserId = await getImpersonationId(request);

  if (!impersonatedUserId) {
    const denial = await getSupportAccessDenial(request);
    if (denial) {
      const authUser = await authenticator.isAuthenticated(request);
      const realUser = authUser?.userId ? await getUserById(authUser.userId) : null;
      // A grant holder's session is kept to its org the same way an admin's is.
      if (realUser?.admin || (realUser && (await getImpersonationStaffGrant(request)))) {
        throw await supportAccessDenialResponse(request, denial);
      }
    }
  }

  if (impersonatedUserId) {
    // Impersonating: verify the real user (the admin) is still an admin and
    // enforce against their deadline (the cap belongs to the cookie, not the
    // target). If admin status was revoked, fall through to operate as the
    // admin themselves — otherwise a `requireUserId`-only route would keep
    // letting them act as the impersonation target after losing the role.
    const authUser = await authenticator.isAuthenticated(request);
    if (!authUser?.userId) return undefined;
    // The real user's session is checked whether or not they are still an admin.
    await enforceSessionPolicy(request, authUser.userId);
    const realUser =
      staffUser?.id === authUser.userId ? staffUser : await getUserById(authUser.userId);
    if (realUser?.admin) {
      await maybeAutoLogout(request, realUser, impersonatedUserId);
      return sessionUserId(request, impersonatedUserId, authUser.userId);
    }
    const kept =
      realUser && !(await impersonatesAdmin(request, realUser.id, impersonatedUserId))
        ? await keepsStaffImpersonation({
            realUser,
            sessionGrant: await getImpersonationStaffGrant(request),
            staffAccess: (user, organizationId, capability) =>
              staffAccess(user, organizationId, capability, request),
          })
        : undefined;
    if (realUser && kept && kept.level !== "none") {
      // Audit names the grant that allows the session now, which may not be the one it started under.
      if (kept.level === "grant") {
        noteAdminRequest(request, { captureBody: false, staffGrantId: kept.grantId });
      }
      await maybeAutoLogout(request, realUser, impersonatedUserId);
      // A grant gives no admin MFA exemption: the staff member's own orgs' MFA requirement applies.
      await enforceMfaSetup(request, authUser.userId);
      return sessionUserId(request, impersonatedUserId, authUser.userId);
    }
    if (realUser) await maybeAutoLogout(request, realUser);
    // Not an admin and no live grant: they act as themselves, so their orgs' MFA requirement applies.
    await enforceMfaSetup(request, authUser.userId);
    return sessionUserId(request, authUser.userId);
  }

  const authUser = await authenticator.isAuthenticated(request);
  // SSO session re-validation runs here so it covers both navigation
  // (getUser) and API fetches (requireUserId). It's single-flight and
  // throttled, so most requests do nothing; only SSO-marked sessions
  // touch Redis. Throws redirect("/logout") if the IdP says invalid.
  await revalidateSsoSession(request, authUser);
  if (authUser?.userId) {
    const user = await enforceSessionPolicy(request, authUser.userId);
    if (user) await maybeAutoLogout(request, { id: authUser.userId, ...user });
    await enforceMfaSetup(request, authUser.userId);
    return sessionUserId(request, authUser.userId);
  }
  return authUser?.userId;
}

/**
 * Once a staff member's grant ends, their Support Access session would keep them confined to the
 * org while they act as themselves. Any request ends that session; see `lapsedStaffSessionResponse`.
 * Returns the signed-in user it loaded, so `getUserId` doesn't load them again.
 */
async function endLapsedStaffSession(request: Request) {
  const sessionGrant = await getImpersonationStaffGrant(request);
  if (!sessionGrant) return undefined;
  const authUser = await authenticator.isAuthenticated(request);
  const realUser = authUser?.userId ? await getUserById(authUser.userId) : null;
  if (!realUser || realUser.admin) return realUser ?? undefined;
  const kept = await keepsStaffImpersonation({
    realUser,
    sessionGrant,
    staffAccess: (user, organizationId, capability) =>
      staffAccess(user, organizationId, capability, request),
  });
  const outcome = staffSessionOutcome(kept);
  if (outcome === "keep") return realUser;
  // The plugin couldn't answer: that is not a refusal, so the session and its audit trail stay.
  if (outcome === "retry") {
    logger.warn("Support Access session kept: staff access check unavailable", {
      userId: realUser.id,
      ...sessionGrant,
      reason: kept.level === "none" ? kept.reason : undefined,
    });
    throw staffAccessUnavailableResponse();
  }
  // Once per HTTP request: a document request runs several loaders, each with its own Request.
  const key: object = getHttpContext() ?? request;
  let ended = endedSessions.get(key);
  if (!ended) {
    endedSessions.set(key, (ended = endLapsedSession(request, realUser, sessionGrant)));
  }
  throw lapsedStaffSessionResponse(request, await ended);
}

/**
 * A timed session whose end has passed, for admins and grant holders alike: the cookie outlives it
 * by a short grace so that the next request ends it, audits the end and says so.
 */
async function endOverSupportAccessSession(request: Request) {
  if (!(await isSupportAccessSessionOver(request))) return;
  const authUser = await authenticator.isAuthenticated(request);
  const realUser = authUser?.userId ? await getUserById(authUser.userId) : null;
  if (!realUser) return;
  const key: object = getHttpContext() ?? request;
  let ended = endedSessions.get(key);
  if (!ended) endedSessions.set(key, (ended = endOverSession(request, realUser)));
  throw lapsedStaffSessionResponse(request, await ended);
}

async function endOverSession(
  request: Request,
  realUser: { id: string; admin: boolean }
): Promise<{ setCookies: string[]; location: string }> {
  const [organizationSlug] = (await getSupportAccessOrgSlugs(request)) ?? [];
  const first = await claimStaffSessionEnd(realUser.id, `over:${organizationSlug}`);
  if (first) {
    logger.info("Support Access session ended: its time is up", {
      userId: realUser.id,
      organizationSlug,
    });
  }
  // Loaded here: admin.server and staffAccessPages.server import this module.
  const [{ endImpersonationSession }, { staffAccessPagePath }] = await Promise.all([
    import("~/models/admin.server"),
    import("./staffAccessPages.server"),
  ]);
  const sessionCookie = await endImpersonationSession(request, { audit: first });
  const [org, pagePath] = await Promise.all([
    organizationSlug
      ? prisma.organization.findFirst({
          where: { slug: organizationSlug },
          select: { title: true },
        })
      : null,
    staffAccessPagePath(realUser),
  ]);
  const messages = await getMessageSession(request.headers.get("cookie"));
  setErrorMessage(messages, lapsedStaffSessionMessage(org?.title, null));
  return {
    setCookies: [sessionCookie, await commitMessageSession(messages)],
    location: pagePath ?? "/",
  };
}

/**
 * Clears the cookie; only the first request across instances audits the end and logs it. A page
 * load then goes to /admin/access (or home, for staff who can't open it) with a message saying
 * whose access ended and why.
 */
async function endLapsedSession(
  request: Request,
  realUser: { id: string; admin: boolean },
  sessionGrant: { grantId: string; organizationId: string }
): Promise<{ setCookies: string[]; location: string }> {
  const userId = realUser.id;
  const first = await claimStaffSessionEnd(userId, sessionGrant.grantId);
  if (first) {
    logger.info("Support Access session ended: grant no longer allows it", {
      userId,
      ...sessionGrant,
    });
  }
  // Loaded here: admin.server and staffAccessPages.server import this module.
  const [{ endImpersonationSession }, { staffAccessPagePath }] = await Promise.all([
    import("~/models/admin.server"),
    import("./staffAccessPages.server"),
  ]);
  const sessionCookie = await endImpersonationSession(request, { audit: first });
  const [end, org, pagePath] = await Promise.all([
    staffGrantEnd(userId, sessionGrant.grantId),
    prisma.organization.findFirst({
      where: { id: sessionGrant.organizationId },
      select: { title: true },
    }),
    staffAccessPagePath(realUser),
  ]);
  const messages = await getMessageSession(request.headers.get("cookie"));
  setErrorMessage(messages, lapsedStaffSessionMessage(org?.title, end));
  return {
    setCookies: [sessionCookie, await commitMessageSession(messages)],
    location: pagePath ?? "/",
  };
}

const endedSessions = new WeakMap<object, Promise<{ setCookies: string[]; location: string }>>();

/** Notes the session's user for audit logs, and the staff member behind an impersonation. */
function sessionUserId(request: Request, userId: string, impersonatorUserId?: string): string {
  noteSessionAuthentication(request, { userId, impersonatorUserId });
  return userId;
}

export type SessionAuthState = {
  nextSessionEnd: Date | null;
  sessionsValidAfter: Date | null;
  revokedSessions: Date[];
};

/** Reads a user's session deadline and revocations. Runs on every authenticated request. */
export async function getSessionAuthState(
  client: PrismaClientOrTransaction,
  userId: string
): Promise<SessionAuthState | null> {
  return client.user.findFirst({
    where: { id: userId },
    select: { nextSessionEnd: true, sessionsValidAfter: true, revokedSessions: true },
  });
}

/**
 * Ends the session when the access policy plugin no longer accepts it, when it was signed out or
 * revoked, or when its own window has closed. Returns the user's session state, or null on /logout.
 */
async function enforceSessionPolicy(
  request: Request,
  userId: string
): Promise<SessionAuthState | null> {
  const requestPath = new URL(request.url).pathname;
  if (requestPath === "/logout") return null;
  const times = getSessionTimes(await getUserSession(request));
  const decision = await checkSession({ userId, issuedAt: times.issuedAt });
  if (!decision.valid) {
    logger.warn("Session ended by access policy", {
      event: "auth.session_refused",
      userId,
      requestPath,
    });
    return endSession(request);
  }
  // The plugin can return the user's session state from its own read, saving one query per request.
  const { nextSessionEnd, sessionsValidAfter, revokedSessions } = decision;
  const state =
    nextSessionEnd !== undefined &&
    sessionsValidAfter !== undefined &&
    revokedSessions !== undefined
      ? { nextSessionEnd, sessionsValidAfter, revokedSessions }
      : await getSessionAuthState(prisma, userId);
  if (!state) return null;
  const reason = sessionEndReason(state, times, Date.now());
  if (reason) {
    logger.info("Session ended", {
      event: reason === "expired" ? "session.auto_logout" : "auth.revoked_session",
      userId,
      requestPath,
      sourceIp: extractClientIp(request.headers.get("x-forwarded-for")),
    });
    return endSession(request);
  }
  return state;
}

/**
 * Signs out this request's session: the cookie is cleared and the session is no longer accepted.
 * While impersonating, that is the admin's own session.
 */
export async function logout(request: Request, redirectTo: string): Promise<never> {
  const authUser = await authenticator.isAuthenticated(request);
  if (authUser?.userId) {
    const { issuedAt } = getSessionTimes(await getUserSession(request));
    await revokeSession(authUser.userId, issuedAt);
  }
  return authenticator.logout(request, { redirectTo });
}

/**
 * Keeps this request's session signed in after an account change set `userId`'s
 * `sessionsValidAfter` to `changedAt`, which ended their other sessions. Returns the Set-Cookie to
 * send, or undefined when nothing changed or this request isn't signed in as them.
 */
export async function keepCurrentSession(
  request: Request,
  userId: string,
  changedAt: Date | undefined
): Promise<string | undefined> {
  if (!changedAt) return undefined;
  const authUser = await authenticator.isAuthenticated(request);
  if (authUser?.userId !== userId) return undefined;
  const session = await getUserSession(request);
  const issuedAt = changedAt.getTime();
  const windowEnd =
    sessionWindowEnd(getSessionTimes(session)) ??
    issuedAt + DEFAULT_SESSION_DURATION_SECONDS * 1000;
  session.set(SESSION_ISSUED_AT_KEY, issuedAt);
  session.set(SESSION_EXPIRES_AT_KEY, windowEnd);
  return commitSession(session, { maxAge: DEFAULT_SESSION_DURATION_SECONDS });
}

export async function getUser(request: Request) {
  const userId = await getUserId(request);
  if (userId === undefined) return null;
  const user = await getUserById(userId);
  if (!user) {
    // Same loop-guard as in maybeAutoLogout: if /logout's loader is what
    // matched, let it destroy the cookie itself rather than redirecting in
    // circles via root.tsx.
    if (new URL(request.url).pathname === "/logout") return null;
    return endSession(request);
  }
  // Auto-logout for the non-impersonation path. The impersonation path was
  // already enforced inside `getUserId` against the admin's deadline, so
  // skip re-checking against the (impersonation target's) row here.
  const impersonationId = await getImpersonationId(request);
  if (!impersonationId) await maybeAutoLogout(request, user);
  return user;
}

export async function requireUserId(request: Request, redirectTo?: string) {
  const userId = await getUserId(request);
  if (!userId) {
    const url = new URL(request.url);
    // Only propagate the originating URL when it's a real user-navigable page.
    // Fetcher endpoints (e.g. /resources/*) and auth callbacks would render
    // blank or loop if used as a post-login destination.
    const finalRedirectTo = sanitizeRedirectPath(redirectTo ?? `${url.pathname}${url.search}`);
    const searchParams = new URLSearchParams([["redirectTo", finalRedirectTo]]);
    throw redirect(`/login?${searchParams}`);
  }
  return userId;
}

export type UserFromSession = Awaited<ReturnType<typeof requireUser>>;

export async function requireUser(request: Request) {
  const user = await getUser(request);
  if (!user) {
    const url = new URL(request.url);
    const finalRedirectTo = sanitizeRedirectPath(`${url.pathname}${url.search}`);
    const searchParams = new URLSearchParams([["redirectTo", finalRedirectTo]]);
    throw redirect(`/login?${searchParams}`);
  }

  // Shared with the root loader so the client never reads a different answer
  // than the one computed here.
  const { isImpersonating, isViewingAsUser } = await getImpersonationState(request, user.id);
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    displayName: user.displayName,
    avatarUrl: user.avatarUrl,
    admin: user.admin,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    dashboardPreferences: user.dashboardPreferences,
    confirmedBasicDetails: user.confirmedBasicDetails,
    mfaEnabledAt: user.mfaEnabledAt,
    isImpersonating,
    isViewingAsUser,
  };
}

/**
 * Whether admin-only UI should be rendered for this user.
 *
 * Display only. The "view as user" toggle is cosmetic and must never widen or
 * narrow a real security boundary — authorization stays on `user.admin`, the
 * route builder's `authorization` block and the per-feature access checks.
 *
 * The rule: the toggle changes what is *shown*, never what is *permitted or
 * what happens*. "Shown" is narrow — rendering and read-only listings. A badge,
 * a debug tooltip, an extra table column, a control that is merely hidden while
 * the handler behind it re-checks the raw flags: all fine.
 *
 * It does NOT extend to a value a request handler reads, nor to the option set
 * of a control that submits. An option list feeding a mutation is not display:
 * shrinking it changes what a submitted form is able to do, and where the
 * current value is not among the remaining options it can change which value
 * the form carries. Those stay on raw `user.admin || user.isImpersonating`, or
 * the admin's own submissions start behaving differently — or failing — the
 * moment they flip the toggle on.
 */
export function hasAdminDisplayAccess(
  user: {
    admin: boolean;
    isImpersonating: boolean;
    isViewingAsUser: boolean;
  },
  /**
   * `hasOrgAdminAccess` for the org the page is in: an admin impersonating, or a staff grant holder
   * with `ORG_ADMIN_UI`. Impersonating alone opens nothing: a grantee may hold only `IMPERSONATE`.
   */
  orgAdminAccess = false
): boolean {
  return (user.admin || orgAdminAccess) && !user.isViewingAsUser;
}

/**
 * Ends the session in this response: clears the cookie and redirects home. Server-side logouts
 * must not go through GET /logout, which refuses navigations that are not same-origin (a typed
 * URL or bookmark) without clearing the cookie, so the browser would loop.
 */
async function endSession(request: Request): Promise<never> {
  return authenticator.logout(request, { redirectTo: "/" });
}
