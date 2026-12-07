import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function pendingVersionOperations(
  context: ActiveRunStoreContext
): Pick<
  RunStoreOperations,
  "parkPendingVersion" | "promotePendingVersionRuns" | "expireParkedRun"
> {
  return refuseOperations(["parkPendingVersion", "promotePendingVersionRuns", "expireParkedRun"]);
}
