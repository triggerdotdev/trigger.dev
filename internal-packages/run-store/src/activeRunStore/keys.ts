/**
 * The active run store's keys.
 *
 * Every key in the run's slot carries the run's tag `{T}`, the tag the snapshot store already gives
 * the run's snapshot keys, so that one script in one slot can change all of them. The repairable
 * entries (span id, parent span id, children by parent, batch members) live in other slots and are
 * not keys of the run's slot. No key's slot is derived from an organisation, an environment or a
 * project alone: the span entry's tag comes from the environment id with the span id.
 * The run's snapshot entries and residency marker keep the snapshot store's own keys
 * (`snapshotKeys`, `residencyKey`), so its readers read them.
 *
 * The repairable entries and their bookkeeping, none of them a key of `activeRunWriteKeys`:
 * - `activeRunSpanEntryKey(environmentId, spanId)`: a string holding the run id, tagged by the
 *   environment id with the span id;
 * - `activeRunParentSpanEntryKey(parentSpanId)`: a set of run ids, tagged by the parent span id;
 * - `activeRunChildrenEntryKey(parentRunId)`: a set of child run ids, in the parent's slot (the tag
 *   of the parent's record);
 * - `activeRunBatchMembersEntryKey(environmentId, batchId)`: a set of run ids, tagged by the batch
 *   id, the tag of every other key of a batch;
 * - `activeRunUnsettledStreamKey(partition)`: the partition's stream of runs whose entries may not
 *   all be written yet, shared by every run of the partition and never given a lifetime;
 * - `activeRunUnsettledRunsKey(partition)`: the set of the ids of the runs the stream lists and
 *   nobody has settled yet, beside the stream in its slot; a settle removes the run, so it holds no
 *   more members than the stream holds entries, and never has a lifetime;
 * - `activeRunRepairLeaseKey()`: the repair reader's fleet lease, the only one of them with a
 *   lifetime.
 */
import { pendingChangeIndexKeyForRun, pendingChangeKey } from "../clickhouseFeed.js";
import { outflowMarkKey, outflowStreamKeyForRun } from "../outflowMark.js";
import { partitionTag, residencyKey, runToPartition, snapshotKeys } from "../snapshotKeys.js";

const ACTIVE_RUN_NAMESPACE = "arun:v1";

function runTag(runId: string): string {
  return partitionTag(runToPartition(runId));
}

/** The record: a hash with one field per column. */
export function activeRunRecordKey(runId: string): string {
  return `${ACTIVE_RUN_NAMESPACE}:rec:{${runTag(runId)}}:${runId}`;
}

/**
 * The run's change sequence, a string of decimal digits: 1 at the create, raised by one in every
 * committed write, never restarted.
 */
export function activeRunChangeSequenceKey(runId: string): string {
  return `${ACTIVE_RUN_NAMESPACE}:cs:{${runTag(runId)}}:${runId}`;
}

/**
 * The run's block edges: a hash with one field per edge, named `<waitpointId>:<batchIndex>` (an
 * empty string for no batch index), whose value is the edge's columns as JSON.
 */
export function activeRunEdgesKey(runId: string): string {
  return `${ACTIVE_RUN_NAMESPACE}:edge:{${runTag(runId)}}:${runId}`;
}

/** The run's waitpoint connections: a set of waitpoint ids. */
export function activeRunConnectionsKey(runId: string): string {
  return `${ACTIVE_RUN_NAMESPACE}:conn:{${runTag(runId)}}:${runId}`;
}

/**
 * The waitpoint index: a sorted set of the ids of the runs blocked on the waitpoint, in the
 * waitpoint's own slot, every score 0, so its members are in byte order and are read in pages. It
 * is not a key of any run's slot.
 */
export function activeRunWaitpointIndexKey(waitpointId: string): string {
  return `${ACTIVE_RUN_NAMESPACE}:wpr:{${runTag(waitpointId)}}:${waitpointId}`;
}

/** The keys of `activeRunWriteKeys` up to the residency marker. */
const RUN_SLOT_BASE_KEY_COUNT = 9;
/** The position, from 1, of the edges key in `activeRunWriteKeys`. */
export const EDGES_KEY_POSITION = RUN_SLOT_BASE_KEY_COUNT + 1;
/** The position, from 1, of the connections key in `activeRunWriteKeys`. */
export const CONNECTIONS_KEY_POSITION = RUN_SLOT_BASE_KEY_COUNT + 2;

/** The position, from 1, of the outflow's mark in `activeRunWriteKeys`. */
export const OUTFLOW_MARK_KEY_POSITION = CONNECTIONS_KEY_POSITION + 1;
/** The position, from 1, of the run's partition's outflow stream in `activeRunWriteKeys`. */
export const OUTFLOW_STREAM_KEY_POSITION = CONNECTIONS_KEY_POSITION + 2;

/**
 * How many keys every write script of this store takes first, in the order of `activeRunWriteKeys`.
 */
export const ACTIVE_RUN_WRITE_KEY_COUNT = OUTFLOW_STREAM_KEY_POSITION;

/**
 * The `KEYS` of every write script of this store, in this fixed order: the record, the change
 * sequence, the feed's pending change and its partition's index, the snapshot keys `e`, `idx`,
 * `cur` and `seq`, the residency marker, the edges, the connections, the outflow's mark
 * (`outflowMarkKey`) and the outflow stream of the run's partition (`outflowStreamKeyForRun`).
 * `WRITE_FRAME_LUA` binds them by position.
 *
 * The stream is the partition's, shared by its runs. It is one of a write's keys only so the cluster
 * checks it and the frame can list the run: no write and no overlap gives it a lifetime or removes
 * it. The mark is removed only by `outflowClearMark`.
 *
 * A later key that several writes need is appended at the end of this list and
 * `ACTIVE_RUN_WRITE_KEY_COUNT` raised. A key only one script needs goes after these keys in that
 * script's own call, and its Lua addresses it as `KEYS[<count> + n]` with
 * `ACTIVE_RUN_WRITE_KEY_COUNT` interpolated into the Lua string, so appending a key here moves no
 * script's own keys.
 */
export function activeRunWriteKeys(runId: string): string[] {
  const snapshot = snapshotKeys(runId);
  return [
    activeRunRecordKey(runId),
    activeRunChangeSequenceKey(runId),
    pendingChangeKey(runId),
    pendingChangeIndexKeyForRun(runId),
    snapshot.e,
    snapshot.idx,
    snapshot.cur,
    snapshot.seq,
    residencyKey(runId),
    activeRunEdgesKey(runId),
    activeRunConnectionsKey(runId),
    outflowMarkKey(runId),
    outflowStreamKeyForRun(runId),
  ];
}

/**
 * The keys of the run's slot that the overlap gives a lifetime and every write removes it from, in
 * the order of `setRunLifetimes()` and `removeRunLifetimes()`: the record, the change sequence, the
 * snapshot keys `e`, `idx`, `cur` and `seq`, the residency marker, the edges, the connections, then
 * the completed-waitpoint cycle keys `wp:1` to `wp:<cycleCount>`, built from `e` as the write frame
 * builds them. Not the pending change, its index, the mark or any stream.
 */
export function activeRunLifetimeKeys(runId: string, cycleCount: number): string[] {
  const snapshot = snapshotKeys(runId);
  const snapshotBase = snapshot.e.slice(0, -2);
  return [
    activeRunRecordKey(runId),
    activeRunChangeSequenceKey(runId),
    snapshot.e,
    snapshot.idx,
    snapshot.cur,
    snapshot.seq,
    residencyKey(runId),
    activeRunEdgesKey(runId),
    activeRunConnectionsKey(runId),
    ...Array.from({ length: cycleCount }, (_, i) => `${snapshotBase}:wp:${i + 1}`),
  ];
}

/** The run id of the run with this span id in this environment: a string. */
export function activeRunSpanEntryKey(environmentId: string, spanId: string): string {
  const tag = partitionTag(runToPartition(`${environmentId}:${spanId}`));
  return `${ACTIVE_RUN_NAMESPACE}:span:{${tag}}:${environmentId}:${spanId}`;
}

/** The ids of the runs with this parent span id: a set. */
export function activeRunParentSpanEntryKey(parentSpanId: string): string {
  return `${ACTIVE_RUN_NAMESPACE}:pspan:{${partitionTag(runToPartition(parentSpanId))}}:${parentSpanId}`;
}

/** The ids of the runs whose parent is this run: a set, in the parent's slot. */
export function activeRunChildrenEntryKey(parentRunId: string): string {
  return `${ACTIVE_RUN_NAMESPACE}:children:{${runTag(parentRunId)}}:${parentRunId}`;
}

/** The ids of the runs of this batch in this environment: a set, under the batch id's tag. */
export function activeRunBatchMembersEntryKey(environmentId: string, batchId: string): string {
  const tag = partitionTag(runToPartition(batchId));
  return `${ACTIVE_RUN_NAMESPACE}:batch:{${tag}}:${environmentId}:${batchId}`;
}

/** The partition's stream of runs listed for repair, one entry per create with field `runId`. */
export function activeRunUnsettledStreamKey(partition: number): string {
  return `${ACTIVE_RUN_NAMESPACE}:unsettled:{${partitionTag(partition)}}`;
}

/** The stream of the run's partition. It carries the run's tag, so the run's scripts can add to it. */
export function activeRunUnsettledStreamKeyForRun(runId: string): string {
  return activeRunUnsettledStreamKey(runToPartition(runId));
}

/** The ids of the partition's runs listed in its unsettled stream and not settled yet: a set. */
export function activeRunUnsettledRunsKey(partition: number): string {
  return `${ACTIVE_RUN_NAMESPACE}:unsettled-runs:{${partitionTag(partition)}}`;
}

/** The unsettled set of the run's partition, in the run's slot. */
export function activeRunUnsettledRunsKeyForRun(runId: string): string {
  return activeRunUnsettledRunsKey(runToPartition(runId));
}

/** Only the holder of this fleet-wide lease runs the repair reader. */
export function activeRunRepairLeaseKey(): string {
  return `${ACTIVE_RUN_NAMESPACE}:repair:lease`;
}
