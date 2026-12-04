import { ClickHouse } from "@internal/clickhouse";
import { containerTestWithClickhouse } from "@internal/testcontainers";
import plugin from "@trigger.dev/rbac";
import type { PrismaClient } from "@trigger.dev/database";
import { createHash } from "node:crypto";
import { expect, vi } from "vitest";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";
import { testSqlDatabaseSchema } from "./helpers/sqlDatabaseSchema";

vi.setConfig({ testTimeout: 120_000 });

const mocks = vi.hoisted(() => {
  Object.assign(process.env, {
    DATABASE_URL: "postgresql://u:p@localhost:5432/db",
    DIRECT_URL: "postgresql://u:p@localhost:5432/db",
    MAGIC_LINK_SECRET: "test-magic-link-secret",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
    DEPLOY_REGISTRY_HOST: "registry.test",
    V4_DEPLOY_REGISTRY_HOST: "registry.test",
    CLICKHOUSE_URL: "http://localhost:8123",
  });
  return {
    db: undefined as unknown as Record<string | symbol, unknown>,
    rbac: undefined as unknown as Record<string, (...args: any[]) => any>,
    ch: undefined as unknown,
  };
});

vi.mock("~/db.server", () => ({
  get sqlDatabaseSchema() {
    return testSqlDatabaseSchema;
  },
  $replica: new Proxy({}, { get: (_, prop) => mocks.db[prop] }),
  prisma: new Proxy({}, { get: (_, prop) => mocks.db[prop] }),
}));
vi.mock("~/services/rbac.server", () => ({
  rbac: new Proxy(
    {},
    {
      get:
        (_, prop: string) =>
        (...args: unknown[]) =>
          mocks.rbac[prop](...args),
    }
  ),
}));
vi.mock("~/services/clickhouse/clickhouseFactoryInstance.server", () => ({
  clickhouseFactory: { getClickhouseForOrganization: async () => mocks.ch },
}));
vi.mock("~/services/queryConcurrencyLimiter.server", () => ({
  queryConcurrencyLimiter: {
    acquire: async () => ({ success: true }),
    release: async () => {},
  },
  DEFAULT_ORG_CONCURRENCY_LIMIT: 10,
  GLOBAL_CONCURRENCY_LIMIT: 100,
}));

import type { McpIdentity } from "~/mcp/types";
import { dashboardsTools } from "~/mcp/tools/dashboards.server";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

type Tenant = { org: string; project: string; env: string };

function runRow(id: string, createdAt: number, tenant: Tenant) {
  return {
    environment_id: tenant.env,
    organization_id: tenant.org,
    project_id: tenant.project,
    run_id: `internal_${id}`,
    friendly_id: id,
    created_at: createdAt,
    updated_at: createdAt,
    completed_at: null,
    status: "COMPLETED_WITH_ERRORS",
    environment_type: "PRODUCTION",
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

async function seed(prisma: PrismaClient, clickhouseUrl: string) {
  mocks.db = prisma as unknown as Record<string | symbol, unknown>;
  mocks.rbac = plugin.create({ primary: prisma, replica: prisma }, { forceFallback: true }) as any;
  const ch = new ClickHouse({ url: clickhouseUrl, name: "dashboard-window" });
  mocks.ch = ch;

  const a = await createTestOrgProjectWithMember(prisma);
  const env = await createRuntimeEnvironment(prisma, {
    projectId: a.project.id,
    organizationId: a.organization.id,
    type: "PRODUCTION",
    slug: "prod",
  });
  const tenant = { org: a.organization.id, project: a.project.id, env: env.id };

  const now = Date.now();
  const [error] = await ch.writer.insertUnsafe<ReturnType<typeof runRow>>({
    name: "seed-runs",
    table: "trigger_dev.task_runs_v2",
    settings: { async_insert: 0, enable_json_type: 1, type_json_skip_duplicated_paths: 1 },
  })([
    runRow("run_fresh", now - 20 * 60 * 1000, tenant),
    runRow("run_recent", now - 2 * HOUR, tenant),
    runRow("run_old", now - 3 * DAY, tenant),
  ]);
  expect(error).toBeNull();

  const pat = `tr_pat_${uniqueId("tok")}`;
  const token = await prisma.personalAccessToken.create({
    data: {
      name: "mcp",
      encryptedToken: {},
      obfuscatedToken: "tr_pat_****",
      hashedToken: createHash("sha256").update(pat).digest("hex"),
      userId: a.user.id,
    },
  });
  const identity: McpIdentity = { kind: "pat", userId: a.user.id, tokenId: token.id };
  const request = new Request("https://api.trigger.dev/mcp", {
    headers: { Authorization: `Bearer ${pat}` },
  });

  await prisma.metricsDashboard.create({
    data: {
      friendlyId: "dashboard_window",
      title: "Window",
      organizationId: a.organization.id,
      projectId: a.project.id,
      layout: JSON.stringify({
        version: "1",
        layout: [{ i: "w1", x: 0, y: 0, w: 12, h: 4 }],
        widgets: {
          w1: {
            title: "Runs",
            query: "SELECT run_id FROM runs ORDER BY run_id",
            display: { type: "table", prettyFormatting: true, sorting: [] },
          },
        },
      }),
    },
  });

  const tool = dashboardsTools.find((t) => t.name === "run_dashboard_query")!;
  const run = async (args: Record<string, unknown>) => {
    const result = (await tool.handler(
      {
        projectRef: a.project.externalRef,
        environment: "prod",
        dashboardKey: "dashboard_window",
        widgetId: "w1",
        ...args,
      },
      identity,
      request
    )) as { isError?: boolean; content: { text: string }[] };
    return { isError: result.isError, text: result.content.map((c) => c.text).join("\n") };
  };
  return { run, now };
}

containerTestWithClickhouse(
  "run_dashboard_query applies the one-day default only without a period or from",
  async ({ prisma, clickhouseContainer }) => {
    const { run, now } = await seed(prisma, clickhouseContainer.getConnectionUrl());
    const iso = (ms: number) => new Date(ms).toISOString();

    const outcomes = {
      nothing: await run({}),
      range: await run({ from: iso(now - 4 * DAY), to: iso(now - 2 * DAY) }),
      loneFrom: await run({ from: iso(now - 4 * DAY) }),
      loneTo: await run({ to: iso(now - 2 * DAY) }),
      week: await run({ period: "7d" }),
      shortPeriod: await run({ period: "1h" }),
      periodAndRange: await run({
        period: "7d",
        from: iso(now - 4 * DAY),
        to: iso(now - 2 * DAY),
      }),
    };

    const ids = (text: string) =>
      ["run_fresh", "run_recent", "run_old"].filter((id) => text.includes(id));
    const succeeded = Object.entries(outcomes)
      .filter(([, outcome]) => !outcome.isError)
      .map(([name]) => name);
    expect(succeeded).toEqual([
      "nothing",
      "range",
      "loneFrom",
      "week",
      "shortPeriod",
      "periodAndRange",
    ]);
    expect({
      nothing: ids(outcomes.nothing.text),
      range: ids(outcomes.range.text),
      loneFrom: ids(outcomes.loneFrom.text),
      week: ids(outcomes.week.text),
      shortPeriod: ids(outcomes.shortPeriod.text),
      periodAndRange: ids(outcomes.periodAndRange.text),
      loneTo: [outcomes.loneTo.isError, outcomes.loneTo.text.includes("needs from as well")],
    }).toEqual({
      nothing: ["run_fresh", "run_recent"],
      range: ["run_old"],
      loneFrom: ["run_fresh", "run_recent", "run_old"],
      week: ["run_fresh", "run_recent", "run_old"],
      shortPeriod: ["run_fresh"],
      periodAndRange: ["run_fresh", "run_recent", "run_old"],
      loneTo: [true, true],
    });
  }
);

containerTestWithClickhouse(
  "run_dashboard_query refuses a period that is not a duration",
  async ({ prisma, clickhouseContainer }) => {
    const { run } = await seed(prisma, clickhouseContainer.getConnectionUrl());

    const outcomes = [await run({ period: "abc" }), await run({ period: "0d" })];

    expect(outcomes.map((o) => [o.isError, o.text])).toEqual([
      [true, expect.stringMatching(/^The period argument .*abc.* is not a duration\. .*Nothing/)],
      [true, expect.stringMatching(/^The period argument .*0d.* is not a duration/)],
    ]);
  }
);
