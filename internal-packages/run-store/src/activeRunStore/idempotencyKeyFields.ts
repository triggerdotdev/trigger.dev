import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function idempotencyKeyFieldsOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "clearIdempotencyKey" | "findRunsByIdempotencyKeys"> {
  return refuseOperations(["clearIdempotencyKey", "findRunsByIdempotencyKeys"]);
}
