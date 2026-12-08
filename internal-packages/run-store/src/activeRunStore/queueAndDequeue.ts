import type { Prisma, TaskRun } from "@trigger.dev/database";
import { entryFromLock } from "../snapshotEntry.js";
import { metadataWithSnapshotResidency } from "../snapshotResidency.js";
import { SnapshotWriteUnavailableError } from "../taskRunExecutionSnapshotStore.js";
import { lockedRunSelect, type LockedRun, type LockRunData } from "../types.js";
import { defineActiveRunWrite, readActiveRunRecord, writeActiveRun } from "./activeRunWrite.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { answerNotHeld } from "./notHeldAnswer.js";
import {
  ACTIVE_RUN_COLUMNS,
  decodeActiveRunRecord,
  projectActiveRun,
  rootRelationAnswers,
} from "./record.js";
import { buildActiveRunCycle, stageActiveRunEntry } from "./snapshotState.js";

type WriteResult = Awaited<ReturnType<typeof writeActiveRun>>;

const COLUMNS: ReadonlySet<string> = new Set(Object.keys(ACTIVE_RUN_COLUMNS));

// The columns of `lockedRunSelect`, `id` among them: the lock's write returns these only, so a dequeue
// does not read the payload, output or metadata back from MemoryDB.
const LOCKED_RUN_COLUMNS = Object.keys(lockedRunSelect) as Array<keyof TaskRun>;

function projectRequeued(row: TaskRun, select: Prisma.TaskRunSelect): Record<string, unknown> {
  const projection = { select };
  return projectActiveRun(
    row,
    projection,
    "requeueRun",
    rootRelationAnswers(row, projection, "requeueRun")
  );
}

export function queueAndDequeueOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "lockRunToWorker" | "requeueRun"> {
  defineActiveRunWrite(context.runner);

  // The row a write answers. A run not held throws as the counterpart's update does (P2025); the
  // tenant, lost-state and head refusals throw as the snapshot write does.
  function writtenRow(result: WriteResult, runId: string, operation: string): TaskRun {
    switch (result.outcome) {
      case "notHeld":
        return answerNotHeld(context, {
          runIds: [runId],
          operation,
          readFrom: "primary",
          answer: null,
          throwsWhenMissing: true,
        }) as never;
      case "orgMismatch":
        throw new SnapshotWriteUnavailableError(runId, "snapshot organization mismatch");
      case "stateLost":
        throw new SnapshotWriteUnavailableError(runId, "snapshot state incomplete");
      case "forked":
        throw new Error("snapshot prepare rejected: forkGuard");
    }
    return result.row as TaskRun;
  }

  // `tx` is not read. The record change is the run-ops Postgres store's lock update and the entry
  // the snapshot decorator's lock entry, written together in one script. The organisation check is
  // the snapshot write's tenant guard. The answer is `lockedRunSelect`, as the counterpart's.
  async function lockRunToWorker(runId: string, data: LockRunData): Promise<LockedRun> {
    const createdAt = data.snapshot.createdAt ?? new Date();
    const snapshotMetadata = metadataWithSnapshotResidency(
      data.snapshot.snapshotMetadata,
      "redis-primary"
    ) as Prisma.InputJsonObject;
    const snapshot = { ...data.snapshot, createdAt, snapshotMetadata };
    const entry = entryFromLock({ id: data.snapshot.id, runId, createdAt }, snapshot);
    // A resume lock carries the head's completed-waitpoint cycle forward, with no records resolver.
    // Rebuild the refs exactly: each indexed order position, duplicates kept (e.g. [A,B,A]), then
    // each distinct unindexed id.
    const inOrder = new Set(snapshot.completedWaitpointOrder);
    const seenUnindexed = new Set<string>();
    const completedWaitpoints: { id: string; index?: number }[] =
      snapshot.completedWaitpointOrder.map((id, index) => ({ id, index }));
    for (const id of snapshot.completedWaitpointIds) {
      if (inOrder.has(id) || seenUnindexed.has(id)) continue;
      seenUnindexed.add(id);
      completedWaitpoints.push({ id });
    }
    const cycle = await buildActiveRunCycle(context, runId, completedWaitpoints, undefined);
    const result = await writeActiveRun(context, {
      runId,
      operation: "lockRunToWorker",
      organizationId: data.snapshot.organizationId,
      record: {
        status: "DEQUEUED",
        lockedAt: data.lockedAt,
        lockedById: data.lockedById,
        lockedToVersionId: data.lockedToVersionId,
        lockedQueueId: data.lockedQueueId,
        lockedRetryConfig: (data.lockedRetryConfig ?? undefined) as Prisma.JsonValue | undefined,
        startedAt: data.startedAt,
        baseCostInCents: data.baseCostInCents,
        machinePreset: data.machinePreset,
        taskVersion: data.taskVersion,
        sdkVersion: data.sdkVersion ?? undefined,
        cliVersion: data.cliVersion ?? undefined,
        maxDurationInSeconds: data.maxDurationInSeconds ?? undefined,
        maxAttempts: data.maxAttempts ?? undefined,
      },
      entries: [{ ...stageActiveRunEntry(entry, cycle), expectedCur: snapshot.previousSnapshotId }],
      returning: LOCKED_RUN_COLUMNS,
    });
    return projectActiveRun(
      writtenRow(result, runId, "lockRunToWorker"),
      { select: lockedRunSelect },
      "lockRunToWorker"
    ) as LockedRun;
  }

  // `tx` is not read. One write, not a unit: today's requeue is not atomic with anything else. A
  // projection naming anything but columns is checked against the record before the write, so one
  // the store cannot answer is refused with the run unchanged; the relations it answers read only
  // columns the requeue does not set. A run not held is left to the write's answer.
  async function requeueRun(
    runId: string,
    args: { select: Prisma.TaskRunSelect; workerQueue?: string }
  ): Promise<unknown> {
    if (!Object.keys(args.select).every((key) => COLUMNS.has(key))) {
      const { hash } = await readActiveRunRecord(
        context,
        runId,
        "requeueRun",
        context.primaryReadClient
      );
      if (Object.keys(hash).length > 0) projectRequeued(decodeActiveRunRecord(hash), args.select);
    }
    const result = await writeActiveRun(context, {
      runId,
      operation: "requeueRun",
      record: { status: "PENDING", ...(args.workerQueue ? { workerQueue: args.workerQueue } : {}) },
    });
    return projectRequeued(writtenRow(result, runId, "requeueRun"), args.select);
  }

  return {
    lockRunToWorker,
    requeueRun: requeueRun as RunStoreOperations["requeueRun"],
  };
}
