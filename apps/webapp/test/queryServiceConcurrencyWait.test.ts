import { ClickHouse } from "@internal/clickhouse";
import { containerTestWithClickhouse } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { Redis, type RedisOptions } from "ioredis";
import { setTimeout } from "node:timers/promises";
import { describe, expect, onTestFinished, vi } from "vitest";
import { RedisConcurrencyLimiter } from "~/services/redisConcurrencyLimiter.server";
import type * as DbServer from "~/db.server";

vi.setConfig({ testTimeout: 120_000 });

const holder = vi.hoisted(() => ({
  ch: undefined as unknown,
  prisma: undefined as unknown as Record<string | symbol, unknown>,
  limiter: undefined as any,
  calls: { acquire: 0, acquireWithin: 0, release: 0, clickhouse: 0 },
}));

vi.mock("~/db.server", async (importOriginal) => {
  const actual = await importOriginal<typeof DbServer>();
  const prisma = new Proxy({}, { get: (_target, prop) => holder.prisma[prop] });
  return { ...actual, prisma, $replica: prisma };
});
vi.mock("~/services/clickhouse/clickhouseFactoryInstance.server", () => ({
  clickhouseFactory: {
    getClickhouseForOrganization: async () => {
      holder.calls.clickhouse++;
      return holder.ch;
    },
  },
}));
vi.mock("~/services/queryConcurrencyLimiter.server", () => ({
  queryConcurrencyLimiter: {
    acquire: (options: unknown) => {
      holder.calls.acquire++;
      return holder.limiter.acquire(options);
    },
    acquireWithin: (options: unknown) => {
      holder.calls.acquireWithin++;
      return holder.limiter.acquireWithin(options);
    },
    release: (options: unknown) => {
      holder.calls.release++;
      return holder.limiter.release(options);
    },
  },
  DEFAULT_ORG_CONCURRENCY_LIMIT: 3,
  GLOBAL_CONCURRENCY_LIMIT: 100,
}));

import { executeQuery, isQueryConcurrencyRejection } from "~/services/queryService.server";

const PREFIX = "qs-wait";
const TENANT = { organizationId: "org_wait", projectId: "proj_wait", environmentId: "env_wait" };
const keyKey = `${PREFIX}:key:${TENANT.projectId}`;
const waitersKey = `${PREFIX}:waiters:${TENANT.projectId}`;
const globalKey = `${PREFIX}:global`;
const VALID = "SELECT count() AS n FROM runs";
const LIMIT_MESSAGE =
  "You've exceeded your query concurrency of 1 for this project. Please try again later.";
const GLOBAL_MESSAGE = "We're experiencing a lot of queries at the moment. Please try again later.";

function setup(clickhouseUrl: string, prisma: PrismaClient, redisOptions: RedisOptions) {
  const limiter = new RedisConcurrencyLimiter({
    keyPrefix: PREFIX,
    redis: {
      host: redisOptions.host,
      port: redisOptions.port,
      username: redisOptions.username,
      password: redisOptions.password,
      tlsDisabled: true,
    },
  });
  const redis = new Redis(redisOptions);
  onTestFinished(async () => {
    await (limiter["redis"] as Redis).quit();
    await redis.quit();
  });
  holder.limiter = limiter;
  holder.prisma = prisma as unknown as Record<string | symbol, unknown>;
  holder.ch = new ClickHouse({ url: clickhouseUrl, name: "qs-wait" });
  holder.calls = { acquire: 0, acquireWithin: 0, release: 0, clickhouse: 0 };
  const holdSlot = () =>
    limiter.acquire({
      key: TENANT.projectId,
      requestId: "holder",
      keyLimit: 1,
      globalLimit: 100,
    });
  return { limiter, redis, holdSlot };
}

function run(
  query: string,
  wait?: { maxWaitMs: number; maxWaiters: number; signal?: AbortSignal }
) {
  return executeQuery({
    name: "wait-test",
    consumer: "remote_mcp",
    query,
    scope: "environment",
    ...TENANT,
    period: "1h",
    customOrgConcurrencyLimit: 1,
    concurrency: wait ? { lane: "user", wait } : undefined,
  });
}

async function waitFor(check: () => Promise<boolean>, what: string) {
  const deadline = performance.now() + 10_000;
  while (!(await check()) && performance.now() < deadline) await setTimeout(10);
  expect(await check(), `${what} never happened`).toBe(true);
}

describe("executeQuery concurrency wait", () => {
  containerTestWithClickhouse(
    "without wait a full project is rejected after one plain acquire",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      const { redis, holdSlot } = setup(
        clickhouseContainer.getConnectionUrl(),
        prisma,
        redisOptions
      );
      await holdSlot();

      const result = await run(VALID);

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(isQueryConcurrencyRejection(result.error)).toBe(true);
      expect(result.error.message).toBe(LIMIT_MESSAGE);
      expect("concurrencyWait" in result).toBe(false);
      expect(holder.calls).toMatchObject({ acquire: 1, acquireWithin: 0, clickhouse: 0 });
      expect(await redis.exists(waitersKey)).toBe(0);
    }
  );

  containerTestWithClickhouse.for([
    { name: "a successful query", query: VALID, success: true },
    { name: "a failing query", query: "SELECT no_such_column FROM runs", success: false },
  ])(
    "$name takes a slot freed during the wait and frees it after",
    async ({ query, success }, { clickhouseContainer, prisma, redisOptions }) => {
      const { limiter, redis, holdSlot } = setup(
        clickhouseContainer.getConnectionUrl(),
        prisma,
        redisOptions
      );
      await holdSlot();

      const pending = run(query, { maxWaitMs: 5_000, maxWaiters: 5 });
      await waitFor(async () => (await redis.zcard(waitersKey)) === 1, "waiter registration");
      await limiter.release({ key: TENANT.projectId, requestId: "holder" });
      const result = await pending;

      expect(result.success).toBe(success);
      expect(result.concurrencyWait?.outcome).toBe("waited");
      expect(await redis.zcard(keyKey)).toBe(0);
      expect(holder.calls.release).toBe(1);
    }
  );

  containerTestWithClickhouse.for([
    { outcome: "wait_timeout", reason: "key_limit", message: LIMIT_MESSAGE },
    { outcome: "waiters_full", reason: "key_limit", message: LIMIT_MESSAGE },
    { outcome: "rejected", reason: "global_limit", message: GLOBAL_MESSAGE },
  ])(
    "$outcome is a concurrency rejection with today's message and runs nothing",
    async ({ outcome, reason, message }, { clickhouseContainer, prisma, redisOptions }) => {
      const { redis, holdSlot } = setup(
        clickhouseContainer.getConnectionUrl(),
        prisma,
        redisOptions
      );
      if (reason === "global_limit") {
        await redis.zadd(
          globalKey,
          ...Array.from({ length: 100 }, (_, i) => [Date.now(), `g${i}`]).flat()
        );
      } else {
        await holdSlot();
      }
      if (outcome === "waiters_full") await redis.zadd(waitersKey, Date.now() + 60_000, "other");

      const result = await run(VALID, { maxWaitMs: 150, maxWaiters: 1 });

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(isQueryConcurrencyRejection(result.error)).toBe(true);
      expect(result.error.message).toBe(message);
      expect(result.concurrencyWait).toMatchObject({ outcome, reason });
      expect(holder.calls).toMatchObject({ clickhouse: 0, release: 0 });
    }
  );

  containerTestWithClickhouse(
    "an aborted signal runs nothing even with a free slot",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      const { redis } = setup(clickhouseContainer.getConnectionUrl(), prisma, redisOptions);

      const result = await run(VALID, {
        maxWaitMs: 400,
        maxWaiters: 5,
        signal: AbortSignal.abort(),
      });

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.concurrencyWait?.outcome).toBe("aborted");
      expect(isQueryConcurrencyRejection(result.error)).toBe(false);
      expect(result.error.message).toBe("The query was cancelled before it started.");
      expect(holder.calls).toMatchObject({ clickhouse: 0, release: 0 });
      expect(await redis.zcard(keyKey)).toBe(0);
    }
  );
});
