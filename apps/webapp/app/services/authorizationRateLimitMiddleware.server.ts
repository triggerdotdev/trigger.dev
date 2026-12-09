import type { Cache as UnkeyCache } from "@unkey/cache";
import { createCache, DefaultStatefulContext, Namespace } from "@unkey/cache";
import { createLRUMemoryStore } from "@internal/cache";
import { Ratelimit } from "@upstash/ratelimit";
import type { Request as ExpressRequest, Response as ExpressResponse, NextFunction } from "express";
import { clientIpFromHeaders, isIpAllowed } from "@trigger.dev/rbac";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { RedisWithClusterOptions } from "~/redis.server";
import { getRouterPath } from "~/utils/sanitizeHttpUrl";
import { bearerTokenFromAuthorizationHeader } from "~/utils/bearerToken";
import { logger } from "./logger.server";
import type { Duration, Limiter } from "./rateLimiter.server";
import { createRedisRateLimitClient, RateLimiter } from "./rateLimiter.server";
import { RedisCacheStore } from "./unkey/redisCacheStore.server";

const RATE_LIMIT_HEADERS = new Set([
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
]);

/** The buffered trigger endpoint, the only route that sets its own x-ratelimit-* headers. */
const BUFFER_ROUTE = /^\/api\/v1\/tasks\/[^/]+\/buffer$/;

const DurationSchema = z.custom<Duration>((value) => {
  if (typeof value !== "string") {
    throw new Error("Duration must be a string");
  }

  return value as Duration;
});

const RateLimitFixedWindowConfig = z.object({
  type: z.literal("fixedWindow"),
  window: DurationSchema,
  tokens: z.number(),
});

type RateLimitFixedWindowConfig = z.infer<typeof RateLimitFixedWindowConfig>;

const RateLimitSlidingWindowConfig = z.object({
  type: z.literal("slidingWindow"),
  window: DurationSchema,
  tokens: z.number(),
});

type RateLimitSlidingWindowConfig = z.infer<typeof RateLimitSlidingWindowConfig>;

export const RateLimitTokenBucketConfig = z.object({
  type: z.literal("tokenBucket"),
  refillRate: z.number(),
  interval: DurationSchema,
  maxTokens: z.number(),
});

export type RateLimitTokenBucketConfig = z.infer<typeof RateLimitTokenBucketConfig>;

export const RateLimiterConfig = z.discriminatedUnion("type", [
  RateLimitFixedWindowConfig,
  RateLimitSlidingWindowConfig,
  RateLimitTokenBucketConfig,
]);

export type RateLimiterConfig = z.infer<typeof RateLimiterConfig>;

export const RateLimitTenant = z.object({
  organizationId: z.string(),
  projectId: z.string(),
  environmentId: z.string(),
  /** The organization's apiRateLimitMetricsEnabled feature flag, resolved with the limit. */
  metricsEnabled: z.boolean().default(false),
});

export type RateLimitTenant = z.infer<typeof RateLimitTenant>;

export type RateLimitObservation = {
  identifier: string;
  tenant?: RateLimitTenant;
  config: RateLimiterConfig;
  success: boolean;
  limit: number;
  remaining: number;
  reset: number;
};

type RateLimitOverride = {
  config?: unknown;
  identifier?: string;
  tenant?: RateLimitTenant;
  // The API key's allowed IP ranges. A request from outside them is not charged to
  // `identifier`, so a blocked key can't use up its environment's limit.
  allowedIpRanges?: string[];
};

type LimitConfigOverrideFunction = (
  authorizationValue: string,
  scopeHeaders: Record<string, string | undefined>
) => Promise<RateLimitOverride | undefined>;

type Options = {
  redis: RedisWithClusterOptions;
  keyPrefix: string;
  pathMatchers: (RegExp | string)[];
  pathWhiteList?: (RegExp | string)[];
  /**
   * Escape hatch for requests that can only be admitted by consulting state, rather than by
   * matching a path. Runs after the authorization header check, so an unauthenticated
   * request is still rejected, and only skips the rate limit itself. Must not throw: a
   * bypass that cannot decide should return false and let the limiter apply.
   */
  bypass?: (req: ExpressRequest) => Promise<boolean>;
  defaultLimiter: RateLimiterConfig;
  limiterConfigOverride?: LimitConfigOverrideFunction;
  /**
   * Request headers the override may read besides the Authorization header, such as the target
   * environment of a token that can reach several. Their values are part of the cache key.
   */
  scopeHeaders?: string[];
  limiterCache?: {
    fresh: number;
    stale: number;
    maxItems: number;
  };
  log?: {
    requests?: boolean;
    rejections?: boolean;
    limiter?: boolean;
  };
  /**
   * Called synchronously with the outcome of every limit() decision, allow and deny alike.
   * Must be cheap; exceptions are caught and logged so it can never affect the response.
   */
  onResult?: (observation: RateLimitObservation) => void;
};

type ResolvedRateLimit = {
  config: RateLimiterConfig;
  // Bucket key to use, or undefined to fall back to the hashed Authorization header.
  identifier?: string;
  tenant?: RateLimitTenant;
  allowedIpRanges?: string[];
};

async function resolveRateLimit(
  authorizationValue: string,
  scopeHeaders: Record<string, string | undefined>,
  hashedAuthorizationValue: string,
  defaultLimiter: RateLimiterConfig,
  cache: UnkeyCache<{ limiter: ResolvedRateLimit }>,
  logsEnabled: boolean,
  limiterConfigOverride?: LimitConfigOverrideFunction
): Promise<ResolvedRateLimit> {
  if (!limiterConfigOverride) {
    return { config: defaultLimiter };
  }

  if (logsEnabled) {
    logger.info("RateLimiter: checking for override", {
      authorizationValue: hashedAuthorizationValue,
      defaultLimiter,
    });
  }

  const scope = Object.values(scopeHeaders).filter((value) => value !== undefined);
  const cacheKey = scope.length
    ? `${hashedAuthorizationValue}:${createHash("sha256").update(JSON.stringify(scopeHeaders)).digest("hex")}`
    : hashedAuthorizationValue;

  const cacheResult = await cache.limiter.swr(cacheKey, async () => {
    const override = await limiterConfigOverride(authorizationValue, scopeHeaders);

    if (!override) {
      if (logsEnabled) {
        logger.info("RateLimiter: no override found", {
          authorizationValue,
          defaultLimiter,
        });
      }

      return { config: defaultLimiter } satisfies ResolvedRateLimit;
    }

    const identifier = override.identifier;
    const tenant = override.tenant;
    const allowedIpRanges = override.allowedIpRanges;

    if (!override.config) {
      return {
        config: defaultLimiter,
        identifier,
        tenant,
        allowedIpRanges,
      } satisfies ResolvedRateLimit;
    }

    const parsedOverride = RateLimiterConfig.safeParse(override.config);

    if (!parsedOverride.success) {
      logger.error("Error parsing rate limiter override", {
        override,
        errors: parsedOverride.error.issues,
      });

      return {
        config: defaultLimiter,
        identifier,
        tenant,
        allowedIpRanges,
      } satisfies ResolvedRateLimit;
    }

    if (logsEnabled && parsedOverride.data) {
      logger.info("RateLimiter: override found", {
        authorizationValue,
        defaultLimiter,
        override: parsedOverride.data,
      });
    }

    return {
      config: parsedOverride.data,
      identifier,
      tenant,
      allowedIpRanges,
    } satisfies ResolvedRateLimit;
  });

  // Defensive read: the cache is keyed on a shared Redis namespace, so during a
  // deploy an entry could have been written by a server running a different
  // code version (a different stored shape). Re-validate here so a stale/foreign
  // entry can never reach createLimiterFromConfig with an undefined config and
  // throw. The cache key is also versioned (see RedisCacheStore keyPrefix), so
  // this is belt-and-suspenders.
  const cached = cacheResult.val;
  const parsedConfig = RateLimiterConfig.safeParse(cached?.config);
  const parsedTenant = RateLimitTenant.safeParse(cached?.tenant);

  return {
    config: parsedConfig.success ? parsedConfig.data : defaultLimiter,
    identifier: typeof cached?.identifier === "string" ? cached.identifier : undefined,
    tenant: parsedTenant.success ? parsedTenant.data : undefined,
    allowedIpRanges:
      Array.isArray(cached?.allowedIpRanges) &&
      cached.allowedIpRanges.every((range) => typeof range === "string")
        ? cached.allowedIpRanges
        : undefined,
  };
}

/**
 * Creates a Ratelimit limiter from a RateLimiterConfig.
 * This function is shared across the codebase to ensure consistent limiter creation.
 */
export function createLimiterFromConfig(config: RateLimiterConfig): Limiter {
  return config.type === "fixedWindow"
    ? Ratelimit.fixedWindow(config.tokens, config.window)
    : config.type === "tokenBucket"
      ? Ratelimit.tokenBucket(config.refillRate, config.interval, config.maxTokens)
      : Ratelimit.slidingWindow(config.tokens, config.window);
}

//returns an Express middleware that rate limits using the Bearer token in the Authorization header
export function authorizationRateLimitMiddleware({
  redis,
  keyPrefix,
  defaultLimiter,
  pathMatchers,
  pathWhiteList = [],
  bypass,
  log = {
    rejections: true,
    requests: true,
  },
  limiterCache,
  limiterConfigOverride,
  scopeHeaders = [],
  onResult,
}: Options) {
  const ctx = new DefaultStatefulContext();
  const memory = createLRUMemoryStore(limiterCache?.maxItems ?? 1000);
  const redisCacheStore = new RedisCacheStore({
    connection: {
      // Versioned namespace: the cached value shape is part of this key. Bump
      // the version whenever ResolvedRateLimit changes so a rolling deploy never
      // reads entries written in a previous shape (and vice versa).
      keyPrefix: `cache:${keyPrefix}:rate-limit-cache:v4:`,
      ...redis,
    },
  });

  // This cache holds the rate limit configuration for each org, so we don't have to fetch it every request
  const cache = createCache({
    limiter: new Namespace<ResolvedRateLimit>(ctx, {
      stores: [memory, redisCacheStore],
      fresh: limiterCache?.fresh ?? 30_000,
      stale: limiterCache?.stale ?? 60_000,
    }),
  });

  const redisClient = createRedisRateLimitClient(redis);

  return async (req: ExpressRequest, res: ExpressResponse, next: NextFunction) => {
    if (log.requests) {
      logger.info(`RateLimiter (${keyPrefix}): request to ${req.path}`);
    }

    // allow OPTIONS requests
    if (req.method.toUpperCase() === "OPTIONS") {
      return next();
    }

    // Use the same normalized pathname that the application router receives.
    const path = getRouterPath(req);
    if (
      !path ||
      !pathMatchers.some((matcher) =>
        matcher instanceof RegExp ? matcher.test(path) : path === matcher
      )
    ) {
      if (log.requests) {
        logger.info(`RateLimiter (${keyPrefix}): didn't match ${req.path}`);
      }
      return next();
    }

    // Check if the path matches any of the whitelisted paths
    if (
      pathWhiteList.some((matcher) =>
        matcher instanceof RegExp ? matcher.test(path) : path === matcher
      )
    ) {
      if (log.requests) {
        logger.info(`RateLimiter (${keyPrefix}): whitelisted ${req.path}`);
      }
      return next();
    }

    if (log.requests) {
      logger.info(`RateLimiter (${keyPrefix}): matched ${req.path}`);
    }

    const authorizationValue = req.headers.authorization;
    if (!authorizationValue) {
      if (log.requests) {
        logger.info(`RateLimiter (${keyPrefix}): no key`, { headers: req.headers, url: req.url });
      }
      res.setHeader("Content-Type", "application/problem+json");
      return res.status(401).send(
        JSON.stringify(
          {
            title: "Unauthorized",
            status: 401,
            type: "https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/401",
            detail: "No authorization header provided",
            error: "No authorization header provided",
          },
          null,
          2
        )
      );
    }

    if (bypass) {
      let bypassed = false;

      try {
        bypassed = await bypass(req);
      } catch (error) {
        logger.warn(`RateLimiter (${keyPrefix}): bypass threw, applying the limit`, {
          path: req.path,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      if (bypassed) {
        if (log.requests) {
          logger.info(`RateLimiter (${keyPrefix}): bypassed ${req.path}`);
        }
        return next();
      }
    }

    const token = bearerTokenFromAuthorizationHeader(authorizationValue);
    // Keep existing bucket hashes for well-formed Bearer headers.
    const normalizedAuthorizationValue = `Bearer ${token}`;
    const hash = createHash("sha256");
    hash.update(normalizedAuthorizationValue);
    const hashedAuthorizationValue = hash.digest("hex");

    const resolved = await resolveRateLimit(
      normalizedAuthorizationValue,
      Object.fromEntries(scopeHeaders.map((name) => [name, req.get(name)])),
      hashedAuthorizationValue,
      defaultLimiter,
      cache,
      typeof log.limiter === "boolean" ? log.limiter : false,
      limiterConfigOverride
    );

    // Checked per request, after the cache: the cached result is shared by every caller using
    // this key. A request from outside the key's ranges will fail authentication anyway, so
    // charge it to the key's own default bucket rather than its environment's.
    const ipDenied =
      resolved.allowedIpRanges !== undefined &&
      !isIpAllowed(
        resolved.allowedIpRanges,
        clientIpFromHeaders({ get: (name) => req.get(name) ?? null })
      );
    const limiterConfig = ipDenied ? defaultLimiter : resolved.config;
    const identifier = ipDenied ? undefined : resolved.identifier;
    const tenant = ipDenied ? undefined : resolved.tenant;

    const rateLimitIdentifier = identifier ?? hashedAuthorizationValue;

    const limiter = createLimiterFromConfig(limiterConfig);

    const rateLimiter = new RateLimiter({
      redisClient,
      keyPrefix,
      limiter,
      logSuccess: log.requests,
      logFailure: log.rejections,
    });

    const { success, limit, reset, remaining } = await rateLimiter.limit(rateLimitIdentifier);

    if (onResult) {
      try {
        onResult({
          identifier: rateLimitIdentifier,
          tenant,
          config: limiterConfig,
          success,
          limit,
          remaining,
          reset,
        });
      } catch (error) {
        logger.error(`RateLimiter (${keyPrefix}): onResult threw`, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const $remaining = Math.max(0, remaining); // remaining can be negative if the user has exceeded the limit, so clamp it to 0

    res.set("x-ratelimit-limit", limit.toString());
    res.set("x-ratelimit-remaining", $remaining.toString());
    res.set("x-ratelimit-reset", reset.toString());

    if (success) {
      if (!BUFFER_ROUTE.test(req.path)) return next();
      // A route that answers with its own x-ratelimit-* headers (the buffered trigger's 429s) must
      // replace these rather than add to them: Remix appends route headers, and clients read the
      // first value, so they'd retry on this limiter's reset instead of the route's.
      const append = res.append.bind(res);
      res.append = ((field: string, value?: string[] | string) =>
        RATE_LIMIT_HEADERS.has(field.toLowerCase()) && value !== undefined
          ? res.set(field, value)
          : append(field, value)) as typeof res.append;
      return next();
    }

    res.setHeader("Content-Type", "application/problem+json");
    const secondsUntilReset = Math.max(0, (reset - new Date().getTime()) / 1000);
    return res.status(429).send(
      JSON.stringify(
        {
          title: "Rate Limit Exceeded",
          status: 429,
          type: "https://developer.mozilla.org/en-US/docs/Web/HTTP/Status/429",
          detail: `Rate limit exceeded ${$remaining}/${limit} requests remaining. Retry in ${secondsUntilReset} seconds.`,
          reset,
          limit,
          remaining,
          secondsUntilReset,
          error: `Rate limit exceeded ${$remaining}/${limit} requests remaining. Retry in ${secondsUntilReset} seconds.`,
        },
        null,
        2
      )
    );
  };
}
