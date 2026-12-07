import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function delayAndReschedulingOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "rescheduleRun" | "enqueueDelayedRun"> {
  return refuseOperations(["rescheduleRun", "enqueueDelayedRun"]);
}
