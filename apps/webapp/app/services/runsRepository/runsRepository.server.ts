import { type ClickHouse } from "@internal/clickhouse";
import { type RunStore } from "@internal/run-store";
import { type Tracer } from "@internal/tracing";
import { type Logger, type LogLevel } from "@trigger.dev/core/logger";
import { MachinePresetName } from "@trigger.dev/core/v3";
import { BulkActionId, RunId } from "@trigger.dev/core/v3/isomorphic";
import { boundedIn, type Prisma, TaskRunStatus } from "@trigger.dev/database";
import parseDuration from "parse-duration";
import { z } from "zod";
import { timeFilters } from "~/components/runs/v3/SharedFilters";
import { type PrismaClientOrTransaction } from "~/db.server";
import { runStore as defaultRunStore } from "~/v3/runStore.server";
import { startActiveSpan } from "~/v3/tracer.server";
import { ClickHouseRunsRepository } from "./clickhouseRunsRepository.server";

/**
 * User-facing message when a runs-list query exceeds a ClickHouse resource limit. It tells the
 * caller how to recover (a narrower time range restores partition pruning), and is safe to show
 * on the dashboard and return from the public API.
 */
const RUNS_LIST_QUERY_TOO_EXPENSIVE_MESSAGE =
  "This query was too expensive to run over the selected time range. Narrow the time window (a shorter period, or a smaller createdAt from/to range) and try again.";

/**
 * Thrown when a runs-list ClickHouse query hits a server-side resource limit (execution time or
 * memory). It is the caller's query being too broad, not a service fault, so it carries a 4xx
 * status and a recovery message rather than surfacing as a 500.
 */
export class RunsListQueryError extends Error {
  public readonly name = "RunsListQueryError";
  public readonly status = 422;
  constructor(
    message: string = RUNS_LIST_QUERY_TOO_EXPENSIVE_MESSAGE,
    options?: { cause?: unknown }
  ) {
    super(message);
    if (options?.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export type RunsRepositoryOptions = {
  clickhouse: ClickHouse;
  prisma: PrismaClientOrTransaction;
  logger?: Logger;
  logLevel?: LogLevel;
  tracer?: Tracer;

  // Injectable run-ops store; defaults to the `~/v3/runStore.server` singleton
  // (passthrough). The list-hydrate fan-out below does not depend on the store
  // routing mixed-residency id sets — it applies the read-through fan-out itself.
  runStore?: RunStore;

  // Run-ops read-through wiring for the list hydrate. Omitted => passthrough.
  readThrough?: {
    // `legacyReplica` is a READ REPLICA handle only — there is no legacy-primary field.
    newClient?: PrismaClientOrTransaction;
    legacyReplica?: PrismaClientOrTransaction;
    // Resolved boot constant; when false the split branch is never entered.
    splitEnabled?: boolean;
  };
};

const RunStatus = z.enum(Object.values(TaskRunStatus) as [TaskRunStatus, ...TaskRunStatus[]]);

const RunListInputOptionsSchema = z.object({
  organizationId: z.string(),
  projectId: z.string(),
  environmentId: z.string(),
  //filters
  tasks: z.array(z.string()).optional(),
  versions: z.array(z.string()).optional(),
  statuses: z.array(RunStatus).optional(),
  tags: z.array(z.string()).optional(),
  // "any" (default) = run has at least one of `tags`; "all" = run has every tag.
  tagsMatch: z.enum(["any", "all"]).optional(),
  scheduleId: z.string().optional(),
  period: z.string().optional(),
  from: z.number().optional(),
  to: z.number().optional(),
  filterByCompletedAt: z.boolean().optional(),
  isTest: z.boolean().optional(),
  rootOnly: z.boolean().optional(),
  batchId: z.string().optional(),
  runId: z.array(z.string()).optional(),
  bulkId: z.string().optional(),
  queues: z.array(z.string()).optional(),
  regions: z.array(z.string()).optional(),
  machines: MachinePresetName.array().optional(),
  errorId: z.string().optional(),
  // A buffered run's buffer key, exact match. Only the buffered task page sets it.
  bufferKey: z.string().optional(),
  taskKinds: z.array(z.string()).optional(),
});

export type RunListInputOptions = z.infer<typeof RunListInputOptionsSchema>;
export type RunListInputFilters = Omit<
  RunListInputOptions,
  "organizationId" | "projectId" | "environmentId"
>;

export type ParsedRunFilters = RunListInputFilters & {
  cursor?: string;
  direction?: "forward" | "backward";
  sources?: string[];
};

export type FilterRunsOptions = Omit<RunListInputOptions, "period"> & {
  period: number | undefined;
};

type Pagination = {
  page: {
    size: number;
    cursor?: string;
    direction?: "forward" | "backward";
  };
};

type OffsetPagination = {
  offset: number;
  limit: number;
};

export type ListedRun = Prisma.TaskRunGetPayload<{
  select: {
    id: true;
    friendlyId: true;
    taskIdentifier: true;
    taskVersion: true;
    runtimeEnvironmentId: true;
    status: true;
    createdAt: true;
    startedAt: true;
    lockedAt: true;
    delayUntil: true;
    updatedAt: true;
    completedAt: true;
    isTest: true;
    spanId: true;
    idempotencyKey: true;
    ttl: true;
    expiredAt: true;
    costInCents: true;
    baseCostInCents: true;
    usageDurationMs: true;
    runTags: true;
    depth: true;
    rootTaskRunId: true;
    batchId: true;
    machinePreset: true;
    queue: true;
    workerQueue: true;
    region: true;
    annotations: true;
  };
}> & {
  /**
   * Source blobs hydrated only when a smart column references them (see
   * `runSelect`). Absent from the default list select; metadata is display-only
   * on the list, payload/output can be large.
   */
  payload?: string;
  payloadType?: string;
  output?: string | null;
  outputType?: string;
  metadata?: string | null;
  metadataType?: string;
};

export type ListRunsOptions = RunListInputOptions &
  Pagination & {
    /**
     * Overrides the default list `select`. The runs list derives this from the
     * visible columns so only the fields a shown column needs are hydrated (in
     * particular payload/output are omitted unless a smart column asks). Must
     * include `id` for hydration keying; behaviour-critical fields are enforced
     * by the caller's `deriveRunSelect`.
     */
    runSelect?: Prisma.TaskRunSelect;
  };

export type TagListOptions = {
  organizationId: string;
  projectId: string;
  environmentId: string;
  period?: string;
  from?: number;
  to?: number;
  /** Performs a case insensitive contains search on the tag name */
  query?: string;
} & OffsetPagination;

export type TagList = {
  tags: string[];
};

type CursorPagination = {
  nextCursor: string | null;
  previousCursor: string | null;
};

export type RunIdsPage = {
  runIds: string[];
  pagination: CursorPagination;
};

export interface IRunsRepository {
  name: string;
  /**
   * A keyset-paginated page of run ids plus the cursors to navigate
   * forward/backward. The cursors are opaque composite `(created_at, run_id)`
   * tokens, so pagination can't duplicate or skip runs. This is the single
   * cursor-aware list primitive — `listRuns` and bulk actions build on it.
   */
  listRunIds(options: ListRunsOptions): Promise<RunIdsPage>;
  /** Returns friendly IDs (e.g., run_xxx) instead of internal UUIDs. Used for ClickHouse task_events queries. */
  listFriendlyRunIds(options: ListRunsOptions): Promise<string[]>;
  listRuns(options: ListRunsOptions): Promise<{
    runs: ListedRun[];
    pagination: {
      nextCursor: string | null;
      previousCursor: string | null;
    };
  }>;
  countRuns(options: RunListInputOptions): Promise<number>;
  listTags(options: TagListOptions): Promise<TagList>;
  runExistsInEnvironment(options: {
    organizationId: string;
    projectId: string;
    environmentId: string;
    createdAtLowerBoundMs?: number;
  }): Promise<boolean>;
}

export class RunsRepository implements IRunsRepository {
  private readonly clickHouseRunsRepository: ClickHouseRunsRepository;

  constructor(private readonly options: RunsRepositoryOptions) {
    this.clickHouseRunsRepository = new ClickHouseRunsRepository(options);
  }

  get name() {
    return "runsRepository";
  }

  async runExistsInEnvironment(options: {
    organizationId: string;
    projectId: string;
    environmentId: string;
    createdAtLowerBoundMs?: number;
  }): Promise<boolean> {
    return startActiveSpan(
      "runsRepository.runExistsInEnvironment",
      async () => this.clickHouseRunsRepository.runExistsInEnvironment(options),
      {
        attributes: {
          "repository.name": "clickhouse",
          organizationId: options.organizationId,
          projectId: options.projectId,
          environmentId: options.environmentId,
        },
      }
    );
  }

  async listRunIds(options: ListRunsOptions): Promise<RunIdsPage> {
    return startActiveSpan(
      "runsRepository.listRunIds",
      async () => this.clickHouseRunsRepository.listRunIds(options),
      {
        attributes: {
          "repository.name": "clickhouse",
          organizationId: options.organizationId,
          projectId: options.projectId,
          environmentId: options.environmentId,
        },
      }
    );
  }

  async listFriendlyRunIds(options: ListRunsOptions): Promise<string[]> {
    return startActiveSpan(
      "runsRepository.listFriendlyRunIds",
      async () => this.clickHouseRunsRepository.listFriendlyRunIds(options),
      {
        attributes: {
          "repository.name": "clickhouse",
          "readThrough.split": Boolean(this.options.readThrough?.splitEnabled),
          organizationId: options.organizationId,
          projectId: options.projectId,
          environmentId: options.environmentId,
        },
      }
    );
  }

  async listRuns(options: ListRunsOptions): Promise<{
    runs: ListedRun[];
    pagination: {
      nextCursor: string | null;
      previousCursor: string | null;
    };
  }> {
    return startActiveSpan(
      "runsRepository.listRuns",
      async () => this.clickHouseRunsRepository.listRuns(options),
      {
        attributes: {
          "repository.name": "clickhouse",
          "readThrough.split": Boolean(this.options.readThrough?.splitEnabled),
          organizationId: options.organizationId,
          projectId: options.projectId,
          environmentId: options.environmentId,
        },
      }
    );
  }

  async countRuns(options: RunListInputOptions): Promise<number> {
    return startActiveSpan(
      "runsRepository.countRuns",
      async () => this.clickHouseRunsRepository.countRuns(options),
      {
        attributes: {
          "repository.name": "clickhouse",
          organizationId: options.organizationId,
          projectId: options.projectId,
          environmentId: options.environmentId,
        },
      }
    );
  }

  async listTags(options: TagListOptions): Promise<TagList> {
    return startActiveSpan(
      "runsRepository.listTags",
      async () => this.clickHouseRunsRepository.listTags(options),
      {
        attributes: {
          "repository.name": "clickhouse",
          organizationId: options.organizationId,
          projectId: options.projectId,
          environmentId: options.environmentId,
        },
      }
    );
  }
}

/** Slack around the bounds, in case the two stores round a timestamp differently. */
const RUN_ID_BOUNDS_MARGIN_MS = 1000;

/**
 * The earliest and latest creation time of the given runs in an environment, or undefined when
 * none of them is found there.
 */
export async function runIdCreatedAtBounds(
  runIds: string[],
  environmentId: string,
  store: RunStore = defaultRunStore
): Promise<{ from: number; to: number } | undefined> {
  const runs = await store.findRuns({
    where: {
      friendlyId: { in: boundedIn(runIds.map((runId) => RunId.toFriendlyId(runId))) },
      runtimeEnvironmentId: environmentId,
    },
    select: { createdAt: true },
  });
  if (runs.length === 0) return undefined;

  let from = Infinity;
  let to = -Infinity;
  for (const run of runs) {
    const createdAt = run.createdAt.getTime();
    if (createdAt < from) from = createdAt;
    if (createdAt > to) to = createdAt;
  }

  return { from: from - RUN_ID_BOUNDS_MARGIN_MS, to: to + RUN_ID_BOUNDS_MARGIN_MS };
}

export function parseRunListInputOptions(data: any): RunListInputOptions {
  return RunListInputOptionsSchema.parse(data);
}

export async function convertRunListInputOptionsToFilterRunsOptions(
  options: RunListInputOptions,
  prisma: RunsRepositoryOptions["prisma"],
  store: RunStore = defaultRunStore
): Promise<FilterRunsOptions> {
  const convertedOptions: FilterRunsOptions = {
    ...options,
    period: undefined,
  };

  // Convert time period to ms. Explicit run IDs target existing runs, so they get no default
  // period: only a period/from/to the caller asked for. Without one, the query is bounded to
  // the creation times of the runs themselves, so ClickHouse reads the parts those runs are in
  // and not the environment's whole history.
  const hasExplicitTime = options.period !== undefined || options.from || options.to;
  const runIdBounds =
    options.runId?.length && !hasExplicitTime
      ? await runIdCreatedAtBounds(options.runId, options.environmentId, store)
      : undefined;
  if (runIdBounds) {
    convertedOptions.period = undefined;
    convertedOptions.from = runIdBounds.from;
    convertedOptions.to = runIdBounds.to;
    // The bounds are creation times.
    convertedOptions.filterByCompletedAt = false;
  } else {
    // Also where none of the IDs is a run in this environment (yet): the default period.
    const time = timeFilters({
      period: options.period,
      from: options.from,
      to: options.to,
    });
    convertedOptions.period = time.period ? (parseDuration(time.period) ?? undefined) : undefined;
  }

  // Cross-DB resolution: BatchTaskRun is a RUN-OPS table. A run-ops batch resident on the
  // dedicated run-ops DB must resolve via the store's NEW->LEGACY probe — a single control-plane
  // client would miss it and leave the friendlyId in the ClickHouse `batch_id` filter, matching
  // nothing. Split off / self-host: the store is a passthrough over the one client.
  if (options.batchId && options.batchId.startsWith("batch_")) {
    const batch = await store.findBatchTaskRunByFriendlyId(options.batchId, options.environmentId);

    if (batch) {
      convertedOptions.batchId = batch.id;
    }
  }

  // ScheduleId can be a friendlyId. TaskSchedule is a CONTROL-PLANE table, so this stays on
  // the passed `prisma` (the control-plane client) in both single-DB and split modes.
  if (options.scheduleId && options.scheduleId.startsWith("sched_")) {
    const schedule = await prisma.taskSchedule.findFirst({
      select: {
        id: true,
      },
      where: {
        friendlyId: options.scheduleId,
        projectId: options.projectId,
      },
    });

    if (schedule) {
      convertedOptions.scheduleId = schedule?.id;
    }
  }

  if (options.bulkId && options.bulkId.startsWith("bulk_")) {
    convertedOptions.bulkId = BulkActionId.toId(options.bulkId);
  }

  if (options.runId) {
    // Convert to friendlyId
    convertedOptions.runId = options.runId.map((r) => RunId.toFriendlyId(r));
  }

  // batchId/runId/scheduleId target specific runs, so rootOnly is meaningless and forced off.
  // tasks is intentionally excluded so rootOnly can narrow a task filter to root runs only.
  if (options.batchId || options.runId?.length || options.scheduleId) {
    convertedOptions.rootOnly = false;
  }

  return convertedOptions;
}
