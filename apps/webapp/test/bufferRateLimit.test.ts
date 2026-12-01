import { redisTest } from "@internal/testcontainers";
import { describe, expect, it, vi } from "vitest";

vi.mock("~/env.server", () => ({
  env: {
    BUFFERED_TASKS_INGEST_RATE_LIMIT_PER_SECOND: 1000,
    BUFFERED_TASKS_INGEST_RATE_LIMIT_BURST: 2000,
  },
}));
vi.mock("~/services/logger.server", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { env } from "~/env.server";
import { createRedisRateLimitClient } from "~/services/rateLimiter.server";
import {
  BUFFER_INGEST_API_PATH,
  limitBufferIngest,
  resolveBufferRateLimitConfig,
} from "~/v3/buffer/bufferRateLimit.server";

vi.setConfig({ testTimeout: 30_000 });

const override = { type: "tokenBucket", refillRate: 1, interval: "1m", maxTokens: 5 };

describe("resolveBufferRateLimitConfig", () => {
  // Catches: an org with no override (or a malformed one) getting no limit or a crash
  // instead of the BUFFERED_TASKS_INGEST_RATE_LIMIT_* defaults.
  it("uses the env defaults without a valid override", () => {
    const defaults = {
      type: "tokenBucket",
      refillRate: env.BUFFERED_TASKS_INGEST_RATE_LIMIT_PER_SECOND,
      interval: "1 s",
      maxTokens: env.BUFFERED_TASKS_INGEST_RATE_LIMIT_BURST,
    };
    expect(resolveBufferRateLimitConfig(null)).toEqual(defaults);
    expect(resolveBufferRateLimitConfig(undefined)).toEqual(defaults);
    expect(resolveBufferRateLimitConfig({ type: "unknown" })).toEqual(defaults);
    expect(resolveBufferRateLimitConfig(override)).toEqual(override);
  });
});

describe("BUFFER_INGEST_API_PATH", () => {
  // Catches: buffered triggers also spending the API rate limit, or the exemption
  // leaking to other task routes.
  it("matches only the buffer route", () => {
    expect(BUFFER_INGEST_API_PATH.test("/api/v1/tasks/my-task/buffer")).toBe(true);
    for (const path of [
      "/api/v1/tasks/my-task/trigger",
      "/api/v1/tasks/my-task/buffer/extra",
      "/api/v1/tasks/buffer",
      "/api/v2/tasks/my-task/buffer",
    ]) {
      expect(BUFFER_INGEST_API_PATH.test(path), path).toBe(false);
    }
  });
});

describe("limitBufferIngest", () => {
  // Catches: the org override being ignored, environments of one org sharing a bucket, and an
  // org without an override being held to another org's config.
  redisTest(
    "applies the org override per environment and the defaults elsewhere",
    async ({ redisOptions }) => {
      const client = createRedisRateLimitClient({ ...redisOptions, tlsDisabled: true });
      const org = { bufferRateLimitConfig: override };
      const envA = { id: `env_a_${Date.now()}`, organization: org };
      const envB = { id: `env_b_${Date.now()}`, organization: org };
      const other = { id: `env_c_${Date.now()}`, organization: { bufferRateLimitConfig: null } };

      const first = await limitBufferIngest(envA, 5, client);
      expect([first.success, first.limit]).toEqual([true, 5]);
      expect((await limitBufferIngest(envA, 1, client)).success).toBe(false);

      // Same org, another environment: its own full bucket.
      expect((await limitBufferIngest(envB, 5, client)).success).toBe(true);

      // An org without an override gets the default burst.
      const defaulted = await limitBufferIngest(other, 100, client);
      expect([defaulted.success, defaulted.limit]).toEqual([
        true,
        env.BUFFERED_TASKS_INGEST_RATE_LIMIT_BURST,
      ]);
    }
  );
});
