import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { waitsOperations } from "./blockEdges.js";
import { snapshotOperations } from "./snapshots.js";
import { waitpointsMarkerOperations } from "./waitpointsMarker.js";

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
    ...waitpointsMarkerOperations(context),
  };
}
