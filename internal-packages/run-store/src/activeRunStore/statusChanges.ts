import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function statusChangesOperations(
  context: ActiveRunStoreContext
): Pick<
  RunStoreOperations,
  "failRunPermanently" | "suspendForCheckpoint" | "resumeFromCheckpoint"
> {
  return refuseOperations(["failRunPermanently", "suspendForCheckpoint", "resumeFromCheckpoint"]);
}
