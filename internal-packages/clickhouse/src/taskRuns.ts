import type { ClickHouseSettings } from "@clickhouse/client";
import { z } from "zod";
import type { ClickhouseReader, ClickhouseWriter } from "./client/types.js";

export const TaskRunV2 = z.object({
  environment_id: z.string(),
  organization_id: z.string(),
  project_id: z.string(),
  run_id: z.string(),
  updated_at: z.number().int(),
  created_at: z.number().int(),
  queue_timestamp: z.number().int().nullish(),
  status: z.string(),
  environment_type: z.string(),
  friendly_id: z.string(),
  attempt: z.number().int().default(1),
  engine: z.string(),
  task_identifier: z.string(),
  queue: z.string(),
  schedule_id: z.string(),
  batch_id: z.string(),
  completed_at: z.number().int().nullish(),
  started_at: z.number().int().nullish(),
  executed_at: z.number().int().nullish(),
  delay_until: z.number().int().nullish(),
  queued_at: z.number().int().nullish(),
  expired_at: z.number().int().nullish(),
  usage_duration_ms: z.number().int().default(0),
  cost_in_cents: z.number().default(0),
  base_cost_in_cents: z.number().default(0),
  output: z.unknown(),
  error: z.unknown(),
  error_fingerprint: z.string().default(""),
  tags: z.array(z.string()).default([]),
  task_version: z.string(),
  sdk_version: z.string(),
  cli_version: z.string(),
  machine_preset: z.string(),
  root_run_id: z.string(),
  parent_run_id: z.string(),
  depth: z.number().int().default(0),
  span_id: z.string(),
  trace_id: z.string(),
  idempotency_key: z.string(),
  idempotency_key_user: z.string().default(""),
  idempotency_key_scope: z.string().default(""),
  expiration_ttl: z.string(),
  is_test: z.boolean().default(false),
  concurrency_key: z.string().default(""),
  bulk_action_group_ids: z.array(z.string()).default([]),
  worker_queue: z.string().default(""),
  region: z.string().default(""),
  plan_type: z.string().default(""),
  max_duration_in_seconds: z.number().int().nullish(),
  trigger_source: z.string().default(""),
  root_trigger_source: z.string().default(""),
  task_kind: z.string().default(""),
  is_warm_start: z.boolean().nullish(),
  external_deployment_id: z.string().default(""),
  worker_cell: z.string().default(""),
  worker_lane: z.string().default(""),
  buffer_item_count: z.number().int().default(0),
  buffer_key: z.string().default(""),
  replayed_from_friendly_id: z.string().default(""),
  _version: z.string(),
  _is_deleted: z.number().int().default(0),
});

export type TaskRunV2 = z.input<typeof TaskRunV2>;

// Column order for compact format - must match ClickHouse table schema
export const TASK_RUN_COLUMNS = [
  "environment_id",
  "organization_id",
  "project_id",
  "run_id",
  "updated_at",
  "created_at",
  "queue_timestamp",
  "status",
  "environment_type",
  "friendly_id",
  "attempt",
  "engine",
  "task_identifier",
  "queue",
  "schedule_id",
  "batch_id",
  "completed_at",
  "started_at",
  "executed_at",
  "delay_until",
  "queued_at",
  "expired_at",
  "usage_duration_ms",
  "cost_in_cents",
  "base_cost_in_cents",
  "output",
  "error",
  "error_fingerprint",
  "tags",
  "task_version",
  "sdk_version",
  "cli_version",
  "machine_preset",
  "root_run_id",
  "parent_run_id",
  "depth",
  "span_id",
  "trace_id",
  "idempotency_key",
  "idempotency_key_user",
  "idempotency_key_scope",
  "expiration_ttl",
  "is_test",
  "_version",
  "_is_deleted",
  "concurrency_key",
  "bulk_action_group_ids",
  "worker_queue",
  "region",
  "plan_type",
  "max_duration_in_seconds",
  "trigger_source",
  "root_trigger_source",
  "task_kind",
  "is_warm_start",
  "external_deployment_id",
  "worker_cell",
  "worker_lane",
  "buffer_item_count",
  "buffer_key",
  "replayed_from_friendly_id",
] as const;

export type TaskRunColumnName = (typeof TASK_RUN_COLUMNS)[number];

// Type-safe column indices generated from TASK_RUN_COLUMNS
// This ensures indices stay in sync with column order automatically
export const TASK_RUN_INDEX = Object.fromEntries(
  TASK_RUN_COLUMNS.map((col, idx) => [col, idx])
) as { readonly [K in TaskRunColumnName]: number };

/**
 * Type mapping from column name to its type in TaskRunInsertArray.
 * This enables type-safe field access without manual casting.
 */
export type TaskRunFieldTypes = {
  environment_id: string;
  organization_id: string;
  project_id: string;
  run_id: string;
  updated_at: number;
  created_at: number;
  queue_timestamp: number | null;
  status: string;
  environment_type: string;
  friendly_id: string;
  attempt: number;
  engine: string;
  task_identifier: string;
  queue: string;
  schedule_id: string;
  batch_id: string;
  completed_at: number | null;
  started_at: number | null;
  executed_at: number | null;
  delay_until: number | null;
  queued_at: number | null;
  expired_at: number | null;
  usage_duration_ms: number;
  cost_in_cents: number;
  base_cost_in_cents: number;
  output: { data: unknown };
  error: { data: unknown };
  error_fingerprint: string;
  tags: string[];
  task_version: string;
  sdk_version: string;
  cli_version: string;
  machine_preset: string;
  root_run_id: string;
  parent_run_id: string;
  depth: number;
  span_id: string;
  trace_id: string;
  idempotency_key: string;
  idempotency_key_user: string;
  idempotency_key_scope: string;
  expiration_ttl: string;
  is_test: boolean;
  _version: string;
  _is_deleted: number;
  concurrency_key: string;
  bulk_action_group_ids: string[];
  worker_queue: string;
  region: string;
  plan_type: string;
  max_duration_in_seconds: number | null;
  trigger_source: string;
  root_trigger_source: string;
  task_kind: string;
  is_warm_start: boolean | null;
  external_deployment_id: string;
  worker_cell: string;
  worker_lane: string;
  buffer_item_count: number;
  buffer_key: string;
  replayed_from_friendly_id: string;
};

/**
 * Type-safe accessor for TaskRunInsertArray fields.
 * Returns the correct type for each field without manual casting.
 *
 * @example
 * const orgId = getTaskRunField(run, "organization_id"); // type: string
 * const createdAt = getTaskRunField(run, "created_at"); // type: number
 */
export function getTaskRunField<K extends TaskRunColumnName>(
  run: TaskRunInsertArray,
  field: K
): TaskRunFieldTypes[K] {
  return run[TASK_RUN_INDEX[field]] as TaskRunFieldTypes[K];
}

/**
 * Compose a globally-comparable ReplacingMergeTree version for task_runs_v2
 * when the same run can be replicated from more than one Postgres producer.
 *
 * Each producer has its own, mutually-incomparable LSN space, so the raw
 * LSN-derived version cannot be compared across producers. We reserve the top
 * 8 bits for an `originGeneration` epoch (monotonic across producers: the more
 * authoritative / later-cutover producer gets the higher generation) and keep
 * the producer's own LSN in the low 56 bits to preserve in-producer ordering.
 *
 * Self-host single-DB never calls this (one producer => generation is constant
 * and the existing raw LSN path is sufficient); the split gate skips it.
 */
export function composeTaskRunVersion(opts: {
  originGeneration: number;
  lsnVersion: bigint;
}): bigint {
  const gen = BigInt(opts.originGeneration);
  if (gen < BigInt(0) || gen > BigInt(0xff)) {
    throw new Error(`originGeneration out of range (0-255): ${opts.originGeneration}`);
  }
  const LSN_BITS = BigInt(56);
  const LSN_MASK = (BigInt(1) << LSN_BITS) - BigInt(1); // low 56 bits
  return (gen << LSN_BITS) | (opts.lsnVersion & LSN_MASK);
}

export function insertTaskRunsCompactArrays(ch: ClickhouseWriter, settings?: ClickHouseSettings) {
  return ch.insertCompactRaw({
    name: "insertTaskRunsCompactArrays",
    table: "trigger_dev.task_runs_v2",
    columns: TASK_RUN_COLUMNS,
    settings: {
      enable_json_type: 1,
      type_json_skip_duplicated_paths: 1,
      input_format_json_infer_array_of_dynamic_from_array_of_different_types: 1,
      ...settings,
    },
  });
}

// Object-based insert function for tests and non-performance-critical code
export function insertTaskRuns(ch: ClickhouseWriter, settings?: ClickHouseSettings) {
  return ch.insert({
    name: "insertTaskRuns",
    table: "trigger_dev.task_runs_v2",
    schema: TaskRunV2,
    settings: {
      enable_json_type: 1,
      type_json_skip_duplicated_paths: 1,
      input_format_json_infer_array_of_dynamic_from_array_of_different_types: 1,
      ...settings,
    },
  });
}

export const RawTaskRunPayloadV1 = z.object({
  run_id: z.string(),
  created_at: z.number().int(),
  payload: z.unknown(),
});

export type RawTaskRunPayloadV1 = z.infer<typeof RawTaskRunPayloadV1>;

export const PAYLOAD_COLUMNS = ["run_id", "created_at", "payload"] as const;

export type PayloadColumnName = (typeof PAYLOAD_COLUMNS)[number];

// Type-safe column indices generated from PAYLOAD_COLUMNS
export const PAYLOAD_INDEX = Object.fromEntries(PAYLOAD_COLUMNS.map((col, idx) => [col, idx])) as {
  readonly [K in PayloadColumnName]: number;
};

/**
 * Type mapping from column name to its type in PayloadInsertArray.
 */
export type PayloadFieldTypes = {
  run_id: string;
  created_at: number;
  payload: { data: unknown };
};

/**
 * Type-safe accessor for PayloadInsertArray fields.
 * Returns the correct type for each field without manual casting.
 */
export function getPayloadField<K extends PayloadColumnName>(
  payload: PayloadInsertArray,
  field: K
): PayloadFieldTypes[K] {
  return payload[PAYLOAD_INDEX[field]] as PayloadFieldTypes[K];
}

/**
 * Type-safe tuple representing a task run insert array.
 * Order matches TASK_RUN_COLUMNS exactly.
 */
export type TaskRunInsertArray = [
  environment_id: string,
  organization_id: string,
  project_id: string,
  run_id: string,
  updated_at: number,
  created_at: number,
  queue_timestamp: number | null,
  status: string,
  environment_type: string,
  friendly_id: string,
  attempt: number,
  engine: string,
  task_identifier: string,
  queue: string,
  schedule_id: string,
  batch_id: string,
  completed_at: number | null,
  started_at: number | null,
  executed_at: number | null,
  delay_until: number | null,
  queued_at: number | null,
  expired_at: number | null,
  usage_duration_ms: number,
  cost_in_cents: number,
  base_cost_in_cents: number,
  output: { data: unknown },
  error: { data: unknown },
  error_fingerprint: string,
  tags: string[],
  task_version: string,
  sdk_version: string,
  cli_version: string,
  machine_preset: string,
  root_run_id: string,
  parent_run_id: string,
  depth: number,
  span_id: string,
  trace_id: string,
  idempotency_key: string,
  idempotency_key_user: string,
  idempotency_key_scope: string,
  expiration_ttl: string,
  is_test: boolean,
  _version: string,
  _is_deleted: number,
  concurrency_key: string,
  bulk_action_group_ids: string[],
  worker_queue: string,
  region: string,
  plan_type: string,
  max_duration_in_seconds: number | null,
  trigger_source: string,
  root_trigger_source: string,
  task_kind: string,
  is_warm_start: boolean | null,
  external_deployment_id: string,
  worker_cell: string,
  worker_lane: string,
  buffer_item_count: number,
  buffer_key: string,
  replayed_from_friendly_id: string,
];

/**
 * Type-safe tuple representing a payload insert array.
 * Order matches PAYLOAD_COLUMNS exactly.
 */
export type PayloadInsertArray = [run_id: string, created_at: number, payload: { data: unknown }];

export function insertRawTaskRunPayloadsCompactArrays(
  ch: ClickhouseWriter,
  settings?: ClickHouseSettings
) {
  return ch.insertCompactRaw({
    name: "insertRawTaskRunPayloadsCompactArrays",
    table: "trigger_dev.raw_task_runs_payload_v1",
    columns: PAYLOAD_COLUMNS,
    settings: {
      async_insert: 1,
      wait_for_async_insert: 0,
      async_insert_max_data_size: "1000000",
      async_insert_busy_timeout_ms: 1000,
      enable_json_type: 1,
      type_json_skip_duplicated_paths: 1,
      input_format_json_infer_array_of_dynamic_from_array_of_different_types: 1,
      ...settings,
    },
  });
}

// Object-based insert function for tests and non-performance-critical code
export function insertRawTaskRunPayloads(ch: ClickhouseWriter, settings?: ClickHouseSettings) {
  return ch.insert({
    name: "insertRawTaskRunPayloads",
    table: "trigger_dev.raw_task_runs_payload_v1",
    schema: RawTaskRunPayloadV1,
    settings: {
      async_insert: 1,
      wait_for_async_insert: 0,
      async_insert_max_data_size: "1000000",
      async_insert_busy_timeout_ms: 1000,
      enable_json_type: 1,
      type_json_skip_duplicated_paths: 1,
      input_format_json_infer_array_of_dynamic_from_array_of_different_types: 1,
      ...settings,
    },
  });
}

export const TaskRunV2QueryResult = z.object({
  run_id: z.string(),
});

export type TaskRunV2QueryResult = z.infer<typeof TaskRunV2QueryResult>;

// Adds the created_at timestamp (ms since epoch) needed to build composite
// keyset cursors over (created_at, run_id) — see runsRepository.server.ts.
// Returned as a JSON number because the client sets
// output_format_json_quote_64bit_integers: 0. Kept separate from
// TaskRunV2QueryResult so run_id-only consumers aren't forced to select a
// column they don't need.
export const TaskRunListQueryResult = z.object({
  run_id: z.string(),
  created_at_ms: z.number().int(),
});

export type TaskRunListQueryResult = z.infer<typeof TaskRunListQueryResult>;

export function getTaskRunsQueryBuilder(ch: ClickhouseReader, settings?: ClickHouseSettings) {
  return ch.queryBuilder({
    name: "getTaskRuns",
    baseQuery:
      "SELECT run_id, toUnixTimestamp64Milli(created_at) AS created_at_ms FROM trigger_dev.task_runs_v2 FINAL",
    schema: TaskRunListQueryResult,
    settings,
  });
}

/**
 * Lookup builder for the run-engine `PendingVersionSystem`. Returns `run_id`
 * and `created_at_ms` from `task_runs_v2`, the row's `(created_at, run_id)`
 * keyset position. No `FINAL` — the run-engine re-validates each candidate
 * against Postgres by primary key, so a stale `PENDING_VERSION` row from a
 * not-yet-merged part is harmless (the keyset cursor pages past it) and
 * `FINAL` would be too expensive for this hot path.
 */
export function getPendingVersionIdsQueryBuilder(
  ch: ClickhouseReader,
  settings?: ClickHouseSettings
) {
  return ch.queryBuilder({
    name: "getPendingVersionIds",
    baseQuery:
      "SELECT run_id, toUnixTimestamp64Milli(created_at) AS created_at_ms FROM trigger_dev.task_runs_v2",
    schema: TaskRunListQueryResult,
    settings,
  });
}

export function getTaskRunsCountQueryBuilder(ch: ClickhouseReader, settings?: ClickHouseSettings) {
  return ch.queryBuilder({
    name: "getTaskRunsCount",
    baseQuery: "SELECT count() as count FROM trigger_dev.task_runs_v2 FINAL",
    schema: z.object({
      count: z.number().int(),
    }),
    settings,
  });
}

export const TaskRunExistsQueryResult = z.object({
  run_exists: z.number().int(),
});

export type TaskRunExistsQueryResult = z.infer<typeof TaskRunExistsQueryResult>;

// Empty-state existence probe. No FINAL (a stale/dup row still answers "a run exists").
// Callers must filter organization_id + project_id + environment_id (the sort-key prefix).
export function getTaskRunExistsQueryBuilder(ch: ClickhouseReader, settings?: ClickHouseSettings) {
  return ch.queryBuilder({
    name: "getTaskRunExists",
    baseQuery: "SELECT 1 AS run_exists FROM trigger_dev.task_runs_v2",
    schema: TaskRunExistsQueryResult,
    settings,
  });
}

export const TaskRunTagsQueryResult = z.object({
  tag: z.string(),
});

export type TaskRunTagsQueryResult = z.infer<typeof TaskRunTagsQueryResult>;

export function getTaskRunTagsQueryBuilder(ch: ClickhouseReader, settings?: ClickHouseSettings) {
  return ch.queryBuilder({
    name: "getTaskRunTags",
    baseQuery: "SELECT DISTINCT arrayJoin(tags) as tag FROM trigger_dev.task_runs_v2",
    schema: TaskRunTagsQueryResult,
    settings,
  });
}

export const TaskActivityQueryResult = z.object({
  task_identifier: z.string(),
  status: z.string(),
  day: z.string(),
  count: z.number().int(),
});

export type TaskActivityQueryResult = z.infer<typeof TaskActivityQueryResult>;

export const TaskActivityQueryParams = z.object({
  organizationId: z.string(),
  projectId: z.string(),
  environmentId: z.string(),
  days: z.number().int(),
});

export function getTaskActivityQueryBuilder(ch: ClickhouseReader, settings?: ClickHouseSettings) {
  return ch.query({
    name: "getTaskActivity",
    query: `
      SELECT
          task_identifier,
          status,
          toDate(created_at) as day,
          count() as count
      FROM trigger_dev.task_runs_v2 FINAL
      WHERE
          organization_id = {organizationId: String}
          AND project_id = {projectId: String}
          AND environment_id = {environmentId: String}
          AND created_at >= today() - {days: Int64}
          AND _is_deleted = 0
      GROUP BY
          task_identifier,
          status,
          day
      ORDER BY
          task_identifier ASC,
          day ASC,
          status ASC
    `,
    schema: TaskActivityQueryResult,
    params: TaskActivityQueryParams,
    settings,
  });
}

export const CurrentRunningStatsQueryResult = z.object({
  task_identifier: z.string(),
  status: z.string(),
  count: z.number().int(),
});

export type CurrentRunningStatsQueryResult = z.infer<typeof CurrentRunningStatsQueryResult>;

export const CurrentRunningStatsQueryParams = z.object({
  organizationId: z.string(),
  projectId: z.string(),
  environmentId: z.string(),
  days: z.number().int(),
});

export function getCurrentRunningStats(ch: ClickhouseReader, settings?: ClickHouseSettings) {
  return ch.query({
    name: "getCurrentRunningStats",
    query: `
    SELECT
        task_identifier,
        status,
        count() as count
    FROM trigger_dev.task_runs_v2 FINAL
    WHERE
        organization_id = {organizationId: String}
        AND project_id = {projectId: String}
        AND environment_id = {environmentId: String}
        AND status IN ('PENDING', 'WAITING_FOR_DEPLOY', 'WAITING_TO_RESUME', 'QUEUED', 'EXECUTING', 'DELAYED')
        AND _is_deleted = 0
        AND created_at >= now() - INTERVAL {days: Int64} DAY
    GROUP BY
        task_identifier,
        status
    ORDER BY
        task_identifier ASC
    `,
    schema: CurrentRunningStatsQueryResult,
    params: CurrentRunningStatsQueryParams,
    settings,
  });
}

export const ChildRunStatusCountsQueryResult = z.object({
  root_run_id: z.string(),
  status: z.string(),
  count: z.number().int(),
});

export type ChildRunStatusCountsQueryResult = z.infer<typeof ChildRunStatusCountsQueryResult>;

export const ChildRunStatusCountsQueryParams = z.object({
  organizationId: z.string(),
  projectId: z.string(),
  environmentId: z.string(),
  rootRunIds: z.array(z.string()).min(1),
  since: z.number().int(),
});

export function getChildRunStatusCounts(ch: ClickhouseReader, settings?: ClickHouseSettings) {
  return ch.query({
    name: "getChildRunStatusCounts",
    query: `
    SELECT
        root_run_id,
        status,
        count() as count
    FROM trigger_dev.task_runs_v2 FINAL
    WHERE
        organization_id = {organizationId: String}
        AND project_id = {projectId: String}
        AND environment_id = {environmentId: String}
        AND root_run_id IN {rootRunIds: Array(String)}
        AND created_at >= fromUnixTimestamp64Milli({since: Int64})
        AND _is_deleted = 0
    GROUP BY
        root_run_id,
        status
    ORDER BY
        root_run_id ASC,
        status ASC
    `,
    schema: ChildRunStatusCountsQueryResult,
    params: ChildRunStatusCountsQueryParams,
    settings,
  });
}

export const LatestReplaysQueryResult = z.object({
  replayed_from_friendly_id: z.string(),
  friendly_id: z.string(),
  status: z.string(),
});

export type LatestReplaysQueryResult = z.infer<typeof LatestReplaysQueryResult>;

export const LatestReplaysQueryParams = z.object({
  organizationId: z.string(),
  projectId: z.string(),
  environmentId: z.string(),
  replayedFromFriendlyIds: z.array(z.string()).min(1),
  since: z.number().int(),
});

/**
 * The latest replay in the same environment of each given run.
 * A replay is created after its original, so `since` is at most the oldest original's created_at.
 * `replayed_from_friendly_id` never changes after insert, so it is safe in PREWHERE with FINAL.
 */
export function getLatestReplays(ch: ClickhouseReader, settings?: ClickHouseSettings) {
  return ch.query({
    name: "getLatestReplays",
    query: `
    SELECT
        replayed_from_friendly_id,
        argMax(friendly_id, (created_at, run_id)) AS friendly_id,
        argMax(status, (created_at, run_id)) AS status
    FROM trigger_dev.task_runs_v2 FINAL
    PREWHERE replayed_from_friendly_id IN {replayedFromFriendlyIds: Array(String)}
    WHERE
        organization_id = {organizationId: String}
        AND project_id = {projectId: String}
        AND environment_id = {environmentId: String}
        AND created_at >= fromUnixTimestamp64Milli({since: Int64})
        AND _is_deleted = 0
    GROUP BY replayed_from_friendly_id
    `,
    schema: LatestReplaysQueryResult,
    params: LatestReplaysQueryParams,
    settings,
  });
}

export const AverageDurationsQueryResult = z.object({
  task_identifier: z.string(),
  duration: z.number(),
});

export type AverageDurationsQueryResult = z.infer<typeof AverageDurationsQueryResult>;

export const AverageDurationsQueryParams = z.object({
  organizationId: z.string(),
  projectId: z.string(),
  environmentId: z.string(),
  days: z.number().int(),
});

export function getAverageDurations(ch: ClickhouseReader, settings?: ClickHouseSettings) {
  return ch.query({
    name: "getAverageDurations",
    query: `
    SELECT
        task_identifier,
        avg(toUnixTimestamp(completed_at) - toUnixTimestamp(started_at)) as duration
    FROM trigger_dev.task_runs_v2 FINAL
    WHERE
        organization_id = {organizationId: String}
        AND project_id = {projectId: String}
        AND environment_id = {environmentId: String}
        AND created_at >= today() - {days: Int64}
        AND status IN ('COMPLETED_SUCCESSFULLY', 'COMPLETED_WITH_ERRORS')
        AND started_at IS NOT NULL
        AND completed_at IS NOT NULL
        AND _is_deleted = 0
    GROUP BY
        task_identifier
    `,
    schema: AverageDurationsQueryResult,
    params: AverageDurationsQueryParams,
    settings,
  });
}

export const TaskUsageByOrganizationQueryResult = z.object({
  task_identifier: z.string(),
  run_count: z.number(),
  average_duration: z.number(),
  total_duration: z.number(),
  average_cost: z.number(),
  total_cost: z.number(),
  total_base_cost: z.number(),
});

export const TaskUsageByOrganizationQueryParams = z.object({
  startTime: z.number().int(),
  endTime: z.number().int(),
  organizationId: z.string(),
});

export function getTaskUsageByOrganization(ch: ClickhouseReader, settings?: ClickHouseSettings) {
  return ch.query({
    name: "getTaskUsageByOrganization",
    query: `
      SELECT
      task_identifier,
      count() AS run_count,
      avg(usage_duration_ms) AS average_duration,
      sum(usage_duration_ms) AS total_duration,
      avg(cost_in_cents) / 100.0 AS average_cost,
      sum(cost_in_cents) / 100.0 AS total_cost,
      sum(base_cost_in_cents) / 100.0 AS total_base_cost
  FROM trigger_dev.task_runs_v2 FINAL
  WHERE
      environment_type != 'DEVELOPMENT'
      AND created_at >= fromUnixTimestamp64Milli({startTime: Int64})
      AND created_at < fromUnixTimestamp64Milli({endTime: Int64})
      AND organization_id = {organizationId: String}
      AND _is_deleted = 0
  GROUP BY
      task_identifier
  ORDER BY
      total_cost DESC
    `,
    schema: TaskUsageByOrganizationQueryResult,
    params: TaskUsageByOrganizationQueryParams,
    settings,
  });
}
