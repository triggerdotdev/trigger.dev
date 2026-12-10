import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

/**
 * Waitpoint rows, Postgres checkpoints, attempts, batch rows and waitpoint tags, none of which this
 * store holds. Each read answers "none held" with no command, so the router's fan-out finds the
 * row on the store that holds it. Each write stays refused: a Postgres waitpoint co-located with a
 * run of this store, or a Postgres checkpoint of one, has nowhere to go.
 */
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
  | "findBatchTaskRunOptionsById"
  | "findBatchTaskRunByFriendlyId"
  | "findBatchTaskRunByIdempotencyKey"
  | "updateManyBatchTaskRun"
  | "countBatchTaskRunItems"
  | "createBatchTaskRunItem"
  | "upsertWaitpointTag"
  | "findManyWaitpointTags"
> {
  const none = async () => null;
  const empty = async () => [];
  return {
    findWaitpoint: none,
    findWaitpointOnPrimary: none,
    findTaskRunAttempt: none,
    findTaskRunCheckpointById: none,
    findBatchTaskRunById: none,
    findBatchTaskRunOptionsById: none,
    findBatchTaskRunByFriendlyId: none,
    findBatchTaskRunByIdempotencyKey: none,
    findManyWaitpoints: empty,
    findManyWaitpointTags: empty,
    countBatchTaskRunItems: async () => 0,
    ...refuseOperations([
      "createWaitpoint",
      "upsertWaitpoint",
      "updateWaitpoint",
      "markWaitpointCompleted",
      "forWaitpointCompletion",
      "createTaskRunCheckpoint",
      "markBatchWaitpointOnStore",
      "createBatchTaskRun",
      "updateBatchTaskRun",
      "updateManyBatchTaskRun",
      "createBatchTaskRunItem",
      "upsertWaitpointTag",
    ]),
  };
}
