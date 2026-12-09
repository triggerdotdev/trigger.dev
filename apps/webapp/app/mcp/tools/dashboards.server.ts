import type { DashboardSummary, DashboardWidgetSummary } from "@trigger.dev/core/v3/schemas";
import { builtInDashboard } from "~/presenters/v3/BuiltInDashboards.server";
import type { BuiltInDashboard } from "~/presenters/v3/MetricDashboardPresenter.server";
import { MetricDashboardService, toDashboardSummary } from "~/v3/services/metricDashboard.server";
import { fenceUntrusted } from "../gate/fence.server";
import { markErrorKind } from "../gate/withMcpToolAuth.server";
import type { McpToolDefinition } from "../registry.server";
import { defineReadTool, errorResult, textResult } from "./define.server";
import { queryResultText, runScopedQuery, subjectEnvironment, withQueryWait } from "./query.server";
import { ListDashboardsInput, RunDashboardQueryInput } from "./schemas/dashboards";
import { ENVIRONMENT_NOT_FOUND, echo } from "./format/toolErrors";
import { checkPeriod } from "./readArguments";

const BUILT_IN_DASHBOARD_KEYS = ["overview", "llm"];

const fence = (text: string) => fenceUntrusted(text, "dashboard");

function serializeBuiltIn(dashboard: BuiltInDashboard): DashboardSummary {
  const widgets: DashboardWidgetSummary[] = [];

  if (dashboard.layout.version === "1") {
    for (const [id, widget] of Object.entries(dashboard.layout.widgets)) {
      if (widget.display.type === "title") continue;
      widgets.push({ id, title: widget.title, query: widget.query, type: widget.display.type });
    }
  }

  return { key: dashboard.key, title: dashboard.title, type: "builtIn", widgets };
}

async function listDashboards(organizationId: string): Promise<DashboardSummary[]> {
  const builtIn = BUILT_IN_DASHBOARD_KEYS.map((key) => {
    try {
      return serializeBuiltIn(builtInDashboard(key));
    } catch {
      return null;
    }
  }).filter((d): d is DashboardSummary => d !== null);

  const custom = await new MetricDashboardService().list(organizationId);
  return [...builtIn, ...custom.map(toDashboardSummary)];
}

/** The one-day default applies only without a period and without from; a period overrides from and to. */
const dashboardQueryPeriod = (input: { period?: string; from?: string }) =>
  input.period ?? (input.from ? undefined : "1d");

const LONE_TO =
  "The to argument needs from as well, or use period instead. Give from with to, or only period, and call run_dashboard_query again.";

export const dashboardsTools: McpToolDefinition[] = [
  defineReadTool({
    name: "list_dashboards",
    title: "List Dashboards",
    description:
      "List the built-in dashboards and the organization's custom dashboards, with their widgets. Built-in dashboards contain pre-built queries for common metrics like run success rates, costs, LLM usage, and more. Use run_dashboard_query to execute a widget's query.",
    shape: ListDashboardsInput.shape,
    auth: { action: "read", subject: "query" },
    run: async (_input, { subject }) => {
      const dashboards = await listDashboards(subject!.organizationId);

      const content: string[] = ["## Available Dashboards", ""];

      for (const dashboard of dashboards) {
        const kind = dashboard.type === "custom" ? ", custom" : "";
        content.push(`### ${fence(dashboard.title)} (key: \`${dashboard.key}\`${kind})`);
        content.push("");
        content.push("| Widget ID | Title | Type |");
        content.push("|-----------|-------|------|");

        for (const widget of dashboard.widgets) {
          content.push(`| \`${widget.id}\` | ${fence(widget.title)} | ${widget.type} |`);
        }

        content.push("");
      }

      content.push(
        "Use the `run_dashboard_query` tool with a dashboard key and widget ID to execute a specific query."
      );

      return textResult(content.join("\n"));
    },
  }),
  defineReadTool({
    name: "run_dashboard_query",
    title: "Run Dashboard Query",
    description:
      "Execute a single widget query from a built-in or custom dashboard. Use list_dashboards first to see available dashboards, widget IDs, and their queries. Supports time period and scope options.",
    shape: RunDashboardQueryInput.shape,
    auth: { action: "read", subject: "query" },
    thrownErrorKind: "error",
    run: async (input, ctx) => {
      const environment = await subjectEnvironment(ctx);
      if (!environment) {
        return markErrorKind(errorResult(ENVIRONMENT_NOT_FOUND), "environment_not_found");
      }

      const dashboards = await listDashboards(ctx.subject!.organizationId);
      const dashboard = dashboards.find((d) => d.key === input.dashboardKey);

      if (!dashboard) {
        const available = dashboards.map((d) => d.key).join(", ");
        return markErrorKind(
          errorResult(
            `Dashboard ${echo(input.dashboardKey, "dashboard-key")} was not found. Use one of the available dashboards: ${fence(available)}`
          ),
          "not_found"
        );
      }

      const widget = dashboard.widgets.find((w) => w.id === input.widgetId);

      if (!widget) {
        const available = dashboard.widgets.map((w) => `${w.id} (${fence(w.title)})`).join(", ");
        return markErrorKind(
          errorResult(
            `Widget ${echo(input.widgetId, "widget-id")} was not found in dashboard ${echo(input.dashboardKey, "dashboard-key")}. Use one of the available widgets: ${available}`
          ),
          "not_found"
        );
      }

      if (!input.period && input.to && !input.from) {
        return markErrorKind(errorResult(LONE_TO), "invalid_input");
      }

      const period = input.period === undefined ? undefined : checkPeriod(input.period);
      if (period && !period.ok) {
        return markErrorKind(errorResult(period.error), "invalid_input");
      }

      const result = await runScopedQuery(environment, {
        query: widget.query,
        scope: input.scope,
        period: dashboardQueryPeriod(input),
        from: input.from,
        to: input.to,
        signal: ctx.signal,
      });
      if (!result.ok) {
        return withQueryWait(
          markErrorKind(
            errorResult(
              result.invalidQuery
                ? `${result.error}\nThis widget's query may have hit a time or resource limit, or its saved query may be invalid. Narrow the time range with period, or with from and to together, and call run_dashboard_query again, or pick another widget (list_dashboards shows them).`
                : result.error
            ),
            result.kind
          ),
          result.concurrencyWait
        );
      }

      const rowCount = result.rows.length;
      return withQueryWait(
        queryResultText(
          result.rows,
          [
            `## ${fence(widget.title)}`,
            "",
            `**Dashboard:** ${fence(dashboard.title)} | **Widget:** \`${widget.id}\` | **${rowCount} row${rowCount === 1 ? "" : "s"}**`,
            "",
          ],
          "dashboard"
        ),
        result.concurrencyWait
      );
    },
  }),
];
