import { type ClickhouseQueryBuilder, isClickhouseResourceLimitError } from "@internal/clickhouse";
import { ErrorId, RunId } from "@trigger.dev/core/v3/isomorphic";
import {
  type FilterRunsOptions,
  type IRunsRepository,
  type ListedRun,
  type ListRunsOptions,
  type RunIdsPage,
  type RunListInputOptions,
  type RunsRepositoryOptions,
  type TagListOptions,
  convertRunListInputOptionsToFilterRunsOptions,
  RunsListQueryError,
} from "./runsRepository.server";
import parseDuration from "parse-duration";
import { decodeRunsCursor, encodeRunsCursor } from "./runsCursor.server";
import { runStore } from "~/v3/runStore.server";
import { type PrismaClientOrTransaction } from "~/db.server";

import { boundedIn, type Prisma } from "@trigger.dev/database";
type RunCursorRow = { runId: string; createdAt: number };

const COMPLETED_AT_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Re-throws a runs-list query error, converting a ClickHouse resource-limit rejection (execution
 * time or memory) into a typed {@link RunsListQueryError} so callers can surface an actionable 4xx
 * instead of an opaque 500. Any other error is re-thrown unchanged.
 */
function rethrowRunsListQueryError(queryError: unknown): never {
  if (isClickhouseResourceLimitError(queryError)) {
    throw new RunsListQueryError(undefined, { cause: queryError });
  }
  throw queryError;
}

/**
 * Default hydrate select for the runs list, used when a caller does not derive
 * one from the visible columns (bulk actions, the live poll). Kept in sync with
 * the `ListedRun` payload type.
 */
const LIST_RUN_DEFAULT_SELECT = {
  id: true,
  friendlyId: true,
  taskIdentifier: true,
  taskVersion: true,
  runtimeEnvironmentId: true,
  status: true,
  createdAt: true,
  queueTimestamp: true,
  scheduleId: true,
  startedAt: true,
  lockedAt: true,
  delayUntil: true,
  updatedAt: true,
  completedAt: true,
  isTest: true,
  spanId: true,
  idempotencyKey: true,
  ttl: true,
  expiredAt: true,
  costInCents: true,
  baseCostInCents: true,
  usageDurationMs: true,
  runTags: true,
  depth: true,
  rootTaskRunId: true,
  batchId: true,
  machinePreset: true,
  queue: true,
  workerQueue: true,
  region: true,
  annotations: true,
} satisfies Prisma.TaskRunSelect;

/**
 * Hydrates a set of rows for a ClickHouse-derived run-id set against the given
 * read client. The closure MUST select `id` so `#hydrateRunsByIds` can key
 * set-membership and re-impose ordering; the call site projects `id` away if its
 * result type excludes it.
 */
type HydrateFn<T extends { id: string }> = (
  client: PrismaClientOrTransaction,
  ids: string[]
) => Promise<T[]>;

export class ClickHouseRunsRepository implements IRunsRepository {
  constructor(private readonly options: RunsRepositoryOptions) {}

  get name() {
    return "clickhouse";
  }

  async runExistsInEnvironment(options: {
    organizationId: string;
    projectId: string;
    environmentId: string;
    createdAtLowerBoundMs?: number;
  }): Promise<boolean> {
    const queryBuilder = this.options.clickhouse.taskRuns.existsQueryBuilder();

    queryBuilder
      .where("organization_id = {organizationId: String}", {
        organizationId: options.organizationId,
      })
      .where("project_id = {projectId: String}", { projectId: options.projectId })
      .where("environment_id = {environmentId: String}", { environmentId: options.environmentId });

    if (typeof options.createdAtLowerBoundMs === "number") {
      queryBuilder.where("created_at >= fromUnixTimestamp64Milli({createdAtLowerBound: Int64})", {
        createdAtLowerBound: options.createdAtLowerBoundMs,
      });
    }

    queryBuilder.limit(1);

    const [queryError, result] = await queryBuilder.execute();

    if (queryError) {
      rethrowRunsListQueryError(queryError);
    }

    return (result?.length ?? 0) > 0;
  }

  /**
   * Runs the keyset-paginated query and returns `{ runId, createdAt }` rows
   * (one extra beyond `page.size` to signal "has more"). The ordering is always
   * the composite `(created_at, run_id)`; the cursor predicate must match it.
   *
   * Composite cursors carry both components, so we cut on the
   * `(created_at, run_id)` tuple — sound regardless of how run_id order relates
   * to created_at order. Legacy bare-run_id cursors fall back to the old
   * `run_id`-only predicate (knowingly unsound) for backwards compatibility
   * with in-flight cursors.
   */
  private async listRunRows(options: ListRunsOptions): Promise<RunCursorRow[]> {
    const queryBuilder = this.options.clickhouse.taskRuns.queryBuilder();
    applyRunFiltersToQueryBuilder(
      queryBuilder,
      await convertRunListInputOptionsToFilterRunsOptions(
        options,
        this.options.prisma,
        this.options.runStore ?? runStore
      )
    );

    const forward = options.page.direction === "forward" || !options.page.direction;

    if (options.page.cursor) {
      const decoded = decodeRunsCursor(options.page.cursor);

      if (forward) {
        if (decoded.kind === "composite") {
          queryBuilder.where(
            "(created_at, run_id) < (fromUnixTimestamp64Milli({cursorCreatedAt: Int64}), {runId: String})",
            { cursorCreatedAt: decoded.createdAt, runId: decoded.runId }
          );
        } else {
          queryBuilder.where("run_id < {runId: String}", { runId: decoded.runId });
        }
        queryBuilder.orderBy("created_at DESC, run_id DESC");
      } else {
        if (decoded.kind === "composite") {
          queryBuilder.where(
            "(created_at, run_id) > (fromUnixTimestamp64Milli({cursorCreatedAt: Int64}), {runId: String})",
            { cursorCreatedAt: decoded.createdAt, runId: decoded.runId }
          );
        } else {
          queryBuilder.where("run_id > {runId: String}", { runId: decoded.runId });
        }
        queryBuilder.orderBy("created_at ASC, run_id ASC");
      }

      queryBuilder.limit(options.page.size + 1);
    } else {
      // Initial page - no cursor provided
      queryBuilder.orderBy("created_at DESC, run_id DESC").limit(options.page.size + 1);
    }

    const [queryError, result] = await queryBuilder.execute();

    if (queryError) {
      rethrowRunsListQueryError(queryError);
    }

    return result.map((row) => ({ runId: row.run_id, createdAt: row.created_at_ms }));
  }

  /**
   * A keyset-paginated page of run ids ordered by `(created_at, run_id)`, plus
   * the cursors to page forward/backward. Cursors are composite tokens that
   * match the ordering, so pagination can't duplicate or skip runs even when
   * run_id order diverges from created_at order. This is the single source of
   * cursor construction — `listRuns` and bulk actions both build on it.
   */
  async listRunIds(options: ListRunsOptions): Promise<RunIdsPage> {
    const rows = await this.listRunRows(options);

    // listRunRows fetches one extra row beyond page.size to detect "has more".
    const hasMore = rows.length > options.page.size;

    const cursorFor = (row: RunCursorRow | undefined): string | null =>
      row ? encodeRunsCursor(row.createdAt, row.runId) : null;

    let nextCursor: string | null = null;
    let previousCursor: string | null = null;

    const direction = options.page.direction ?? "forward";
    switch (direction) {
      case "forward": {
        previousCursor = options.page.cursor ? cursorFor(rows.at(0)) : null;
        if (hasMore) {
          // The next cursor is the last run on this page.
          nextCursor = cursorFor(rows[options.page.size - 1]);
        }
        break;
      }
      case "backward": {
        const reversedRows = [...rows].reverse();
        if (hasMore) {
          previousCursor = cursorFor(reversedRows.at(1));
          nextCursor = cursorFor(reversedRows.at(options.page.size));
        } else {
          // No newer rows, so there's no previous (newer) page. The next
          // (older) cursor is the oldest row on this page = rows[0] (rows are
          // ASC here). Index by the actual row count, not page.size — on a
          // partial page (fewer than page.size rows) page.size-1 overshoots
          // and would null the cursor, stranding forward navigation.
          nextCursor = cursorFor(rows.at(0));
        }
        break;
      }
    }

    // The page is always the first `page.size` rows of the result. listRunRows
    // fetches one extra row only to detect `hasMore`; that extra row is the
    // farthest from the cursor in BOTH directions (forward orders DESC, backward
    // orders ASC), so it's always the trailing element to drop — never the
    // leading one. (Slicing `[1, size+1]` for backward dropped the row closest
    // to the cursor and kept the has-more sentinel, straddling two pages.)
    const runIds = rows.slice(0, options.page.size).map((row) => row.runId);

    return { runIds, pagination: { nextCursor, previousCursor } };
  }

  /**
   * Hydrates a ClickHouse-derived run-id set from the run-ops store.
   * Split ON: new run-ops client first, then the LEGACY RUN-OPS READ REPLICA ONLY
   * for ids not known-migrated — never the legacy primary. The mixed-residency
   * fan-out lives here because `RoutingRunStore.findRuns` punts it.
   * Split OFF (single-DB / self-host): one plain `store.findRuns(args, prisma)`
   * (passthrough) — no legacy read, no known-migrated probe, no second connection.
   */
  async #hydrateRunsByIds<T extends { id: string }>(
    runIds: string[],
    hydrate: HydrateFn<T>
  ): Promise<T[]> {
    if (runIds.length === 0) {
      return [];
    }

    const splitEnabled = this.options.readThrough?.splitEnabled ?? false;

    let rows: T[];
    if (!splitEnabled) {
      rows = await hydrate(this.options.prisma, runIds);
    } else {
      const newClient = this.options.readThrough?.newClient ?? this.options.prisma;
      const legacyReplica = this.options.readThrough?.legacyReplica ?? this.options.prisma;

      const newRows = await hydrate(newClient, runIds);
      const foundIds = new Set(newRows.map((r) => r.id));
      const missing = runIds.filter((id) => !foundIds.has(id));

      // Any id not hydrated from the new store is probed on the legacy replica.
      const toProbeLegacy = missing;

      const legacyRows = toProbeLegacy.length ? await hydrate(legacyReplica, toProbeLegacy) : [];
      rows = [...newRows, ...legacyRows];
    }

    // Preserve the ClickHouse keyset order (created_at desc, run_id desc) by re-ordering the
    // hydrated rows to match the input `runIds`. Sorting by raw `id` was only ~chronological
    // when every id was a time-prefixed cuid; a mixed cuid/run-ops id page sorts the two id-spaces
    // into separate blocks, burying recent runs. Rows whose PG row is gone (e.g. past
    // retention) drop out, exactly as before.
    const byId = new Map(rows.map((r) => [r.id, r] as const));
    return runIds.map((id) => byId.get(id)).filter((r): r is T => r !== undefined);
  }

  async listFriendlyRunIds(options: ListRunsOptions) {
    // First get internal IDs from ClickHouse
    const { runIds } = await this.listRunIds(options);

    if (runIds.length === 0) {
      return [];
    }

    const store = this.options.runStore ?? runStore;

    // Then get friendly IDs from the run-ops store (id added for set-membership;
    // projected away below so the returned shape stays `string[]`).
    const runs = await this.#hydrateRunsByIds(runIds, (client, ids) =>
      store.findRuns(
        {
          where: { id: { in: boundedIn(ids) } },
          select: { id: true, friendlyId: true },
        },
        client
      )
    );

    return runs.map((run) => run.friendlyId);
  }

  async listRuns(options: ListRunsOptions) {
    const { runIds, pagination } = await this.listRunIds(options);

    const store = this.options.runStore ?? runStore;

    const select: Prisma.TaskRunSelect = options.runSelect
      ? { ...options.runSelect, id: true }
      : LIST_RUN_DEFAULT_SELECT;

    let runs = await this.#hydrateRunsByIds<ListedRun>(
      runIds,
      (client, ids) =>
        store.findRuns(
          {
            where: {
              id: {
                in: boundedIn(ids),
              },
            },
            select,
          },
          client
        ) as Promise<ListedRun[]>
    );

    // ClickHouse is slightly delayed, so we're going to do in-memory status filtering too
    if (options.statuses && options.statuses.length > 0) {
      runs = runs.filter((run) => options.statuses!.includes(run.status));
    }

    return {
      runs,
      pagination,
    };
  }

  async countRuns(options: RunListInputOptions) {
    const queryBuilder = this.options.clickhouse.taskRuns.countQueryBuilder();
    applyRunFiltersToQueryBuilder(
      queryBuilder,
      await convertRunListInputOptionsToFilterRunsOptions(
        options,
        this.options.prisma,
        this.options.runStore ?? runStore
      )
    );

    const [queryError, result] = await queryBuilder.execute();

    if (queryError) {
      rethrowRunsListQueryError(queryError);
    }

    if (result.length === 0) {
      throw new Error("No count rows returned");
    }

    return result[0].count;
  }

  async listTags(options: TagListOptions) {
    const queryBuilder = this.options.clickhouse.taskRuns
      .tagQueryBuilder()
      .where("organization_id = {organizationId: String}", {
        organizationId: options.organizationId,
      })
      .where("project_id = {projectId: String}", {
        projectId: options.projectId,
      })
      .where("environment_id = {environmentId: String}", {
        environmentId: options.environmentId,
      });

    const periodMs = options.period ? (parseDuration(options.period) ?? undefined) : undefined;
    if (periodMs) {
      queryBuilder.where("created_at >= fromUnixTimestamp64Milli({period: Int64})", {
        period: new Date(Date.now() - periodMs).getTime(),
      });
    }

    if (options.from) {
      queryBuilder.where("created_at >= fromUnixTimestamp64Milli({from: Int64})", {
        from: options.from,
      });
    }

    if (options.to) {
      queryBuilder.where("created_at <= fromUnixTimestamp64Milli({to: Int64})", { to: options.to });
    }

    // Filter by query (case-insensitive contains search)
    if (options.query && options.query.trim().length > 0) {
      queryBuilder.where("positionCaseInsensitiveUTF8(tag, {query: String}) > 0", {
        query: options.query,
      });
    }

    // Add ordering and pagination
    queryBuilder.orderBy("tag ASC").limit(options.limit);

    const [queryError, result] = await queryBuilder.execute();

    if (queryError) {
      rethrowRunsListQueryError(queryError);
    }

    return {
      tags: result.map((row) => row.tag),
    };
  }
}

/**
 * Builds the shared filter clauses for the runs list against `task_runs_v2 FINAL`.
 *
 * A filter may go in PREWHERE only if its truth value can never flip true->false across a run's
 * versions, because PREWHERE is evaluated before FINAL reconciles versions and would otherwise keep
 * a stale matching version and drop the winning one. That holds for columns that are only ever set
 * once and never change: trigger-time identity columns (task_identifier, task_version, schedule_id,
 * is_test, root_run_id, batch_id, friendly_id, queue, task_kind, buffer_key), append-only arrays under
 * `hasAny`/`hasAll` (tags, bulk_action_group_ids), `region` (set once at dequeue, `''` -> value,
 * never changes), and `error_fingerprint` (empty until a terminal error status, then fixed). Those
 * go in PREWHERE to filter (and, for tags, use the skip index) before FINAL and before materialising
 * the wide columns, which is what bounds memory on these scans. Columns that change as a run runs
 * stay in WHERE (post-FINAL): `status` (lifecycle) and `machine_preset` (escalates on OOM retry).
 * The `(organization_id, project_id, environment_id)` primary-key prefix and the `created_at` range
 * also stay in WHERE so they keep driving primary-key and partition pruning.
 */
function applyRunFiltersToQueryBuilder<T>(
  queryBuilder: ClickhouseQueryBuilder<T>,
  options: FilterRunsOptions
) {
  queryBuilder
    .where("organization_id = {organizationId: String}", {
      organizationId: options.organizationId,
    })
    .where("project_id = {projectId: String}", {
      projectId: options.projectId,
    })
    .where("environment_id = {environmentId: String}", {
      environmentId: options.environmentId,
    });

  if (options.statuses && options.statuses.length > 0) {
    queryBuilder.where("status IN {statuses: Array(String)}", { statuses: options.statuses });
  }

  if (options.machines && options.machines.length > 0) {
    queryBuilder.where("machine_preset IN {machines: Array(String)}", {
      machines: options.machines,
    });
  }

  // Period is a number of milliseconds duration
  if (options.period) {
    queryBuilder.where("created_at >= fromUnixTimestamp64Milli({period: Int64})", {
      period: new Date(Date.now() - options.period).getTime(),
    });
  }

  if (options.filterByCompletedAt) {
    if (options.to) {
      queryBuilder.where("created_at <= fromUnixTimestamp64Milli({to: Int64})", { to: options.to });
    }

    if (options.from && options.to) {
      queryBuilder.where("created_at >= fromUnixTimestamp64Milli({createdFrom: Int64})", {
        createdFrom: options.from - COMPLETED_AT_LOOKBACK_MS,
      });
      queryBuilder.where(
        "((completed_at >= fromUnixTimestamp64Milli({from: Int64}) AND completed_at <= fromUnixTimestamp64Milli({to: Int64})) OR (completed_at IS NULL AND created_at >= fromUnixTimestamp64Milli({from: Int64})))",
        { from: options.from, to: options.to }
      );
    } else if (options.from) {
      queryBuilder.where(
        "(completed_at >= fromUnixTimestamp64Milli({from: Int64}) OR (completed_at IS NULL AND created_at >= fromUnixTimestamp64Milli({from: Int64})))",
        { from: options.from }
      );
    } else if (options.to) {
      queryBuilder.where(
        "(completed_at <= fromUnixTimestamp64Milli({to: Int64}) OR completed_at IS NULL)",
        { to: options.to }
      );
    }
  } else {
    if (options.from) {
      queryBuilder.where("created_at >= fromUnixTimestamp64Milli({from: Int64})", {
        from: options.from,
      });
    }

    if (options.to) {
      queryBuilder.where("created_at <= fromUnixTimestamp64Milli({to: Int64})", { to: options.to });
    }
  }

  if (options.tasks && options.tasks.length > 0) {
    queryBuilder.prewhere("task_identifier IN {tasks: Array(String)}", { tasks: options.tasks });
  }

  if (options.versions && options.versions.length > 0) {
    queryBuilder.prewhere("task_version IN {versions: Array(String)}", {
      versions: options.versions,
    });
  }

  if (options.tags && options.tags.length > 0) {
    // Both hasAny and hasAll are served by the tags bloom_filter skip index.
    const tagsFn = options.tagsMatch === "all" ? "hasAll" : "hasAny";
    queryBuilder.prewhere(`${tagsFn}(tags, {tags: Array(String)})`, { tags: options.tags });
  }

  if (options.scheduleId) {
    queryBuilder.prewhere("schedule_id = {scheduleId: String}", {
      scheduleId: options.scheduleId,
    });
  }

  if (typeof options.isTest === "boolean") {
    queryBuilder.prewhere("is_test = {isTest: Boolean}", { isTest: options.isTest });
  }

  if (options.rootOnly) {
    queryBuilder.prewhere("root_run_id = ''");
  }

  if (options.batchId) {
    queryBuilder.prewhere("batch_id = {batchId: String}", { batchId: options.batchId });
  }

  if (options.bulkId) {
    queryBuilder.prewhere("hasAny(bulk_action_group_ids, {bulkActionGroupIds: Array(String)})", {
      bulkActionGroupIds: [options.bulkId],
    });
  }

  if (options.runId && options.runId.length > 0) {
    // it's important that in the query it's "runIds", otherwise it clashes with the cursor which is called "runId"
    queryBuilder.prewhere("friendly_id IN {runIds: Array(String)}", {
      runIds: options.runId.map((runId) => RunId.toFriendlyId(runId)),
    });
  }

  if (options.bufferKey) {
    queryBuilder.prewhere("buffer_key = {bufferKey: String}", { bufferKey: options.bufferKey });
  }

  if (options.queues && options.queues.length > 0) {
    queryBuilder.prewhere("queue IN {queues: Array(String)}", { queues: options.queues });
  }

  if (options.regions && options.regions.length > 0) {
    queryBuilder.prewhere("region IN {regions: Array(String)}", { regions: options.regions });
  }

  if (options.errorId) {
    queryBuilder.prewhere("error_fingerprint = {errorFingerprint: String}", {
      errorFingerprint: ErrorId.toId(options.errorId),
    });
  }

  if (options.taskKinds && options.taskKinds.length > 0) {
    const includesStandard = options.taskKinds.includes("STANDARD");
    // Include empty string when filtering for STANDARD (default value for pre-existing runs)
    const effectiveKinds = includesStandard ? [...options.taskKinds, ""] : options.taskKinds;

    if (effectiveKinds.length === 1) {
      queryBuilder.prewhere("task_kind = {taskKind: String}", {
        taskKind: effectiveKinds[0]!,
      });
    } else {
      queryBuilder.prewhere("task_kind IN {taskKinds: Array(String)}", {
        taskKinds: effectiveKinds,
      });
    }
  }
}
