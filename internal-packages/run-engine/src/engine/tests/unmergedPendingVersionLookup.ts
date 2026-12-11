import { type PrismaClient } from "@trigger.dev/database";
import type {
  PendingVersionRunIdLookup,
  PendingVersionRunIdLookupOptions,
  PendingVersionRunIdLookupResult,
} from "../services/pendingVersionLookup.js";
import { PARKED_ON_EXTERNAL_DEPLOYMENT_STATUS_REASON } from "../systems/pendingVersionSystem.js";

type ReplicatedVersion = {
  runId: string;
  createdAt: Date;
  environmentId: string;
  projectId: string;
  taskIdentifier: string;
  queue: string;
  externalDeploymentId: string;
};

/**
 * Test-only lookup that answers the way the webapp's ClickHouse lookup
 * (`clickhousePendingVersionLookup.server.ts`) does before a merge:
 * `task_runs_v2` is a ReplacingMergeTree read without `FINAL`, so a run's
 * `PENDING_VERSION` version stays visible after the run has moved on, until a
 * background merge collapses it. Here no merge happens: a run once replicated
 * as `PENDING_VERSION` stays a candidate.
 *
 * Same filter and order as the ClickHouse query: environment, task, queue,
 * `external_deployment_id` empty or the landing id, the `after` cursor,
 * ordered by `(created_at, run_id)`, `limit`.
 * Stale ids are within the lookup contract (`services/pendingVersionLookup.ts`).
 *
 * Not exported from the package — for in-package tests only.
 */
export class UnmergedPendingVersionRunIdLookup implements PendingVersionRunIdLookup {
  readonly name = "test-unmerged-clickhouse";

  private readonly replicated = new Map<string, ReplicatedVersion>();

  constructor(private readonly prisma: PrismaClient) {}

  async lookupPendingVersionRunIds(
    options: PendingVersionRunIdLookupOptions
  ): Promise<PendingVersionRunIdLookupResult> {
    await this.replicatePendingVersionRows(options.environmentId);

    const taskIdentifiers = new Set(options.taskIdentifiers);
    const queues = new Set(options.queues);
    const { after } = options;

    const page = [...this.replicated.values()]
      .filter(
        (version) =>
          version.environmentId === options.environmentId &&
          version.projectId === options.projectId &&
          taskIdentifiers.has(version.taskIdentifier) &&
          queues.has(version.queue) &&
          (version.externalDeploymentId === "" ||
            version.externalDeploymentId === options.externalDeploymentId) &&
          (!after || comparePositions(version, after) > 0)
      )
      .sort(comparePositions)
      .slice(0, options.limit);

    const last = page[page.length - 1];
    const result = {
      runIds: page.map((version) => version.runId),
      last: last && { createdAt: last.createdAt, runId: last.runId },
    };

    this.afterRead?.(options, result);

    return result;
  }

  /** Called after each read is answered, so a test can change what the next read sees. */
  afterRead?: (
    options: PendingVersionRunIdLookupOptions,
    result: PendingVersionRunIdLookupResult
  ) => void;

  /** Keeps a run's row out of the lookup until {@link replicateLate}: its replication lags. */
  holdBack(runId: string): void {
    this.heldBack.add(runId);
  }

  replicateLate(runId: string): void {
    this.heldBack.delete(runId);
  }

  private readonly heldBack = new Set<string>();

  // The runs replication service writes every PENDING_VERSION row it sees.
  private async replicatePendingVersionRows(environmentId: string): Promise<void> {
    const rows = await this.prisma.taskRun.findMany({
      where: { runtimeEnvironmentId: environmentId, status: "PENDING_VERSION" },
      select: {
        id: true,
        createdAt: true,
        runtimeEnvironmentId: true,
        projectId: true,
        taskIdentifier: true,
        queue: true,
        statusReason: true,
        annotations: true,
      },
    });

    for (const row of rows) {
      if (this.replicated.has(row.id) || this.heldBack.has(row.id)) continue;

      this.replicated.set(row.id, {
        runId: row.id,
        createdAt: row.createdAt,
        environmentId: row.runtimeEnvironmentId,
        projectId: row.projectId,
        taskIdentifier: row.taskIdentifier,
        queue: row.queue,
        externalDeploymentId: externalDeploymentIdColumn(row),
      });
    }
  }
}

// `ORDER BY created_at ASC, run_id ASC`, the ClickHouse lookup's order (byte order on run_id).
function comparePositions(
  a: { createdAt: Date; runId: string },
  b: { createdAt: Date; runId: string }
): number {
  const byCreatedAt = a.createdAt.getTime() - b.createdAt.getTime();
  if (byCreatedAt !== 0) return byCreatedAt;
  return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
}

// The `external_deployment_id` column, as `runsReplicationService.server.ts` fills it.
function externalDeploymentIdColumn(row: { statusReason: string | null; annotations: unknown }) {
  if (row.statusReason !== PARKED_ON_EXTERNAL_DEPLOYMENT_STATUS_REASON) return "";
  if (typeof row.annotations !== "object" || row.annotations === null) return "";
  const value = (row.annotations as Record<string, unknown>).externalDeploymentId;
  return typeof value === "string" ? value : "";
}
