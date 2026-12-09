import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(process.env, {
    DATABASE_URL: "postgresql://unused:unused@localhost:5432/unused",
    DIRECT_URL: "postgresql://unused:unused@localhost:5432/unused",
    MAGIC_LINK_SECRET: "magic-link-secret-for-tests",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
    DEPLOY_REGISTRY_HOST: "registry.test",
    V4_DEPLOY_REGISTRY_HOST: "registry.test",
    CLICKHOUSE_URL: "http://localhost:8123",
  });
});

const limiter = vi.hoisted(() => ({
  within: {
    success: false,
    reason: "key_limit",
    outcome: "wait_timeout",
    waitMs: 5_000,
    attempts: 3,
  } as unknown,
  calls: [] as Record<string, unknown>[],
  acquireCalls: [] as Record<string, unknown>[],
}));

vi.mock("~/db.server", () => {
  const client = {
    project: { findMany: async () => [] },
    runtimeEnvironment: { findMany: async () => [] },
  };
  return { prisma: client, $replica: client };
});
vi.mock("~/services/clickhouse/clickhouseFactoryInstance.server", () => ({
  clickhouseFactory: { getClickhouseForOrganization: async () => undefined },
}));
vi.mock("~/services/platform.v3.server", () => ({ getLimit: async () => 30 }));
vi.mock("~/services/queryConcurrencyLimiter.server", () => ({
  queryConcurrencyLimiter: {
    acquire: async (options: Record<string, unknown>) => {
      limiter.acquireCalls.push(options);
      return { success: false, reason: "key_limit" };
    },
    acquireWithin: async (options: Record<string, unknown>) => {
      limiter.calls.push(options);
      return limiter.within;
    },
    release: async () => {},
  },
  DEFAULT_ORG_CONCURRENCY_LIMIT: 10,
  GLOBAL_CONCURRENCY_LIMIT: 100,
}));

import { env } from "~/env.server";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { runScopedQuery } from "~/mcp/tools/query.server";

const environment = {
  id: "env_kind",
  organizationId: "org_kind",
  projectId: "project_kind",
} as AuthenticatedEnvironment;

const QUERY = { query: "SELECT run_id FROM runs", scope: "environment", period: "7d" } as const;
const TIMEOUT_TEXT =
  "This query did not run: this project's query slots stayed busy for 5s. It was not checked or executed. Retry the same call in a few seconds. Sending independent queries in parallel is fine; the server waits a short time for a free slot.";
const WAITERS_FULL_TEXT =
  "This query did not run: this project's query slots are busy and too many other calls are already waiting for one. It was not checked or executed. Retry the same call in a few seconds.";
const GLOBAL_TEXT =
  "The query service is busy right now, so this query did not run. It was not checked or executed. Retry the same call in a few seconds.";

describe("runScopedQuery concurrency wait", () => {
  // Catches: the limiter message instead of the wait texts, or the wrong kind per outcome.
  it.each([
    ["wait_timeout", "key_limit", "concurrency_limit", TIMEOUT_TEXT],
    ["waiters_full", "key_limit", "concurrency_limit", WAITERS_FULL_TEXT],
    ["rejected", "global_limit", "concurrency_limit", GLOBAL_TEXT],
    ["aborted", "aborted", "error", "The query was cancelled before it started."],
  ] as const)("%s answers with its own text", async (outcome, reason, kind, text) => {
    limiter.calls = [];
    limiter.within = { success: false, reason, outcome, waitMs: 5_000, attempts: 3 };

    const result = await runScopedQuery(environment, QUERY);

    expect(result).toEqual({
      ok: false,
      kind,
      error: text,
      concurrencyWait: expect.anything(),
      concurrencyLane: "mcp",
    });
    expect(result.concurrencyWait).toMatchObject({ outcome, waitMs: 5_000, attempts: 3 });
    expect(limiter.calls[0]).toMatchObject({ maxWaitMs: 5_000, maxWaiters: 5 });
    expect(limiter.calls[0].signal).toBeInstanceOf(AbortSignal);
  });

  // Catches: the wait rounded to whole seconds in the timeout text.
  it.each([
    [5_000, "5s"],
    [1_500, "1.5s"],
    [500, "0.5s"],
  ])("a %ims wait reads as %s", async (maxWaitMs, shown) => {
    const before = env.QUERY_MCP_CONCURRENCY_MAX_WAIT_MS;
    env.QUERY_MCP_CONCURRENCY_MAX_WAIT_MS = maxWaitMs;
    limiter.within = {
      success: false,
      reason: "key_limit",
      outcome: "wait_timeout",
      waitMs: maxWaitMs,
      attempts: 3,
    };
    try {
      const result = await runScopedQuery(environment, QUERY);

      expect((result as { error: string }).error).toContain(
        `this project's query slots stayed busy for ${shown}. It was not checked`
      );
    } finally {
      env.QUERY_MCP_CONCURRENCY_MAX_WAIT_MS = before;
    }
  });

  // Catches: wait passed although the env turned it off.
  it.each([
    ["QUERY_MCP_CONCURRENCY_MAX_WAIT_MS", 0],
    ["QUERY_MCP_CONCURRENCY_MAX_WAITERS", 0],
  ] as const)("%s = 0 keeps today's behaviour", async (name, value) => {
    const before = env[name];
    env[name] = value;
    limiter.calls = [];
    try {
      const result = await runScopedQuery(environment, QUERY);

      expect(result).toEqual({
        ok: false,
        kind: "concurrency_limit",
        error:
          "You've exceeded your query concurrency of 3 for this project. Please try again later.",
        concurrencyLane: "mcp",
      });
      expect(limiter.calls).toEqual([]);
    } finally {
      env[name] = before;
    }
  });

  // Catches: the mcp lane used although its limit is 0, with or without waiting.
  it.each([
    [3, 5_000, "acquireWithin", "mcp:project_kind", 3, TIMEOUT_TEXT],
    [0, 5_000, "acquireWithin", "project_kind", 10, TIMEOUT_TEXT],
    [
      0,
      0,
      "acquire",
      "project_kind",
      10,
      "You've exceeded your query concurrency of 10 for this project. Please try again later.",
    ],
  ] as const)(
    "QUERY_MCP_CONCURRENCY_LIMIT %i with a %ims wait calls %s on %s",
    async (limit, maxWaitMs, method, key, keyLimit, error) => {
      const before = {
        limit: env.QUERY_MCP_CONCURRENCY_LIMIT,
        wait: env.QUERY_MCP_CONCURRENCY_MAX_WAIT_MS,
      };
      env.QUERY_MCP_CONCURRENCY_LIMIT = limit;
      env.QUERY_MCP_CONCURRENCY_MAX_WAIT_MS = maxWaitMs;
      limiter.calls = [];
      limiter.acquireCalls = [];
      limiter.within = {
        success: false,
        reason: "key_limit",
        outcome: "wait_timeout",
        waitMs: 5_000,
        attempts: 3,
      };
      try {
        const result = await runScopedQuery(environment, QUERY);

        const calls = method === "acquire" ? limiter.acquireCalls : limiter.calls;
        expect(calls).toEqual([expect.objectContaining({ key, keyLimit })]);
        expect((result as { error: string }).error).toBe(error);
      } finally {
        env.QUERY_MCP_CONCURRENCY_LIMIT = before.limit;
        env.QUERY_MCP_CONCURRENCY_MAX_WAIT_MS = before.wait;
      }
    }
  );
});
