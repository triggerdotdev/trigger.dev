import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";
import { snapshotOperations } from "./snapshots.js";

export function waitingAndResumingOperations(
  context: ActiveRunStoreContext
): Pick<
  RunStoreOperations,
  | "createExecutionSnapshot"
  | "findLatestExecutionSnapshot"
  | "findExecutionSnapshot"
  | "findManyExecutionSnapshots"
  | "findSnapshotCompletedWaitpointIds"
  | "findSnapshotCompletedWaitpointIdsWithPresence"
  | "readSnapshotRoute"
  | "settlePendingUnit"
  | "createStateHeldCheckpoint"
  | "blockRunWithWaitpointEdges"
  | "findManyTaskRunWaitpoints"
  | "deleteManyTaskRunWaitpoints"
  | "findWaitpointConnectedRunIds"
  | "countPendingWaitpoints"
  | "countPendingWaitpointsWithPresence"
  | "getWaitpointKeyScope"
  | "getWaitpointKeyScopes"
  | "runInWaitpointKeyTransaction"
  | "markRunWaitpointsOnStore"
> {
  return {
    // Snapshot block
    ...snapshotOperations(context),
    // Waits block
    ...refuseOperations([
      "blockRunWithWaitpointEdges",
      "findManyTaskRunWaitpoints",
      "deleteManyTaskRunWaitpoints",
      "findWaitpointConnectedRunIds",
      "countPendingWaitpoints",
      "countPendingWaitpointsWithPresence",
      "getWaitpointKeyScope",
      "getWaitpointKeyScopes",
      "runInWaitpointKeyTransaction",
    ]),
    // Marker block
    ...refuseOperations(["markRunWaitpointsOnStore"]),
  };
}
