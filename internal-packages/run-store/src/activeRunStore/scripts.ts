/**
 * Lua fragments that the active run store's write scripts place at their top, as the snapshot
 * store's scripts place `PRELUDE` and `APPLY_FUNCTION`.
 */
import { PENDING_CHANGE_LUA } from "../clickhouseFeed.js";
import { SNAPSHOT_STATE_VERSION } from "../snapshotKeys.js";
import {
  ACTIVE_RUN_WRITE_KEY_COUNT,
  CONNECTIONS_KEY_POSITION,
  EDGES_KEY_POSITION,
} from "./keys.js";

/**
 * The write frame. Every write script of this store starts with it and passes
 * `activeRunWriteKeys(runId)` as its first `KEYS`, which it binds to `recordKey`,
 * `changeSequenceKey`, `pendingKey`, `pendingIndexKey`, `eKey`, `idxKey`, `curKey`, `seqKey`,
 * `resKey`, `edgesKey` and `connectionsKey`. It includes `PENDING_CHANGE_LUA` and defines:
 * - `removeRunLifetimes()`: `PERSIST` on the record, the change sequence, `e`, `idx`, `cur`, `seq`,
 *   the residency marker, the edges, the connections and each completed-waitpoint cycle key `wp:1`
 *   to `wp:<c>` (`c` from the `seq` hash, derived from `eKey` as the snapshot store's `PRELUDE`
 *   derives its cycle key). The pending change and its index member never have a lifetime, so it
 *   leaves them alone;
 * - `commitRunChange(runId, includesCreation)`: raises the change sequence, reads it back as the
 *   server's decimal string, records the feed's pending change with it and returns it.
 *
 * Every write script runs, in this order: the checks that can refuse the write, each returning
 * early having written nothing; `removeRunLifetimes()`; the commands that change the record and its
 * snapshot entries; `commitRunChange(...)`; and, in a write after which the run's status is final,
 * the outflow's mark after it. A script stopped part-way by an error keeps the commands it ran
 * before the error, so this order never leaves a changed record with a lifetime still running, and
 * never a pending change without the change it records.
 *
 * No write script sets a lifetime (`PEXPIRE`, `EXPIRE`, `SET` with `PX` or `EX`): only the overlap,
 * in a script of its own, gives this store's keys one.
 */
export const WRITE_FRAME_LUA = `
local recordKey, changeSequenceKey, pendingKey, pendingIndexKey = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local eKey, idxKey, curKey, seqKey, resKey = KEYS[5], KEYS[6], KEYS[7], KEYS[8], KEYS[9]
local edgesKey, connectionsKey = KEYS[${EDGES_KEY_POSITION}], KEYS[${CONNECTIONS_KEY_POSITION}]
local snapshotBase = string.sub(eKey, 1, #eKey - 2)
local function wpKey(n) return snapshotBase .. ':wp:' .. n end
${PENDING_CHANGE_LUA}
local function removeRunLifetimes()
  for _, key in ipairs({ recordKey, changeSequenceKey, eKey, idxKey, curKey, seqKey, resKey, edgesKey, connectionsKey }) do
    redis.call('PERSIST', key)
  end
  local cycles = tonumber(redis.call('HGET', seqKey, 'c') or '0')
  for i = 1, cycles do redis.call('PERSIST', wpKey(i)) end
end
local function commitRunChange(runId, includesCreation)
  redis.call('INCR', changeSequenceKey)
  local changeSequence = redis.call('GET', changeSequenceKey)
  feedRecordPendingChange(pendingKey, pendingIndexKey, runId, changeSequence, includesCreation)
  return changeSequence
end
`;

/**
 * Defines `writeBirthSnapshotEntry(id, raw)`, placed after `WRITE_FRAME_LUA`. It writes a run's
 * first snapshot entry as the snapshot store's `applyEntry` writes a valid, non-terminal birth with
 * no completed-waitpoint cycle and birth mode `redis-primary`, and nothing else of `applyEntry`: no
 * lifetime.
 */
export const SNAPSHOT_BIRTH_LUA = `
local function writeBirthSnapshotEntry(id, raw)
  local seq = redis.call('HINCRBY', seqKey, 'e', 1)
  redis.call('HSET', seqKey, 'sv', '${SNAPSHOT_STATE_VERSION}')
  redis.call('SET', resKey, 'redis-primary')
  redis.call('HSET', eKey, id, raw, id .. '#s', seq)
  redis.call('ZADD', idxKey, seq, id)
  redis.call('SET', curKey, id)
end
`;

/**
 * Defines `snapshotStateLost()`, placed after `WRITE_FRAME_LUA`: whether the run's snapshot state is
 * partly gone, so that a write would build on a history it cannot see. Every entry writes `e` and
 * `seq` together, so either one without the other, both without the index, or the index or head
 * without both, is partial loss. A state with none of them (no entries) or with `e` alone (only
 * checkpoints) is whole.
 */
export const SNAPSHOT_STATE_LOST_LUA = `
local function snapshotStateLost()
  local entries = redis.call('EXISTS', eKey) == 1
  local sequence = redis.call('EXISTS', seqKey) == 1
  if entries and sequence then return redis.call('EXISTS', idxKey) == 0 end
  if sequence then return true end
  return redis.call('EXISTS', idxKey) == 1 or redis.call('EXISTS', curKey) == 1
end
`;

/**
 * The snapshot store's transition, placed after `WRITE_FRAME_LUA` and using its locals. It defines:
 * - `headMatches(expectedCur)`: whether the run's head is `expectedCur` (`''` for none), the check
 *   `prepareSnapshotUnit` makes, with no gap mark;
 * - `applyTransitionEntry(...)`: the snapshot store's `applyEntry` for a transition, line for line,
 *   so its readers read the entry: the sequence, the completed-waitpoint cycle (minted, or carried
 *   with its mismatch rule), the entry and its fields, the index and head for a valid entry and the
 *   terminal mark. It returns `{ seq, cycleSeq, mismatch }`.
 *
 * It has no birth branch and leaves out `applyEntry`'s lifetimes: no write of this store sets a
 * lifetime, a final snapshot included. The overlap is the only place that gives these keys one.
 */
export const SNAPSHOT_TRANSITION_LUA = `
local function headMatches(expectedCur)
  return (redis.call('GET', curKey) or '') == expectedCur
end
local function applyTransitionEntry(id, raw, isValid, isTerminal, cycleMode, cycleSeqIn, orderJson, records, orderCount, distinctJson)
  local seq = redis.call('HINCRBY', seqKey, 'e', 1)

  local cycleSeq = 0
  local mismatch = 0

  local function mintCycle()
    local minted = redis.call('HINCRBY', seqKey, 'c', 1)
    redis.call('HSET', wpKey(minted), 'order', orderJson, 'count', orderCount, 'distinct', distinctJson)
    if records ~= '' then
      redis.call('HSET', wpKey(minted), 'records', records)
    else
      redis.call('HDEL', wpKey(minted), 'records')
    end
    return minted
  end

  if cycleMode == 'new' then
    cycleSeq = mintCycle()
  elseif cycleMode == 'carry' then
    local minted = tonumber(redis.call('HGET', seqKey, 'c') or '0')
    local c = redis.call('HGET', wpKey(cycleSeqIn), 'count')
    if not c or minted < cycleSeqIn then
      mismatch = 1
      if distinctJson ~= '' then
        cycleSeq = mintCycle()
      end
    else
      cycleSeq = cycleSeqIn
      orderCount = c
    end
  end

  redis.call('HSET', eKey, id, raw, id .. '#s', seq)
  if cycleSeq > 0 then
    redis.call('HSET', eKey, id .. '#c', cycleSeq .. ':' .. orderCount)
  end

  -- Only valid entries are indexed. ZADD comes before SET cur: Redis never rolls back a partial
  -- script.
  if isValid then
    redis.call('ZADD', idxKey, seq, id)
    redis.call('SET', curKey, id)
  end

  if isTerminal then
    redis.call('HSET', seqKey, 't', '1')
  end

  return { seq, cycleSeq, mismatch }
end
`;

/**
 * The unsettled-entry list, placed after `WRITE_FRAME_LUA`. A script that places it passes
 * `activeRunUnsettledStreamKeyForRun(runId)` directly after `activeRunWriteKeys(runId)`, bound here
 * as `unsettledKey`. It defines `listUnsettledRun(runId)`, which adds an entry with field `runId` to
 * the partition's stream and returns the entry's id.
 *
 * Every create of a run calls `listUnsettledRun` in the same script as the record, so a committed
 * record is always listed for repair until its entries are written and the entry settled. The
 * stream never has a lifetime.
 */
export const UNSETTLED_ENTRY_LUA = `
local unsettledKey = KEYS[${ACTIVE_RUN_WRITE_KEY_COUNT} + 1]
local function listUnsettledRun(runId)
  return redis.call('XADD', unsettledKey, '*', 'runId', runId)
end
`;
