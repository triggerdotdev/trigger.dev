import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function queueAndDequeueOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "lockRunToWorker" | "requeueRun"> {
  return refuseOperations(["lockRunToWorker", "requeueRun"]);
}
