import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function metadataTagsStreamsOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "updateMetadata" | "pushTags" | "pushRealtimeStream"> {
  return refuseOperations(["updateMetadata", "pushTags", "pushRealtimeStream"]);
}
