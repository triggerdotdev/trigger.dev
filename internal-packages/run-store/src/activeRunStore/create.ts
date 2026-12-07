import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function createOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "createRun" | "createCancelledRun" | "createFailedRun"> {
  return refuseOperations(["createRun", "createCancelledRun", "createFailedRun"]);
}
