import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function readsByIdOperations(
  context: ActiveRunStoreContext
): Pick<
  RunStoreOperations,
  "findRun" | "findRunOrThrow" | "findRunOnPrimary" | "findRuns" | "findRunsByIds"
> {
  return refuseOperations([
    "findRun",
    "findRunOrThrow",
    "findRunOnPrimary",
    "findRuns",
    "findRunsByIds",
  ]);
}
