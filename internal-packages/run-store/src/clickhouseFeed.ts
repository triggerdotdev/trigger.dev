import type { RedisClient } from "@internal/redis";
import type { TaskRun } from "@trigger.dev/database";
import { partitionTag, runToPartition } from "./snapshotKeys.js";

/**
 * The ClickHouse feed's pending change: the record that a run held in MemoryDB has a change that has
 * not reached ClickHouse yet. The active run record and the outflow implement against the comments
 * in this module.
 *
 * Keys. For a run id `R` with partition `P = runToPartition(R)` and tag `T = partitionTag(P)` (both
 * from `snapshotKeys.ts`, the same tag the snapshot store gives the run's keys):
 * - the pending change is the hash `feed:v1:pending:{T}:R`;
 * - the partition's index is the sorted set `feed:v1:index:{T}`, one per partition, 256 in all
 *   (`PENDING_PARTITION_COUNT`).
 * No other key belongs to the pending change. No key is derived from an organisation, an environment
 * or a project.
 *
 * Fields of the pending change hash. `seq`: the run's change sequence at its latest recorded write,
 * as a string of decimal digits. `at`: the MemoryDB server time of that write, in milliseconds since
 * the epoch, as a string of decimal digits. `create`: `"1"` while the pending change includes the
 * run's creation; absent otherwise. No other field.
 *
 * The index. Member: the run id. Score: the MemoryDB server time, in milliseconds, of the first write
 * recorded since the run last had no pending change. A run has at most one member in its
 * partition's index.
 *
 * The change sequence. The recording store's per-run number. It rises with every committed write,
 * starts at 1 or more, stays below 2^56 and is never restarted for a run. The feed puts it in the low
 * 56 bits of the MemoryDB source's version.
 *
 * Who removes it. Only the feed removes a pending change, and it removes the hash and the run's index
 * member in one script (the feed's compare-and-clear). It may also remove the `create` field alone
 * once the creation has landed. The recording store never deletes, renames or sets a lifetime on
 * either key.
 */
const FEED_NAMESPACE = "feed:v1";

/** The run's pending change hash, `feed:v1:pending:{T}:R`. */
export function pendingChangeKey(runId: string): string {
  return `${FEED_NAMESPACE}:pending:{${partitionTag(runToPartition(runId))}}:${runId}`;
}

/** The partition's index of runs with a pending change, `feed:v1:index:{T}`. */
export function pendingChangeIndexKey(partition: number): string {
  return `${FEED_NAMESPACE}:index:{${partitionTag(partition)}}`;
}

/** The index of the run's partition, in the run's slot. */
export function pendingChangeIndexKeyForRun(runId: string): string {
  return pendingChangeIndexKey(runToPartition(runId));
}

/**
 * Lua definitions placed at the top level of a store's script. They take their keys as arguments.
 *
 * Recording. A store that commits a change to a run record includes `PENDING_CHANGE_LUA` at the top
 * level of the script that commits it, and calls `feedRecordPendingChange(pendingKey, indexKey,
 * runId, changeSequence, includesCreation)` once in that script:
 * - for every committed write: the create (a born-terminal create included), every later write, the
 *   final-status write, writes after completion and writes during the overlap;
 * - after every check in the script that can refuse the write, so a refused write records nothing (a
 *   script that returns early does not call it);
 * - in the order of one write: remove the run's lifetimes, change the record, call
 *   `feedRecordPendingChange`, and then, in a store that also lists runs for the outflow, set the
 *   outflow's mark (the outflow's own contract). So a script stopped part-way by an error never leaves
 *   a changed record with its lifetime still running, and never lists a run for the outflow without a
 *   pending change;
 * - with `pendingKey` and `indexKey` passed in the script's `KEYS` (so a cluster checks them and any
 *   client key prefix applies), `runId` the run id, `changeSequence` the run's change sequence after
 *   this write as a Lua string of decimal digits, and `includesCreation` a Lua boolean, `true` only
 *   in the script that creates the record.
 * Read the sequence back as the string the server stores (for example `redis.call('HGET', key,
 * field)` after `HINCRBY`), which is exact for every value below 2^56. Do not convert a Lua number:
 * `tostring` gives exponent form from 10^14 up, and `string.format('%d', n)` is exact only below
 * 2^53.
 * The function sets `seq` and `at`, sets `create` when `includesCreation` is true and otherwise
 * leaves it as it is, and adds the run to the index only when it is not already there. It sets no
 * lifetime and removes none. It issues exactly three commands, in this order: `TIME`, one
 * `ZADD ... NX` on the index, one `HSET` on the hash. The index entry is written first, as
 * `applyEntry` in the snapshot store writes its index before its state, so a script cut off part-way
 * never leaves a hash that no index lists.
 *
 * The overlap check. A store starts a run's overlap lifetime only in a script of its own that changes
 * nothing in the run record, includes `PENDING_CHANGE_LUA` and calls `feedHasPendingChange(pendingKey)`
 * (one `EXISTS`); while it returns `true` the script sets no lifetime, changes nothing and answers
 * that a pending change is outstanding. So:
 * - the lifetime is never set in a write that changes the record: not in the final-status write, and
 *   it is not re-applied on later writes. (The snapshot store's `applyEntry` sets its lifetime in the
 *   terminal write and re-applies it on later writes; do not copy that for the run record.) A write
 *   that records a pending change in the same script would always find one;
 * - a start refused for a pending change is retried by the outflow, which asked for it: the outflow
 *   repeats only the overlap request, with no new copy, in its next set. The recording store does not
 *   retry it, and the feed's clear never starts it;
 * - any write during the overlap removes the lifetime and records a pending change in the same
 *   script, in the order of recording above.
 * So no key of the pending change ever has a lifetime, and a run never expires with one.
 */
export const PENDING_CHANGE_LUA = `
local function feedRecordPendingChange(pendingKey, indexKey, runId, changeSequence, includesCreation)
  local t = redis.call('TIME')
  local nowMs = t[1] .. string.format('%03d', math.floor(tonumber(t[2]) / 1000))
  redis.call('ZADD', indexKey, 'NX', nowMs, runId)
  if includesCreation then
    redis.call('HSET', pendingKey, 'seq', changeSequence, 'at', nowMs, 'create', '1')
  else
    redis.call('HSET', pendingKey, 'seq', changeSequence, 'at', nowMs)
  end
end
local function feedHasPendingChange(pendingKey)
  return redis.call('EXISTS', pendingKey) == 1
end
`;

export type PendingChange = {
  changeSequence: bigint;
  committedAtMs: number;
  includesCreation: boolean;
};

/**
 * Parses the flat field-value list a script returns for `HGETALL` of a pending change hash. An empty
 * list is no pending change.
 */
export function parsePendingChange(fields: string[]): PendingChange | undefined {
  if (fields.length === 0) return undefined;
  const hash = new Map<string, string>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    hash.set(fields[i], fields[i + 1]);
  }
  const seq = hash.get("seq");
  if (seq === undefined || !/^\d+$/.test(seq)) {
    throw new Error(`pending change has an invalid seq field: ${String(seq)}`);
  }
  const at = hash.get("at");
  if (at === undefined || !/^\d+$/.test(at)) {
    throw new Error(`pending change has an invalid at field: ${String(at)}`);
  }
  return {
    changeSequence: BigInt(seq),
    committedAtMs: Number(at),
    includesCreation: hash.get("create") === "1",
  };
}

/**
 * The one read. `readRunForFeed(runId)` reads, in one script in the run's slot, the run's record and
 * its pending change hash, and answers one of:
 * - `{ kind: "pending", run, pending }`: `run` is the record as written by the write whose change
 *   sequence is `pending.changeSequence`, as a `TaskRun` (`@trigger.dev/database`) with every field
 *   the run store returns today: field names as Prisma names them (`workerQueue`, not
 *   `masterQueue`), every `DateTime` field as a `Date` or `null`, every `Json` field as parsed JSON,
 *   and `organizationId` and `environmentType` set;
 * - `{ kind: "noPendingChange" }`: no pending change hash exists, whatever the record;
 * - `{ kind: "noRun", pending }`: a pending change exists and the record does not.
 * `pending` is `parsePendingChange` of the hash's field-value pairs. The feed reads nothing else of
 * the run.
 */
export type ActiveRunFeedRead =
  | { kind: "pending"; run: TaskRun; pending: PendingChange }
  | { kind: "noPendingChange" }
  | { kind: "noRun"; pending: PendingChange };

/** Implemented by the store that holds the active run record. See `ActiveRunFeedRead`. */
export interface ActiveRunFeedReader {
  readRunForFeed(runId: string): Promise<ActiveRunFeedRead>;
}

/** The ClickHouse feed's one fleet-wide lease, `feed:v1:lease`. No partition, run or tenant in it. */
export function feedLeaseKey(): string {
  return `${FEED_NAMESPACE}:lease`;
}

// The feed's compare-and-clear. KEYS: the pending change hash, the run's partition index. ARGV: the
// run id, the change sequence that was read, rowLanded and creationLanded as "1" or "0".
const CLEAR_PENDING_CHANGE_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('ZREM', KEYS[2], ARGV[1])
  return 'absent'
end
if ARGV[4] == '1' then redis.call('HDEL', KEYS[1], 'create') end
if ARGV[3] == '1' and redis.call('HGET', KEYS[1], 'seq') == ARGV[2]
    and redis.call('HEXISTS', KEYS[1], 'create') == 0 then
  redis.call('DEL', KEYS[1])
  redis.call('ZREM', KEYS[2], ARGV[1])
  return 'cleared'
end
return 'kept'
`;

/**
 * The ClickHouse feed's reads and clears of pending changes, and its lease. Only the feed uses it.
 * Every method issues single-key commands or one script whose keys share a slot; none scans.
 *
 * How the MemoryDB source calls it:
 * - the process holding the lease (`acquireOrRenewLease`, with the service's leader lock timeout)
 *   reads each of the `PENDING_PARTITION_COUNT` partitions with `readIndex`, keeping one offset per
 *   partition between ticks and passing each `nextOffset` on. Always starting at 0 starves the
 *   entries behind ones that cannot land, as the cursor of `PendingIndex.autoclaim` would;
 * - after a flush settles, it calls `clearPendingChange` with the change sequence it read, and
 *   `rowLanded` and `creationLanded` by the rules on the runs replication service's
 *   `FlushedRunOutcome`;
 * - after a read that answers `noPendingChange`, it calls `clearPendingChange` with both flags false,
 *   which removes an index entry left without its hash;
 * - the metrics reader sums `summary` over every partition, and reports zero on a process that does
 *   not hold the lease.
 */
export class ClickhouseFeedStore {
  constructor(private readonly redis: RedisClient) {}

  /**
   * Up to `limit` run ids of the partition's index from rank `offset`, oldest score first and ties by
   * run id. `nextOffset` is 0 when fewer than `limit` came back, so the next read starts again at the
   * front.
   */
  async readIndex(
    partition: number,
    offset: number,
    limit: number
  ): Promise<{ runIds: string[]; nextOffset: number }> {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`readIndex limit must be an integer of at least 1, got ${limit}`);
    }
    if (!Number.isInteger(offset) || offset < 0) {
      throw new Error(`readIndex offset must be an integer of at least 0, got ${offset}`);
    }
    const runIds = await this.redis.zrange(
      pendingChangeIndexKey(partition),
      offset,
      offset + limit - 1
    );
    return { runIds, nextOffset: runIds.length < limit ? 0 : offset + runIds.length };
  }

  /**
   * Clears the run's pending change only if it is still the change that was read. `absent`: there
   * was no pending change, and the run's index entry, if any, is removed. With `creationLanded`, the
   * `create` field is removed first. `cleared`: with `rowLanded`, the stored `seq` equals
   * `read.changeSequence` (compared as strings) and no `create` remains, so the hash and the index
   * entry are removed together. `kept`: nothing more changed. Sets and removes no lifetime.
   */
  async clearPendingChange(
    runId: string,
    read: { changeSequence: bigint; rowLanded: boolean; creationLanded: boolean }
  ): Promise<"cleared" | "kept" | "absent"> {
    return (await this.redis.eval(
      CLEAR_PENDING_CHANGE_LUA,
      2,
      pendingChangeKey(runId),
      pendingChangeIndexKeyForRun(runId),
      runId,
      read.changeSequence.toString(),
      read.rowLanded ? "1" : "0",
      read.creationLanded ? "1" : "0"
    )) as "cleared" | "kept" | "absent";
  }

  /** Takes a free lease for `ttlMs`, renews the caller's own, and refuses another owner's. */
  async acquireOrRenewLease(owner: string, ttlMs: number): Promise<boolean> {
    const result = (await this.redis.eval(
      `local cur = redis.call('GET', KEYS[1])
       if cur == false then redis.call('SET', KEYS[1], ARGV[1], 'PX', tonumber(ARGV[2])); return 1
       elseif cur == ARGV[1] then redis.call('PEXPIRE', KEYS[1], ARGV[2]); return 1
       else return 0 end`,
      1,
      feedLeaseKey(),
      owner,
      String(ttlMs)
    )) as number;
    return result === 1;
  }

  // Compare-owner, so a former owner cannot delete a successor's lease.
  async releaseLease(owner: string): Promise<void> {
    await this.redis.eval(
      `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`,
      1,
      feedLeaseKey(),
      owner
    );
  }

  /** Whether any process holds the lease. */
  async isLeaseHeld(): Promise<boolean> {
    return (await this.redis.exists(feedLeaseKey())) === 1;
  }

  /**
   * The partition's pending count and lowest index score, the MemoryDB time in milliseconds of the
   * first write since that run last had no pending change. Never a scan.
   */
  async summary(partition: number): Promise<{ count: number; oldestMs?: number }> {
    const key = pendingChangeIndexKey(partition);
    const [count, first] = await Promise.all([
      this.redis.zcard(key),
      this.redis.zrange(key, 0, 0, "WITHSCORES"),
    ]);
    return first.length === 0 ? { count } : { count, oldestMs: Number(first[1]) };
  }
}
