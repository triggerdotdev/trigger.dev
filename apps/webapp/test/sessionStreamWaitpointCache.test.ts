import { redisTest } from "@internal/testcontainers";
import { Redis, type RedisOptions } from "ioredis";
import { describe, expect, vi } from "vitest";

// Binds the cache module to this test's Redis through the production singleton registry, so each
// test gets a fresh module on its own container.
async function load(redisOptions: RedisOptions) {
  const client = new Redis({ ...redisOptions, keyPrefix: "tr:" });
  (globalThis as any).__trigger_singletons ??= {};
  (globalThis as any).__trigger_singletons.sessionStreamWaitpointCache = client;
  vi.resetModules();
  const cache = await import("~/services/sessionStreamWaitpointCache.server");
  return { cache, client };
}

const env = "env_1";
const key = "chat-1";
// The keys a webapp pod from before the opt-in reads and writes, and the opt-in's sidecar.
const mainKey = `ssw:${env}:${key}:in`;
const sidecarKey = `${mainKey}:record`;

describe("sessionStreamWaitpointCache record-format opt-in", () => {
  // Catches: the opt-in lost between registration and drain, or a waiter that did not opt in
  // reported as opted in, which would change the output an older SDK reads.
  redisTest(
    "drain returns every waiter and the opted-in subset, then clears both",
    async ({ redisOptions }) => {
      const { cache, client } = await load(redisOptions);
      try {
        await cache.addSessionStreamWaitpoint(env, key, "in", "wp_raw");
        await cache.addSessionStreamWaitpoint(env, key, "in", "wp_record", undefined, {
          outputFormat: "record",
        });

        const drained = await cache.drainSessionStreamWaitpoints(env, key, "in");
        expect([...drained.ids].sort()).toEqual(["wp_raw", "wp_record"]);
        expect([...drained.recordFormatIds]).toEqual(["wp_record"]);

        expect(await client.exists(mainKey, sidecarKey)).toBe(0);
        expect(await cache.drainSessionStreamWaitpoints(env, key, "in")).toEqual({
          ids: [],
          recordFormatIds: new Set(),
        });
      } finally {
        client.disconnect();
      }
    }
  );

  // Catches: an old pod's registration (main set only) treated as opted in, and a sidecar entry
  // whose waiter an old pod already drained completing a waitpoint nobody registered here.
  redisTest(
    "only the main set decides who is woken; the sidecar only marks the format",
    async ({ redisOptions }) => {
      const { cache, client } = await load(redisOptions);
      try {
        await client.sadd(mainKey, "wp_old_pod");
        await client.sadd(sidecarKey, "wp_drained_by_old_pod");

        const drained = await cache.drainSessionStreamWaitpoints(env, key, "in");
        expect(drained.ids).toEqual(["wp_old_pod"]);
        expect(drained.recordFormatIds.size).toBe(0);
        expect(await client.exists(sidecarKey)).toBe(0);
      } finally {
        client.disconnect();
      }
    }
  );

  // Catches: two wait requests resolving to one waitpoint (the same idempotency key) with different
  // formats, where either opt-in marked the shared id, so a raw caller would receive the record
  // format. A raw registration always wins, and only the first registration can opt in.
  describe.each([
    { order: ["raw", "record"], drainsAs: "raw" },
    { order: ["record", "raw"], drainsAs: "raw" },
    { order: ["record", "record"], drainsAs: "record" },
  ] as const)("a waiter registered $order.0 then $order.1", ({ order, drainsAs }) => {
    redisTest(`drains as ${drainsAs}`, async ({ redisOptions }) => {
      const { cache, client } = await load(redisOptions);
      try {
        for (const format of order) {
          await cache.addSessionStreamWaitpoint(env, key, "in", "wp_shared", undefined, {
            outputFormat: format === "record" ? "record" : undefined,
          });
        }

        const drained = await cache.drainSessionStreamWaitpoints(env, key, "in");
        expect(drained.ids).toEqual(["wp_shared"]);
        expect(drained.recordFormatIds.has("wp_shared")).toBe(drainsAs === "record");
      } finally {
        client.disconnect();
      }
    });
  });

  // Catches: a sidecar member left with no TTL (it would never expire after an old pod drains the
  // main set), or one shorter-lived than its longest opted-in waiter.
  redisTest(
    "the sidecar lives as long as its longest opted-in waiter",
    async ({ redisOptions }) => {
      const { cache, client } = await load(redisOptions);
      try {
        await cache.addSessionStreamWaitpoint(env, key, "in", "wp_long", 600_000, {
          outputFormat: "record",
        });
        await cache.addSessionStreamWaitpoint(env, key, "in", "wp_short", 1_000, {
          outputFormat: "record",
        });

        const [mainTtl, sidecarTtl] = await Promise.all([
          client.pttl(mainKey),
          client.pttl(sidecarKey),
        ]);
        expect(mainTtl).toBeGreaterThan(590_000);
        expect(sidecarTtl).toBeGreaterThan(590_000);
      } finally {
        client.disconnect();
      }
    }
  );

  // Catches: a repeat opt-in of a pending waiter extending only the main set's TTL, so its sidecar
  // mark expires first and an append between the two deadlines wakes it raw.
  redisTest(
    "a repeat opt-in extends the sidecar's TTL with the main set's",
    async ({ redisOptions }) => {
      const { cache, client } = await load(redisOptions);
      try {
        await cache.addSessionStreamWaitpoint(env, key, "in", "wp_shared", 5_000, {
          outputFormat: "record",
        });
        await cache.addSessionStreamWaitpoint(env, key, "in", "wp_shared", 600_000, {
          outputFormat: "record",
        });

        const [mainTtl, sidecarTtl] = await Promise.all([
          client.pttl(mainKey),
          client.pttl(sidecarKey),
        ]);
        expect(mainTtl).toBeGreaterThan(590_000);
        expect(sidecarTtl).toBeGreaterThan(590_000);
      } finally {
        client.disconnect();
      }
    }
  );

  // Catches: an opt-in that marks a waiter again because the main set's TTL grew (5 s, then
  // 600 s here) after a raw registration of the same pending waiter cleared its mark, so a raw
  // caller would receive the record format. The raw-then-record row above uses equal TTLs, so it
  // catches that fix only when a millisecond passes between its two calls; this one always does.
  redisTest(
    "a repeat opt-in after a raw registration does not mark the waiter again",
    async ({ redisOptions }) => {
      const { cache, client } = await load(redisOptions);
      try {
        await cache.addSessionStreamWaitpoint(env, key, "in", "wp_shared", 5_000, {
          outputFormat: "record",
        });
        await cache.addSessionStreamWaitpoint(env, key, "in", "wp_shared", 5_000);
        await cache.addSessionStreamWaitpoint(env, key, "in", "wp_shared", 600_000, {
          outputFormat: "record",
        });

        expect(await client.sismember(sidecarKey, "wp_shared")).toBe(0);
        const drained = await cache.drainSessionStreamWaitpoints(env, key, "in");
        expect(drained.ids).toEqual(["wp_shared"]);
        expect(drained.recordFormatIds.size).toBe(0);
      } finally {
        client.disconnect();
      }
    }
  );

  // Catches: a removed waiter's opt-in left in the sidecar, which a later registration of the
  // same id without the opt-in would inherit.
  redisTest("remove clears the waiter from both sets", async ({ redisOptions }) => {
    const { cache, client } = await load(redisOptions);
    try {
      await cache.addSessionStreamWaitpoint(env, key, "in", "wp_a", undefined, {
        outputFormat: "record",
      });
      await cache.addSessionStreamWaitpoint(env, key, "in", "wp_b", undefined, {
        outputFormat: "record",
      });

      await cache.removeSessionStreamWaitpoint(env, key, "in", "wp_a");

      expect(await client.smembers(mainKey)).toEqual(["wp_b"]);
      expect(await client.smembers(sidecarKey)).toEqual(["wp_b"]);
    } finally {
      client.disconnect();
    }
  });
});
