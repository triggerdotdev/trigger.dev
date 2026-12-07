/**
 * The active run store's keys.
 *
 * Every key in the run's slot carries the run's tag `{T}`, the tag the snapshot store already gives
 * the run's snapshot keys, so that one script in one slot can change all of them. The repairable
 * entries (span id, parent span id, children by parent, batch members) live in other slots and are
 * not keys of the run's slot. No key is derived from an organisation, an environment or a project.
 * The run's snapshot entries and residency marker keep the snapshot store's own keys
 * (`snapshotKeys`, `residencyKey`), so its readers read them.
 */
import { pendingChangeIndexKeyForRun, pendingChangeKey } from "../clickhouseFeed.js";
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
 * How many keys every write script of this store takes first, in the order of `activeRunWriteKeys`.
 */
export const ACTIVE_RUN_WRITE_KEY_COUNT = 9;

/**
 * The `KEYS` of every write script of this store, in this fixed order: the record, the change
 * sequence, the feed's pending change and its partition's index, the snapshot keys `e`, `idx`,
 * `cur` and `seq`, and the residency marker. `WRITE_FRAME_LUA` binds them by position.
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
  ];
}
