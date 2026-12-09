import { withAdminApi } from "~/services/adminApi.server";
import { type ActionFunctionArgs, json } from "@remix-run/server-runtime";
import { z } from "zod";
import { logger } from "~/services/logger.server";
import { requireAdminApiRequest } from "~/services/personalAccessToken.server";
import { WorkerGroupService } from "~/v3/services/worker/workerGroupService.server";

const ParamsSchema = z.object({
  workerGroupId: z.string(),
});

const RequestBodySchema = z.object({
  enableFastPath: z.boolean(),
});

async function handleAction({ request, params }: ActionFunctionArgs) {
  const adminUser = await requireAdminApiRequest(request);

  if (request.method !== "POST") {
    return json({ error: "method not allowed" }, { status: 405, headers: { Allow: "POST" } });
  }

  const { workerGroupId } = ParamsSchema.parse(params);

  const body = RequestBodySchema.safeParse(await request.json().catch(() => undefined));

  if (!body.success) {
    return json({ error: "body must be { enableFastPath: boolean }" }, { status: 400 });
  }

  const service = new WorkerGroupService();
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

  return json({
    workerGroup: {
      id: result.workerGroup.id,
      name: result.workerGroup.name,
      masterQueue: result.workerGroup.masterQueue,
    },
    enableFastPath: {
      previous: result.previousEnableFastPath,
      current: result.workerGroup.enableFastPath,
    },
  });
}

export const action = withAdminApi(handleAction);
