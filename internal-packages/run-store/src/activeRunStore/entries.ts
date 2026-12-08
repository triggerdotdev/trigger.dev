/**
 * A run's repairable entries: the span entry (the run id under its environment and span id), the
 * parent span entry (a set of run ids under the parent span id), the children entry of its parent
 * (a set of run ids under the parent run id) and the members entry of its batch (a set of run ids
 * under the environment and batch id).
 *
 * The entries live in other slots than the run's record, so they are written after the record
 * commits and not atomically with it. A read confirms every entry against the record before it
 * answers the run, and the repair reader (`entryRepair.ts`) rebuilds the entries from the record for
 * every run its create listed in the partition's unsettled stream and did not settle within the
 * reader's `minIdleMs`. Between the record and its entries, a reader sees the run as not yet listed.
 */
import type { TaskRun } from "@trigger.dev/database";
import type { ActiveRunStoreContext } from "./context.js";
import {
  activeRunBatchMembersEntryKey,
  activeRunChildrenEntryKey,
  activeRunParentSpanEntryKey,
  activeRunSpanEntryKey,
  activeRunUnsettledRunsKey,
  activeRunUnsettledStreamKey,
} from "./keys.js";

/** The repair reader's consumer group on every unsettled stream. */
export const ACTIVE_RUN_REPAIR_GROUP = "arun-repair";

/** The `COUNT` of each page of a set entry's members. */
export const ENTRY_PAGE_SIZE = 100;

// Deletes the span entry only while it still names the run: a later create of another run with the
// same span id may have replaced it.
const DELETE_SPAN_ENTRY_LUA =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

// KEYS: the partition's unsettled stream, then its unsettled set. ARGV: the group, the stream entry
// id, the run id. The run leaves the set last, so a script stopped part-way leaves it listed.
const SETTLE_AND_UNLIST_LUA =
  "redis.call('XACK', KEYS[1], ARGV[1], ARGV[2]); redis.call('XDEL', KEYS[1], ARGV[2]); redis.call('SREM', KEYS[2], ARGV[3]); return 1";

type EntryClient = Pick<ActiveRunStoreContext, "client">;

/**
 * Writes the run's entries, all at once, each in its own slot with no lifetime. Settles only once
 * every command has, so no write is still in flight when it returns, and then rejects with the
 * first failure when any command failed. Safe to repeat. An empty span id (a run that failed
 * before it could start may have none) gets no span entry, a `null` or empty parent span id no
 * parent span entry, a `null` or empty parent run id no children entry, and a `null` or empty
 * batch id no members entry.
 */
export async function writeRunEntries(
  context: EntryClient,
  row: Pick<
    TaskRun,
    "id" | "runtimeEnvironmentId" | "spanId" | "parentSpanId" | "parentTaskRunId" | "batchId"
  >
): Promise<void> {
  const writes: Array<Promise<unknown>> = [];
  if (row.spanId !== "") {
    writes.push(
      context.client.set(activeRunSpanEntryKey(row.runtimeEnvironmentId, row.spanId), row.id)
    );
  }
  if (row.parentSpanId !== null && row.parentSpanId !== "") {
    writes.push(context.client.sadd(activeRunParentSpanEntryKey(row.parentSpanId), row.id));
  }
  if (row.parentTaskRunId !== null && row.parentTaskRunId !== "") {
    writes.push(context.client.sadd(activeRunChildrenEntryKey(row.parentTaskRunId), row.id));
  }
  if (row.batchId !== null && row.batchId !== "") {
    writes.push(
      context.client.sadd(
        activeRunBatchMembersEntryKey(row.runtimeEnvironmentId, row.batchId),
        row.id
      )
    );
  }
  const results = await Promise.allSettled(writes);
  const failed = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected"
  );
  if (failed) throw failed.reason;
}

/**
 * Removes the run from the entries named: the span entry when both its environment and span id are
 * given (only if it still names the run), the parent span entry when its id is given, the children
 * entry when the parent run id is given, and the members entry when both the environment and the
 * batch id are given. A row satisfies the type. Safe to repeat.
 */
export async function deleteRunEntries(
  context: EntryClient,
  entries: {
    id: string;
    runtimeEnvironmentId?: string;
    spanId?: string;
    parentSpanId?: string | null;
    parentTaskRunId?: string | null;
    batchId?: string | null;
  }
): Promise<void> {
  const removals: Array<Promise<unknown>> = [];
  if (entries.runtimeEnvironmentId !== undefined && entries.spanId !== undefined) {
    removals.push(
      context.client.eval(
        DELETE_SPAN_ENTRY_LUA,
        1,
        activeRunSpanEntryKey(entries.runtimeEnvironmentId, entries.spanId),
        entries.id
      )
    );
  }
  if (entries.parentSpanId !== undefined && entries.parentSpanId !== null) {
    removals.push(
      context.client.srem(activeRunParentSpanEntryKey(entries.parentSpanId), entries.id)
    );
  }
  if (entries.parentTaskRunId !== undefined && entries.parentTaskRunId !== null) {
    removals.push(
      context.client.srem(activeRunChildrenEntryKey(entries.parentTaskRunId), entries.id)
    );
  }
  if (
    entries.runtimeEnvironmentId !== undefined &&
    entries.batchId !== undefined &&
    entries.batchId !== null
  ) {
    removals.push(
      context.client.srem(
        activeRunBatchMembersEntryKey(entries.runtimeEnvironmentId, entries.batchId),
        entries.id
      )
    );
  }
  await Promise.all(removals);
}

/**
 * Acknowledges and deletes a stream entry and removes its run from the partition's unsettled set,
 * in one script, as the snapshot store's pending index settles its own. With no group yet, or an
 * entry never delivered, the acknowledgement does nothing and the entry is still deleted. Safe to
 * repeat.
 */
export async function settleUnsettledRun(
  context: EntryClient,
  partition: number,
  streamEntryId: string,
  runId: string
): Promise<void> {
  await context.client.eval(
    SETTLE_AND_UNLIST_LUA,
    2,
    activeRunUnsettledStreamKey(partition),
    activeRunUnsettledRunsKey(partition),
    ACTIVE_RUN_REPAIR_GROUP,
    streamEntryId,
    runId
  );
}
