import { json } from "@remix-run/server-runtime";
import {
  type PersonalAccessToken,
  type PrismaClientOrTransaction,
  type User,
} from "@trigger.dev/database";
import { compareCliLoginNetworks, needsNetworkConfirmation } from "./cliLoginNetwork.server";
import type { CreateAuthorizationCodeRequest } from "@trigger.dev/core/v3";
import cuid from "cuid";
import {
  ACCESS_TOKEN_V2_RANDOM_LENGTH,
  generateChecksummedKey,
  hasInvalidApiKeyChecksum,
} from "@trigger.dev/core/v3/apiKeys";
import { customAlphabet, nanoid } from "nanoid";
import { isApiKeyFormatV2Enabled } from "~/utils/apiKeys";
import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { z } from "zod";
import { $replica, prisma } from "~/db.server";
import { escapeName } from "~/mcp/tools/format/previewEscape";
import { mcpClientName } from "~/utils/mcpClient";
import { noteAdminRequest, recordAdminPatCreated } from "./adminAudit/adminAuditContext.server";
import {
  type CredentialRevocation,
  markCredentialHashRevoked,
  saveCredentialFingerprint,
  SYSTEM_ACTOR,
  userActor,
} from "./credentialFingerprints.server";
import { logger } from "./logger.server";
import { isMfaSetupRequired, mfaSetupRequiredMessage } from "./mfa/mfaRequirement.server";
import { rbac } from "./rbac.server";
import { decryptToken, encryptToken, hashToken } from "~/utils/tokens.server";
import { EncryptedValueSchema as EncryptedSecretValueSchema } from "~/utils/encryptionKeyring.server";
import { env } from "~/env.server";
import {
  isPersonalAccessTokenActive,
  isUserActorToken,
  personalAccessTokenEnd,
  personalAccessTokenExpiry,
  personalAccessTokenExpiryMessage,
  personalAccessTokenValidUntil,
  type PersonalAccessTokenExpiry,
  verifyUserActorToken,
  type UserActorClaims,
} from "@trigger.dev/rbac";
import { personalAccessTokensPath } from "~/utils/pathBuilder";
import { PERSONAL_ACCESS_TOKEN_EXPIRING_SOON_DAYS } from "./personalAccessTokenExpiryEmails.server";
import type { AdminAuditSourceEndpoint, AuditLogActor, AuditLogSource } from "@trigger.dev/plugins";
import { auditLogs } from "./auditLogs/auditLogs.server";
import { logStaffRefusal, staffTokenAccess } from "./staffAccess.server";
import { type AdminApiAccess, decideAdminApiAccess } from "./staffAccessDecision";

const tokenValueLength = 40;
//lowercase only, removed 0 and l to avoid confusion
const tokenGenerator = customAlphabet("123456789abcdefghijkmnopqrstuvwxyz", tokenValueLength);

// Skip the lastAccessedAt write if the existing value is already within this
// window. Eliminates per-auth UPDATE churn on a small narrow hot table; the
// /account/tokens UI reads this field at human granularity so a few-minute
// staleness is fine.
export const PAT_LAST_ACCESSED_THROTTLE_MS = 5 * 60 * 1000;

// How long an unconsumed CLI authorization code stays valid. Shared constant so
// the mint and read paths can't drift.
export const AUTHORIZATION_CODE_TTL_MS = 10 * 60 * 1000;

const SECONDS_PER_DAY = 24 * 60 * 60;

type CreatePersonalAccessTokenOptions = {
  name: string;
  userId: string;
  // Optional: when provided, persist a TokenRole row alongside the PAT
  // so PAT-authenticated requests pick up that role's permissions
  // (TRI-8749). The dashboard tokens page passes a chosen system role;
  // the CLI auth-code path doesn't pass one (legacy behaviour
  // preserved — those PATs run with no explicit role).
  roleId?: string;
  /** Where the mint came from, for the admin audit trail when the user is an admin. */
  auditSource?: AdminAuditSourceEndpoint;
  /** When the token stops working. Omitted for tokens that don't expire. */
  expiresAt?: Date;
  /** Seconds without use after which the token stops working. Omitted for no idle limit. */
  idleTimeoutSeconds?: number;
  /** The OAuth client this token is the grant for. */
  oauthClientId?: string;
  /** For callers inside a transaction, which record the audit entry once it commits. */
  skipAudit?: boolean;
  /** How the token was asked for, when the request doesn't say: the CLI login has no session. */
  auditLogSource?: AuditLogSource;
};

/** The columns `personalAccessTokenExpiry` reads, for every lookup that checks expiry. */
const expiryColumns = {
  expiresAt: true,
  idleTimeoutSeconds: true,
  lastAccessedAt: true,
  createdAt: true,
} as const;

export type PersonalAccessTokenExpiryOption = {
  /** Lifetime in days. */
  value: number;
  label: string;
};

/**
 * The lifetimes offered when creating a token on the dashboard, the preselected one, and the
 * longest, which also bounds a custom date.
 */
export function personalAccessTokenExpiryOptions(): {
  options: PersonalAccessTokenExpiryOption[];
  defaultDays: number;
  maxDays: number;
} {
  const days = env.PERSONAL_ACCESS_TOKEN_EXPIRY_DAYS;
  const defaultDays = days.includes(env.PERSONAL_ACCESS_TOKEN_DEFAULT_EXPIRY_DAYS)
    ? env.PERSONAL_ACCESS_TOKEN_DEFAULT_EXPIRY_DAYS
    : days[0];
  return {
    options: days.map((value) => ({ value, label: expiryLabel(value) })),
    defaultDays,
    maxDays: Math.max(...days),
  };
}

/**
 * Whether a dashboard-created token can expire at `expiresAt`: in the future, and no later than
 * the end of the UTC day the longest offered lifetime from today. The dashboard sends the end of
 * the chosen UTC day.
 */
export function isAllowedPersonalAccessTokenExpiry(
  expiresAt: Date,
  now: Date = new Date()
): boolean {
  const { maxDays } = personalAccessTokenExpiryOptions();
  const latest = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + maxDays + 1);
  const time = expiresAt.getTime();
  return time > now.getTime() && time <= latest;
}

function expiryLabel(days: number) {
  if (days % 365 === 0) {
    const years = days / 365;
    return years === 1 ? "1 year" : `${years} years`;
  }
  return days === 1 ? "1 day" : `${days} days`;
}

/** The JSON body for a failed `rbac.authenticatePat`, explaining an expired token. */
export function personalAccessTokenAuthFailureBody(failure: {
  error: string;
  code?: PersonalAccessTokenExpiry["code"];
  expiredAt?: Date;
}) {
  if (failure.code && failure.expiredAt) {
    return personalAccessTokenExpiryBody({ code: failure.code, expiredAt: failure.expiredAt });
  }
  return { error: failure.error };
}

/** The tokens page. The public origin, when set, is the one users can open from a CLI, CI log or email. */
export function personalAccessTokensUrl() {
  return `${env.PUBLIC_APP_ORIGIN ?? env.APP_ORIGIN}${personalAccessTokensPath()}`;
}

/** The 401 body for an expired token: a CLI login says to log in again, others where to make a new one. */
export function personalAccessTokenExpiryBody(expiry: PersonalAccessTokenExpiry) {
  return {
    error: personalAccessTokenExpiryMessage(expiry, personalAccessTokensUrl()),
    code: expiry.code,
  };
}

/** Returns obfuscated access tokens that aren't revoked, including expired ones */
export async function getValidPersonalAccessTokens(userId: string) {
  const personalAccessTokens = await prisma.personalAccessToken.findMany({
    select: {
      id: true,
      name: true,
      obfuscatedToken: true,
      createdAt: true,
      lastAccessedAt: true,
      expiresAt: true,
      idleTimeoutSeconds: true,
      oauthClient: { select: { id: true, displayName: true, selfReportedName: true, kind: true } },
    },
    where: {
      userId,
      revokedAt: null,
    },
  });

  return personalAccessTokens.map((pat) => ({
    id: pat.id,
    name: pat.oauthClient ? escapeName(pat.name) : pat.name,
    obfuscatedToken: pat.obfuscatedToken,
    createdAt: pat.createdAt,
    lastAccessedAt: pat.lastAccessedAt,
    expiresAt: pat.expiresAt,
    idleTimeoutLabel:
      pat.idleTimeoutSeconds === null
        ? null
        : expiryLabel(Math.round(pat.idleTimeoutSeconds / SECONDS_PER_DAY)),
    mcpClient: pat.oauthClient ? { ...pat.oauthClient, ...mcpClientName(pat.oauthClient) } : null,
    isExpired: personalAccessTokenExpiry(pat) !== undefined,
    isExpiringSoon:
      pat.expiresAt !== null &&
      personalAccessTokenExpiry(pat) === undefined &&
      pat.expiresAt.getTime() - Date.now() <=
        PERSONAL_ACCESS_TOKEN_EXPIRING_SOON_DAYS * SECONDS_PER_DAY * 1000,
  }));
}

export type ObfuscatedPersonalAccessToken = Awaited<
  ReturnType<typeof getValidPersonalAccessTokens>
>[number];

/**
 * Gets a PersonalAccessToken from an Auth Code, this only works within 10 mins of the auth code being created.
 * Codes are single use: the request that discloses the token also deletes the code.
 *
 * A code minted with a PKCE challenge only discloses its token to a caller holding both the
 * matching verifier and the approval code, which reaches only the browser that approved it.
 * Codes minted without a challenge are only honoured until `CLI_LOGIN_LEGACY_UNTIL`.
 */
export async function getPersonalAccessTokenFromAuthorizationCode(
  authorizationCode: string,
  proof: { codeVerifier?: string; approvalCode?: string } = {}
) {
  // Only allow authorization codes created within the short consent window.
  const validAfter = new Date(Date.now() - AUTHORIZATION_CODE_TTL_MS);
  const code = await prisma.authorizationCode.findFirst({
    select: {
      id: true,
      codeChallenge: true,
      approvalCodeHash: true,
      personalAccessToken: true,
    },
    where: {
      code: authorizationCode,
      createdAt: {
        gte: validAfter,
      },
    },
  });
  if (!code || code.personalAccessToken?.revokedAt) {
    throw new Error("Invalid authorization code, or code expired");
  }

  if (!code.codeChallenge && !isLegacyCliLoginAllowed()) {
    throw new Error(CLI_LOGIN_UPGRADE_REQUIRED_MESSAGE);
  }

  //there's no PersonalAccessToken associated with this code
  if (!code.personalAccessToken) {
    return {
      token: null,
    };
  }

  if (code.codeChallenge) {
    const verified =
      proof.codeVerifier !== undefined &&
      proof.approvalCode !== undefined &&
      code.approvalCodeHash !== null &&
      safeEqual(codeChallengeFor(proof.codeVerifier), code.codeChallenge) &&
      safeEqual(hashToken(normalizeApprovalCode(proof.approvalCode)), code.approvalCodeHash);

    if (!verified) {
      throw new Error("Invalid authorization code, or code expired");
    }
  }

  const consumed = await prisma.authorizationCode.deleteMany({ where: { id: code.id } });
  if (consumed.count === 0) {
    throw new Error("Invalid authorization code, or code expired");
  }

  const decryptedToken = decryptPersonalAccessToken(code.personalAccessToken);
  return {
    token: {
      token: decryptedToken,
      obfuscatedToken: code.personalAccessToken.obfuscatedToken,
    },
  };
}

export async function revokePersonalAccessToken(
  tokenId: string,
  userId: string,
  revocation: Pick<CredentialRevocation, "reason" | "revokedBy"> & {
    /** The event's reason, when it says more than the fingerprint's. */
    auditReason?: string;
  } = {
    reason: "revoked",
    revokedBy: userActor(userId),
  }
) {
  const revoked = await prisma.personalAccessToken.updateManyAndReturn({
    // Revoked once: a second revoke would record another event and move the fingerprint's time.
    where: {
      id: tokenId,
      userId,
      revokedAt: null,
    },
    data: {
      revokedAt: new Date(),
    },
    select: {
      id: true,
      name: true,
      obfuscatedToken: true,
      hashedToken: true,
      revokedAt: true,
      oauthClientId: true,
    },
  });

  if (revoked.length === 0) {
    throw new Error("PAT not found or already revoked");
  }

  recordPersonalAccessTokenRevoked(revoked[0], {
    ...revocation,
    revokedBy: revocation.revokedBy ?? userActor(userId),
  });
}

/**
 * After a revoke commits: marks the token's fingerprint revoked and records `pat.revoked`. A
 * revocation by `system` with no `source` had no request behind it, e.g. directory sync.
 */
export function recordPersonalAccessTokenRevoked(
  token: {
    id: string;
    name: string;
    obfuscatedToken: string;
    hashedToken: string;
    revokedAt: Date | null;
    oauthClientId?: string | null;
  },
  revocation: Pick<CredentialRevocation, "reason"> & {
    revokedBy: AuditLogActor;
    /** The event's reason, when it says more than the fingerprint's. */
    auditReason?: string;
    /** How the revoke was made, when the request's context doesn't say. */
    source?: AuditLogSource;
  }
) {
  markCredentialHashRevoked(token.hashedToken, {
    reason: revocation.reason,
    revokedBy: revocation.revokedBy,
    revokedAt: token.revokedAt ?? undefined,
  });
  const source =
    revocation.source ?? (revocation.revokedBy.type === "system" ? ("system" as const) : undefined);
  auditLogs.record({
    category: "credentials",
    action: "pat.revoked",
    ...patAuditFields(token, revocation.revokedBy),
    ...(source ? { source } : {}),
    changes: {
      reason: revocation.auditReason ?? revocation.reason,
      ...grantClient(token),
    },
  });
}

/**
 * The OAuth client an MCP grant's token was issued to, by row id: the token's name comes from the
 * client's self-chosen name, which anyone registering a client can copy.
 */
function grantClient(token: { oauthClientId?: string | null }): Record<string, string> {
  return token.oauthClientId ? { oauthClientId: token.oauthClientId } : {};
}

/** Records `pat.created`. Call once the token's row has committed. */
export function recordPersonalAccessTokenCreated(
  token: {
    id: string;
    name: string;
    obfuscatedToken: string;
    expiresAt: Date | null;
    oauthClientId?: string | null;
  },
  actor: AuditLogActor,
  source?: AuditLogSource
) {
  auditLogs.record({
    category: "credentials",
    action: "pat.created",
    ...patAuditFields(token, actor),
    ...(source ? { source } : {}),
    changes: { expiresAt: token.expiresAt?.toISOString() ?? null, ...grantClient(token) },
  });
}

/**
 * A PAT belongs to its user, not an organization, so its events have none and no organization's
 * log shows them. The actor is named because some callers run with no session (CLI login, directory
 * sync).
 */
function patAuditFields(
  token: { id: string; name: string; obfuscatedToken: string },
  actor: AuditLogActor
) {
  return {
    organizationId: null,
    target: { type: "pat", id: token.id, name: token.name },
    keyLast4s: [token.obfuscatedToken.slice(-4)],
    actor,
  };
}

export type PersonalAccessTokenAuthenticationResult = {
  userId: string;
  /** The PAT row id. Absent for delegated user-actor tokens. */
  tokenId?: string;
  /**
   * Verified claims when the caller presented a delegated user-actor token. They ride on the
   * result so no caller can hold the actor without its environment scope.
   */
  userActor?: UserActorClaims;
  /** When the PAT stops working, if it expires. Anything minted from it shouldn't outlive it. */
  validUntil?: Date;
};

/**
 * Smart-skip the `lastAccessedAt` write when the cached value is already
 * within the throttle window. Saves one DB roundtrip per "fresh" auth.
 *
 * Two layers of throttling: JS-side (`Date.now() - lastAccessedAt.getTime()`)
 * elides the SQL entirely when the caller already has a recent timestamp;
 * SQL-side `WHERE` clause inside the `updateMany` guards against concurrent
 * auths racing to a double-write when the JS check decides to fire.
 *
 * Called from both the legacy PAT flow (`authenticatePersonalAccessToken`)
 * and the apiBuilder's RBAC-routed PAT flow (which gets `lastAccessedAt`
 * from `rbac.authenticatePat`'s result). Keeps the throttle policy in one
 * place rather than expecting every plugin implementer to re-implement it.
 *
 * Returns the last-used time now in effect: the cached value when it was fresh, otherwise now.
 */
export async function updateLastAccessedAtIfStale(
  tokenId: string,
  lastAccessedAt: Date | null | undefined
): Promise<Date> {
  if (lastAccessedAt === undefined) {
    const row = await prisma.personalAccessToken.findFirst({
      where: { id: tokenId },
      select: { lastAccessedAt: true },
    });
    lastAccessedAt = row?.lastAccessedAt ?? null;
  }
  if (lastAccessedAt && Date.now() - lastAccessedAt.getTime() <= PAT_LAST_ACCESSED_THROTTLE_MS) {
    return lastAccessedAt; // fresh — no roundtrip
  }
  const now = new Date();
  // If a concurrent request wins the conditional write, it stored a time within the throttle
  // window of `now`, so `now` is still the last-used time to within that window.
  await prisma.personalAccessToken.updateMany({
    where: {
      id: tokenId,
      revokedAt: null,
      OR: [
        { lastAccessedAt: null },
        { lastAccessedAt: { lt: new Date(now.getTime() - PAT_LAST_ACCESSED_THROTTLE_MS) } },
      ],
    },
    data: { lastAccessedAt: now },
  });
  return now;
}

const AuthorizationHeaderSchema = z.string().regex(/^Bearer .+$/);

export async function authenticateApiRequestWithPersonalAccessToken(
  request: Request
): Promise<PersonalAccessTokenAuthenticationResult | undefined> {
  const token = getPersonalAccessTokenFromRequest(request);
  if (!token) {
    return;
  }

  // PAT-only: this helper checks no scopes and no capability context, and its callers include
  // actions and the admin gate. A delegated token is refused at the entrance and reaches the
  // API through the actor-aware routes instead, which do enforce its claims.
  if (isUserActorToken(token)) {
    logger.warn("Rejected a user-actor token at the PAT-only authentication helper");
    return;
  }

  return authenticatePersonalAccessToken(token);
}

export type AdminAuthenticationResult =
  | { ok: true; user: User }
  | { ok: false; status: 401 | 403; message: string; code?: string }
  /** The staff access plugin couldn't answer: not a refusal, so the client retries. */
  | { ok: false; status: 503; message: string; code?: string; retryAfterSeconds: number };

export type { AdminApiAccess };

/**
 * Authenticates a request via personal access token and checks the user is
 * an admin. Returns a discriminated result so callers can shape the failure
 * (throw a Response, wrap in neverthrow, return JSON, etc.) to fit their
 * context. See `requireAdminApiRequest` for the Remix loader/action wrapper.
 */
export async function authenticateAdminRequest(
  request: Request,
  access: AdminApiAccess
): Promise<AdminAuthenticationResult> {
  const authResult = await authenticateApiRequestWithPersonalAccessToken(request);

  if (!authResult) {
    noteAdminRequest(request, { actor: { kind: "unauthenticated" }, captureBody: false });
    const expiry = await getPersonalAccessTokenExpiry(request);
    if (expiry) {
      const { error, code } = personalAccessTokenExpiryBody(expiry);
      return { ok: false, status: 401, message: error, code };
    }
    return { ok: false, status: 401, message: "Invalid or Missing API key" };
  }

  const user = await prisma.user.findFirst({
    where: { id: authResult.userId },
  });

  if (!user) {
    noteAdminRequest(request, { actor: { kind: "unauthenticated" }, captureBody: false });
    return { ok: false, status: 401, message: "Invalid or Missing API key" };
  }

  const actor = {
    kind: "user_pat" as const,
    userId: user.id,
    email: user.email,
    isAdmin: user.admin,
    tokenId: authResult.tokenId,
  };
  noteAdminRequest(request, { actor, captureBody: false });

  // Admins pass every route. Anyone else needs this token bound to a live grant of theirs with the
  // route's capability (and org); the plugin decides.
  const decision = await decideAdminApiAccess({
    user,
    tokenId: authResult.tokenId,
    access,
    tokenAccess: staffTokenAccess,
  });
  if (decision.level === "none") {
    logStaffRefusal({
      userId: user.id,
      tokenId: authResult.tokenId,
      path: new URL(request.url).pathname,
      capability: "capability" in access ? access.capability : undefined,
      reason: decision.reason,
    });
    if (decision.reason === "plugin_error" || decision.reason === "plugin_timeout") {
      return {
        ok: false,
        status: 503,
        message: "Staff access is unavailable. Try again.",
        retryAfterSeconds: 5,
      };
    }
    // Generic on purpose: why it was refused is only in the log line above.
    return { ok: false, status: 403, message: "You must be an admin to perform this action" };
  }

  // Allowed: record the body, and the grant that allowed it beside the token id.
  noteAdminRequest(request, {
    actor: decision.level === "grant" ? { ...actor, staffGrantId: decision.grantId } : actor,
    captureBody: true,
  });
  return { ok: true, user };
}

/**
 * Remix loader/action wrapper around `authenticateAdminRequest` that throws
 * a Response on failure so routes can `await` without handling the error
 * branch. Uses `new Response` directly to avoid coupling this module to
 * `@remix-run/server-runtime`.
 */
export async function requireAdminApiRequest(
  request: Request,
  access: AdminApiAccess
): Promise<User> {
  const result = await authenticateAdminRequest(request, access);

  if (!result.ok) {
    throw new Response(JSON.stringify({ error: result.message, code: result.code }), {
      status: result.status,
      headers: {
        "Content-Type": "application/json",
        ...(result.status === 503 && { "Retry-After": String(result.retryAfterSeconds) }),
      },
    });
  }

  return result.user;
}

function getPersonalAccessTokenFromRequest(request: Request) {
  const rawAuthorization = request.headers.get("Authorization");

  const authorization = AuthorizationHeaderSchema.safeParse(rawAuthorization);
  if (!authorization.success) {
    return;
  }

  const personalAccessToken = authorization.data.replace(/^Bearer /, "");
  return personalAccessToken;
}

export async function authenticatePersonalAccessToken(
  token: string
): Promise<PersonalAccessTokenAuthenticationResult | undefined> {
  if (!token.startsWith(tokenPrefix)) {
    logger.warn(`PAT doesn't start with ${tokenPrefix}`);
    return;
  }

  // A v2-shaped token with a wrong checksum was never issued: no lookup.
  if (hasInvalidApiKeyChecksum(token)) return;

  const hashedToken = hashToken(token);

  const personalAccessToken = await prisma.personalAccessToken.findFirst({
    where: {
      hashedToken,
      revokedAt: null,
    },
  });

  if (!personalAccessToken) {
    // The token may have been revoked or is entirely invalid
    return;
  }

  // Checked before the lastAccessedAt write, so a request can't revive an idle-expired token.
  if (personalAccessTokenExpiry(personalAccessToken)) {
    return;
  }

  const lastUsedAt = await updateLastAccessedAtIfStale(
    personalAccessToken.id,
    personalAccessToken.lastAccessedAt
  );

  const decryptedToken = decryptPersonalAccessToken(personalAccessToken);

  if (decryptedToken !== token) {
    logger.error(
      `PersonalAccessToken with id: ${personalAccessToken.id} was found in the database with hash ${hashedToken}, but the decrypted token did not match the provided token.`
    );
    return;
  }

  if (await isMfaSetupRequired(personalAccessToken.userId)) {
    throw json({ error: mfaSetupRequiredMessage() }, { status: 403 });
  }

  return {
    userId: personalAccessToken.userId,
    tokenId: personalAccessToken.id,
    validUntil: personalAccessTokenValidUntil({
      ...personalAccessToken,
      lastAccessedAt: lastUsedAt,
    }),
  };
}

export function isPersonalAccessToken(token: string) {
  return token.startsWith(tokenPrefix);
}

/**
 * When the request's bearer is a personal access token that was revoked or has expired,
 * returns why and when. Lets a route that already rejected the request explain why.
 */
export async function getPersonalAccessTokenExpiry(
  request: Request
): Promise<PersonalAccessTokenExpiry | undefined> {
  const token = getPersonalAccessTokenFromRequest(request);
  if (!token || !isPersonalAccessToken(token) || hasInvalidApiKeyChecksum(token)) {
    return;
  }

  const personalAccessToken = await $replica.personalAccessToken.findFirst({
    where: { hashedToken: hashToken(token) },
    select: { ...expiryColumns, revokedAt: true },
  });
  return personalAccessToken ? personalAccessTokenEnd(personalAccessToken) : undefined;
}

/**
 * The 401 for a request whose personal access token didn't authenticate. If the token expired,
 * the body says when and where to make a new one; otherwise it carries `error`.
 */
export async function personalAccessTokenUnauthorizedResponse(
  request: Request,
  error = "Invalid or Missing Access Token"
): Promise<Response> {
  const expiry = await getPersonalAccessTokenExpiry(request);
  const body = expiry ? personalAccessTokenExpiryBody(expiry) : { error };
  return new Response(JSON.stringify(body), {
    status: 401,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * A user-actor token minted from a PAT carries the source PAT's id (`claims.pat`).
 * The token is stateless, so revoking the PAT can't invalidate it by itself — hosts
 * recheck the source PAT is still live here. A token with no `pat` (e.g. the dashboard
 * agent's) has no source to check and is left alone.
 */
export async function assertSourcePatActive(claims: UserActorClaims): Promise<boolean> {
  if (!claims.pat) return true;
  return isPersonalAccessTokenActive(prisma, claims.pat);
}

/**
 * Resolve + source-PAT-recheck a user-actor token for a verify site where `claims` may be
 * supplied by the RBAC plugin (the apiBuilder path). We re-verify the bearer locally so the
 * recheck reads the token's OWN `pat`, not the plugin's: a plugin image predating the `pat`
 * claim would deliver pat-less claims and silently no-op revocation here. Returns the claims
 * to act on, or undefined to deny. Locally-verified claims win whenever verification succeeds
 * — a plugin predating a claim would otherwise narrow the set the route builder scopes on —
 * and the plugin's claims are only the fallback.
 */
export async function resolveAndRecheckUserActorClaims(
  claims: UserActorClaims | undefined,
  bearer: string,
  audience?: string
): Promise<UserActorClaims | undefined> {
  const verified = await verifyUserActorToken(env.SESSION_SECRET, bearer, { audience });
  const resolved = audience ? verified : (verified ?? claims);
  if (!resolved) return undefined;
  return (await assertSourcePatActive(resolved)) ? resolved : undefined;
}

export const CLI_LOGIN_UPGRADE_REQUIRED_MESSAGE =
  "This version of the Trigger.dev CLI can no longer log in. Upgrade to the latest version (npx trigger.dev@latest login) and try again.";

/** Whether codes minted without a PKCE challenge, by CLIs that predate it, are still honoured. */
export function isLegacyCliLoginAllowed(now = new Date()) {
  return now < new Date(env.CLI_LOGIN_LEGACY_UNTIL);
}

/** Uppercase without 0, 1, I and O, so an approval code survives being read and retyped. */
const approvalCodeGenerator = customAlphabet("23456789ABCDEFGHJKLMNPQRSTUVWXYZ", 12);

/** Formats an approval code for display as XXXX-XXXX-XXXX. */
function formatApprovalCode(approvalCode: string) {
  return approvalCode.match(/.{1,4}/g)!.join("-");
}

/** Accepts an approval code as typed or pasted: any case, with or without separators. */
function normalizeApprovalCode(approvalCode: string) {
  return approvalCode.toUpperCase().replace(/[^0-9A-Z]/g, "");
}

export function codeChallengeFor(codeVerifier: string) {
  return createHash("sha256").update(codeVerifier).digest("base64url");
}

export function safeEqual(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Read-only lookup of an authorization code that is still mintable: it exists, is
 * unconsumed (`personalAccessTokenId: null`), and within the TTL. Lets the
 * consent-screen loader show Authorize vs expired/invalid without minting a PAT.
 * Returns null when the code can't be approved.
 */
export async function getMintableAuthorizationCode(
  authorizationCode: string,
  prismaClient = prisma
): Promise<{ legacy: boolean; createdAt: Date; requesterIp: string | null } | null> {
  const validAfter = new Date(Date.now() - AUTHORIZATION_CODE_TTL_MS);
  const code = await prismaClient.authorizationCode.findFirst({
    where: {
      code: authorizationCode,
      personalAccessTokenId: null,
      oauthClientId: null,
      createdAt: { gte: validAfter },
    },
    select: { codeChallenge: true, createdAt: true, requesterIp: true },
  });

  if (!code) {
    return null;
  }

  const legacy = code.codeChallenge === null;
  if (legacy && !isLegacyCliLoginAllowed()) {
    return null;
  }

  return { legacy, createdAt: code.createdAt, requesterIp: code.requesterIp };
}

/**
 * The requester IP is shown on the consent page and in the authorized-login email, so a value
 * that isn't an IP address (a forged `X-Forwarded-For` on an install without a proxy) isn't stored.
 */
export function createAuthorizationCode(
  options: Partial<Pick<CreateAuthorizationCodeRequest, "codeChallenge" | "callbackPort">> & {
    requesterIp?: string | null;
  } = {}
) {
  const requesterIp = options.requesterIp?.trim();
  return prisma.authorizationCode.create({
    data: {
      code: nanoid(64),
      codeChallenge: options.codeChallenge,
      callbackPort: options.callbackPort,
      requesterIp: requesterIp && isIP(requesterIp) !== 0 ? requesterIp : undefined,
    },
  });
}

/** The approver is on a different network from the one that started the login and hasn't confirmed it. */
export class CliLoginNetworkConfirmationRequiredError extends Error {
  constructor() {
    super(
      "This login was started from a different network. Confirm you started it on another machine before authorizing it."
    );
    this.name = "CliLoginNetworkConfirmationRequiredError";
  }
}

/**
 * Mints a new PersonalAccessToken for an Auth Code. Every authorization gets its own token, so a
 * login never hands out a secret that another CLI or MCP client is already using.
 *
 * For a code minted with a PKCE challenge it also issues the approval code the client needs to
 * exchange the code. The caller hands it to the approving browser only: by redirect to the
 * client's loopback `callbackPort`, or on the page for the user to paste.
 *
 * Compares the approver's network with the one that minted the code. With
 * `CLI_LOGIN_NETWORK_CHECK=confirm` a login from another network needs `confirmedDifferentNetwork`;
 * with `log` only the outcome (never the addresses) is logged.
 */
export async function createPersonalAccessTokenFromAuthorizationCode(
  authorizationCode: string,
  userId: string,
  approval: { approverIp?: string | null; confirmedDifferentNetwork?: boolean } = {}
) {
  // Only allow authorization codes created within the short consent window.
  const validAfter = new Date(Date.now() - AUTHORIZATION_CODE_TTL_MS);
  const code = await prisma.authorizationCode.findFirst({
    where: {
      code: authorizationCode,
      personalAccessTokenId: null,
      oauthClientId: null,
      createdAt: {
        gte: validAfter,
      },
    },
  });

  if (!code) {
    throw new Error("Invalid authorization code, code already used, or code expired");
  }

  if (!code.codeChallenge && !isLegacyCliLoginAllowed()) {
    throw new Error(CLI_LOGIN_UPGRADE_REQUIRED_MESSAGE);
  }

  const approvalCode = code.codeChallenge ? approvalCodeGenerator() : undefined;

  const networkMatch = compareCliLoginNetworks(code.requesterIp, approval.approverIp);

  if (env.CLI_LOGIN_NETWORK_CHECK !== "off") {
    logger.info("CLI login network check", {
      networkMatch,
      mode: env.CLI_LOGIN_NETWORK_CHECK,
      confirmedDifferentNetwork: approval.confirmedDifferentNetwork === true,
    });
  }

  if (
    env.CLI_LOGIN_NETWORK_CHECK === "confirm" &&
    needsNetworkConfirmation(networkMatch) &&
    approval.confirmedDifferentNetwork !== true
  ) {
    throw new CliLoginNetworkConfirmationRequiredError();
  }

  const token = await createPersonalAccessToken({
    name: "cli",
    userId,
    auditLogSource: "cli",
    auditSource: { ip: approval.approverIp ?? null, userAgent: null },
    idleTimeoutSeconds:
      env.CLI_LOGIN_IDLE_TIMEOUT_DAYS > 0
        ? env.CLI_LOGIN_IDLE_TIMEOUT_DAYS * SECONDS_PER_DAY
        : undefined,
  });

  const bound = await prisma.authorizationCode.updateMany({
    where: {
      id: code.id,
      personalAccessTokenId: null,
    },
    data: {
      personalAccessTokenId: token.id,
      approvalCodeHash: approvalCode ? hashToken(approvalCode) : undefined,
    },
  });

  if (bound.count === 0) {
    await revokePersonalAccessToken(token.id, userId);
    throw new Error("Invalid authorization code, code already used, or code expired");
  }

  return {
    ...token,
    requesterIp: code.requesterIp,
    networkMatch,
    approval: approvalCode
      ? { approvalCode: formatApprovalCode(approvalCode), callbackPort: code.callbackPort }
      : undefined,
  };
}

/** Deletes one page of authorization codes created before the cutoff. */
function deleteExpiredAuthorizationCodesPage(
  prismaClient: PrismaClientOrTransaction,
  cutoff: Date,
  batchSize: number
): Promise<number> {
  return prismaClient.$executeRaw`
    WITH page AS (
      SELECT id FROM "AuthorizationCode"
      WHERE "createdAt" < ${cutoff}
      LIMIT ${batchSize}
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM "AuthorizationCode" a
    USING page WHERE a.id = page.id
  `;
}

/**
 * Deletes authorization codes past their TTL, which can no longer be approved or exchanged, so
 * abandoned logins don't keep their requester IP. Bounded per run so a large backlog drains over
 * several runs.
 */
export async function sweepExpiredAuthorizationCodes(
  prismaClient: PrismaClientOrTransaction = prisma,
  options: { batchSize?: number; maxPages?: number; now?: Date } = {}
): Promise<{ deleted: number; pages: number }> {
  const { batchSize = 1000, maxPages = 50, now = new Date() } = options;
  const cutoff = new Date(now.getTime() - AUTHORIZATION_CODE_TTL_MS);
  let deleted = 0;
  let pages = 0;

  while (pages < maxPages) {
    const count = await deleteExpiredAuthorizationCodesPage(prismaClient, cutoff, batchSize);
    pages++;
    deleted += count;
    if (count < batchSize) break;
  }

  if (deleted > 0) {
    logger.info("Deleted expired authorization codes", { deleted, pages });
  }

  return { deleted, pages };
}

/** Created a new PersonalAccessToken, and return the token. We only ever return the unencrypted token once. */
export async function createPersonalAccessToken(
  {
    name,
    userId,
    roleId,
    auditSource,
    expiresAt,
    idleTimeoutSeconds,
    oauthClientId,
    skipAudit,
    auditLogSource,
  }: CreatePersonalAccessTokenOptions,
  prismaClient: PrismaClientOrTransaction = prisma
) {
  const token = createToken();
  const encryptedToken = encryptToken(token, env.ENCRYPTION_KEYRING);
  // The id is chosen here so the token's fingerprint can name it.
  const tokenId = cuid();
  await saveCredentialFingerprint({
    kind: "pat",
    value: token,
    organizationId: null,
    projectId: null,
    environmentId: null,
    credentialId: tokenId,
    name,
    createdBy: userActor(userId),
    expiresAt,
  });

  const personalAccessToken = await prismaClient.personalAccessToken.create({
    data: {
      id: tokenId,
      name,
      userId,
      encryptedToken,
      obfuscatedToken: obfuscateToken(token),
      hashedToken: hashToken(token),
      oauthClientId,
      expiresAt,
      idleTimeoutSeconds,
    },
  });

  // Persist the role choice via the RBAC plugin's setTokenRole. The
  // plugin may store this in a separate datastore from Prisma (e.g.
  // Drizzle on a different schema), so co-transactional inserts are
  // awkward — we use a compensating-delete pattern instead: if
  // setTokenRole fails, roll back the PAT row by deleting it. The auth
  // path treats "no role" as permissive (matches the default fallback)
  // so a brief orphan window between the two writes is harmless. The
  // compensating delete narrows that window from "until manual cleanup"
  // to "until the request returns".
  //
  // Skip the call entirely when no RBAC plugin is loaded — the OSS
  // fallback has no TokenRole table to write to. Gating on
  // `rbac.isUsingPlugin()` (rather than parsing the fallback's error
  // string) keeps the OSS-vs-cloud branch explicit and decoupled from
  // any specific error message.
  if (roleId && (await rbac.isUsingPlugin())) {
    const roleResult = await rbac.setTokenRole({
      tokenId: personalAccessToken.id,
      roleId,
    });
    if (!roleResult.ok) {
      await prisma.personalAccessToken
        .delete({ where: { id: personalAccessToken.id } })
        .catch((err) => {
          logger.error("Failed to compensating-delete PAT after TokenRole insert failed", {
            patId: personalAccessToken.id,
            roleResultError: roleResult.error,
            deleteError: err instanceof Error ? err.message : String(err),
          });
        });
      markCredentialHashRevoked(personalAccessToken.hashedToken, {
        revokedBy: SYSTEM_ACTOR,
        reason: "revoked",
      });
      throw new Error(`Failed to assign role to access token: ${roleResult.error}`);
    }
  } else if (roleId) {
    logger.debug("createPersonalAccessToken: no RBAC plugin, skipping role assignment", {
      patId: personalAccessToken.id,
      userId,
    });
  }

  if (!skipAudit) {
    void recordAdminPatCreated({
      userId,
      tokenId: personalAccessToken.id,
      name,
      source: auditSource,
    });
    recordPersonalAccessTokenCreated(personalAccessToken, userActor(userId), auditLogSource);
  }

  return {
    id: personalAccessToken.id,
    name,
    userId,
    token,
    obfuscatedToken: personalAccessToken.obfuscatedToken,
    expiresAt: personalAccessToken.expiresAt,
  };
}

export type CreatedPersonalAccessToken = Awaited<ReturnType<typeof createPersonalAccessToken>>;

const tokenPrefix = "tr_pat_";

/** Creates a PersonalAccessToken that starts with tr_pat_ (v2 adds a checksum, see @trigger.dev/core/v3/apiKeys) */
function createToken() {
  return isApiKeyFormatV2Enabled()
    ? generateChecksummedKey(tokenPrefix, ACCESS_TOKEN_V2_RANDOM_LENGTH)
    : `${tokenPrefix}${tokenGenerator()}`;
}

/** Obfuscates all but the first and last 4 characters of the token, so it looks like tr_pat_bhbd•••••••••••••••••••fd4a */
function obfuscateToken(token: string) {
  const withoutPrefix = token.replace(tokenPrefix, "");
  const obfuscated = `${withoutPrefix.slice(0, 4)}${"•".repeat(18)}${withoutPrefix.slice(-4)}`;
  return `${tokenPrefix}${obfuscated}`;
}

function decryptPersonalAccessToken(personalAccessToken: PersonalAccessToken) {
  const encryptedData = EncryptedSecretValueSchema.safeParse(personalAccessToken.encryptedToken);
  if (!encryptedData.success) {
    throw new Error(
      `Unable to parse encrypted PersonalAccessToken with id: ${personalAccessToken.id}: ${encryptedData.error.message}`
    );
  }

  const decryptedToken = decryptToken(encryptedData.data, env.ENCRYPTION_KEYRING);
  return decryptedToken;
}
