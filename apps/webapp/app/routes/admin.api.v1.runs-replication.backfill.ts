import { withAdminApi } from "~/services/adminApi.server";
import { type ActionFunctionArgs, json } from "@remix-run/server-runtime";
import { type TaskRun, boundedIn } from "@trigger.dev/database";
import { z } from "zod";
import { prisma } from "~/db.server";
import { runStore } from "~/v3/runStore.server";
import { logger } from "~/services/logger.server";
import { requireAdminApiRequest } from "~/services/personalAccessToken.server";
import { getRunsReplicationGlobal } from "~/services/runsReplicationGlobal.server";
import { runsReplicationInstance } from "~/services/runsReplicationInstance.server";
import { FINAL_RUN_STATUSES } from "~/v3/taskStatus";

const Body = z.object({
  runIds: z.array(z.string()),
});

const MAX_BATCH_SIZE = 50;

async function handleAction({ request }: ActionFunctionArgs) {
  await requireAdminApiRequest(request, { capability: "PLATFORM_OPS" });

  try {
    const body = await request.json();
    const { runIds } = Body.parse(body);

    logger.info("Backfilling runs", { runIds });

    const runs: TaskRun[] = [];
    for (let i = 0; i < runIds.length; i += MAX_BATCH_SIZE) {
      const batch = runIds.slice(i, i + MAX_BATCH_SIZE);
      const batchRuns = await runStore.findRuns(
        {
          where: {
            id: { in: boundedIn(batch) },
            status: {
              in: boundedIn(FINAL_RUN_STATUSES),
            },
          },
        },
        prisma
      );
      runs.push(...batchRuns);
    }

    const service = getRunsReplicationGlobal() ?? runsReplicationInstance;
    if (!service) {
      throw new Error("Runs replication instance not found");
    }

    await service.backfill(
      runs.map((run) => ({
        ...run,
        masterQueue: run.workerQueue,
      }))
    );

    logger.info("Backfilled runs", {
      runCount: runs.length,
      runs: runs.map((run) => ({
        id: run.id,
        friendlyId: run.friendlyId,
        status: run.status,
      })),
    });

    return json({
      success: true,
      runCount: runs.length,
    });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : error }, { status: 400 });
  }
}

export const action = withAdminApi(handleAction);
