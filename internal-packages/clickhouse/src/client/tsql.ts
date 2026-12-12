/**
 * TSQL Query Execution for ClickHouse
 *
 * This module provides a safe interface for executing TSQL queries against ClickHouse
 * with enforced WHERE clause conditions (tenant isolation + plan limits) and SQL injection protection.
 */

import type { ClickHouseSettings } from "@clickhouse/client";
import {
  collectFieldMappingValues,
  compileTSQL,
  ExposedTSQLError,
  type OutputColumnMetadata,
  sanitizeErrorMessage,
  transformResults,
  type EnforcedTableConditions,
  type FieldMappings,
  type QuerySettings,
  type TableSchema,
  type TimeRange,
  type WhereClauseCondition,
  type WindowCondition,
} from "@internal/tsql";
import { Logger } from "@trigger.dev/core/logger";
import { z } from "zod";
import { markInvalidQueryError, QueryError } from "./errors.js";
import type { ClickhouseReader, QueryStats } from "./types.js";

const logger = new Logger("tsql", "info");

export type { QueryStats };

export type { FieldMappings, TableSchema, WhereClauseCondition };

/**
 * Loads field mapping entries on demand, for mappings too large to pass whole as
 * `fieldMappings`. Values come grouped by mapping name; each call returns the entries it
 * finds for them and leaves the rest out.
 */
export type FieldMappingResolver = {
  /** Entries whose external value, lowercased, is one of `values` (the query's literals). */
  byExternalValues(values: Record<string, string[]>): Promise<FieldMappings>;
  /** Entries whose internal value is one of `values` (the mapped values in the result). */
  byInternalValues(values: Record<string, string[]>): Promise<FieldMappings>;
};

/**
 * Wraps a resolver failure so executeTSQL's catch can rethrow it as is. A failed mapping read
 * is an internal error, not a problem with the query: returned as a QueryError, its database
 * message would reach the user.
 */
class FieldMappingResolverFailure {
  constructor(readonly original: unknown) {}
}

function resolverFailed(error: unknown): never {
  throw new FieldMappingResolverFailure(error);
}

/**
 * Options for executing a TSQL query
 */
export interface ExecuteTSQLOptions<TOut extends z.ZodSchema> {
  /** The name of the operation (for logging/tracing) */
  name: string;
  /** The TSQL query string to execute */
  query: string;
  /** The Zod schema for validating output rows */
  schema: TOut;
  /** Schema registry defining allowed tables and columns */
  tableSchema: TableSchema[];
  /**
   * REQUIRED: Conditions always applied at the table level.
   * Must include tenant columns (e.g., organization_id) for multi-tenant tables.
   * Applied to every table reference including subqueries, CTEs, and JOINs.
   *
   * @example
   * ```typescript
   * {
   *   // Tenant isolation
   *   organization_id: { op: "eq", value: "org_123" },
   *   project_id: { op: "eq", value: "proj_456" },
   *   environment_id: { op: "eq", value: "env_789" },
   *   // Plan-based time limit
   *   triggered_at: { op: "gte", value: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) }
   * }
   * ```
   */
  enforcedWhereClause: Record<string, WhereClauseCondition | undefined>;
  /** Optional ClickHouse query settings */
  clickhouseSettings?: ClickHouseSettings;
  /** Optional TSQL query settings (maxRows, timezone, etc.) */
  querySettings?: Partial<QuerySettings>;
  /**
   * Whether to transform result values using the schema's valueMap
   * When enabled, internal ClickHouse values (e.g., 'COMPLETED_SUCCESSFULLY')
   * are converted to user-friendly display names (e.g., 'Completed')
   * @default true
   */
  transformValues?: boolean;
  /**
   * Runtime field mappings for dynamic value translation.
   * Maps internal ClickHouse values to external user-facing values.
   *
   * @example
   * ```typescript
   * {
   *   project: { "cm12345": "my-project-ref" },
   * }
   * ```
   */
  fieldMappings?: FieldMappings;
  /**
   * Loads field mappings on demand instead of `fieldMappings`: the entries for the values
   * the query compares mapped columns with (before compiling), and the entries for the
   * mapped values in the result (before transforming it). Both are bounded by the query,
   * not by the size of the mappings.
   */
  fieldMappingResolver?: FieldMappingResolver;
  /**
   * Run EXPLAIN instead of executing the query.
   * Returns the ClickHouse execution plan with index information.
   * Should only be used by admins for debugging query performance.
   * @default false
   */
  explain?: boolean;
  /**
   * Fallback WHERE conditions to apply when the user hasn't filtered on a column.
   * Key is the column name, value is the fallback condition.
   * These are applied at the AST level (top-level query only).
   *
   * @example
   * ```typescript
   * // Apply triggered_at >= 7 days ago if user doesn't filter on triggered_at
   * whereClauseFallback: {
   *   triggered_at: { op: 'gte', value: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) }
   * }
   * ```
   */
  whereClauseFallback?: Record<string, WhereClauseCondition>;
  /**
   * Time range for `timeBucket()` interval calculation.
   * When provided, `timeBucket()` uses this to determine the appropriate bucket size
   * based on the span of the time range.
   */
  timeRange?: TimeRange;
  /**
   * Opt-in: emit rows for empty time buckets in a top-level time-bucketed query
   * (counters zero-fill, gauges carry forward). Off by default.
   */
  fillGaps?: boolean;
  /**
   * Floor for the `timeBucket()` interval, in seconds. Widens buckets past what the range
   * would pick, for series whose samples are too sparse to read at that width.
   */
  minBucketSeconds?: number;
  /** Per-table [from, to) windows enforced at every reference to the table. */
  windowConditions?: WindowCondition[];
  /** Conditions applied only to the named table, at every reference to it. */
  enforcedTableConditions?: EnforcedTableConditions;
  /**
   * Set when `query` was written by whoever made the request rather than by us.
   * A rejection of their SQL is then their mistake, not a bug on our side.
   */
  userAuthoredQuery?: boolean;
}

/**
 * Successful result from TSQL query execution
 */
export interface TSQLQuerySuccess<T> {
  rows: T[];
  columns: OutputColumnMetadata[];
  stats: QueryStats;
  /**
   * Columns that were hidden when SELECT * was used.
   * Only populated when SELECT * is transformed to core columns only.
   */
  hiddenColumns?: string[];
  /**
   * Whether the result count equals the maxRows limit.
   * When true, the results may be truncated and more rows may exist.
   */
  reachedMaxRows: boolean;
  /**
   * The raw EXPLAIN output from ClickHouse.
   * Only populated when `explain: true` is passed.
   */
  explainOutput?: string;
  /**
   * The generated ClickHouse SQL query.
   * Only populated when `explain: true` is passed.
   */
  generatedSql?: string;
}

/**
 * Result type for TSQL query execution
 */
export type TSQLQueryResult<T> = [QueryError, null] | [null, TSQLQuerySuccess<T>];

/**
 * Execute a TSQL query against ClickHouse
 *
 * This function:
 * 1. Compiles the TSQL query to ClickHouse SQL (parse, validate, inject enforced WHERE clauses)
 * 2. Executes the query and returns validated results
 *
 * @example
 * ```typescript
 * const [error, rows] = await executeTSQL(reader, {
 *   name: "get_task_runs",
 *   query: "SELECT id, status FROM task_runs WHERE status = 'completed' ORDER BY created_at DESC LIMIT 100",
 *   schema: z.object({ id: z.string(), status: z.string() }),
 *   tableSchema: [taskRunsSchema],
 *   enforcedWhereClause: {
 *     organization_id: { op: "eq", value: "org_123" },
 *     project_id: { op: "eq", value: "proj_456" },
 *     environment_id: { op: "eq", value: "env_789" },
 *   },
 * });
 * ```
 */
export async function executeTSQL<TOut extends z.ZodSchema>(
  reader: ClickhouseReader,
  options: ExecuteTSQLOptions<TOut>
): Promise<TSQLQueryResult<z.output<TOut>>> {
  const shouldTransformValues = options.transformValues ?? true;
  const isExplain = options.explain ?? false;
  const maxRows = options.querySettings?.maxRows;

  let generatedSql: string | undefined;

  try {
    // 1. Compile the TSQL query to ClickHouse SQL
    // Pass maxRows + 1 to fetch one extra row for overflow detection
    const compiledSettings =
      maxRows !== undefined
        ? { ...options.querySettings, maxRows: maxRows + 1 }
        : options.querySettings;

    const compileOptions = {
      tableSchema: options.tableSchema,
      enforcedWhereClause: options.enforcedWhereClause,
      settings: compiledSettings,
      fieldMappings: options.fieldMappings,
      whereClauseFallback: options.whereClauseFallback,
      timeRange: options.timeRange,
      fillGaps: options.fillGaps,
      minBucketSeconds: options.minBucketSeconds,
      windowConditions: options.windowConditions,
      enforcedTableConditions: options.enforcedTableConditions,
    };
    let compiled = compileTSQL(options.query, compileOptions);

    // The first compile names the mapped literals; load just those and compile again.
    const resolver = options.fieldMappingResolver;
    const literals = compiled.fieldMappingLiterals;
    if (resolver && literals) {
      const fieldMappings = await resolver.byExternalValues(literals).catch(resolverFailed);
      compiled = compileTSQL(options.query, { ...compileOptions, fieldMappings });
    }

    const { sql, params, columns, hiddenColumns } = compiled;

    generatedSql = sql;

    // A correlated subquery could read outer-row columns the printer never resolved
    const settings = { ...options.clickhouseSettings, allow_experimental_correlated_subqueries: 0 };

    // 2. Execute the query (or EXPLAIN) with stats
    const queryToExecute = isExplain ? `EXPLAIN indexes = 1 ${sql}` : sql;

    const queryFn = reader.queryWithStats({
      name: isExplain ? `${options.name}-explain` : options.name,
      query: queryToExecute,
      params: z.record(z.string(), z.any()),
      // EXPLAIN returns rows with an 'explain' column
      schema: isExplain ? z.object({ explain: z.string() }) : options.schema,
      settings,
      userAuthoredQuery: options.userAuthoredQuery,
    });

    const [error, result] = await queryFn(params);

    if (error) {
      // Sanitize error message to show TSQL names instead of ClickHouse internals
      const sanitizedMessage = sanitizeErrorMessage(error.message, options.tableSchema);
      return [
        new QueryError(sanitizedMessage, { query: options.query }, error.clickhouseErrorType),
        null,
      ];
    }

    const { rows, stats } = result;

    // Handle EXPLAIN mode - run multiple explain types and combine outputs
    if (isExplain) {
      const explainRows = rows as Array<{ explain: string }>;
      const indexesOutput = explainRows.map((r) => r.explain).join("\n");

      // Run additional explain queries for more comprehensive output
      const explainTypes = [
        { name: "ESTIMATE", query: `EXPLAIN ESTIMATE ${sql}` },
        { name: "PIPELINE", query: `EXPLAIN PIPELINE ${sql}` },
      ];

      const additionalOutputs: string[] = [];

      for (const explainType of explainTypes) {
        try {
          const additionalQueryFn = reader.queryWithStats({
            name: `${options.name}-explain-${explainType.name.toLowerCase()}`,
            query: explainType.query,
            params: z.record(z.string(), z.any()),
            schema: z.object({ explain: z.string() }),
            settings,
            userAuthoredQuery: options.userAuthoredQuery,
          });

          const [additionalError, additionalResult] = await additionalQueryFn(params);

          if (!additionalError && additionalResult) {
            const additionalRows = additionalResult.rows as Array<{ explain: string }>;
            const output = additionalRows.map((r) => r.explain).join("\n");
            additionalOutputs.push(`── ${explainType.name} ──\n${output}`);
          }
        } catch {
          // Ignore errors from additional explain queries
        }
      }

      // Combine all explain outputs
      const combinedOutput = ["── INDEXES ──", indexesOutput, "", ...additionalOutputs].join("\n");

      return [
        null,
        {
          rows: [] as z.output<TOut>[],
          columns: [],
          stats,
          hiddenColumns,
          reachedMaxRows: false,
          explainOutput: combinedOutput,
          generatedSql,
        },
      ];
    }

    // Determine if we exceeded maxRows (we fetched maxRows + 1 to detect overflow)
    const reachedMaxRows = maxRows !== undefined && rows !== undefined && rows.length > maxRows;

    // Remove the overflow row if we got one (pop is O(1), slice would be O(n))
    const finalRows = rows ?? [];
    if (reachedMaxRows) {
      finalRows.pop();
    }

    // Build the result, including hiddenColumns if present
    const baseResult = { columns, stats, hiddenColumns, reachedMaxRows };

    // 3. Transform result values if enabled
    if (shouldTransformValues && finalRows.length > 0) {
      let fieldMappings = options.fieldMappings;
      if (resolver) {
        const values = collectFieldMappingValues(
          finalRows as Record<string, unknown>[],
          options.tableSchema
        );
        fieldMappings =
          Object.keys(values).length > 0
            ? await resolver.byInternalValues(values).catch(resolverFailed)
            : {};
      }
      const transformedRows = transformResults(
        finalRows as Record<string, unknown>[],
        options.tableSchema,
        { fieldMappings }
      );
      return [null, { rows: transformedRows as z.output<TOut>[], ...baseResult }];
    }

    return [null, { rows: finalRows as z.output<TOut>[], ...baseResult }];
  } catch (error) {
    // A failed mapping read is not the query's error (see FieldMappingResolverFailure).
    if (error instanceof FieldMappingResolverFailure) {
      throw error.original;
    }

    const errorMessage = error instanceof Error ? error.message : "Unknown error";

    const logFields = {
      name: options.name,
      error: { name: error instanceof Error ? error.name : "UnknownError" },
    };

    const callerWroteABadQuery = options.userAuthoredQuery && error instanceof ExposedTSQLError;

    if (callerWroteABadQuery) {
      logger.warn("[TSQL] Invalid query", logFields);
    } else {
      logger.error("[TSQL] Query error", logFields);
    }

    // Sanitize error message to show TSQL names instead of ClickHouse internals
    const sanitizedMessage = sanitizeErrorMessage(errorMessage, options.tableSchema);

    if (error instanceof Error) {
      const queryError = new QueryError(sanitizedMessage, { query: options.query });
      return [callerWroteABadQuery ? markInvalidQueryError(queryError) : queryError, null];
    }
    return [new QueryError("Unknown error executing TSQL query", { query: options.query }), null];
  }
}

/**
 * Create a reusable TSQL query executor bound to specific table schemas
 *
 * @example
 * ```typescript
 * const tsqlExecutor = createTSQLExecutor(reader, [taskRunsSchema, taskEventsSchema]);
 *
 * const [error, rows] = await tsqlExecutor.execute({
 *   name: "get_task_runs",
 *   query: "SELECT * FROM task_runs LIMIT 10",
 *   schema: taskRunRowSchema,
 *   enforcedWhereClause: {
 *     organization_id: { op: "eq", value: "org_123" },
 *     project_id: { op: "eq", value: "proj_456" },
 *     environment_id: { op: "eq", value: "env_789" },
 *   },
 * });
 * ```
 */
export function createTSQLExecutor(reader: ClickhouseReader, tableSchema: TableSchema[]) {
  return {
    execute: <TOut extends z.ZodSchema>(
      options: Omit<ExecuteTSQLOptions<TOut>, "tableSchema">
    ): Promise<TSQLQueryResult<z.output<TOut>>> => {
      return executeTSQL(reader, { ...options, tableSchema });
    },
  };
}
