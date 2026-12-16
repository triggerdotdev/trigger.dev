// Kept free of server imports so the order of checks can be tested on its own.
import {
  heldGrant,
  isPlatformCapability,
  NO_STAFF_CAPABILITIES,
  type OrgCapability,
  type PlatformCapability,
  type StaffAccessController,
  type StaffCapabilities,
  type StaffCapability,
} from "@trigger.dev/plugins";

export type StaffAccessLevel =
  | { level: "platform" }
  | { level: "grant"; grantId: string; expiresAt: Date }
  /** `reason` is for the server log at the point that refuses, never for the caller. */
  | { level: "none"; reason?: StaffRefusalReason | (string & {}) };

/**
 * Why the host refused, as the "Staff access refused" log line says it. The plugin may give a more
 * specific reason for an admin API token (`StaffAccessDecision.reason`), which is logged instead.
 */
type StaffRefusalReason =
  | "no_grant"
  | "plugin_missing"
  | "plugin_error"
  | "plugin_timeout"
  | "admin_only_route"
  | "no_token_id"
  | "org_unresolved"
  | "not_signed_in"
  | "page_access_none"
  | "target_is_admin";

/** Why a check could not be answered: the plugin is missing, threw or was slow. Not a refusal. */
export type StaffAccessUnavailable = "plugin_missing" | "plugin_error" | "plugin_timeout";

/**
 * True when the refusal means the plugin couldn't answer, not that no grant allows it: callers
 * that would end something on a refusal (a Support Access session) keep it and say try again.
 */
export function isStaffAccessUnavailable(access: StaffAccessLevel): boolean {
  return (
    access.level === "none" &&
    (access.reason === "plugin_missing" ||
      access.reason === "plugin_error" ||
      access.reason === "plugin_timeout")
  );
}

/** What everything the user's grants allow looks like when the plugin couldn't answer. */
export type StaffCapabilitiesAnswer = StaffCapabilities & { unavailable?: StaffAccessUnavailable };

/** How long the host waits for the plugin before it refuses. */
const STAFF_ACCESS_TIMEOUT_MS = 2_000;

export type StaffAccessInput = {
  /** The signed-in staff member, never an impersonated user: their own `User.admin`. */
  realUser: { id: string; admin: boolean };
  /** Null for platform capabilities. */
  organizationId: string | null;
  capability: StaffCapability;
  /**
   * Admin API requests: the personal access token they came with, owned by `realUser`. The plugin
   * then answers with `checkToken`: only a token bound to a live grant of its owner passes.
   */
  tokenId?: string;
  /** Loads the plugin; null when none is installed. Not called for admins. */
  controller(): Promise<StaffAccessController | null>;
  /**
   * Session requests: everything the user's grants allow, asked once per request. Answers
   * instead of `check`, which is only asked for an org the answer had to leave out.
   */
  capabilities?(): Promise<StaffCapabilitiesAnswer>;
  logError(message: string, fields: Record<string, unknown>): void;
  timeoutMs?: number;
};

/**
 * `User.admin` first, so a missing or broken plugin never locks out an admin. Everyone else needs
 * a live grant from the plugin; a plugin that throws, rejects or is slow refuses.
 */
export async function decideStaffAccess(input: StaffAccessInput): Promise<StaffAccessLevel> {
  if (input.realUser.admin) return { level: "platform" };

  if (input.capabilities && input.tokenId === undefined) {
    const held = await input.capabilities();
    if (held.unavailable) return { level: "none", reason: held.unavailable };
    const grant = heldGrant(held, input.organizationId, input.capability);
    if (grant) return { level: "grant", ...grant };
    if (held.complete || isPlatformCapability(input.capability)) {
      return { level: "none", reason: "no_grant" };
    }
  }

  const fields = {
    userId: input.realUser.id,
    organizationId: input.organizationId,
    capability: input.capability,
    ...(input.tokenId !== undefined && { tokenId: input.tokenId }),
  };
  try {
    const controller = await input.controller();
    if (!controller) return { level: "none", reason: "plugin_missing" };
    const question = {
      userId: input.realUser.id,
      organizationId: input.organizationId,
      capability: input.capability,
    };
    const decision = await askPlugin(
      {
        call: input.tokenId === undefined ? "check" : "check_token",
        capability: input.capability,
      },
      () =>
        input.tokenId === undefined
          ? controller.check(question)
          : controller.checkToken({ ...question, tokenId: input.tokenId }),
      (d) => (d.allowed ? { outcome: "allowed", grantId: d.grantId } : { outcome: "refused" }),
      "Staff access check",
      input.timeoutMs
    );
    if (!decision.allowed) return { level: "none", reason: decision.reason ?? "no_grant" };
    return { level: "grant", grantId: decision.grantId, expiresAt: decision.expiresAt };
  } catch (error) {
    input.logError("Staff access check failed", {
      ...fields,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      level: "none",
      reason: error instanceof TimeoutError ? "plugin_timeout" : "plugin_error",
    };
  }
}

class TimeoutError extends Error {}

/** One call the host made to the staff access plugin, as metrics and traces count it. */
export type StaffPluginCall = {
  call: "check" | "check_token" | "capabilities" | "page_access";
  outcome: "allowed" | "refused" | "error" | "timeout";
  /** When the call started, in ms since the epoch; it ended when the observer is told. */
  startedAt: number;
  capability?: StaffCapability;
  grantId?: string;
};

let pluginCallObserver: ((call: StaffPluginCall) => void) | undefined;

/** Set once at startup (staffAccessTelemetry.server.ts); this module stays free of server imports. */
export function observeStaffPluginCalls(observer: ((call: StaffPluginCall) => void) | undefined) {
  pluginCallObserver = observer;
}

/**
 * The plugin's answer, or a rejection once it has taken longer than the host waits (with no
 * `timeoutMs` limit for calls that never had one). The observer hears how every call ended.
 */
async function askPlugin<T>(
  call: Pick<StaffPluginCall, "call" | "capability">,
  ask: () => Promise<T>,
  outcomeOf: (answer: T) => Pick<StaffPluginCall, "outcome" | "grantId">,
  what: string,
  timeoutMs: number | null = STAFF_ACCESS_TIMEOUT_MS
): Promise<T> {
  const startedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const timeout =
    timeoutMs === null
      ? undefined
      : new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new TimeoutError(`${what} timed out`)), timeoutMs);
        });
  try {
    const answer = await (timeout ? Promise.race([ask(), timeout]) : ask());
    observe({ ...call, ...outcomeOf(answer), startedAt });
    return answer;
  } catch (error) {
    observe({ ...call, outcome: error instanceof TimeoutError ? "timeout" : "error", startedAt });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function observe(call: StaffPluginCall) {
  try {
    pluginCallObserver?.(call);
  } catch {
    // Telemetry never changes an access decision.
  }
}

/**
 * Whether a non-admin's Support Access session may go on: their own grant must still allow
 * `IMPERSONATE` in the org the session started in. Takes the signed-in staff member only, so an
 * impersonated user's grants can never keep the session alive.
 */
export async function keepsStaffImpersonation(input: {
  realUser: { id: string; admin: boolean };
  sessionGrant: { grantId: string; organizationId: string } | undefined;
  staffAccess(
    realUser: { id: string; admin: boolean },
    organizationId: string,
    capability: "IMPERSONATE"
  ): Promise<StaffAccessLevel>;
}): Promise<StaffAccessLevel> {
  if (!input.sessionGrant) return { level: "none", reason: "no_grant" };
  return input.staffAccess(input.realUser, input.sessionGrant.organizationId, "IMPERSONATE");
}

/** The orgs a user may see in the admin lists: every org, or these ids. */
export type StaffDirectory = string[] | "all";

/** How many orgs the admin lists name for a grantee. */
const MAX_DIRECTORY_ORGANIZATIONS = 100;

type CapabilitiesInput = {
  realUser: { id: string; admin: boolean };
  /** Everything the user's grants allow. Not called for admins. */
  capabilities(): Promise<StaffCapabilitiesAnswer>;
};

/**
 * The admin users and orgs lists: `User.admin` and `PLATFORM_DIRECTORY` see every org; anyone else
 * sees the orgs where they hold `BACK_OFFICE_VIEW` now.
 */
export async function decideStaffDirectory(input: CapabilitiesInput): Promise<StaffDirectory> {
  if (input.realUser.admin) return "all";
  if ((await input.capabilities()).platform.PLATFORM_DIRECTORY) return "all";
  return decideOrganizationsWithAccess({ ...input, capability: "BACK_OFFICE_VIEW" });
}

/** The orgs where the user holds this org capability now: every org for `User.admin`. */
export async function decideOrganizationsWithAccess(
  input: CapabilitiesInput & { capability: OrgCapability }
): Promise<StaffDirectory> {
  if (input.realUser.admin) return "all";
  const held = await input.capabilities();
  if (held.everyOrganization[input.capability]) return "all";
  return Object.entries(held.organizations)
    .filter(([, capabilities]) => capabilities[input.capability])
    .map(([organizationId]) => organizationId)
    .slice(0, MAX_DIRECTORY_ORGANIZATIONS);
}

/**
 * Everything the user's grants allow, from the plugin's `capabilities`. A missing, broken or slow
 * plugin allows nothing, and says so in `unavailable`. `User.admin` is checked by the caller.
 */
export async function decideStaffCapabilities(
  input: Pick<StaffAccessInput, "realUser" | "controller" | "logError" | "timeoutMs">
): Promise<StaffCapabilitiesAnswer> {
  try {
    const controller = await input.controller();
    if (!controller) return { ...NO_STAFF_CAPABILITIES, unavailable: "plugin_missing" };
    return await askPlugin(
      { call: "capabilities" },
      () => controller.capabilities(input.realUser.id),
      // The plugin answered; what the grants allow is up to each check.
      () => ({ outcome: "allowed" }),
      "Staff access lookup",
      input.timeoutMs
    );
  } catch (error) {
    input.logError("Staff access lookup failed", {
      userId: input.realUser.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      ...NO_STAFF_CAPABILITIES,
      unavailable: error instanceof TimeoutError ? "plugin_timeout" : "plugin_error",
    };
  }
}

/**
 * Who may open `/admin/access`, from the plugin's `pageAccess`; a plugin that throws or is slow
 * refuses, with the reason for the refusal log. `User.admin` is checked by the caller.
 */
export async function decidePageAccess(
  controller: StaffAccessController,
  userId: string,
  logError: StaffAccessInput["logError"],
  timeoutMs?: number
): Promise<{
  access: Awaited<ReturnType<StaffAccessController["pageAccess"]>>;
  reason?: StaffAccessUnavailable;
}> {
  try {
    const access = await askPlugin(
      { call: "page_access" },
      () => controller.pageAccess(userId),
      (access) => ({ outcome: access === "none" ? "refused" : "allowed" }),
      "Staff access page check",
      timeoutMs
    );
    return { access };
  } catch (error) {
    logError("Staff access page check failed", {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      access: "none",
      reason: error instanceof TimeoutError ? "plugin_timeout" : "plugin_error",
    };
  }
}

/**
 * The org an `orStaff` route acts in, from its own URL params only: never a body
 * field or a query string. Undefined when the route names none, which refuses.
 */
export function staffRouteOrganizationId(params: unknown): string | undefined {
  if (typeof params !== "object" || params === null) return undefined;
  const { orgId, organizationId } = params as Record<string, unknown>;
  const id = typeof orgId === "string" ? orgId : organizationId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/**
 * The answer to a request made on a lapsed staff Support Access session, once it has been ended.
 * A page load goes to `location` as the staff member, with the cookies that end the session and
 * flash the message. Anything else is refused: it was meant to run as the impersonated member, so
 * it must not run as either of them.
 */
export function lapsedStaffSessionResponse(
  request: Request,
  ended: { setCookies: string[]; location: string }
): Response {
  const headers = new Headers();
  for (const cookie of ended.setCookies) headers.append("Set-Cookie", cookie);
  if (request.method === "GET") {
    headers.set("Location", ended.location);
    return new Response(null, { status: 302, headers });
  }
  return new Response("This Support Access session has ended", { status: 403, headers });
}

/**
 * What a staff Support Access session does after `keepsStaffImpersonation`: go on while the grant
 * allows it, end only on a real refusal, and stay (answering try again) when the plugin couldn't
 * answer, so an outage never ends sessions or writes false "session ended" audit events.
 */
export function staffSessionOutcome(kept: StaffAccessLevel): "keep" | "retry" | "end" {
  if (kept.level !== "none") return "keep";
  return isStaffAccessUnavailable(kept) ? "retry" : "end";
}

/** What staff are told when the plugin couldn't answer: their grant may well be fine. */
export const STAFF_ACCESS_UNAVAILABLE_MESSAGE =
  "We couldn't check your staff access. Try again in a moment.";

/** The answer to a staff request the plugin couldn't decide: try again, nothing was ended. */
export function staffAccessUnavailableResponse(): Response {
  return new Response(STAFF_ACCESS_UNAVAILABLE_MESSAGE, {
    status: 503,
    headers: { "Retry-After": "5", "Content-Type": "text/plain; charset=utf-8" },
  });
}

/** "Your Support Access to Northwind Labs ended: the grant was revoked." */
export function lapsedStaffSessionMessage(
  organizationTitle: string | undefined,
  end: "revoked" | "ended" | "expired" | null
): string {
  const ended = `Your Support Access to ${organizationTitle ?? "that organization"} ended`;
  if (end === "revoked") return `${ended}: the grant was revoked.`;
  if (end === "ended") return `${ended}: you ended the grant.`;
  if (end === "expired") return `${ended}: the grant expired.`;
  return `${ended}.`;
}

/**
 * What an admin API route needs, as a staff grant would hold it. Org
 * routes name the org from their own params, or resolve it (a project's org) only when asked.
 * `adminOnly` says why no grant may ever call the route. `User.admin` passes every route.
 * test/adminRouteCapabilities.test.ts fails on a route that declares none of these.
 */
export type AdminApiAccess =
  | { capability: PlatformCapability }
  | {
      capability: OrgCapability;
      organizationId: string | undefined | (() => Promise<string | undefined>);
    }
  | { adminOnly: string };

/**
 * Whether an admin API request may go on: `User.admin` passes every route; anyone else needs the
 * route's capability from a grant their personal access token is bound to, and for org routes, in
 * the org the route names. No token id (a user-actor token), an `adminOnly` route or an org route
 * whose org doesn't resolve refuses without asking the plugin.
 */
export async function decideAdminApiAccess(input: {
  user: { id: string; admin: boolean };
  tokenId: string | undefined;
  access: AdminApiAccess;
  tokenAccess(
    owner: { id: string; admin: boolean },
    tokenId: string,
    organizationId: string | null,
    capability: StaffCapability
  ): Promise<StaffAccessLevel>;
}): Promise<StaffAccessLevel> {
  if (input.user.admin) return { level: "platform" };
  const { access, tokenId } = input;
  if ("adminOnly" in access) return { level: "none", reason: "admin_only_route" };
  if (!tokenId) return { level: "none", reason: "no_token_id" };
  let organizationId: string | null = null;
  if ("organizationId" in access) {
    const id =
      typeof access.organizationId === "function"
        ? await access.organizationId()
        : access.organizationId;
    if (!id) return { level: "none", reason: "org_unresolved" };
    organizationId = id;
  }
  return input.tokenAccess(input.user, tokenId, organizationId, access.capability);
}
