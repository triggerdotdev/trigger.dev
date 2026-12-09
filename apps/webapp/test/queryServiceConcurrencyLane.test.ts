import { ClickHouse } from "@internal/clickhouse";
import { z } from "zod";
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
}));

vi.mock("~/db.server", async (importOriginal) => {
  const actual = await importOriginal<typeof DbServer>();
  const prisma = new Proxy({}, { get: (_target, prop) => holder.prisma[prop] });
  return { ...actual, prisma, $replica: prisma };
});
vi.mock("~/services/clickhouse/clickhouseFactoryInstance.server", () => ({
  clickhouseFactory: { getClickhouseForOrganization: async () => holder.ch },
}));
vi.mock("~/services/queryConcurrencyLimiter.server", () => ({
  queryConcurrencyLimiter: {
    acquire: (options: unknown) => holder.limiter.acquire(options),
    acquireWithin: (options: unknown) => holder.limiter.acquireWithin(options),
    release: (options: unknown) => holder.limiter.release(options),
  },
  DEFAULT_ORG_CONCURRENCY_LIMIT: 3,
  GLOBAL_CONCURRENCY_LIMIT: 100,
}));

import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { runScopedQuery } from "~/mcp/tools/query.server";
// Installs the query observer the app runs with.
import "~/services/clickhouse/clickhouseFactory.server";
import { withQueryLabels } from "~/services/queryLabels.server";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import {
  executeQuery,
  type QueryConcurrencyLane,
  type QueryConcurrencyWaitOptions,
  widgetQueryConcurrency,
} from "~/services/queryService.server";

const PREFIX = "qs-lane";
const ORG = "org_lane";
const VALID = "SELECT count() AS n FROM runs";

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
  const ch = new ClickHouse({ url: clickhouseUrl, name: "qs-lane" });
  holder.ch = ch;
  onTestFinished(() => ch.close());
  const hold = async (key: string, count: number) => {
    for (let i = 0; i < count; i++) {
      await limiter.acquire({
        key,
        requestId: `${key}_held_${i}`,
        keyLimit: 100,
        globalLimit: 100,
      });
    }
  };
  const fillGlobal = (count: number) =>
    redis.zadd(
      `${PREFIX}:global`,
      ...Array.from({ length: count }, (_, i) => [Date.now(), `other_${i}`]).flat()
    );
  return { limiter, redis, hold, fillGlobal };
}

function run(lane: QueryConcurrencyLane, projectId = "proj_a", wait?: QueryConcurrencyWaitOptions) {
  return executeQuery({
    name: "lane-test",
    consumer: lane === "mcp" ? "remote_mcp" : "dashboard_query",
    query: VALID,
    scope: "environment",
    organizationId: ORG,
    projectId,
    environmentId: `env_${projectId}`,
    period: "1h",
    history: { source: "API", skip: true },
    concurrency: { lane, wait },
  });
}

function widget(projectId = "proj_a") {
  return executeQuery({
    name: "lane-test",
    consumer: "dashboard_widget",
    query: VALID,
    scope: "environment",
    organizationId: ORG,
    projectId,
    environmentId: `env_${projectId}`,
    period: "1h",
    history: { source: "API", skip: true },
    ...widgetQueryConcurrency(),
  });
}

type LimitEnv =
  | "QUERY_MCP_CONCURRENCY_LIMIT"
  | "QUERY_WIDGETS_CONCURRENCY_LIMIT"
  | "METRIC_WIDGET_DEFAULT_ORG_CONCURRENCY_LIMIT";

function withLimits(limits: Partial<Record<LimitEnv, number | undefined>>) {
  const before = Object.fromEntries(
    Object.keys(limits).map((name) => [name, env[name as LimitEnv]])
  );
  Object.assign(env, limits);
  onTestFinished(() => {
    Object.assign(env, before);
  });
}

function withMcpLimit(limit: number) {
  withLimits({ QUERY_MCP_CONCURRENCY_LIMIT: limit });
}

async function waitFor(check: () => Promise<boolean>, what: string) {
  const deadline = performance.now() + 10_000;
  while (!(await check()) && performance.now() < deadline) await setTimeout(10);
  expect(await check(), `${what} never happened`).toBe(true);
}

describe("executeQuery mcp lane", () => {
  containerTestWithClickhouse(
    "a full user lane does not block the mcp lane, and the reverse",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      const { hold, limiter } = setup(clickhouseContainer.getConnectionUrl(), prisma, redisOptions);
      withMcpLimit(3);

      await hold("proj_a", 3);
      const mcp = await run("mcp", "proj_a");
      await hold("mcp:proj_b", 3);
      const user = await run("user", "proj_b");

      expect([mcp.success, user.success]).toEqual([true, true]);
      expect(
        await limiter.acquire({ key: "proj_a", requestId: "x", keyLimit: 3, globalLimit: 100 })
      ).toMatchObject({ success: false, reason: "key_limit" });
    }
  );

  containerTestWithClickhouse(
    "the mcp lane holds at most its own limit",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      const { hold } = setup(clickhouseContainer.getConnectionUrl(), prisma, redisOptions);
      withMcpLimit(2);
      await hold("mcp:proj_a", 2);

      const result = await run("mcp");

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.message).toBe(
        "You've exceeded your query concurrency of 2 for this project. Please try again later."
      );
    }
  );

  containerTestWithClickhouse(
    "the mcp lane shares the global limit with the other lanes",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      const { redis, hold, fillGlobal } = setup(
        clickhouseContainer.getConnectionUrl(),
        prisma,
        redisOptions
      );
      withMcpLimit(3);

      await fillGlobal(100);
      const mcp = await run("mcp", "proj_a", { maxWaitMs: 2_000, maxWaiters: 5 });
      await redis.del(`${PREFIX}:global`);
      await fillGlobal(99);
      await hold("mcp:proj_b", 1);
      const user = await run("user", "proj_c");

      expect(mcp).toMatchObject({
        success: false,
        concurrencyLane: "mcp",
        concurrencyWait: { outcome: "rejected", reason: "global_limit" },
      });
      expect(user.success).toBe(false);
      if (user.success) return;
      expect(user.error.message).toBe(
        "We're experiencing a lot of queries at the moment. Please try again later."
      );
    }
  );

  containerTestWithClickhouse(
    "mcp waiters are kept per project and away from the user lane",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      const { limiter, redis, hold } = setup(
        clickhouseContainer.getConnectionUrl(),
        prisma,
        redisOptions
      );
      withMcpLimit(3);
      await hold("mcp:proj_a", 3);
      await hold("mcp:proj_b", 3);

      const a = run("mcp", "proj_a", { maxWaitMs: 5_000, maxWaiters: 1 });
      await waitFor(
        async () => (await redis.zcard(`${PREFIX}:waiters:mcp:proj_a`)) === 1,
        "project A waiter registration"
      );
      const b = await run("mcp", "proj_b", { maxWaitMs: 150, maxWaiters: 1 });
      const userWaiterKeys = await redis.exists(
        `${PREFIX}:waiters:proj_a`,
        `${PREFIX}:waiters:proj_b`
      );
      await limiter.release({ key: "mcp:proj_a", requestId: "mcp:proj_a_held_0" });
      await a;

      expect(b.concurrencyWait?.outcome).toBe("wait_timeout");
      expect(userWaiterKeys).toBe(0);
    }
  );

  containerTestWithClickhouse(
    "a throw after the slot is won still releases it once",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      const { limiter, redis } = setup(
        clickhouseContainer.getConnectionUrl(),
        prisma,
        redisOptions
      );
      withMcpLimit(3);
      const release = vi.spyOn(limiter, "release");

      const result = executeQuery({
        name: "lane-test",
        consumer: "remote_mcp",
        query: VALID,
        scope: "environment",
        organizationId: ORG,
        projectId: "proj_a",
        environmentId: "env_proj_a",
        period: 123 as unknown as string,
        concurrency: { lane: "mcp" },
      });

      await expect(result).rejects.toThrow(TypeError);
      expect(await redis.zcard(`${PREFIX}:key:mcp:proj_a`)).toBe(0);
      expect(release).toHaveBeenCalledTimes(1);
    }
  );

  containerTestWithClickhouse(
    "an mcp query releases the lane key it took after the lane is switched off",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      const { limiter, redis } = setup(
        clickhouseContainer.getConnectionUrl(),
        prisma,
        redisOptions
      );
      withMcpLimit(3);
      const keys: string[] = [];
      for (const method of ["acquire", "acquireWithin", "release"] as const) {
        const original = limiter[method].bind(limiter) as (o: { key: string }) => unknown;
        (limiter as any)[method] = (options: { key: string }) => {
          keys.push(options.key);
          return original(options);
        };
      }
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      holder.prisma = new Proxy(prisma, {
        get: (target, prop) =>
          prop === "project"
            ? { findMany: async (args: any) => (await gate, target.project.findMany(args)) }
            : prop === "customerQuery"
              ? { findFirst: async () => null, create: async () => ({ id: "cq_1" }) }
              : target[prop as keyof typeof target],
      }) as unknown as Record<string | symbol, unknown>;

      const query = runScopedQuery(
        { id: "env_proj_a", organizationId: ORG, projectId: "proj_a" } as AuthenticatedEnvironment,
        { query: VALID, scope: "environment", period: "1h" }
      );
      await waitFor(
        async () => (await redis.zcard(`${PREFIX}:key:mcp:proj_a`)) === 1,
        "mcp slot acquired"
      );
      env.QUERY_MCP_CONCURRENCY_LIMIT = 0;
      open();
      await query;

      expect(await redis.zcard(`${PREFIX}:key:mcp:proj_a`)).toBe(0);
      expect(new Set(keys)).toEqual(new Set(["mcp:proj_a"]));
    }
  );

  containerTestWithClickhouse(
    "a refused slot is logged once with fixed fields, a granted one is not",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      const { hold, redis, fillGlobal } = setup(
        clickhouseContainer.getConnectionUrl(),
        prisma,
        redisOptions
      );
      withLimits({ QUERY_MCP_CONCURRENCY_LIMIT: 3, QUERY_WIDGETS_CONCURRENCY_LIMIT: 2 });
      const info = vi.spyOn(logger, "info");
      onTestFinished(() => {
        info.mockRestore();
      });
      const refusals = () =>
        info.mock.calls.filter(([message]) => message === "Query concurrency slot refused");
      const wait = { maxWaitMs: 150, maxWaiters: 1 };

      await run("user", "proj_ok");
      const afterSuccess = refusals().length;
      await hold("proj_a", 3);
      await run("user", "proj_a");
      await hold("mcp:proj_b", 3);
      await run("mcp", "proj_b", { maxWaitMs: 150, maxWaiters: 5 });
      await hold("mcp:proj_c", 3);
      await redis.zadd(`${PREFIX}:waiters:mcp:proj_c`, Date.now() + 60_000, "other");
      await run("mcp", "proj_c", wait);
      await hold("widgets:proj_e", 2);
      await widget("proj_e");
      await fillGlobal(100);
      await run("user", "proj_d");
      await run("mcp", "proj_d", wait);
      await widget("proj_f");
      await redis.del(`${PREFIX}:global`, `${PREFIX}:waiters:mcp:proj_c`);

      expect(afterSuccess).toBe(0);
      expect(
        refusals().map(([, fields]) => {
          const { lane, reason, waitOutcome } = fields as Record<string, unknown>;
          return `${lane} ${reason} ${waitOutcome ?? "no wait"}`;
        })
      ).toEqual([
        "user key_limit no wait",
        "mcp key_limit wait_timeout",
        "mcp key_limit waiters_full",
        "widgets key_limit no wait",
        "user global_limit no wait",
        "mcp global_limit rejected",
        "widgets global_limit no wait",
      ]);
      expect(refusals()[3]?.[1]).toMatchObject({
        lane: "widgets",
        consumer: "dashboard_widget",
        projectId: "proj_e",
      });
      expect(
        refusals()
          .slice(0, 2)
          .map(([, fields]) => fields)
      ).toEqual([
        {
          lane: "user",
          consumer: "dashboard_query",
          name: "lane-test",
          source: "API",
          projectId: "proj_a",
          reason: "key_limit",
          waitOutcome: undefined,
          waitMs: undefined,
        },
        {
          lane: "mcp",
          consumer: "remote_mcp",
          name: "lane-test",
          source: "API",
          projectId: "proj_b",
          reason: "key_limit",
          waitOutcome: "wait_timeout",
          waitMs: expect.any(Number),
        },
      ]);
    }
  );

  containerTestWithClickhouse(
    "admitted queries are timed per consumer and lane, other queries are not labelled",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      setup(clickhouseContainer.getConnectionUrl(), prisma, redisOptions);
      withMcpLimit(3);
      const recorded: Record<string, unknown>[] = [];
      const instrument = { add: () => {}, record: (_: number, a: Record<string, unknown>) => {} };
      const meter = {
        createUpDownCounter: () => instrument,
        createCounter: () => instrument,
        createHistogram: (name: string) =>
          name === "clickhouse.query.duration"
            ? { record: (_: number, a: Record<string, unknown>) => recorded.push(a) }
            : instrument,
      };
      holder.ch = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "qs-lane-metrics",
        meter: meter as any,
      });
      const ch = holder.ch as ClickHouse;

      await run("user", "proj_a");
      await run("mcp", "proj_a");
      await widget("proj_a");
      const plain = (name: string) =>
        ch.reader.query({ name, query: "SELECT 1 AS n", schema: z.any() })({});
      await withQueryLabels({ consumer: "alert", lane: "alerts" }, () => plain("labelled"));
      await plain("plain");

      expect(
        recorded.map(({ operation, consumer, concurrency_lane, status }) => ({
          operation,
          consumer,
          concurrency_lane,
          status,
        }))
      ).toEqual([
        {
          operation: "lane-test",
          consumer: "dashboard_query",
          concurrency_lane: "user",
          status: "ok",
        },
        { operation: "lane-test", consumer: "remote_mcp", concurrency_lane: "mcp", status: "ok" },
        {
          operation: "lane-test",
          consumer: "dashboard_widget",
          concurrency_lane: "widgets",
          status: "ok",
        },
        { operation: "labelled", consumer: "alert", concurrency_lane: "alerts", status: "ok" },
        { operation: "plain", consumer: undefined, concurrency_lane: undefined, status: "ok" },
      ]);
    }
  );
});

describe("executeQuery widgets lane", () => {
  containerTestWithClickhouse(
    "a full widgets lane does not block the other lanes, and the reverse",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      const { hold } = setup(clickhouseContainer.getConnectionUrl(), prisma, redisOptions);
      withLimits({ QUERY_WIDGETS_CONCURRENCY_LIMIT: 2, QUERY_MCP_CONCURRENCY_LIMIT: 3 });

      await hold("widgets:proj_a", 2);
      const results = [await run("user"), await run("mcp"), await run("alerts"), await widget()];
      await hold("proj_b", 3);
      results.push(await widget("proj_b"));

      expect(results.map((result) => result.success)).toEqual([true, true, true, false, true]);
    }
  );

  containerTestWithClickhouse(
    "the widgets and mcp lane settings switch each lane alone",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      setup(clickhouseContainer.getConnectionUrl(), prisma, redisOptions);
      withLimits({ QUERY_WIDGETS_CONCURRENCY_LIMIT: 0, QUERY_MCP_CONCURRENCY_LIMIT: 3 });
      holder.prisma = new Proxy(prisma, {
        get: (target, prop) =>
          prop === "customerQuery"
            ? { findFirst: async () => null, create: async () => ({ id: "cq_1" }) }
            : target[prop as keyof typeof target],
      }) as unknown as Record<string | symbol, unknown>;
      const environment = {
        id: "env_proj_a",
        organizationId: ORG,
        projectId: "proj_a",
      } as AuthenticatedEnvironment;
      const lanes: unknown[] = [];

      for (const [widgets, mcp] of [
        [0, 3],
        [3, 0],
      ]) {
        Object.assign(env, {
          QUERY_WIDGETS_CONCURRENCY_LIMIT: widgets,
          QUERY_MCP_CONCURRENCY_LIMIT: mcp,
        });
        const fromWidget = await widget();
        const fromMcp = await runScopedQuery(environment, {
          query: VALID,
          scope: "environment",
          period: "1h",
        });
        lanes.push([fromWidget.concurrencyLane, fromMcp.concurrencyLane]);
      }

      expect(lanes).toEqual([
        ["user", "mcp"],
        ["widgets", "user"],
      ]);
    }
  );

  containerTestWithClickhouse(
    "the widgets lane limit falls back to the existing widget cap, an explicit limit wins",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      const { hold } = setup(clickhouseContainer.getConnectionUrl(), prisma, redisOptions);
      withLimits({
        QUERY_WIDGETS_CONCURRENCY_LIMIT: undefined,
        METRIC_WIDGET_DEFAULT_ORG_CONCURRENCY_LIMIT:
          env.METRIC_WIDGET_DEFAULT_ORG_CONCURRENCY_LIMIT,
      });
      const outcomes: unknown[] = [];

      for (const [widgets, cap, projectId] of [
        [undefined, 5, "proj_a"],
        [2, 5, "proj_b"],
      ] as const) {
        Object.assign(env, {
          QUERY_WIDGETS_CONCURRENCY_LIMIT: widgets,
          METRIC_WIDGET_DEFAULT_ORG_CONCURRENCY_LIMIT: cap,
        });
        const limit = widgets ?? cap;
        await hold(`widgets:${projectId}`, limit - 1);
        const last = await widget(projectId);
        await hold(`widgets:${projectId}_full`, limit);
        const over = await widget(`${projectId}_full`);
        outcomes.push([last.success, over.concurrencyLane, over.success || over.error.message]);
      }

      expect(outcomes).toEqual(
        [5, 2].map((limit) => [
          true,
          "widgets",
          `You've exceeded your query concurrency of ${limit} for this project. Please try again later.`,
        ])
      );
    }
  );

  containerTestWithClickhouse(
    "widgets limit 0 puts widgets back on the shared key with the widget limit",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      const { hold } = setup(clickhouseContainer.getConnectionUrl(), prisma, redisOptions);
      withLimits({
        QUERY_WIDGETS_CONCURRENCY_LIMIT: 0,
        METRIC_WIDGET_DEFAULT_ORG_CONCURRENCY_LIMIT:
          env.METRIC_WIDGET_DEFAULT_ORG_CONCURRENCY_LIMIT,
      });
      const outcomes: unknown[] = [];

      for (const [widgets, cap, projectId] of [
        [0, 4, "proj_a"],
        [undefined, 0, "proj_b"],
      ] as const) {
        Object.assign(env, {
          QUERY_WIDGETS_CONCURRENCY_LIMIT: widgets,
          METRIC_WIDGET_DEFAULT_ORG_CONCURRENCY_LIMIT: cap,
        });
        await hold(projectId, cap);
        const result = await widget(projectId);
        outcomes.push([result.concurrencyLane, result.success || result.error.message]);
      }

      expect(outcomes).toEqual(
        [4, 0].map((limit) => [
          "user",
          `You've exceeded your query concurrency of ${limit} for this project. Please try again later.`,
        ])
      );
    }
  );

  containerTestWithClickhouse(
    "a widget query releases the lane key it took after the lane is switched off",
    async ({ clickhouseContainer, prisma, redisOptions }) => {
      const { limiter, redis } = setup(
        clickhouseContainer.getConnectionUrl(),
        prisma,
        redisOptions
      );
      withLimits({ QUERY_WIDGETS_CONCURRENCY_LIMIT: 3 });
      const keys: string[] = [];
      for (const method of ["acquire", "release"] as const) {
        const original = limiter[method].bind(limiter) as (o: { key: string }) => unknown;
        (limiter as any)[method] = (options: { key: string }) => {
          keys.push(options.key);
          return original(options);
        };
      }
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      holder.prisma = new Proxy(prisma, {
        get: (target, prop) =>
          prop === "project"
            ? { findMany: async (args: any) => (await gate, target.project.findMany(args)) }
            : target[prop as keyof typeof target],
      }) as unknown as Record<string | symbol, unknown>;

      const query = widget();
      await waitFor(
        async () => (await redis.zcard(`${PREFIX}:key:widgets:proj_a`)) === 1,
        "widgets slot acquired"
      );
      env.QUERY_WIDGETS_CONCURRENCY_LIMIT = 0;
      open();
      await query;

      expect(await redis.zcard(`${PREFIX}:key:widgets:proj_a`)).toBe(0);
      expect(new Set(keys)).toEqual(new Set(["widgets:proj_a"]));
    }
  );
});
