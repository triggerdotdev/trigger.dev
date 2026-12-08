import { generateInternalId } from "@trigger.dev/core/v3/isomorphic";
import type { Prisma } from "@trigger.dev/database";
import { entryFromCompletion } from "../snapshotEntry.js";
import { metadataWithSnapshotResidency } from "../snapshotResidency.js";
import type { CompletionSnapshotInput } from "../types.js";
import {
  defineActiveRunWrite,
  refuseUnansweredWriteProjection,
  writeActiveRun,
  writtenActiveRunRow,
} from "./activeRunWrite.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { activeRunSelectColumns, projectActiveRun, rootRelationAnswers } from "./record.js";
import { stageActiveRunEntry } from "./snapshotState.js";

type WriteResult = Awaited<ReturnType<typeof writeActiveRun>>;

export function attemptsOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "startAttempt" | "recordRetryOutcome" | "completeAttemptSuccess"> {
  defineActiveRunWrite(context.runner);

  // The written row, projected as the counterpart answers its `select`. Each write refuses a
  // projection this cannot answer before it writes or stages (`refuseUnansweredWriteProjection`).
  function selected(
    result: WriteResult,
    runId: string,
    operation: string,
    select: Prisma.TaskRunSelect
  ): unknown {
    const row = writtenActiveRunRow(context, result, runId, operation);
    const projection = { select };
    return projectActiveRun(
      row,
      projection,
      operation,
      rootRelationAnswers(row, projection, operation)
    );
  }

  /**
   * `tx` is not read. The run-ops Postgres store's attempt start. Outside a unit it commits at once;
   * inside the engine's attempt-start unit it stages, and the unit commits it with the `EXECUTING`
   * snapshot in one script.
   *
   * A staged write holds no lock: between a staged write and the commit, another caller's write of
   * the run commits, and the unit's commit then overwrites the columns it staged; only a moved
   * snapshot head is refused (`forked`). Every engine unit runs inside the engine's run lock
   * (`runLock.lock(...)`), which keeps such writers out, and this write, which joins units, must be
   * called only inside it.
   */
  async function startAttempt(
    runId: string,
    data: {
      attemptNumber: number;
      executedAt?: Date;
      isWarmStart: boolean;
      annotations?: Prisma.InputJsonValue;
    },
    args: { select: Prisma.TaskRunSelect }
  ): Promise<unknown> {
    await refuseUnansweredWriteProjection(context, runId, args, "startAttempt");
    const result = await writeActiveRun(context, {
      runId,
      operation: "startAttempt",
      record: {
        status: "EXECUTING",
        attemptNumber: data.attemptNumber,
        executedAt: data.executedAt,
        isWarmStart: data.isWarmStart,
        annotations: data.annotations as Prisma.JsonValue | undefined,
      },
      returning: activeRunSelectColumns(args.select),
    });
    return selected(result, runId, "startAttempt", args.select);
  }

  // `tx` is not read.
  async function recordRetryOutcome(
    runId: string,
    data: { machinePreset?: string; usageDurationMs: number; costInCents: number },
    args: { select: Prisma.TaskRunSelect }
  ): Promise<unknown> {
    await refuseUnansweredWriteProjection(context, runId, args, "recordRetryOutcome");
    const result = await writeActiveRun(context, {
      runId,
      operation: "recordRetryOutcome",
      record: {
        machinePreset: data.machinePreset,
        usageDurationMs: data.usageDurationMs,
        costInCents: data.costInCents,
      },
      returning: activeRunSelectColumns(args.select),
    });
    return selected(result, runId, "recordRetryOutcome", args.select);
  }

  // `tx` is not read. The record change is the run-ops Postgres store's completion and the entry
  // the snapshot decorator's final entry, written together in one script, which also lists the run
  // for the outflow. The organisation check is the snapshot write's tenant guard. A completion
  // retried after it applied answers the row and writes nothing.
  async function completeAttemptSuccess(
    runId: string,
    data: {
      completedAt: Date;
      output?: string;
      outputType: string;
      usageDurationMs: number;
      costInCents: number;
      snapshot: CompletionSnapshotInput;
    },
    args: { select: Prisma.TaskRunSelect }
  ): Promise<unknown> {
    await refuseUnansweredWriteProjection(context, runId, args, "completeAttemptSuccess");
    const id = data.snapshot.id ?? generateInternalId();
    const createdAt = data.snapshot.createdAt ?? new Date();
    const snapshotMetadata = metadataWithSnapshotResidency(
      data.snapshot.snapshotMetadata,
      "redis-primary"
    ) as Prisma.InputJsonObject;
    const entry = entryFromCompletion(
      { id, runId, createdAt },
      { ...data.snapshot, id, createdAt, snapshotMetadata }
    );
    const result = await writeActiveRun(context, {
      runId,
      operation: "completeAttemptSuccess",
      organizationId: data.snapshot.organizationId,
      record: {
        status: "COMPLETED_SUCCESSFULLY",
        completedAt: data.completedAt,
        output: data.output,
        outputType: data.outputType,
        usageDurationMs: data.usageDurationMs,
        costInCents: data.costInCents,
      },
      entries: [stageActiveRunEntry(entry, undefined)],
      returning: activeRunSelectColumns(args.select),
    });
    return selected(result, runId, "completeAttemptSuccess", args.select);
  }

  return {
    startAttempt: startAttempt as RunStoreOperations["startAttempt"],
    recordRetryOutcome: recordRetryOutcome as RunStoreOperations["recordRetryOutcome"],
    completeAttemptSuccess: completeAttemptSuccess as RunStoreOperations["completeAttemptSuccess"],
  };
}
