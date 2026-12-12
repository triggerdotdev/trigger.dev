import { ClickHouse } from "@internal/clickhouse";
import { clickhouseTest } from "@internal/testcontainers";
import { describe, expect, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

const holder = vi.hoisted(() => {
  Object.assign(process.env, {
    DATABASE_URL: "postgresql://unused:unused@localhost:5432/unused",
    DIRECT_URL: "postgresql://unused:unused@localhost:5432/unused",
    MAGIC_LINK_SECRET: "magic-link-secret-for-tests",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
    DEPLOY_REGISTRY_HOST: "registry.test",
    V4_DEPLOY_REGISTRY_HOST: "registry.test",
    CLICKHOUSE_URL: "http://localhost:8123",
  });
  return { ch: undefined as unknown, reject: false };
});

vi.mock("~/db.server", () => {
  const client = {
    project: { findMany: async () => [] },
    runtimeEnvironment: { findMany: async () => [] },
    customerQuery: { findFirst: async () => null, create: async () => ({ id: "cq_1" }) },
  };
  return { prisma: client, $replica: client };
});
vi.mock("~/services/queryFieldMappings.server", () => ({
  queryFieldMappings: async () => ({ fieldMappings: { project: {}, environment: {} } }),
}));
vi.mock("~/services/clickhouse/clickhouseFactoryInstance.server", () => ({
  clickhouseFactory: { getClickhouseForOrganization: async () => holder.ch },
}));
vi.mock("~/services/platform.v3.server", () => ({ getLimit: async () => 30 }));
vi.mock("~/services/queryConcurrencyLimiter.server", () => ({
  queryConcurrencyLimiter: {
    acquire: async () =>
      holder.reject ? { success: false, reason: "key_limit" } : { success: true },
    acquireWithin: async () =>
      holder.reject
        ? {
            success: false,
            reason: "key_limit",
            outcome: "wait_timeout",
            waitMs: 5_000,
            attempts: 3,
          }
        : { success: true, outcome: "immediate", waitMs: 0, attempts: 1 },
    release: async () => {},
  },
  DEFAULT_ORG_CONCURRENCY_LIMIT: 10,
  GLOBAL_CONCURRENCY_LIMIT: 100,
}));

import { env } from "~/env.server";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { runScopedQuery } from "~/mcp/tools/query.server";

const TENANT = { org: "org_mcp_qkind", project: "project_mcp_qkind", env: "env_mcp_qkind" };
const environment = {
  id: TENANT.env,
  organizationId: TENANT.org,
  projectId: TENANT.project,
} as AuthenticatedEnvironment;

describe("runScopedQuery error kind", () => {
  clickhouseTest(
    "reports a fixed kind for each way a query can fail",
    async ({ clickhouseContainer }) => {
      holder.ch = new ClickHouse({
        url: clickhouseContainer.getConnectionUrl(),
        name: "mcp-qkind",
      });
      const ch = holder.ch as ClickHouse;
      const now = Date.now();
      const [insertError] = await ch.writer.insertUnsafe<Record<string, unknown>>({
        name: "seed-run",
        table: "trigger_dev.task_runs_v2",
        settings: { async_insert: 0, enable_json_type: 1, type_json_skip_duplicated_paths: 1 },
      })([
        {
          environment_id: TENANT.env,
          organization_id: TENANT.org,
          project_id: TENANT.project,
          run_id: "run_qkind",
          friendly_id: "run_fqkind",
          created_at: now,
          updated_at: now,
          status: "COMPLETED_SUCCESSFULLY",
          environment_type: "PRODUCTION",
          attempt: 1,
          engine: "V2",
          task_identifier: "task",
          queue: "q",
          tags: [],
          task_version: "20240101.1",
          _version: "1",
        },
      ]);
      expect(insertError).toBeNull();
      const run = (query: string) =>
        runScopedQuery(environment, { query, scope: "environment", period: "7d" });
      const kindOf = async (query: string) => {
        const result = await run(query);
        return result.ok ? "ok" : result.kind;
      };
      const valid = "SELECT run_id FROM runs";

      holder.reject = true;
      const rejected = await kindOf(valid);
      holder.reject = false;

      const memory = env.QUERY_CLICKHOUSE_MAX_MEMORY_USAGE;
      env.QUERY_CLICKHOUSE_MAX_MEMORY_USAGE = 1;
      let limited;
      try {
        limited = await kindOf(valid);
      } finally {
        env.QUERY_CLICKHOUSE_MAX_MEMORY_USAGE = memory;
      }

      const reachable = holder.ch;
      holder.ch = new ClickHouse({ url: "http://127.0.0.1:1", name: "mcp-qkind-down" });
      let unreachable;
      try {
        unreachable = await kindOf(valid);
      } finally {
        holder.ch = reachable;
      }

      expect({
        rejected,
        limited,
        unreachable,
        clickhouseRejected: await kindOf("SELECT toInt64(task_identifier) AS n FROM runs"),
        compileRejected: await kindOf("SELECT no_such_column FROM runs"),
      }).toEqual({
        rejected: "concurrency_limit",
        limited: "execution_failed",
        unreachable: "execution_failed",
        clickhouseRejected: "invalid_query",
        compileRejected: "invalid_query",
      });
    }
  );
});
