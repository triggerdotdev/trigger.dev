import type { TaskRunError } from "@trigger.dev/core/v3/schemas";
import type { Prisma } from "@trigger.dev/database";
import type { ExpireSnapshotInput, PromotePendingVersionArgs } from "../types.js";
import { defineActiveRunWrite, writeActiveRun, writtenActiveRunRow } from "./activeRunWrite.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { answerNotHeld } from "./notHeldAnswer.js";
import { activeRunSelectColumns, projectActiveRun, rootRelationAnswers } from "./record.js";
import { expiryEntry } from "./ttlExpiry.js";

type WriteResult = Awaited<ReturnType<typeof writeActiveRun>>;

/**
 * A run waiting for a deployed version: parked, promoted, or expired while parked. Each is one
 * `activeRunCommitWriteIndexedStateEveryEntryReturning`, the run-ops Postgres store's update by id.
 * `tx` is not read.
 */
export function pendingVersionOperations(
  context: ActiveRunStoreContext
): Pick<
  RunStoreOperations,
  "parkPendingVersion" | "promotePendingVersionRuns" | "expireParkedRun"
> {
  defineActiveRunWrite(context.runner);

  // The counterpart's `updateMany` (promotion) or caught update (parked expiry) by id and status: a
  // run no longer parked, or one not held, answers `{ count: 0 }`.
  function counted(result: WriteResult, runId: string, operation: string): { count: number } {
    if (result.outcome === "conditionFailed") return { count: 0 };
    if (result.outcome === "notHeld") {
      return answerNotHeld(context, {
        runIds: [runId],
        operation,
        readFrom: "primary",
        answer: { count: 0 },
      });
    }
    writtenActiveRunRow(context, result, runId, operation);
    return { count: 1 };
  }

  // Called by the dequeue outside a unit; the engine writes its snapshot after it, as today.
  async function parkPendingVersion(
    runId: string,
    data: { statusReason: string },
    args: { select: Prisma.TaskRunSelect }
  ): Promise<unknown> {
    const result = await writeActiveRun(context, {
      runId,
      operation: "parkPendingVersion",
      record: { status: "PENDING_VERSION", statusReason: data.statusReason },
      returning: activeRunSelectColumns(args.select),
    });
    const row = writtenActiveRunRow(context, result, runId, "parkPendingVersion");
    const projection = { select: args.select };
    return projectActiveRun(
      row,
      projection,
      "parkPendingVersion",
      rootRelationAnswers(row, projection, "parkPendingVersion")
    );
  }

  /**
   * Outside a unit it commits at once. Inside the engine's promotion unit it stages: its status
   * condition is checked against the unit's view (the count is that check's), and again by the
   * commit script, with the unit's `QUEUED` or `DELAYED` snapshot. It holds no lock: every engine
   * call of it runs inside the engine's run lock, which keeps the run's other writers out.
   */
  async function promotePendingVersionRuns(
    runId: string,
    args?: PromotePendingVersionArgs
  ): Promise<{ count: number }> {
    const result = await writeActiveRun(context, {
      runId,
      operation: "promotePendingVersionRuns",
      record: {
        status: args?.status ?? "PENDING",
        lockedToVersionId: args?.lockedToVersionId,
        taskVersion: args?.taskVersion,
        sdkVersion: args?.sdkVersion,
        cliVersion: args?.cliVersion,
      },
      condition: { status: "PENDING_VERSION" },
      returning: [],
    });
    return counted(result, runId, "promotePendingVersionRuns");
  }

  // The record and its `FINISHED` entry in one script, only while the run is parked: a run no
  // longer parked gets no entry, as the decorator collects none on a count of 0. A second call with
  // the entry's id finds the run expired and answers `{ count: 0 }`, as the counterpart's does.
  async function expireParkedRun(
    runId: string,
    data: {
      error: TaskRunError;
      completedAt: Date;
      expiredAt: Date;
      statusReason: string;
      snapshot: ExpireSnapshotInput;
    }
  ): Promise<{ count: number }> {
    const result = await writeActiveRun(context, {
      runId,
      operation: "expireParkedRun",
      organizationId: data.snapshot.organizationId,
      record: {
        status: "EXPIRED",
        statusReason: data.statusReason,
        completedAt: data.completedAt,
        expiredAt: data.expiredAt,
        error: data.error as Prisma.JsonValue,
      },
      entries: [expiryEntry(runId, data.snapshot)],
      condition: { status: "PENDING_VERSION" },
      returning: [],
    });
    if (result.outcome === "duplicate") return { count: 0 };
    return counted(result, runId, "expireParkedRun");
  }

  return {
    parkPendingVersion: parkPendingVersion as RunStoreOperations["parkPendingVersion"],
    promotePendingVersionRuns,
    expireParkedRun,
  };
}
