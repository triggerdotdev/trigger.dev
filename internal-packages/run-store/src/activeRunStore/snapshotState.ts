/**
 * A run's snapshot entries and completed-waitpoint cycles in its MemoryDB state, in the snapshot
 * store's own format: the staging of an entry for the write script, the cycle a transition writes,
 * and the rebuild of a read from the entries. Each is the snapshot decorator's code for a
 * redis-primary run, copied, with its pending-unit checks and Postgres reads left out.
 */
import type {
  Prisma,
  RuntimeEnvironmentType,
  TaskRunExecutionStatus,
  TaskRunStatus,
} from "@trigger.dev/database";
import {
  deriveDistinctIds,
  deriveOrder,
  isValidFor,
  type AppendCyclePayload,
  type CompletedWaitpointRecord,
  type CompletedWaitpointsRead,
  type GetSinceResult,
  type SnapshotEntryInput,
  type SnapshotRead,
} from "../redisSnapshotStore.js";
import { isTerminalEntry } from "../snapshotEntry.js";
import {
  SnapshotReadUnavailableError,
  SnapshotWriteUnavailableError,
} from "../taskRunExecutionSnapshotStore.js";
import type { LatestExecutionSnapshotRead, SnapshotReadWaitpoint } from "../types.js";
import type { ActiveRunStoreContext } from "./context.js";

/** One entry's arguments of `applyTransitionEntry`, as the snapshot store stages them. */
export type StagedActiveRunEntry = {
  id: string;
  raw: string;
  valid: boolean;
  isTerminal: boolean;
  cycleMode: string;
  cycleSeqIn: number;
  orderJson: string;
  records: string;
  orderCount: string;
  distinctJson: string;
};

type WindowRow = Prisma.TaskRunExecutionSnapshotGetPayload<{ include: { checkpoint: true } }>;

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * The snapshot store's staging of one transition entry (`RedisSnapshotStore.#stageEntry`), so the
 * stored bytes are the snapshot store's.
 */
export function stageActiveRunEntry(
  entry: SnapshotEntryInput,
  cycle: AppendCyclePayload | undefined
): StagedActiveRunEntry {
  if (entry.completedWaitpoints !== undefined) {
    throw new Error(
      "completedWaitpoints is a reserved entry field and must stay unset on a prepared entry."
    );
  }
  let cycleMode = "none";
  let cycleSeqIn = 0;
  let orderJson = "";
  let distinctJson = "";
  let records = "";
  let orderCount = "0";
  if (cycle?.kind === "new") {
    const order = deriveOrder(cycle.completedWaitpoints);
    cycleMode = "new";
    orderJson = JSON.stringify(order);
    distinctJson = JSON.stringify(deriveDistinctIds(cycle.completedWaitpoints));
    records = cycle.records ? JSON.stringify(cycle.records) : "";
    orderCount = String(order.length);
  } else if (cycle?.kind === "carryForward") {
    cycleMode = "carry";
    cycleSeqIn = cycle.cycleSeq;
    if (cycle.completedWaitpoints) {
      const order = deriveOrder(cycle.completedWaitpoints);
      orderJson = JSON.stringify(order);
      records = cycle.records ? JSON.stringify(cycle.records) : "";
      orderCount = String(order.length);
      distinctJson = JSON.stringify(deriveDistinctIds(cycle.completedWaitpoints));
    }
  }
  return {
    id: entry.id,
    raw: JSON.stringify(entry),
    valid: isValidFor(entry),
    isTerminal: isTerminalEntry(entry),
    cycleMode,
    cycleSeqIn,
    orderJson,
    records,
    orderCount,
    distinctJson,
  };
}

/**
 * The completed-waitpoint cycle a transition writes, as the snapshot decorator builds it for a
 * redis-primary run. No refs: none. Fresh records: a new cycle. Refs with no records: the head's
 * cycle carried forward, which must reproduce the refs and every record, or the write is refused
 * before anything is written.
 */
export async function buildActiveRunCycle(
  context: ActiveRunStoreContext,
  runId: string,
  completedWaitpoints: { id: string; index?: number }[] | undefined,
  resolveRecords: (() => Promise<CompletedWaitpointRecord[]>) | undefined
): Promise<AppendCyclePayload | undefined> {
  if (!completedWaitpoints || completedWaitpoints.length === 0) return undefined;
  const records = resolveRecords ? await resolveRecords() : undefined;
  if (records && records.length > 0) {
    return { kind: "new", completedWaitpoints, records };
  }
  let head: SnapshotRead | null;
  try {
    head = await context.snapshotReader.getLatest(runId, { retry: false });
  } catch (error) {
    throw new SnapshotWriteUnavailableError(runId, "forward-carry head read failed", {
      cause: error,
    });
  }
  if (!head?.cycle) {
    throw new SnapshotWriteUnavailableError(runId, "forward-carry found no head cycle to carry");
  }
  let headCycle: CompletedWaitpointsRead;
  try {
    headCycle = await context.snapshotReader.getSnapshotCompletedWaitpoints(runId, head.id, {
      retry: false,
    });
  } catch (error) {
    throw new SnapshotWriteUnavailableError(runId, "forward-carry cycle read failed", {
      cause: error,
    });
  }
  const order = deriveOrder(completedWaitpoints);
  const distinctIds = deriveDistinctIds(completedWaitpoints);
  const everyIdHasRecord = distinctIds.every((id) => headCycle.records.some((r) => r.id === id));
  if (
    !headCycle.present ||
    headCycle.danglingCycle ||
    !arraysEqual(headCycle.order, order) ||
    !arraysEqual([...headCycle.distinctIds].sort(), [...distinctIds].sort()) ||
    !everyIdHasRecord
  ) {
    throw new SnapshotWriteUnavailableError(
      runId,
      "forward-carry cannot reproduce the complete completed-waitpoint cycle"
    );
  }
  return {
    kind: "carryForward",
    cycleSeq: head.cycle.cycleSeq,
    completedWaitpoints,
    records: headCycle.records,
  };
}

/**
 * A state-held checkpoint, read from the field `<checkpointId>#cp` of the run's `e` hash. Every
 * checkpoint of this store is state-held, so it is read from there whatever the entry's
 * `checkpointStore` says; a missing field is `null`.
 */
async function loadStateHeldCheckpoint(
  context: ActiveRunStoreContext,
  runId: string,
  checkpointId: string | undefined
): Promise<Prisma.TaskRunCheckpointGetPayload<{}> | null> {
  if (!checkpointId) return null;
  let row:
    | (Omit<Prisma.TaskRunCheckpointGetPayload<{}>, "createdAt" | "updatedAt"> & {
        createdAt: string;
        updatedAt: string;
      })
    | null;
  try {
    const raw = await context.snapshotReader.readCheckpoint(runId, checkpointId);
    row = raw === null ? null : JSON.parse(raw);
  } catch (error) {
    throw new SnapshotReadUnavailableError(runId, "readCheckpoint failed", { cause: error });
  }
  if (row === null) return null;
  return { ...row, createdAt: new Date(row.createdAt), updatedAt: new Date(row.updatedAt) };
}

/**
 * Rebuilds a snapshot read from its entry, with its completed-waitpoint cycle as unenhanced rows
 * and its state-held checkpoint. A dangling or incomplete cycle fails closed, whether or not the
 * waitpoints are resolved; so does no resolver when they are. Unresolved, the read has no
 * completed waitpoints and keeps their order; without the checkpoint, `checkpoint` is `null`.
 */
export async function reproduceActiveRunSnapshot(
  context: ActiveRunStoreContext,
  head: SnapshotRead,
  resolveWaitpoints = true,
  loadCheckpoint = true
): Promise<LatestExecutionSnapshotRead> {
  const runId = head.entry.runId as string;
  const entry = head.entry as {
    executionStatus: TaskRunExecutionStatus;
    description: string;
    runStatus: TaskRunStatus;
    environmentId: string;
    environmentType: RuntimeEnvironmentType;
    projectId: string;
    organizationId: string;
    previousSnapshotId?: string;
    batchId?: string;
    attemptNumber?: number;
    checkpointId?: string;
    checkpointStore?: string;
    workerId?: string;
    runnerId?: string;
    metadata?: Prisma.JsonValue;
    error?: string;
    createdAt: string;
  };

  let completedWaitpoints: SnapshotReadWaitpoint[] = [];
  let completedWaitpointOrder: string[] = [];
  if (head.cycle) {
    let cw;
    try {
      cw = await context.snapshotReader.getSnapshotCompletedWaitpoints(runId, head.id);
    } catch (error) {
      throw new SnapshotReadUnavailableError(runId, "getSnapshotCompletedWaitpoints failed", {
        cause: error,
      });
    }
    if (!cw.present || cw.danglingCycle) {
      throw new SnapshotReadUnavailableError(runId, "redis-primary cycle unreachable");
    }
    if (cw.distinctIds.length > 0 && cw.records.length === 0) {
      throw new SnapshotReadUnavailableError(runId, "redis-primary cycle records missing");
    }
    completedWaitpointOrder = cw.order;
    // Resolving reads every completing run's output, so only a caller that asks for the completed
    // waitpoints pays for it.
    if (resolveWaitpoints) {
      if (!context.resolveCompletedWaitpointsWithContext) {
        throw new SnapshotReadUnavailableError(runId, "no completed-waitpoint resolver");
      }
      completedWaitpoints = await context.resolveCompletedWaitpointsWithContext(
        {
          runId,
          batchId: entry.batchId,
          pointer: head.cycle,
          order: cw.order,
          records: cw.records,
        },
        { organizationId: entry.organizationId }
      );
    }
  }

  const checkpoint = loadCheckpoint
    ? await loadStateHeldCheckpoint(context, runId, entry.checkpointId)
    : null;

  const createdAt = new Date(entry.createdAt);
  return {
    id: head.id,
    engine: "V2",
    executionStatus: entry.executionStatus,
    description: entry.description,
    isValid: head.isValid,
    error: entry.error ?? null,
    previousSnapshotId: entry.previousSnapshotId ?? null,
    runId,
    runStatus: entry.runStatus,
    batchId: entry.batchId ?? null,
    attemptNumber: entry.attemptNumber ?? null,
    environmentId: entry.environmentId,
    environmentType: entry.environmentType,
    projectId: entry.projectId,
    organizationId: entry.organizationId,
    completedWaitpoints,
    completedWaitpointOrder,
    checkpointId: entry.checkpointId ?? null,
    checkpoint,
    workerId: entry.workerId ?? null,
    runnerId: entry.runnerId ?? null,
    createdAt,
    updatedAt: createdAt,
    lastHeartbeatAt: null,
    metadata: entry.metadata ?? null,
    ...(entry.checkpointStore === "state" && { checkpointStore: "state" as const }),
  };
}

// One window row, with its checkpoint and no completed-waitpoint relation, as the Postgres window.
async function reproduceWindowRow(
  context: ActiveRunStoreContext,
  read: SnapshotRead,
  completedWaitpointOrder: string[]
): Promise<WindowRow> {
  const entry = read.entry as {
    runId: string;
    executionStatus: string;
    description: string;
    runStatus: string;
    environmentId: string;
    environmentType: string;
    projectId: string;
    organizationId: string;
    previousSnapshotId?: string;
    batchId?: string;
    attemptNumber?: number;
    checkpointId?: string;
    workerId?: string;
    runnerId?: string;
    metadata?: unknown;
    error?: string;
    createdAt: string;
  };
  const checkpoint = await loadStateHeldCheckpoint(context, entry.runId, entry.checkpointId);
  const createdAt = new Date(entry.createdAt);
  return {
    id: read.id,
    engine: "V2",
    executionStatus: entry.executionStatus,
    description: entry.description,
    isValid: read.isValid,
    error: entry.error ?? null,
    previousSnapshotId: entry.previousSnapshotId ?? null,
    runId: entry.runId,
    runStatus: entry.runStatus,
    batchId: entry.batchId ?? null,
    attemptNumber: entry.attemptNumber ?? null,
    environmentId: entry.environmentId,
    environmentType: entry.environmentType,
    projectId: entry.projectId,
    organizationId: entry.organizationId,
    completedWaitpointOrder,
    checkpointId: entry.checkpointId ?? null,
    checkpoint,
    workerId: entry.workerId ?? null,
    runnerId: entry.runnerId ?? null,
    createdAt,
    updatedAt: createdAt,
    lastHeartbeatAt: null,
    metadata: entry.metadata ?? null,
  } as unknown as WindowRow;
}

/**
 * A window the snapshot store found, newest first as Postgres returns it; only the newest row
 * carries the waitpoint order. A dangling head cycle fails closed: its order is unknown, not empty.
 */
export async function reproduceActiveRunWindow(
  context: ActiveRunStoreContext,
  runId: string,
  result: Extract<GetSinceResult, { kind: "hit" }>
): Promise<WindowRow[]> {
  const ascending = result.entries;
  const headEntry = ascending[ascending.length - 1];
  if (headEntry?.danglingCycle) {
    throw new SnapshotReadUnavailableError(
      runId,
      "redis-primary window head has a dangling completed-waitpoint cycle (order unknown)"
    );
  }
  const headOrder = result.headWaitpointIds.order;
  // The rows' checkpoints are read at once, not one row after another.
  const rows = await Promise.all(
    ascending.map((read, i) =>
      reproduceWindowRow(context, read, i === ascending.length - 1 ? headOrder : [])
    )
  );
  return rows.reverse();
}
