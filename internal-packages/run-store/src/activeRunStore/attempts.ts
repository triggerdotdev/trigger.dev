import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function attemptsOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "startAttempt" | "recordRetryOutcome" | "completeAttemptSuccess"> {
  return refuseOperations(["startAttempt", "recordRetryOutcome", "completeAttemptSuccess"]);
}
