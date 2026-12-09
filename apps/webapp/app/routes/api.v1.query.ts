import { json } from "@remix-run/server-runtime";
import { QueryError } from "@internal/clickhouse";
import { z } from "zod";
import { createActionApiRoute, everyResource } from "~/services/routeBuilders/apiBuilder.server";
import {
  executeQuery,
  isQueryConcurrencyRejection,
  mcpQueryConcurrency,
  type QueryScope,
} from "~/services/queryService.server";
import { env as appEnv } from "~/env.server";
import { getRequestAbortSignal } from "~/services/httpAsyncStorage.server";
import { sanitizeTriggerSource } from "~/utils/triggerSource";
import { logger } from "~/services/logger.server";
import { rowsToCSV } from "~/utils/dataExport";
import { detectQueryTables } from "~/v3/detectQueryTables";
import { querySchemas } from "~/v3/querySchemas";
import { queryScopeCeilingFor, resolveQueryScope } from "~/v3/queryScope";

const BodySchema = z.object({
  query: z.string(),
  scope: z.enum(["organization", "project", "environment"]).default("environment"),
  period: z.string().nullish(),
  from: z.string().nullish(),
  to: z.string().nullish(),
  format: z.enum(["json", "csv"]).default("json"),
});

const allowedQueryTables = new Set(querySchemas.map((s) => s.name));

/** Every table the query reads, for per-table JWT-scope authorization.
 * `null` means unparseable — callers deny by default. */
function detectTables(query: string): string[] | null {
  return detectQueryTables(query, allowedQueryTables);
}

const { action, loader } = createActionApiRoute(
  {
    body: BodySchema,
    allowJWT: true,
    corsStrategy: "all",
    findResource: async () => 1,
    authorization: {
      action: "read",
      // A multi-table query reads from every detected table, so wrap with
      // everyResource: a JWT scoped to one table must not pass auth for a
      // query that also reads tables it isn't scoped to.
      resource: (_, __, ___, body) => {
        const tables = detectTables(body.query);
        // Unparseable query → deny. It must not fall through to the
        // permissive {type:"query",id:"all"} branch.
        if (tables === null) return { type: "query", id: "__unparseable__" };
        return tables.length > 0
          ? everyResource(tables.map((id) => ({ type: "query", id })))
          : { type: "query", id: "all" };
      },
    },
  },
  async ({ body, authentication, request }) => {
    const { query, scope, period, from, to, format } = body;
    const localMcp =
      appEnv.QUERY_LOCAL_MCP_LANE_ENABLED &&
      appEnv.QUERY_MCP_CONCURRENCY_LIMIT > 0 &&
      sanitizeTriggerSource(request.headers.get("x-trigger-source")) === "mcp" &&
      authentication.type === "PUBLIC_JWT" &&
      authentication.actor?.verified === true &&
      !!authentication.actor.pat;
    const env = authentication.environment;

    // The credential's own scope is the ceiling, not the body's. See queryScope.ts.
    const resolvedScope = resolveQueryScope({
      ceiling: queryScopeCeilingFor(authentication),
      requested: scope as QueryScope,
    });
    if (!resolvedScope.ok) {
      return json({ error: resolvedScope.error }, { status: 403 });
    }

    const queryResult = await executeQuery({
      name: "api-query",
      ...(localMcp
        ? { consumer: "local_mcp", concurrency: mcpQueryConcurrency(getRequestAbortSignal()) }
        : { consumer: "public_api" }),
      query,
      userAuthoredQuery: true,
      scope: resolvedScope.scope,
      organizationId: env.organization.id,
      projectId: env.project.id,
      environmentId: env.id,
      period,
      from,
      to,
      history: {
        source: "API",
      },
    });

    if (!queryResult.success) {
      // The caller left while waiting for a slot, so nobody reads this answer.
      if (queryResult.concurrencyWait?.outcome === "aborted") {
        return json({ error: queryResult.error.message }, { status: 499 });
      }
      // A concurrency rejection is "too busy", not a bad query: 429 so callers retry it
      // instead of rewriting a query that was fine.
      if (isQueryConcurrencyRejection(queryResult.error)) {
        return json({ error: queryResult.error.message }, { status: 429 });
      }

      // QueryError surfaces customer SQL problems (invalid syntax,
      // unsupported construct). Returned to the caller as 400; system
      // handles it gracefully, no alert needed.
      if (queryResult.error instanceof QueryError) {
        logger.warn("Query API error", {
          error: queryResult.error.message,
        });
        return json({ error: queryResult.error.message }, { status: 400 });
      }

      logger.error("Query API error", {
        error: queryResult.error,
      });

      return json(
        { error: "An unexpected error occurred while executing the query." },
        { status: 500 }
      );
    }

    const { result, periodClipped: _periodClipped, maxQueryPeriod: _maxQueryPeriod } = queryResult;

    if (format === "csv") {
      const csv = rowsToCSV(result.rows as Record<string, unknown>[], result.columns);

      return json({
        format: "csv",
        results: csv,
      });
    }

    return json({
      format: "json",
      results: result.rows,
    });
  }
);

export { action, loader };
