import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { waitsOperations } from "./blockEdges.js";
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
    ...waitsOperations(context),
    // Marker block
    ...refuseOperations(["markRunWaitpointsOnStore"]),
  };
}
