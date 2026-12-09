import { setTimeout as sleep } from "node:timers/promises";
import { createRedisClient, type RedisClient, type RedisWithClusterOptions } from "~/redis.server";
import { logger } from "./logger.server";

export type RedisConcurrencyLimiterOptions = {
  redis: RedisWithClusterOptions;
  /** Prefix for Redis keys */
  keyPrefix: string;
  /** Auto-expire stale entries after this many seconds (default: 300 = 5 minutes) */
  expiryTimeInSeconds?: number;
};

export type AcquireResult =
  | { success: true }
  | { success: false; reason: "key_limit" | "global_limit" };

export type AcquireWithinResult =
  | { success: true; outcome: "immediate" | "waited"; waitMs: number; attempts: number }
  | {
      success: false;
      reason: "key_limit" | "global_limit" | "aborted";
      outcome: "rejected" | "wait_timeout" | "waiters_full" | "aborted";
      waitMs: number;
      attempts: number;
    };

const WAITER_GRACE_MS = 2000;
const INITIAL_BACKOFF_MS = 100;
const MAX_BACKOFF_MS = 500;

/**
 * A generic Redis-based concurrency limiter that supports two-level limiting:
 * - Key-level limit (e.g., per organization)
 * - Global limit (across all keys)
 *
 * Uses Redis sorted sets with timestamps to track active requests,
 * with automatic expiry of stale entries as a safety net.
 */
export class RedisConcurrencyLimiter {
  private redis: RedisClient;
  private keyPrefix: string;
  private expiryTimeInSeconds: number;

  constructor(options: RedisConcurrencyLimiterOptions) {
    this.redis = createRedisClient(`${options.keyPrefix}:limiter`, options.redis);
    this.keyPrefix = options.keyPrefix;
    this.expiryTimeInSeconds = options.expiryTimeInSeconds ?? 300; // 5 minutes default
    this.#registerCommands();
  }

  /**
   * Acquire a concurrency slot atomically checking both key and global limits.
   *
   * @param options.key - The key to limit (e.g., organizationId)
   * @param options.requestId - A unique identifier for this request
   * @param options.keyLimit - The maximum concurrent requests for this key
   * @param options.globalLimit - The maximum concurrent requests globally
   * @returns Success or failure with reason
   */
  async acquire(options: {
    key: string;
    requestId: string;
    keyLimit: number;
    globalLimit: number;
  }): Promise<AcquireResult> {
    const { key, requestId, keyLimit, globalLimit } = options;
    const keyKey = this.#getKeyKey(key);
    const globalKey = this.#getGlobalKey();
    const now = Date.now();
    const cutoffTime = now - this.expiryTimeInSeconds * 1000;

    // @ts-expect-error - Custom command defined via defineCommand
    const result = await this.redis.acquireConcurrency(
      keyKey,
      globalKey,
      now.toString(),
      requestId,
      this.expiryTimeInSeconds.toString(),
      cutoffTime.toString(),
      keyLimit.toString(),
      globalLimit.toString()
    );

    // Result: 1 = success, 0 = key limit exceeded, -1 = global limit exceeded
    if (result === 1) {
      return { success: true };
    } else if (result === 0) {
      return { success: false, reason: "key_limit" };
    } else {
      return { success: false, reason: "global_limit" };
    }
  }

  /**
   * Release a concurrency slot.
   *
   * @param options.key - The key that was used to acquire
   * @param options.requestId - The request identifier used to acquire
   */
  async release(options: { key: string; requestId: string }): Promise<void> {
    const { key, requestId } = options;
    const keyKey = this.#getKeyKey(key);
    const globalKey = this.#getGlobalKey();

    const fields = { keyPrefix: this.keyPrefix, key, requestId };

    // Remove from both sets in a single round trip
    let results: [Error | null, unknown][] | null;
    try {
      results = await this.redis
        .pipeline()
        .zrem(keyKey, requestId)
        .zrem(globalKey, requestId)
        .exec();
    } catch (error) {
      logger.error("Concurrency slot release failed", {
        ...fields,
        command: "pipeline",
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }

    results?.forEach(([error], index) => {
      if (!error) return;
      logger.error("Concurrency slot release failed", {
        ...fields,
        command: index === 0 ? "zrem key" : "zrem global",
        error: error.message,
      });
    });
  }

  /**
   * Acquire a slot, waiting up to `maxWaitMs` while the key limit is reached.
   * Waiters per key are capped at `maxWaiters`; there is no ordering between them.
   * On `success: true` the caller owns the slot. On any other exit, including a
   * thrown Redis error, no slot or waiter entry is left for `requestId`.
   */
  async acquireWithin(options: {
    key: string;
    requestId: string;
    keyLimit: number;
    globalLimit: number;
    maxWaitMs: number;
    maxWaiters: number;
    signal?: AbortSignal;
  }): Promise<AcquireWithinResult> {
    const { key, requestId, keyLimit, globalLimit, maxWaitMs, maxWaiters, signal } = options;
    const startedAt = Date.now();
    const deadline = startedAt + maxWaitMs;
    const waitersKey = this.#getWaitersKey(key);
    let attempts = 0;
    let registered = false;

    const done = <T extends object>(result: T) => ({
      ...result,
      waitMs: Date.now() - startedAt,
      attempts,
    });
    const aborted = () =>
      done({ success: false as const, reason: "aborted" as const, outcome: "aborted" as const });
    const attempt = () => {
      attempts++;
      return this.acquire({ key, requestId, keyLimit, globalLimit });
    };
    const dropWaiter = () =>
      this.redis.zrem(waitersKey, requestId).catch((error) =>
        logger.error("Concurrency waiter cleanup failed", {
          keyPrefix: this.keyPrefix,
          key,
          requestId,
          command: "zrem waiters",
          error: error instanceof Error ? error.message : String(error),
        })
      );

    if (signal?.aborted) return aborted();

    try {
      let result = await attempt();
      if (signal?.aborted) {
        if (result.success) await this.release({ key, requestId });
        return aborted();
      }
      if (result.success) {
        return done({ success: true as const, outcome: "immediate" as const });
      }
      if (result.reason === "global_limit" || maxWaitMs <= 0 || maxWaiters <= 0) {
        return done({
          success: false as const,
          reason: result.reason,
          outcome: "rejected" as const,
        });
      }

      registered = true;
      const now = Date.now();
      // @ts-expect-error - Custom command defined via defineCommand
      const added = await this.redis.registerConcurrencyWaiter(
        waitersKey,
        now.toString(),
        requestId,
        (now + maxWaitMs + WAITER_GRACE_MS).toString(),
        maxWaiters.toString(),
        (maxWaitMs + WAITER_GRACE_MS).toString()
      );
      if (signal?.aborted) return aborted();
      if (added !== 1) {
        return done({
          success: false as const,
          reason: "key_limit" as const,
          outcome: "waiters_full" as const,
        });
      }

      let backoffMs = INITIAL_BACKOFF_MS;
      while (true) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          return done({
            success: false as const,
            reason: "key_limit" as const,
            outcome: "wait_timeout" as const,
          });
        }
        await sleep(Math.min(Math.random() * backoffMs, remainingMs), undefined, { signal }).catch(
          () => {}
        );
        backoffMs = Math.min(backoffMs * 1.5, MAX_BACKOFF_MS);
        if (signal?.aborted) return aborted();

        result = await attempt();
        if (signal?.aborted) {
          if (result.success) await this.release({ key, requestId });
          return aborted();
        }
        if (result.success) {
          registered = false;
          await dropWaiter();
          if (signal?.aborted) {
            await this.release({ key, requestId });
            return aborted();
          }
          return done({ success: true as const, outcome: "waited" as const });
        }
        if (result.reason === "global_limit") {
          return done({
            success: false as const,
            reason: "global_limit" as const,
            outcome: "rejected" as const,
          });
        }
      }
    } catch (error) {
      // release logs its own failure
      await this.release({ key, requestId }).catch(() => {});
      throw error;
    } finally {
      if (registered) await dropWaiter();
    }
  }

  #getKeyKey(key: string): string {
    return `${this.keyPrefix}:key:${key}`;
  }

  #getGlobalKey(): string {
    return `${this.keyPrefix}:global`;
  }

  #getWaitersKey(key: string): string {
    return `${this.keyPrefix}:waiters:${key}`;
  }

  #registerCommands() {
    this.redis.defineCommand("registerConcurrencyWaiter", {
      numberOfKeys: 1,
      lua: /* lua */ `
        local waitersKey = KEYS[1]
        local now = tonumber(ARGV[1])
        local requestId = ARGV[2]
        local score = tonumber(ARGV[3])
        local maxWaiters = tonumber(ARGV[4])
        local ttlMs = tonumber(ARGV[5])

        redis.call('ZREMRANGEBYSCORE', waitersKey, '-inf', now)
        if redis.call('ZCARD', waitersKey) >= maxWaiters then
            return 0
        end
        redis.call('ZADD', waitersKey, score, requestId)
        if redis.call('PTTL', waitersKey) < ttlMs then
            redis.call('PEXPIRE', waitersKey, ttlMs)
        end
        return 1
      `,
    });

    this.redis.defineCommand("acquireConcurrency", {
      numberOfKeys: 2,
      lua: /* lua */ `
        local keyKey = KEYS[1]
        local globalKey = KEYS[2]

        local timestamp = tonumber(ARGV[1])
        local requestId = ARGV[2]
        local expiryTime = tonumber(ARGV[3])
        local cutoffTime = tonumber(ARGV[4])
        local keyLimit = tonumber(ARGV[5])
        local globalLimit = tonumber(ARGV[6])

        -- Remove expired entries from both sets
        redis.call('ZREMRANGEBYSCORE', keyKey, '-inf', cutoffTime)
        redis.call('ZREMRANGEBYSCORE', globalKey, '-inf', cutoffTime)

        -- Check global limit first (more restrictive check)
        local globalCount = redis.call('ZCARD', globalKey)
        if globalCount >= globalLimit then
            return -1  -- Global limit exceeded
        end

        -- Check key-specific limit
        local keyCount = redis.call('ZCARD', keyKey)
        if keyCount >= keyLimit then
            return 0  -- Key limit exceeded
        end

        -- Add the request to both sorted sets
        redis.call('ZADD', keyKey, timestamp, requestId)
        redis.call('ZADD', globalKey, timestamp, requestId)

        -- Set expiry on both keys
        redis.call('EXPIRE', keyKey, expiryTime)
        redis.call('EXPIRE', globalKey, expiryTime)

        return 1  -- Success
      `,
    });
  }
}
