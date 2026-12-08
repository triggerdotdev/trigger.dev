import { generateInternalId } from "@trigger.dev/core/v3/isomorphic";
import type { TaskRunError } from "@trigger.dev/core/v3/schemas";
import type { Prisma } from "@trigger.dev/database";
import { entryFromExpire } from "../snapshotEntry.js";
import { metadataWithSnapshotResidency } from "../snapshotResidency.js";
import type { ExpireSnapshotInput } from "../types.js";
import { defineActiveRunWrite, writeActiveRun, writtenActiveRunRow } from "./activeRunWrite.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { refuseOperations } from "./errors.js";
import { activeRunSelectColumns, projectActiveRun, rootRelationAnswers } from "./record.js";
import { stageActiveRunEntry, type StagedActiveRunEntry } from "./snapshotState.js";

/**
 * The `FINISHED` entry of an expiry, as the snapshot decorator builds it for a redis-primary run:
 * the caller's id and time, or new ones, and the residency stamped on its metadata. It sets no head
 * guard, as the decorator sets none.
 */
export function expiryEntry(runId: string, snapshot: ExpireSnapshotInput): StagedActiveRunEntry {
  const id = snapshot.id ?? generateInternalId();
  const createdAt = snapshot.createdAt ?? new Date();
  const snapshotMetadata = metadataWithSnapshotResidency(
    snapshot.snapshotMetadata,
    "redis-primary"
  ) as Prisma.InputJsonObject;
  const entry = entryFromExpire(
    { id, runId, createdAt },
    { ...snapshot, id, createdAt, snapshotMetadata }
  );
  return stageActiveRunEntry(entry, undefined);
}

export function ttlExpiryOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "expireRun" | "expireRunsBatch"> {
  defineActiveRunWrite(context.runner);

  // `tx` is not read. The run-ops Postgres store's expiry and the decorator's `FINISHED` entry,
  // written together in one script, which also lists the run for the outflow. The organisation
  // check is the snapshot write's tenant guard. No status guard: the engine's own checks decide.
  // An expiry retried with the same snapshot id after it applied answers the row and writes nothing.
  async function expireRun(
    runId: string,
    data: {
      error: TaskRunError;
      completedAt: Date;
      expiredAt: Date;
      snapshot: ExpireSnapshotInput;
    },
    args: { select: Prisma.TaskRunSelect }
  ): Promise<unknown> {
    const result = await writeActiveRun(context, {
      runId,
      operation: "expireRun",
      organizationId: data.snapshot.organizationId,
      record: {
        status: "EXPIRED",
        completedAt: data.completedAt,
        expiredAt: data.expiredAt,
        error: data.error as Prisma.JsonValue,
      },
      entries: [expiryEntry(runId, data.snapshot)],
      returning: activeRunSelectColumns(args.select),
    });
    const row = writtenActiveRunRow(context, result, runId, "expireRun");
    const projection = { select: args.select };
    return projectActiveRun(
      row,
      projection,
      "expireRun",
      rootRelationAnswers(row, projection, "expireRun")
    );
  }

  return {
    expireRun: expireRun as RunStoreOperations["expireRun"],
    /**
     * Refused. The routing store sends each store only its own ids, and the engine's TTL sweep sends
     * a run whose snapshots live in this store through `expireRun`, from the route its queue message
     * carries or from `readSnapshotRoute`. The refusal is a loud backstop, never a silent count.
     */
    ...refuseOperations(["expireRunsBatch"]),
  };
}
