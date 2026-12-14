import { tryCatch } from "@trigger.dev/core/v3";
import { env } from "~/env.server";
import { BUFFER_INGEST_API_PATH } from "~/v3/buffer/bufferRateLimit.server";
import { bearerTokenFromAuthorizationHeader } from "~/utils/bearerToken";
import { resolvePrivateApiKeyRateLimitScope } from "~/models/runtimeEnvironment.server";
import { resolveRunToken } from "~/services/oidc/runTokenAuth.server";
import { isRunTokenFormat } from "~/services/oidc/runTokenVerify";
import { batchStreamGrants } from "~/runEngine/concerns/batchStreamGrantsInstance.server";
import {
  clientIpFromHeaders,
  isIpAllowed,
  isUserActorToken,
  verifyUserActorToken,
} from "@trigger.dev/rbac";
import { authenticateAuthorizationHeader } from "./apiAuth.server";
import { recordApiRateLimitObservation } from "./apiRateLimitMetrics.server";
import {
  authorizationRateLimitMiddleware,
  type RateLimitTenant,
} from "./authorizationRateLimitMiddleware.server";
import { mcpResource } from "./oauth/metadata.server";
import { deploymentApiPaths } from "./deploymentApiPaths.server";
import type { Duration } from "./rateLimiter.server";
import { FEATURE_FLAG, FeatureFlagCatalog } from "~/v3/featureFlags";
import { orgFlags } from "~/v3/featureFlags.server";

const BATCH_STREAM_ITEMS_PATH = /^\/api\/v3\/batches\/([^/]+)\/items$/;

// Rate-limit key for a delegated (agent/PAT-minted) JWT. Its token value rotates every
// turn, so keying on the token would hand each turn a fresh bucket. Key on env+acting-user
// so the agent's traffic shares one bucket across turns. The `jwt-actor:` prefix keeps it
// off PRIVATE-key buckets, which key on the bare environment id.
export function jwtActorRateLimitIdentifier(environmentId: string, actorSub: string): string {
  return `jwt-actor:${environmentId}:${actorSub}`;
}

export async function userActorRateLimitIdentifier(token: string): Promise<string | undefined> {
  const claims =
    (await verifyUserActorToken(env.SESSION_SECRET, token).catch(() => undefined)) ??
    (await verifyUserActorToken(env.SESSION_SECRET, token, { audience: mcpResource() }).catch(
      () => undefined
    ));
  if (!claims) return undefined;
  return claims.pat ? `pat:${claims.pat}` : `user:${claims.userId}`;
}

/** The organization override for the metrics opt-in flag; anything unparseable reads as off. */
export function readApiRateLimitMetricsFlag(featureFlags: unknown): boolean {
  if (!featureFlags || typeof featureFlags !== "object" || Array.isArray(featureFlags)) {
    return false;
  }
  const parsed = FeatureFlagCatalog[FEATURE_FLAG.apiRateLimitMetricsEnabled].safeParse(
    (featureFlags as Record<string, unknown>)[FEATURE_FLAG.apiRateLimitMetricsEnabled]
  );
  return parsed.success ? parsed.data : false;
}

// The per-request bucket decision for the API limiter. Exported so the branch below
// (a delegated JWT keys on env+acting-user, everything else keeps its prior key) is
// testable without standing up the middleware and its Redis.
export async function resolveApiRateLimitOverride(
  authorizationValue: string,
  scopeHeaders: Record<string, string | undefined> = {}
): Promise<
  | { config?: unknown; identifier?: string; tenant?: RateLimitTenant; allowedIpRanges?: string[] }
  | undefined
> {
  const rawApiKey = bearerTokenFromAuthorizationHeader(authorizationValue);

  if (isUserActorToken(rawApiKey)) {
    const identifier = await userActorRateLimitIdentifier(rawApiKey);
    return identifier ? { identifier } : undefined;
  }

  if (rawApiKey.startsWith("tr_pat_") || rawApiKey.startsWith("tr_oat_")) {
    return await projectAccessTokenRateLimitOverride(authorizationValue, scopeHeaders);
  }

  if (rawApiKey.startsWith("tr_")) {
    const scope = await resolvePrivateApiKeyRateLimitScope(rawApiKey);

    if (!scope) {
      return;
    }

    return {
      config: scope.apiRateLimiterConfig,
      identifier: scope.environmentId,
      tenant: {
        organizationId: scope.organizationId,
        projectId: scope.projectId,
        environmentId: scope.environmentId,
        // The scope carries flags already resolved through orgFlags.
        // oxlint-disable-next-line trigger-flags/no-raw-org-flags -- rate limit scope, not an org row.
        metricsEnabled: readApiRateLimitMetricsFlag(scope.featureFlags),
      },
      allowedIpRanges: scope.allowedIpRanges,
    };
  }

  // Run tokens share their environment's bucket, like private keys. Without this each run would
  // get its own bucket keyed on the token hash.
  const runToken = rawApiKey;
  if (isRunTokenFormat(runToken)) {
    const environment = (await resolveRunToken(runToken))?.environment;
    if (!environment) {
      return;
    }

    return {
      config: environment.organization.apiRateLimiterConfig,
      identifier: environment.id,
      tenant: {
        organizationId: environment.organizationId,
        projectId: environment.projectId,
        environmentId: environment.id,
        metricsEnabled: readApiRateLimitMetricsFlag(orgFlags(environment.organization)),
      },
    };
  }

  // Private keys (root and additional) returned above, so no IP-restricted key reaches here.
  const authenticatedEnv = await authenticateAuthorizationHeader(authorizationValue, {
    allowPublicKey: true,
    allowJWT: true,
    clientIp: null,
  });

  if (!authenticatedEnv || !authenticatedEnv.ok) {
    return;
  }

  if (authenticatedEnv.type === "PUBLIC_JWT") {
    const config = {
      type: "fixedWindow",
      window: env.API_RATE_LIMIT_JWT_WINDOW,
      tokens: env.API_RATE_LIMIT_JWT_TOKENS,
    } as const;

    // A delegated JWT (agent/PAT-minted) shares one bucket per env+acting-user across turns.
    // A browser realtime JWT carries no `act`, so it keeps the hashed-token fallback.
    if (authenticatedEnv.actor?.sub) {
      return {
        config,
        identifier: jwtActorRateLimitIdentifier(
          authenticatedEnv.environment.id,
          authenticatedEnv.actor.sub
        ),
      };
    }

    return { config };
  }

  return {
    config: authenticatedEnv.environment.organization.apiRateLimiterConfig,
    // Public keys are browser-distributed, so keep them on per-key buckets.
    identifier: authenticatedEnv.type === "PRIVATE" ? authenticatedEnv.environment.id : undefined,
  };
}

// The headers a PAT or OAT names its target environment with.
const PROJECT_ACCESS_TOKEN_SCOPE_HEADERS = [
  "x-trigger-project-ref",
  "x-trigger-environment",
  "x-trigger-branch",
];

/**
 * A PAT or OAT that targets an environment it can reach spends that environment's budget, at the
 * organization's limit, like the environment's own keys. Otherwise it keeps its own default bucket:
 * the target is checked first, so naming another tenant's project can't drain its budget.
 */
async function projectAccessTokenRateLimitOverride(
  authorizationValue: string,
  scopeHeaders: Record<string, string | undefined>
) {
  const headers = new Headers({ Authorization: authorizationValue });
  for (const [name, value] of Object.entries(scopeHeaders)) {
    if (value !== undefined) headers.set(name, value);
  }
  // Loaded on first use: it brings in the database clients and the RBAC controller.
  const { authenticateProjectAccessToken } = await import("./projectAccessToken.server");
  const [error, result] = await tryCatch(
    authenticateProjectAccessToken(new Request("http://rate-limit.local", { headers }), {
      recordAccess: false,
    })
  );
  if (error || !result) return;

  const { environment } = result.authentication;
  // A branch shares its parent environment's budget, as the parent's keys do.
  const environmentId = environment.parentEnvironmentId ?? environment.id;
  return {
    config: environment.organization.apiRateLimiterConfig,
    identifier: environmentId,
    tenant: {
      organizationId: environment.organizationId,
      projectId: environment.projectId,
      environmentId,
      metricsEnabled: readApiRateLimitMetricsFlag(orgFlags(environment.organization)),
    },
  };
}

const apiRateLimiterBaseOptions = {
  redis: {
    port: env.RATE_LIMIT_REDIS_PORT,
    host: env.RATE_LIMIT_REDIS_HOST,
    username: env.RATE_LIMIT_REDIS_USERNAME,
    password: env.RATE_LIMIT_REDIS_PASSWORD,
    tlsDisabled: env.RATE_LIMIT_REDIS_TLS_DISABLED === "true",
    clusterMode: env.RATE_LIMIT_REDIS_CLUSTER_MODE_ENABLED === "1",
  },
  keyPrefix: "api",
  defaultLimiter: {
    type: "tokenBucket",
    refillRate: env.API_RATE_LIMIT_REFILL_RATE,
    interval: env.API_RATE_LIMIT_REFILL_INTERVAL as Duration,
    maxTokens: env.API_RATE_LIMIT_MAX,
  },
  limiterCache: {
    fresh: 60_000 * 10, // Data is fresh for 10 minutes
    stale: 60_000 * 20, // Date is stale after 20 minutes
    maxItems: 1000,
  },
  limiterConfigOverride: resolveApiRateLimitOverride,
  scopeHeaders: PROJECT_ACCESS_TOKEN_SCOPE_HEADERS,
  onResult: recordApiRateLimitObservation,
  log: {
    rejections: env.API_RATE_LIMIT_REJECTION_LOGS_ENABLED === "1",
    requests: env.API_RATE_LIMIT_REQUEST_LOGS_ENABLED === "1",
    limiter: env.API_RATE_LIMIT_LIMITER_LOGS_ENABLED === "1",
  },
} satisfies Partial<Parameters<typeof authorizationRateLimitMiddleware>[0]>;

export const apiRateLimiter = authorizationRateLimitMiddleware({
  ...apiRateLimiterBaseOptions,
  pathMatchers: [/^\/api/],
  pathWhiteList: [
    // Keep allowlisted: these CLI endpoints are intentionally unauthenticated,
    // so this Authorization-header-keyed limiter would 401 them. They are
    // throttled separately by authCodeRateLimiter.server.ts.
    "/api/v1/authorization-code",
    "/api/v1/token",
    "/api/v1/plain/customer-cards",
    "/api/v1/timezones",
    "/api/v1/auth/jwt/claims",
    // GitHub JWTs are verified and rate limited by the dedicated submission API.
    "/api/v1/trusted-deploys/prepare",
    "/api/v1/trusted-deploys/submit",
    /^\/api\/v1\/waitpoints\/tokens\/[^/]+\/callback\/[^/]+$/, // /api/v1/waitpoints/tokens/$waitpointFriendlyId/callback/$hash
    ...deploymentApiPaths, // rate limited separately by deploymentRateLimiter
    /^\/api\/v\d+\/deployments\/current$/, // runtime SDK surface, exempt as before the deploy budget split
    // Internal SDK plumbing — packets are presigned-URL handshakes for
    // payload uploads (v2 PUT) and downloads (v1 GET), authenticated via
    // run-scoped JWT, called once per task/turn boundary by the runtime.
    /^\/api\/v1\/packets\//,
    /^\/api\/v2\/packets\//,
    /^\/api\/v1\/sessions\/[^/]+\/snapshot-url$/,
    // Authenticated by the link's token and rate limited per environment by the route.
    /^\/api\/v1\/runs\/[^/]+\/logs\/download$/,
    // Buffered triggers spend the per-environment buffer ingest limit (one token per item), so
    // they don't also count against the API budget. The route authenticates the request itself.
    BUFFER_INGEST_API_PATH,
  ],
  bypass: async (req) => {
    const match = BATCH_STREAM_ITEMS_PATH.exec(req.path);

    if (!match) {
      return false;
    }

    const batchFriendlyId = match[1];
    const authorizationValue = req.headers.authorization;

    if (!batchFriendlyId || !authorizationValue) {
      return false;
    }

    // Run tokens can upload batch items too, so they must be able to spend the phase-one grant.
    const runToken = bearerTokenFromAuthorizationHeader(authorizationValue);
    if (isRunTokenFormat(runToken)) {
      const [runTokenError, resolved] = await tryCatch(resolveRunToken(runToken));
      if (runTokenError || !resolved) {
        return false;
      }
      return batchStreamGrants.spend(resolved.environment.id, batchFriendlyId);
    }

    // Secret keys resolve like the limiter's own scope, which admits a quarantined key until its
    // deadline: it may still trigger, so it must reach the grant its batch creation issued. The
    // upload route still authenticates the request and authorizes every item.
    if (runToken.startsWith("tr_")) {
      const [scopeError, scope] = await tryCatch(resolvePrivateApiKeyRateLimitScope(runToken));
      if (scopeError || !scope) {
        return false;
      }
      const clientIp = clientIpFromHeaders({ get: (name) => req.get(name) ?? null });
      if (!isIpAllowed(scope.allowedIpRanges ?? [], clientIp)) {
        return false;
      }
      return batchStreamGrants.spend(scope.environmentId, batchFriendlyId);
    }

    const [authError, authenticated] = await tryCatch(
      authenticateAuthorizationHeader(authorizationValue, {
        allowPublicKey: true,
        clientIp: clientIpFromHeaders({ get: (name) => req.get(name) ?? null }),
      })
    );

    if (authError || !authenticated || !authenticated.ok) {
      return false;
    }

    return batchStreamGrants.spend(authenticated.environment.id, batchFriendlyId);
  },
});

// Same budget as the API, for routers that authenticate before limiting.
export function createMcpRateLimiter() {
  return authorizationRateLimitMiddleware({ ...apiRateLimiterBaseOptions, pathMatchers: [/^\//] });
}

export type RateLimitMiddleware = ReturnType<typeof authorizationRateLimitMiddleware>;
