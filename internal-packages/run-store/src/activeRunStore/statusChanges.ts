import type { TaskRunError } from "@trigger.dev/core/v3/schemas";
import type { Prisma, TaskRunStatus } from "@trigger.dev/database";
import {
  defineActiveRunWrite,
  refuseUnansweredWriteProjection,
  writeActiveRun,
  writtenActiveRunRow,
} from "./activeRunWrite.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { activeRunSelectColumns, projectActiveRun, rootRelationAnswers } from "./record.js";

type WriteResult = Awaited<ReturnType<typeof writeActiveRun>>;

// Each write is the run-ops Postgres store's update by id, with no status guard: a write to a
// completed run is accepted. `tx` is not read. The write frame lists the run when its status is
// final after the write and unlists it otherwise.
export function statusChangesOperations(
  context: ActiveRunStoreContext
): Pick<
  RunStoreOperations,
  "failRunPermanently" | "suspendForCheckpoint" | "resumeFromCheckpoint"
> {
  defineActiveRunWrite(context.runner);

  // The written row, projected as the counterpart answers `projection`. Each write refuses a
  // projection this cannot answer before it writes (`refuseUnansweredWriteProjection`).
  function projected(
    result: WriteResult,
    runId: string,
    operation: string,
    projection: { select?: Prisma.TaskRunSelect; include?: Prisma.TaskRunInclude }
  ): unknown {
    const row = writtenActiveRunRow(context, result, runId, operation);
    return projectActiveRun(
      row,
      projection,
      operation,
      rootRelationAnswers(row, projection, operation)
    );
  }

  // Any status is written as given, as the counterpart writes it.
  async function failRunPermanently(
    runId: string,
    data: {
      status: TaskRunStatus;
      completedAt: Date;
      error: TaskRunError;
      usageDurationMs: number;
      costInCents: number;
    },
    args: { select: Prisma.TaskRunSelect }
  ): Promise<unknown> {
    await refuseUnansweredWriteProjection(context, runId, args, "failRunPermanently");
    const result = await writeActiveRun(context, {
      runId,
      operation: "failRunPermanently",
      record: {
        status: data.status,
        completedAt: data.completedAt,
        error: data.error as Prisma.JsonValue,
        usageDurationMs: data.usageDurationMs,
        costInCents: data.costInCents,
      },
      returning: activeRunSelectColumns(args.select),
    });
    return projected(result, runId, "failRunPermanently", { select: args.select });
  }

  async function suspendForCheckpoint(
    runId: string,
    args: { include: Prisma.TaskRunInclude }
  ): Promise<unknown> {
    await refuseUnansweredWriteProjection(context, runId, args, "suspendForCheckpoint");
    const result = await writeActiveRun(context, {
      runId,
      operation: "suspendForCheckpoint",
      record: { status: "WAITING_TO_RESUME" },
    });
    return projected(result, runId, "suspendForCheckpoint", { include: args.include });
  }

  async function resumeFromCheckpoint(
    runId: string,
    args: { select: Prisma.TaskRunSelect }
  ): Promise<unknown> {
    await refuseUnansweredWriteProjection(context, runId, args, "resumeFromCheckpoint");
    const result = await writeActiveRun(context, {
      runId,
      operation: "resumeFromCheckpoint",
      record: { status: "EXECUTING" },
      returning: activeRunSelectColumns(args.select),
    });
    return projected(result, runId, "resumeFromCheckpoint", { select: args.select });
  }

  return {
    failRunPermanently: failRunPermanently as RunStoreOperations["failRunPermanently"],
    suspendForCheckpoint: suspendForCheckpoint as RunStoreOperations["suspendForCheckpoint"],
    resumeFromCheckpoint: resumeFromCheckpoint as RunStoreOperations["resumeFromCheckpoint"],
  };
}
