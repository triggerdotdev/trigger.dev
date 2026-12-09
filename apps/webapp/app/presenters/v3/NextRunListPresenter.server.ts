import { type ClickHouse } from "@internal/clickhouse";
import type { MachinePresetName } from "@trigger.dev/core/v3";
import { RunAnnotations } from "@trigger.dev/core/v3/schemas";
import {
  type PrismaClient,
  type PrismaClientOrTransaction,
  type TaskRunStatus,
} from "@trigger.dev/database";
import { type Direction } from "~/components/ListPagination";
import { timeFilters } from "~/components/runs/v3/SharedFilters";
import { findDisplayableEnvironment } from "~/models/runtimeEnvironment.server";
import { getTaskIdentifiers } from "~/models/task.server";
import { RunsRepository } from "~/services/runsRepository/runsRepository.server";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import {
  createCache,
  createLRUMemoryStore,
  DefaultStatefulContext,
  Namespace,
} from "@internal/cache";
import { RedisCacheStore } from "~/services/unkey/redisCacheStore.server";
import { singleton } from "~/utils/singleton";
import { regionForDisplay } from "~/runEngine/concerns/workerQueueSplit.server";
import { machinePresetFromRun } from "~/v3/machinePresets.server";
import { ServiceValidationError } from "~/v3/services/baseService.server";
import { isCancellableRunStatus, isFinalRunStatus, isPendingRunStatus } from "~/v3/taskStatus";
import { runTriggeredAt } from "~/v3/runTimestamps";
import {
  deriveRunSelect,
  type RunColumnId,
  type SmartColumnSource,
} from "~/components/runs/v3/runColumns";

// Positive-only cache: only envs known to have runs are stored (empty envs are re-checked),
// so "has runs" is monotonic and the TTL can be very long. Tiered memory + Redis.
const runsExistCache = singleton("runsExistCache", () => {
  const ctx = new DefaultStatefulContext();
  const memory = createLRUMemoryStore(5000, "runs-has-runs-cache");
  const redis = new RedisCacheStore({
    name: "runs-has-runs",
    connection: {
      keyPrefix: "tr:cache:runs-has-runs",
      port: env.CACHE_REDIS_PORT,
      host: env.CACHE_REDIS_HOST,
      username: env.CACHE_REDIS_USERNAME,
      password: env.CACHE_REDIS_PASSWORD,
      tlsDisabled: env.CACHE_REDIS_TLS_DISABLED === "true",
      clusterMode: env.CACHE_REDIS_CLUSTER_MODE_ENABLED === "1",
    },
  });

  return createCache({
    hasRuns: new Namespace<boolean>(ctx, {
      stores: [memory, redis],
      fresh: env.RUN_LIST_HAS_RUNS_CACHE_FRESH_MS,
      stale: env.RUN_LIST_HAS_RUNS_CACHE_STALE_MS,
    }),
  });
});

export type RunListOptions = {
  userId?: string;
  projectId: string;
  //filters
  tasks?: string[];
  versions?: string[];
  statuses?: TaskRunStatus[];
  tags?: string[];
  scheduleId?: string;
  period?: string;
  bulkId?: string;
  from?: number;
  to?: number;
  filterByCompletedAt?: boolean;
  isTest?: boolean;
  rootOnly?: boolean;
  batchId?: string;
  runId?: string[];
  queues?: string[];
  regions?: string[];
  machines?: MachinePresetName[];
  errorId?: string;
  bufferKey?: string;
  sources?: string[];
  //pagination
  direction?: Direction;
  cursor?: string;
  pageSize?: number;
  // Run the empty-state "has any run ever" probe. Only the runs list consumes it.
  includeHasAnyRuns?: boolean;
  // Look up each run's latest replay for the table's replay badge.
  includeLatestReplays?: boolean;
  /**
   * Visible-column set used to derive the Postgres select. Omitted => the
   * default select (all fields, no payload/output). Provided by the list route
   * so payload/output are only hydrated when a smart column references them.
   */
  columns?: {
    visibleStandardIds: RunColumnId[];
    smartSources: SmartColumnSource[];
  };
};

const DEFAULT_PAGE_SIZE = 25;

// Bounds the replay lookup on pages whose runs span a long time. Older replays get no badge.
const REPLAY_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000;

export type LatestReplay = { friendlyId: string; status: TaskRunStatus };

export type NextRunList = Awaited<ReturnType<NextRunListPresenter["call"]>>;
export type NextRunListItem = NextRunList["runs"][0];
// Embedded run tables build these by hand, so the time fields stay optional.
export type NextRunListAppliedFilters = Omit<
  NextRunList["filters"],
  "period" | "isDefaultPeriod" | "bufferKeys"
> & {
  bufferKeys?: string[];
  period?: string;
  isDefaultPeriod?: boolean;
};

export class NextRunListPresenter {
  constructor(
    private readonly replica: PrismaClientOrTransaction,
    private readonly clickhouse: ClickHouse,
    private readonly readThroughDeps?: {
      // The new run-ops client + the legacy run-ops read replica (never the legacy writer).
      // Omitted => single-DB / self-host: both default to `replica` (passthrough).
      newClient?: PrismaClientOrTransaction;
      legacyReplica?: PrismaClientOrTransaction;
      // Resolved boot constant from isSplitEnabled(). When false/absent:
      // list hydrate runs passthrough and the empty-state probe is one plain findFirst.
      splitEnabled?: boolean;
    }
  ) {}

  // Empty-state existence probe, served from ClickHouse (same connection as the runs
  // list) so it no longer scans TaskRun in Postgres. SWR-cached to spare ClickHouse;
  // RUN_LIST_HAS_RUNS_LOOKBACK_DAYS bounds the prove-absence partition scan.
  async #anyRunExistsInEnv(
    runsRepository: RunsRepository,
    organizationId: string,
    projectId: string,
    environmentId: string
  ): Promise<boolean> {
    const lookbackDays = env.RUN_LIST_HAS_RUNS_LOOKBACK_DAYS;
    const createdAtLowerBoundMs =
      lookbackDays > 0 ? Date.now() - lookbackDays * 24 * 60 * 60 * 1000 : undefined;

    const result = await runsExistCache.hasRuns.swr(environmentId, async () => {
      const exists = await runsRepository.runExistsInEnvironment({
        organizationId,
        projectId,
        environmentId,
        createdAtLowerBoundMs,
      });
      // undefined (not false) so swr does NOT cache the empty result — re-check until a run exists.
      return exists ? true : undefined;
    });

    return result.val ?? false;
  }

  // The badge is extra context, so a failed lookup shows the page without it.
  async #latestReplays(
    organizationId: string,
    projectId: string,
    environmentId: string,
    runs: { friendlyId: string; createdAt: Date }[]
  ): Promise<Map<string, LatestReplay>> {
    const replays = new Map<string, LatestReplay>();
    if (runs.length === 0) return replays;

    // The client returns some errors and throws others (e.g. reading the response body).
    const [error, rows] = await this.clickhouse.taskRuns
      .getLatestReplays({
        organizationId,
        projectId,
        environmentId,
        replayedFromFriendlyIds: runs.map((run) => run.friendlyId),
        since: Math.max(
          Math.min(...runs.map((run) => run.createdAt.getTime())),
          Date.now() - REPLAY_LOOKBACK_MS
        ),
      })
      .catch((thrown: unknown) => [thrown, null] as const);

    if (error || !rows) {
      logger.warn("Runs list replay lookup failed", {
        environmentId,
        error: error instanceof Error ? error.message : String(error),
      });
      return replays;
    }

    for (const row of rows) {
      replays.set(row.replayed_from_friendly_id, {
        friendlyId: row.friendly_id,
        status: row.status as TaskRunStatus,
      });
    }
    return replays;
  }

  public async call(
    organizationId: string,
    environmentId: string,
    {
      userId,
      projectId,
      tasks,
      versions,
      statuses,
      tags,
      scheduleId,
      period,
      bulkId,
      isTest,
      rootOnly,
      batchId,
      runId,
      queues,
      regions,
      machines,
      errorId,
      bufferKey,
      sources,
      from,
      to,
      filterByCompletedAt,
      direction = "forward",
      cursor,
      pageSize = DEFAULT_PAGE_SIZE,
      includeHasAnyRuns = false,
      includeLatestReplays = false,
      columns,
    }: RunListOptions
  ) {
    //get the time values from the raw values (including a default period)
    const time = timeFilters({
      period,
      from,
      to,
    });

    // The runs repository applies no default period when explicit run IDs are given.
    const appliedPeriod = runId?.length && !period && !from && !to ? undefined : time.period;

    const hasStatusFilters = statuses && statuses.length > 0;

    const hasFilters =
      (sources !== undefined && sources.length > 0) ||
      (tasks !== undefined && tasks.length > 0) ||
      (versions !== undefined && versions.length > 0) ||
      hasStatusFilters ||
      (bulkId !== undefined && bulkId !== "") ||
      (scheduleId !== undefined && scheduleId !== "") ||
      (tags !== undefined && tags.length > 0) ||
      batchId !== undefined ||
      (runId !== undefined && runId.length > 0) ||
      (queues !== undefined && queues.length > 0) ||
      (regions !== undefined && regions.length > 0) ||
      (machines !== undefined && machines.length > 0) ||
      (errorId !== undefined && errorId !== "") ||
      (bufferKey !== undefined && bufferKey !== "") ||
      typeof isTest === "boolean" ||
      rootOnly === true ||
      !time.isDefault;

    const possibleTasksAsync = getTaskIdentifiers(environmentId);

    const bulkActionsAsync = this.replica.bulkActionGroup.findMany({
      select: {
        friendlyId: true,
        type: true,
        createdAt: true,
        name: true,
      },
      where: {
        projectId: projectId,
        environmentId,
      },
      orderBy: {
        createdAt: "desc",
      },
      take: 20,
    });

    const [possibleTasks, bulkActions, displayableEnvironment] = await Promise.all([
      possibleTasksAsync,
      bulkActionsAsync,
      findDisplayableEnvironment(environmentId, userId),
    ]);

    // If the bulk action isn't in the most recent ones, add it separately
    if (bulkId && !bulkActions.some((bulkAction) => bulkAction.friendlyId === bulkId)) {
      const selectedBulkAction = await this.replica.bulkActionGroup.findFirst({
        select: {
          friendlyId: true,
          type: true,
          createdAt: true,
          name: true,
        },
        where: {
          friendlyId: bulkId,
          projectId,
          environmentId,
        },
      });

      if (selectedBulkAction) {
        bulkActions.push(selectedBulkAction);
      }
    }

    if (!displayableEnvironment) {
      throw new ServiceValidationError("No environment found");
    }

    const runsRepository = new RunsRepository({
      clickhouse: this.clickhouse,
      prisma: this.replica as PrismaClient,
      readThrough: this.readThroughDeps
        ? {
            newClient: this.readThroughDeps.newClient ?? this.replica,
            legacyReplica: this.readThroughDeps.legacyReplica ?? this.replica,
            splitEnabled: this.readThroughDeps.splitEnabled ?? false,
          }
        : undefined,
    });

    function clampToNow(date: Date): Date {
      const now = new Date();
      return date > now ? now : date;
    }

    const runSelect = columns
      ? deriveRunSelect(columns.visibleStandardIds, columns.smartSources)
      : undefined;

    const { runs, pagination } = await runsRepository.listRuns({
      runSelect,
      organizationId,
      environmentId,
      projectId,
      tasks,
      versions,
      statuses,
      tags,
      scheduleId,
      period,
      from: time.from ? time.from.getTime() : undefined,
      to: time.to ? clampToNow(time.to).getTime() : undefined,
      filterByCompletedAt,
      isTest,
      rootOnly,
      batchId,
      runId,
      bulkId,
      queues,
      regions,
      machines,
      errorId,
      bufferKey,
      taskKinds: sources,
      page: {
        size: pageSize,
        cursor,
        direction,
      },
    });

    let hasAnyRuns = runs.length > 0;

    const [latestReplays, anyRunExists] = await Promise.all([
      includeLatestReplays
        ? this.#latestReplays(organizationId, projectId, environmentId, runs)
        : Promise.resolve(new Map<string, LatestReplay>()),
      !hasAnyRuns && includeHasAnyRuns
        ? this.#anyRunExistsInEnv(runsRepository, organizationId, projectId, environmentId)
        : Promise.resolve(hasAnyRuns),
    ]);
    hasAnyRuns = anyRunExists;

    return {
      runs: runs.map((run) => {
        const hasFinished = isFinalRunStatus(run.status);

        const startedAt = run.startedAt ?? run.lockedAt;
        const triggeredAt = runTriggeredAt(run);
        const annotations = RunAnnotations.safeParse(run.annotations).data;

        return {
          id: run.id,
          number: 1,
          friendlyId: run.friendlyId,
          createdAt: run.createdAt.toISOString(),
          triggeredAt: triggeredAt.toISOString(),
          updatedAt: run.updatedAt.toISOString(),
          startedAt: startedAt ? startedAt.toISOString() : undefined,
          delayUntil: run.delayUntil ? run.delayUntil.toISOString() : undefined,
          hasFinished,
          finishedAt: hasFinished
            ? (run.completedAt?.toISOString() ?? run.updatedAt.toISOString())
            : undefined,
          isTest: run.isTest,
          status: run.status,
          version: run.taskVersion,
          taskIdentifier: run.taskIdentifier,
          spanId: run.spanId,
          isReplayable: true,
          isCancellable: isCancellableRunStatus(run.status),
          isPending: isPendingRunStatus(run.status),
          environment: displayableEnvironment,
          idempotencyKey: run.idempotencyKey ? run.idempotencyKey : undefined,
          ttl: run.ttl ? run.ttl : undefined,
          expiredAt: run.expiredAt ? run.expiredAt.toISOString() : undefined,
          costInCents: run.costInCents,
          baseCostInCents: run.baseCostInCents,
          usageDurationMs: Number(run.usageDurationMs),
          tags: run.runTags ? run.runTags.sort((a, b) => a.localeCompare(b)) : [],
          depth: run.depth,
          rootTaskRunId: run.rootTaskRunId,
          metadata: run.metadata,
          metadataType: run.metadataType,
          payload: run.payload,
          payloadType: run.payloadType,
          output: run.output,
          outputType: run.outputType,
          machinePreset: run.machinePreset ? machinePresetFromRun(run)?.name : undefined,
          queue: {
            name: run.queue.replace("task/", ""),
            type: run.queue.startsWith("task/") ? "task" : "custom",
          },
          region: regionForDisplay(run.region, run.workerQueue),
          taskKind: annotations?.taskKind ?? "STANDARD",
          /** Set on a buffered task's runs: the window's item count, close and buffer key. */
          buffer: annotations?.buffer ?? null,
          latestReplay: latestReplays.get(run.friendlyId) ?? null,
        };
      }),
      pagination: {
        next: pagination.nextCursor ?? undefined,
        previous: pagination.previousCursor ?? undefined,
      },
      possibleTasks,
      bulkActions: bulkActions.map((bulkAction) => ({
        id: bulkAction.friendlyId,
        type: bulkAction.type,
        createdAt: bulkAction.createdAt,
        name: bulkAction.name || bulkAction.friendlyId,
      })),
      filters: {
        tasks: tasks || [],
        versions: versions || [],
        statuses: statuses || [],
        bufferKeys: bufferKey ? [bufferKey] : [],
        from: time.from,
        to: time.to,
        period: appliedPeriod,
        isDefaultPeriod: appliedPeriod !== undefined && !period && !from && !to,
      },
      hasFilters,
      hasAnyRuns,
    };
  }
}
