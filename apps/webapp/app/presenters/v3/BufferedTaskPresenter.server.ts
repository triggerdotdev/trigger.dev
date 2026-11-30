import { type ClickHouse } from "@internal/clickhouse";
import { z } from "zod";
import {
  type ActivitySeriesPoint,
  chooseBucketSeconds,
  zeroFillGroupedSeries,
} from "./activitySeries.server";

export type BufferedTaskScope = {
  organizationId: string;
  projectId: string;
  environmentId: string;
  taskSlug: string;
  from: Date;
  to: Date;
  /** Only the runs of this buffer key (exact match). */
  bufferKey?: string;
};

/** The one series when the chart isn't split by buffer key (a buffer key filter is applied). */
export const RUNS_SERIES_KEY = "runs" as const;
const OTHER_KEYS_SERIES_KEY = "other" as const;
const NO_KEY_SERIES_KEY = "none" as const;
/** The chart stacks this many buffer keys (the most runs in the range); the rest are "Other keys". */
const TOP_BUFFER_KEYS = 8;

export type BufferedRunsSeries = {
  /** The point field: `key0` to `key7`, "other", "none" or "runs" (buffer keys can hold any text). */
  key: string;
  /** The buffer key, for `key0` to `key7`. */
  bufferKey?: string;
  runs: number;
};

export type BufferedRunsActivity = {
  data: ActivitySeriesPoint[];
  /** Top keys by runs, then "Other keys", then "No key"; series with no runs are left out. */
  series: BufferedRunsSeries[];
};

export type BufferedRunStats = {
  /** Items in the runs created in the range (each direct run counts one). */
  items: number;
  /** Runs created in the range: window runs and direct runs. */
  runs: number;
  /** The middle run's item count (runs replicated without an item count are left out). */
  median: number;
};

/** Runs by how many items they had, from 1 to `maxItems`; the last bucket is the full runs. */
export type BufferedRunSizes = {
  maxItems: number;
  buckets: Array<{ from: number; to: number; runs: number }>;
};

// About ten bars: equal widths below maxItems, and maxItems (a full window) on its own.
function runSizeBucketWidth(maxItems: number) {
  return Math.max(1, Math.ceil(maxItems / 10));
}

// FINAL + _is_deleted = 0: task_runs_v2 is a ReplacingMergeTree. The org/project prefix prunes.
const SCOPE_WHERE = `organization_id = {organizationId: String}
  AND project_id = {projectId: String}
  AND environment_id = {environmentId: String}
  AND task_identifier = {taskSlug: String}
  AND created_at >= {fromTime: DateTime64(3, 'UTC')}
  AND created_at < {toTime: DateTime64(3, 'UTC')}
  AND _is_deleted = 0`;

// The buffer key filter on the page, exact match.
function scopeWhere(scope: BufferedTaskScope) {
  return scope.bufferKey ? `${SCOPE_WHERE}\n  AND buffer_key = {bufferKey: String}` : SCOPE_WHERE;
}

const ScopeParams = z.object({
  organizationId: z.string(),
  projectId: z.string(),
  environmentId: z.string(),
  taskSlug: z.string(),
  fromTime: z.string(),
  toTime: z.string(),
  bufferKey: z.string().optional(),
});

function scopeParams({
  organizationId,
  projectId,
  environmentId,
  taskSlug,
  from,
  to,
  bufferKey,
}: BufferedTaskScope) {
  // DateTime64(3, 'UTC') rejects toISOString()'s trailing Z.
  return {
    organizationId,
    projectId,
    environmentId,
    taskSlug,
    fromTime: from.toISOString().slice(0, -1),
    toTime: to.toISOString().slice(0, -1),
    ...(bufferKey ? { bufferKey } : {}),
  };
}

/**
 * A buffered task's items, summed from the item count replicated onto its runs in ClickHouse.
 * Only runs exist here: items still waiting in an open window are not counted.
 */
export class BufferedTaskPresenter {
  constructor(private readonly clickhouse: ClickHouse) {}

  /**
   * Runs per time bucket, by creation time, stacked by buffer key: the top keys by runs in the
   * range, the rest folded into "Other keys", and runs without a key (direct runs) as "No key".
   * With a buffer key filter it's one series.
   */
  async getRunsActivity(scope: BufferedTaskScope): Promise<BufferedRunsActivity> {
    const bucketSeconds = chooseBucketSeconds(
      Math.max(1, scope.to.getTime() - scope.from.getTime())
    );
    const where = scopeWhere(scope);
    // The top keys come from a subquery over the same scope: two scans of the env + created_at
    // range, one round trip.
    const query = this.clickhouse.reader.query({
      name: "bufferedTaskRunsActivity",
      query: scope.bufferKey
        ? `SELECT
          toUnixTimestamp(toStartOfInterval(created_at, INTERVAL {bucketSeconds: UInt32} SECOND)) AS bucket,
          'runs' AS kind, '' AS key,
          count() AS val
        FROM trigger_dev.task_runs_v2 FINAL
        WHERE ${where}
        GROUP BY bucket`
        : `SELECT
          toUnixTimestamp(toStartOfInterval(created_at, INTERVAL {bucketSeconds: UInt32} SECOND)) AS bucket,
          multiIf(buffer_key = '', 'none', buffer_key IN (
            SELECT buffer_key FROM trigger_dev.task_runs_v2 FINAL
            WHERE ${where} AND buffer_key != ''
            GROUP BY buffer_key
            ORDER BY count() DESC, buffer_key
            LIMIT {topKeys: UInt32}
          ), 'key', 'other') AS kind,
          if(kind = 'key', buffer_key, '') AS key,
          count() AS val
        FROM trigger_dev.task_runs_v2 FINAL
        WHERE ${where}
        GROUP BY bucket, kind, key`,
      params: ScopeParams.extend({ bucketSeconds: z.number(), topKeys: z.number() }),
      schema: z.object({
        bucket: z.coerce.number(),
        kind: z.enum(["runs", "key", "other", "none"]),
        key: z.string(),
        val: z.coerce.number(),
      }),
    });
    const [error, rows] = await query({
      ...scopeParams(scope),
      bucketSeconds,
      topKeys: TOP_BUFFER_KEYS,
    });
    if (error) throw error;
    return groupRunsActivity(rows, scope, bucketSeconds);
  }

  async getStats(scope: BufferedTaskScope): Promise<BufferedRunStats> {
    const query = this.clickhouse.reader.query({
      name: "bufferedTaskRunStats",
      query: `SELECT sum(buffer_item_count) AS items, count() AS runs,
          quantileExactLowIf(0.5)(buffer_item_count, buffer_item_count > 0) AS median
        FROM trigger_dev.task_runs_v2 FINAL
        WHERE ${scopeWhere(scope)}`,
      params: ScopeParams,
      schema: z.object({
        items: z.coerce.number(),
        runs: z.coerce.number(),
        median: z.coerce.number(),
      }),
    });
    const [error, rows] = await query(scopeParams(scope));
    if (error) throw error;
    const row = rows[0];
    return {
      items: row?.items ?? 0,
      runs: row?.runs ?? 0,
      median: row?.runs ? row.median : 0,
    };
  }

  /** How many runs had each size, zero-filled from 1 to `maxItems`. Runs without a count are left out. */
  async getRunSizes(scope: BufferedTaskScope, maxItems: number): Promise<BufferedRunSizes> {
    const width = runSizeBucketWidth(maxItems);
    const query = this.clickhouse.reader.query({
      name: "bufferedTaskRunSizes",
      query: `SELECT
          if(buffer_item_count >= {maxItems: UInt32}, {fullBucket: UInt32},
            intDiv(buffer_item_count - 1, {width: UInt32})) AS bucket,
          count() AS runs
        FROM trigger_dev.task_runs_v2 FINAL
        WHERE ${scopeWhere(scope)}
          AND buffer_item_count > 0
        GROUP BY bucket`,
      params: ScopeParams.extend({
        maxItems: z.number(),
        width: z.number(),
        fullBucket: z.number(),
      }),
      schema: z.object({ bucket: z.coerce.number(), runs: z.coerce.number() }),
    });
    // Sizes 1 to maxItems - 1 fall in equal buckets; maxItems itself is the last one.
    const partial = Math.ceil((maxItems - 1) / width);
    const [error, rows] = await query({
      ...scopeParams(scope),
      maxItems,
      width,
      fullBucket: partial,
    });
    if (error) throw error;

    const counts = new Map(rows.map((row) => [row.bucket, row.runs]));
    const buckets = Array.from({ length: partial }, (_, index) => ({
      from: index * width + 1,
      to: Math.min((index + 1) * width, maxItems - 1),
      runs: counts.get(index) ?? 0,
    }));
    buckets.push({ from: maxItems, to: maxItems, runs: counts.get(partial) ?? 0 });
    return { maxItems, buckets };
  }
}

/** Orders the series (top keys by runs, then Other keys, then No key) and zero-fills the buckets. */
function groupRunsActivity(
  rows: Array<{
    bucket: number;
    kind: "runs" | "key" | "other" | "none";
    key: string;
    val: number;
  }>,
  scope: Pick<BufferedTaskScope, "from" | "to">,
  bucketSeconds: number
): BufferedRunsActivity {
  const keyTotals = new Map<string, number>();
  let other = 0;
  let none = 0;
  let runs = 0;
  for (const row of rows) {
    if (row.kind === "key") keyTotals.set(row.key, (keyTotals.get(row.key) ?? 0) + row.val);
    else if (row.kind === "other") other += row.val;
    else if (row.kind === "none") none += row.val;
    else runs += row.val;
  }

  const ranked = [...keyTotals]
    .filter(([, total]) => total > 0)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  const seriesKeyOf = new Map(ranked.map(([bufferKey], index) => [bufferKey, `key${index}`]));
  const series: BufferedRunsSeries[] = ranked.map(([bufferKey, total], index) => ({
    key: `key${index}`,
    bufferKey,
    runs: total,
  }));
  if (other > 0) series.push({ key: OTHER_KEYS_SERIES_KEY, runs: other });
  if (none > 0) series.push({ key: NO_KEY_SERIES_KEY, runs: none });
  if (runs > 0) series.push({ key: RUNS_SERIES_KEY, runs });

  return {
    series,
    data: zeroFillGroupedSeries({
      rows: rows.map((row) => ({
        bucket: row.bucket,
        status: row.kind === "key" ? (seriesKeyOf.get(row.key) ?? "") : row.kind,
        val: row.val,
      })),
      from: scope.from,
      to: scope.to,
      bucketSeconds,
      orderedKeys: series.map((entry) => entry.key),
    }),
  };
}
