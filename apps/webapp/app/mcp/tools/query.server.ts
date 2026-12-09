import { isInvalidQueryError, QueryError } from "@internal/clickhouse";
import { logger } from "~/services/logger.server";
import { getRequestAbortSignal } from "~/services/httpAsyncStorage.server";
import {
  executeQuery,
  isQueryConcurrencyRejection,
  type QueryConcurrencyLane,
  type QueryConcurrencyWait,
} from "~/services/queryService.server";
import { env } from "~/env.server";
import { resolveQueryScope, type QueryScopeCeiling } from "~/v3/queryScope";
import { fenceUntrusted } from "../gate/fence.server";
import type { McpErrorKind } from "../gate/types";
import {
  markConcurrencyLane,
  markConcurrencyWait,
  markErrorKind,
  type McpToolContext,
  type McpToolResult,
} from "../gate/withMcpToolAuth.server";
import type { McpToolDefinition } from "../registry.server";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { agentQueryTables, queryErrorText, unknownTableText } from "./format/queryTables";
import { columnAllowedValues, formatQueryResults, formatSchemaTable } from "./format/query";
import { QueryInput, QuerySchemaInput } from "./schemas/query";
import { defineReadTool, errorResult, resolveToolEnvironment, textResult } from "./define.server";
import { ENVIRONMENT_NOT_FOUND } from "./format/toolErrors";

// Same ceiling the query route applies to a delegated (non-secret-key) credential.
const MCP_QUERY_SCOPE_CEILING: QueryScopeCeiling = "environment";

const queryTablesVisible = () => env.QUEUE_METRICS_QUERY_TABLES_VISIBLE === "1";

export async function runScopedQuery(
  environment: AuthenticatedEnvironment,
  options: {
    query: string;
    scope: "environment" | "project" | "organization";
    period?: string | null;
    from?: string | null;
    to?: string | null;
    signal?: AbortSignal;
  }
): Promise<
  (
    | { ok: true; rows: Record<string, unknown>[] }
    | { ok: false; error: string; kind: McpErrorKind; invalidQuery?: true }
  ) & { concurrencyWait?: QueryConcurrencyWait; concurrencyLane?: QueryConcurrencyLane }
> {
  const resolvedScope = resolveQueryScope({
    ceiling: MCP_QUERY_SCOPE_CEILING,
    requested: options.scope,
  });
  if (!resolvedScope.ok) return { ok: false, error: resolvedScope.error, kind: "scope_refused" };

  const maxWaitMs = env.QUERY_MCP_CONCURRENCY_MAX_WAIT_MS;
  const maxWaiters = env.QUERY_MCP_CONCURRENCY_MAX_WAITERS;
  const requestSignal = getRequestAbortSignal();
  const wait =
    maxWaitMs > 0 && maxWaiters > 0
      ? {
          maxWaitMs,
          maxWaiters,
          signal: options.signal ? AbortSignal.any([requestSignal, options.signal]) : requestSignal,
        }
      : undefined;

  const queryResult = await executeQuery({
    name: "api-query",
    consumer: "remote_mcp",
    query: options.query,
    userAuthoredQuery: true,
    scope: resolvedScope.scope,
    organizationId: environment.organizationId,
    projectId: environment.projectId,
    environmentId: environment.id,
    period: options.period,
    from: options.from,
    to: options.to,
    history: { source: "API" },
    concurrency: { lane: env.QUERY_MCP_CONCURRENCY_LIMIT > 0 ? "mcp" : "user", wait },
  });
  const concurrencyWait = queryResult.concurrencyWait;
  const withWait = {
    concurrencyLane: queryResult.concurrencyLane,
    ...(concurrencyWait ? { concurrencyWait } : {}),
  };

  if (!queryResult.success) {
    if (concurrencyWait?.outcome === "aborted") {
      return { ok: false, error: queryResult.error.message, kind: "error", ...withWait };
    }
    if (isQueryConcurrencyRejection(queryResult.error)) {
      return {
        ok: false,
        error: concurrencyWaitText(concurrencyWait, maxWaitMs) ?? queryResult.error.message,
        kind: "concurrency_limit",
        ...withWait,
      };
    }
    if (queryResult.error instanceof QueryError) {
      logger.warn("MCP query error", { error: queryResult.error.message });
      return {
        ok: false,
        error: queryErrorText(queryResult.error.message, queryTablesVisible()),
        kind: isInvalidQueryError(queryResult.error) ? "invalid_query" : "execution_failed",
        invalidQuery: true,
        ...withWait,
      };
    }
    logger.error("MCP query error", { error: queryResult.error });
    return {
      ok: false,
      error: "The query failed unexpectedly. Try again later.",
      kind: "error",
      ...withWait,
    };
  }

  return { ok: true, rows: queryResult.result.rows as Record<string, unknown>[], ...withWait };
}

function waitSeconds(ms: number): string {
  const seconds = ms / 1000;
  return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1);
}

function concurrencyWaitText(
  wait: QueryConcurrencyWait | undefined,
  maxWaitMs: number
): string | undefined {
  switch (wait?.outcome) {
    case "wait_timeout":
      return `This query did not run: this project's query slots stayed busy for ${waitSeconds(maxWaitMs)}s. It was not checked or executed. Retry the same call in a few seconds. Sending independent queries in parallel is fine; the server waits a short time for a free slot.`;
    case "waiters_full":
      return "This query did not run: this project's query slots are busy and too many other calls are already waiting for one. It was not checked or executed. Retry the same call in a few seconds.";
    case "rejected":
      return wait.reason === "global_limit"
        ? "The query service is busy right now, so this query did not run. It was not checked or executed. Retry the same call in a few seconds."
        : undefined;
    default:
      return undefined;
  }
}

export function withQueryWait(
  result: McpToolResult,
  query: { concurrencyWait?: QueryConcurrencyWait; concurrencyLane?: QueryConcurrencyLane }
): McpToolResult {
  if (query.concurrencyWait) markConcurrencyWait(result, query.concurrencyWait);
  if (query.concurrencyLane) markConcurrencyLane(result, query.concurrencyLane);
  return result;
}

export function queryResultText(
  rows: Record<string, unknown>[],
  header: string[],
  source: string
): McpToolResult {
  return textResult([...header, fenceUntrusted(formatQueryResults(rows), source)].join("\n"));
}

export const subjectEnvironment = (ctx: McpToolContext) => resolveToolEnvironment(ctx);

export const queryTools: McpToolDefinition[] = [
  defineReadTool({
    name: "get_query_schema",
    title: "Get Query Schema",
    description:
      "Get the column schema for a specific TRQL table. Available tables: 'runs' (task execution data), 'metrics' (CPU, memory, custom metrics), 'llm_metrics' (LLM token usage, costs, latency). Returns columns, types, descriptions, and allowed values for the specified table.",
    shape: QuerySchemaInput.shape,
    auth: { action: "read", subject: "query" },
    run: async (input) => {
      const tables = agentQueryTables(queryTablesVisible()).map(serializeTable);
      const table = tables.find((t) => t.name === input.table);

      if (!table) {
        return errorResult(unknownTableText(input.table, queryTablesVisible()));
      }

      return textResult(formatSchemaTable(table));
    },
  }),
  defineReadTool({
    name: "query",
    title: "Query",
    description:
      "Execute a TRQL query against your Trigger.dev data. TRQL is a SQL-style query language for analyzing runs, metrics, and LLM usage. Call the get_query_schema tool first to discover available tables and columns before writing a query.",
    shape: QueryInput.shape,
    auth: { action: "read", subject: "query" },
    thrownErrorKind: "error",
    run: async (input, ctx) => {
      const environment = await subjectEnvironment(ctx);
      if (!environment) {
        return markErrorKind(errorResult(ENVIRONMENT_NOT_FOUND), "environment_not_found");
      }

      const result = await runScopedQuery(environment, { ...input, signal: ctx.signal });
      if (!result.ok) {
        return withQueryWait(
          markErrorKind(
            errorResult(
              result.invalidQuery
                ? `${result.error}\nThe query may be invalid, or it may have hit a time or resource limit. Check it against get_query_schema, and narrow the time range or add filters, then call query again.`
                : result.error
            ),
            result.kind
          ),
          result
        );
      }

      const rowCount = result.rows.length;
      return withQueryWait(
        queryResultText(
          result.rows,
          [`## Query Results (${rowCount} row${rowCount === 1 ? "" : "s"})`, ""],
          "query"
        ),
        result
      );
    },
  }),
];

function serializeTable(table: ReturnType<typeof agentQueryTables>[number]) {
  return {
    name: table.name,
    description: table.description,
    timeColumn: table.timeConstraint,
    columns: Object.values(table.columns).map((col) => ({
      name: col.name,
      type: col.type,
      description: col.description,
      example: col.example,
      allowedValues:
        col.allowedValues && col.allowedValues.length > 0 ? columnAllowedValues(col) : undefined,
      coreColumn: col.coreColumn ? true : undefined,
    })),
  };
}
