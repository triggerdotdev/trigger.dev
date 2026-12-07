import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";

// This store holds no keyed run: `createRun` refuses the key fields. Both answer "none held", with
// no command, for every input.
export function idempotencyKeyFieldsOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "clearIdempotencyKey" | "findRunsByIdempotencyKeys"> {
  return {
    clearIdempotencyKey: async () => ({ count: 0 }),
    findRunsByIdempotencyKeys: async () => [],
  };
}
