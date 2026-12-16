/**
 * Plugin-owned metadata for a built-in system role. The plugin returns
 * these in canonical order (highest authority first) so the dashboard
 * can render columns / build a level ladder without knowing role names.
 *
 * Roles the plugin chooses not to expose at all (e.g. seeded but hidden)
 * are not returned by `systemRoles()` — there's no "advertised but
 * absent" state.
 *
 * `available` indicates whether the role is assignable on the *org's
 * plan*. v1: Free/Hobby plans get Owner+Admin available; Pro+ adds
 * Developer. Consumers may render unavailable rows with an upgrade
 * badge, hide them, or otherwise gate UI on the flag.
 */
export type SystemRole = {
  id: string;
  name: string;
  description: string;
  available: boolean;
};

export type ApiKeyPreset = {
  id: string;
  label: string;
  description: string;
  /**
   * The plugin-generated, all-task scope template for this preset. The host
   * uses it only to preview the policy before creation; `prepareApiKeyPolicy`
   * remains the authorization source of truth.
   */
  scopes: string[];
  usesTaskSelection: boolean;
  limitsTasks?: boolean;
  available: boolean;
  source?: ApiKeyPresetSource;
  capabilities?: ApiKeyCapabilityMap;
};

type ApiKeyPresetSource = "organization";

export type ApiKeyAccessOptions = {
  presets: ApiKeyPreset[];
  catalogue: ApiKeyCapabilityCatalogue;
};

export type ApiKeyPresetMutationResult =
  | { ok: true; preset: ApiKeyPreset }
  | { ok: false; error: string };

export type ApiKeyPresetDeleteResult = { ok: true } | { ok: false; error: string };

export type ApiKeyPolicy = {
  presetId: string | null;
  scopes: string[];
};

// From the build variables cutoff, deploy presets read build variables only.
export type ApiKeyPresetOptions = {
  deployReadsBuildEnvVarsOnly?: boolean;
};

export type PrepareApiKeyPolicyResult =
  | { ok: true; policy: ApiKeyPolicy }
  | { ok: false; error: string };

export type ApiKeyPolicyDescription = {
  taskIdentifiers?: string[];
  capabilities?: ApiKeyCapabilityMap;
  unmatchedScopes?: string[];
};

export type Permission = {
  // `<action>:<subject>` — display name, derived from the ability rule.
  name: string;
  description: string;
  // Display bucket for the Roles page (e.g. "Runs", "Tasks"). The page
  // groups permissions by this string and lists groups in the order they
  // first appear in `allPermissions()`, so the plugin owns both the
  // bucket label and the section ordering. Omit for "no grouping".
  group?: string;
  // Inverted (deny) rules surface as ✗ in the Roles page.
  inverted?: boolean;
  // Rule conditions (e.g. `{ envType: "PRODUCTION" }`) — when present,
  // the Roles page renders a tier badge alongside the permission row.
  conditions?: Record<string, unknown>;
};

export type Role = {
  id: string;
  name: string;
  description: string;
  permissions: Permission[];
  isSystem: boolean;
};

export type RbacSubject =
  | { type: "user"; userId: string; organizationId: string; projectId?: string }
  | { type: "personalAccessToken"; tokenId: string; organizationId: string; projectId?: string }
  | { type: "publicJWT"; environmentId: string; organizationId: string; projectId?: string }
  // Host-owned per-attempt run token. Its ability comes from the token's signed scopes.
  | {
      type: "runToken";
      runId: string;
      attemptNumber: number;
      environmentId: string;
      organizationId: string;
      projectId?: string;
    }
  // A host-owned additional environment API key. The host builds its ability
  // from the effective scopes stored with the credential. Route builders use
  // `restricted` to fail closed when a scoped key reaches an endpoint without a
  // declared authorization resource. `apiKeyId` identifies the key for
  // attribution. Root/legacy environment keys keep the `user` subject.
  | {
      type: "apiKey";
      apiKeyId: string;
      restricted: boolean;
      /**
       * Set on a key known to be leaked (quarantined), which may only trigger tasks until then and
       * stops working entirely after. It must not be handed tokens that would let it do more, such
       * as the run-read token trigger responses carry, and any token it is handed expires by then.
       */
      quarantineExpiresAt?: Date;
      organizationId: string;
      projectId?: string;
    }
  // Delegated user-actor token (`tr_uat_…`): a short-lived, stateless
  // credential that authenticates as `userId`. `client` records what minted
  // it (e.g. a dashboard agent) for attribution.
  | {
      type: "userActor";
      userId: string;
      client?: string;
      // The environment the token was signed for, when it carries the claim.
      environmentId?: string;
      organizationId: string;
      projectId?: string;
    };

export type RbacResource = {
  type: string;
  id?: string;
  // Extra fields a route may pass for condition-based ability checks —
  // e.g. `envType` for env-tier-scoped rules ("Member can read envvars
  // unless envType === 'PRODUCTION'"). The plugin's ability matcher
  // reads these off the resource object; routes that don't use
  // conditional rules can keep passing `{ type, id? }`.
  [key: string]: unknown;
};

// The plugin contract carries the same env shape that host webapps' auth
// flows use. Defined in @trigger.dev/core so it's importable from any
// internal package without going through the plugin contract itself.
export type { AuthenticatedEnvironment } from "@trigger.dev/core/v3/auth/environment";
import type { AuthenticatedEnvironment as RbacEnv } from "@trigger.dev/core/v3/auth/environment";
import { generateJWT, validateJWT } from "@trigger.dev/core/v3/jwt";
import type { PersonalAccessTokenExpiry } from "./personalAccessTokenExpiry.js";

/** @deprecated Renamed to `AuthenticatedEnvironment`. Kept as alias for transitional code. */
export type RbacEnvironment = RbacEnv;

export type RbacUser = {
  id: string;
  email: string;
  name: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  admin: boolean;
  confirmedBasicDetails: boolean;
  isImpersonating: boolean;
};

/** Pre-built ability returned by authenticate* — all checks are sync, no DB call. */
export interface RbacAbility {
  // Array form means "grant access if any resource in the array passes" —
  // used by routes that touch multiple resources (e.g. a run also carries
  // a batch id, tags, a task identifier) so a JWT scoped to any of them
  // grants access.
  can(action: string, resource: RbacResource | RbacResource[]): boolean;
  canSuper(): boolean;
}

/**
 * Builds an ability from JWT scope strings like "read:runs",
 * "read:runs:run_abc", "read:all", "admin".
 *
 * This is the single source of truth for interpreting public-token scope
 * strings. Both the host's built-in fallback and any auth plugin import it
 * from here so a token minted by the host is decoded identically no matter
 * which auth path serves the request — two copies of this grammar would
 * drift, and the difference would silently change what a token grants.
 */
function parseScope(scope: string): { action: string; type?: string; id?: string } | undefined {
  const firstDelimiter = scope.indexOf(":");
  const action = firstDelimiter === -1 ? scope : scope.slice(0, firstDelimiter);
  if (!action) return undefined;
  if (firstDelimiter === -1) return { action };

  const secondDelimiter = scope.indexOf(":", firstDelimiter + 1);
  const type = scope.slice(
    firstDelimiter + 1,
    secondDelimiter === -1 ? undefined : secondDelimiter
  );
  if (secondDelimiter === -1) return { action, type: type || undefined };

  const id = scope.slice(secondDelimiter + 1);
  if (!id.trim()) return undefined;

  return { action, type: type || undefined, id };
}

/** Only exact bare `admin` represents unrestricted access. */
export function scopesGrantFullAccess(scopes: readonly string[]): boolean {
  return scopes.includes("admin");
}

/**
 * The one preset every install supports, including those with no preset
 * catalogue at all. `prepareApiKeyPolicy` takes a required `presetId`, so
 * callers that want a root-key-equivalent credential name this rather than
 * relying on a default — see the note on that method.
 */
export const FULL_ACCESS_PRESET_ID = "FULL_ACCESS";

// The closed vocabulary a public token / API-key scope can address. This is
// the ONE place the `action:type[:id]` string grammar's terms are enumerated,
// shared by the scope *generator* (a plugin's preset builder) and the host's
// scope *checks* so the two cannot drift on a rename/typo. Every value here is
// already public: it appears in the OSS webapp's route authorization
// declarations and in `buildJwtAbility`'s grammar. A plugin that gates
// resources beyond this set can widen the union locally — do not add
// non-public terms here.
//
// `admin` here is the resource-level action (e.g. `admin:sessions`, which
// closes sessions and updates their metadata). It is not the bare `admin`
// scope that grants full access: `buildScope` always appends a type, so it
// can't produce that.
export type RbacScopeAction =
  | "read"
  | "write"
  | "create"
  | "trigger"
  | "batchTrigger"
  | "admin"
  | "invoke";

export type RbacScopeResourceType =
  | "runs"
  | "runPayloads"
  | "runOutputs"
  | "tasks"
  | "batch"
  | "queues"
  | "deployments"
  | "envvars"
  | "buildEnvVars"
  | "apiKeys"
  | "branches"
  | "sessions"
  | "sessionSnapshots"
  | "sessionPins"
  | "sessionHandoffs"
  | "waitpoints"
  | "packets"
  | "oidc"
  | "inputStreams"
  | "sandboxes"
  | "prompts"
  | "tags"
  | "query"
  | "errors"
  | "webhooks"
  | "signals"
  | "gateway"
  | "devWorkers";

/**
 * Builds a single `action:type[:id]` scope string from typed parts. Scope
 * generators should construct every scope through this helper so the shared
 * `RbacScopeAction` / `RbacScopeResourceType` unions catch a mistyped or
 * renamed term at compile time — the drift the grammar comment above warns
 * about. `id` may itself contain colons (e.g. a tag like `env:staging`); it is
 * appended verbatim and decoded by `parseScope`'s slice-join.
 */
export function buildScope(
  action: RbacScopeAction,
  type: RbacScopeResourceType,
  id?: string
): string {
  if (id !== undefined && !id.trim()) {
    throw new Error("Scope resource IDs must not be empty");
  }

  return id === undefined ? `${action}:${type}` : `${action}:${type}:${id}`;
}

type ScopeTarget = true | Set<string>;

type CompiledScopes = {
  grantsFullAccess: boolean;
  allResourceActions: Set<string>;
  targetsByAction: Map<string, Map<string, ScopeTarget>>;
};

function compileScopes(scopes: readonly string[]): CompiledScopes {
  const allResourceActions = new Set<string>();
  const targetsByAction = new Map<string, Map<string, ScopeTarget>>();
  let grantsFullAccess = false;

  for (const scope of scopes) {
    const parsed = parseScope(scope);
    if (!parsed) continue;

    if (parsed.action === "admin" && !parsed.type) {
      grantsFullAccess = true;
      continue;
    }
    if (!parsed.type) continue;
    if (parsed.type === "all") {
      allResourceActions.add(parsed.action);
      continue;
    }

    let targetsByType = targetsByAction.get(parsed.action);
    if (!targetsByType) {
      targetsByType = new Map();
      targetsByAction.set(parsed.action, targetsByType);
    }

    const target = targetsByType.get(parsed.type);
    if (parsed.id === undefined) {
      targetsByType.set(parsed.type, true);
    } else if (target !== true) {
      const ids = target ?? new Set<string>();
      ids.add(parsed.id);
      targetsByType.set(parsed.type, ids);
    }
  }

  return { grantsFullAccess, allResourceActions, targetsByAction };
}

function matchingActionScope(
  compiled: CompiledScopes,
  action: string,
  resource: RbacResource
): string | undefined {
  if (compiled.allResourceActions.has(action)) return `${action}:all`;

  const target = compiled.targetsByAction.get(action)?.get(resource.type);
  if (target === true) return `${action}:${resource.type}`;
  return resource.id !== undefined && target?.has(resource.id) === true
    ? `${action}:${resource.type}`
    : undefined;
}

function matchingScope(
  compiled: CompiledScopes,
  action: string,
  resource: RbacResource
): string | undefined {
  return (
    matchingActionScope(compiled, action, resource) ?? matchingActionScope(compiled, "*", resource)
  );
}

export function buildJwtAbility(scopes: string[]): RbacAbility {
  const compiled = compileScopes(scopes);

  const matches = (action: string, resource: RbacResource): boolean =>
    compiled.grantsFullAccess || matchingScope(compiled, action, resource) !== undefined;

  return {
    can(action: string, resource: RbacResource | RbacResource[]): boolean {
      return Array.isArray(resource)
        ? resource.some((candidate) => matches(action, candidate))
        : matches(action, resource);
    },
    canSuper(): boolean {
      return false;
    },
  };
}

/**
 * What a quarantined API key (one known to be leaked) can still do until its deadline: trigger
 * tasks, including uploading large payloads, so the owner's production keeps running while they
 * swap in a new key. Run reads are left out because they return payloads and outputs.
 */
export const QUARANTINED_API_KEY_SCOPES = ["trigger:tasks", "batchTrigger:tasks", "write:packets"];

/**
 * The ability of a quarantined API key: the quarantine scopes, narrowed further by the key's own
 * ability when it has one, so a scoped key never gains access by being quarantined.
 */
export function buildQuarantinedAbility(keyAbility?: RbacAbility): RbacAbility {
  const quarantine = buildJwtAbility(QUARANTINED_API_KEY_SCOPES);
  const allows = (action: string, resource: RbacResource): boolean =>
    quarantine.can(action, resource) && (keyAbility?.can(action, resource) ?? true);

  return {
    can(action: string, resource: RbacResource | RbacResource[]): boolean {
      return Array.isArray(resource)
        ? resource.some((candidate) => allows(action, candidate))
        : allows(action, resource);
    },
    canSuper(): boolean {
      return false;
    },
  };
}

/** The subject of a quarantined API key: restricted, and ending at the quarantine deadline. */
export function quarantinedApiKeySubject({
  apiKeyId,
  expiresAt,
  organizationId,
  projectId,
}: {
  apiKeyId: string;
  expiresAt: Date;
  organizationId: string;
  projectId?: string;
}): RbacSubject {
  return {
    type: "apiKey",
    apiKeyId,
    restricted: true,
    quarantineExpiresAt: expiresAt,
    organizationId,
    projectId,
  };
}

export const UNRESTRICTED_API_KEY_SCOPE_USE = "unrestricted";

export type ApiKeyScopeMatcher = (
  action: string,
  resource: RbacResource | RbacResource[]
) => string | undefined;

export function buildScopeMatcher(scopes: readonly string[]): ApiKeyScopeMatcher {
  const compiled = compileScopes(scopes);

  return (action, resource) => {
    const candidates = Array.isArray(resource) ? resource : [resource];
    if (compiled.grantsFullAccess) {
      const first = candidates[0];
      return first ? scopeForRequest(action, first) : undefined;
    }
    for (const candidate of candidates) {
      const scope = matchingScope(compiled, action, candidate);
      if (scope) return scope;
    }
    return undefined;
  };
}

function scopeForRequest(action: string, resource: RbacResource): string {
  return `${action === "update" ? "write" : action}:${resource.type}`;
}

/**
 * Checks requested public-token scopes against an already-authenticated ability.
 * Scope parsing intentionally lives beside buildJwtAbility so minting and
 * validation use the same action:type[:id] grammar.
 */
export function scopesWithinAbility(
  scopes: string[],
  ability: RbacAbility
): { ok: boolean; deniedScopes: string[] } {
  const deniedScopes = scopes.filter((scope) => {
    const parsed = parseScope(scope);
    if (!parsed || (!parsed.type && parsed.action !== "admin")) {
      return true;
    }

    const resource = {
      type: parsed.type ?? "all",
      ...(parsed.id ? { id: parsed.id } : {}),
    };
    if (ability.can(parsed.action, resource)) return false;

    // A session scope narrowed to one channel or direction is contained by the
    // scope on the key it folds from, so a key holding `read:sessions:{id}` may
    // mint `read:sessions:{id}:out` (and the channel forms) for that session.
    return !(
      parsed.type === "sessions" &&
      parsed.id !== undefined &&
      sessionScopeAncestors(parsed.id).some((id) =>
        ability.can(parsed.action, { type: "sessions", id })
      )
    );
  });

  return { ok: deniedScopes.length === 0, deniedScopes };
}

// The ids a folded session scope id is contained by, nearest first. The fold
// grammar is `{key}[:channels:{name}][:out|:in]`; channel names cannot contain
// `:` and session externalIds may neither contain `:channels:` nor end in
// `:out`/`:in`, so unfolding by suffix is unambiguous. Mirrors the webapp's
// `sessionChannelResources` / `sessionStreamResources` fold.
function sessionScopeAncestors(id: string): string[] {
  const ancestors: string[] = [];
  let current = id;
  const direction = current.match(/:(?:out|in)$/);
  if (direction) {
    current = current.slice(0, -direction[0].length);
    ancestors.push(current);
  }
  const channel = current.match(/:channels:[^:]+$/);
  if (channel) {
    current = current.slice(0, -channel[0].length);
    ancestors.push(current);
  }
  return ancestors;
}

// ── Delegated user-actor token grammar ───────────────────────────────────
//
// A `tr_uat_…` token is the JWT body (signed HS256 with the platform secret)
// behind a routing prefix. Single source of truth for minting/verifying so
// the host, its fallback, and any auth plugin agree on the wire format — same
// reasoning as `buildJwtAbility`. Built on core's `generateJWT`/`validateJWT`
// so it shares the issuer/audience/alg the rest of the platform's JWTs use.

export const USER_ACTOR_TOKEN_PREFIX = "tr_uat_";
// Distinguishes a UAT from other platform-secret-signed JWTs.
const USER_ACTOR_KIND = "user_actor";

export type UserActorClaims = {
  userId: string;
  client?: string;
  sessionId?: string;
  // The id of the source PAT this token was minted from, when it was minted
  // from one. Hosts recheck it is still live so revoking the PAT invalidates
  // the token. Absent for flows with no source PAT (e.g. the dashboard agent).
  pat?: string;
  // The `RuntimeEnvironment.id` the token was minted for, so a route need not trust the request
  // body. Optional because other UAT flows are environment-agnostic.
  environmentId?: string;
  // The `Organization.id` the token was minted for. An org-scoped route may read across the
  // org's projects; `environmentId` stays the conversation's home environment.
  organizationId?: string;
  // Optional scope cap (e.g. `["read:runs"]`) — ceilings the token below the
  // user's role. Absent today; the auth path is already cap-ready.
  cap?: string[];
  // The token's own expiry (`exp`, epoch seconds) when signed with one. Used to
  // clamp the lifetime of anything minted from it — a delegated token can't be
  // exchanged for a longer-lived one.
  expiresAt?: number;
};

export function isUserActorToken(token: string): boolean {
  return token.startsWith(USER_ACTOR_TOKEN_PREFIX);
}

export async function signUserActorToken(
  secret: string,
  opts: {
    userId: string;
    client: string;
    sessionId?: string;
    environmentId?: string;
    organizationId?: string;
    pat?: string;
    cap?: string[];
    expirationTime?: string | number | Date;
    audience?: string;
  }
): Promise<string> {
  const jwt = await generateJWT({
    secretKey: secret,
    payload: {
      kind: USER_ACTOR_KIND,
      sub: opts.userId,
      act: {
        client: opts.client,
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts.environmentId ? { environmentId: opts.environmentId } : {}),
        ...(opts.organizationId ? { organizationId: opts.organizationId } : {}),
        ...(opts.pat ? { pat: opts.pat } : {}),
      },
      ...(opts.cap ? { cap: opts.cap } : {}),
    },
    expirationTime: opts.expirationTime ?? "1h",
    audience: opts.audience,
  });
  return `${USER_ACTOR_TOKEN_PREFIX}${jwt}`;
}

// undefined for anything that isn't a valid, unexpired, correctly-signed UAT.
export async function verifyUserActorToken(
  secret: string,
  token: string,
  opts?: { audience?: string }
): Promise<UserActorClaims | undefined> {
  if (!isUserActorToken(token)) return;

  const result = await validateJWT(
    token.slice(USER_ACTOR_TOKEN_PREFIX.length),
    secret,
    opts?.audience
  );
  if (!result.ok) return;

  const payload = result.payload;
  if (payload.kind !== USER_ACTOR_KIND || typeof payload.sub !== "string") return;

  const act = payload.act as
    | {
        client?: string;
        sessionId?: string;
        environmentId?: string;
        organizationId?: string;
        pat?: string;
      }
    | undefined;
  return {
    userId: payload.sub,
    client: act?.client,
    sessionId: act?.sessionId,
    environmentId: act?.environmentId,
    organizationId: act?.organizationId,
    pat: act?.pat,
    cap: Array.isArray(payload.cap) ? (payload.cap as string[]) : undefined,
    expiresAt: typeof payload.exp === "number" ? payload.exp : undefined,
  };
}

export type BearerAuthResult =
  | { ok: false; status: 401 | 403; error: string }
  | {
      ok: true;
      environment: RbacEnv;
      subject: RbacSubject;
      ability: RbacAbility;
      // `act` carries the acting user (`act.sub`) when the public JWT was
      // minted from a PAT/UAT exchange that stamped a delegation claim. Hosts
      // surface it for attribution (e.g. who resolved an error). `act.pat` is
      // the source PAT, which tokens minted for the request inherit. `act.sig`
      // signs the user together with the token's claims; it is passed through
      // unchecked, with `act.client`, `scopes` and `expiresAt` (the token's
      // `exp`) as minted, so the host, which holds the signing secret, can tell
      // whether it minted this token for this user.
      jwt?: {
        realtime?: { skipColumns?: string[] };
        oneTimeUse?: boolean;
        act?: { sub: string; client?: string; sig?: string; pat?: string };
        // The sealed source organization access token (`act.oat`) of a JWT exchanged from one,
        // which tokens minted for the request inherit.
        oat?: string;
        expiresAt?: number;
        scopes?: string[];
      };
    };

export type BearerAuthOptions = {
  allowJWT?: boolean;
  // Branch creation authenticates against the branchable Preview parent before
  // the requested child environment exists.
  allowPreviewParent?: boolean;
};

export type SessionAuthResult =
  | { ok: false; reason: "unauthenticated" | "unauthorized" }
  | { ok: true; user: RbacUser; subject: RbacSubject; ability: RbacAbility };

// PAT auth deliberately omits `environment` — PATs are user identity
// tokens, not environment tokens. The ability is resolved per-request
// from the user's role in the target org (passed via `context`),
// intersected with the PAT's optional max-role cap.
export type PatAuthResult =
  | { ok: false; status: 401 | 403; error: string; code?: undefined; expiredAt?: undefined }
  | {
      // The token exists but has expired. Both fields are set, so the host can tell the
      // caller why (and where to make a new one) instead of a bare 401.
      ok: false;
      status: 401;
      error: string;
      code: PersonalAccessTokenExpiry["code"];
      expiredAt: Date;
    }
  | {
      ok: true;
      tokenId: string;
      userId: string;
      // The token's stored expiry columns. Plugins reject expired tokens themselves; the host
      // rechecks these so a plugin and host on different versions can't let one through.
      // Optional only for plugins built against an older contract: when any is absent the host
      // looks the token up itself.
      expiresAt?: Date | null;
      idleTimeoutSeconds?: number | null;
      createdAt?: Date;
      // The token's stored `lastAccessedAt`, returned alongside the
      // identity so the host can throttle the per-request update in JS
      // (skip the DB roundtrip when the value is fresh). Plugins must
      // include this column in their auth lookup; the host owns the
      // throttle window + the UPDATE itself. Null on a never-accessed
      // token. The plugin contract requires this so the apiBuilder can
      // collapse PAT auth + lastAccessedAt update from 2 queries to 1
      // in the fresh-cache case — matching pre-RBAC main's query count.
      lastAccessedAt: Date | null;
      subject: RbacSubject;
      ability: RbacAbility;
    };

// Like PatAuthResult but stateless — a UAT has no stored row, so there's no
// `tokenId`/`lastAccessedAt`. The ability is `min(user's role in the target
// org, the token's optional scope cap)`, same cap-and-floor model as PATs.
export type UserActorAuthResult =
  | { ok: false; status: 401 | 403; error: string }
  | {
      ok: true;
      userId: string;
      // Optional only for plugins built against an older contract: a host enforcing the
      // environment claim must fail closed when it is absent.
      claims?: UserActorClaims;
      subject: RbacSubject;
      ability: RbacAbility;
    };

export interface RoleBaseAccessController {
  // True when a real RBAC plugin is loaded; false when the built-in
  // fallback is in use. Hosts gate behaviour that's only meaningful
  // when the plugin is present (e.g. skipping role-attachment writes,
  // hiding role-pickers in the UI, branching on whether ability checks
  // are authoritative or permissive).
  isUsingPlugin(): Promise<boolean>;

  // API routes (Bearer token): one DB query → identity + pre-built ability
  // options.allowJWT: when true, accepts PUBLIC_JWT tokens in addition to environment API keys
  authenticateBearer(request: Request, options?: BearerAuthOptions): Promise<BearerAuthResult>;

  // Dashboard loaders/actions (session cookie): one DB query → user + pre-built ability.
  // The caller resolves `userId` from the session cookie and passes it in.
  // (`null` means "no authenticated user"; the plugin returns `{ ok: false,
  // reason: "unauthenticated" }`.) The plugin used to take a
  // `helpers.getSessionUserId(request)` callback at create-time; pulling the
  // userId resolution into the caller drops a static module-load coupling
  // from the plugin's host module to the host's session-cookie code.
  authenticateSession(
    request: Request,
    context: { userId: string | null; organizationId?: string; projectId?: string }
  ): Promise<SessionAuthResult>;

  // PAT-authenticated routes (Authorization: Bearer tr_pat_…). The token
  // identifies the user; the effective ability is `min(user's current
  // role in the target org, the PAT's optional max-role cap)`. The user's
  // actual org membership is the floor — if they've been demoted or
  // removed, the PAT auto-narrows. The cap is set at PAT creation and
  // ceilings the token even when the user is more privileged.
  //
  // No plugin installed → fallback returns a permissive ability so PAT
  // routes that don't yet declare an `authorization` block keep working
  // exactly as they did pre-RBAC.
  /**
   * Revocation contract. An implementation MUST reject a token whose `revokedAt` is set exactly
   * as it rejects an unknown one, MUST NOT cache a successful authentication against the token,
   * its hash or its id, and MUST read the token's state from somewhere that sees a revocation
   * promptly. Revocation is the only kill switch a personal access token has, so any staleness in
   * that read is how long a revoked token keeps working. Caching the derived ability is fine; the
   * liveness of the credential itself is not.
   */
  authenticatePat(
    request: Request,
    context: { organizationId?: string; projectId?: string }
  ): Promise<PatAuthResult>;

  // Delegated user-actor token routes (Authorization: Bearer tr_uat_…). The
  // plugin verifies the token itself (stateless — no DB lookup of the token)
  // and resolves the same cap-and-floor ability a PAT would for the same
  // user: floor = the user's role in the target org (rejects non-members,
  // like authenticatePat), cap = the token's optional scope cap.
  //
  // No plugin installed → the fallback builds the ability from the token's own cap
  // (read-only when it declares none), never the blanket ability it gives a PAT.
  /**
   * Revocation contract. These tokens are stateless and long-lived, so the host re-checks on
   * every request that the source token named in the claims is still live, and that is the only
   * way to retire one. An implementation MUST NOT cache a successful result in a way that lets a
   * caller skip that re-check, and MUST return the token's own claims so the host re-checks the
   * right source token.
   */
  // `audience` overrides the expected token audience, for tokens minted for another resource.
  authenticateUserActor(
    request: Request,
    context: { organizationId?: string; projectId?: string },
    options?: { audience?: string }
  ): Promise<UserActorAuthResult>;

  // Convenience: authenticate + ability.can() check in one call; returns ok:false if check fails.
  // resource accepts the same single-or-array shape as RbacAbility.can — array form means
  // "grant access if any element passes".
  authenticateAuthorizeBearer(
    request: Request,
    check: { action: string; resource: RbacResource | RbacResource[] },
    options?: BearerAuthOptions
  ): Promise<BearerAuthResult>;

  authenticateAuthorizeSession(
    request: Request,
    context: { userId: string | null; organizationId?: string; projectId?: string },
    check: { action: string; resource: RbacResource | RbacResource[] }
  ): Promise<SessionAuthResult>;

  // Plugin-owned catalogue of built-in system roles for the given org,
  // in canonical order (highest authority first). Returns null when no
  // plugin is installed — there are no seeded roles to refer to in that
  // case (the default fallback's `allRoles` returns []).
  //
  // Hidden roles (e.g. Member in v1) are filtered out entirely. Each
  // entry's `available` flag reflects whether the org's plan permits
  // assigning that role; consumers can render unavailable entries with
  // an upgrade badge or hide them.
  systemRoles(organizationId: string): Promise<SystemRole[] | null>;

  // Plugin-owned API-key policy catalogue and policy generation. A null
  // catalogue means no plugin is installed. The host owns credentials and
  // persists the effective policy returned by prepareApiKeyPolicy().
  //
  // These three are OPTIONAL, and are the first optional members of this
  // interface — the distinction is deliberate. Methods the host cannot serve a
  // request without (authenticateBearer, authenticatePat, authenticateSession)
  // stay required. Capability extensions the host can degrade past are
  // optional, so a plugin built against an older contract still satisfies this
  // interface. That matters because the plugin is compiled against whichever
  // OSS commit its base image carries: making an additive capability required
  // turns every such addition into a lockstep two-repo merge, and turns a
  // plugin rollback into an image build failure instead of a graceful
  // degradation.
  //
  // Absence must fail CLOSED, and each default is chosen so it does:
  //   - apiKeyAccessOptions -> null (identical to "no plugin installed")
  //   - prepareApiKeyPolicy -> { ok: false } — NEVER a full-access default;
  //                            key creation stops, while already-issued keys
  //                            keep authorizing from their persisted scopes
  //   - describeApiKeyPolicy -> {} (presentation only)
  // LazyController applies these defaults, so host callers going through
  // `rbac` see a total surface and cannot forget the guard.
  apiKeyAccessOptions?(
    organizationId: string,
    presetOptions?: ApiKeyPresetOptions
  ): Promise<ApiKeyAccessOptions | null>;
  // `presetId` is deliberately required: an authorization function must not
  // have an implicit default, least of all a full-access one. A caller that
  // omits the field should fail to compile rather than silently mint an admin
  // credential. Installs with no preset catalogue pass "FULL_ACCESS".
  prepareApiKeyPolicy?(params: {
    organizationId: string;
    presetId: string;
    taskIdentifiers?: string[];
    capabilities?: ApiKeyCapabilityMap;
    presetOptions?: ApiKeyPresetOptions;
  }): Promise<PrepareApiKeyPolicyResult>;
  describeApiKeyPolicy?(policy: ApiKeyPolicy): Promise<ApiKeyPolicyDescription>;
  createApiKeyPreset?(params: {
    organizationId: string;
    name: string;
    description?: string;
    capabilities: ApiKeyCapabilityMap;
    limitsTasks?: boolean;
    createdById?: string;
  }): Promise<ApiKeyPresetMutationResult>;
  deleteApiKeyPreset?(params: {
    organizationId: string;
    presetId: string;
  }): Promise<ApiKeyPresetDeleteResult>;
  recordApiKeyScopeUse?(event: ApiKeyScopeUseEvent): void;
  apiKeyScopeUsage?(params: ApiKeyScopeUsageParams): Promise<ApiKeyScopeUsage[] | null>;

  // Role introspection. The fallback returns []; a plugin may return
  // its own role catalogue.
  allPermissions(organizationId: string): Promise<Permission[]>;
  allRoles(organizationId: string): Promise<Role[]>;

  // Of the roles returned by `allRoles(organizationId)`, which IDs may
  // be assigned right now? Used by the Teams page UI to disable
  // role-dropdown options the org isn't allowed to assign. The default
  // fallback returns every role id (permissive — it doesn't apply any
  // gating). Server-side enforcement lives in setUserRole; this method
  // is purely a UI affordance.
  getAssignableRoleIds(organizationId: string): Promise<string[]>;

  // Role management. Mutation methods return a discriminated Result
  // rather than throwing — the dashboard surfaces `error` strings
  // directly to the user (system role edits, gating, validation
  // conflicts), so a thrown exception is only ever for unexpected
  // failures (DB outage, bug). The default fallback returns
  // `{ ok: false, error: "RBAC plugin not installed" }` for these.
  createRole(params: {
    organizationId: string;
    name: string;
    description: string;
    permissions: string[];
  }): Promise<RoleMutationResult>;

  updateRole(params: {
    roleId: string;
    name?: string;
    description?: string;
    permissions?: string[];
  }): Promise<RoleMutationResult>;

  deleteRole(roleId: string): Promise<RoleAssignmentResult>;

  // Role assignments. Same Result discipline as the role-management
  // methods above. The default fallback returns
  // `{ ok: false, error: "RBAC plugin not installed" }`.
  getUserRole(params: {
    userId: string;
    organizationId: string;
    projectId?: string;
  }): Promise<Role | null>;

  // Batch variant for callers that need per-user roles for many users
  // in one round-trip (e.g. the Team page rendering N members).
  // Org-scoped only — project-scoped reads still go through getUserRole.
  // Returns a Map keyed by userId; users with no resolvable role map to
  // null. The default fallback returns a Map of all userIds → null.
  getUserRoles(userIds: string[], organizationId: string): Promise<Map<string, Role | null>>;

  // `onlyIfUnassigned` skips the write when the user already holds an assigned role in that scope
  // (the legacy fallback doesn't count), returning ok with that role as `previousRole`,
  // `changed: false` and `kept: true`.
  setUserRole(params: {
    userId: string;
    organizationId: string;
    roleId: string;
    projectId?: string;
    onlyIfUnassigned?: boolean;
  }): Promise<UserRoleAssignmentResult>;

  removeUserRole(params: {
    userId: string;
    organizationId: string;
    projectId?: string;
  }): Promise<RoleAssignmentResult>;

  // Deletes every role assignment (org and project scoped) the user holds in
  // the org, but only while they are not a member, checked in the same
  // statement. Clears roles left behind by an earlier membership without
  // touching a membership that exists by the time it runs.
  removeFormerMemberRoles(params: {
    userId: string;
    organizationId: string;
  }): Promise<RoleAssignmentResult>;

  // Which of `targetUserIds` the actor's role allows them to remove from the org. The host still
  // checks the permission to remove members, membership and the last-Owner guard, and lets a
  // member leave on their own. The default fallback returns every target, since it has no roles.
  // OPTIONAL for the same reason as the API-key methods above; LazyController fails closed (no
  // targets) when a plugin predates it.
  removableMembers?(params: {
    organizationId: string;
    actorUserId: string;
    targetUserIds: string[];
  }): Promise<string[]>;

  getTokenRole(tokenId: string): Promise<Role | null>;
  setTokenRole(params: { tokenId: string; roleId: string }): Promise<RoleAssignmentResult>;
  removeTokenRole(tokenId: string): Promise<RoleAssignmentResult>;
}

export type ApiKeyScopeUseEvent = {
  organizationId: string;
  environmentId: string;
  apiKeyId: string;
  used: string[];
};

export type ApiKeyScopeUsageParams = {
  organizationId: string;
  windowDays: number;
  apiKeys: { id: string; createdAt: Date; scopes: string[] }[];
};

export type ApiKeyCapabilityUsage = {
  lastUsedAt: Date | null;
  usedLevelId: string | null;
};

export type ApiKeyNarrowBlocker =
  | { kind: "tooLittleHistory"; trackedDays: number; minimumDays: number }
  | { kind: "usedOutsideCatalogue"; scopes: string[] }
  | { kind: "usedUnrestrictedRoutes" };

export type ApiKeyScopeUsage = {
  apiKeyId: string;
  trackedSince: Date;
  capabilities: Record<string, ApiKeyCapabilityUsage>;
  usedOutsideCatalogue: string[];
  usedUnrestrictedRoutes: boolean;
  narrowTo: ApiKeyCapabilityMap | null;
  narrowBlocker?: ApiKeyNarrowBlocker;
};

// Mutation result for role create/update — success carries the new
// `role`, failure carries a user-facing `error` string.
export type RoleMutationResult = { ok: true; role: Role } | { ok: false; error: string };

// Result for assignment / deletion mutations that don't return a value.
// `code` is an optional machine-readable reason so callers can branch on
// expected outcomes (e.g. `last_owner`, the guard that keeps an org from
// losing its final Owner) instead of matching the free-text `error`.
type RoleAssignmentErrorCode = "last_owner" | "not_a_member";
export type RoleAssignmentResult =
  | { ok: true }
  | { ok: false; error: string; code?: RoleAssignmentErrorCode };

// `setUserRole`'s result. On success, `previousRole` is the user's effective role in that scope
// before the write (null if they had none) and `changed` is whether the write changed it, both read
// in the write's transaction. Refuses a user who isn't a member of the organization (`not_a_member`).
export type UserRoleAssignmentResult =
  | { ok: true; previousRole: Role | null; changed: boolean; kept?: true }
  | Extract<RoleAssignmentResult, { ok: false }>;

import type { PluginDatabaseConfig } from "./databaseConfig.js";
import type { ApiKeyCapabilityCatalogue, ApiKeyCapabilityMap } from "./apiKeyCapabilities.js";

// Host-injected configuration the plugin can't read from the environment
// itself (the plugin runs in the host's process but owns no env contract).
export type RbacPluginConfig = {
  // Platform secret the host signs user-actor tokens with; the plugin uses
  // it to verify them in `authenticateUserActor`. Omitted → UAT auth 401s.
  userActorSecret?: string;
  // Database connections for a plugin that owns its own client. Omitted →
  // the plugin falls back to its own defaults.
  database?: PluginDatabaseConfig;
};

export type { PluginDatabaseConfig as RbacDatabaseConfig } from "./databaseConfig.js";

export interface RoleBasedAccessControlPlugin {
  create(config?: RbacPluginConfig): RoleBaseAccessController | Promise<RoleBaseAccessController>;
}
