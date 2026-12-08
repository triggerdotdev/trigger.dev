/**
 * The write primitive: one script in the run's slot that checks a run's write and commits its
 * record changes and snapshot entries, in the write frame, with the change for the ClickHouse feed.
 * Inside a transaction unit it stages the write instead, and the unit commits everything it staged
 * in one such script after its callback returns.
 */
import type { TaskRun } from "@trigger.dev/database";
import { SnapshotWriteUnavailableError } from "../taskRunExecutionSnapshotStore.js";
import { readTarget, type ActiveRunStoreContext } from "./context.js";
import { ActiveRunStoreUnsupportedError } from "./errors.js";
import { activeRunRecordKey, activeRunWriteKeys } from "./keys.js";
import { answerNotHeld } from "./notHeldAnswer.js";
import { decodeActiveRunRecord, encodeActiveRunRecord } from "./record.js";
import type { ActiveRunScriptRunner } from "./scriptRunner.js";
import { SNAPSHOT_STATE_LOST_LUA, SNAPSHOT_TRANSITION_LUA, WRITE_FRAME_LUA } from "./scripts.js";
import type { StagedActiveRunEntry } from "./snapshotState.js";

const COMMIT_WRITE_SCRIPT = "activeRunCommitWriteIndexedStateEveryEntryReturningForwardUpdatedAt";

// ARGV: run id, organisation id (`''` checks none), then `{ entries, set?, unset?, returning? }` as
// JSON, decoded as `finalizeSnapshotUnit` decodes its staged list. Each refusal returns before any
// write, in the snapshot store's order: the duplicate (a retried write that already applied: every
// entry stored) before the head check. Some entries stored and some not is neither a retry nor a new
// write, so it is refused. A write with entries to a run whose snapshot state is partly gone is
// refused after the duplicate, so a write never rebuilds a lost history. With `returning`, the reply
// ends with the record after the write, as `UPDATE ... RETURNING`: `'*'` every field, a list only
// the fields it names that are set. With `forwardUpdatedAt` (a unit's commit), a staged `updatedAt`
// at or before the stored one is written as the stored one plus 1 ms, so a writer that takes no run
// lock and committed while the unit was open never leaves `updatedAt` going backwards. `%.0f`,
// because `tostring` writes a 13-digit number in exponent form.
const COMMIT_WRITE_LUA = `
${WRITE_FRAME_LUA}
${SNAPSHOT_STATE_LOST_LUA}
${SNAPSHOT_TRANSITION_LUA}
local runId, organizationId = ARGV[1], ARGV[2]
local step = cjson.decode(ARGV[3])
local entries = step.entries or {}
local function returnedRecord()
  if step.returning == '*' then return redis.call('HGETALL', recordKey) end
  local columns, fields = step.returning, {}
  if #columns == 0 then return fields end
  local values = redis.call('HMGET', recordKey, unpack(columns))
  for i = 1, #columns do
    if values[i] then
      fields[#fields + 1] = columns[i]
      fields[#fields + 1] = values[i]
    end
  end
  return fields
end
if redis.call('EXISTS', recordKey) == 0 then return { 'notHeld' } end
if organizationId ~= '' and redis.call('HGET', recordKey, 'organizationId') ~= organizationId then
  return { 'orgMismatch' }
end
local stored = 0
for i = 1, #entries do
  if redis.call('HEXISTS', eKey, entries[i].id .. '#s') == 1 then stored = stored + 1 end
end
if stored > 0 then
  if stored < #entries then return { 'partlyApplied' } end
  if step.returning ~= nil then return { 'duplicate', returnedRecord() } end
  return { 'duplicate' }
end
local first = entries[1]
if first ~= nil and snapshotStateLost() then return { 'stateLost' } end
if first ~= nil and first.expectedCur ~= nil and not headMatches(first.expectedCur) then
  return { 'forked', redis.call('GET', curKey) or '' }
end
if step.forwardUpdatedAt == true and step.set ~= nil then
  local storedAt = tonumber(redis.call('HGET', recordKey, 'updatedAt') or '')
  for i = 1, #step.set - 1, 2 do
    if step.set[i] == 'updatedAt' and storedAt ~= nil and storedAt >= tonumber(step.set[i + 1]) then
      step.set[i + 1] = string.format('%.0f', storedAt + 1)
    end
  end
end
removeRunLifetimes()
if step.set ~= nil and #step.set > 0 then redis.call('HSET', recordKey, unpack(step.set)) end
if step.unset ~= nil and #step.unset > 0 then redis.call('HDEL', recordKey, unpack(step.unset)) end
for i = 1, #entries do
  local e = entries[i]
  applyTransitionEntry(e.id, e.raw, e.valid, e.isTerminal, e.cycleMode, e.cycleSeqIn, e.orderJson, e.records, e.orderCount, e.distinctJson)
end
local changeSequence = commitRunChange(runId, false)
if step.returning ~= nil then return { 'committed', changeSequence, returnedRecord() } end
return { 'committed', changeSequence }
`;

type ActiveRunWriteEntry = StagedActiveRunEntry & { expectedCur?: string };

/**
 * One write of a run. `record` holds the columns the write sets: `undefined` leaves a column, `null`
 * removes it.
 *
 * The `updatedAt` rule: a write with `record` sets `updatedAt` to the time of the call when
 * `record.updatedAt` is `undefined`, and keeps the value it is given otherwise, as Prisma keeps an
 * explicit `updatedAt`. A write without `record` leaves `updatedAt`. A unit's commit writes the
 * stored `updatedAt` plus 1 ms instead when the one it staged is not later than the stored one.
 *
 * `returning` names the columns a write with `record` reads back after it commits, for its caller's
 * answer: absent, every column (`UPDATE ... RETURNING *`); `[]`, none. The result's `row` then holds
 * only those columns.
 */
export type ActiveRunWrite = {
  runId: string;
  /** The store operation, for messages. */
  operation: string;
  /**
   * Absent: the script checks no organisation. Empty: refused as a mismatch before anything is sent
   * or staged, since the script reads `''` as no check and a held run always has an organisation.
   */
  organizationId?: string;
  entries?: ActiveRunWriteEntry[];
  record?: Partial<TaskRun>;
  returning?: ReadonlyArray<keyof TaskRun>;
};

/**
 * A transaction unit's staged writes, for one run. `record` maps a column to its encoded value,
 * `null` for a removal; a later write replaces an earlier one, so the unit commits the same final
 * row as the counterpart's sequential updates. `organizationId` is the first one a write named.
 */
export type ActiveRunUnit = {
  runId: string;
  organizationId?: string;
  record: Map<string, string | null>;
  recordChanged: boolean;
  entries: ActiveRunWriteEntry[];
  closed: boolean;
};

/**
 * `row` is present exactly when the write has `record`; a committed or duplicate write's row holds
 * the columns its `returning` names, every column without it.
 */
type ActiveRunWriteResult =
  | { outcome: "committed"; changeSequence: string; row?: TaskRun }
  | { outcome: "duplicate"; row?: TaskRun }
  | { outcome: "staged"; row?: TaskRun }
  | { outcome: "notHeld" }
  | { outcome: "orgMismatch" }
  | { outcome: "stateLost" }
  | { outcome: "forked"; actualCur: string };

type RecordChanges = { set: string[]; unset: string[]; forwardUpdatedAt?: true };

// The step fields of the commit script beyond the record changes.
type StepFields = { returning?: "*" | string[] };

/**
 * Defines the script `activeRunCommitWriteIndexedStateEveryEntryReturningForwardUpdatedAt`. Every
 * module factory that writes through `writeActiveRun` calls it when it is called; defining it twice
 * does nothing.
 */
export function defineActiveRunWrite(runner: ActiveRunScriptRunner): void {
  runner.define(COMMIT_WRITE_SCRIPT, COMMIT_WRITE_LUA);
}

// Throws ActiveRunRecordValueError, before anything is sent or staged, for a value the column cannot
// hold.
function encodedChanges(record: Partial<TaskRun>): RecordChanges {
  return encodeActiveRunRecord({
    ...record,
    updatedAt: record.updatedAt === undefined ? new Date() : record.updatedAt,
  });
}

function rowFromReply(fields: string[], returning: StepFields["returning"]): TaskRun {
  const hash: Record<string, string> = {};
  for (let i = 0; i + 1 < fields.length; i += 2) hash[fields[i]] = fields[i + 1];
  return decodeActiveRunRecord(
    hash,
    returning === "*" || returning === undefined ? undefined : (returning as Array<keyof TaskRun>)
  );
}

function changeList(changes: RecordChanges): Array<[string, string | null]> {
  const list: Array<[string, string | null]> = [];
  for (let i = 0; i + 1 < changes.set.length; i += 2) {
    list.push([changes.set[i], changes.set[i + 1]]);
  }
  for (const column of changes.unset) list.push([column, null]);
  return list;
}

function applyChanges(
  hash: Record<string, string>,
  changes: Iterable<[string, string | null]>
): Record<string, string> {
  for (const [column, value] of changes) {
    if (value === null) delete hash[column];
    else hash[column] = value;
  }
  return hash;
}

// A later entry guarded on a head other than the entry before it is refused here, as the snapshot
// store's prepare checks the chain, and nothing is sent. Entries of which the run already stores
// some but not all are refused by the script, having written nothing, and throw here.
async function commitActiveRunWrite(
  context: ActiveRunStoreContext,
  write: { runId: string; operation: string; organizationId?: string },
  entries: ActiveRunWriteEntry[],
  changes: RecordChanges | undefined,
  step: StepFields = {}
): Promise<ActiveRunWriteResult> {
  for (let i = 1; i < entries.length; i++) {
    const guard = entries[i].expectedCur;
    if (guard !== undefined && guard !== entries[i - 1].id) {
      throw new Error("snapshot prepare rejected: forkGuard");
    }
  }
  const reply = (await context.runner.write(
    write.runId,
    COMMIT_WRITE_SCRIPT,
    activeRunWriteKeys(write.runId),
    [write.runId, write.organizationId ?? "", JSON.stringify({ entries, ...changes, ...step })]
  )) as unknown[];
  const row = changes
    ? { row: rowFromReply(reply[reply.length - 1] as string[], step.returning) }
    : {};
  switch (reply[0]) {
    case "committed":
      return { outcome: "committed", changeSequence: reply[1] as string, ...row };
    case "duplicate":
      return { outcome: "duplicate", ...row };
    case "notHeld":
      return { outcome: "notHeld" };
    case "orgMismatch":
      return { outcome: "orgMismatch" };
    case "stateLost":
      return { outcome: "stateLost" };
    case "forked":
      return { outcome: "forked", actualCur: (reply[1] as string | undefined) ?? "" };
    case "partlyApplied":
      throw new Error("snapshot prepare rejected: partlyApplied");
    default:
      throw new Error(`${write.operation}: unexpected reply from ${COMMIT_WRITE_SCRIPT}`);
  }
}

/**
 * The record a read of the run sees. Outside a unit: one read on the connection `readTarget`
 * chooses for `client`. Inside a unit: one read on the primary, whatever `client` is, with the
 * unit's staged record changes applied when it is the unit's run, the record is held and the unit
 * is still open. A closed unit's store reads the committed record: its staged changes are either
 * committed or discarded. The read is an HGETALL of the whole record, or with `columns` (which name
 * `id`) one HMGET of those columns with each absent field left out, so a record not held is `{}`
 * either way; staged changes then apply to those columns only.
 */
export async function readActiveRunRecord(
  context: ActiveRunStoreContext,
  runId: string,
  operation: string,
  client: unknown,
  columns?: ReadonlyArray<keyof TaskRun>
): Promise<{ hash: Record<string, string>; readFrom: "primary" | "replica" }> {
  const unit = context.unit;
  const { redis, readFrom } = unit
    ? { redis: context.client, readFrom: "primary" as const }
    : readTarget(context, client);
  const key = activeRunRecordKey(runId);
  const hash = await context.runner.read(runId, operation, async () => {
    if (!columns) return redis.hgetall(key);
    const values = await redis.hmget(key, ...columns);
    const fields: Record<string, string> = {};
    columns.forEach((column, i) => {
      const value = values[i];
      if (value !== null && value !== undefined) fields[column] = value;
    });
    return fields;
  });
  if (unit && !unit.closed && runId === unit.runId && Object.keys(hash).length > 0) {
    const read: ReadonlySet<string> | undefined = columns && new Set(columns);
    applyChanges(
      hash,
      [...unit.record].filter(([column]) => !read || read.has(column))
    );
  }
  return { hash, readFrom };
}

// Inside a unit. Each refusal stages nothing and sends no command.
async function stageActiveRunWrite(
  context: ActiveRunStoreContext,
  unit: ActiveRunUnit,
  write: ActiveRunWrite
): Promise<ActiveRunWriteResult> {
  if (unit.closed) {
    throw new ActiveRunStoreUnsupportedError(write.operation, "transaction unit closed");
  }
  if (write.runId !== unit.runId) {
    throw new ActiveRunStoreUnsupportedError(
      write.operation,
      "another run inside a transaction unit"
    );
  }
  if (
    write.organizationId === "" ||
    (write.organizationId !== undefined &&
      unit.organizationId !== undefined &&
      write.organizationId !== unit.organizationId)
  ) {
    return { outcome: "orgMismatch" };
  }
  let row: TaskRun | undefined;
  if (write.record) {
    const changes = changeList(encodedChanges(write.record));
    const { hash } = await readActiveRunRecord(context, write.runId, write.operation, undefined);
    if (Object.keys(hash).length === 0) return { outcome: "notHeld" };
    row = decodeActiveRunRecord(applyChanges(hash, changes));
    for (const [column, value] of changes) unit.record.set(column, value);
    unit.recordChanged = true;
  }
  unit.entries.push(...(write.entries ?? []));
  if (unit.organizationId === undefined) unit.organizationId = write.organizationId;
  return { outcome: "staged", ...(row && { row }) };
}

/**
 * Commits the write's record changes and entries in one script, or answers why the run refused it,
 * having written nothing. Inside a transaction unit (`context.unit`) it stages the write instead
 * and answers `staged`.
 */
export async function writeActiveRun(
  context: ActiveRunStoreContext,
  write: ActiveRunWrite
): Promise<ActiveRunWriteResult> {
  if (context.unit) return stageActiveRunWrite(context, context.unit, write);
  if (write.organizationId === "") return { outcome: "orgMismatch" };
  const step: StepFields = {};
  const changes = write.record ? encodedChanges(write.record) : undefined;
  if (changes) step.returning = write.returning ? [...write.returning] : "*";
  return commitActiveRunWrite(context, write, write.entries ?? [], changes, step);
}

/**
 * The row a write with `record` answers. A run not held throws as the counterpart's update does
 * (P2025); the tenant, lost-state and head refusals throw as the snapshot write does.
 */
export function writtenActiveRunRow(
  context: ActiveRunStoreContext,
  result: ActiveRunWriteResult,
  runId: string,
  operation: string
): TaskRun {
  switch (result.outcome) {
    case "notHeld":
      return answerNotHeld(context, {
        runIds: [runId],
        operation,
        readFrom: "primary",
        answer: null,
        throwsWhenMissing: true,
      }) as never;
    case "orgMismatch":
      throw new SnapshotWriteUnavailableError(runId, "snapshot organization mismatch");
    case "stateLost":
      throw new SnapshotWriteUnavailableError(runId, "snapshot state incomplete");
    case "forked":
      throw new Error("snapshot prepare rejected: forkGuard");
  }
  return result.row as TaskRun;
}

/**
 * Commits everything a unit staged in one script,
 * `activeRunCommitWriteIndexedStateEveryEntryReturningForwardUpdatedAt`: the unit's organisation, every
 * staged entry in order and the merged record changes. The reply carries no record: the unit's
 * writes answered when they were staged. The staged `updatedAt` was stamped when the write staged,
 * and a writer without the run lock may have committed a later one since, so the commit keeps
 * `updatedAt` moving forward.
 */
export function commitActiveRunUnit(
  context: ActiveRunStoreContext,
  unit: ActiveRunUnit
): Promise<ActiveRunWriteResult> {
  let changes: RecordChanges | undefined;
  if (unit.recordChanged) {
    changes = { set: [], unset: [] };
    for (const [column, value] of unit.record) {
      if (value === null) changes.unset.push(column);
      else changes.set.push(column, value);
    }
    if (typeof unit.record.get("updatedAt") === "string") changes.forwardUpdatedAt = true;
  }
  const write = {
    runId: unit.runId,
    operation: "runInTransaction",
    organizationId: unit.organizationId,
  };
  return commitActiveRunWrite(context, write, unit.entries, changes, changes && { returning: [] });
}
