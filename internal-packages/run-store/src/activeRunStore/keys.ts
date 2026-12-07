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
import { partitionTag, runToPartition } from "../snapshotKeys.js";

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
