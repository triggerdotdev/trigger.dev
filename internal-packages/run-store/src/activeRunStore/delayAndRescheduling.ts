import { generateInternalId } from "@trigger.dev/core/v3/isomorphic";
import type { Prisma, TaskRun } from "@trigger.dev/database";
import { entryFromReschedule } from "../snapshotEntry.js";
import { metadataWithSnapshotResidency } from "../snapshotResidency.js";
import type { RescheduleSnapshotInput } from "../types.js";
import { defineActiveRunWrite, writeActiveRun, writtenActiveRunRow } from "./activeRunWrite.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { stageActiveRunEntry, type StagedActiveRunEntry } from "./snapshotState.js";

/**
 * The entry of a reschedule, as the snapshot decorator builds it for a redis-primary run: the
 * caller's id and time, or new ones, and the residency stamped on its metadata. The status,
 * description and run status the snapshot leaves out are the counterpart's defaults. It sets no head
 * guard, as the decorator sets none.
 */
function rescheduleEntry(runId: string, snapshot: RescheduleSnapshotInput): StagedActiveRunEntry {
  const id = snapshot.id ?? generateInternalId();
  const createdAt = snapshot.createdAt ?? new Date();
  const snapshotMetadata = metadataWithSnapshotResidency(
    snapshot.snapshotMetadata,
    "redis-primary"
  ) as Prisma.InputJsonObject;
  const entry = entryFromReschedule(
    { id, runId, createdAt },
    { ...snapshot, id, createdAt, snapshotMetadata }
  );
  return stageActiveRunEntry(entry, undefined);
}

/**
 * A delayed run's writes: its delay moved, and its enqueue when the delay ends. Each is one
 * commit script, the run-ops Postgres store's update by id, answered with the row. `tx` is
 * not read. Neither joins a transaction unit: every engine call of them runs inside the engine's run
 * lock.
 */
export function delayAndReschedulingOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "rescheduleRun" | "enqueueDelayedRun"> {
  defineActiveRunWrite(context.runner);

  /**
   * The delay, the queue timestamp when given, and with a snapshot its entry, in one script. With a
   * snapshot the organisation is the snapshot write's tenant guard; without one (the webapp's
   * reschedule) no organisation is checked. `snapshotRoute` and `writeSnapshotRow` are not read:
   * every run of this store is redis-primary.
   *
   * Stated difference: a reschedule sent again with the same snapshot id answers the current row and
   * writes nothing, where the counterpart throws P2002 on the snapshot id. The engine mints a new id
   * for every call.
   */
  async function rescheduleRun(
    runId: string,
    data: { delayUntil: Date; queueTimestamp?: Date; snapshot?: RescheduleSnapshotInput }
  ): Promise<TaskRun> {
    const result = await writeActiveRun(context, {
      runId,
      operation: "rescheduleRun",
      record: { delayUntil: data.delayUntil, queueTimestamp: data.queueTimestamp },
      ...(data.snapshot && {
        organizationId: data.snapshot.organizationId,
        entries: [rescheduleEntry(runId, data.snapshot)],
      }),
    });
    return writtenActiveRunRow(context, result, runId, "rescheduleRun");
  }

  // `DelayedRunSystem.enqueueDelayedRun` writes its `QUEUED` snapshot before this call, as today.
  async function enqueueDelayedRun(runId: string, data: { queuedAt: Date }): Promise<TaskRun> {
    const result = await writeActiveRun(context, {
      runId,
      operation: "enqueueDelayedRun",
      record: { status: "PENDING", queuedAt: data.queuedAt },
    });
    return writtenActiveRunRow(context, result, runId, "enqueueDelayedRun");
  }

  return { rescheduleRun, enqueueDelayedRun };
}
