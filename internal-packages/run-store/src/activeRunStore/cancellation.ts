import { defineActiveRunWrite, writeActiveRun, writtenActiveRunRow } from "./activeRunWrite.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";

export function cancellationOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "cancelRun" | "recordBulkActionMembership"> {
  defineActiveRunWrite(context.runner);

  // `tx` is not read. The bulk action at the end of the list, duplicates kept, as the counterpart's
  // `{ push }`; a run already completed takes it too.
  async function recordBulkActionMembership(runId: string, bulkActionId: string): Promise<void> {
    const result = await writeActiveRun(context, {
      runId,
      operation: "recordBulkActionMembership",
      record: {},
      append: { bulkActionGroupIds: [bulkActionId] },
      returning: [],
    });
    writtenActiveRunRow(context, result, runId, "recordBulkActionMembership");
  }

  return { recordBulkActionMembership, ...refuseOperations(["cancelRun"]) };
}
