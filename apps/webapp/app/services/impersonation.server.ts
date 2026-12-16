import { createCookieSessionStorage, type Session } from "@remix-run/node";
import { SignJWT, jwtVerify, errors } from "jose";
import { randomUUID } from "node:crypto";
import { singleton } from "~/utils/singleton";
import { createRedisClient, type RedisClient } from "~/redis.server";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import {
  isSupportAccessExpired,
  resolveImpersonationState,
  supportAccessPolicy,
  type ImpersonationState,
  type SupportAccessDecision,
  type SupportAccessDenial,
  type SupportAccessRequestInfo,
} from "~/utils/impersonationState";
import { requestMemo } from "~/services/staffAccess.server";
import { decideSupportAccessOrgs } from "~/services/supportAccessOrgs.server";

const IMPERSONATION_MAX_AGE_SECONDS = 60 * 60 * 24;
// A timed session's cookie outlives its end by this much, so the next request reaches the server,
// which ends the session and records it, instead of the browser dropping the cookie silently.
const ENDED_SESSION_GRACE_SECONDS = 5 * 60;

const impersonationSessionStorage = createCookieSessionStorage({
  cookie: {
    name: "__impersonate", // use any name you want here
    sameSite: "lax", // this helps with CSRF
    path: "/", // remember to add this so the cookie will work in all routes
    httpOnly: true, // for security reasons, make this cookie http only
    secrets: [env.SESSION_SECRET],
    secure: env.NODE_ENV === "production", // enable this in prod only
    maxAge: IMPERSONATION_MAX_AGE_SECONDS,
  },
});

const IMPERSONATED_USER_ID_KEY = "impersonatedUserId";

// The org the session may open, and (request-mode only) when it ends.
const SUPPORT_ACCESS_ORG_SLUGS_KEY = "supportAccessOrgSlugs";
const SUPPORT_ACCESS_EXPIRES_AT_KEY = "supportAccessExpiresAt";
const SUPPORT_ACCESS_REQUEST_ID_KEY = "supportAccessRequestId";
// Set when a staff access grant, not `User.admin`, let the session start. Never trusted for access:
// `getUserId` asks the plugin again on every request. Used for the re-check's org and the audit.
const STAFF_GRANT_ID_KEY = "staffGrantId";
const STAFF_GRANT_ORG_ID_KEY = "staffGrantOrganizationId";

export type SupportAccessScope = {
  organizationSlugs: string[];
  expiresAt?: Date;
  /** The approved request the session runs under, so its end can say why, as its start does. */
  requestId?: string;
  /** The staff access grant the session started under, when the staff member isn't an admin. */
  staffGrant?: { grantId: string; organizationId: string };
};

/**
 * Display-only "view as user" flag. It lives on the impersonation cookie so it
 * is scoped to the impersonation session by construction: stop impersonating
 * and the flag goes with it.
 */
const VIEWING_AS_USER_KEY = "viewingAsUser";

function getImpersonationSession(request: Request) {
  return impersonationSessionStorage.getSession(request.headers.get("Cookie"));
}

function supportAccessRequestInfo(session: Session, request: Request): SupportAccessRequestInfo {
  return {
    orgSlugs: session.get(SUPPORT_ACCESS_ORG_SLUGS_KEY),
    url: new URL(request.url),
    method: request.method.toUpperCase(),
  };
}

// Once per request: a route that names its org by id costs a lookup, and every reader shares it.
function supportAccessDecision(session: Session, request: Request): Promise<SupportAccessDecision> {
  return requestMemo(request, "supportAccessDecision", async () => {
    const policy = supportAccessPolicy(supportAccessRequestInfo(session, request));
    return policy.type === "resolve" ? decideSupportAccessOrgs(request, policy) : policy;
  });
}

/** Why an impersonated request is outside its Support Access session, or undefined if it isn't. */
export async function getSupportAccessDenial(
  request: Request
): Promise<SupportAccessDenial | undefined> {
  if (!env.ADMIN_DASHBOARD_ENABLED) return undefined;
  const session = await getImpersonationSession(request);
  if (!session.get(IMPERSONATED_USER_ID_KEY)) return undefined;
  const decision = await supportAccessDecision(session, request);
  return decision.type === "deny" ? decision : undefined;
}

/** The approved request the current session runs under, if it runs under one. */
export async function getSupportAccessRequestId(request: Request): Promise<string | undefined> {
  const session = await getImpersonationSession(request);
  const requestId: unknown = session.get(SUPPORT_ACCESS_REQUEST_ID_KEY);
  return typeof requestId === "string" ? requestId : undefined;
}

export async function getSupportAccessOrgSlugs(request: Request): Promise<string[] | undefined> {
  const session = await getImpersonationSession(request);
  const slugs: unknown = session.get(SUPPORT_ACCESS_ORG_SLUGS_KEY);
  if (!Array.isArray(slugs)) return undefined;
  return slugs.filter((slug): slug is string => typeof slug === "string");
}

/** The grant a non-admin's session started under, read from the cookie. Never proof of access. */
export async function getImpersonationStaffGrant(
  request: Request
): Promise<{ grantId: string; organizationId: string } | undefined> {
  if (!env.ADMIN_DASHBOARD_ENABLED) return undefined;
  const session = await getImpersonationSession(request);
  const grantId: unknown = session.get(STAFF_GRANT_ID_KEY);
  const organizationId: unknown = session.get(STAFF_GRANT_ORG_ID_KEY);
  if (typeof grantId !== "string" || typeof organizationId !== "string") return undefined;
  return { grantId, organizationId };
}

export function commitImpersonationSession(session: Session) {
  const expiresAt = session.get(SUPPORT_ACCESS_EXPIRES_AT_KEY);
  if (typeof expiresAt !== "number") {
    return impersonationSessionStorage.commitSession(session);
  }

  const secondsLeft = Math.floor((expiresAt - Date.now()) / 1000);
  return impersonationSessionStorage.commitSession(session, {
    maxAge:
      Math.max(0, Math.min(IMPERSONATION_MAX_AGE_SECONDS, secondsLeft)) +
      ENDED_SESSION_GRACE_SECONDS,
  });
}

/**
 * When a request-mode session ends: the approved end, capped at 24 hours from the start. Every
 * commit keeps to it, so it can't move. Other sessions have no fixed end, because each commit
 * (e.g. the view-as-user toggle) restarts the cookie's `maxAge`.
 */
export function getSupportAccessExpiresAt(session: Session): Date | undefined {
  const expiresAt = session.get(SUPPORT_ACCESS_EXPIRES_AT_KEY);
  return typeof expiresAt === "number" ? new Date(expiresAt) : undefined;
}

export async function getImpersonationId(request: Request) {
  if (!env.ADMIN_DASHBOARD_ENABLED) return undefined;

  const session = await getImpersonationSession(request);
  if (isSupportAccessExpired(session.get(SUPPORT_ACCESS_EXPIRES_AT_KEY), Date.now())) {
    return undefined;
  }
  const impersonatedUserId = session.get(IMPERSONATED_USER_ID_KEY) as string | undefined;
  if (!impersonatedUserId) return undefined;
  if ((await supportAccessDecision(session, request)).type === "deny") return undefined;

  return impersonatedUserId;
}

/** A timed session past its recorded end, whose cookie is still here in its short grace. */
export async function isSupportAccessSessionOver(request: Request): Promise<boolean> {
  const session = await getImpersonationSession(request);
  const expiresAt: unknown = session.get(SUPPORT_ACCESS_EXPIRES_AT_KEY);
  return (
    !!session.get(IMPERSONATED_USER_ID_KEY) &&
    expiresAt !== undefined &&
    isSupportAccessExpired(expiresAt, Date.now())
  );
}

// Ignores ADMIN_DASHBOARD_ENABLED — only for terminating or auditing a session
// the gated reader no longer resolves, never for authorizing anything.
export async function getRawImpersonationId(request: Request) {
  const session = await getImpersonationSession(request);

  return session.get(IMPERSONATED_USER_ID_KEY) as string | undefined;
}

export async function setImpersonationId(
  userId: string,
  request: Request,
  supportAccess: SupportAccessScope
) {
  const session = await getImpersonationSession(request);

  session.set(IMPERSONATED_USER_ID_KEY, userId);

  session.set(SUPPORT_ACCESS_ORG_SLUGS_KEY, supportAccess.organizationSlugs);
  if (supportAccess.requestId) {
    session.set(SUPPORT_ACCESS_REQUEST_ID_KEY, supportAccess.requestId);
  } else {
    session.unset(SUPPORT_ACCESS_REQUEST_ID_KEY);
  }
  if (supportAccess.staffGrant) {
    session.set(STAFF_GRANT_ID_KEY, supportAccess.staffGrant.grantId);
    session.set(STAFF_GRANT_ORG_ID_KEY, supportAccess.staffGrant.organizationId);
  } else {
    session.unset(STAFF_GRANT_ID_KEY);
    session.unset(STAFF_GRANT_ORG_ID_KEY);
  }
  session.unset(SUPPORT_ACCESS_EXPIRES_AT_KEY);
  if (supportAccess.expiresAt) {
    const cap = Date.now() + IMPERSONATION_MAX_AGE_SECONDS * 1000;
    session.set(SUPPORT_ACCESS_EXPIRES_AT_KEY, Math.min(cap, supportAccess.expiresAt.getTime()));
  }

  return session;
}

export async function clearImpersonationId(request: Request) {
  const session = await getImpersonationSession(request);

  session.unset(IMPERSONATED_USER_ID_KEY);
  // The view-as-user flag only means anything inside an impersonation session,
  // so it never outlives one.
  session.unset(VIEWING_AS_USER_KEY);
  session.unset(SUPPORT_ACCESS_ORG_SLUGS_KEY);
  session.unset(SUPPORT_ACCESS_EXPIRES_AT_KEY);
  session.unset(SUPPORT_ACCESS_REQUEST_ID_KEY);
  session.unset(STAFF_GRANT_ID_KEY);
  session.unset(STAFF_GRANT_ORG_ID_KEY);

  return session;
}

/**
 * The impersonation state for a request, resolved against `resolvedUserId` — the
 * id the request actually authenticated as (what `getUser`/`getUserId` return).
 *
 * This is the one place the impersonation flags come from, so the values the
 * server computes for a route and the value the root loader publishes to the
 * client cannot disagree. See `resolveImpersonationState` for why the
 * impersonated id has to match the resolved user rather than merely be present.
 */
export async function getImpersonationState(
  request: Request,
  resolvedUserId: string | undefined
): Promise<ImpersonationState> {
  if (!env.ADMIN_DASHBOARD_ENABLED) {
    return resolveImpersonationState({
      impersonatedUserId: undefined,
      viewingAsUser: undefined,
      resolvedUserId,
    });
  }

  const session = await getImpersonationSession(request);
  const impersonatedUserId: unknown = session.get(IMPERSONATED_USER_ID_KEY);

  return resolveImpersonationState({
    impersonatedUserId,
    viewingAsUser: session.get(VIEWING_AS_USER_KEY),
    resolvedUserId,
    supportAccessExpiresAt: session.get(SUPPORT_ACCESS_EXPIRES_AT_KEY),
    supportAccess: impersonatedUserId ? await supportAccessDecision(session, request) : undefined,
  });
}

export async function setViewingAsUser(value: boolean, request: Request) {
  const session = await getImpersonationSession(request);

  if (value) {
    session.set(VIEWING_AS_USER_KEY, true);
  } else {
    session.unset(VIEWING_AS_USER_KEY);
  }

  return session;
}

// Impersonation token utilities for CSRF protection
const IMPERSONATION_TOKEN_EXPIRY_SECONDS = 5 * 60; // 5 minutes

function getImpersonationTokenSecret(): Uint8Array {
  return new TextEncoder().encode(env.SESSION_SECRET);
}

function getImpersonationTokenRedisClient(): RedisClient {
  return singleton("impersonationTokenRedis", () =>
    createRedisClient("impersonation:token", {
      host: env.CACHE_REDIS_HOST,
      port: env.CACHE_REDIS_PORT,
      username: env.CACHE_REDIS_USERNAME,
      password: env.CACHE_REDIS_PASSWORD,
      tlsDisabled: env.CACHE_REDIS_TLS_DISABLED === "true",
      clusterMode: env.CACHE_REDIS_CLUSTER_MODE_ENABLED === "1",
      keyPrefix: "impersonation:token:",
    })
  );
}

/**
 * Generate a signed one-time impersonation token for a user
 */
export async function generateImpersonationToken(userId: string): Promise<string> {
  const secret = getImpersonationTokenSecret();
  const now = Math.floor(Date.now() / 1000);

  const token = await new SignJWT({ userId })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(now)
    .setExpirationTime(now + IMPERSONATION_TOKEN_EXPIRY_SECONDS)
    .setIssuer("https://trigger.dev")
    .setAudience("https://trigger.dev/admin")
    .setJti(randomUUID())
    .sign(secret);

  return token;
}

/**
 * Validate and consume an impersonation token (prevents replay attacks)
 */
export async function validateAndConsumeImpersonationToken(
  token: string
): Promise<string | undefined> {
  try {
    const secret = getImpersonationTokenSecret();

    // Verify the token signature and expiration
    const { payload } = await jwtVerify(token, secret, {
      issuer: "https://trigger.dev",
      audience: "https://trigger.dev/admin",
    });

    const userId = payload.userId as string | undefined;
    if (!userId || typeof userId !== "string") {
      return undefined;
    }

    // Atomically mark the token as used to prevent replay attacks.
    // Use the jti (a short UUID) as the Redis key rather than the full JWT string.
    // If Redis is unavailable, fall back to JWT expiry as the only protection.
    if (env.CACHE_REDIS_HOST) {
      // Defensively reject tokens without a jti (e.g. issued before this change)
      if (!payload.jti) {
        logger.warn("Impersonation token missing jti claim, rejecting for safety");
        return undefined;
      }

      try {
        const redis = getImpersonationTokenRedisClient();
        const result = await redis.set(
          payload.jti,
          "1",
          "EX",
          IMPERSONATION_TOKEN_EXPIRY_SECONDS,
          "NX"
        );
        if (result !== "OK") {
          // Token was already used
          return undefined;
        }
      } catch (redisError) {
        logger.warn(
          "Redis unavailable for impersonation token tracking, relying on JWT expiry only",
          {
            error: redisError instanceof Error ? redisError.message : String(redisError),
          }
        );
      }
    }

    return userId;
  } catch (error) {
    if (error instanceof errors.JWTExpired || error instanceof errors.JWTInvalid) {
      return undefined;
    }
    logger.error("Error validating impersonation token", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
