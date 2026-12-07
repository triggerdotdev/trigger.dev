/**
 * The write primitive: one script in the run's slot that checks a run's write and commits its
 * snapshot entries, in the write frame, with the change for the ClickHouse feed.
 */
import type { ActiveRunStoreContext } from "./context.js";
import { activeRunWriteKeys } from "./keys.js";
import type { ActiveRunScriptRunner } from "./scriptRunner.js";
import { SNAPSHOT_STATE_LOST_LUA, SNAPSHOT_TRANSITION_LUA, WRITE_FRAME_LUA } from "./scripts.js";
import type { StagedActiveRunEntry } from "./snapshotState.js";

const COMMIT_WRITE_SCRIPT = "activeRunCommitWriteIndexedState";

// ARGV: run id, organisation id, then `{ entries }` as JSON, decoded as `finalizeSnapshotUnit`
// decodes its staged list. Each refusal returns before any write, in the snapshot store's order:
// the duplicate (a retried write that already applied) before the head check. A run whose snapshot
// state is partly gone is refused after the duplicate, so a write never rebuilds a lost history.
const COMMIT_WRITE_LUA = `
${WRITE_FRAME_LUA}
${SNAPSHOT_STATE_LOST_LUA}
${SNAPSHOT_TRANSITION_LUA}
local runId, organizationId = ARGV[1], ARGV[2]
local entries = cjson.decode(ARGV[3]).entries
if redis.call('EXISTS', recordKey) == 0 then return { 'notHeld' } end
if redis.call('HGET', recordKey, 'organizationId') ~= organizationId then return { 'orgMismatch' } end
local first = entries[1]
if redis.call('HEXISTS', eKey, first.id .. '#s') == 1 then return { 'duplicate' } end
if snapshotStateLost() then return { 'stateLost' } end
if first.expectedCur ~= nil and not headMatches(first.expectedCur) then
  return { 'forked', redis.call('GET', curKey) or '' }
end
removeRunLifetimes()
for i = 1, #entries do
  local e = entries[i]
  applyTransitionEntry(e.id, e.raw, e.valid, e.isTerminal, e.cycleMode, e.cycleSeqIn, e.orderJson, e.records, e.orderCount, e.distinctJson)
end
return { 'committed', commitRunChange(runId, false) }
`;

export type ActiveRunWrite = {
  runId: string;
  /** The store operation, for messages. */
  operation: string;
  organizationId: string;
  entries: Array<StagedActiveRunEntry & { expectedCur?: string }>;
};

type ActiveRunWriteResult =
  | { outcome: "committed"; changeSequence: string }
  | { outcome: "duplicate" }
  | { outcome: "notHeld" }
  | { outcome: "orgMismatch" }
  | { outcome: "stateLost" }
  | { outcome: "forked"; actualCur: string };

/**
 * Defines the script `activeRunCommitWriteIndexedState`. Every module factory that writes through
 * `writeActiveRun` calls it when it is called; defining it twice replaces it with the same script.
 */
export function defineActiveRunWrite(runner: ActiveRunScriptRunner): void {
  runner.define(COMMIT_WRITE_SCRIPT, COMMIT_WRITE_LUA);
}

/**
 * Commits the write's entries in one script, or answers why the run refused it, having written
 * nothing. A later entry guarded on a head other than the entry before it is refused here, as the
 * snapshot store's prepare checks the chain, and nothing is sent.
 */
export async function writeActiveRun(
  context: ActiveRunStoreContext,
  write: ActiveRunWrite
): Promise<ActiveRunWriteResult> {
  for (let i = 1; i < write.entries.length; i++) {
    const guard = write.entries[i].expectedCur;
    if (guard !== undefined && guard !== write.entries[i - 1].id) {
      throw new Error("snapshot prepare rejected: forkGuard");
    }
  }
  const reply = (await context.runner.write(
    write.runId,
    COMMIT_WRITE_SCRIPT,
    activeRunWriteKeys(write.runId),
    [write.runId, write.organizationId, JSON.stringify({ entries: write.entries })]
  )) as string[];
  switch (reply[0]) {
    case "committed":
      return { outcome: "committed", changeSequence: reply[1] };
    case "duplicate":
      return { outcome: "duplicate" };
    case "notHeld":
      return { outcome: "notHeld" };
    case "orgMismatch":
      return { outcome: "orgMismatch" };
    case "stateLost":
      return { outcome: "stateLost" };
    case "forked":
      return { outcome: "forked", actualCur: reply[1] ?? "" };
    default:
      throw new Error(`${write.operation}: unexpected reply from ${COMMIT_WRITE_SCRIPT}`);
  }
}
