import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function cancellationOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "cancelRun" | "recordBulkActionMembership"> {
  return refuseOperations(["cancelRun", "recordBulkActionMembership"]);
}
