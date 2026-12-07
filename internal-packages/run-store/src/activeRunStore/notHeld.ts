import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function notHeldOperations(
  context: ActiveRunStoreContext
): Pick<
  RunStoreOperations,
  | "createWaitpoint"
  | "upsertWaitpoint"
  | "findWaitpoint"
  | "findWaitpointOnPrimary"
  | "findManyWaitpoints"
  | "updateWaitpoint"
  | "markWaitpointCompleted"
  | "forWaitpointCompletion"
  | "findTaskRunAttempt"
  | "createTaskRunCheckpoint"
  | "findTaskRunCheckpointById"
  | "markBatchWaitpointOnStore"
  | "createBatchTaskRun"
  | "updateBatchTaskRun"
  | "findBatchTaskRunById"
  | "findBatchTaskRunByFriendlyId"
  | "findBatchTaskRunByIdempotencyKey"
  | "updateManyBatchTaskRun"
  | "countBatchTaskRunItems"
  | "createBatchTaskRunItem"
  | "upsertWaitpointTag"
  | "findManyWaitpointTags"
> {
  return refuseOperations([
    "createWaitpoint",
    "upsertWaitpoint",
    "findWaitpoint",
    "findWaitpointOnPrimary",
    "findManyWaitpoints",
    "updateWaitpoint",
    "markWaitpointCompleted",
    "forWaitpointCompletion",
    "findTaskRunAttempt",
    "createTaskRunCheckpoint",
    "findTaskRunCheckpointById",
    "markBatchWaitpointOnStore",
    "createBatchTaskRun",
    "updateBatchTaskRun",
    "findBatchTaskRunById",
    "findBatchTaskRunByFriendlyId",
    "findBatchTaskRunByIdempotencyKey",
    "updateManyBatchTaskRun",
    "countBatchTaskRunItems",
    "createBatchTaskRunItem",
    "upsertWaitpointTag",
    "findManyWaitpointTags",
  ]);
}
