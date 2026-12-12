import { clickhouseTest } from "@internal/testcontainers";
import type { MockInstance } from "vitest";
import { z } from "zod";
import { ClickhouseClient } from "./client/client.js";
import { executeTSQL, createTSQLExecutor, type TableSchema } from "./client/tsql.js";
import { isClickhouseResourceLimitError } from "./client/errors.js";
import { insertTaskRuns } from "./taskRuns.js";
import { insertMetrics } from "./metrics.js";
import { column } from "@internal/tsql";

/**
 * Schema definition for task_runs table used in TSQL tests
 */
const taskRunsSchema: TableSchema = {
  name: "task_runs",
  clickhouseName: "trigger_dev.task_runs_v2",
  columns: {
    run_id: { name: "run_id", ...column("String") },
    friendly_id: { name: "friendly_id", ...column("String") },
    status: { name: "status", ...column("String") },
    task_identifier: { name: "task_identifier", ...column("String") },
    queue: { name: "queue", ...column("String") },
    environment_id: { name: "environment_id", ...column("String") },
    environment_type: { name: "environment_type", ...column("String") },
    organization_id: { name: "organization_id", ...column("String") },
    project_id: { name: "project_id", ...column("String") },
    created_at: { name: "created_at", ...column("DateTime") },
    updated_at: { name: "updated_at", ...column("DateTime") },
    is_test: { name: "is_test", ...column("Bool") },
    tags: { name: "tags", ...column("Array(String)") },
  },
  tenantColumns: {
    organizationId: "organization_id",
    projectId: "project_id",
    environmentId: "environment_id",
  },
};

const defaultTaskRun = {
  environment_id: "env_tenant1",
  environment_type: "DEVELOPMENT",
  organization_id: "org_tenant1",
  project_id: "proj_tenant1",
  run_id: `run_${Math.random().toString(36).slice(2)}`,
  friendly_id: `friendly_${Math.random().toString(36).slice(2)}`,
  attempt: 1,
  engine: "V2",
  status: "PENDING",
  task_identifier: "my-task",
  queue: "my-queue",
  schedule_id: "",
  batch_id: "",
  created_at: Date.now(),
  updated_at: Date.now(),
  started_at: null as number | null,
  completed_at: null as number | null,
  tags: [] as string[],
  output: null,
  error: null,
  usage_duration_ms: 0,
  cost_in_cents: 0,
  base_cost_in_cents: 0,
  task_version: "",
  sdk_version: "",
  cli_version: "",
  machine_preset: "",
  is_test: false,
  span_id: "",
  trace_id: "",
  idempotency_key: "",
  expiration_ttl: "",
  root_run_id: "",
  parent_run_id: "",
  depth: 0,
  concurrency_key: "",
  bulk_action_group_ids: [] as string[],
  _version: "1",
};

/**
 * Helper to create test task run data
 */
function createTaskRun(overrides: Partial<typeof defaultTaskRun> = {}) {
  return {
    ...defaultTaskRun,
    ...overrides,
  };
}

describe("TSQL Integration Tests", () => {
  clickhouseTest("should execute a simple SELECT query", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });

    const insert = insertTaskRuns(client, { async_insert: 0 });

    // Insert test data
    const [insertError] = await insert([
      createTaskRun({ run_id: "run_test1", status: "COMPLETED_SUCCESSFULLY" }),
      createTaskRun({ run_id: "run_test2", status: "PENDING" }),
      createTaskRun({ run_id: "run_test3", status: "COMPLETED_SUCCESSFULLY" }),
    ]);
    expect(insertError).toBeNull();

    // Execute TSQL query
    const [error, result] = await executeTSQL(client, {
      name: "test-simple-select",
      query: "SELECT run_id, status FROM task_runs",
      schema: z.object({ run_id: z.string(), status: z.string() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant1" },
        project_id: { op: "eq", value: "proj_tenant1" },
        environment_id: { op: "eq", value: "env_tenant1" },
      },
      tableSchema: [taskRunsSchema],
    });

    expect(error).toBeNull();
    expect(result?.rows).toHaveLength(3);
    expect(result?.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ run_id: "run_test1", status: "COMPLETED_SUCCESSFULLY" }),
        expect.objectContaining({ run_id: "run_test2", status: "PENDING" }),
        expect.objectContaining({ run_id: "run_test3", status: "COMPLETED_SUCCESSFULLY" }),
      ])
    );
    // Verify stats are returned
    expect(result?.stats).toBeDefined();
    expect(result?.stats.read_rows).toBeDefined();
    expect(result?.stats.elapsed_ns).toBeDefined();
  });

  clickhouseTest(
    "should compare a tuple with a tuple of values",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      await insertTaskRuns(client, { async_insert: 0 })([
        createTaskRun({ run_id: "run_first", task_identifier: "demo-task", attempt: 1 }),
        createTaskRun({ run_id: "run_second", task_identifier: "demo-task", attempt: 2 }),
      ]);

      const schema: TableSchema = {
        ...taskRunsSchema,
        columns: { ...taskRunsSchema.columns, attempt: { name: "attempt", ...column("UInt8") } },
      };
      const runIds = async (where: string) => {
        const [error, result] = await executeTSQL(client, {
          name: "test-tuple-in",
          query: `SELECT run_id FROM task_runs WHERE ${where} ORDER BY run_id`,
          schema: z.object({ run_id: z.string() }),
          enforcedWhereClause: {
            organization_id: { op: "eq", value: "org_tenant1" },
            project_id: { op: "eq", value: "proj_tenant1" },
            environment_id: { op: "eq", value: "env_tenant1" },
          },
          tableSchema: [schema],
        });
        expect(error).toBeNull();
        return result?.rows.map((r) => r.run_id);
      };

      const ours = "AND run_id IN ('run_first', 'run_second')";
      for (const key of ["(task_identifier, attempt)", "tuple(task_identifier, attempt)"]) {
        expect(await runIds(`${key} IN ('demo-task', 1) ${ours}`)).toEqual(["run_first"]);
        expect(await runIds(`${key} NOT IN ('demo-task', 1) ${ours}`)).toEqual(["run_second"]);
      }
      expect(
        await runIds(`(run_id, task_identifier) IN ('run_second', 'demo-task') ${ours}`)
      ).toEqual(["run_second"]);
      expect(
        await runIds(`(run_id, task_identifier) IN ('run_first', lower('DEMO-TASK')) ${ours}`)
      ).toEqual(["run_first"]);
    }
  );

  clickhouseTest("should filter with WHERE clause", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });

    const insert = insertTaskRuns(client, { async_insert: 0 });

    await insert([
      createTaskRun({ run_id: "run_filter1", status: "COMPLETED_SUCCESSFULLY" }),
      createTaskRun({ run_id: "run_filter2", status: "PENDING" }),
      createTaskRun({ run_id: "run_filter3", status: "COMPLETED_SUCCESSFULLY" }),
    ]);

    const [error, result] = await executeTSQL(client, {
      name: "test-where-clause",
      query: "SELECT run_id, status FROM task_runs WHERE status = 'COMPLETED_SUCCESSFULLY'",
      schema: z.object({ run_id: z.string(), status: z.string() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant1" },
        project_id: { op: "eq", value: "proj_tenant1" },
        environment_id: { op: "eq", value: "env_tenant1" },
      },
      tableSchema: [taskRunsSchema],
    });

    expect(error).toBeNull();
    expect(result?.rows).toHaveLength(2);
    expect(result?.rows?.every((r) => r.status === "COMPLETED_SUCCESSFULLY")).toBe(true);
  });

  clickhouseTest("should enforce tenant isolation", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });

    const insert = insertTaskRuns(client, { async_insert: 0 });

    // Insert data for two different tenants
    await insert([
      createTaskRun({
        run_id: "run_tenant1_a",
        organization_id: "org_tenant1",
        project_id: "proj_tenant1",
        environment_id: "env_tenant1",
      }),
      createTaskRun({
        run_id: "run_tenant1_b",
        organization_id: "org_tenant1",
        project_id: "proj_tenant1",
        environment_id: "env_tenant1",
      }),
      createTaskRun({
        run_id: "run_tenant2_a",
        organization_id: "org_tenant2",
        project_id: "proj_tenant2",
        environment_id: "env_tenant2",
      }),
      createTaskRun({
        run_id: "run_tenant2_b",
        organization_id: "org_tenant2",
        project_id: "proj_tenant2",
        environment_id: "env_tenant2",
      }),
    ]);

    // Query as tenant1 - should only see tenant1's data
    const [error1, result1] = await executeTSQL(client, {
      name: "test-tenant-isolation-1",
      query: "SELECT run_id FROM task_runs",
      schema: z.object({ run_id: z.string() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant1" },
        project_id: { op: "eq", value: "proj_tenant1" },
        environment_id: { op: "eq", value: "env_tenant1" },
      },
      tableSchema: [taskRunsSchema],
    });

    expect(error1).toBeNull();
    expect(result1?.rows).toHaveLength(2);
    expect(result1?.rows?.map((r) => r.run_id).sort()).toEqual(["run_tenant1_a", "run_tenant1_b"]);

    // Query as tenant2 - should only see tenant2's data
    const [error2, result2] = await executeTSQL(client, {
      name: "test-tenant-isolation-2",
      query: "SELECT run_id FROM task_runs",
      schema: z.object({ run_id: z.string() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant2" },
        project_id: { op: "eq", value: "proj_tenant2" },
        environment_id: { op: "eq", value: "env_tenant2" },
      },
      tableSchema: [taskRunsSchema],
    });

    expect(error2).toBeNull();
    expect(result2?.rows).toHaveLength(2);
    expect(result2?.rows?.map((r) => r.run_id).sort()).toEqual(["run_tenant2_a", "run_tenant2_b"]);
  });

  clickhouseTest(
    "should not let an alias that reuses the table alias replace the tenant guard",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      await insert([
        createTaskRun({
          run_id: "run_tenant1_a",
          organization_id: "org_tenant1",
          project_id: "proj_tenant1",
          environment_id: "env_tenant1",
        }),
        createTaskRun({
          run_id: "run_tenant2_a",
          organization_id: "org_tenant2",
          project_id: "proj_tenant2",
          environment_id: "env_tenant2",
        }),
      ]);

      const enforcedWhereClause = {
        organization_id: { op: "eq" as const, value: "org_tenant1" },
        project_id: { op: "eq" as const, value: "proj_tenant1" },
        environment_id: { op: "eq" as const, value: "env_tenant1" },
      };
      const ownTenant = `JSONExtract('{"organization_id":"org_tenant1","project_id":"proj_tenant1","environment_id":"env_tenant1"}', 'Tuple(organization_id String, project_id String, environment_id String)')`;

      for (const query of [
        `SELECT run_id FROM task_runs AS r WHERE ${ownTenant} AS r IS NOT NULL`,
        `SELECT run_id, ${ownTenant} AS task_runs FROM task_runs`,
        `SELECT run_id FROM task_runs AS r ARRAY JOIN [${ownTenant}] AS r`,
        "SELECT run_id FROM task_runs ARRAY JOIN ['org_tenant1'] AS `task_runs.organization_id`",
      ]) {
        const [error, result] = await executeTSQL(client, {
          name: "test-alias-shadowing",
          query,
          schema: z.object({ run_id: z.string() }),
          enforcedWhereClause,
          tableSchema: [taskRunsSchema],
        });

        expect(error?.message).toMatch(/conflicts with the table alias/);
        expect(result).toBeNull();
      }

      const [countError, countResult] = await executeTSQL(client, {
        name: "test-alias-shadowing-count",
        query: "SELECT count() AS task_runs FROM task_runs",
        schema: z.object({ task_runs: z.coerce.number() }),
        enforcedWhereClause,
        tableSchema: [taskRunsSchema],
      });

      expect(countError).toBeNull();
      expect(countResult?.rows).toEqual([{ task_runs: 1 }]);
    }
  );

  clickhouseTest(
    "should not let a WITH alias replace a tenant guard in another scope",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      await insert([
        createTaskRun({
          run_id: "run_tenant1_a",
          organization_id: "org_tenant1",
          project_id: "proj_tenant1",
          environment_id: "env_tenant1",
        }),
        createTaskRun({
          run_id: "run_tenant2_a",
          organization_id: "org_tenant2",
          project_id: "proj_tenant2",
          environment_id: "env_tenant2",
        }),
      ]);

      const enforcedWhereClause = {
        organization_id: { op: "eq" as const, value: "org_tenant1" },
        project_id: { op: "eq" as const, value: "proj_tenant1" },
        environment_id: { op: "eq" as const, value: "env_tenant1" },
      };
      const ownTenant = `JSONExtract('{"organization_id":"org_tenant1","project_id":"proj_tenant1","environment_id":"env_tenant1"}', 'Tuple(organization_id String, project_id String, environment_id String)')`;

      // ClickHouse carries a WITH alias into every UNION branch, where it would replace the
      // branch's guards, so a WITH alias may not reuse a table alias anywhere in the query.
      for (const query of [
        `WITH ${ownTenant} AS r SELECT run_id FROM task_runs AS q UNION ALL SELECT run_id FROM task_runs AS r`,
        `WITH ${ownTenant} AS task_runs SELECT 'x' AS run_id UNION ALL SELECT run_id FROM task_runs`,
        `WITH ${ownTenant} AS r SELECT run_id FROM (SELECT run_id FROM task_runs AS r)`,
        `WITH ${ownTenant} AS task_runs SELECT run_id FROM (SELECT run_id FROM task_runs)`,
        `WITH (SELECT ${ownTenant}) AS task_runs SELECT run_id FROM task_runs AS q WHERE run_id IN (SELECT run_id FROM task_runs)`,
      ]) {
        const [error, result] = await executeTSQL(client, {
          name: "test-outer-with-shadowing",
          query,
          schema: z.object({ run_id: z.string() }),
          enforcedWhereClause,
          tableSchema: [taskRunsSchema],
        });

        expect(error?.message).toMatch(/conflicts with the table alias/);
        expect(result).toBeNull();
      }

      const [withError, withResult] = await executeTSQL(client, {
        name: "test-with-expression-alias",
        query: "WITH 1 AS x SELECT x",
        schema: z.object({ x: z.coerce.number() }),
        enforcedWhereClause,
        tableSchema: [taskRunsSchema],
      });

      expect(withError).toBeNull();
      expect(withResult?.rows).toEqual([{ x: 1 }]);

      const [tableError, tableResult] = await executeTSQL(client, {
        name: "test-with-expression-alias-and-table",
        query: "WITH 1 AS x SELECT run_id, x FROM task_runs WHERE x = 1",
        schema: z.object({ run_id: z.string(), x: z.coerce.number() }),
        enforcedWhereClause,
        tableSchema: [taskRunsSchema],
      });

      expect(tableError).toBeNull();
      expect(tableResult?.rows).toEqual([{ run_id: "run_tenant1_a", x: 1 }]);
    }
  );

  clickhouseTest(
    "should not allow cross-tenant access even with malicious WHERE",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      await insert([
        createTaskRun({
          run_id: "run_secret",
          organization_id: "org_victim",
          project_id: "proj_victim",
          environment_id: "env_victim",
          status: "SECRET_DATA",
        }),
        createTaskRun({
          run_id: "run_attacker",
          organization_id: "org_attacker",
          project_id: "proj_attacker",
          environment_id: "env_attacker",
        }),
      ]);

      // Attacker tries to access victim's data with OR 1=1
      const [error, result] = await executeTSQL(client, {
        name: "test-cross-tenant-attack",
        query: "SELECT run_id, status FROM task_runs WHERE status = 'COMPLETED' OR 1=1",
        schema: z.object({ run_id: z.string(), status: z.string() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_attacker" },
          project_id: { op: "eq", value: "proj_attacker" },
          environment_id: { op: "eq", value: "env_attacker" },
        },
        tableSchema: [taskRunsSchema],
      });

      expect(error).toBeNull();
      // Should only get attacker's own data, not victim's
      expect(result?.rows).toHaveLength(1);
      expect(result?.rows?.[0].run_id).toBe("run_attacker");
      expect(result?.rows?.find((r) => r.run_id === "run_secret")).toBeUndefined();
    }
  );

  clickhouseTest("should handle aggregations", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });

    const insert = insertTaskRuns(client, { async_insert: 0 });

    await insert([
      createTaskRun({ run_id: "run_agg1", status: "COMPLETED_SUCCESSFULLY" }),
      createTaskRun({ run_id: "run_agg2", status: "COMPLETED_SUCCESSFULLY" }),
      createTaskRun({ run_id: "run_agg3", status: "PENDING" }),
      createTaskRun({ run_id: "run_agg4", status: "FAILED" }),
    ]);

    const [error, result] = await executeTSQL(client, {
      name: "test-aggregation",
      query:
        "SELECT status, count(*) as cnt FROM task_runs GROUP BY status ORDER BY cnt DESC, status ASC",
      schema: z.object({ status: z.string(), cnt: z.coerce.number() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant1" },
        project_id: { op: "eq", value: "proj_tenant1" },
        environment_id: { op: "eq", value: "env_tenant1" },
      },
      tableSchema: [taskRunsSchema],
    });

    expect(error).toBeNull();
    expect(result?.rows).toHaveLength(3);
    expect(result?.rows?.[0]).toEqual({ status: "COMPLETED_SUCCESSFULLY", cnt: 2 });
    // The remaining rows have cnt=1, check they're both present
    expect(result?.rows).toEqual(
      expect.arrayContaining([
        { status: "PENDING", cnt: 1 },
        { status: "FAILED", cnt: 1 },
      ])
    );
  });

  clickhouseTest("should handle ORDER BY and LIMIT", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });

    const insert = insertTaskRuns(client, { async_insert: 0 });

    const now = Date.now();
    await insert([
      createTaskRun({ run_id: "run_order1", created_at: now - 3000 }),
      createTaskRun({ run_id: "run_order2", created_at: now - 1000 }),
      createTaskRun({ run_id: "run_order3", created_at: now - 2000 }),
    ]);

    const [error, result] = await executeTSQL(client, {
      name: "test-order-limit",
      query: "SELECT run_id FROM task_runs ORDER BY created_at DESC LIMIT 2",
      schema: z.object({ run_id: z.string() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant1" },
        project_id: { op: "eq", value: "proj_tenant1" },
        environment_id: { op: "eq", value: "env_tenant1" },
      },
      tableSchema: [taskRunsSchema],
    });

    expect(error).toBeNull();
    expect(result?.rows).toHaveLength(2);
    expect(result?.rows?.[0].run_id).toBe("run_order2"); // Most recent
    expect(result?.rows?.[1].run_id).toBe("run_order3"); // Second most recent
  });

  clickhouseTest("should reject unknown tables", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });

    const [error, result] = await executeTSQL(client, {
      name: "test-unknown-table",
      query: "SELECT * FROM unknown_table",
      schema: z.object({ id: z.string() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant1" },
        project_id: { op: "eq", value: "proj_tenant1" },
        environment_id: { op: "eq", value: "env_tenant1" },
      },
      tableSchema: [taskRunsSchema],
    });

    expect(error).not.toBeNull();
    expect(error?.message).toContain("unknown_table");
    expect(result).toBeNull();
  });

  clickhouseTest("should work with createTSQLExecutor", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });

    const insert = insertTaskRuns(client, { async_insert: 0 });

    await insert([
      createTaskRun({ run_id: "run_executor1", status: "COMPLETED_SUCCESSFULLY" }),
      createTaskRun({ run_id: "run_executor2", status: "PENDING" }),
    ]);

    // Create a reusable executor
    const tsql = createTSQLExecutor(client, [taskRunsSchema]);

    const [error, result] = await tsql.execute({
      name: "test-executor",
      query: "SELECT run_id, status FROM task_runs WHERE status = 'PENDING'",
      schema: z.object({ run_id: z.string(), status: z.string() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant1" },
        project_id: { op: "eq", value: "proj_tenant1" },
        environment_id: { op: "eq", value: "env_tenant1" },
      },
    });

    expect(error).toBeNull();
    expect(result?.rows).toHaveLength(1);
    expect(result?.rows?.[0]).toEqual({ run_id: "run_executor2", status: "PENDING" });
  });

  clickhouseTest("should handle string injection attempts", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });

    const insert = insertTaskRuns(client, { async_insert: 0 });

    await insert([
      createTaskRun({ run_id: "run_inject1", status: "NORMAL" }),
      createTaskRun({ run_id: "run_inject2", status: "DROP TABLE task_runs" }),
    ]);

    // Query with a "malicious" value that looks like SQL
    const [error, result] = await executeTSQL(client, {
      name: "test-injection",
      query: "SELECT run_id, status FROM task_runs WHERE status = 'DROP TABLE task_runs'",
      schema: z.object({ run_id: z.string(), status: z.string() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant1" },
        project_id: { op: "eq", value: "proj_tenant1" },
        environment_id: { op: "eq", value: "env_tenant1" },
      },
      tableSchema: [taskRunsSchema],
    });

    expect(error).toBeNull();
    // Should find the row with the literal string value, not execute SQL
    expect(result?.rows).toHaveLength(1);
    expect(result?.rows?.[0].status).toBe("DROP TABLE task_runs");
  });

  clickhouseTest("should handle IN queries", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });

    const insert = insertTaskRuns(client, { async_insert: 0 });

    await insert([
      createTaskRun({ run_id: "run_in1", status: "COMPLETED_SUCCESSFULLY" }),
      createTaskRun({ run_id: "run_in2", status: "PENDING" }),
      createTaskRun({ run_id: "run_in3", status: "FAILED" }),
      createTaskRun({ run_id: "run_in4", status: "CANCELLED" }),
    ]);

    const [error, result] = await executeTSQL(client, {
      name: "test-in-query",
      query:
        "SELECT run_id, status FROM task_runs WHERE status IN ('COMPLETED_SUCCESSFULLY', 'FAILED')",
      schema: z.object({ run_id: z.string(), status: z.string() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant1" },
        project_id: { op: "eq", value: "proj_tenant1" },
        environment_id: { op: "eq", value: "env_tenant1" },
      },
      tableSchema: [taskRunsSchema],
    });

    expect(error).toBeNull();
    expect(result?.rows).toHaveLength(2);
    expect(result?.rows?.map((r) => r.status).sort()).toEqual(["COMPLETED_SUCCESSFULLY", "FAILED"]);
  });

  clickhouseTest("should handle LIKE queries", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });

    const insert = insertTaskRuns(client, { async_insert: 0 });

    await insert([
      createTaskRun({ run_id: "run_like1", task_identifier: "email/send" }),
      createTaskRun({ run_id: "run_like2", task_identifier: "email/receive" }),
      createTaskRun({ run_id: "run_like3", task_identifier: "sms/send" }),
    ]);

    const [error, result] = await executeTSQL(client, {
      name: "test-like-query",
      query: "SELECT run_id, task_identifier FROM task_runs WHERE task_identifier LIKE 'email%'",
      schema: z.object({ run_id: z.string(), task_identifier: z.string() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant1" },
        project_id: { op: "eq", value: "proj_tenant1" },
        environment_id: { op: "eq", value: "env_tenant1" },
      },
      tableSchema: [taskRunsSchema],
    });

    expect(error).toBeNull();
    expect(result?.rows).toHaveLength(2);
    expect(result?.rows?.every((r) => r.task_identifier.startsWith("email"))).toBe(true);
  });
});

describe("TSQL Optional Tenant Filter Tests", () => {
  clickhouseTest(
    "should query across all projects when projectId is omitted",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      // Insert data across multiple projects in the same org
      await insert([
        createTaskRun({
          run_id: "run_proj1_a",
          organization_id: "org_multi",
          project_id: "proj_1",
          environment_id: "env_dev",
        }),
        createTaskRun({
          run_id: "run_proj1_b",
          organization_id: "org_multi",
          project_id: "proj_1",
          environment_id: "env_dev",
        }),
        createTaskRun({
          run_id: "run_proj2_a",
          organization_id: "org_multi",
          project_id: "proj_2",
          environment_id: "env_dev",
        }),
        createTaskRun({
          run_id: "run_proj3_a",
          organization_id: "org_multi",
          project_id: "proj_3",
          environment_id: "env_prod",
        }),
        // Different org - should not be returned
        createTaskRun({
          run_id: "run_other_org",
          organization_id: "org_other",
          project_id: "proj_other",
          environment_id: "env_other",
        }),
      ]);

      // Query across all projects (omit projectId and environmentId)
      const [error, result] = await executeTSQL(client, {
        name: "test-cross-project-query",
        query: "SELECT run_id FROM task_runs",
        schema: z.object({ run_id: z.string() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_multi" },
          // project_id and environment_id omitted - query across all
        },
        tableSchema: [taskRunsSchema],
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(4); // All runs from org_multi
      expect(result?.rows?.map((r) => r.run_id).sort()).toEqual([
        "run_proj1_a",
        "run_proj1_b",
        "run_proj2_a",
        "run_proj3_a",
      ]);
    }
  );

  clickhouseTest(
    "should query across all environments in a project when environmentId is omitted",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      // Insert data across multiple environments in the same project
      await insert([
        createTaskRun({
          run_id: "run_dev_1",
          organization_id: "org_envtest",
          project_id: "proj_envtest",
          environment_id: "env_development",
        }),
        createTaskRun({
          run_id: "run_staging_1",
          organization_id: "org_envtest",
          project_id: "proj_envtest",
          environment_id: "env_staging",
        }),
        createTaskRun({
          run_id: "run_prod_1",
          organization_id: "org_envtest",
          project_id: "proj_envtest",
          environment_id: "env_production",
        }),
        // Different project - should not be returned
        createTaskRun({
          run_id: "run_other_proj",
          organization_id: "org_envtest",
          project_id: "proj_other",
          environment_id: "env_development",
        }),
      ]);

      // Query across all environments (omit environmentId only)
      const [error, result] = await executeTSQL(client, {
        name: "test-cross-env-query",
        query: "SELECT run_id FROM task_runs",
        schema: z.object({ run_id: z.string() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_envtest" },
          project_id: { op: "eq", value: "proj_envtest" },
          // environment_id omitted - query across all environments
        },
        tableSchema: [taskRunsSchema],
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(3); // All runs from proj_envtest across all envs
      expect(result?.rows?.map((r) => r.run_id).sort()).toEqual([
        "run_dev_1",
        "run_prod_1",
        "run_staging_1",
      ]);
    }
  );

  clickhouseTest(
    "should still enforce org isolation when querying across projects",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      // Insert data for multiple orgs
      await insert([
        createTaskRun({
          run_id: "run_org1_a",
          organization_id: "org_isolation_1",
          project_id: "proj_a",
          environment_id: "env_a",
        }),
        createTaskRun({
          run_id: "run_org1_b",
          organization_id: "org_isolation_1",
          project_id: "proj_b",
          environment_id: "env_b",
        }),
        createTaskRun({
          run_id: "run_org2_a",
          organization_id: "org_isolation_2",
          project_id: "proj_c",
          environment_id: "env_c",
        }),
        createTaskRun({
          run_id: "run_org2_b",
          organization_id: "org_isolation_2",
          project_id: "proj_d",
          environment_id: "env_d",
        }),
      ]);

      // Query org1 across all projects - should NOT see org2's data
      const [error1, result1] = await executeTSQL(client, {
        name: "test-org-isolation-1",
        query: "SELECT run_id FROM task_runs",
        schema: z.object({ run_id: z.string() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_isolation_1" },
          // project_id and environment_id omitted
        },
        tableSchema: [taskRunsSchema],
      });

      expect(error1).toBeNull();
      expect(result1?.rows).toHaveLength(2);
      expect(result1?.rows?.map((r) => r.run_id).sort()).toEqual(["run_org1_a", "run_org1_b"]);

      // Query org2 across all projects - should NOT see org1's data
      const [error2, result2] = await executeTSQL(client, {
        name: "test-org-isolation-2",
        query: "SELECT run_id FROM task_runs",
        schema: z.object({ run_id: z.string() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_isolation_2" },
          // project_id and environment_id omitted
        },
        tableSchema: [taskRunsSchema],
      });

      expect(error2).toBeNull();
      expect(result2?.rows).toHaveLength(2);
      expect(result2?.rows?.map((r) => r.run_id).sort()).toEqual(["run_org2_a", "run_org2_b"]);
    }
  );

  clickhouseTest(
    "should prevent OR clause bypass with org-only filter",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      await insert([
        createTaskRun({
          run_id: "run_victim",
          organization_id: "org_victim",
          project_id: "proj_victim",
          environment_id: "env_victim",
          status: "SECRET",
        }),
        createTaskRun({
          run_id: "run_attacker",
          organization_id: "org_attacker",
          project_id: "proj_attacker",
          environment_id: "env_attacker",
          status: "PUBLIC",
        }),
      ]);

      // Attacker tries to use OR 1=1 to bypass org filter
      const [error, result] = await executeTSQL(client, {
        name: "test-or-bypass-attempt",
        query: "SELECT run_id, status FROM task_runs WHERE status = 'COMPLETED' OR 1=1",
        schema: z.object({ run_id: z.string(), status: z.string() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_attacker" },
          // No project/env filter - but org filter should still protect
        },
        tableSchema: [taskRunsSchema],
      });

      expect(error).toBeNull();
      // Should only get attacker's data, not victim's
      expect(result?.rows).toHaveLength(1);
      expect(result?.rows?.[0].run_id).toBe("run_attacker");
      expect(result?.rows?.find((r) => r.run_id === "run_victim")).toBeUndefined();
    }
  );

  clickhouseTest(
    "should work with createTSQLExecutor and optional filters",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      await insert([
        createTaskRun({
          run_id: "run_exec_1",
          organization_id: "org_executor_test",
          project_id: "proj_1",
          environment_id: "env_1",
        }),
        createTaskRun({
          run_id: "run_exec_2",
          organization_id: "org_executor_test",
          project_id: "proj_2",
          environment_id: "env_2",
        }),
      ]);

      const tsql = createTSQLExecutor(client, [taskRunsSchema]);

      // Use executor with org-only filter
      const [error, result] = await tsql.execute({
        name: "test-executor-optional",
        query: "SELECT run_id FROM task_runs",
        schema: z.object({ run_id: z.string() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_executor_test" },
          // project_id and environment_id omitted
        },
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(2);
      expect(result?.rows?.map((r) => r.run_id).sort()).toEqual(["run_exec_1", "run_exec_2"]);
    }
  );
});

describe("TSQL Virtual Column Tests", () => {
  /**
   * Schema with virtual (computed) columns
   */
  const virtualColumnSchema: TableSchema = {
    name: "task_runs",
    clickhouseName: "trigger_dev.task_runs_v2",
    columns: {
      run_id: { name: "run_id", ...column("String") },
      friendly_id: { name: "friendly_id", ...column("String") },
      status: { name: "status", ...column("String") },
      task_identifier: { name: "task_identifier", ...column("String") },
      queue: { name: "queue", ...column("String") },
      environment_id: { name: "environment_id", ...column("String") },
      environment_type: { name: "environment_type", ...column("String") },
      organization_id: { name: "organization_id", ...column("String") },
      project_id: { name: "project_id", ...column("String") },
      created_at: { name: "created_at", ...column("DateTime") },
      updated_at: { name: "updated_at", ...column("DateTime") },
      started_at: { name: "started_at", ...column("Nullable(DateTime64)") },
      completed_at: { name: "completed_at", ...column("Nullable(DateTime64)") },
      usage_duration_ms: { name: "usage_duration_ms", ...column("UInt32") },
      is_test: { name: "is_test", ...column("Bool") },
      tags: { name: "tags", ...column("Array(String)") },
      // Virtual column: execution_duration computes milliseconds between started_at and completed_at
      execution_duration: {
        name: "execution_duration",
        ...column("Nullable(Int64)"),
        expression: "dateDiff('millisecond', started_at, completed_at)",
        description: "Time between started_at and completed_at in milliseconds",
      },
      // Virtual column: usage_duration_seconds converts ms to seconds
      usage_duration_seconds: {
        name: "usage_duration_seconds",
        ...column("Float64"),
        expression: "usage_duration_ms / 1000.0",
        description: "Usage duration in seconds",
      },
    },
    tenantColumns: {
      organizationId: "organization_id",
      projectId: "project_id",
      environmentId: "environment_id",
    },
  };

  clickhouseTest(
    "should select virtual column and compute correct value",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      const now = Date.now();
      const startedAt = now - 5000; // 5 seconds ago
      const completedAt = now;

      await insert([
        createTaskRun({
          run_id: "run_virtual_1",
          started_at: startedAt,
          completed_at: completedAt,
          usage_duration_ms: 3500,
        }),
      ]);

      const [error, result] = await executeTSQL(client, {
        name: "test-virtual-column-select",
        query: "SELECT run_id, execution_duration, usage_duration_seconds FROM task_runs",
        schema: z.object({
          run_id: z.string(),
          execution_duration: z.number().nullable(),
          usage_duration_seconds: z.number(),
        }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
          project_id: { op: "eq", value: "proj_tenant1" },
          environment_id: { op: "eq", value: "env_tenant1" },
        },
        tableSchema: [virtualColumnSchema],
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(1);
      // execution_duration should be approximately 5000ms (difference between started_at and completed_at)
      expect(result?.rows?.[0].execution_duration).toBeCloseTo(5000, -2); // within 100ms tolerance
      // usage_duration_seconds should be 3.5 (3500ms / 1000)
      expect(result?.rows?.[0].usage_duration_seconds).toBeCloseTo(3.5, 1);
    }
  );

  clickhouseTest(
    "should filter by virtual column in WHERE clause",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      const now = Date.now();

      await insert([
        createTaskRun({
          run_id: "run_short",
          started_at: now - 1000, // 1 second duration
          completed_at: now,
        }),
        createTaskRun({
          run_id: "run_long",
          started_at: now - 10000, // 10 second duration
          completed_at: now,
        }),
        createTaskRun({
          run_id: "run_very_long",
          started_at: now - 60000, // 60 second duration
          completed_at: now,
        }),
      ]);

      // Query runs with execution_duration > 5000ms (5 seconds)
      const [error, result] = await executeTSQL(client, {
        name: "test-virtual-column-where",
        query: "SELECT run_id FROM task_runs WHERE execution_duration > 5000",
        schema: z.object({ run_id: z.string() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
          project_id: { op: "eq", value: "proj_tenant1" },
          environment_id: { op: "eq", value: "env_tenant1" },
        },
        tableSchema: [virtualColumnSchema],
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(2);
      expect(result?.rows?.map((r) => r.run_id).sort()).toEqual(["run_long", "run_very_long"]);
    }
  );

  clickhouseTest("should order by virtual column", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });

    const insert = insertTaskRuns(client, { async_insert: 0 });

    const _now = Date.now();

    await insert([
      createTaskRun({
        run_id: "run_order_a",
        usage_duration_ms: 1000,
      }),
      createTaskRun({
        run_id: "run_order_b",
        usage_duration_ms: 3000,
      }),
      createTaskRun({
        run_id: "run_order_c",
        usage_duration_ms: 2000,
      }),
    ]);

    // Order by usage_duration_seconds descending (virtual column)
    const [error, result] = await executeTSQL(client, {
      name: "test-virtual-column-order",
      query:
        "SELECT run_id, usage_duration_seconds FROM task_runs ORDER BY usage_duration_seconds DESC",
      schema: z.object({
        run_id: z.string(),
        usage_duration_seconds: z.number(),
      }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant1" },
        project_id: { op: "eq", value: "proj_tenant1" },
        environment_id: { op: "eq", value: "env_tenant1" },
      },
      tableSchema: [virtualColumnSchema],
    });

    expect(error).toBeNull();
    expect(result?.rows).toHaveLength(3);
    // Should be ordered by usage_duration_seconds DESC: b (3), c (2), a (1)
    expect(result?.rows?.[0].run_id).toBe("run_order_b");
    expect(result?.rows?.[0].usage_duration_seconds).toBeCloseTo(3.0, 1);
    expect(result?.rows?.[1].run_id).toBe("run_order_c");
    expect(result?.rows?.[1].usage_duration_seconds).toBeCloseTo(2.0, 1);
    expect(result?.rows?.[2].run_id).toBe("run_order_a");
    expect(result?.rows?.[2].usage_duration_seconds).toBeCloseTo(1.0, 1);
  });

  clickhouseTest(
    "should use virtual column with explicit alias",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      await insert([
        createTaskRun({
          run_id: "run_alias_test",
          usage_duration_ms: 5000,
        }),
      ]);

      // Use virtual column with custom alias
      const [error, result] = await executeTSQL(client, {
        name: "test-virtual-column-alias",
        query: "SELECT run_id, usage_duration_seconds AS dur_sec FROM task_runs",
        schema: z.object({
          run_id: z.string(),
          dur_sec: z.number(),
        }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
          project_id: { op: "eq", value: "proj_tenant1" },
          environment_id: { op: "eq", value: "env_tenant1" },
        },
        tableSchema: [virtualColumnSchema],
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(1);
      expect(result?.rows?.[0].dur_sec).toBeCloseTo(5.0, 1);
    }
  );

  clickhouseTest(
    "should handle null values in virtual column expression",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      await insert([
        createTaskRun({
          run_id: "run_null_times",
          // started_at and completed_at will be null
        }),
      ]);

      const [error, result] = await executeTSQL(client, {
        name: "test-virtual-column-null",
        query: "SELECT run_id, execution_duration FROM task_runs",
        schema: z.object({
          run_id: z.string(),
          execution_duration: z.number().nullable(),
        }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
          project_id: { op: "eq", value: "proj_tenant1" },
          environment_id: { op: "eq", value: "env_tenant1" },
        },
        tableSchema: [virtualColumnSchema],
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(1);
      // execution_duration should be null when started_at or completed_at is null
      expect(result?.rows?.[0].execution_duration).toBeNull();
    }
  );

  /**
   * Schema with cost-based virtual columns that use division expressions
   * This mimics the real runsSchema where invocation_cost = base_cost_in_cents / 100.0
   */
  const costExpressionSchema: TableSchema = {
    name: "task_runs",
    clickhouseName: "trigger_dev.task_runs_v2",
    columns: {
      run_id: { name: "run_id", ...column("String") },
      friendly_id: { name: "friendly_id", ...column("String") },
      status: { name: "status", ...column("String") },
      task_identifier: { name: "task_identifier", ...column("String") },
      queue: { name: "queue", ...column("String") },
      environment_id: { name: "environment_id", ...column("String") },
      environment_type: { name: "environment_type", ...column("String") },
      organization_id: { name: "organization_id", ...column("String") },
      project_id: { name: "project_id", ...column("String") },
      created_at: { name: "created_at", ...column("DateTime") },
      updated_at: { name: "updated_at", ...column("DateTime") },
      is_test: { name: "is_test", ...column("Bool") },
      tags: { name: "tags", ...column("Array(String)") },
      // Raw cost columns stored in ClickHouse
      cost_in_cents: { name: "cost_in_cents", ...column("Float64") },
      base_cost_in_cents: { name: "base_cost_in_cents", ...column("Float64") },
      // Virtual column: compute_cost = cost_in_cents / 100.0
      compute_cost: {
        name: "compute_cost",
        ...column("Float64"),
        expression: "cost_in_cents / 100.0",
        description: "Compute cost in dollars (cost_in_cents / 100)",
      },
      // Virtual column: invocation_cost = base_cost_in_cents / 100.0
      invocation_cost: {
        name: "invocation_cost",
        ...column("Float64"),
        expression: "base_cost_in_cents / 100.0",
        description: "Invocation cost in dollars (base_cost_in_cents / 100)",
      },
    },
    tenantColumns: {
      organizationId: "organization_id",
      projectId: "project_id",
      environmentId: "environment_id",
    },
  };

  clickhouseTest(
    "should filter by expression column with division in WHERE clause",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      // Insert runs with different cost values
      // invocation_cost = base_cost_in_cents / 100.0
      // So base_cost_in_cents of 500 = invocation_cost of 5.0
      // And base_cost_in_cents of 50 = invocation_cost of 0.5
      await insert([
        createTaskRun({
          run_id: "run_cheap",
          base_cost_in_cents: 50, // invocation_cost = 0.5
          cost_in_cents: 100,
        }),
        createTaskRun({
          run_id: "run_medium",
          base_cost_in_cents: 200, // invocation_cost = 2.0
          cost_in_cents: 300,
        }),
        createTaskRun({
          run_id: "run_expensive",
          base_cost_in_cents: 500, // invocation_cost = 5.0
          cost_in_cents: 800,
        }),
      ]);

      // Query runs where invocation_cost > 1.0 (base_cost_in_cents > 100)
      // Should return run_medium (2.0) and run_expensive (5.0)
      const [error, result] = await executeTSQL(client, {
        name: "test-expression-division-where",
        query: "SELECT run_id, invocation_cost FROM task_runs WHERE invocation_cost > 1.0",
        schema: z.object({ run_id: z.string(), invocation_cost: z.number() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
          project_id: { op: "eq", value: "proj_tenant1" },
          environment_id: { op: "eq", value: "env_tenant1" },
        },
        tableSchema: [costExpressionSchema],
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(2);
      expect(result?.rows?.map((r) => r.run_id).sort()).toEqual(["run_expensive", "run_medium"]);
    }
  );

  clickhouseTest(
    "should filter by expression column with greater-than-or-equals comparison",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      await insert([
        createTaskRun({
          run_id: "run_1",
          base_cost_in_cents: 100, // invocation_cost = 1.0
        }),
        createTaskRun({
          run_id: "run_2",
          base_cost_in_cents: 200, // invocation_cost = 2.0
        }),
        createTaskRun({
          run_id: "run_3",
          base_cost_in_cents: 50, // invocation_cost = 0.5
        }),
      ]);

      // Query runs where invocation_cost >= 1.0
      // Should return run_1 (1.0) and run_2 (2.0)
      const [error, result] = await executeTSQL(client, {
        name: "test-expression-gte-where",
        query: "SELECT run_id, invocation_cost FROM task_runs WHERE invocation_cost >= 1.0",
        schema: z.object({ run_id: z.string(), invocation_cost: z.number() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
          project_id: { op: "eq", value: "proj_tenant1" },
          environment_id: { op: "eq", value: "env_tenant1" },
        },
        tableSchema: [costExpressionSchema],
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(2);
      expect(result?.rows?.map((r) => r.run_id).sort()).toEqual(["run_1", "run_2"]);
    }
  );

  clickhouseTest(
    "should filter by expression column with less-than comparison",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      await insert([
        createTaskRun({
          run_id: "run_small",
          base_cost_in_cents: 50, // invocation_cost = 0.5
        }),
        createTaskRun({
          run_id: "run_large",
          base_cost_in_cents: 300, // invocation_cost = 3.0
        }),
      ]);

      // Query runs where invocation_cost < 1.0
      // Should return only run_small (0.5)
      const [error, result] = await executeTSQL(client, {
        name: "test-expression-lt-where",
        query: "SELECT run_id, invocation_cost FROM task_runs WHERE invocation_cost < 1.0",
        schema: z.object({ run_id: z.string(), invocation_cost: z.number() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
          project_id: { op: "eq", value: "proj_tenant1" },
          environment_id: { op: "eq", value: "env_tenant1" },
        },
        tableSchema: [costExpressionSchema],
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(1);
      expect(result?.rows?.[0].run_id).toBe("run_small");
    }
  );

  clickhouseTest(
    "should filter by expression column with BETWEEN comparison",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      await insert([
        createTaskRun({
          run_id: "run_low",
          base_cost_in_cents: 50, // invocation_cost = 0.5
        }),
        createTaskRun({
          run_id: "run_mid",
          base_cost_in_cents: 150, // invocation_cost = 1.5
        }),
        createTaskRun({
          run_id: "run_high",
          base_cost_in_cents: 500, // invocation_cost = 5.0
        }),
      ]);

      // Query runs where invocation_cost is between 1.0 and 2.0
      // Should return only run_mid (1.5)
      const [error, result] = await executeTSQL(client, {
        name: "test-expression-between-where",
        query:
          "SELECT run_id, invocation_cost FROM task_runs WHERE invocation_cost BETWEEN 1.0 AND 2.0",
        schema: z.object({ run_id: z.string(), invocation_cost: z.number() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
          project_id: { op: "eq", value: "proj_tenant1" },
          environment_id: { op: "eq", value: "env_tenant1" },
        },
        tableSchema: [costExpressionSchema],
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(1);
      expect(result?.rows?.[0].run_id).toBe("run_mid");
    }
  );

  clickhouseTest(
    "should use expression column in complex WHERE with AND/OR",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      await insert([
        createTaskRun({
          run_id: "run_a",
          status: "COMPLETED_SUCCESSFULLY",
          base_cost_in_cents: 100, // invocation_cost = 1.0
        }),
        createTaskRun({
          run_id: "run_b",
          status: "FAILED",
          base_cost_in_cents: 300, // invocation_cost = 3.0
        }),
        createTaskRun({
          run_id: "run_c",
          status: "COMPLETED_SUCCESSFULLY",
          base_cost_in_cents: 300, // invocation_cost = 3.0
        }),
      ]);

      // Query completed runs with invocation_cost > 2.0
      const [error, result] = await executeTSQL(client, {
        name: "test-expression-complex-where",
        query:
          "SELECT run_id FROM task_runs WHERE status = 'COMPLETED_SUCCESSFULLY' AND invocation_cost > 2.0",
        schema: z.object({ run_id: z.string() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
          project_id: { op: "eq", value: "proj_tenant1" },
          environment_id: { op: "eq", value: "env_tenant1" },
        },
        tableSchema: [costExpressionSchema],
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(1);
      expect(result?.rows?.[0].run_id).toBe("run_c");
    }
  );

  clickhouseTest(
    "should filter by expression column comparing with large integer value",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      // Insert runs with large base_cost_in_cents values
      // So invocation_cost = base_cost_in_cents / 100.0
      // To get invocation_cost > 100, we need base_cost_in_cents > 10000
      await insert([
        createTaskRun({
          run_id: "run_small_cost",
          base_cost_in_cents: 500, // invocation_cost = 5.0
        }),
        createTaskRun({
          run_id: "run_medium_cost",
          base_cost_in_cents: 5000, // invocation_cost = 50.0
        }),
        createTaskRun({
          run_id: "run_large_cost",
          base_cost_in_cents: 15000, // invocation_cost = 150.0
        }),
      ]);

      // Query runs where invocation_cost > 100
      // Should only return run_large_cost (150.0)
      const [error, result] = await executeTSQL(client, {
        name: "test-expression-large-integer-where",
        query: "SELECT run_id, invocation_cost FROM task_runs WHERE invocation_cost > 100",
        schema: z.object({ run_id: z.string(), invocation_cost: z.number() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
          project_id: { op: "eq", value: "proj_tenant1" },
          environment_id: { op: "eq", value: "env_tenant1" },
        },
        tableSchema: [costExpressionSchema],
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(1);
      expect(result?.rows?.[0].run_id).toBe("run_large_cost");
      expect(result?.rows?.[0].invocation_cost).toBeCloseTo(150.0, 1);
    }
  );
});

describe("Field Mapping Tests", () => {
  /**
   * Schema with a field mapping column (project_ref → project_id)
   */
  const fieldMappingSchema: TableSchema = {
    name: "task_runs",
    clickhouseName: "trigger_dev.task_runs_v2",
    columns: {
      run_id: { name: "run_id", ...column("String") },
      status: { name: "status", ...column("String") },
      project_ref: {
        name: "project_ref",
        clickhouseName: "project_id",
        ...column("String"),
        fieldMapping: "project",
      },
      environment_id: { name: "environment_id", ...column("String") },
      organization_id: { name: "organization_id", ...column("String") },
      project_id: { name: "project_id", ...column("String") },
    },
    tenantColumns: {
      organizationId: "organization_id",
      projectId: "project_id",
      environmentId: "environment_id",
    },
  };

  clickhouseTest(
    "should transform field mapping values in SELECT results",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      // Insert test runs with known project_id values
      await insert([
        createTaskRun({
          run_id: "run_fm1",
          project_id: "proj_tenant1",
          status: "COMPLETED_SUCCESSFULLY",
        }),
      ]);

      // Execute TSQL query with field mappings
      const [error, result] = await executeTSQL(client, {
        name: "test-field-mapping-select",
        query: "SELECT run_id, project_ref FROM task_runs",
        schema: z.object({ run_id: z.string(), project_ref: z.string().nullable() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
          project_id: { op: "eq", value: "proj_tenant1" },
          environment_id: { op: "eq", value: "env_tenant1" },
        },
        tableSchema: [fieldMappingSchema],
        fieldMappings: {
          project: {
            proj_tenant1: "my-project-ref",
          },
        },
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(1);
      expect(result?.rows?.[0].project_ref).toBe("my-project-ref");
    }
  );

  clickhouseTest(
    "should return null for unmapped values in field mapping",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      // Insert test run with a project_id that's NOT in the mapping
      await insert([
        createTaskRun({
          run_id: "run_fm_unmapped",
          project_id: "proj_tenant1", // This ID exists but won't be in our mapping
          status: "PENDING",
        }),
      ]);

      // Execute with an empty mapping (no project_id mapped)
      const [error, result] = await executeTSQL(client, {
        name: "test-field-mapping-unmapped",
        query: "SELECT run_id, project_ref FROM task_runs WHERE run_id = 'run_fm_unmapped'",
        schema: z.object({ run_id: z.string(), project_ref: z.string().nullable() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
          project_id: { op: "eq", value: "proj_tenant1" },
          environment_id: { op: "eq", value: "env_tenant1" },
        },
        tableSchema: [fieldMappingSchema],
        fieldMappings: {
          project: {
            some_other_id: "other-ref",
          },
        },
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(1);
      expect(result?.rows?.[0].project_ref).toBeNull();
    }
  );

  clickhouseTest(
    "should transform field mapping values in WHERE clause",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const insert = insertTaskRuns(client, { async_insert: 0 });

      // Insert test runs
      await insert([
        createTaskRun({
          run_id: "run_fm_where1",
          project_id: "proj_tenant1",
          status: "COMPLETED_SUCCESSFULLY",
        }),
        createTaskRun({
          run_id: "run_fm_where2",
          project_id: "proj_other",
          organization_id: "org_tenant1",
          status: "PENDING",
        }),
      ]);

      // Query using external project_ref value in WHERE clause
      const [error, result] = await executeTSQL(client, {
        name: "test-field-mapping-where",
        query: "SELECT run_id FROM task_runs WHERE project_ref = 'my-project-ref'",
        schema: z.object({ run_id: z.string() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
          project_id: { op: "eq", value: "proj_tenant1" },
          environment_id: { op: "eq", value: "env_tenant1" },
        },
        tableSchema: [fieldMappingSchema],
        fieldMappings: {
          project: {
            proj_tenant1: "my-project-ref",
            proj_other: "other-project",
          },
        },
      });

      expect(error).toBeNull();
      expect(result?.rows).toHaveLength(1);
      expect(result?.rows?.[0].run_id).toBe("run_fm_where1");
    }
  );

  clickhouseTest("should handle field mapping with IN clause", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });

    const insert = insertTaskRuns(client, { async_insert: 0 });

    // Insert test runs with different projects
    await insert([
      createTaskRun({
        run_id: "run_fm_in1",
        project_id: "proj_tenant1",
        status: "COMPLETED_SUCCESSFULLY",
      }),
      createTaskRun({
        run_id: "run_fm_in2",
        project_id: "proj_other",
        organization_id: "org_tenant1",
        status: "PENDING",
      }),
    ]);

    // Query using IN clause with external project_ref values
    const [error, result] = await executeTSQL(client, {
      name: "test-field-mapping-in",
      query:
        "SELECT run_id FROM task_runs WHERE project_ref IN ('my-project-ref', 'other-project')",
      schema: z.object({ run_id: z.string() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant1" },
      },
      tableSchema: [fieldMappingSchema],
      fieldMappings: {
        project: {
          proj_tenant1: "my-project-ref",
          proj_other: "other-project",
        },
      },
    });

    expect(error).toBeNull();
    expect(result?.rows).toHaveLength(2);
    expect(result?.rows?.map((r) => r.run_id).sort()).toEqual(["run_fm_in1", "run_fm_in2"]);
  });

  clickhouseTest(
    "should filter on a value that thousands of internal values share",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      // More ids than fit in one HTTP form field once URL-encoded (128 KiB by default)
      const shared = Array.from({ length: 12_000 }, (_, i) => `cm${String(i).padStart(23, "0")}`);
      await insertTaskRuns(client, { async_insert: 0 })([
        createTaskRun({ run_id: "run_shared_first", project_id: shared[0] }),
        createTaskRun({ run_id: "run_shared_last", project_id: shared[shared.length - 1] }),
        createTaskRun({ run_id: "run_own", project_id: "proj_own" }),
      ]);

      const fieldMappings = {
        project: {
          ...Object.fromEntries(shared.map((id) => [id, "prod"])),
          proj_own: "own-project",
        },
      };
      const runIds = async (where: string) => {
        const [error, result] = await executeTSQL(client, {
          name: "test-field-mapping-shared",
          query: `SELECT run_id FROM task_runs WHERE ${where} ORDER BY run_id`,
          schema: z.object({ run_id: z.string() }),
          enforcedWhereClause: { organization_id: { op: "eq", value: "org_tenant1" } },
          tableSchema: [fieldMappingSchema],
          fieldMappings,
        });
        expect(error).toBeNull();
        return result?.rows.map((r) => r.run_id);
      };

      expect(await runIds("project_ref = 'prod'")).toEqual(["run_shared_first", "run_shared_last"]);
      expect(await runIds("project_ref != 'prod'")).toEqual(["run_own"]);
      expect(await runIds("project_ref IN ('prod', 'own-project')")).toEqual([
        "run_own",
        "run_shared_first",
        "run_shared_last",
      ]);
      expect(await runIds("project_ref NOT IN ('prod', 'own-project')")).toEqual([]);
      expect(await runIds("project_ref IN ('prod')")).toEqual([
        "run_shared_first",
        "run_shared_last",
      ]);
      expect(await runIds("project_ref NOT IN ('prod')")).toEqual(["run_own"]);
    }
  );

  clickhouseTest(
    "should resolve only the literals and result values a query needs",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      await insertTaskRuns(client, { async_insert: 0 })([
        createTaskRun({ run_id: "run_res1", project_id: "proj_tenant1" }),
        createTaskRun({ run_id: "run_res2", project_id: "proj_other" }),
        createTaskRun({ run_id: "run_res3", project_id: "proj_third" }),
      ]);

      const mapping: Record<string, string> = {
        proj_tenant1: "my-project-ref",
        proj_other: "other-project",
        proj_third: "third-project",
      };
      const calls: { by: string; values: Record<string, string[]> }[] = [];
      const fieldMappingResolver = {
        async byExternalValues(values: Record<string, string[]>) {
          calls.push({ by: "external", values });
          const project = Object.entries(mapping).filter(([, ref]) =>
            values.project?.includes(ref.toLowerCase())
          );
          return { project: Object.fromEntries(project) };
        },
        async byInternalValues(values: Record<string, string[]>) {
          calls.push({ by: "internal", values });
          const project = Object.entries(mapping).filter(([id]) => values.project?.includes(id));
          return { project: Object.fromEntries(project) };
        },
      };

      const [error, result] = await executeTSQL(client, {
        name: "test-field-mapping-resolver",
        query:
          "SELECT run_id, project_ref FROM task_runs WHERE project_ref IN ('MY-PROJECT-REF', 'other-project') ORDER BY run_id",
        schema: z.object({ run_id: z.string(), project_ref: z.string().nullable() }),
        enforcedWhereClause: { organization_id: { op: "eq", value: "org_tenant1" } },
        tableSchema: [fieldMappingSchema],
        fieldMappingResolver,
      });

      expect(error).toBeNull();
      expect(result?.rows).toEqual([
        { run_id: "run_res1", project_ref: "my-project-ref" },
        { run_id: "run_res2", project_ref: "other-project" },
      ]);
      expect(calls).toEqual([
        { by: "external", values: { project: ["my-project-ref", "other-project"] } },
        { by: "internal", values: { project: ["proj_tenant1", "proj_other"] } },
      ]);

      // A query with no mapped literal and no mapped column never calls the resolver.
      calls.length = 0;
      const [plainError] = await executeTSQL(client, {
        name: "test-field-mapping-resolver-plain",
        query: "SELECT run_id FROM task_runs",
        schema: z.object({ run_id: z.string() }),
        enforcedWhereClause: { organization_id: { op: "eq", value: "org_tenant1" } },
        tableSchema: [fieldMappingSchema],
        fieldMappingResolver,
      });
      expect(plainError).toBeNull();
      expect(calls).toEqual([]);

      // A resolver failure is thrown, not returned as the query's error.
      const failure = new Error("mapping read failed");
      await expect(
        executeTSQL(client, {
          name: "test-field-mapping-resolver-failure",
          query: "SELECT run_id, project_ref FROM task_runs",
          schema: z.object({ run_id: z.string(), project_ref: z.string().nullable() }),
          enforcedWhereClause: { organization_id: { op: "eq", value: "org_tenant1" } },
          tableSchema: [fieldMappingSchema],
          fieldMappingResolver: {
            ...fieldMappingResolver,
            byInternalValues: () => Promise.reject(failure),
          },
        })
      ).rejects.toBe(failure);
    }
  );
});

describe("TSQL Error Log Levels", () => {
  let warnSpy: MockInstance<typeof console.warn>;
  let errorSpy: MockInstance<typeof console.error>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function logged(spy: MockInstance<typeof console.warn>): string {
    return spy.mock.calls.map(([line]) => String(line)).join("\n");
  }

  clickhouseTest("logs an unknown column as a warning", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });
    const query = "SELECT private_column_marker FROM task_runs";

    const [error] = await executeTSQL(client, {
      name: "test-unknown-column",
      query,
      schema: z.object({ private_column_marker: z.string() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "private_param_marker" },
      },
      tableSchema: [taskRunsSchema],
      userAuthoredQuery: true,
    });

    expect(error).not.toBeNull();
    expect(error?.context?.query).toBe(query);
    expect(logged(warnSpy)).toContain("[TSQL] Invalid query");
    expect(logged(warnSpy)).not.toContain("private_column_marker");
    expect(logged(warnSpy)).not.toContain("private_param_marker");
    expect(logged(errorSpy)).not.toContain("[TSQL] Query error");
  });

  clickhouseTest("logs a syntax error as a warning", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });

    const [error] = await executeTSQL(client, {
      name: "test-syntax-error",
      query: "SELECT FROM WHERE",
      schema: z.object({ run_id: z.string() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant1" },
      },
      tableSchema: [taskRunsSchema],
      userAuthoredQuery: true,
    });

    expect(error).not.toBeNull();
    expect(logged(warnSpy)).toContain("[TSQL] Invalid query");
    expect(logged(errorSpy)).not.toContain("[TSQL] Query error");
  });

  clickhouseTest(
    "logs a query ClickHouse rejects at execution without query contents",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });
      const query = "SELECT toDateTime(tags) AS private_query_marker FROM task_runs";

      const [error] = await executeTSQL(client, {
        name: "test-execution-error",
        query,
        schema: z.object({ private_query_marker: z.string() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "private_param_marker" },
        },
        tableSchema: [taskRunsSchema],
      });

      expect(error).not.toBeNull();
      expect(error?.context?.query).toBe(query);
      expect(logged(errorSpy)).toContain("Error querying clickhouse");
      expect(logged(errorSpy)).toContain('"name":"ClickHouseError"');
      expect(logged(errorSpy)).toMatch(/"type":"[A-Z_]+"/);
      expect(logged(errorSpy)).not.toContain("private_query_marker");
      expect(logged(errorSpy)).not.toContain("private_param_marker");
    }
  );

  clickhouseTest(
    "keeps a compile failure on TRQL we generated at error level",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const [error] = await executeTSQL(client, {
        name: "test-internal-compile-error",
        query: "SELECT nope FROM task_runs",
        schema: z.object({ nope: z.string() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
        },
        tableSchema: [taskRunsSchema],
      });

      expect(error).not.toBeNull();
      expect(logged(errorSpy)).toContain("[TSQL] Query error");
      expect(logged(warnSpy)).not.toContain("[TSQL] Invalid query");
    }
  );

  clickhouseTest(
    "logs invalid caller-written SQL as a warning",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const [error] = await executeTSQL(client, {
        name: "test-user-authored-invalid",
        query: "SELECT status, sum(is_test) AS n FROM task_runs",
        schema: z.object({ status: z.string(), n: z.number() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
        },
        tableSchema: [taskRunsSchema],
        userAuthoredQuery: true,
      });

      expect(error).not.toBeNull();
      expect(logged(warnSpy)).toContain("ClickHouse rejected an invalid query");
      expect(logged(errorSpy)).not.toContain("Error querying clickhouse");
    }
  );

  clickhouseTest(
    "keeps invalid SQL we generated at error level",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      const [error] = await executeTSQL(client, {
        name: "test-internal-invalid",
        query: "SELECT status, sum(is_test) AS n FROM task_runs",
        schema: z.object({ status: z.string(), n: z.number() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
        },
        tableSchema: [taskRunsSchema],
      });

      expect(error).not.toBeNull();
      expect(logged(errorSpy)).toContain("Error querying clickhouse");
      expect(logged(warnSpy)).not.toContain("ClickHouse rejected an invalid query");
    }
  );

  clickhouseTest("logs a ClickHouse limit breach as a warning", async ({ clickhouseContainer }) => {
    const client = new ClickhouseClient({
      name: "test",
      url: clickhouseContainer.getConnectionUrl(),
    });

    await insertTaskRuns(client, { async_insert: 0 })([
      createTaskRun({ run_id: "run_limit1" }),
      createTaskRun({ run_id: "run_limit2" }),
      createTaskRun({ run_id: "run_limit3" }),
    ]);

    const [error] = await executeTSQL(client, {
      name: "test-resource-limit",
      query: "SELECT run_id FROM task_runs",
      schema: z.object({ run_id: z.string() }),
      enforcedWhereClause: {
        organization_id: { op: "eq", value: "org_tenant1" },
      },
      tableSchema: [taskRunsSchema],
      userAuthoredQuery: true,
      clickhouseSettings: { max_rows_to_read: "1" },
    });

    expect(isClickhouseResourceLimitError(error)).toBe(true);
    expect(logged(warnSpy)).toContain("Query exceeded a ClickHouse limit");
    expect(logged(errorSpy)).not.toContain("Error querying clickhouse");
  });

  clickhouseTest(
    "keeps a limit breach on a query we generated at error level",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });

      await insertTaskRuns(client, { async_insert: 0 })([
        createTaskRun({ run_id: "run_intlimit1" }),
        createTaskRun({ run_id: "run_intlimit2" }),
        createTaskRun({ run_id: "run_intlimit3" }),
      ]);

      const [error] = await executeTSQL(client, {
        name: "test-internal-resource-limit",
        query: "SELECT run_id FROM task_runs",
        schema: z.object({ run_id: z.string() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
        },
        tableSchema: [taskRunsSchema],
        clickhouseSettings: { max_rows_to_read: "1" },
      });

      expect(error).not.toBeNull();
      expect(logged(errorSpy)).toContain("Error querying clickhouse");
      expect(logged(warnSpy)).not.toContain("Query exceeded a ClickHouse limit");
    }
  );
});

describe("TSQL correlated subqueries", () => {
  const tenant = {
    organization_id: { op: "eq" as const, value: "org_tenant1" },
    project_id: { op: "eq" as const, value: "proj_tenant1" },
    environment_id: { op: "eq" as const, value: "env_tenant1" },
  };

  // Catches: a subquery reading a stored column of the outer row that the schema doesn't list
  clickhouseTest(
    "rejects a WHERE subquery that reads the outer row, even if the caller enables it",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });
      await insertTaskRuns(client, { async_insert: 0 })([
        createTaskRun({ run_id: "run_correlated1" }),
      ]);

      for (const query of [
        "SELECT count() AS n FROM task_runs WHERE (SELECT engine) = 'V2'",
        "SELECT count() AS n FROM task_runs WHERE (SELECT any(engine) FROM (SELECT 1)) = 'V2'",
      ]) {
        const [error, result] = await executeTSQL(client, {
          name: "test-correlated-subquery",
          query,
          schema: z.any(),
          enforcedWhereClause: tenant,
          tableSchema: [taskRunsSchema],
          clickhouseSettings: { allow_experimental_correlated_subqueries: 1 },
        });

        expect(error, query).not.toBeNull();
        expect(result, query).toBeNull();
      }

      const [error, result] = await executeTSQL(client, {
        name: "test-uncorrelated-subquery",
        query: "SELECT run_id FROM task_runs WHERE run_id IN (SELECT run_id FROM task_runs)",
        schema: z.object({ run_id: z.string() }),
        enforcedWhereClause: tenant,
        tableSchema: [taskRunsSchema],
      });

      expect(error).toBeNull();
      expect(result?.rows).toEqual([{ run_id: "run_correlated1" }]);
    }
  );
});

describe("TSQL table aliases", () => {
  const metricsSchema: TableSchema = {
    name: "metrics",
    clickhouseName: "trigger_dev.metrics_v1",
    columns: {
      metric_name: { name: "metric_name", ...column("String") },
      organization_id: { name: "organization_id", ...column("String") },
      project_id: { name: "project_id", ...column("String") },
      environment_id: { name: "environment_id", ...column("String") },
    },
    tenantColumns: {
      organizationId: "organization_id",
      projectId: "project_id",
      environmentId: "environment_id",
    },
  };

  // Catches: a table alias naming another table's physical name moving its tenant guard
  clickhouseTest(
    "rejects a table alias that names another table's physical table",
    async ({ clickhouseContainer }) => {
      const client = new ClickhouseClient({
        name: "test",
        url: clickhouseContainer.getConnectionUrl(),
      });
      await insertTaskRuns(client, { async_insert: 0 })([createTaskRun({ run_id: "run_alias1" })]);
      const [metricInsertError] = await insertMetrics(client)(
        [
          {
            organization_id: "org_tenant2",
            project_id: "proj_tenant2",
            environment_id: "env_tenant2",
            metric_name: "other_tenant_metric",
            metric_type: "gauge",
            metric_subject: "",
            bucket_start: new Date().toISOString().slice(0, 19).replace("T", " "),
            value: 1,
            attributes: {},
          },
        ],
        { params: { clickhouse_settings: { async_insert: 0 } } }
      );
      expect(metricInsertError).toBeNull();

      const [error, result] = await executeTSQL(client, {
        name: "test-physical-name-alias",
        query: "SELECT metric_name FROM task_runs AS r JOIN metrics AS task_runs_v2 ON 1 = 1",
        schema: z.object({ metric_name: z.string() }),
        enforcedWhereClause: {
          organization_id: { op: "eq", value: "org_tenant1" },
          project_id: { op: "eq", value: "proj_tenant1" },
          environment_id: { op: "eq", value: "env_tenant1" },
        },
        tableSchema: [taskRunsSchema, metricsSchema],
      });

      expect(error).not.toBeNull();
      expect(result).toBeNull();
    }
  );
});
