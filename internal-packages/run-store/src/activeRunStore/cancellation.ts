import type { TaskRunError } from "@trigger.dev/core/v3/schemas";
import type { Prisma } from "@trigger.dev/database";
import {
  defineActiveRunWrite,
  readActiveRunRecord,
  writeActiveRun,
  writtenActiveRunRow,
} from "./activeRunWrite.js";
import { readTarget, type ActiveRunStoreContext, type RunStoreOperations } from "./context.js";
import { hydrateActiveRunRelations } from "./parentAndChild.js";
import {
  ACTIVE_RUN_COLUMNS,
  activeRunSelectColumns,
  decodeActiveRunRecord,
  projectActiveRun,
} from "./record.js";

// The record's columns: any other key of a projection is a relation.
const COLUMNS: ReadonlySet<string> = new Set(Object.keys(ACTIVE_RUN_COLUMNS));

export function cancellationOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "cancelRun" | "recordBulkActionMembership"> {
  defineActiveRunWrite(context.runner);

  // `tx` is not read. The run-ops Postgres store's cancel: one update by id with no status guard,
  // so a completed run is cancelled as there, and `undefined` leaves a column as its spread does.
  // No entry: the engine writes its snapshot after it, as today. A run not held throws P2025.
  // The answer's relations are read on the primary, and the projection checked, before the write:
  // a cancel changes no id column and no child, so they answer as a read after it would, and
  // `childRuns` holds the children listed just before the write, for the engine's fan-out. A read
  // that fails, or a projection this store refuses, rejects with the run unchanged, and nothing
  // after the commit rejects: the engine's retry adds the attempt's usage to the totals it reads,
  // so a rejected cancel that had committed would count it twice. A relative not held is `null`
  // under both forms. A projection naming no relation reads nothing first.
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
    const projection = { select: args.select };
    const hydrated = await relationsBeforeWrite(runId, projection);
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
    return projectActiveRun(row, projection, "cancelRun", hydrated);
  }

  // The relations `projectActiveRun` answers for the run, from its record on the primary, after
  // the same projection of that record has passed. `{}` with no read when the projection names no
  // relation (`associatedWaitpoint` is answered `null` without one). The record read is only the
  // columns that projection reads (`activeRunSelectColumns`: `id`, the selected columns and the id
  // columns of the named relations), not the payload or output. A run not held is answered as the
  // write answers it, without the write.
  async function relationsBeforeWrite(
    runId: string,
    projection: { select: Prisma.TaskRunSelect }
  ): Promise<Record<string, unknown>> {
    const relations = Object.keys(projection.select).filter(
      (key) => !COLUMNS.has(key) && key !== "associatedWaitpoint"
    );
    if (relations.length === 0) return {};
    const columns = activeRunSelectColumns(projection.select);
    const { hash } = await readActiveRunRecord(
      context,
      runId,
      "cancelRun",
      context.primaryReadClient,
      columns
    );
    if (Object.keys(hash).length === 0) {
      return writtenActiveRunRow(context, { outcome: "notHeld" }, runId, "cancelRun");
    }
    const before = decodeActiveRunRecord(hash, columns);
    const { hydrated } = await hydrateActiveRunRelations(
      context,
      [before],
      projection,
      "cancelRun",
      readTarget(context, context.primaryReadClient)
    );
    projectActiveRun(before, projection, "cancelRun", hydrated[0]);
    return hydrated[0];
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
