import { partitionTag, runToPartition } from "./snapshotKeys.js";

/**
 * The outflow's mark and stream: how completed runs in the active run record are listed for the
 * outflow, which copies them to the archive. This module is the whole contract between the active
 * run record, which sets the mark inside its own writes, and the outflow, which reads the stream and
 * clears the mark. It defines keys and Lua text only; it runs nothing.
 *
 * Keys. For a run id `R` with partition `P = runToPartition(R)` and tag `T = partitionTag(P)` (both
 * from `snapshotKeys.ts`, the tag the snapshot store and the ClickHouse feed's pending change give
 * the run's keys):
 * - the mark is the string key `outflow:v1:mark:{T}:R`. Its value is the id of the run's entry in its
 *   partition's outflow stream;
 * - the outflow stream is the stream key `outflow:v1:stream:{T}`, one per partition, 256 in all
 *   (`PENDING_PARTITION_COUNT`).
 * No other key belongs to the mark. No key is derived from an organisation, an environment or a
 * project.
 *
 * The entry. An entry is added with `XADD <stream> *`, so its id comes from the MemoryDB server's
 * clock, and the millisecond part of the id is the server time at which the run was listed, or the
 * last id's time if that is later (`XADD *` never goes below the stream's last id, for example after a
 * failover to a node whose clock is behind). It has exactly two fields, in this order: `runId`, the
 * run id; `organizationId`, the run's organisation id. No other field. Nothing trims the stream: no
 * `MAXLEN`, no `XTRIM`.
 *
 * With the ClickHouse feed's pending change, in one store. The mark and the stream share the run's
 * tag with the feed's pending change and index, and no key name of one is a key name of the other. A
 * write script includes both the feed's fragment and `OUTFLOW_MARK_LUA` and calls both recording
 * functions. A write calls the feed's recording function before `outflowSetMark`, so a script stopped
 * between them never lists a run with no pending change, whose overlap could then start before
 * ClickHouse has the change. The overlap script includes both, calls the feed's pending-change check
 * before it sets anything, and calls `outflowClearMark` only once that check has found no pending
 * change. Neither fragment sets a lifetime on, writes or removes the other's keys.
 * `OUTFLOW_MARK_LUA` defines only its two `local function`s, whose names begin with `outflow`, so it
 * can be included in one script with the feed's fragment.
 *
 * What the outflow may assume about a listed run, when every script that touched it ran to its end:
 * - a run with a mark has exactly one entry in its partition's stream, and the mark's value is that
 *   entry's id. A mark never exists without its entry. An entry can name a run with no mark, or whose
 *   mark names another entry, only after a script stopped part-way; the outflow treats such an entry
 *   like any other;
 * - the run's status was final at the write that listed it; a read of the record afterwards holds
 *   that write's change, at that change sequence or a higher one. A later write that leaves the run
 *   not final unlists it in the same write, so an entry the outflow already holds can name a run
 *   that is no longer final: the outflow reads the status before it copies;
 * - the entry's `organizationId` is the run's, so the outflow's flag check reads no record;
 * - a marked run has no lifetime on any of its keys;
 * - neither the mark, an entry nor a stream has a lifetime; only `outflowClearMark` removes a mark or
 *   an entry;
 * - an outflow that holds an entry id across a reclaim, after the run's overlap started through it,
 *   can pass it to the overlap operation again: the clearing function also settles the entry the mark
 *   names, so after a started overlap neither the mark nor any entry it names is left.
 */
const OUTFLOW_NAMESPACE = "outflow:v1";

/** The mark: `outflow:v1:mark:{T}:R`. Its value is the id of the run's entry in its stream. */
export function outflowMarkKey(runId: string): string {
  return `${OUTFLOW_NAMESPACE}:mark:{${partitionTag(runToPartition(runId))}}:${runId}`;
}

/** The outflow stream of one partition: `outflow:v1:stream:{T}`. */
export function outflowStreamKey(partition: number): string {
  return `${OUTFLOW_NAMESPACE}:stream:{${partitionTag(partition)}}`;
}

export function outflowStreamKeyForRun(runId: string): string {
  return outflowStreamKey(runToPartition(runId));
}

/**
 * The consumer group. `OUTFLOW_CONSUMER_GROUP` is `"outflow"`, one group per stream. The outflow
 * creates it with `XGROUP CREATE <stream> outflow 0 MKSTREAM`, at `0`, not `$`, so an entry listed
 * before the outflow first ran is delivered. The active run record never creates, changes or reads the
 * group.
 */
export const OUTFLOW_CONSUMER_GROUP = "outflow";

/**
 * Two Lua `local function`s, placed at the top level of a script that includes them.
 *
 * Setting the mark. A store that commits a change to a run record includes `OUTFLOW_MARK_LUA` at the
 * top level of the script that commits it, and calls
 * `outflowSetMark(markKey, streamKey, runId, organizationId)` once in that script:
 * - in the write that gives the run its final status (success, permanent failure, cancel or TTL
 *   expiry), in a born-terminal create, and in every later write that commits a change to a completed
 *   run (a tag, bulk-action membership, each idempotency-key clear, metadata, and a realtime stream
 *   registration, which can reach a completed run only in a race with its completion and which no
 *   criterion tests), writes during the overlap included. Never in a write after which the run's
 *   status is not final;
 * - after every check in the script that can refuse the write, so a refused write sets nothing (a
 *   script that returns early does not call it);
 * - the write removes the run's lifetimes (the cancel on change) before it changes the record, and
 *   calls this function after the commands that change the record, so a listed run's record already
 *   holds the change and its final status. Only an error in the script stops it part-way (an
 *   acknowledged write survives failover). Stopped between its change and this call, the run is
 *   final, unlisted and has no lifetime. It is readable and not lost, but it is not moved until its
 *   next change. Setting the mark first could instead list a run that is not final, and the outflow
 *   would give a running run a lifetime;
 * - with `markKey` and `streamKey` passed in the script's `KEYS` (so a cluster checks them and any
 *   client key prefix applies), `runId` the run id, and `organizationId` the run's organisation id as a
 *   non-empty string. The caller checks that it has the organisation id before its script starts: the
 *   function cannot refuse a write that has already begun.
 * If the mark exists, the function does nothing more: it issues one command, `EXISTS` on the mark.
 * Otherwise it issues three, in this order: `EXISTS`, the `XADD` of the entry, and a `SET` of the mark
 * to the new entry's id. The entry is written before the mark, as the ClickHouse feed's fragment writes
 * its index before its state, so a script stopped between the two leaves an entry with no mark, never
 * a mark with no entry. It sets no lifetime and reads no flag and no residency switch.
 *
 * Clearing the mark and settling the entry. `outflowClearMark(markKey, streamKey, entryId)`, with
 * `markKey` and `streamKey` in the script's `KEYS` and `entryId` the stream entry id the outflow
 * claimed. It issues exactly four commands, in this order: `GET` on the mark; `DEL` of the mark;
 * `XACK <stream> outflow` and then `XDEL <stream>`, each of `entryId` and also of the mark's value when
 * the mark was set to a different id. The mark is removed before the entries, so a script stopped
 * part-way leaves an entry with no mark, never a mark with no entry. It is safe to repeat, and it
 * works when the mark, the stream or the group does not exist. It touches no other key: not the run
 * record, its change sequence, its lifetimes or the ClickHouse feed's pending change, and it records
 * no pending change.
 *
 * Where the clearing function is called.
 * - In the active run record's overlap operation, which takes from the outflow the run id, the change
 *   sequence the archive returned and the claimed entry id. That operation is one script of its own
 *   that changes nothing in the run record (the ClickHouse feed's contract). When the run is held, its
 *   status is final, its current change sequence equals the one passed and no pending change exists,
 *   the script sets every lifetime of the overlap and then, as its last step, calls
 *   `outflowClearMark`. When the sequence differs or a pending change exists, it calls nothing and
 *   changes nothing, and a status that is not final, or entries in other slots not yet settled,
 *   answers as a changed sequence does; the outflow retries in its next set (it copies again after a
 *   change, and repeats only the overlap request for a pending change). When the run is not held, it calls `outflowClearMark` and answers "not held".
 * - In the outflow, for a listed run that another operation of the active run record answers "not
 *   held": a script of the outflow's own in the run's slot that includes `OUTFLOW_MARK_LUA` and calls
 *   `outflowClearMark`.
 * - In the active run record's write frame, for a write after which the run is not final, with the
 *   mark's own value as the entry id.
 * - Nothing else removes a mark or an entry. The stream key is shared by every run of its partition:
 *   no script gives it a lifetime or deletes it, and it is not one of "every hash key of the run" that
 *   the overlap gives a lifetime. If the overlap gives the mark a lifetime as one of the run's hash
 *   keys, `outflowClearMark` deletes it in the same script; both are correct.
 */
export const OUTFLOW_MARK_LUA = `
local function outflowSetMark(markKey, streamKey, runId, organizationId)
  if redis.call('EXISTS', markKey) == 1 then
    return
  end
  local entryId = redis.call('XADD', streamKey, '*', 'runId', runId, 'organizationId', organizationId)
  redis.call('SET', markKey, entryId)
end
local function outflowClearMark(markKey, streamKey, entryId)
  local markedId = redis.call('GET', markKey)
  redis.call('DEL', markKey)
  if markedId and markedId ~= entryId then
    redis.call('XACK', streamKey, '${OUTFLOW_CONSUMER_GROUP}', entryId, markedId)
    redis.call('XDEL', streamKey, entryId, markedId)
  else
    redis.call('XACK', streamKey, '${OUTFLOW_CONSUMER_GROUP}', entryId)
    redis.call('XDEL', streamKey, entryId)
  end
end
`;
