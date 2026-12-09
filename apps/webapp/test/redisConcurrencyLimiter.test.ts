import { redisTest } from "@internal/testcontainers";
import { Redis, type RedisOptions } from "ioredis";
import { setTimeout } from "node:timers/promises";
import { describe, expect, onTestFinished, vi } from "vitest";
import { logger } from "../app/services/logger.server.js";
import { RedisConcurrencyLimiter } from "../app/services/redisConcurrencyLimiter.server.js";

vi.setConfig({ testTimeout: 30_000 });

const PREFIX = "test:mcpq";
const KEY = "org_1";
const waitersKey = `${PREFIX}:waiters:${KEY}`;
const keyKey = `${PREFIX}:key:${KEY}`;
const globalKey = `${PREFIX}:global`;
const BASE = { key: KEY, keyLimit: 1, globalLimit: 10 };

type AnyFn = (...args: any[]) => Promise<any>;

function setup(redisOptions: RedisOptions) {
  const options = {
    host: redisOptions.host,
    port: redisOptions.port,
    username: redisOptions.username,
    password: redisOptions.password,
    tlsDisabled: true,
  };
  const make = () => {
    const limiter = new RedisConcurrencyLimiter({ redis: options, keyPrefix: PREFIX });
    const client = limiter["redis"] as unknown as Record<string, AnyFn>;
    onTestFinished(() => void (client as any).quit());
    return { limiter, client };
  };
  const redis = new Redis(redisOptions);
  onTestFinished(() => void redis.quit());
  return { make, redis };
}

async function waitFor(check: () => Promise<boolean> | boolean, what: string) {
  const deadline = performance.now() + 5_000;
  while (!(await check()) && performance.now() < deadline) await setTimeout(5);
  expect(await check(), `${what} never happened`).toBe(true);
}

type Acquire = RedisConcurrencyLimiter["acquire"];

function wrapAcquire(
  limiter: RedisConcurrencyLimiter,
  wrap: (original: Acquire, args: Parameters<Acquire>, call: number) => ReturnType<Acquire>
) {
  const original = limiter.acquire.bind(limiter);
  let call = 0;
  limiter.acquire = (...args) => wrap(original, args, ++call);
}

describe("RedisConcurrencyLimiter.acquireWithin", () => {
  redisTest(
    "a full waiter cap is shared across instances and rejects at once",
    async ({ redisOptions }) => {
      const { make, redis } = setup(redisOptions);
      const a = make().limiter;
      const b = make().limiter;
      await a.acquire({ ...BASE, requestId: "holder" });

      const waiting = a.acquireWithin({
        ...BASE,
        requestId: "w1",
        maxWaitMs: 5_000,
        maxWaiters: 1,
      });
      await waitFor(async () => (await redis.zcard(waitersKey)) === 1, "waiter registration");
      const started = performance.now();
      const full = await b.acquireWithin({
        ...BASE,
        requestId: "w2",
        maxWaitMs: 5_000,
        maxWaiters: 1,
      });

      expect(full).toMatchObject({
        success: false,
        reason: "key_limit",
        outcome: "waiters_full",
        attempts: 1,
      });
      expect(performance.now() - started).toBeLessThan(2_500);
      await a.release({ key: KEY, requestId: "holder" });
      expect((await waiting).outcome).toBe("waited");
    }
  );

  redisTest("an expired waiter entry does not count toward the cap", async ({ redisOptions }) => {
    const { make, redis } = setup(redisOptions);
    const { limiter } = make();
    await limiter.acquire({ ...BASE, requestId: "holder" });
    await redis.zadd(waitersKey, Date.now() - 1, "stale");

    const result = await limiter.acquireWithin({
      ...BASE,
      requestId: "w1",
      maxWaitMs: 150,
      maxWaiters: 1,
    });

    expect(result.outcome).toBe("wait_timeout");
    expect(await redis.zscore(waitersKey, "stale")).toBeNull();
  });

  redisTest.for([
    { exit: "timeout", outcome: "wait_timeout" },
    { exit: "abort", outcome: "aborted" },
    { exit: "global_limit", outcome: "rejected" },
  ] as const)(
    "waiter entry is removed after $exit",
    async ({ exit, outcome }, { redisOptions }) => {
      const { make, redis } = setup(redisOptions);
      const { limiter } = make();
      await limiter.acquire({ ...BASE, requestId: "holder" });
      const controller = new AbortController();

      const pending = limiter.acquireWithin({
        ...BASE,
        globalLimit: 2,
        requestId: "w1",
        maxWaitMs: 400,
        maxWaiters: 5,
        signal: controller.signal,
      });
      await waitFor(async () => (await redis.zcard(waitersKey)) === 1, "waiter registration");
      if (exit === "abort") controller.abort();
      if (exit === "global_limit") await limiter.acquire({ ...BASE, key: "other", requestId: "g" });

      expect((await pending).outcome).toBe(outcome);
      expect(await redis.zcard(waitersKey)).toBe(0);
    }
  );

  redisTest("abort during a successful attempt releases the slot", async ({ redisOptions }) => {
    const { make, redis } = setup(redisOptions);
    const { limiter } = make();
    await limiter.acquire({ ...BASE, requestId: "holder" });
    let held = false;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    wrapAcquire(limiter, async (original, args) => {
      const reply = await original(...args);
      if (reply.success) {
        held = true;
        await gate;
      }
      return reply;
    });
    const controller = new AbortController();

    const pending = limiter.acquireWithin({
      ...BASE,
      requestId: "w1",
      maxWaitMs: 2_000,
      maxWaiters: 5,
      signal: controller.signal,
    });
    await waitFor(async () => (await redis.zcard(waitersKey)) === 1, "waiter registration");
    await limiter.release({ key: KEY, requestId: "holder" });
    await waitFor(() => held, "successful attempt");
    controller.abort();
    open();

    expect(await pending).toMatchObject({ success: false, outcome: "aborted" });
    expect(await redis.zcard(keyKey)).toBe(0);
    expect(await redis.zcard(globalKey)).toBe(0);
  });

  redisTest("an already aborted signal makes no Redis calls", async ({ redisOptions }) => {
    const { make } = setup(redisOptions);
    const { limiter, client } = make();
    await (client as any).ping();
    const original = client.sendCommand.bind(client);
    let calls = 0;
    client.sendCommand = (...args: unknown[]) => {
      calls++;
      return original(...args);
    };

    const result = await limiter.acquireWithin({
      ...BASE,
      requestId: "w1",
      maxWaitMs: 400,
      maxWaiters: 5,
      signal: AbortSignal.abort(),
    });

    expect(result).toMatchObject({ outcome: "aborted", attempts: 0 });
    expect(calls).toBe(0);
  });

  redisTest(
    "a slot won after the deadline passed mid-attempt is kept",
    async ({ redisOptions }) => {
      const { make, redis } = setup(redisOptions);
      const { limiter } = make();
      await limiter.acquire({ ...BASE, requestId: "holder" });
      const maxWaitMs = 200;
      const started = Date.now();
      wrapAcquire(limiter, async (original, args) => {
        const reply = await original(...args);
        if (reply.success) {
          while (Date.now() < started + maxWaitMs + 50) await setTimeout(5);
        }
        return reply;
      });

      const pending = limiter.acquireWithin({
        ...BASE,
        requestId: "w1",
        maxWaitMs,
        maxWaiters: 5,
      });
      await waitFor(async () => (await redis.zcard(waitersKey)) === 1, "waiter registration");
      await limiter.release({ key: KEY, requestId: "holder" });

      expect(await pending).toMatchObject({ success: true, outcome: "waited" });
      expect(await redis.zscore(keyKey, "w1")).not.toBeNull();
    }
  );

  redisTest(
    "a Redis error mid-wait is thrown and leaves nothing behind",
    async ({ redisOptions }) => {
      const { make, redis } = setup(redisOptions);
      const { limiter } = make();
      await limiter.acquire({ ...BASE, requestId: "holder" });
      wrapAcquire(limiter, async (original, args, call) => {
        if (call < 2) return original(...args);
        await limiter.release({ key: KEY, requestId: "holder" });
        await original(...args);
        throw new Error("redis down");
      });

      await expect(
        limiter.acquireWithin({ ...BASE, requestId: "w1", maxWaitMs: 400, maxWaiters: 5 })
      ).rejects.toThrow("redis down");

      expect(await redis.zscore(keyKey, "w1")).toBeNull();
      expect(await redis.zscore(globalKey, "w1")).toBeNull();
      expect(await redis.zscore(waitersKey, "w1")).toBeNull();
    }
  );

  redisTest("a slot freed during the wait is taken", async ({ redisOptions }) => {
    const { make, redis } = setup(redisOptions);
    const { limiter } = make();
    await limiter.acquire({ ...BASE, requestId: "holder" });

    const pending = limiter.acquireWithin({
      ...BASE,
      requestId: "w1",
      maxWaitMs: 400,
      maxWaiters: 5,
    });
    await waitFor(async () => (await redis.zcard(waitersKey)) === 1, "waiter registration");
    await limiter.release({ key: KEY, requestId: "holder" });

    const result = await pending;
    expect(result).toMatchObject({ success: true, outcome: "waited" });
    expect(result.waitMs).toBeGreaterThan(0);
    expect(result.attempts).toBeGreaterThan(1);
  });

  redisTest("a wait ends within one backoff step of maxWaitMs", async ({ redisOptions }) => {
    const { make } = setup(redisOptions);
    const { limiter } = make();
    await limiter.acquire({ ...BASE, requestId: "holder" });
    const maxWaitMs = 200;

    const result = await limiter.acquireWithin({
      ...BASE,
      requestId: "w1",
      maxWaitMs,
      maxWaiters: 5,
      signal: AbortSignal.timeout(3_000),
    });

    expect(result.outcome).toBe("wait_timeout");
    expect(result.waitMs).toBeGreaterThanOrEqual(maxWaitMs);
    expect(result.waitMs).toBeLessThan(maxWaitMs + 500);
  });

  redisTest("the global limit is never waited on", async ({ redisOptions }) => {
    const { make, redis } = setup(redisOptions);
    const { limiter } = make();
    await limiter.acquire({ ...BASE, key: "other", requestId: "holder" });

    const result = await limiter.acquireWithin({
      ...BASE,
      globalLimit: 1,
      requestId: "w1",
      maxWaitMs: 400,
      maxWaiters: 5,
    });

    expect(result).toMatchObject({
      success: false,
      reason: "global_limit",
      outcome: "rejected",
      attempts: 1,
    });
    expect(await redis.exists(waitersKey)).toBe(0);
  });

  redisTest("a free slot is taken at once", async ({ redisOptions }) => {
    const { make, redis } = setup(redisOptions);
    const { limiter } = make();

    const result = await limiter.acquireWithin({
      ...BASE,
      requestId: "w1",
      maxWaitMs: 400,
      maxWaiters: 5,
    });

    expect(result).toMatchObject({ success: true, outcome: "immediate", attempts: 1 });
    expect(await redis.zscore(keyKey, "w1")).not.toBeNull();
  });

  redisTest.for([
    { maxWaitMs: 0, maxWaiters: 5 },
    { maxWaitMs: 400, maxWaiters: 0 },
  ])(
    "maxWaitMs $maxWaitMs and maxWaiters $maxWaiters reject without waiting",
    async (wait, { redisOptions }) => {
      const { make, redis } = setup(redisOptions);
      const { limiter } = make();
      await limiter.acquire({ ...BASE, requestId: "holder" });

      const result = await limiter.acquireWithin({ ...BASE, requestId: "w1", ...wait });

      expect(result).toMatchObject({ reason: "key_limit", outcome: "rejected", attempts: 1 });
      expect(await redis.exists(waitersKey)).toBe(0);
    }
  );

  redisTest("a later short wait does not shorten the waiter set TTL", async ({ redisOptions }) => {
    const { make, redis } = setup(redisOptions);
    const { limiter } = make();
    await limiter.acquire({ ...BASE, requestId: "holder" });

    const long = limiter.acquireWithin({
      ...BASE,
      requestId: "w1",
      maxWaitMs: 5_000,
      maxWaiters: 5,
    });
    await waitFor(async () => (await redis.zcard(waitersKey)) === 1, "first registration");
    const short = limiter.acquireWithin({
      ...BASE,
      requestId: "w2",
      maxWaitMs: 100,
      maxWaiters: 5,
    });
    await waitFor(async () => (await redis.zcard(waitersKey)) === 2, "second registration");
    const ttl = await redis.pttl(waitersKey);
    await limiter.release({ key: KEY, requestId: "holder" });
    await Promise.all([long, short]);

    expect(ttl).toBeGreaterThan(4_000);
  });

  redisTest("abort wakes a sleeping waiter at once", async ({ redisOptions }) => {
    const { make } = setup(redisOptions);
    const { limiter } = make();
    await limiter.acquire({ ...BASE, requestId: "holder" });
    vi.spyOn(Math, "random").mockReturnValue(0.999);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const controller = new AbortController();
    let abortedAt = 0;
    wrapAcquire(limiter, async (original, args, call) => {
      const reply = await original(...args);
      if (call === 5) {
        void setTimeout(20).then(() => {
          abortedAt = performance.now();
          controller.abort();
        });
      }
      return reply;
    });

    const result = await limiter.acquireWithin({
      ...BASE,
      requestId: "w1",
      maxWaitMs: 10_000,
      maxWaiters: 5,
      signal: controller.signal,
    });

    expect(result.outcome).toBe("aborted");
    expect(performance.now() - abortedAt).toBeLessThan(450);
  });

  redisTest("abort during waiter registration leaves no waiter", async ({ redisOptions }) => {
    const { make, redis } = setup(redisOptions);
    const { limiter, client } = make();
    await limiter.acquire({ ...BASE, requestId: "holder" });
    const controller = new AbortController();
    const original = client.registerConcurrencyWaiter;
    client.registerConcurrencyWaiter = function (this: unknown, ...args: unknown[]) {
      const reply = original.apply(this, args);
      if (this === client) controller.abort();
      return reply;
    };

    const result = await limiter.acquireWithin({
      ...BASE,
      requestId: "w1",
      maxWaitMs: 2_000,
      maxWaiters: 5,
      signal: controller.signal,
    });

    expect(result.outcome).toBe("aborted");
    expect(await redis.zcard(waitersKey)).toBe(0);
  });

  redisTest.for([
    { reason: "key_limit", globalLimit: 10 },
    { reason: "global_limit", globalLimit: 1 },
  ])(
    "abort during a first attempt that hits $reason returns aborted",
    async ({ globalLimit }, { redisOptions }) => {
      const { make } = setup(redisOptions);
      const { limiter, client } = make();
      await limiter.acquire({ ...BASE, requestId: "holder" });
      const controller = new AbortController();
      wrapAcquire(limiter, async (original, args) => {
        const reply = await original(...args);
        controller.abort();
        return reply;
      });
      const original = client.registerConcurrencyWaiter;
      let registers = 0;
      client.registerConcurrencyWaiter = function (this: unknown, ...args: unknown[]) {
        if (this === client) registers++;
        return original.apply(this, args);
      };

      const result = await limiter.acquireWithin({
        ...BASE,
        globalLimit,
        requestId: "w1",
        maxWaitMs: 2_000,
        maxWaiters: 5,
        signal: controller.signal,
      });

      expect(result).toMatchObject({ outcome: "aborted", attempts: 1 });
      expect(registers).toBe(0);
    }
  );

  redisTest(
    "abort during waiter cleanup after a won slot releases it",
    async ({ redisOptions }) => {
      const { make, redis } = setup(redisOptions);
      const { limiter, client } = make();
      await limiter.acquire({ ...BASE, requestId: "holder" });
      const controller = new AbortController();
      const original = client.zrem;
      client.zrem = function (this: unknown, ...args: unknown[]) {
        const reply = original.apply(this, args);
        if (args[0] === waitersKey) controller.abort();
        return reply;
      };

      const pending = limiter.acquireWithin({
        ...BASE,
        requestId: "w1",
        maxWaitMs: 2_000,
        maxWaiters: 5,
        signal: controller.signal,
      });
      await waitFor(async () => (await redis.zcard(waitersKey)) === 1, "waiter registration");
      await limiter.release({ key: KEY, requestId: "holder" });

      expect(await pending).toMatchObject({ success: false, outcome: "aborted" });
      expect(await redis.zcard(keyKey)).toBe(0);
      expect(await redis.zcard(waitersKey)).toBe(0);
    }
  );

  redisTest("a failed waiter cleanup after a won slot is logged once", async ({ redisOptions }) => {
    const { make, redis } = setup(redisOptions);
    const { limiter, client } = make();
    const logged = vi.spyOn(logger, "error").mockImplementation(() => {});
    onTestFinished(() => {
      logged.mockRestore();
    });
    await limiter.acquire({ ...BASE, requestId: "holder" });
    const original = client.zrem;
    client.zrem = function (this: unknown, ...args: unknown[]) {
      if (args[0] === waitersKey) return Promise.reject(new Error("connection lost"));
      return original.apply(this, args);
    };

    const pending = limiter.acquireWithin({
      ...BASE,
      requestId: "w1",
      maxWaitMs: 2_000,
      maxWaiters: 5,
    });
    await waitFor(async () => (await redis.zcard(waitersKey)) === 1, "waiter registration");
    await limiter.release({ key: KEY, requestId: "holder" });

    expect(await pending).toMatchObject({ success: true, outcome: "waited" });
    expect(logged.mock.calls).toEqual([
      [
        "Concurrency waiter cleanup failed",
        {
          keyPrefix: PREFIX,
          key: KEY,
          requestId: "w1",
          command: "zrem waiters",
          error: "connection lost",
        },
      ],
    ]);
  });

  redisTest.for([
    { failure: "a command error in the reply", command: "zrem key", rejects: false },
    { failure: "a thrown pipeline error", command: "pipeline", rejects: true },
  ])("release logs $failure", async ({ command, rejects }, { redisOptions }) => {
    const { make, redis } = setup(redisOptions);
    const { limiter, client } = make();
    const logged = vi.spyOn(logger, "error").mockImplementation(() => {});
    onTestFinished(() => {
      logged.mockRestore();
    });
    if (rejects) {
      const original = client.pipeline.bind(client);
      client.pipeline = (...args: unknown[]) => {
        const pipeline = (original as any)(...args);
        pipeline.exec = async () => {
          throw new Error("connection lost");
        };
        return pipeline;
      };
    } else {
      await redis.set(keyKey, "not a sorted set");
    }

    const release = limiter.release({ key: KEY, requestId: "w1" });

    if (rejects) await expect(release).rejects.toThrow("connection lost");
    else await expect(release).resolves.toBeUndefined();
    expect(logged).toHaveBeenCalledWith(
      "Concurrency slot release failed",
      expect.objectContaining({ key: KEY, requestId: "w1", command, error: expect.any(String) })
    );
  });
});
