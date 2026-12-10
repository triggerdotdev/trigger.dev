import { Ratelimit } from "@upstash/ratelimit";
import type { RedisWithClusterOptions } from "~/redis.server";
import { createRedisClient } from "~/redis.server";
import { logger } from "./logger.server";

type Options = {
  redis?: RedisWithClusterOptions;
  redisClient?: RateLimiterRedisClient;
  keyPrefix: string;
  limiter: Limiter;
  /** Past this the library answers "allowed" (default 5 s). Zero disables this fail-open timeout. */
  timeoutMs?: number;
  /**
   * The library's process-local cache of rejections, on by default. It remembers a rejection
   * until the end of the current fixed bucket, which for a sliding window can be long after
   * the window itself has capacity again. Pass false when every decision must consult Redis.
   */
  ephemeralCache?: boolean;
  logSuccess?: boolean;
  logFailure?: boolean;
};

export type Limiter = ConstructorParameters<typeof Ratelimit>[0]["limiter"];
export type Duration = Parameters<typeof Ratelimit.slidingWindow>[1];
export type RateLimitResponse = Awaited<ReturnType<Ratelimit["limit"]>>;
export type RateLimiterRedisClient = ConstructorParameters<typeof Ratelimit>[0]["redis"];

/**
 * Whether an answer is a fail-open (Redis unreachable or past the timeout) rather than a count
 * from Redis. Both fail-opens allow with limit 0, which a real answer never does: a limiter whose
 * limit is 0 always refuses, so an allowed answer with limit 0 is a fail-open and its remaining 0
 * is not a count.
 */
export function isRateLimitFailOpen(result: { success: boolean; limit: number }): boolean {
  return result.success && result.limit === 0;
}

export class RateLimiter {
  #ratelimit: Ratelimit;

  constructor(private readonly options: Options) {
    const { redis, redisClient, keyPrefix, limiter, timeoutMs, ephemeralCache } = options;
    const prefix = `ratelimit:${keyPrefix}`;
    const resolvedRedisClient =
      redisClient ?? (redis ? createRedisRateLimitClient(redis) : undefined);

    if (!resolvedRedisClient) {
      throw new Error("RateLimiter requires either redis or redisClient options");
    }

    this.#ratelimit = new Ratelimit({
      redis: resolvedRedisClient,
      limiter,
      ephemeralCache: ephemeralCache === false ? false : new Map(),
      analytics: false,
      prefix,
      ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
    });
  }

  getRemaining(identifier: string): Promise<number> {
    return this.#ratelimit.getRemaining(identifier);
  }

  async limit(identifier: string, rate = 1): Promise<RateLimitResponse> {
    let result: RateLimitResponse;
    try {
      result = await this.#ratelimit.limit(identifier, { rate });
    } catch (error) {
      // Redis unreachable: answer as the library does on its timeout (allowed), now rather than
      // after it, unless this limiter turned failing open off.
      if (this.options.timeoutMs === 0) throw error;
      logger.debug(`RateLimiter (${this.options.keyPrefix}): Redis error, allowing`, {
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: true, limit: 0, remaining: 0, reset: 0, pending: Promise.resolve() };
    }
    const { success, limit, reset, remaining } = result;

    if (success && this.options.logSuccess) {
      logger.info(`RateLimiter (${this.options.keyPrefix}): under rate limit`, {
        limit,
        reset,
        remaining,
        identifier,
      });
    }

    //log these by default
    if (!success && this.options.logFailure !== false) {
      logger.info(`RateLimiter (${this.options.keyPrefix}): rate limit exceeded`, {
        limit,
        reset,
        remaining,
        identifier,
      });
    }

    return result;
  }
}

export function createRedisRateLimitClient(
  redisOptions: RedisWithClusterOptions
): RateLimiterRedisClient {
  // Fail fast while Redis is down (RateLimiter.limit then allows) instead of holding every
  // request through ioredis's default 20 retries. The offline queue stays on so a limiter used at
  // boot or across a reconnect (MFA among them) still counts rather than allowing.
  const redis = createRedisClient("trigger:rateLimiter", {
    maxRetriesPerRequest: 1,
    commandTimeout: 500,
    ...redisOptions,
  });

  return {
    sadd: async <TData>(key: string, ...members: TData[]): Promise<number> => {
      return redis.sadd(key, members as (string | number | Buffer)[]);
    },
    hset: <TValue>(
      key: string,
      obj: {
        [key: string]: TValue;
      }
    ): Promise<number> => {
      return redis.hset(key, obj);
    },
    eval: <TArgs extends unknown[], TData = unknown>(
      ...args: [script: string, keys: string[], args: TArgs]
    ): Promise<TData> => {
      const script = args[0];
      const keys = args[1];
      const argsArray = args[2];
      return redis.eval(
        script,
        keys.length,
        ...keys,
        ...(argsArray as (string | Buffer | number)[])
      ) as Promise<TData>;
    },
  };
}
