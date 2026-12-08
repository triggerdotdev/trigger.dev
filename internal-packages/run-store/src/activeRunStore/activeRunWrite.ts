/**
 * The write primitive: one script in the run's slot that checks a run's write and commits its
 * record changes and snapshot entries, in the write frame, with the change for the ClickHouse feed.
 * Inside a transaction unit it stages the write instead, and the unit commits everything it staged
 * in one such script after its callback returns.
 */
import type { Prisma, TaskRun } from "@trigger.dev/database";
import { SnapshotWriteUnavailableError } from "../taskRunExecutionSnapshotStore.js";
import { readTarget, type ActiveRunStoreContext } from "./context.js";
import { ActiveRunRecordValueError, ActiveRunStoreUnsupportedError } from "./errors.js";
import { activeRunRecordKey, activeRunWriteKeys } from "./keys.js";
import { answerNotHeld } from "./notHeldAnswer.js";
import { notFoundError } from "./readsById.js";
import {
  ACTIVE_RUN_COLUMNS,
  decodeActiveRunRecord,
  encodeActiveRunRecord,
  projectActiveRun,
  refuseUnansweredProjection,
  rootRelationAnswers,
} from "./record.js";
import type { ActiveRunScriptRunner } from "./scriptRunner.js";
import { SNAPSHOT_STATE_LOST_LUA, SNAPSHOT_TRANSITION_LUA, WRITE_FRAME_LUA } from "./scripts.js";
import type { StagedActiveRunEntry } from "./snapshotState.js";

const COMMIT_WRITE_SCRIPT = "activeRunCommitWriteIndexedStateEveryEntryReturningForwardUpdatedAt";

// ARGV: run id, organisation id (`''` checks none), then `{ entries, set?, unset?, condition?,
// append?, increment?, returning? }` as JSON, decoded as `finalizeSnapshotUnit` decodes its staged
// list; every value is a string, so `cjson` encodes no number. Each refusal returns before any
// write, in the snapshot store's order: the duplicate (a retried write that already applied: every
// entry stored) before the condition (`{ set, unset }`: each `set` column must hold its value, each
// `unset` column must be absent), the condition before the head check, and the head check before
// the range check (an `increment` whose result is outside the Int range, as Postgres refuses the
// update). Some entries stored and some not is neither a retry nor a new write, so it is refused. A
// write with entries to a run whose snapshot state is partly gone is refused after the duplicate,
// so a write never rebuilds a lost history. After `set` and `unset`, each `append` (column, the
// elements' JSON text without brackets) is spliced into the stored list before its closing bracket,
// so no stored value is decoded or re-encoded (`cjson` would turn `[]` into `{}`), then each
// `increment` (column, amount). With `returning`, the reply ends with the record after the write,
// as `UPDATE ... RETURNING`: `'*'` every field, a list only the fields it names that are set.
// With `forwardUpdatedAt` (a unit's commit), a staged `updatedAt` at or before the stored one is
// written as the stored one plus 1 ms, so a writer that takes no run lock and committed while the
// unit was open never leaves `updatedAt` going backwards. `%.0f`, because `tostring` writes a
// 13-digit number in exponent form.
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
-- The value HINCRBY meets: the column after the step's set and unset.
local function valueBeforeIncrement(column)
  for i = 1, #(step.unset or {}) do
    if step.unset[i] == column then return nil end
  end
  for i = 1, #(step.set or {}), 2 do
    if step.set[i] == column then return step.set[i + 1] end
  end
  return redis.call('HGET', recordKey, column)
end
if redis.call('EXISTS', recordKey) == 0 then return { 'notHeld' } end
if organizationId ~= '' and redis.call('HGET', recordKey, 'organizationId') ~= organizationId then
  return { 'orgMismatch' }
end
local storedEntries = 0
for i = 1, #entries do
  if redis.call('HEXISTS', eKey, entries[i].id .. '#s') == 1 then storedEntries = storedEntries + 1 end
end
if storedEntries > 0 then
  if storedEntries < #entries then return { 'partlyApplied' } end
  if step.returning ~= nil then return { 'duplicate', returnedRecord() } end
  return { 'duplicate' }
end
local first = entries[1]
if first ~= nil and snapshotStateLost() then return { 'stateLost' } end
if step.condition ~= nil then
  local held, absent = step.condition.set, step.condition.unset
  for i = 1, #held, 2 do
    if redis.call('HGET', recordKey, held[i]) ~= held[i + 1] then return { 'conditionFailed' } end
  end
  for i = 1, #absent do
    if redis.call('HEXISTS', recordKey, absent[i]) == 1 then return { 'conditionFailed' } end
  end
end
if first ~= nil and first.expectedCur ~= nil and not headMatches(first.expectedCur) then
  return { 'forked', redis.call('GET', curKey) or '' }
end
local increments = step.increment or {}
for i = 1, #increments, 2 do
  local result = tonumber(valueBeforeIncrement(increments[i]) or '0') + tonumber(increments[i + 1])
  if result < -2147483648 or result > 2147483647 then return { 'outOfRange', increments[i] } end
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
local appended = step.append or {}
for i = 1, #appended, 2 do
  local column, text = appended[i], appended[i + 1]
  if text ~= '' then
    local stored = redis.call('HGET', recordKey, column)
    if not stored or stored == '[]' then
      redis.call('HSET', recordKey, column, '[' .. text .. ']')
    else
      redis.call('HSET', recordKey, column, string.sub(stored, 1, #stored - 1) .. ',' .. text .. ']')
    end
  end
end
for i = 1, #increments, 2 do redis.call('HINCRBY', recordKey, increments[i], increments[i + 1]) end
for i = 1, #entries do
  local e = entries[i]
  applyTransitionEntry(e.id, e.raw, e.valid, e.isTerminal, e.cycleMode, e.cycleSeqIn, e.orderJson, e.records, e.orderCount, e.distinctJson)
end
local changeSequence = commitRunChange(runId, false)
if step.returning ~= nil then return { 'committed', changeSequence, returnedRecord() } end
return { 'committed', changeSequence }
`;

type ActiveRunWriteEntry = StagedActiveRunEntry & { expectedCur?: string };

/** The list columns a write can append to, as Prisma's `{ push }`. */
type ActiveRunListColumn = "runTags" | "bulkActionGroupIds" | "realtimeStreams";

/**
 * One write of a run. `record` holds the columns the write sets: `undefined` leaves a column, `null`
 * removes it. `condition` holds the values the record must hold for the write to apply (`null`: the
 * column must be absent), as Prisma's extra `where` on an update by id; a Json or String[] column is
 * refused. `increment` adds an amount to an Int column, as Prisma's `{ increment }`. `append` adds
 * elements to the end of a list column, duplicates kept, as Prisma's `{ push }`. A column named in
 * two of `record`, `append` and `increment` ends with the later one's result, in that order.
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
  condition?: Partial<TaskRun>;
  increment?: Partial<Record<keyof TaskRun, number>>;
  append?: Partial<Record<ActiveRunListColumn, string[]>>;
  returning?: ReadonlyArray<keyof TaskRun>;
};

/**
 * A transaction unit's staged writes, for one run. `record` maps a column to its encoded value,
 * `null` for a removal; a later write replaces an earlier one, so the unit commits the same final
 * row as the counterpart's sequential updates. `condition` maps a column to the encoded value the
 * committed record must hold at commit (`null`: the column must be absent), for each condition a
 * write checked against the unit's view on a column the unit had not staged. `organizationId` is
 * the first one a write named.
 */
export type ActiveRunUnit = {
  runId: string;
  organizationId?: string;
  record: Map<string, string | null>;
  condition: Map<string, string | null>;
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
  | { outcome: "forked"; actualCur: string }
  | { outcome: "conditionFailed" }
  | { outcome: "outOfRange"; column: string };

type RecordChanges = { set: string[]; unset: string[]; forwardUpdatedAt?: true };

// The step fields of the commit script beyond the record changes, every value a string.
type StepFields = {
  condition?: RecordChanges;
  increment?: string[];
  append?: string[];
  returning?: "*" | string[];
};

const INT_MIN = -2_147_483_648;
const INT_MAX = 2_147_483_647;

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

// Throws, before anything is sent or staged, for a condition on a Json or String[] column
// (ActiveRunStoreUnsupportedError) or a value the column cannot hold (ActiveRunRecordValueError).
// Both the write outside a unit and the staging inside one call it.
function encodedCondition(write: ActiveRunWrite): RecordChanges | undefined {
  if (!write.condition) return undefined;
  for (const [column, value] of Object.entries(write.condition)) {
    const kind = ACTIVE_RUN_COLUMNS[column as keyof TaskRun];
    if (value !== undefined && (kind === "json" || kind === "stringList")) {
      throw new ActiveRunStoreUnsupportedError(write.operation, `condition.${column}`);
    }
  }
  return encodeActiveRunRecord(write.condition);
}

// Throws, before anything is sent or staged, for a step field this store cannot apply: a condition
// `encodedCondition` refuses, an increment of a column that is not Int or by an amount that is not
// an Int, an append to a column that is not a list, or a value the column cannot hold
// (ActiveRunRecordValueError).
function encodedStepFields(write: ActiveRunWrite): StepFields {
  const step: StepFields = {};
  const condition = encodedCondition(write);
  if (condition) step.condition = condition;
  if (write.increment) {
    step.increment = [];
    for (const [column, amount] of Object.entries(write.increment)) {
      if (amount === undefined) continue;
      if (ACTIVE_RUN_COLUMNS[column as keyof TaskRun] !== "int") {
        throw new ActiveRunRecordValueError(column, "an increment of a column that is not Int");
      }
      if (!Number.isInteger(amount) || amount < INT_MIN || amount > INT_MAX) {
        throw new ActiveRunRecordValueError(
          column,
          "an increment that is not an integer from -2147483648 to 2147483647"
        );
      }
      step.increment.push(column, String(amount));
    }
  }
  if (write.append) {
    step.append = [];
    for (const [column, elements] of Object.entries(write.append)) {
      if (elements === undefined) continue;
      if (ACTIVE_RUN_COLUMNS[column as keyof TaskRun] !== "stringList") {
        throw new ActiveRunRecordValueError(column, "an append to a column that is not a list");
      }
      const [, text] = encodeActiveRunRecord({ [column]: elements }).set;
      step.append.push(column, text.slice(1, -1));
    }
  }
  return step;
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
    case "conditionFailed":
      return { outcome: "conditionFailed" };
    case "outOfRange":
      return { outcome: "outOfRange", column: reply[1] as string };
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
  const hash = await context.runner.read(
    runId,
    operation,
    async () => {
      if (!columns) return redis.hgetall(key);
      const values = await redis.hmget(key, ...columns);
      const fields: Record<string, string> = {};
      columns.forEach((column, i) => {
        const value = values[i];
        if (value !== null && value !== undefined) fields[column] = value;
      });
      return fields;
    },
    redis
  );
  if (unit && !unit.closed && runId === unit.runId && Object.keys(hash).length > 0) {
    const read: ReadonlySet<string> | undefined = columns && new Set(columns);
    applyChanges(
      hash,
      [...unit.record].filter(([column]) => !read || read.has(column))
    );
  }
  return { hash, readFrom };
}

// The relations `rootRelationAnswers` answers only for a run whose id column is `null`.
const ROW_DEPENDENT_RELATIONS = ["parentTaskRun", "rootTaskRun", "batch"];

/**
 * Refuses, before a write that projects its row with `rootRelationAnswers`, a projection the write
 * cannot answer for the run, so a refused write changes nothing: `refuseUnansweredProjection`, with
 * no command, then, only when the projection names `parentTaskRun`, `rootTaskRun` or `batch`, the
 * run's record (`readActiveRunRecord` on the primary) projected as the write projects its row. The
 * writes that call it set none of those ids, so the record before answers as the row after. A run
 * not held is left to the write's answer.
 */
export async function refuseUnansweredWriteProjection(
  context: ActiveRunStoreContext,
  runId: string,
  args: { select?: Prisma.TaskRunSelect; include?: Prisma.TaskRunInclude },
  operation: string
): Promise<void> {
  refuseUnansweredProjection(args, operation);
  const projection = (args.select ?? args.include) as Record<string, unknown> | undefined;
  if (!projection || !ROW_DEPENDENT_RELATIONS.some((relation) => projection[relation])) return;
  const { hash } = await readActiveRunRecord(context, runId, operation, context.primaryReadClient);
  if (Object.keys(hash).length === 0) return;
  const row = decodeActiveRunRecord(hash);
  projectActiveRun(row, args, operation, rootRelationAnswers(row, args, operation));
}

// Inside a unit. Each refusal stages nothing and sends no command. A condition is checked against
// the unit's view (the committed record with the unit's staged changes); a failed one answers
// `conditionFailed` and stages nothing. A passing condition on a column the unit has not staged is
// kept in `unit.condition`, for the commit script to check again; one on a column the unit already
// staged is decided by the view alone.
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
  for (const field of ["append", "increment"] as const) {
    if (write[field] !== undefined) {
      throw new ActiveRunStoreUnsupportedError(
        write.operation,
        `${field} inside a transaction unit`
      );
    }
  }
  const condition = encodedCondition(write);
  if (
    write.organizationId === "" ||
    (write.organizationId !== undefined &&
      unit.organizationId !== undefined &&
      write.organizationId !== unit.organizationId)
  ) {
    return { outcome: "orgMismatch" };
  }
  let row: TaskRun | undefined;
  if (write.record || condition) {
    const changes = write.record ? changeList(encodedChanges(write.record)) : [];
    const { hash } = await readActiveRunRecord(context, write.runId, write.operation, undefined);
    if (Object.keys(hash).length === 0) return { outcome: "notHeld" };
    if (condition) {
      const held = changeList(condition);
      for (const [column, value] of held) {
        if ((hash[column] ?? null) !== value) return { outcome: "conditionFailed" };
      }
      for (const [column, value] of held) {
        if (!unit.record.has(column)) unit.condition.set(column, value);
      }
    }
    if (write.record) {
      row = decodeActiveRunRecord(applyChanges(hash, changes));
      for (const [column, value] of changes) unit.record.set(column, value);
      unit.recordChanged = true;
    }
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
  const step = encodedStepFields(write);
  const changes = write.record ? encodedChanges(write.record) : undefined;
  if (changes) step.returning = write.returning ? [...write.returning] : "*";
  return commitActiveRunWrite(context, write, write.entries ?? [], changes, step);
}

/**
 * The row a write with `record` answers. A run not held throws as the counterpart's update does
 * (P2025), and so does a failed `condition`, with the plain P2025 of an update whose `where` matches
 * no row; the tenant, lost-state and head refusals throw as the snapshot write does. An increment
 * past the Int range throws ActiveRunRecordValueError, having written nothing, as Postgres refuses
 * the update.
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
    case "conditionFailed":
      throw notFoundError();
    case "outOfRange":
      throw new ActiveRunRecordValueError(result.column, "an increment past the Int range");
  }
  return result.row as TaskRun;
}

/**
 * Commits everything a unit staged in one script,
 * `activeRunCommitWriteIndexedStateEveryEntryReturningForwardUpdatedAt`: the unit's organisation,
 * every staged entry in order, the merged record changes and the staged condition, which the
 * script checks against the committed record before it writes anything. The reply carries no
 * record: the unit's writes answered when they were staged. The staged `updatedAt` was stamped
 * when the write staged, and a writer without the run lock may have committed a later one since,
 * so the commit keeps `updatedAt` moving forward.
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
  const step: StepFields = changes ? { returning: [] } : {};
  if (unit.condition.size > 0) step.condition = { set: [], unset: [] };
  for (const [column, value] of unit.condition) {
    if (value === null) step.condition!.unset.push(column);
    else step.condition!.set.push(column, value);
  }
  const write = {
    runId: unit.runId,
    operation: "runInTransaction",
    organizationId: unit.organizationId,
  };
  return commitActiveRunWrite(context, write, unit.entries, changes, step);
}
