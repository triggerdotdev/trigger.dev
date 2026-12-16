import { withAdminApi } from "~/services/adminApi.server";
import { type ActionFunctionArgs, json } from "@remix-run/server-runtime";
import { z } from "zod";
import { logger } from "~/services/logger.server";
import { requireAdminApiRequest } from "~/services/personalAccessToken.server";
import { WorkerGroupService } from "~/v3/services/worker/workerGroupService.server";

const ParamsSchema = z.object({
  workerGroupId: z.string(),
});

const RequestBodySchema = z
  .object({
    enableFastPath: z.boolean().optional(),
    // 0-100 overrides enableFastPath for this group's runs; null removes the override.
    fastPathRolloutPercentage: z.number().int().min(0).max(100).nullable().optional(),
  })
  .refine(
    (body) => body.enableFastPath !== undefined || body.fastPathRolloutPercentage !== undefined
  );

async function handleAction({ request, params }: ActionFunctionArgs) {
  const adminUser = await requireAdminApiRequest(request, { capability: "PLATFORM_OPS" });

  if (request.method !== "POST") {
    return json({ error: "method not allowed" }, { status: 405, headers: { Allow: "POST" } });
  }

  const { workerGroupId } = ParamsSchema.parse(params);

  const body = RequestBodySchema.safeParse(await request.json().catch(() => undefined));

  if (!body.success) {
    return json(
      {
        error:
          "body must set enableFastPath (boolean) and/or fastPathRolloutPercentage (integer 0-100, or null to remove it)",
      },
      { status: 400 }
    );
  }

  const service = new WorkerGroupService();
  const response: Record<string, unknown> = {};

  if (body.data.enableFastPath !== undefined) {
    const result = await service.setWorkerGroupFastPath({
      workerGroupId,
      enableFastPath: body.data.enableFastPath,
    });

    if (!result) {
      return json({ error: "worker group not found" }, { status: 404 });
    }

    logger.info("Worker group fast path changed", {
      workerGroupId,
      previous: result.previousEnableFastPath,
      current: result.workerGroup.enableFastPath,
      userId: adminUser.id,
    });

    response.workerGroup = {
      id: result.workerGroup.id,
      name: result.workerGroup.name,
      masterQueue: result.workerGroup.masterQueue,
    };
    response.enableFastPath = {
      previous: result.previousEnableFastPath,
      current: result.workerGroup.enableFastPath,
    };
  }

  if (body.data.fastPathRolloutPercentage !== undefined) {
    const result = await service.setWorkerGroupFastPathRollout({
      workerGroupId,
      percentage: body.data.fastPathRolloutPercentage,
    });

    if (!result) {
      return json({ error: "worker group not found" }, { status: 404 });
    }

    logger.info("Worker group fast path rollout changed", {
      workerGroupId,
      masterQueue: result.workerGroup.masterQueue,
      previous: result.previousPercentage,
      current: result.percentage,
      userId: adminUser.id,
    });

    response.workerGroup = {
      id: result.workerGroup.id,
      name: result.workerGroup.name,
      masterQueue: result.workerGroup.masterQueue,
    };
    response.fastPathRolloutPercentage = {
      previous: result.previousPercentage,
      current: result.percentage,
    };
  }

  return json(response);
}

export const action = withAdminApi(handleAction);
