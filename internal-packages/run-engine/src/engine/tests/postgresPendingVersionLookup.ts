import { type PrismaClient } from "@trigger.dev/database";
import { PARKED_ON_EXTERNAL_DEPLOYMENT_STATUS_REASON } from "../systems/pendingVersionSystem.js";
import type {
  PendingVersionRunIdLookup,
  PendingVersionRunIdLookupOptions,
  PendingVersionRunIdLookupResult,
} from "../services/pendingVersionLookup.js";

/**
 * Test-only Postgres-backed lookup. Performs the same query the system
 * used to issue directly before the ClickHouse migration. Lets the
 * existing pendingVersion tests keep exercising the end-to-end transition
 * without spinning up a ClickHouse container.
 *
 * Not exported from the package — for in-package tests only.
 */
export class PostgresPendingVersionRunIdLookup implements PendingVersionRunIdLookup {
  readonly name = "test-postgres";

  constructor(private readonly prisma: PrismaClient) {}

  async lookupPendingVersionRunIds(
    options: PendingVersionRunIdLookupOptions
  ): Promise<PendingVersionRunIdLookupResult> {
    if (options.taskIdentifiers.length === 0 || options.queues.length === 0) {
      return { runIds: [] };
    }

    const { after } = options;

    const rows = await this.prisma.taskRun.findMany({
      where: {
        AND: [
          after
            ? {
                OR: [
                  { createdAt: { gt: after.createdAt } },
                  { createdAt: after.createdAt, id: { gt: after.runId } },
                ],
              }
            : {},
        ],
        runtimeEnvironmentId: options.environmentId,
        projectId: options.projectId,
        status: "PENDING_VERSION",
        taskIdentifier: { in: options.taskIdentifiers },
        queue: { in: options.queues },
        OR: [
          { statusReason: null },
          { statusReason: { not: PARKED_ON_EXTERNAL_DEPLOYMENT_STATUS_REASON } },
          ...(options.externalDeploymentId
            ? [
                {
                  statusReason: PARKED_ON_EXTERNAL_DEPLOYMENT_STATUS_REASON,
                  annotations: {
                    path: ["externalDeploymentId"],
                    equals: options.externalDeploymentId,
                  },
                },
              ]
            : []),
        ],
      },
      select: { id: true, createdAt: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: options.limit,
    });

    const last = rows[rows.length - 1];

    return {
      runIds: rows.map((r) => r.id),
      last: last && { createdAt: last.createdAt, runId: last.id },
    };
  }
}
