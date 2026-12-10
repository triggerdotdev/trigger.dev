import { redisTest } from "@internal/testcontainers";
import { Ratelimit } from "@upstash/ratelimit";
import Redis from "ioredis";
import { expect } from "vitest";
import { isRateLimitFailOpen, RateLimiter } from "~/services/rateLimiterCore.server";

// Catches: treating a zero timeout as immediate fail-open instead of waiting for Redis to deny a request.
redisTest("zero timeout preserves rejection while Redis is slow", async ({ redisOptions }) => {
  const redis = new Redis(redisOptions);
  try {
    const limiter = new RateLimiter({
      redis: { ...redisOptions, tlsDisabled: true },
      keyPrefix: "zero-timeout-test",
      limiter: Ratelimit.slidingWindow(1, "1 m"),
      timeoutMs: 0,
      ephemeralCache: false,
      logFailure: false,
    });
    const redisPauseMs = 100;
    await redis.client("PAUSE", redisPauseMs);
    const requestCost = 2;
    expect((await limiter.limit("request", requestCost)).success).toBe(false);
  } finally {
    redis.disconnect();
  }
});

// Catches: a limiter holding the request through Redis retries when Redis is unreachable.
redisTest("allows at once when Redis is unreachable", async ({ redisOptions }) => {
  // Production options don't set retries; the testcontainer's 20 would mask the client default.
  const { maxRetriesPerRequest: _retries, ...options } = redisOptions;
  const limiter = new RateLimiter({
    redis: { ...options, port: 1, tlsDisabled: true },
    keyPrefix: "unreachable-test",
    limiter: Ratelimit.slidingWindow(1, "1 m"),
    ephemeralCache: false,
    logFailure: false,
  });
  const started = Date.now();
  const result = await limiter.limit("request", 2);
  expect(result.success).toBe(true);
  expect(Date.now() - started).toBeLessThan(4_000);
  // Catches: a fail-open answer read as a real one, so metrics record it as an empty bucket.
  expect(isRateLimitFailOpen(result)).toBe(true);
});

// Catches: the library's own timeout answer (allowed, limit 0) not recognised as a fail-open.
redisTest("an answer past the timeout is a fail-open", async ({ redisOptions }) => {
  const redis = new Redis(redisOptions);
  try {
    const limiter = new RateLimiter({
      redis: { ...redisOptions, tlsDisabled: true },
      keyPrefix: "timeout-fail-open-test",
      limiter: Ratelimit.tokenBucket(1, "1 m", 5),
      timeoutMs: 20,
      ephemeralCache: false,
      logFailure: false,
    });
    await redis.client("PAUSE", 300);
    const result = await limiter.limit("request");
    expect(result.success).toBe(true);
    expect(isRateLimitFailOpen(result)).toBe(true);
  } finally {
    redis.disconnect();
  }
});

// Catches: a real answer taken for a fail-open, hiding a bucket emptied by its last request.
redisTest(
  "answers from Redis are not fail-opens, an emptied bucket included",
  async ({ redisOptions }) => {
    const limiters = {
      tokenBucket: Ratelimit.tokenBucket(1, "1 m", 2),
      fixedWindow: Ratelimit.fixedWindow(2, "60 s"),
      slidingWindow: Ratelimit.slidingWindow(2, "60 s"),
    };
    for (const [name, limiterConfig] of Object.entries(limiters)) {
      const limiter = new RateLimiter({
        redis: { ...redisOptions, tlsDisabled: true },
        keyPrefix: `real-answer-${name}`,
        limiter: limiterConfig,
        ephemeralCache: false,
        logFailure: false,
      });
      const answers = [
        await limiter.limit("request"),
        await limiter.limit("request"),
        await limiter.limit("request"),
      ];
      expect(answers.map(({ success, remaining }) => [success, Math.max(0, remaining)])).toEqual([
        [true, 1],
        [true, 0],
        [false, 0],
      ]);
      expect(answers.map(isRateLimitFailOpen)).toEqual([false, false, false]);
    }
  }
);

// Catches: a login limiter (MFA, auth code, magic link) allowing unlimited attempts while Redis is down.
redisTest("a zero timeout refuses when Redis is unreachable", async ({ redisOptions }) => {
  const { maxRetriesPerRequest: _retries, ...options } = redisOptions;
  const limiter = new RateLimiter({
    redis: { ...options, port: 1, tlsDisabled: true },
    keyPrefix: "unreachable-closed-test",
    limiter: Ratelimit.slidingWindow(1, "1 m"),
    timeoutMs: 0,
    ephemeralCache: false,
    logFailure: false,
  });
  await expect(limiter.limit("request")).rejects.toThrow();
});
