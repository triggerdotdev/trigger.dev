import type { TaskRunError } from "@trigger.dev/core/v3/schemas";
import type { Prisma } from "@trigger.dev/database";
import { defineActiveRunWrite, writeActiveRun, writtenActiveRunRow } from "./activeRunWrite.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { activeRunSelectColumns, projectActiveRun, rootRelationAnswers } from "./record.js";

export function cancellationOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "cancelRun" | "recordBulkActionMembership"> {
  defineActiveRunWrite(context.runner);

  // `tx` is not read. The run-ops Postgres store's cancel: one update by id with no status guard,
  // so a completed run is cancelled as there, and `undefined` leaves a column as its spread does.
  // No entry: the engine writes its snapshot after it, as today. A run not held throws P2025.
  async function cancelRun(
    runId: string,
    data: {
      completedAt?: Date;
      error: TaskRunError;
      bulkActionId?: string;
      usageDurationMs?: number;
      costInCents?: number;
    },
    args: { select: Prisma.TaskRunSelect }
  ): Promise<unknown> {
    const result = await writeActiveRun(context, {
      runId,
      operation: "cancelRun",
      record: {
        status: "CANCELED",
        completedAt: data.completedAt,
        error: data.error as Prisma.JsonValue,
        usageDurationMs: data.usageDurationMs,
        costInCents: data.costInCents,
      },
      ...(data.bulkActionId !== undefined && {
        append: { bulkActionGroupIds: [data.bulkActionId] },
      }),
      returning: activeRunSelectColumns(args.select),
    });
    const row = writtenActiveRunRow(context, result, runId, "cancelRun");
    const projection = { select: args.select };
    return projectActiveRun(
      row,
      projection,
      "cancelRun",
      rootRelationAnswers(row, projection, "cancelRun")
    );
  }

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

  return {
    cancelRun: cancelRun as RunStoreOperations["cancelRun"],
    recordBulkActionMembership,
  };
}
