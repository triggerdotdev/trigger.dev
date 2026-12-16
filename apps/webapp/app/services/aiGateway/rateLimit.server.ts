import { env } from "~/env.server";
import { resolvePrivateApiKeyRateLimitScope } from "~/models/runtimeEnvironment.server";
import { resolveRunToken } from "~/services/oidc/runTokenAuth.server";
import { isRunTokenFormat } from "~/services/oidc/runTokenVerify";
import { bearerTokenFromAuthorizationHeader } from "~/utils/bearerToken";
import { authorizationRateLimitMiddleware } from "../authorizationRateLimitMiddleware.server";
import type { Duration } from "../rateLimiter.server";

// Requests per environment. Separate from the API budget: a model call costs far more than an
// API call, and a run's model calls shouldn't use up the budget its other API calls need.
const limiter = authorizationRateLimitMiddleware({
  redis: {
    port: env.RATE_LIMIT_REDIS_PORT,
    host: env.RATE_LIMIT_REDIS_HOST,
    username: env.RATE_LIMIT_REDIS_USERNAME,
    password: env.RATE_LIMIT_REDIS_PASSWORD,
    tlsDisabled: env.RATE_LIMIT_REDIS_TLS_DISABLED === "true",
    clusterMode: env.RATE_LIMIT_REDIS_CLUSTER_MODE_ENABLED === "1",
  },
  keyPrefix: "ai-gateway",
  defaultLimiter: {
    type: "tokenBucket",
    refillRate: env.AI_GATEWAY_RATE_LIMIT_REFILL_RATE,
    interval: env.AI_GATEWAY_RATE_LIMIT_REFILL_INTERVAL as Duration,
    maxTokens: env.AI_GATEWAY_RATE_LIMIT_MAX,
  },
  limiterCache: {
    fresh: 60_000 * 10,
    stale: 60_000 * 20,
    maxItems: 1000,
  },
  // Identifier only: share one bucket per environment across its keys and runs. Other
  // credentials keep a per-token bucket and are refused by the route.
  limiterConfigOverride: async (authorizationValue) => {
    const token = bearerTokenFromAuthorizationHeader(authorizationValue);
    if (isRunTokenFormat(token)) {
      const environment = (await resolveRunToken(token))?.environment;
      return environment ? { identifier: environment.id } : undefined;
    }
    if (!token.startsWith("tr_")) return;
    const scope = await resolvePrivateApiKeyRateLimitScope(token);
    return scope
      ? { identifier: scope.environmentId, allowedIpRanges: scope.allowedIpRanges }
      : undefined;
  },
  pathMatchers: [/^\/ai(?:\/|$)/],
  log: {
    rejections: env.AI_GATEWAY_RATE_LIMIT_REJECTION_LOGS_ENABLED === "1",
    requests: false,
    limiter: false,
  },
});

// While the gateway is off its routes answer 404, so skip the limiter rather than answer 401 or 429.
export const aiGatewayRateLimiter: typeof limiter = async (req, res, next) =>
  env.AI_GATEWAY_ENABLED ? limiter(req, res, next) : next();
