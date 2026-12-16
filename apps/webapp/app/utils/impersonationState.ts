/**
 * The rule for reading impersonation state off the impersonation cookie.
 *
 * Kept pure and free of server-only imports so it can be unit tested directly,
 * and so there is exactly one definition of "this request is impersonating" for
 * every caller to share.
 */

import { Result } from "neverthrow";

export type ImpersonationState = {
  isImpersonating: boolean;
  isViewingAsUser: boolean;
};

/**
 * Resolves the impersonation cookie's raw contents against the identity the
 * request actually authenticated as.
 *
 * Matching the impersonated id against `resolvedUserId` is deliberate. When an
 * admin's role is revoked mid-session the session falls back to the real admin's
 * id while the cookie still names the impersonation target, so "an impersonated
 * id is present" and "this request is impersonating" stop meaning the same
 * thing. Only the strict reading is correct there: that session is no longer
 * impersonating, and so it is not viewing as the user either.
 *
 * Every consumer has to agree on this, or the flags computed on the server and
 * the flag published to the client drift apart — the admin chrome would hide
 * itself on a session that is not impersonating at all.
 */
export function resolveImpersonationState(options: {
  impersonatedUserId: unknown;
  viewingAsUser: unknown;
  resolvedUserId: string | undefined;
  supportAccessExpiresAt?: unknown;
  /** The session's Support Access decision for this request; denied means not impersonating. */
  supportAccess?: SupportAccessDecision;
  now?: number;
}): ImpersonationState {
  const { impersonatedUserId, viewingAsUser, resolvedUserId } = options;

  const isImpersonating =
    typeof impersonatedUserId === "string" &&
    resolvedUserId !== undefined &&
    impersonatedUserId === resolvedUserId &&
    !isSupportAccessExpired(options.supportAccessExpiresAt, options.now ?? Date.now()) &&
    options.supportAccess?.type !== "deny";

  return {
    isImpersonating,
    // Display only, and meaningless outside an impersonation session, so it
    // never reads as on without one.
    isViewingAsUser: isImpersonating && viewingAsUser === true,
  };
}

// Unset for Allow sessions; anything but a future epoch-ms value counts as expired.
export function isSupportAccessExpired(expiresAt: unknown, now: number): boolean {
  if (expiresAt === undefined) return false;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return true;
  return expiresAt <= now;
}

export type SupportAccessRequestInfo = {
  orgSlugs: unknown;
  url: URL;
  method: string;
};

export type SupportAccessDenial = {
  type: "deny";
  reason: "never_allowed" | "outside_session" | "org_unresolved";
  homeSlug?: string;
};

export type SupportAccessDecision = { type: "allow" } | SupportAccessDenial;

/** What a request can name an org by. Each one is looked up and must land in the session's org. */
type OrgRefKind =
  | "orgSlug"
  | "organizationId"
  | "projectId"
  | "projectRef"
  | "projectSlug"
  | "environmentId"
  | "run"
  | "batch"
  | "deployment";

export type OrgRef = { kind: OrgRefKind; value: string };

/** Body or query fields a route acts on, by what each one names. */
export type OrgFields = Readonly<Record<string, OrgRefKind>>;

/**
 * A route outside /orgs/<slug> that names its org another way. The caller looks up `refs` and every
 * `fields` value the request carries, and allows it only when all of them are the session's org.
 */
export type SupportAccessResolve = {
  type: "resolve";
  refs: OrgRef[];
  fields: OrgFields;
  slugs: string[];
  homeSlug: string;
  /** A request that names no org is allowed: the route then reads nothing org-scoped. */
  orNone?: true;
};

const ORG_PATH = /^\/(?:resources\/)?orgs\/([^/?#]+)/;

// A project under an org path: it must belong to that org, whatever the route checks itself.
const ORG_PROJECT_PATH = /^\/(?:resources\/)?orgs\/[^/]+\/projects\/([^/]+)/i;
// Static routes beside `projects/$projectParam`: `v3` redirects back into /orgs/<slug>/projects/...,
// where the project is checked, and `new` is the create page an org with no project lands on.
const ORG_PROJECT_STATIC = new Set(["v3", "new"]);

function orgProjectSlug(original: string): string | undefined {
  const match = ORG_PROJECT_PATH.exec(original);
  return match && !ORG_PROJECT_STATIC.has(match[1].toLowerCase()) ? match[1] : undefined;
}

// A run under an org path: the run must belong to that org, whatever the route checks itself.
const ORG_RUN_PATH =
  /^\/(?:resources\/)?orgs\/[^/]+\/projects\/[^/]+\/(?:env\/[^/]+\/)?runs\/([^/]+)/i;
// Static routes beside `runs/$runParam`; any other segment there is read as a run id.
const ORG_RUN_STATIC = new Set([
  "ai-filter",
  "bulkaction",
  "children-statuses",
  "live",
  "smart-column-sample",
]);

function orgRunId(original: string): string | undefined {
  const match = ORG_RUN_PATH.exec(original);
  return match && !ORG_RUN_STATIC.has(match[1].toLowerCase()) ? match[1] : undefined;
}

// Account-level changes outlive the session and span every org, so they're never allowed.
const NEVER_ALLOWED = [
  /^\/account\/authorization-code(?:\/|$)/,
  /^\/resources\/account(?:\/|$)/,
  /^\/invite/,
  /^\/confirm-basic-details(?:\/|$)/,
  /^\/orgs\/new(?:\/|$)/,
  /^\/projects\/new(?:\/|$)/,
];

// The customer's account pages can be viewed, not changed.
const READ_ONLY = [/^\/account(?:\/|$)/];

// Link helpers that only redirect into /orgs/<slug>/..., where the org is checked. Helpers that
// name an id are in RESOLVED instead: their redirect would name the id's org and project.
const ORG_REDIRECTS = [/^\/_\//];

const ALWAYS_ALLOWED = [
  /^\/@(?:\/|$)/,
  /^\/admin(?:\/|$)/,
  /^\/logout(?:\/|$)/,
  // A grant holder's own step-up check; it verifies the staff member, never the customer.
  /^\/mfa\/verify$/,
  /^\/resources\/impersonation(?:\/|$)/,
  /^\/resources\/preferences\//,
  /^\/resources\/timezone$/,
  // The customer's own interaction with one notification, keyed by the notification alone.
  /^\/resources\/platform-notifications\/[^/]+\/(?:clicked|dismiss|seen)$/,
  /^\/resources\/incidents$/,
];

const ORG_FIELDS: OrgFields = {
  organizationId: "organizationId",
  projectId: "projectId",
  environmentId: "environmentId",
};

/**
 * Routes outside /orgs/<slug> that act on one org's data. The capture groups are the path params,
 * in `params` order; `fields` are the body or query fields the route acts on. Matched against the
 * decoded path with its case kept, since ids are case-sensitive.
 */
const RESOLVED: ReadonlyArray<{
  path: RegExp;
  params: OrgRefKind[];
  fields?: OrgFields;
  orNone?: true;
}> = [
  // Short links, resolved before they redirect.
  { path: /^\/runs\/([^/]+)$/i, params: ["run"] },
  { path: /^\/deployments\/([^/]+)$/i, params: ["deployment"] },
  { path: /^\/projects\/(?!v3$)([^/]+)(?:\/ai-help)?$/i, params: ["projectRef"] },
  // A run or deployment here is looked up inside the project, so the project decides the org.
  {
    path: /^\/projects\/v3\/([^/]+)(?:\/runs(?:\/[^/]+)?|\/deployments\/[^/]+|\/environment-variables|\/test|\/dashboards\/[^/]+)?$/i,
    params: ["projectRef"],
  },
  // Scoped to the org and project the query names, and unscoped without them.
  {
    path: /^\/resources\/platform-(?:notifications|changelogs)$/i,
    params: [],
    fields: { organizationId: "organizationId", projectId: "projectId" },
    orNone: true,
  },
  { path: /^\/resources\/runs\/([^/]+)(?:\/logs\/download)?$/i, params: ["run"] },
  { path: /^\/resources\/taskruns\/([^/]+)\/(?:cancel|debug|replay)$/i, params: ["run"] },
  {
    path: /^\/resources\/environments\/([^/]+)\/(?:runs\/tags|regenerate-api-key)$/i,
    params: ["environmentId"],
  },
  { path: /^\/resources\/packets\/([^/]+)\/.+$/i, params: ["environmentId"] },
  { path: /^\/resources\/batches\/([^/]+)\/check-completion$/i, params: ["batch"] },
  { path: /^\/resources\/docs\/projects\/([^/]+)\/dev-keys$/i, params: ["projectRef"] },
  { path: /^\/resources\/([^/]+)\/subscription\/portal$/i, params: ["orgSlug"] },
  // Each looks the deployment up within the path's project.
  {
    path: /^\/resources\/([^/]+)\/deployments\/(?:[^/]+\/(?:logs|cancel|promote|redeploy|review|rollback)|skew-protection-threshold)$/i,
    params: ["projectId"],
    fields: { environmentId: "environmentId" },
  },
  { path: /^\/deployments\/([^/]+)\/review$/i, params: ["deployment"] },
  // The session is looked up within the form's environment.
  {
    path: /^\/resources\/sessions\/[^/]+\/close$/i,
    params: [],
    fields: { environmentId: "environmentId" },
  },
  // The alert, group members and channels are looked up within the body's project and environment.
  {
    path: /^\/resources\/alerts\/(?:action|create|group|channels)$/i,
    params: [],
    fields: ORG_FIELDS,
  },
  { path: /^\/resources\/metric$/i, params: [], fields: ORG_FIELDS },
  { path: /^\/resources\/queues\/concurrency-keys$/i, params: [], fields: ORG_FIELDS },
  {
    path: /^\/resources\/branches\/(?:create|archive|auto-archive)$/i,
    params: [],
    fields: ORG_FIELDS,
  },
];

function sessionSlugs(orgSlugs: unknown): string[] | undefined {
  if (!Array.isArray(orgSlugs) || orgSlugs.length === 0) return undefined;
  if (!orgSlugs.every((s) => typeof s === "string")) return undefined;
  return orgSlugs.map((s) => s.toLowerCase());
}

const decodeSegment = Result.fromThrowable(decodeURIComponent, () => "malformed" as const);

// Matches the router, which decodes each segment. The caller lowercases it to match routes.
function decodedPath(pathname: string): string | undefined {
  const segments = Result.combine(pathname.split("/").map((s) => decodeSegment(s)));
  if (segments.isErr()) return undefined;
  return segments.value.map((s) => s.replace(/\//g, "%2F")).join("/");
}

/**
 * Default-deny: org pages must be the session's org, other routes that act on an org's data must
 * name it in a way `RESOLVED` knows, and anything else is refused. Where the org comes from an id,
 * the answer is `resolve`: the server looks the ids up and decides.
 */
export function supportAccessPolicy({
  orgSlugs,
  url,
  method,
}: SupportAccessRequestInfo): SupportAccessDecision | SupportAccessResolve {
  const slugs = sessionSlugs(orgSlugs);
  const neverAllowed = { type: "deny" as const, reason: "never_allowed" as const };
  const deny = { type: "deny" as const, reason: "outside_session" as const, homeSlug: slugs?.[0] };
  const original = decodedPath(url.pathname);
  if (original === undefined) return neverAllowed;
  const path = original.toLowerCase();
  if (NEVER_ALLOWED.some((re) => re.test(path))) return neverAllowed;
  if (ALWAYS_ALLOWED.some((re) => re.test(path))) return { type: "allow" };
  if (!slugs) return deny;
  // "/" would redirect to the customer's last-used org, so it goes to the session's org instead.
  if (path === "/") return deny;
  if (READ_ONLY.some((re) => re.test(path))) {
    return method === "GET" || method === "HEAD" ? { type: "allow" } : deny;
  }
  if (ORG_REDIRECTS.some((re) => re.test(path))) return { type: "allow" };

  const orgMatch = ORG_PATH.exec(path);
  if (orgMatch) {
    if (!slugs.includes(orgMatch[1])) return deny;
    const refs: OrgRef[] = [];
    const projectSlug = orgProjectSlug(original);
    if (projectSlug !== undefined) refs.push({ kind: "projectSlug", value: projectSlug });
    const runId = orgRunId(original);
    if (runId !== undefined) refs.push({ kind: "run", value: runId });
    if (refs.length === 0) return { type: "allow" };
    // The project's and run's org must be the path's org, not just any of the session's.
    return { type: "resolve", refs, fields: {}, slugs: [orgMatch[1]], homeSlug: slugs[0] };
  }

  for (const rule of RESOLVED) {
    const match = rule.path.exec(original);
    if (!match) continue;
    const refs = rule.params.map((kind, i) => ({ kind, value: match[i + 1] }));
    return {
      type: "resolve",
      refs,
      fields: rule.fields ?? {},
      slugs,
      homeSlug: slugs[0],
      ...(rule.orNone && { orNone: true }),
    };
  }
  return deny;
}

/**
 * The decision once every id a `resolve` named has been looked up: `orgSlugs` holds one entry per id,
 * undefined where the id names nothing. An unknown id is refused, and so is none at all unless the
 * rule allows that.
 */
export function decideResolved(
  policy: SupportAccessResolve,
  orgSlugs: Array<string | undefined>
): SupportAccessDecision {
  if (orgSlugs.length === 0 && policy.orNone) return { type: "allow" };
  if (orgSlugs.length === 0 || orgSlugs.some((slug) => slug === undefined)) {
    return { type: "deny", reason: "org_unresolved", homeSlug: policy.homeSlug };
  }
  return orgSlugs.every((slug) => policy.slugs.includes(slug!.toLowerCase()))
    ? { type: "allow" }
    : { type: "deny", reason: "outside_session", homeSlug: policy.homeSlug };
}

/**
 * The ids in `fields` that the query and body carry. Undefined when a field holds something other
 * than a string, which is refused like a body that doesn't parse.
 */
export function fieldRefs(
  fields: OrgFields,
  sources: Array<(name: string) => unknown[]>
): OrgRef[] | undefined {
  const refs: OrgRef[] = [];
  for (const [name, kind] of Object.entries(fields)) {
    for (const source of sources) {
      for (const value of source(name)) {
        if (typeof value !== "string" || value.length === 0) return undefined;
        refs.push({ kind, value });
      }
    }
  }
  return refs;
}

/** Every route rule, for the coverage test: which one a path falls under, if any. */
export function supportAccessRuleFor(pathname: string): string | undefined {
  const original = decodedPath(pathname);
  if (original === undefined) return undefined;
  const path = original.toLowerCase();
  if (NEVER_ALLOWED.some((re) => re.test(path))) return "never_allowed";
  if (ALWAYS_ALLOWED.some((re) => re.test(path))) return "always_allowed";
  if (READ_ONLY.some((re) => re.test(path))) return "read_only";
  if (ORG_REDIRECTS.some((re) => re.test(path))) return "org_redirect";
  if (ORG_PATH.test(path)) {
    if (orgRunId(original) !== undefined) return "org_run";
    return orgProjectSlug(original) === undefined ? "org_path" : "org_project";
  }
  if (RESOLVED.some((rule) => rule.path.test(original))) return "resolved";
  return undefined;
}
