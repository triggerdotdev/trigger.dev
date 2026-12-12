import { ClickHouse } from "@internal/clickhouse";
import { clickhouseTest } from "@internal/testcontainers";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type * as querySchemasModule from "~/v3/querySchemas";
import type { detectQueryTables } from "~/v3/detectQueryTables";

vi.setConfig({ testTimeout: 60_000 });

const holder = vi.hoisted(() => ({
  ch: undefined as unknown,
  detected: undefined as (() => string[]) | undefined,
  clientTypes: [] as string[],
}));

vi.mock("~/v3/detectQueryTables", async (importOriginal) => {
  const actual = await importOriginal<{ detectQueryTables: typeof detectQueryTables }>();
  return {
    detectQueryTables: (...args: Parameters<typeof detectQueryTables>) =>
      holder.detected ? holder.detected() : actual.detectQueryTables(...args),
  };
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
vi.mock("~/env.server", () => ({
  env: {
    QUERY_CLICKHOUSE_MAX_EXECUTION_TIME: 30,
    QUERY_CLICKHOUSE_MAX_MEMORY_USAGE: 1_000_000_000,
    QUERY_CLICKHOUSE_MAX_AST_ELEMENTS: 50000,
    QUERY_CLICKHOUSE_MAX_EXPANDED_AST_ELEMENTS: 500000,
    QUERY_CLICKHOUSE_MAX_BYTES_BEFORE_EXTERNAL_GROUP_BY: 1_000_000_000,
    QUERY_CLICKHOUSE_MAX_RETURNED_ROWS: 1000,
  },
}));
vi.mock("~/services/clickhouse/clickhouseFactoryInstance.server", () => ({
  clickhouseFactory: {
    getClickhouseForOrganization: async (_organizationId: string, clientType: string) => {
      holder.clientTypes.push(clientType);
      return holder.ch;
    },
  },
}));
vi.mock("~/services/platform.v3.server", () => ({ getLimit: async () => 30 }));
vi.mock("~/services/queryConcurrencyLimiter.server", () => ({
  queryConcurrencyLimiter: {
    acquire: async () => ({ success: true }),
    release: async () => {},
  },
  DEFAULT_ORG_CONCURRENCY_LIMIT: 10,
  GLOBAL_CONCURRENCY_LIMIT: 100,
}));
vi.mock("~/services/logger.server", () => ({
  logger: { debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import { executeQuery } from "~/services/queryService.server";

const T = { org: "org_period", project: "project_period", env: "env_period" };
const DAY = 24 * 60 * 60 * 1000;

function chDate(ms: number) {
  return new Date(Math.floor(ms / 1000) * 1000)
    .toISOString()
    .replace("T", " ")
    .replace(".000Z", "");
}

function run(runId: string, createdAt: number, tenant = T) {
  return {
    environment_id: tenant.env,
    organization_id: tenant.org,
    project_id: tenant.project,
    run_id: `${runId}_internal`,
    friendly_id: runId,
    created_at: createdAt,
    updated_at: createdAt,
    status: "COMPLETED_SUCCESSFULLY",
    environment_type: "DEVELOPMENT",
    attempt: 1,
    engine: "V2",
    task_identifier: "task-a",
    queue: "q",
    schedule_id: "",
    batch_id: "",
    tags: [],
    task_version: "20240101.1",
    sdk_version: "",
    cli_version: "",
    machine_preset: "",
    root_run_id: "",
    parent_run_id: "",
    span_id: "",
    trace_id: "",
    idempotency_key: "",
    expiration_ttl: "",
    _version: "1",
  };
}

// Rows inside the 30-day plan limit and 45 days old in each of the three tables, plus
// a recent llm_metrics row on the old run and a recent run in another org.
async function seed(url: string) {
  const ch = new ClickHouse({ url, name: "qs-period" });
  holder.ch = ch;
  const now = Date.now();
  const old = now - 45 * DAY;

  const [runsError] = await ch.writer.insertUnsafe<ReturnType<typeof run>>({
    name: "seed-runs",
    table: "trigger_dev.task_runs_v2",
    settings: { async_insert: 0, enable_json_type: 1, type_json_skip_duplicated_paths: 1 },
  })([
    run("run_recent", now - 60_000),
    run("run_old", old),
    run("run_other_org", now - 60_000, {
      org: "org_other",
      project: "project_other",
      env: "env_other",
    }),
  ]);
  expect(runsError).toBeNull();

  const [llmError] = await ch.writer.insertUnsafe<Record<string, unknown>>({
    name: "seed-llm-metrics",
    table: "trigger_dev.llm_metrics_v1",
    settings: { async_insert: 0 },
  })(
    [
      { span_id: "recent", run_id: "run_recent", start_time: chDate(now - 60_000) },
      { span_id: "old", run_id: "run_recent", start_time: chDate(old) },
      { span_id: "on_old_run", run_id: "run_old", start_time: chDate(now - 60_000) },
    ].map((r) => ({
      organization_id: T.org,
      project_id: T.project,
      environment_id: T.env,
      task_identifier: "task-a",
      ...r,
    }))
  );
  expect(llmError).toBeNull();

  const [metricsError] = await ch.writer.insertUnsafe<Record<string, unknown>>({
    name: "seed-metrics",
    table: "trigger_dev.metrics_v1",
    settings: { async_insert: 0 },
  })(
    [
      { metric_name: "recent", bucket_start: chDate(now - 60_000) },
      { metric_name: "old", bucket_start: chDate(old) },
    ].map((r) => ({
      organization_id: T.org,
      project_id: T.project,
      environment_id: T.env,
      metric_subject: "s",
      value: 1,
      ...r,
    }))
  );
  expect(metricsError).toBeNull();
}

async function seedTenDaysAgo() {
  const ch = holder.ch as ClickHouse;
  const at = Date.now() - 10 * DAY;
  const tenant = { organization_id: T.org, project_id: T.project, environment_id: T.env };
  const inserts = [
    ch.writer.insertUnsafe<ReturnType<typeof run>>({
      name: "seed-runs-10d",
      table: "trigger_dev.task_runs_v2",
      settings: { async_insert: 0, enable_json_type: 1, type_json_skip_duplicated_paths: 1 },
    })([run("run_10d", at)]),
    ch.writer.insertUnsafe<Record<string, unknown>>({
      name: "seed-llm-metrics-10d",
      table: "trigger_dev.llm_metrics_v1",
      settings: { async_insert: 0 },
    })([{ ...tenant, span_id: "10d", run_id: "run_10d", start_time: chDate(at) }]),
    ch.writer.insertUnsafe<Record<string, unknown>>({
      name: "seed-metrics-10d",
      table: "trigger_dev.metrics_v1",
      settings: { async_insert: 0 },
    })([
      { ...tenant, metric_name: "10d", metric_subject: "s", value: 1, bucket_start: chDate(at) },
    ]),
  ];
  for (const [error] of await Promise.all(inserts)) expect(error).toBeNull();
}

// llm_models rows only these direct inserts can match (MV rows have an empty gen_ai_system),
// and error occurrences inside and outside the plan limit.
async function seedModelsAndErrors() {
  const ch = holder.ch as ClickHouse;
  const now = Date.now();
  const old = now - 45 * DAY;
  const [modelsError] = await ch.writer.insertUnsafe<Record<string, unknown>>({
    name: "seed-llm-models",
    table: "trigger_dev.llm_model_aggregates_v1",
    settings: { async_insert: 0 },
  })(
    [
      { response_model: "recent", minute: chDate(now - 60_000) },
      { response_model: "task-a", minute: chDate(now - 60_000) },
      { response_model: "old_model", minute: chDate(old) },
    ].map((r) => ({ ...r, gen_ai_system: "direct", call_count: 1 }))
  );
  expect(modelsError).toBeNull();

  const [occurrencesError] = await ch.writer.insertUnsafe<Record<string, unknown>>({
    name: "seed-error-occurrences",
    table: "trigger_dev.error_occurrences_v1",
    settings: { async_insert: 0 },
  })(
    [
      { error_fingerprint: "fp_recent", minute: chDate(now - 60_000) },
      { error_fingerprint: "fp_old", minute: chDate(old) },
    ].map((r) => ({
      organization_id: T.org,
      project_id: T.project,
      environment_id: T.env,
      task_identifier: "task-a",
      task_version: "20240101.1",
      error_type: "Error",
      error_message: "boom",
      stack_trace: "",
      count: 1,
      ...r,
    }))
  );
  expect(occurrencesError).toBeNull();
}

async function rows(query: string, period = "90d") {
  const result = await executeQuery({
    name: "period-limit",
    consumer: "dashboard_query",
    query,
    schema: z.record(z.string(), z.any()),
    scope: "environment",
    organizationId: T.org,
    projectId: T.project,
    environmentId: T.env,
    period,
  });
  if (!result.success) throw result.error;
  return result.result.rows.map((r) => Object.values(r).map(String).join("|"));
}

describe("query service period limit", () => {
  clickhouseTest(
    "clamps each queried table on its own time column, whatever the query text says",
    async ({ clickhouseContainer }) => {
      await seed(clickhouseContainer.getConnectionUrl());

      const cases: Array<[string, string, string[]]> = [
        [
          "llm_metrics with alias and literal",
          `SELECT span_id, start_time AS triggered_at FROM llm_metrics WHERE 'FROM runs' != '' ORDER BY span_id`,
          ["on_old_run", "recent"],
        ],
        [
          "metrics with alias and literal",
          `SELECT metric_name, bucket_start AS triggered_at FROM metrics WHERE 'FROM runs' != '' ORDER BY metric_name`,
          ["recent"],
        ],
        [
          "comment naming another table",
          `SELECT span_id, start_time AS triggered_at FROM llm_metrics -- FROM runs\nORDER BY span_id`,
          ["on_old_run", "recent"],
        ],
        [
          "CTE",
          `WITH (SELECT count() FROM llm_metrics WHERE span_id = 'old') AS n SELECT run_id FROM runs WHERE n = 0 ORDER BY run_id`,
          ["run_recent"],
        ],
        [
          "IN subquery",
          `SELECT run_id FROM runs WHERE run_id IN (SELECT run_id FROM llm_metrics WHERE span_id = 'old')`,
          [],
        ],
        [
          "join, old row in the first table",
          `SELECT r.run_id FROM runs r JOIN llm_metrics l ON r.run_id = l.run_id WHERE l.span_id = 'on_old_run'`,
          [],
        ],
        [
          "join, old row in the second table",
          `SELECT l.span_id FROM runs r JOIN llm_metrics l ON r.run_id = l.run_id WHERE r.run_id = 'run_recent' ORDER BY l.span_id`,
          ["recent"],
        ],
        [
          "global table CTE with a tenant table",
          `WITH m AS (SELECT response_model FROM llm_models) SELECT run_id FROM runs ORDER BY run_id`,
          ["run_recent"],
        ],
      ];
      for (const [label, query, expected] of cases) {
        expect(
          (await rows(query)).map((r) => r.split("|")[0]),
          label
        ).toEqual(expected);
      }
    }
  );

  clickhouseTest(
    "limits every table when table detection fails or is wrong",
    async ({ clickhouseContainer }) => {
      await seed(clickhouseContainer.getConnectionUrl());
      await seedModelsAndErrors();
      const detections: Array<[string, () => string[]]> = [
        [
          "throws",
          () => {
            throw new Error("detection failed");
          },
        ],
        ["empty", () => []],
        ["wrong table", () => ["runs"]],
      ];
      try {
        for (const [label, detected] of detections) {
          holder.detected = detected;
          const result = await rows(`SELECT span_id FROM llm_metrics ORDER BY span_id`);
          expect(
            result.map((r) => r.split("|")[0]),
            label
          ).toEqual(["on_old_run", "recent"]);
          expect(
            await rows(
              `SELECT response_model FROM llm_models WHERE gen_ai_system = 'direct' ORDER BY response_model`
            ),
            `${label}, llm_models`
          ).toEqual(["recent", "task-a"]);
        }
      } finally {
        holder.detected = undefined;
      }
    }
  );

  clickhouseTest(
    "plain queries keep the plan limit and the requested period",
    async ({ clickhouseContainer }) => {
      await seed(clickhouseContainer.getConnectionUrl());
      await seedTenDaysAgo();

      const cases: Array<[string, string, string[]]> = [
        [`SELECT run_id FROM runs ORDER BY run_id`, "90d", ["run_10d", "run_recent"]],
        [`SELECT run_id FROM runs ORDER BY run_id`, "7d", ["run_recent"]],
        [`SELECT metric_name FROM metrics ORDER BY metric_name`, "90d", ["10d", "recent"]],
        [`SELECT metric_name FROM metrics ORDER BY metric_name`, "7d", ["recent"]],
        [
          `SELECT span_id FROM llm_metrics ORDER BY span_id`,
          "90d",
          ["10d", "on_old_run", "recent"],
        ],
        [`SELECT span_id FROM llm_metrics ORDER BY span_id`, "7d", ["on_old_run", "recent"]],
        [
          `SELECT 'summary' AS id UNION ALL SELECT run_id AS id FROM runs`,
          "7d",
          ["run_recent", "summary"],
        ],
        [`SELECT 1 AS one`, "7d", ["1"]],
      ];
      for (const [query, period, expected] of cases) {
        expect((await rows(query, period)).sort(), `${query} (${period})`).toEqual(expected);
      }
    }
  );

  clickhouseTest(
    "limits each tenant table everywhere and a global table only as the FROM table",
    async ({ clickhouseContainer }) => {
      await seed(clickhouseContainer.getConnectionUrl());
      await seedModelsAndErrors();

      const cases: Array<[string, string, string[]]> = [
        [
          "llm_metrics LEFT JOIN llm_models keeps unmatched calls",
          `SELECT l.span_id, m.response_model FROM llm_metrics l LEFT JOIN llm_models m ON l.span_id = m.response_model ORDER BY l.span_id`,
          ["on_old_run|", "recent|recent"],
        ],
        [
          "error_occurrences alone",
          `SELECT error_fingerprint FROM error_occurrences ORDER BY error_fingerprint`,
          ["fp_recent"],
        ],
        [
          "error_occurrences joined to llm_models",
          `SELECT e.error_fingerprint FROM error_occurrences e JOIN llm_models m ON e.task_identifier = m.response_model ORDER BY e.error_fingerprint`,
          ["fp_recent"],
        ],
        [
          "llm_models as the FROM table",
          `SELECT response_model FROM llm_models WHERE gen_ai_system = 'direct' ORDER BY response_model`,
          ["recent", "task-a"],
        ],
        [
          "UNION ALL with the old row in the second branch",
          `SELECT span_id FROM llm_metrics WHERE span_id = 'recent' UNION ALL SELECT span_id FROM llm_metrics WHERE span_id = 'old'`,
          ["recent"],
        ],
      ];
      for (const [label, query, expected] of cases) {
        expect((await rows(query)).sort(), label).toEqual(expected);
      }
    }
  );

  clickhouseTest(
    "routes subquery-only reads to the queue warehouse only when every table lives there",
    async ({ clickhouseContainer }) => {
      await seed(clickhouseContainer.getConnectionUrl());
      const cases: Array<[string, string]> = [
        [`SELECT (SELECT count() FROM concurrency_metrics) AS n`, "queueMetrics"],
        [
          `SELECT (SELECT count() FROM concurrency_metrics) AS q, (SELECT count() FROM runs) AS r`,
          "query",
        ],
      ];
      for (const [query, clientType] of cases) {
        holder.clientTypes = [];
        await rows(query);
        expect(holder.clientTypes, query).toEqual([clientType]);
      }
    }
  );

  it("refuses to load with a tenant table that has no time column", async () => {
    vi.resetModules();
    vi.doMock("~/v3/querySchemas", async (importOriginal) => {
      const actual = await importOriginal<typeof querySchemasModule>();
      return {
        ...actual,
        querySchemas: [
          ...actual.querySchemas,
          {
            name: "untimed",
            clickhouseName: "trigger_dev.untimed",
            columns: {},
            tenantColumns: { organizationId: "organization_id" },
          },
        ],
      };
    });
    try {
      await expect(import("~/services/queryService.server")).rejects.toThrow("'untimed'");
    } finally {
      vi.doUnmock("~/v3/querySchemas");
      vi.resetModules();
    }
  });
});
