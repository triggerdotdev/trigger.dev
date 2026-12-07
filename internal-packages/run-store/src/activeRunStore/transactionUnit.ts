import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function transactionUnitOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "runInTransaction"> {
  return refuseOperations(["runInTransaction"]);
}
