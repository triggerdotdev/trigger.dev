import type { RewriteDebouncedRunData, TaskRunWithWaitpoint } from "../types.js";
import { defineActiveRunWrite, writeActiveRun, writtenActiveRunRow } from "./activeRunWrite.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";

/**
 * A debounced run rewritten by a later trigger in its window. One commit script, the
 * run-ops Postgres store's update by id. `tx` is not read. It joins no transaction unit: the engine
 * calls it inside its run lock.
 */
export function debounceOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "rewriteDebouncedRun"> {
  defineActiveRunWrite(context.runner);

  // The columns as given (one left `undefined` is kept; `runTags` replaces the whole list), answered
  // with the row and no run waitpoint, as the dedicated counterpart answers a run whose run
  // waitpoint is not a Postgres row.
  async function rewriteDebouncedRun(
    runId: string,
    data: RewriteDebouncedRunData
  ): Promise<TaskRunWithWaitpoint> {
    const result = await writeActiveRun(context, {
      runId,
      operation: "rewriteDebouncedRun",
      record: {
        payload: data.payload,
        payloadType: data.payloadType,
        metadata: data.metadata,
        metadataType: data.metadataType,
        maxAttempts: data.maxAttempts,
        maxDurationInSeconds: data.maxDurationInSeconds,
        machinePreset: data.machinePreset,
        runTags: data.runTags,
      },
    });
    const row = writtenActiveRunRow(context, result, runId, "rewriteDebouncedRun");
    return { ...row, associatedWaitpoint: null };
  }

  return { rewriteDebouncedRun };
}
