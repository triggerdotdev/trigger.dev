import { redisTest } from "@internal/testcontainers";
import type { RedisOptions } from "ioredis";
import { describe, expect } from "vitest";

// The cache builds its Redis client at import, so point it at the container first.
async function load(redisOptions: RedisOptions) {
  process.env.CACHE_REDIS_HOST = redisOptions.host;
  process.env.CACHE_REDIS_PORT = String(redisOptions.port);
  process.env.CACHE_REDIS_TLS_DISABLED = "true";
  return import("~/services/inputStreamWaitpointCache.server");
}

describe("inputStreamWaitpointCache", () => {
  redisTest(
    "a late delete for a completed waitpoint keeps the mapping for the next wait",
    async ({ redisOptions }) => {
      const cache = await load(redisOptions);

      await cache.setInputStreamWaitpoint("run_1", "approval", "waitpoint_a");
      // The run resumed and registered its next wait before the first send's delete ran.
      await cache.setInputStreamWaitpoint("run_1", "approval", "waitpoint_b");
      await cache.deleteInputStreamWaitpoint("run_1", "approval", "waitpoint_a");

      expect(await cache.getInputStreamWaitpoint("run_1", "approval")).toBe("waitpoint_b");

      await cache.deleteInputStreamWaitpoint("run_1", "approval", "waitpoint_b");
      expect(await cache.getInputStreamWaitpoint("run_1", "approval")).toBeNull();
    }
  );
});
