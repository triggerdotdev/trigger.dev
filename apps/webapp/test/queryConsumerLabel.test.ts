import { describe, expect, it, onTestFinished, vi } from "vitest";

const mocks = vi.hoisted(() => ({ acquired: [] as Record<string, unknown>[], refusals: 0 }));

const PROJECT = { id: "proj_consumer", organizationId: "org_consumer" };
const ENVIRONMENT = { id: "env_consumer" };

vi.mock("~/db.server", () => {
  const client = {
    project: { findMany: async () => [] },
    runtimeEnvironment: { findMany: async () => [] },
  };
  return { prisma: client, $replica: client };
});
vi.mock("~/services/session.server", () => ({
  requireUser: async () => ({ id: "user_1", admin: false, isImpersonating: false }),
  requireUserId: async () => "user_1",
  hasAdminDisplayAccess: () => false,
}));
vi.mock("~/v3/canAccessQuery.server", () => ({ canAccessQuery: async () => true }));
vi.mock("~/v3/canUseAlertsList.server", () => ({
  canUseAlertsList: async () => false,
  canUseAlertsListForSlug: async () => false,
}));
vi.mock("~/models/project.server", () => ({
  findProjectBySlug: async () => PROJECT,
  findProjectWithOrgFlagsBySlug: async () => PROJECT,
}));
vi.mock("~/models/runtimeEnvironment.server", () => ({
  findEnvironmentBySlug: async () => ENVIRONMENT,
  hasAccessToEnvironment: async () => true,
}));
vi.mock("~/v3/runEngine.server", () => ({ engine: { lengthOfEnvQueue: async () => 0 } }));
vi.mock("~/services/platform.v3.server", () => ({ getLimit: async () => 30 }));
vi.mock("~/services/queryConcurrencyLimiter.server", () => {
  const acquire = async (options: Record<string, unknown>) => {
    mocks.acquired.push(options);
    if (mocks.refusals <= 0) return { success: true };
    mocks.refusals--;
    return { success: false, reason: "key_limit" };
  };
  return {
    queryConcurrencyLimiter: {
      acquire,
      acquireWithin: async (options: Record<string, unknown>) => ({
        ...(await acquire(options)),
        outcome: "wait_timeout",
        waitMs: 0,
        attempts: 1,
      }),
      release: async () => {},
    },
    DEFAULT_ORG_CONCURRENCY_LIMIT: 3,
    GLOBAL_CONCURRENCY_LIMIT: 100,
  };
});

import { logger } from "~/services/logger.server";
import { action as widgetAction } from "~/routes/resources.metric";
import { action as queryPageAction } from "~/routes/_app.orgs.$organizationSlug.projects.$projectParam.env.$envParam.query/route";
import { runScopedQuery } from "~/mcp/tools/query.server";
import { loadHealthInput } from "~/presenters/v3/reports/health/health-data";
import { createQueryRowRunner } from "~/v3/services/alerts/engine/productionEvaluateBinding.server";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";

const QUERY = "SELECT run_id FROM runs";

function refusedConsumers(refusals: number) {
  mocks.acquired = [];
  mocks.refusals = refusals;
  const info = vi.spyOn(logger, "info");
  onTestFinished(() => {
    info.mockRestore();
  });
  return () =>
    info.mock.calls
      .filter(([m]) => m === "Query concurrency slot refused")
      .map(([, fields]) => (fields as { consumer?: string }).consumer);
}

describe("executeQuery consumer label", () => {
  // Catches: a call site that drops or swaps its consumer.
  it("a widget and a Query page refusal on the same key log their own consumer", async () => {
    const consumers = refusedConsumers(2);

    await widgetAction({
      request: new Request("https://app.test/resources/metric", {
        method: "POST",
        body: JSON.stringify({
          query: QUERY,
          organizationId: PROJECT.organizationId,
          projectId: PROJECT.id,
          environmentId: ENVIRONMENT.id,
          scope: "environment",
          period: "1h",
          from: null,
          to: null,
        }),
      }),
      params: {},
      context: {},
    } as any);
    const form = new FormData();
    form.set("query", QUERY);
    form.set("scope", "environment");
    form.set("period", "1h");
    await queryPageAction({
      request: new Request("https://app.test/query", { method: "POST", body: form }),
      params: { organizationSlug: "org", projectParam: "proj", envParam: "prod" },
      context: {},
    } as any);

    expect(mocks.acquired.map(({ key }) => key)).toEqual([`widgets:${PROJECT.id}`, PROJECT.id]);
    expect(consumers()).toEqual(["dashboard_widget", "dashboard_query"]);
  });

  const environment = {
    id: ENVIRONMENT.id,
    organizationId: PROJECT.organizationId,
    projectId: PROJECT.id,
    organization: { id: PROJECT.organizationId },
    project: { id: PROJECT.id },
  } as AuthenticatedEnvironment;

  // Catches: a call site that drops or swaps its consumer.
  it.each([
    [
      "remote_mcp",
      () => runScopedQuery(environment, { query: QUERY, scope: "environment", period: "1h" }),
    ],
    ["health_report", () => loadHealthInput(environment, "1h")],
    [
      "alert",
      () =>
        createQueryRowRunner(undefined, { lane: "alerts" })(
          QUERY,
          {
            organizationId: PROJECT.organizationId,
            projectId: PROJECT.id,
            environmentId: ENVIRONMENT.id,
          } as any,
          { from: new Date(Date.now() - 3_600_000), to: new Date() }
        ),
    ],
  ] as const)("a %s refusal logs its consumer", async (consumer, call) => {
    const consumers = refusedConsumers(1);

    await call().catch(() => {});

    expect(consumers()).toEqual([consumer]);
  });
});
