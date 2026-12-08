/**
 * What the active run store offers the outflow (`ActiveRunOutflowStore` in `outflowPass.ts`): the read
 * of a run with its change sequence, the removal of its entries in other slots, and the overlap, the
 * lifetime its keys get once the archive holds its copy. Every command goes to the primary.
 */
import type {
  ActiveRunOutflowStore,
  OutflowOverlapAnswer,
  OutflowRunRead,
} from "../outflowPass.js";
import { SnapshotWriteUnavailableError } from "../taskRunExecutionSnapshotStore.js";
import { removeWaitpointIndexEntries } from "./blockEdges.js";
import type { ActiveRunStoreContext } from "./context.js";
import { deleteRunEntries } from "./entries.js";
import { ActiveRunStoreUnsupportedError } from "./errors.js";
import {
  ACTIVE_RUN_WRITE_KEY_COUNT,
  activeRunChangeSequenceKey,
  activeRunRecordKey,
  activeRunUnsettledRunsKeyForRun,
  activeRunWriteKeys,
} from "./keys.js";
import { decodeActiveRunRecord } from "./record.js";
import { RUN_LIFETIMES_LUA, WRITE_FRAME_LUA } from "./scripts.js";

const READ_FOR_OUTFLOW_SCRIPT = "activeRunReadForOutflow";
const START_OVERLAP_SCRIPT = "activeRunStartOverlapUnlessListedUnsettled";

// KEYS: the run's record, then its change sequence; both in the run's slot. Reply: the record's
// HGETALL list, then the sequence (nil when absent). Reads only.
const READ_FOR_OUTFLOW_LUA = `
return { redis.call('HGETALL', KEYS[1]), redis.call('GET', KEYS[2]) }
`;

// KEYS: `activeRunWriteKeys`, then the run's unsettled set. ARGV: the change sequence the archive
// confirmed, the claimed entry id, the lifetime in milliseconds, the run id. Checks, in order: not
// held; another sequence, a status that is not final, or entries not yet settled; a pending change.
// Entries are not settled while the run is a member of the unsettled set: its create or the repair
// reader may still write them, so the answer is `changed`, on which the outflow copies again. Only
// when all pass does it set the lifetimes, then clear the mark last. It writes nothing in the
// record, raises no sequence and records no pending change.
const START_OVERLAP_LUA = `${WRITE_FRAME_LUA}
${RUN_LIFETIMES_LUA}
local unsettledRunsKey = KEYS[${ACTIVE_RUN_WRITE_KEY_COUNT} + 1]
local changeSequence, entryId, ttlMs, runId = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
local status = redis.call('HGET', recordKey, 'status')
if not status then
  outflowClearMark(markKey, outflowStreamKey, entryId)
  return 'notHeld'
end
if redis.call('GET', changeSequenceKey) ~= changeSequence or not activeRunFinalStatuses[status] then
  return 'changed'
end
if redis.call('SISMEMBER', unsettledRunsKey, runId) == 1 then
  return 'changed'
end
if feedHasPendingChange(pendingKey) then
  return 'pending'
end
setRunLifetimes(ttlMs)
outflowClearMark(markKey, outflowStreamKey, entryId)
return 'started'
`;

const OVERLAP_ANSWERS: ReadonlySet<string> = new Set(["started", "changed", "pending", "notHeld"]);

type ScriptSender = (...args: Array<string | number>) => Promise<unknown>;

function hashOf(fields: string[]): Record<string, string> {
  const hash: Record<string, string> = {};
  for (let i = 0; i + 1 < fields.length; i += 2) {
    hash[fields[i]] = fields[i + 1];
  }
  return hash;
}

/**
 * The outflow's three operations. `overlapTtlMs` is the overlap lifetime; absent, `startOverlap` is
 * refused before any command.
 */
export function overlapOperations(
  context: ActiveRunStoreContext,
  overlapTtlMs: number | undefined
): ActiveRunOutflowStore {
  context.runner.define(READ_FOR_OUTFLOW_SCRIPT, READ_FOR_OUTFLOW_LUA);
  context.runner.define(START_OVERLAP_SCRIPT, START_OVERLAP_LUA);

  async function readRunsForOutflow(runIds: string[]): Promise<Map<string, OutflowRunRead>> {
    const commands = context.client as unknown as Record<string, ScriptSender>;
    const reads = new Map<string, OutflowRunRead>();
    await Promise.all(
      [...new Set(runIds)].map(async (runId) => {
        const [record, sequence] = (await context.runner.read(runId, "readRunsForOutflow", () =>
          commands[READ_FOR_OUTFLOW_SCRIPT](
            2,
            activeRunRecordKey(runId),
            activeRunChangeSequenceKey(runId)
          )
        )) as [string[], string | null];
        reads.set(
          runId,
          record.length === 0
            ? { kind: "notHeld" }
            : {
                kind: "held",
                run: decodeActiveRunRecord(hashOf(record)),
                changeSequence: BigInt(sequence!),
              }
        );
      })
    );
    return reads;
  }

  async function removeEntries(
    runId: string
  ): Promise<{ kind: "removed" } | { kind: "notHeld" } | { kind: "unsettled" }> {
    // The record, then, for a held run, whether it is still a member of the unsettled set.
    const { record, unsettled } = await context.runner.read(runId, "removeEntries", async () => {
      const hash = await context.client.hgetall(activeRunRecordKey(runId));
      if (Object.keys(hash).length === 0) return { record: hash, unsettled: false };
      const member = await context.client.sismember(activeRunUnsettledRunsKeyForRun(runId), runId);
      return { record: hash, unsettled: member === 1 };
    });
    if (Object.keys(record).length === 0) return { kind: "notHeld" };
    // Its create or the repair reader may still write entries: removed now, they would come back
    // after the removal. Both settle the run only after its entries are written.
    if (unsettled) return { kind: "unsettled" };
    // The deletes are writes: the write check runs before the first, as before every other write.
    // Nothing is sent when it rejects, so no entry was removed.
    if (context.beforeCommand) {
      try {
        await context.beforeCommand("write");
      } catch (cause) {
        throw new SnapshotWriteUnavailableError(runId, "removeEntries not sent", {
          cause,
          phase: "transaction",
        });
      }
    }
    // The record names every entry, so a repeat after a part-way stop removes the rest.
    await deleteRunEntries(context, decodeActiveRunRecord(record));
    await removeWaitpointIndexEntries(context, runId);
    return { kind: "removed" };
  }

  async function startOverlap(request: {
    runId: string;
    changeSequence: bigint;
    entryId: string;
  }): Promise<OutflowOverlapAnswer> {
    if (overlapTtlMs === undefined) {
      throw new ActiveRunStoreUnsupportedError("startOverlap", "overlapTtlMs");
    }
    const { runId, changeSequence, entryId } = request;
    const reply = await context.runner.write(
      runId,
      START_OVERLAP_SCRIPT,
      [...activeRunWriteKeys(runId), activeRunUnsettledRunsKeyForRun(runId)],
      [String(changeSequence), entryId, String(overlapTtlMs), runId]
    );
    if (typeof reply !== "string" || !OVERLAP_ANSWERS.has(reply)) {
      throw new Error(`Unexpected reply from ${START_OVERLAP_SCRIPT} for run ${runId}`);
    }
    return { kind: reply as OutflowOverlapAnswer["kind"] };
  }

  return { readRunsForOutflow, removeEntries, startOverlap };
}
