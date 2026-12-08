/**
 * The active run record: the run-ops run row as a MemoryDB hash, one field per column, named as
 * Prisma names the column (`workerQueue`, not `masterQueue`).
 *
 * Values: a string column holds the string itself; an Int column `String(Math.trunc(n))`, and no
 * field for a non-finite number; a Float column `String(Number(n.toPrecision(16)))`; both are the
 * values the run-ops write keeps and reads back; a Boolean
 * column `"1"` or `"0"`; a DateTime column the milliseconds since the epoch as decimal digits, so a
 * script can compare times; a String[] column `JSON.stringify(value)`; a Json column
 * `JSON.stringify(value)` with each number, at any depth, as the run-ops write stores it: an integer
 * whose JSON text fits a signed 64-bit integer is kept as its JSON text gives it, and every other
 * finite number is rounded to 16 significant digits, as a Float (`0.30000000000000004` is stored as
 * `0.3`); a string that looks like a number is kept as it is. A `null` value is no
 * field: absent on create, removed with HDEL on a later write. An `undefined` value leaves the
 * column as it is, as Prisma treats `undefined` in `data`: it is in neither `set` nor `unset`. A
 * Json column given `Prisma.DbNull` or `Prisma.JsonNull` is also no field (both read back as `null`,
 * as Prisma reads them).
 */
import { Prisma, type TaskRun } from "@trigger.dev/database";
import type { CreateRunData } from "../types.js";
import { ActiveRunRecordValueError, ActiveRunStoreUnsupportedError } from "./errors.js";

type ActiveRunColumnKind =
  | "string"
  | "int"
  | "float"
  | "boolean"
  | "dateTime"
  | "json"
  | "stringList";

/** Every column of the run-ops `TaskRun` model, with its kind. */
export const ACTIVE_RUN_COLUMNS: { readonly [K in keyof TaskRun]-?: ActiveRunColumnKind } = {
  id: "string",
  number: "int",
  friendlyId: "string",
  engine: "string",
  status: "string",
  statusReason: "string",
  idempotencyKey: "string",
  idempotencyKeyExpiresAt: "dateTime",
  idempotencyKeyOptions: "json",
  debounce: "json",
  taskIdentifier: "string",
  isTest: "boolean",
  payload: "string",
  payloadType: "string",
  context: "json",
  traceContext: "json",
  traceId: "string",
  spanId: "string",
  runtimeEnvironmentId: "string",
  environmentType: "string",
  projectId: "string",
  organizationId: "string",
  queue: "string",
  lockedQueueId: "string",
  workerQueue: "string",
  region: "string",
  secondaryMasterQueue: "string",
  attemptNumber: "int",
  createdAt: "dateTime",
  updatedAt: "dateTime",
  runTags: "stringList",
  taskVersion: "string",
  sdkVersion: "string",
  cliVersion: "string",
  startedAt: "dateTime",
  executedAt: "dateTime",
  completedAt: "dateTime",
  machinePreset: "string",
  usageDurationMs: "int",
  costInCents: "float",
  baseCostInCents: "float",
  lockedAt: "dateTime",
  lockedById: "string",
  lockedToVersionId: "string",
  priorityMs: "int",
  concurrencyKey: "string",
  gates: "json",
  delayUntil: "dateTime",
  queuedAt: "dateTime",
  ttl: "string",
  expiredAt: "dateTime",
  maxAttempts: "int",
  lockedRetryConfig: "json",
  oneTimeUseToken: "string",
  taskEventStore: "string",
  queueTimestamp: "dateTime",
  scheduleInstanceId: "string",
  scheduleId: "string",
  bulkActionGroupIds: "stringList",
  logsDeletedAt: "dateTime",
  replayedFromTaskRunFriendlyId: "string",
  rootTaskRunId: "string",
  parentTaskRunId: "string",
  parentTaskRunAttemptId: "string",
  batchId: "string",
  resumeParentOnCompletion: "boolean",
  depth: "int",
  parentSpanId: "string",
  runChainState: "json",
  seedMetadata: "string",
  seedMetadataType: "string",
  metadata: "string",
  metadataType: "string",
  metadataVersion: "int",
  annotations: "json",
  isWarmStart: "boolean",
  output: "string",
  outputType: "string",
  error: "json",
  planType: "string",
  maxDurationInSeconds: "int",
  realtimeStreamsVersion: "string",
  realtimeStreams: "stringList",
  streamBasinName: "string",
};

const COLUMN_NAMES = Object.keys(ACTIVE_RUN_COLUMNS) as Array<keyof TaskRun>;
const COLUMN_SET: ReadonlySet<string> = new Set(COLUMN_NAMES);

function columnKind(key: string): ActiveRunColumnKind | undefined {
  return COLUMN_SET.has(key) ? ACTIVE_RUN_COLUMNS[key as keyof TaskRun] : undefined;
}

const INT_MIN = -2_147_483_648;
const INT_MAX = 2_147_483_647;
// The run-ops write sends a non-finite Int as null, which these columns refuse.
const NON_NULLABLE_INT_COLUMNS: ReadonlySet<string> = new Set([
  "number",
  "usageDurationMs",
  "priorityMs",
  "depth",
  "metadataVersion",
]);
// Years 0 to 9999 (UTC): a Date whose ISO string has a four-digit year, as Prisma writes it.
const DATE_MIN_MS = new Date("0000-01-01T00:00:00.000Z").getTime();
const DATE_MAX_MS = new Date("9999-12-31T23:59:59.999Z").getTime();

function isPrismaJsonNull(value: unknown): boolean {
  return value === Prisma.DbNull || value === Prisma.JsonNull;
}

function hasUnpairedSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

// The reason a Json value cannot be held by a jsonb column, or undefined when it can.
function jsonRefusal(value: unknown): string | undefined {
  if (typeof value === "string") {
    if (value.includes("\u0000")) return "a string contains U+0000";
    if (hasUnpairedSurrogate(value)) return "a string contains an unpaired surrogate";
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const refusal = jsonRefusal(item);
      if (refusal) return refusal;
    }
    return undefined;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      const refusal = jsonRefusal(key) ?? jsonRefusal(item);
      if (refusal) return refusal;
    }
  }
  return undefined;
}

// The reason a string column cannot hold the text, or undefined when it can.
function textRefusal(value: string): string | undefined {
  if (value.includes("\u0000")) return "contains U+0000";
  if (hasUnpairedSurrogate(value)) return "contains an unpaired surrogate";
  return undefined;
}

// The run-ops write keeps an Int's integer part (toward zero) and a Float's 16 significant digits.
function storedInt(value: number): number {
  return Math.trunc(value);
}

function storedFloat(value: number): number {
  return Number(value.toPrecision(16));
}

// The bounds, exclusive, of the integers whose JSON text fits a signed 64-bit integer: -2^63 itself
// is written `-9223372036854776000`, which does not.
const INT64_BOUND = 2 ** 63;

// A `JSON.stringify` replacer: a Json number as the run-ops write stores it.
function storedJsonNumber(_key: string, value: unknown): unknown {
  if (typeof value !== "number" || !Number.isFinite(value)) return value;
  if (Number.isInteger(value) && Math.abs(value) < INT64_BOUND) return value;
  return storedFloat(value);
}

function valueRefusal(
  column: string,
  kind: ActiveRunColumnKind,
  value: unknown
): string | undefined {
  switch (kind) {
    case "int": {
      if (typeof value !== "number") return "not a number";
      if (!Number.isFinite(value)) {
        return NON_NULLABLE_INT_COLUMNS.has(column) ? "not a finite number" : undefined;
      }
      const stored = storedInt(value);
      return stored >= INT_MIN && stored <= INT_MAX
        ? undefined
        : "not an integer from -2147483648 to 2147483647";
    }
    case "float":
      return typeof value === "number" && Number.isFinite(storedFloat(value))
        ? undefined
        : "not a finite number at 16 significant digits";
    case "dateTime": {
      if (!(value instanceof Date) || Number.isNaN(value.getTime())) return "not a valid Date";
      const ms = value.getTime();
      return ms >= DATE_MIN_MS && ms <= DATE_MAX_MS ? undefined : "outside the years 0 to 9999";
    }
    case "string":
      return typeof value === "string" ? textRefusal(value) : undefined;
    case "stringList":
      for (const item of Array.isArray(value) ? value : []) {
        const refusal = textRefusal(String(item));
        if (refusal) return `an element ${refusal}`;
      }
      return undefined;
    case "json":
      return isPrismaJsonNull(value) ? undefined : jsonRefusal(value);
    default:
      return undefined;
  }
}

function encodeValue(kind: ActiveRunColumnKind, value: unknown): string {
  switch (kind) {
    case "string":
      return value as string;
    case "int":
      return String(storedInt(value as number));
    case "float":
      // 0.1 + 0.2 reads back as 0.3.
      return String(storedFloat(value as number));
    case "boolean":
      return value ? "1" : "0";
    case "dateTime":
      return String((value as Date).getTime());
    case "json":
      return JSON.stringify(value, storedJsonNumber);
    case "stringList":
      return JSON.stringify(value);
  }
}

function decodeValue(kind: ActiveRunColumnKind, field: string): unknown {
  switch (kind) {
    case "string":
      return field;
    case "int":
    case "float":
      return Number(field);
    case "boolean":
      return field === "1";
    case "dateTime":
      return new Date(Number(field));
    case "json":
    case "stringList":
      return JSON.parse(field);
  }
}

/**
 * The fields to HSET (a flat field-value list) and to HDEL for `values`. Throws
 * ActiveRunRecordValueError, before it encodes anything, for a value the run-ops column cannot hold.
 */
export function encodeActiveRunRecord(values: Partial<TaskRun>): {
  set: string[];
  unset: string[];
} {
  const entries = Object.entries(values);
  for (const [column, value] of entries) {
    const kind = columnKind(column);
    if (!kind) throw new ActiveRunRecordValueError(column, "not a column of the run record");
    if (value === undefined || value === null) continue;
    const refusal = valueRefusal(column, kind, value);
    if (refusal) throw new ActiveRunRecordValueError(column, refusal);
  }

  const set: string[] = [];
  const unset: string[] = [];
  for (const [column, value] of entries) {
    if (value === undefined) continue;
    const kind = columnKind(column)!;
    const noField =
      value === null ||
      (kind === "json" && isPrismaJsonNull(value)) ||
      (kind === "int" && !Number.isFinite(value));
    if (noField) {
      unset.push(column);
      continue;
    }
    set.push(column, encodeValue(kind, value));
  }
  return { set, unset };
}

/**
 * Every column of a record hash, or only `columns`: an absent field as `null`, dates as `Date`, JSON
 * parsed.
 */
export function decodeActiveRunRecord(
  hash: Record<string, string>,
  columns: ReadonlyArray<keyof TaskRun> = COLUMN_NAMES
): TaskRun {
  const row: Record<string, unknown> = {};
  for (const column of columns) {
    const field = hash[column];
    row[column] = field === undefined ? null : decodeValue(ACTIVE_RUN_COLUMNS[column], field);
  }
  return row as TaskRun;
}

// The run-ops schema's create defaults, and what the run-ops Postgres store returns for a column
// with no default that a create omits.
function createDefaults(now: Date): Partial<TaskRun> {
  return {
    number: 0,
    engine: "V1",
    status: "PENDING",
    isTest: false,
    payloadType: "application/json",
    workerQueue: "main",
    createdAt: now,
    usageDurationMs: 0,
    costInCents: 0,
    baseCostInCents: 0,
    priorityMs: 0,
    taskEventStore: "taskEvent",
    runTags: [],
    bulkActionGroupIds: [],
    resumeParentOnCompletion: false,
    depth: 0,
    seedMetadataType: "application/json",
    metadataType: "application/json",
    metadataVersion: 1,
    outputType: "application/json",
    realtimeStreamsVersion: "v1",
    realtimeStreams: [],
  };
}

/**
 * The whole record a create writes: `data`, the create defaults, `updatedAt` from `data` or else
 * now, `null` elsewhere.
 */
export function activeRunRecordFromCreate(
  data: CreateRunData & { updatedAt?: Date },
  now: Date
): TaskRun {
  for (const key of Object.keys(data)) {
    if (!columnKind(key)) throw new ActiveRunStoreUnsupportedError("createRun", key);
  }
  const row: Record<string, unknown> = {};
  for (const column of COLUMN_NAMES) row[column] = null;
  Object.assign(row, createDefaults(now));
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    row[key] = columnKind(key) === "json" && isPrismaJsonNull(value) ? null : value;
  }
  // As Prisma's `@updatedAt` on create: a supplied value is kept, otherwise now.
  row.updatedAt = data.updatedAt ?? now;
  return row as TaskRun;
}

// The relation this store answers itself: it holds no Postgres run waitpoint, as the run-ops store
// answers for a run whose run waitpoint the waitpoint store holds.
const ASSOCIATED_WAITPOINT = "associatedWaitpoint";

/**
 * The row as the run-ops Postgres store answers a projection: no projection gives every column;
 * `include` every column; `select` each requested column and `id`. `associatedWaitpoint` is `null`
 * whenever its key is present. A relation key in `hydrated` is answered with its value, which the
 * caller has already projected. Any other key throws ActiveRunStoreUnsupportedError.
 */
export function projectActiveRun(
  row: TaskRun,
  args: { select?: object; include?: object },
  operation: string,
  hydrated: Record<string, unknown> = {}
): Record<string, unknown> {
  const relation = (projection: "select" | "include", key: string): unknown => {
    if (Object.keys(hydrated).includes(key)) return hydrated[key];
    if (key === ASSOCIATED_WAITPOINT) return null;
    throw new ActiveRunStoreUnsupportedError(operation, `${projection}.${key}`);
  };

  if (args.select) {
    const result: Record<string, unknown> = { id: row.id };
    for (const [key, requested] of Object.entries(args.select)) {
      if (columnKind(key)) {
        if (requested) result[key] = row[key as keyof TaskRun];
        continue;
      }
      result[key] = relation("select", key);
    }
    return result;
  }

  const result: Record<string, unknown> = { ...row };
  if (args.include) {
    for (const key of Object.keys(args.include)) {
      result[key] = relation("include", key);
    }
  }
  return result;
}

// The DateTime string form Prisma accepts in a filter: RFC 3339.
const RFC_3339 = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

function fractionDigits(value: string): string {
  return /^\.(\d+)/.exec(value.slice(19))?.[1] ?? "";
}

/**
 * True for an RFC 3339 string with more than six fraction digits. Prisma's native engine truncates
 * the extra digits toward 2000-01-01 and its pg adapter lets Postgres round them, so no answer
 * agrees with both.
 */
function beyondMicroseconds(value: unknown): boolean {
  return typeof value === "string" && RFC_3339.test(value) && fractionDigits(value).length > 6;
}

/**
 * A DateTime filter value as a `Date`: a `Date`, or a valid RFC 3339 string as Prisma reads it.
 * Undefined when no stored value can equal it.
 */
function filterDate(value: unknown): Date | undefined {
  if (value instanceof Date) return value;
  if (typeof value !== "string" || !RFC_3339.test(value)) return undefined;
  // Prisma sends a string at microsecond precision and Postgres compares at microseconds, but the
  // column holds milliseconds: a non-zero fourth to sixth fraction digit names an instant no stored
  // value equals. A string with more digits is refused before it gets here.
  const fraction = fractionDigits(value);
  if (/[1-9]/.test(fraction.slice(3, 6))) return undefined;
  const day = value.slice(0, 10);
  // A calendar day that does not exist (2026-02-30) is refused by Prisma; Date would roll it over.
  const midnight = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) {
    return undefined;
  }
  const date = new Date(`${day}T${value.slice(11).toUpperCase()}`);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Equal as Postgres `jsonb` compares: object keys in any order, array elements in order. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => sameJson(item, b[index]))
    );
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  const rightKeys = new Set(Object.keys(right));
  return (
    keys.length === rightKeys.size &&
    keys.every((key) => rightKeys.has(key) && sameJson(left[key], right[key]))
  );
}

/** A value as JSON sends it: `undefined` members dropped, a nested Date as its string. */
function asSent(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function sameValue(kind: ActiveRunColumnKind, a: unknown, b: unknown): boolean {
  if (a === null || b === null) return a === b;
  if (kind === "dateTime") {
    const left = filterDate(a);
    const right = filterDate(b);
    return left !== undefined && right !== undefined && left.getTime() === right.getTime();
  }
  if (kind === "json" || kind === "stringList") return sameJson(asSent(a), asSent(b));
  return a === b;
}

const FILTER_OPERATORS: ReadonlySet<string> = new Set([
  "equals",
  "in",
  "lt",
  "lte",
  "gt",
  "gte",
  "not",
]);

function isOperatorObject(condition: unknown): condition is Record<string, unknown> {
  return (
    condition !== null &&
    typeof condition === "object" &&
    !(condition instanceof Date) &&
    !Array.isArray(condition)
  );
}

// A comparison operand as a number: a Date on a DateTime column, a number on an Int or Float
// column. Undefined for any other operand or column.
function comparableOperand(kind: ActiveRunColumnKind, operand: unknown): number | undefined {
  if (kind === "dateTime") {
    return operand instanceof Date && !Number.isNaN(operand.getTime())
      ? operand.getTime()
      : undefined;
  }
  if (kind === "int" || kind === "float") {
    return typeof operand === "number" && !Number.isNaN(operand) ? operand : undefined;
  }
  return undefined;
}

function comparableValue(value: unknown): number {
  return value instanceof Date ? value.getTime() : (value as number);
}

function compares(operator: string, value: number, operand: number): boolean {
  switch (operator) {
    case "lt":
      return value < operand;
    case "lte":
      return value <= operand;
    case "gt":
      return value > operand;
    default:
      return value >= operand;
  }
}

/**
 * True when every key of `where` matches the row, as Postgres answers it. A key is a column; its
 * condition is a value (equality, `null` included), `{ equals }`, `{ in }`, `{ lt }`, `{ lte }`,
 * `{ gt }` or `{ gte }` (on a DateTime column with a Date, or an Int or Float column with a
 * number; a `null` column matches none of them, as SQL compares NULL), or `{ not: null }` ("is not
 * null"). In a value, `{ equals }` or `{ in }`, a DateTime value may be an RFC 3339 string, as
 * Prisma accepts, and Json values compare as `jsonb` does (keys in any order). A condition that is
 * `undefined` matches, as Prisma ignores it. Any other key, operator or operand, or a DateTime
 * string with more than six fraction digits, throws ActiveRunStoreUnsupportedError, whatever the
 * row holds.
 */
export function matchesActiveRunWhere(
  row: TaskRun,
  where: Prisma.TaskRunWhereInput,
  operation: string
): boolean {
  return activeRunWhereMatcher(where, operation)(row);
}

// Whether a value is in an `in` list, as `sameValue` compares each element. A list on a String
// column is read once into a set, so a read of many rows does not scan it again per row.
function membership(kind: ActiveRunColumnKind, list: unknown[]): (value: unknown) => boolean {
  if (kind === "string") {
    const members = new Set(list);
    return (value) => members.has(value);
  }
  return (value) => list.some((item) => sameValue(kind, value, item));
}

/**
 * `matchesActiveRunWhere` for one `where` and many rows: the conditions are read and checked once,
 * when it is built, and the predicate answers each row as `matchesActiveRunWhere` would.
 */
export function activeRunWhereMatcher(
  where: Prisma.TaskRunWhereInput,
  operation: string
): (row: TaskRun) => boolean {
  const checks: Array<(row: TaskRun) => boolean> = [];
  for (const [key, condition] of Object.entries(where)) {
    const kind = columnKind(key);
    if (!kind) throw new ActiveRunStoreUnsupportedError(operation, `where.${key}`);
    if (condition === undefined) continue;
    const column = key as keyof TaskRun;
    const refuseBeyondMicroseconds = (operand: unknown) => {
      if (kind === "dateTime" && beyondMicroseconds(operand)) {
        throw new ActiveRunStoreUnsupportedError(operation, `where.${key}`);
      }
    };
    if (!isOperatorObject(condition)) {
      refuseBeyondMicroseconds(condition);
      checks.push((row) => sameValue(kind, row[column], condition));
      continue;
    }
    for (const [operator, operand] of Object.entries(condition)) {
      if (!FILTER_OPERATORS.has(operator)) {
        throw new ActiveRunStoreUnsupportedError(operation, `where.${key}`);
      }
      if (operand === undefined) continue;
      if (operator === "equals") {
        refuseBeyondMicroseconds(operand);
        checks.push((row) => sameValue(kind, row[column], operand));
      } else if (operator === "in") {
        if (!Array.isArray(operand)) {
          throw new ActiveRunStoreUnsupportedError(operation, `where.${key}`);
        }
        operand.forEach(refuseBeyondMicroseconds);
        const isMember = membership(kind, operand);
        checks.push((row) => row[column] !== null && isMember(row[column]));
      } else if (operator === "not") {
        // Only "is not null": Prisma's answer for `not` with a value on a null column is not copied.
        if (operand !== null) throw new ActiveRunStoreUnsupportedError(operation, `where.${key}`);
        checks.push((row) => row[column] !== null);
      } else {
        const bound = comparableOperand(kind, operand);
        if (bound === undefined) {
          throw new ActiveRunStoreUnsupportedError(operation, `where.${key}`);
        }
        checks.push((row) => {
          const value = row[column];
          return value !== null && compares(operator, comparableValue(value), bound);
        });
      }
    }
  }
  return (row) => checks.every((check) => check(row));
}

type OrderDirection = "asc" | "desc";
type ActiveRunOrderBy = Record<string, unknown> | Array<Record<string, unknown>>;

function isOrderableColumn(key: string): boolean {
  if (key === "id" || key === "friendlyId") return true;
  const kind = columnKind(key);
  return kind === "dateTime" || kind === "int" || kind === "float";
}

/**
 * The order of a read of several runs, as Postgres gives `orderBy`: each key in turn, dates by
 * time, numbers by value, `id` and `friendlyId` by UTF-16 code unit (their lower-case letters,
 * digits and `_` order so in Postgres too); `null` last ascending and first descending. `orderBy`
 * is one object or an array of them; a key that is not a DateTime, Int or Float column, `id` or
 * `friendlyId`, or a value other than `"asc"` or `"desc"`, throws ActiveRunStoreUnsupportedError
 * with the detail `orderBy.<key>`.
 */
export function compareActiveRunRows(
  orderBy: ActiveRunOrderBy
): (a: TaskRun, b: TaskRun) => number {
  const clauses = Array.isArray(orderBy) ? orderBy : [orderBy];
  const keys: Array<{ key: keyof TaskRun; direction: OrderDirection }> = [];
  for (const clause of clauses) {
    for (const [key, direction] of Object.entries(clause)) {
      if (!isOrderableColumn(key) || (direction !== "asc" && direction !== "desc")) {
        throw new ActiveRunStoreUnsupportedError("findRuns", `orderBy.${key}`);
      }
      keys.push({ key: key as keyof TaskRun, direction });
    }
  }
  return (a, b) => {
    for (const { key, direction } of keys) {
      const x = a[key];
      const y = b[key];
      if (x === null && y === null) continue;
      // Ascending, `null` sorts after every value; descending reverses it.
      let order: number;
      if (x === null) order = 1;
      else if (y === null) order = -1;
      else if (typeof x === "string" && typeof y === "string") order = x < y ? -1 : x > y ? 1 : 0;
      else order = comparableValue(x) - comparableValue(y);
      if (order !== 0) return direction === "asc" ? order : -order;
    }
    return 0;
  };
}

// The relations of a root run with no batch, each with the run's foreign key column (`undefined`
// for a list).
const ROOT_RELATIONS: ReadonlyArray<[string, keyof TaskRun | undefined]> = [
  ["parentTaskRun", "parentTaskRunId"],
  ["rootTaskRun", "rootTaskRunId"],
  ["batch", "batchId"],
  ["attempts", undefined],
];

/**
 * The columns `projectActiveRun` and `rootRelationAnswers` read for a `select`: `id`, each requested
 * column and the id column of each requested root relation.
 */
export function activeRunSelectColumns(select: object): Array<keyof TaskRun> {
  const columns = new Set<keyof TaskRun>(["id"]);
  for (const [key, requested] of Object.entries(select)) {
    if (requested && columnKind(key)) columns.add(key as keyof TaskRun);
  }
  for (const [relation, column] of ROOT_RELATIONS) {
    if (column !== undefined && (select as Record<string, unknown>)[relation]) columns.add(column);
  }
  return [...columns];
}

/**
 * The relations of a run this store answers itself, as the `hydrated` map of `projectActiveRun`:
 * an entry for each of `parentTaskRun`, `rootTaskRun`, `batch` and `attempts` that the projection
 * names with a truthy value. `parentTaskRun`, `rootTaskRun` and `batch` are `null` when their id
 * column is `null`; with the id set the key is left out, so `projectActiveRun` refuses it (the
 * reads and the cancel answer a parent and a root through `hydrateActiveRunRelations`). `attempts`
 * is `[]` for every run: the run-ops store holds no attempt row for a run of this store.
 * `childRuns` is answered by `hydrateActiveRunRelations` only, so any other write whose projection
 * names it is refused. A sub-projection does not change the answer. It sends no command.
 */
export function rootRelationAnswers(
  row: TaskRun,
  args: { select?: object; include?: object },
  operation: string
): Record<string, unknown> {
  const projection = (args.select ?? args.include) as Record<string, unknown> | undefined;
  const answers: Record<string, unknown> = {};
  if (!projection) return answers;
  for (const [relation, column] of ROOT_RELATIONS) {
    if (!projection[relation]) continue;
    if (column === undefined) answers[relation] = [];
    else if (row[column] === null) answers[relation] = null;
  }
  return answers;
}

/**
 * Throws ActiveRunStoreUnsupportedError for a key that `projectActiveRun`, given
 * `rootRelationAnswers`, refuses on any row: a key that is not a column, `associatedWaitpoint` or
 * a root relation named with a truthy value. A write that answers so calls it before it writes or
 * stages, so a refused projection leaves the run unchanged. `parentTaskRun`, `rootTaskRun` and
 * `batch` pass: they are refused only on a row with their id set, and a create with any of those
 * ids is refused. It sends no command.
 */
export function refuseUnansweredProjection(
  args: { select?: object; include?: object },
  operation: string
): void {
  const answered = (key: string, requested: unknown): boolean =>
    key === ASSOCIATED_WAITPOINT ||
    (Boolean(requested) && ROOT_RELATIONS.some(([relation]) => relation === key));
  if (args.select) {
    for (const [key, requested] of Object.entries(args.select)) {
      if (!columnKind(key) && !answered(key, requested)) {
        throw new ActiveRunStoreUnsupportedError(operation, `select.${key}`);
      }
    }
    return;
  }
  for (const [key, requested] of Object.entries(args.include ?? {})) {
    if (!answered(key, requested)) {
      throw new ActiveRunStoreUnsupportedError(operation, `include.${key}`);
    }
  }
}

/**
 * The columns a read reads from each record: with a `select`, those `projectActiveRun`,
 * `rootRelationAnswers` and the relations' reads use (`activeRunSelectColumns`), the columns
 * `where` names and the columns `orderBy` names; with no `select`, `undefined`, the whole record,
 * which is the answer.
 */
export function activeRunReadColumns(
  projection: { select?: object; include?: object },
  where: object,
  orderBy?: ActiveRunOrderBy
): Array<keyof TaskRun> | undefined {
  if (!projection.select) return undefined;
  const clauses = orderBy === undefined ? [] : Array.isArray(orderBy) ? orderBy : [orderBy];
  return [
    ...new Set([
      ...activeRunSelectColumns(projection.select),
      ...[...Object.keys(where), ...clauses.flatMap((clause) => Object.keys(clause))].filter(
        (key): key is keyof TaskRun => COLUMN_SET.has(key)
      ),
    ]),
  ];
}

/**
 * The part of a row a read of several runs keeps until it projects: with a `select`, the columns
 * `activeRunReadColumns` names for it and `orderBy`, so the projection and the order are those of
 * the whole row; with no `select`, the whole row, which is the answer.
 */
export function rowKeptForProjection(
  args: { select?: object; include?: object },
  orderBy: ActiveRunOrderBy | undefined
): (row: TaskRun) => TaskRun {
  const columns = activeRunReadColumns(args, {}, orderBy);
  if (!columns) return (row) => row;
  return (row) => {
    const kept: Partial<Record<keyof TaskRun, unknown>> = {};
    for (const column of columns) kept[column] = row[column];
    return kept as TaskRun;
  };
}
