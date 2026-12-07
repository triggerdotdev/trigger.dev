import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function ttlExpiryOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "expireRun" | "expireRunsBatch"> {
  return refuseOperations(["expireRun", "expireRunsBatch"]);
}
