import { env } from "~/env.server";
import {
  createLimiterFromConfig,
  RateLimiterConfig,
} from "~/services/authorizationRateLimitMiddleware.server";
import {
  createRedisRateLimitClient,
  RateLimiter,
  type Duration,
} from "~/services/rateLimiter.server";
import type { RateLimiterRedisClient } from "~/services/rateLimiterCore.server";
import { singleton } from "~/utils/singleton";

/** `POST /api/v1/tasks/:taskId/buffer`, limited by this module instead of the API rate limiter. */
export const BUFFER_INGEST_API_PATH = /^\/api\/v1\/tasks\/[^/]+\/buffer$/;

/** The bucket's Redis key prefix (`ratelimit:` is added by the limiter). */
export const BUFFER_INGEST_RATE_LIMIT_KEY_PREFIX = "buffer-ingest";

/** The limit for an org without an override: one token per item, per environment. */
export function defaultBufferRateLimitConfig(): RateLimiterConfig {
  return {
    type: "tokenBucket",
    refillRate: env.BUFFERED_TASKS_INGEST_RATE_LIMIT_PER_SECOND,
    interval: "1 s" as Duration,
    maxTokens: env.BUFFERED_TASKS_INGEST_RATE_LIMIT_BURST,
  };
}

/** The org's `bufferRateLimitConfig`, or the default when it is unset or malformed. */
export function resolveBufferRateLimitConfig(override: unknown): RateLimiterConfig {
  if (!override) return defaultBufferRateLimitConfig();
  const parsed = RateLimiterConfig.safeParse(override);
  return parsed.success ? parsed.data : defaultBufferRateLimitConfig();
}

const redisClient = () =>
  singleton("bufferIngestRateLimitRedis", () =>
    createRedisRateLimitClient({
      port: env.RATE_LIMIT_REDIS_PORT,
      host: env.RATE_LIMIT_REDIS_HOST,
      username: env.RATE_LIMIT_REDIS_USERNAME,
      password: env.RATE_LIMIT_REDIS_PASSWORD,
      tlsDisabled: env.RATE_LIMIT_REDIS_TLS_DISABLED === "true",
      clusterMode: env.RATE_LIMIT_REDIS_CLUSTER_MODE_ENABLED === "1",
    })
  );

/**
 * Takes `items` tokens from the environment's bucket, sized by its org's config. Built per call
 * from the config on the authenticated environment (like the batch limiter), so orgs with
 * different configs never share limiter settings and no config is cached in the process.
 */
export function limitBufferIngest(
  environment: { id: string; organization: { bufferRateLimitConfig?: unknown } },
  items: number,
  client: RateLimiterRedisClient = redisClient()
) {
  return new RateLimiter({
    redisClient: client,
    keyPrefix: BUFFER_INGEST_RATE_LIMIT_KEY_PREFIX,
    limiter: createLimiterFromConfig(
      resolveBufferRateLimitConfig(environment.organization.bufferRateLimitConfig)
    ),
    logSuccess: false,
    logFailure: false,
  }).limit(environment.id, items);
}
