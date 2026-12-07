import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function debounceOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "rewriteDebouncedRun"> {
  return refuseOperations(["rewriteDebouncedRun"]);
}
