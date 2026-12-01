import { redisTest } from "@internal/testcontainers";
import { Ratelimit } from "@upstash/ratelimit";
import Redis from "ioredis";
import { expect } from "vitest";
import { RateLimiter } from "~/services/rateLimiterCore.server";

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
  expect((await limiter.limit("request", 2)).success).toBe(true);
  expect(Date.now() - started).toBeLessThan(4_000);
});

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
