/**
 * The snapshot block: a run's snapshots and state-held checkpoints, written and read only in its
 * MemoryDB state. Every run of this store is MemoryDB-only by its id, so each operation is the
 * snapshot decorator's redis-primary path with its read plan, pending units and Postgres reads left
 * out. A read that finds nothing tells a run this store does not hold, which answers as an expired
 * MemoryDB-only run, from a held run with no such snapshot, which answers as the run-ops Postgres
 * store answers a run with no such row.
 */
import { generateInternalId } from "@trigger.dev/core/v3/isomorphic";
import type { Prisma } from "@trigger.dev/database";
import { deriveOrder, type GetSinceResult, type SnapshotRead } from "../redisSnapshotStore.js";
import { entryFromCreateExecutionSnapshot } from "../snapshotEntry.js";
import { snapshotKeys } from "../snapshotKeys.js";
import { metadataWithSnapshotResidency } from "../snapshotResidency.js";
import {
  SnapshotReadUnavailableError,
  SnapshotStateExpiredError,
  SnapshotWriteUnavailableError,
} from "../taskRunExecutionSnapshotStore.js";
import type {
  CreateExecutionSnapshotInput,
  LatestExecutionSnapshotRead,
  StateHeldCheckpointInput,
} from "../types.js";
import { defineActiveRunWrite, writeActiveRun } from "./activeRunWrite.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { activeRunRecordKey, activeRunWriteKeys } from "./keys.js";
import { SNAPSHOT_STATE_LOST_LUA, WRITE_FRAME_LUA } from "./scripts.js";
import {
  buildActiveRunCycle,
  reproduceActiveRunSnapshot,
  reproduceActiveRunWindow,
  stageActiveRunEntry,
} from "./snapshotState.js";

const STATE_HELD_CHECKPOINT_SCRIPT = "activeRunWriteStateHeldCheckpointIndexedState";

// ARGV: run id, checkpoint id, the checkpoint row as JSON. A run not held, or whose snapshot state
// is partly gone, writes nothing.
const STATE_HELD_CHECKPOINT_LUA = `
${WRITE_FRAME_LUA}
${SNAPSHOT_STATE_LOST_LUA}
local runId, checkpointId, raw = ARGV[1], ARGV[2], ARGV[3]
if redis.call('EXISTS', recordKey) == 0 then return { 'notHeld' } end
if snapshotStateLost() then return { 'stateLost' } end
removeRunLifetimes()
redis.call('HSET', eKey, checkpointId .. '#cp', raw)
return { 'committed', commitRunChange(runId, false) }
`;

// The decorator's answer for a MemoryDB-only run whose state has expired.
const EXPIRED_RESIDENCY = "durable residency unresolved (expired)";
// A held run whose snapshot entries or sequence are gone while the rest remains.
const STATE_INCOMPLETE = "snapshot state incomplete";

// A lookup with no `where.runId` has no run to read.
function runIdFromWhere(where: unknown): string | undefined {
  const runId = (where as { runId?: unknown } | null | undefined)?.runId;
  return typeof runId === "string" ? runId : undefined;
}

function snapshotIdFromWhere(where: unknown): string | undefined {
  const id = (where as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" ? id : undefined;
}

function environmentIdFromWhere(where: unknown): string | undefined {
  const environmentId = (where as { environmentId?: unknown } | null | undefined)?.environmentId;
  return typeof environmentId === "string" ? environmentId : undefined;
}

// The exclusive `createdAt > cursor` bound of a window read.
function createdAtGtFromWhere(where: unknown): Date | string | undefined {
  const createdAt = (where as { createdAt?: unknown } | null | undefined)?.createdAt;
  const gt = (createdAt as { gt?: unknown } | null | undefined)?.gt;
  return gt instanceof Date || typeof gt === "string" ? gt : undefined;
}

export function snapshotOperations(
  context: ActiveRunStoreContext
): Pick<
  RunStoreOperations,
  | "createExecutionSnapshot"
  | "findLatestExecutionSnapshot"
  | "findExecutionSnapshot"
  | "findManyExecutionSnapshots"
  | "findSnapshotCompletedWaitpointIds"
  | "findSnapshotCompletedWaitpointIdsWithPresence"
  | "readSnapshotRoute"
  | "settlePendingUnit"
  | "createStateHeldCheckpoint"
> {
  defineActiveRunWrite(context.runner);
  context.runner.define(STATE_HELD_CHECKPOINT_SCRIPT, STATE_HELD_CHECKPOINT_LUA);

  async function isHeld(runId: string, operation: string): Promise<boolean> {
    const exists = await context.runner.read(runId, operation, () =>
      context.client.exists(activeRunRecordKey(runId))
    );
    return exists === 1;
  }

  // Whether the run holds the entry `id` and belongs to `organizationId`: the write script's
  // duplicate answer, read without writing.
  async function isCommitted(runId: string, id: string, organizationId: string) {
    const [organization, applied] = await context.runner.read(
      runId,
      "createExecutionSnapshot",
      () =>
        Promise.all([
          context.client.hget(activeRunRecordKey(runId), "organizationId"),
          context.client.hexists(snapshotKeys(runId).e, `${id}#s`),
        ])
    );
    return organization === organizationId && applied === 1;
  }

  // A read that found nothing. A run not held answers as expired MemoryDB-only state. A held run
  // whose state has no snapshot keys at all (a run born terminal), or a whole state that lacks what
  // was asked, answers as having no such snapshot. Any other state (its entries, head, index or
  // sequence gone, a gap mark, a head naming no entry, or the snapshot asked for present without
  // its cycle) fails closed, as the decorator.
  async function whenNotFound<T>(
    runId: string,
    operation: string,
    answer: T,
    missing: string,
    snapshotId?: string
  ): Promise<T> {
    const keys = snapshotKeys(runId);
    const [held, entries, seq, idx, head, gap, asked, cur] = await context.runner.read(
      runId,
      operation,
      async () => {
        const read = await Promise.all([
          context.client.exists(activeRunRecordKey(runId)),
          context.client.exists(keys.e),
          context.client.exists(keys.seq),
          context.client.exists(keys.idx),
          context.client.get(keys.cur),
          context.client.hget(keys.seq, "g"),
          snapshotId === undefined ? 0 : context.client.hexists(keys.e, snapshotId),
        ]);
        // The head counts only when `e` holds the entry it names.
        const cur = read[4];
        return [
          ...read.slice(0, 4),
          cur === null ? 0 : await context.client.hexists(keys.e, cur),
          ...read.slice(5),
          cur,
        ] as const;
      }
    );
    if (held === 0) throw new SnapshotStateExpiredError(runId);
    if (entries === 0 && seq === 0 && idx === 0 && cur === null) return answer;
    const whole = seq === 1 && idx === 1 && head === 1 && gap !== "1";
    if (whole && asked === 0) return answer;
    throw new SnapshotReadUnavailableError(runId, missing);
  }

  // Each snapshot store read wrapped as the decorator wraps it. Its reads retry on their own.
  async function snapshotRead<T>(runId: string, method: string, read: () => Promise<T>) {
    try {
      return await read();
    } catch (error) {
      throw new SnapshotReadUnavailableError(runId, `${method} failed`, { cause: error });
    }
  }

  // `tx`, `snapshotRoute` and `writeSnapshotRow` are not read: every run of this store is
  // MemoryDB-only, and the routing forwards no transaction to this operation. The organisation is
  // checked against the run's own: a write naming another organisation is refused.
  async function createExecutionSnapshot(
    input: CreateExecutionSnapshotInput
  ): Promise<Prisma.TaskRunExecutionSnapshotGetPayload<{ include: { checkpoint: true } }>> {
    const runId = input.run.id;
    const id = input.id ?? generateInternalId();
    const createdAt = input.createdAt ?? new Date();
    const snapshotMetadata = metadataWithSnapshotResidency(
      input.snapshotMetadata ?? input.snapshot.metadata,
      "redis-primary"
    ) as Prisma.InputJsonObject;
    const entry = entryFromCreateExecutionSnapshot(
      { id, runId, createdAt },
      { ...input, id, createdAt, snapshotMetadata }
    );
    const result = await buildActiveRunCycle(
      context,
      runId,
      input.completedWaitpoints,
      input.resolveCompletedWaitpointRecords
    ).then(
      (cycle) =>
        writeActiveRun(context, {
          runId,
          operation: "createExecutionSnapshot",
          organizationId: input.organizationId,
          entries: [
            {
              ...stageActiveRunEntry(entry, cycle),
              ...(input.previousSnapshotId !== undefined && {
                expectedCur: input.previousSnapshotId,
              }),
            },
          ],
        }),
      async (error: unknown) => {
        // A replay of a committed transition answers as the write script answers it, even when
        // the head has since moved past the cycle it carried and the cycle cannot be rebuilt. A
        // probe that fails tells nothing, so the write's own error stands.
        if (
          error instanceof SnapshotWriteUnavailableError &&
          input.id !== undefined &&
          (await isCommitted(runId, id, input.organizationId).catch(() => false))
        ) {
          return { outcome: "duplicate" as const };
        }
        throw error;
      }
    );
    switch (result.outcome) {
      case "notHeld":
        throw new SnapshotWriteUnavailableError(runId, EXPIRED_RESIDENCY);
      case "orgMismatch":
        throw new SnapshotWriteUnavailableError(runId, "snapshot organization mismatch");
      case "stateLost":
        throw new SnapshotWriteUnavailableError(runId, STATE_INCOMPLETE);
      case "forked":
        throw new Error("snapshot prepare rejected: forkGuard");
    }
    // The run-ops Postgres store's echo of a suppressed snapshot row, today's return of a
    // MemoryDB-only write.
    return {
      id,
      engine: "V2",
      executionStatus: input.snapshot.executionStatus,
      description: input.snapshot.description,
      previousSnapshotId: input.previousSnapshotId ?? null,
      runId,
      runStatus: input.run.status === "DEQUEUED" ? "PENDING" : input.run.status,
      attemptNumber: input.run.attemptNumber ?? null,
      batchId: input.batchId ?? null,
      environmentId: input.environmentId,
      environmentType: input.environmentType,
      projectId: input.projectId,
      organizationId: input.organizationId,
      checkpointId: input.checkpointId ?? null,
      workerId: input.workerId ?? null,
      runnerId: input.runnerId ?? null,
      metadata: snapshotMetadata,
      completedWaitpointOrder: deriveOrder(input.completedWaitpoints ?? []),
      isValid: !input.error,
      error: input.error ?? null,
      createdAt,
      updatedAt: createdAt,
      checkpoint: null,
    } as unknown as Prisma.TaskRunExecutionSnapshotGetPayload<{ include: { checkpoint: true } }>;
  }

  // Every read sends its commands on this store's own client, whatever client it is given, as the
  // snapshot store reads every MemoryDB-only run from the primaries. The organisation is not read.
  // `options.skipCompletedWaitpoints` leaves the completed waitpoints unresolved, and
  // `options.skipCheckpoint` the checkpoint unread, for a caller that reads only the snapshot's own
  // fields.
  async function findLatestExecutionSnapshot(
    runId: string,
    _client?: unknown,
    environmentId?: string,
    _organizationId?: unknown,
    options?: { skipCompletedWaitpoints?: boolean; skipCheckpoint?: boolean }
  ): Promise<LatestExecutionSnapshotRead | null> {
    const head = await snapshotRead(runId, "getLatest", () =>
      context.snapshotReader.getLatest(runId, environmentId ? { environmentId } : undefined)
    );
    if (head === null)
      return whenNotFound(runId, "findLatestExecutionSnapshot", null, "redis-primary head missing");
    return reproduceActiveRunSnapshot(
      context,
      head,
      !options?.skipCompletedWaitpoints,
      !options?.skipCheckpoint
    );
  }

  // The full row by id, `select` ignored, as the decorator's narrow contract, except that the
  // completed waitpoints are resolved, and the checkpoint read, only when `include` or `select`
  // names them; otherwise they read as none and `null`.
  async function findExecutionSnapshot(args: {
    where?: unknown;
    include?: { completedWaitpoints?: unknown; checkpoint?: unknown };
    select?: { completedWaitpoints?: unknown; checkpoint?: unknown };
  }): Promise<unknown> {
    const runId = runIdFromWhere(args.where);
    if (runId === undefined) return null;
    const snapshotId = snapshotIdFromWhere(args.where);
    if (snapshotId === undefined) {
      throw new SnapshotReadUnavailableError(runId, "redis-primary read without a snapshot id");
    }
    const environmentId = environmentIdFromWhere(args.where);
    const read: SnapshotRead | "absent" | null = await snapshotRead(runId, "getById", () =>
      context.snapshotReader.findById(
        runId,
        snapshotId,
        environmentId ? { environmentId } : undefined
      )
    );
    if (read === "absent") return null;
    if (read === null) {
      return whenNotFound(runId, "findExecutionSnapshot", null, "redis-primary snapshot missing");
    }
    return reproduceActiveRunSnapshot(
      context,
      read,
      Boolean(args.include?.completedWaitpoints || args.select?.completedWaitpoints),
      Boolean(args.include?.checkpoint || args.select?.checkpoint)
    );
  }

  async function findManyExecutionSnapshots(args: {
    where?: unknown;
    take?: unknown;
  }): Promise<unknown[]> {
    const runId = runIdFromWhere(args.where);
    if (runId === undefined) return [];
    const cursor = createdAtGtFromWhere(args.where);
    if (cursor === undefined) {
      throw new SnapshotReadUnavailableError(runId, "redis-primary window read without a cursor");
    }
    const environmentId = environmentIdFromWhere(args.where);
    const limit = typeof args.take === "number" ? args.take : undefined;
    const result: GetSinceResult = await snapshotRead(runId, "getSinceCreatedAt", () =>
      context.snapshotReader.getSinceCreatedAt(runId, cursor, {
        ...(environmentId ? { environmentId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
    );
    if (result.kind === "miss") {
      return whenNotFound(runId, "findManyExecutionSnapshots", [], "redis-primary window missing");
    }
    return reproduceActiveRunWindow(context, runId, result);
  }

  // No run id: the right leg of the routing's fan-out, which this store holds nothing for.
  async function completedWaitpointIds(
    operation: string,
    snapshotId: string,
    runId: string | undefined
  ): Promise<{ present: boolean; ids: string[] }> {
    if (runId === undefined) return { present: false, ids: [] };
    const waitpoints = await snapshotRead(runId, "getSnapshotWaitpointIds", () =>
      context.snapshotReader.getSnapshotWaitpointIds(runId, snapshotId)
    );
    if (!waitpoints.present) {
      const none = { present: false, ids: [] };
      return whenNotFound(runId, operation, none, "redis-primary waitpoints missing", snapshotId);
    }
    return { present: true, ids: waitpoints.distinctIds };
  }

  async function readSnapshotRoute(runId: string, organizationId: string) {
    if (!(await isHeld(runId, "readSnapshotRoute"))) {
      throw new SnapshotWriteUnavailableError(runId, EXPIRED_RESIDENCY);
    }
    return { runId, organizationId, residency: "redis-primary" as const };
  }

  // The row as the decorator builds it, written into the run's state. `snapshotRoute` is not read.
  async function createStateHeldCheckpoint(
    data: StateHeldCheckpointInput,
    ownerRunId: string
  ): Promise<Prisma.TaskRunCheckpointGetPayload<{}>> {
    const now = new Date();
    const row = {
      id: data.id,
      friendlyId: data.friendlyId,
      type: data.type,
      location: data.location,
      imageRef: data.imageRef ?? null,
      reason: data.reason ?? null,
      metadata: data.metadata ?? null,
      projectId: data.projectId,
      runtimeEnvironmentId: data.runtimeEnvironmentId,
      createdAt: now,
      updatedAt: now,
    };
    const reply = (await context.runner.write(
      ownerRunId,
      STATE_HELD_CHECKPOINT_SCRIPT,
      activeRunWriteKeys(ownerRunId),
      [ownerRunId, data.id, JSON.stringify(row)]
    )) as string[];
    if (reply[0] === "notHeld") {
      throw new SnapshotWriteUnavailableError(
        ownerRunId,
        "checkpoint write: snapshot state missing"
      );
    }
    if (reply[0] === "stateLost") {
      throw new SnapshotWriteUnavailableError(ownerRunId, `checkpoint write: ${STATE_INCOMPLETE}`);
    }
    return row;
  }

  return {
    createExecutionSnapshot,
    findLatestExecutionSnapshot,
    findExecutionSnapshot: findExecutionSnapshot as RunStoreOperations["findExecutionSnapshot"],
    findManyExecutionSnapshots:
      findManyExecutionSnapshots as RunStoreOperations["findManyExecutionSnapshots"],
    findSnapshotCompletedWaitpointIds: async (snapshotId, _client, runId) =>
      (await completedWaitpointIds("findSnapshotCompletedWaitpointIds", snapshotId, runId)).ids,
    findSnapshotCompletedWaitpointIdsWithPresence: (snapshotId, _client, runId) =>
      completedWaitpointIds("findSnapshotCompletedWaitpointIdsWithPresence", snapshotId, runId),
    readSnapshotRoute,
    // This store has no pending units.
    settlePendingUnit: async () => {},
    createStateHeldCheckpoint,
  };
}
