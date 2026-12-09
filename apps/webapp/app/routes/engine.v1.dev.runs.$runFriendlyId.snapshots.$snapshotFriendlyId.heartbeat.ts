import type { TypedResponse } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { isExpiredSnapshotOfFinishedRun } from "@internal/run-engine";
import { isPendingUnitInProgress } from "@internal/run-store";
import { RunId, SnapshotId } from "@trigger.dev/core/v3/isomorphic";
import {
  WorkloadHeartbeatRequestBody,
  type WorkloadHeartbeatResponseBody,
} from "@trigger.dev/core/v3/workers";
import { z } from "zod";
import { $replica, prisma } from "~/db.server";
import { logger } from "~/services/logger.server";
import {
  devWorkerAuthorization,
  canIssueDevRunToken,
} from "~/services/devWorkerAuthorization.server";
import { createActionApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import { engine } from "~/v3/runEngine.server";
import { runStore } from "~/v3/runStore.server";
import { refreshRunTokenOnHeartbeat } from "~/v3/services/worker/runTokenRefresh.server";

const { action } = createActionApiRoute(
  {
    authorization: devWorkerAuthorization,
    params: z.object({
      runFriendlyId: z.string(),
      snapshotFriendlyId: z.string(),
    }),
    method: "POST",
  },
  async ({
    authentication,
    request,
    params,
  }): Promise<TypedResponse<WorkloadHeartbeatResponseBody | { error: string }>> => {
    const { runFriendlyId, snapshotFriendlyId } = params;

    let run: Awaited<ReturnType<typeof runStore.findRun>> = null;
    try {
      run = await runStore.findRun(
        {
          friendlyId: params.runFriendlyId,
          runtimeEnvironmentId: authentication.environment.id,
        },
        prisma
      );

      if (!run) {
        throw new Response("You don't have permissions for this run", { status: 401 });
      }
      const foundRun = run;

      const heartbeat = await engine.heartbeatRun({
        runId: RunId.toId(runFriendlyId),
        snapshotId: SnapshotId.toId(snapshotFriendlyId),
        organizationId: authentication.environment.organizationId,
      });

      const runToken = canIssueDevRunToken(authentication)
        ? await refreshRunTokenOnHeartbeat({
            report: await runTokenReport(request),
            heartbeat,
            snapshotFriendlyId,
            environmentId: authentication.environment.id,
            // The dev worker is authenticated for this run's environment, which is the only placement
            // a dev run with an execution policy has.
            sandboxRunId: runFriendlyId,
            findRun: async () => foundRun,
            replica: $replica,
            dev: true,
          })
        : undefined;

      return json({ ok: true, ...(runToken ? { runToken } : {}) });
    } catch (error) {
      // Returned, not thrown: the route builder logs every thrown value as an error.
      if (isPendingUnitInProgress(error)) {
        return json({ error: "Snapshot read temporarily unavailable" }, { status: 503 });
      }
      // The run finished and its snapshot state has since expired: there is nothing to heartbeat.
      if (run && isExpiredSnapshotOfFinishedRun(error, run)) {
        return json(
          { error: "Run already finished" },
          { status: 409, headers: { "x-should-retry": "false" } }
        );
      }
      logger.error("Failed to heartbeat dev run", {
        environmentId: authentication.environment.id,
        error,
      });
      throw error;
    }
  }
);

// Parsed here, not by the route builder, which rejects the empty body older CLIs may send. A
// malformed body must not fail the heartbeat.
async function runTokenReport(request: Request) {
  const body = await request.json().catch(() => undefined);
  return WorkloadHeartbeatRequestBody.safeParse(body).data?.runToken;
}

export { action };
