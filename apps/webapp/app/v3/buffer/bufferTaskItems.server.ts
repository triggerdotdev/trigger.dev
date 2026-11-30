import type { BufferConfig, BufferRequestBody } from "@trigger.dev/core/v3";
import { $replica } from "~/db.server";
import { DefaultTriggerTaskValidator } from "~/runEngine/validators/triggerTaskValidator";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import {
  parseBufferConfig,
  parseExecutionPolicy,
  parseTaskGates,
} from "~/services/taskMetadataCache.server";
import { taskMetadataCacheInstance } from "~/services/taskMetadataCacheInstance.server";
import {
  findCurrentWorkerDeployment,
  findCurrentWorkerFromEnvironment,
} from "../models/workerDeployment.server";
import { ServiceValidationError } from "../services/common.server";
import { BufferResponseError } from "./bufferStore.server";
import { bufferItems } from "./bufferTrigger.server";

/**
 * A buffer request for `taskId`: the task's current version must be buffered and the environment
 * entitled to run it, then the items are stored. Throws `ServiceValidationError` or
 * `BufferResponseError` with the status and message the caller gets.
 */
export async function bufferTaskItems({
  taskId,
  environment,
  items,
}: {
  taskId: string;
  environment: AuthenticatedEnvironment;
  items: BufferRequestBody["items"];
}): Promise<void> {
  const meta = await currentBufferConfig(environment, taskId);
  if (!meta) {
    throw new ServiceValidationError(`Task "${taskId}" not found`, 404);
  }
  if (!meta.buffer) {
    throw new ServiceValidationError(
      `"${taskId}" isn't a buffered task. Use trigger or batchTrigger to start a run per item. ` +
        `If it is defined with buffer.task, deploy it again with a CLI at least as new as your SDK.`,
      400
    );
  }

  const entitlement = await new DefaultTriggerTaskValidator().validateEntitlement({ environment });
  if (!entitlement.ok) {
    throw new BufferResponseError(entitlement.error.message, 403, { "x-should-retry": "false" });
  }

  await bufferItems({ taskId, environment, items, config: meta.buffer });
}

/**
 * The current version of the task, with its window settings when it's buffered: from the task
 * metadata cache, else from the replica, writing the cache back. An entry for a buffered task
 * without window settings (written by the trigger path, which doesn't read them) counts as a miss.
 * With `fresh`, skips the cache and reads that client instead.
 */
export async function currentBufferConfig(
  environment: AuthenticatedEnvironment,
  slug: string,
  fresh?: typeof $replica
): Promise<{ buffer: BufferConfig | null } | null> {
  const db = fresh ?? $replica;
  const cached = fresh
    ? undefined
    : await taskMetadataCacheInstance.getCurrent(environment.id, slug);
  if (cached && (cached.triggerSource !== "BUFFERED" || cached.buffer)) {
    return { buffer: cached.buffer ?? null };
  }

  let worker: { id: string } | null;
  let templateKey: string | null = null;
  if (environment.type === "DEVELOPMENT") {
    worker = await findCurrentWorkerFromEnvironment(environment, db);
  } else {
    const deployment = await findCurrentWorkerDeployment({
      environmentId: environment.id,
      prismaClient: db,
    });
    worker = deployment?.worker ?? null;
    templateKey = deployment?.templateKey ?? null;
  }
  if (!worker) return null;

  const row = await db.backgroundWorkerTask.findFirst({
    where: { workerId: worker.id, runtimeEnvironmentId: environment.id, slug },
    select: {
      ttl: true,
      triggerSource: true,
      executionPolicy: true,
      gates: true,
      config: true,
      queue: { select: { id: true, name: true } },
    },
  });
  if (!row) return null;

  const buffer = parseBufferConfig(row.triggerSource, row.config);
  void taskMetadataCacheInstance.setByCurrentWorker(
    environment.id,
    worker.id,
    {
      slug,
      ttl: row.ttl,
      triggerSource: row.triggerSource,
      executionPolicy: parseExecutionPolicy(row.executionPolicy),
      queueId: row.queue?.id ?? null,
      queueName: row.queue?.name ?? "",
      gates: parseTaskGates(row.gates),
      buffer,
    },
    templateKey
  );
  return { buffer };
}
