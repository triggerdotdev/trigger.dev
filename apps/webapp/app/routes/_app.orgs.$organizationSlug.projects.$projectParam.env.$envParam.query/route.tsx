import { type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/server-runtime";
import { typedjson, useTypedLoaderData } from "remix-typedjson";
import { z } from "zod";
import { QueryEditor } from "~/components/query/QueryEditor";
import { env } from "~/env.server";
import { findProjectBySlug, findProjectWithOrgFlagsBySlug } from "~/models/project.server";
import { findEnvironmentBySlug } from "~/models/runtimeEnvironment.server";
import { QueryPresenter } from "~/presenters/v3/QueryPresenter.server";
import { executeQuery, getDefaultPeriod } from "~/services/queryService.server";
import { logger } from "~/services/logger.server";
import { hasAdminDisplayAccess, requireUser } from "~/services/session.server";
import { hasOrgAdminAccess } from "~/services/staffAccessRoute.server";
import { EnvironmentParamSchema, queryPath, v3ProjectAlertsPath } from "~/utils/pathBuilder";
import { canUseAlertsList, canUseAlertsListForSlug } from "~/v3/canUseAlertsList.server";
import { tryAnalyzeDashboardQuery } from "~/v3/services/alerts/queryAlerts/queryAlertPrefill.server";
import { useCurrentPlan } from "../_app.orgs.$organizationSlug/route";
import { useOrganization } from "~/hooks/useOrganizations";
import { useProject } from "~/hooks/useProject";
import { useEnvironment } from "~/hooks/useEnvironment";
import { sectionAgentPageContext } from "~/components/dashboard-agent/suggested-prompts";
import type { Handle } from "~/utils/handle";
import { pageMeta } from "~/utils/pageTitle";
import { orgFlags } from "~/v3/featureFlags.server";

export const meta = pageMeta("Query");

/** Convert a Date or ISO string to ISO string format */
function toISOString(value: Date | string): string {
  if (typeof value === "string") {
    return value;
  }
  return value.toISOString();
}

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const user = await requireUser(request);
  const { projectParam, organizationSlug, envParam } = EnvironmentParamSchema.parse(params);

  const project = await findProjectWithOrgFlagsBySlug(organizationSlug, projectParam, user.id);
  if (!project) {
    throw new Response(undefined, {
      status: 404,
      statusText: "Project not found",
    });
  }

  const environment = await findEnvironmentBySlug(project.id, envParam, user.id);
  if (!environment) {
    throw new Response(undefined, {
      status: 404,
      statusText: "Environment not found",
    });
  }

  const presenter = new QueryPresenter();
  const { defaultQuery, history } = await presenter.call({
    organizationId: project.organizationId,
  });

  // Admins, impersonating users and ORG_ADMIN_UI grant holders can use EXPLAIN
  const isAdmin = hasAdminDisplayAccess(
    user,
    await hasOrgAdminAccess(request, user, project.organizationId)
  );

  return typedjson({
    defaultQuery,
    defaultPeriod: await getDefaultPeriod(project.organizationId),
    history,
    isAdmin,
    maxRows: env.QUERY_CLICKHOUSE_MAX_RETURNED_ROWS,
    canWatch: await canUseAlertsList({
      orgFeatureFlags: (orgFlags(project.organization) as Record<string, unknown>) ?? {},
      user,
    }),
  });
};

const ActionSchema = z.object({
  query: z.string().min(1, "Query is required"),
  scope: z.enum(["environment", "project", "organization"]),
  explain: z.enum(["true", "false"]).nullable().optional(),
  period: z.string().nullable().optional(),
  from: z.string().nullable().optional(),
  to: z.string().nullable().optional(),
});

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const user = await requireUser(request);
  const { projectParam, organizationSlug, envParam } = EnvironmentParamSchema.parse(params);

  const project = await findProjectBySlug(organizationSlug, projectParam, user.id);
  if (!project) {
    return typedjson(
      {
        error: "Project not found",
        rows: null,
        columns: null,
        stats: null,
        hiddenColumns: null,
        reachedMaxRows: null,
        explainOutput: null,
        generatedSql: null,
        periodClipped: null,
      },
      { status: 404 }
    );
  }

  const environment = await findEnvironmentBySlug(project.id, envParam, user.id);
  if (!environment) {
    return typedjson(
      {
        error: "Environment not found",
        rows: null,
        columns: null,
        stats: null,
        hiddenColumns: null,
        reachedMaxRows: null,
        explainOutput: null,
        generatedSql: null,
        periodClipped: null,
      },
      { status: 404 }
    );
  }

  const formData = await request.formData();
  const parsed = ActionSchema.safeParse({
    query: formData.get("query"),
    scope: formData.get("scope"),
    explain: formData.get("explain"),
    period: formData.get("period"),
    from: formData.get("from"),
    to: formData.get("to"),
  });

  if (!parsed.success) {
    return typedjson(
      {
        error: parsed.error.issues.map((e) => e.message).join(", "),
        rows: null,
        columns: null,
        stats: null,
        hiddenColumns: null,
        reachedMaxRows: null,
        explainOutput: null,
        generatedSql: null,
        periodClipped: null,
      },
      { status: 400 }
    );
  }

  const { query, scope, explain: explainParam, period, from, to } = parsed.data;
  // Only allow explain for admins, impersonating users and ORG_ADMIN_UI grant holders. Not
  // `hasAdminDisplayAccess`: this decides what the request may run, and "view as user" only changes
  // what is shown — the loader is what hides the EXPLAIN control.
  const explain =
    explainParam === "true" && (await hasOrgAdminAccess(request, user, project.organizationId));
  const alertAnalysis = (await canUseAlertsListForSlug(user.id, organizationSlug))
    ? { query, analysis: tryAnalyzeDashboardQuery(query) }
    : null;

  try {
    const queryResult = await executeQuery({
      name: "query-page",
      consumer: "dashboard_query",
      query,
      userAuthoredQuery: true,
      scope,
      organizationId: project.organizationId,
      projectId: project.id,
      environmentId: environment.id,
      explain,
      period,
      from,
      to,
      history: {
        source: "DASHBOARD",
        userId: user.id,
        skip: user.isImpersonating,
      },
    });

    if (!queryResult.success) {
      return typedjson(
        {
          error: queryResult.error.message,
          rows: null,
          columns: null,
          stats: null,
          hiddenColumns: null,
          reachedMaxRows: null,
          explainOutput: null,
          generatedSql: null,
          queryId: null,
          periodClipped: null,
          alertAnalysis,
        },
        { status: 400 }
      );
    }

    return typedjson({
      error: null,
      rows: queryResult.result.rows,
      columns: queryResult.result.columns,
      stats: queryResult.result.stats,
      hiddenColumns: queryResult.result.hiddenColumns ?? null,
      reachedMaxRows: queryResult.result.reachedMaxRows,
      explainOutput: queryResult.result.explainOutput ?? null,
      generatedSql: queryResult.result.generatedSql ?? null,
      queryId: queryResult.queryId,
      periodClipped: queryResult.periodClipped,
      maxQueryPeriod: queryResult.maxQueryPeriod,
      alertAnalysis,
    });
  } catch (err) {
    // Query mistakes come back as a failed result above. A thrown error is internal, and its
    // message can name database tables or hosts, so it goes to the log, not the page.
    logger.error("Query page error", { error: err });
    return typedjson(
      {
        error: "The query failed unexpectedly. Try again later.",
        rows: null,
        columns: null,
        stats: null,
        hiddenColumns: null,
        reachedMaxRows: null,
        explainOutput: null,
        generatedSql: null,
        queryId: null,
        periodClipped: null,
      },
      { status: 500 }
    );
  }
};

export const handle: Handle = {
  agentPageContext: () => sectionAgentPageContext("query"),
};

export default function Page() {
  const { defaultPeriod, defaultQuery, history, isAdmin, maxRows, canWatch } =
    useTypedLoaderData<typeof loader>();

  const organization = useOrganization();
  const project = useProject();
  const environment = useEnvironment();
  const plan = useCurrentPlan();
  const maxPeriodDays = plan?.v3Subscription?.plan?.limits?.queryPeriodDays?.number;

  // Use most recent history item if available, otherwise fall back to defaults
  const initialQuery = history.length > 0 ? history[0].query : defaultQuery;
  const initialScope = history.length > 0 ? history[0].scope : "environment";
  const initialTimeFilter =
    history.length > 0
      ? {
          period: history[0].filterPeriod ?? undefined,
          from: history[0].filterFrom ? toISOString(history[0].filterFrom) : undefined,
          to: history[0].filterTo ? toISOString(history[0].filterTo) : undefined,
        }
      : undefined;

  // Build the query action URL for this page
  const queryActionUrl = queryPath(
    { slug: organization.slug },
    { slug: project.slug },
    { slug: environment.slug }
  );

  return (
    <QueryEditor
      defaultQuery={initialQuery}
      defaultScope={initialScope}
      defaultPeriod={defaultPeriod}
      defaultTimeFilter={initialTimeFilter}
      history={history}
      isAdmin={isAdmin}
      maxRows={maxRows}
      queryActionUrl={queryActionUrl}
      mode={{ type: "standalone" }}
      maxPeriodDays={maxPeriodDays}
      watchAlertsPath={
        canWatch ? v3ProjectAlertsPath(organization, project, environment) : undefined
      }
    />
  );
}
