/**
 * The transaction unit of a run this store holds: the snapshot decorator's collect-then-commit,
 * without the Postgres transaction. The callback's writes are staged in memory, its reads of the
 * run see them, and after it returns they commit in one script in the run's slot, or not at all.
 */
import type { PrismaClientOrTransaction } from "@trigger.dev/database";
import { RUN_STORE_METHOD_NAMES } from "../runStoreMethodNames.js";
import { SnapshotWriteUnavailableError } from "../taskRunExecutionSnapshotStore.js";
import type { RunStore } from "../types.js";
import { commitActiveRunUnit, type ActiveRunUnit } from "./activeRunWrite.js";
import { attemptsOperations } from "./attempts.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { ActiveRunStoreUnsupportedError, refuseOperations } from "./errors.js";
import { ActiveRunNotHeldError } from "./notHeldAnswer.js";
import { pendingVersionOperations } from "./pendingVersion.js";
import { queueAndDequeueOperations } from "./queueAndDequeue.js";
import { readsByIdOperations } from "./readsById.js";
import { snapshotOperations } from "./snapshots.js";

/**
 * The operations a unit's callback may call, each taken from its module's factory called over the
 * unit's context, so its writes stage in the unit and its reads see them. A later write joins units
 * by adding its name here. A write with its own script (the state-held checkpoint, a block edge)
 * stays out, so it refuses inside a unit instead of committing outside it; a nested
 * `runInTransaction` is refused the same way.
 *
 * A staged write holds no lock: between a staged write and the commit, another caller's write of
 * the run commits, and the unit's commit then overwrites the columns it staged; only a moved
 * snapshot head (`forked`) or a changed column a staged condition names (`conditionFailed`) is
 * refused. Every engine unit runs inside the engine's run lock
 * (`runLock.lock(...)`), which keeps such writers out, and a write that joins units must be called
 * only inside it.
 */
const UNIT_OPERATIONS: ReadonlyArray<{
  operations: (context: ActiveRunStoreContext) => Partial<RunStoreOperations>;
  names: ReadonlyArray<keyof RunStoreOperations>;
}> = [
  {
    operations: readsByIdOperations,
    names: ["findRun", "findRunOrThrow", "findRunOnPrimary", "findRuns", "findRunsByIds"],
  },
  {
    operations: snapshotOperations,
    names: [
      "createExecutionSnapshot",
      "findLatestExecutionSnapshot",
      "findExecutionSnapshot",
      "findManyExecutionSnapshots",
      "findSnapshotCompletedWaitpointIds",
      "findSnapshotCompletedWaitpointIdsWithPresence",
    ],
  },
  { operations: queueAndDequeueOperations, names: ["lockRunToWorker", "requeueRun"] },
  { operations: attemptsOperations, names: ["startAttempt"] },
  { operations: pendingVersionOperations, names: ["promotePendingVersionRuns"] },
];

// The store a unit's callback is given: every operation not in UNIT_OPERATIONS refused.
function unitStore(context: ActiveRunStoreContext): RunStore {
  const served = new Set<string>(UNIT_OPERATIONS.flatMap(({ names }) => names));
  const store: Record<string, unknown> = {
    ...refuseOperations(
      RUN_STORE_METHOD_NAMES.filter((name) => !served.has(name)),
      "inside a transaction unit"
    ),
    primaryReadClient: context.primaryReadClient,
  };
  for (const { operations, names } of UNIT_OPERATIONS) {
    const built = operations(context);
    for (const name of names) store[name] = built[name];
  }
  return store as unknown as RunStore;
}

export function transactionUnitOperations(
  context: ActiveRunStoreContext
): Pick<RunStoreOperations, "runInTransaction"> {
  /**
   * Calls `fn` once, with the unit's store and a transaction value no code passes to Prisma. A throw
   * from `fn` commits nothing. What `fn` does besides the store happens before the commit, and a
   * failed commit does not undo it. The commit is never retried: one that throws rejects with the
   * runner's retryable error even if it applied, and a later unit staging the same entries answers
   * as a duplicate.
   *
   * A condition staged in the unit is checked again at commit: a change by another writer between
   * staging and commit rejects the unit retryably (`SnapshotWriteUnavailableError`, phase
   * `"transaction"`) with nothing committed, without undoing what `fn` did besides the store (a
   * run-queue publish). A condition on a column the unit had already staged is checked only against
   * the unit's view and is not re-sent, so, unlike Postgres, which would block the concurrent writer
   * until the transaction ends, another writer's change to that column between staging and commit is
   * overwritten by the commit. The promotion never meets this case (its condition is its first write
   * in the unit), and the engine's run lock keeps such writers out.
   */
  async function runInTransaction<R>(
    runId: string | undefined,
    fn: (store: RunStore, tx: PrismaClientOrTransaction) => Promise<R>
  ): Promise<R> {
    // The routing sends a call with no run id to its default store, never to this one.
    if (runId === undefined) {
      throw new ActiveRunStoreUnsupportedError("runInTransaction", "no run id");
    }
    const unit: ActiveRunUnit = {
      runId,
      record: new Map(),
      condition: new Map(),
      recordChanged: false,
      entries: [],
      closed: false,
    };
    const unitTx = Object.freeze({}) as unknown as PrismaClientOrTransaction;
    let value: R;
    try {
      value = await fn(unitStore({ ...context, unit }), unitTx);
    } finally {
      unit.closed = true;
    }
    if (!unit.recordChanged && unit.entries.length === 0) return value;
    const result = await commitActiveRunUnit(context, unit);
    switch (result.outcome) {
      case "notHeld":
        if (unit.recordChanged) {
          throw new ActiveRunNotHeldError({
            runIds: [runId],
            operation: "runInTransaction",
            readFrom: "primary",
          });
        }
        throw new SnapshotWriteUnavailableError(runId, "durable residency unresolved (expired)");
      case "orgMismatch":
        throw new SnapshotWriteUnavailableError(runId, "snapshot organization mismatch");
      case "stateLost":
        throw new SnapshotWriteUnavailableError(runId, "snapshot state incomplete");
      case "forked":
        throw new Error("snapshot prepare rejected: forkGuard");
      case "conditionFailed":
        throw new SnapshotWriteUnavailableError(runId, "transaction unit condition failed", {
          phase: "transaction",
        });
    }
    return value;
  }

  return { runInTransaction };
}
