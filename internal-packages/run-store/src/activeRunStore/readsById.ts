import { boundedIn, Prisma, type TaskRun } from "@trigger.dev/database";
import { readTarget, type ActiveRunStoreContext, type RunStoreOperations } from "./context.js";
import { ActiveRunStoreUnsupportedError } from "./errors.js";
import { activeRunRecordKey } from "./keys.js";
import { answerNotHeld } from "./notHeldAnswer.js";
import { findRunByEntry, findRunsByEntry } from "./readsByEntry.js";
import {
  ACTIVE_RUN_COLUMNS,
  activeRunWhereMatcher,
  columnsKeptForProjection,
  compareActiveRunRows,
  decodeActiveRunRecord,
  matchesActiveRunWhere,
  projectActiveRun,
  rootRelationAnswers,
  rowKeptForProjection,
} from "./record.js";

type Projection = { select?: Prisma.TaskRunSelect; include?: Prisma.TaskRunInclude };

type FindRunsArgs = Projection & {
  where: Prisma.TaskRunWhereInput;
  orderBy?: Prisma.TaskRunOrderByWithRelationInput | Prisma.TaskRunOrderByWithRelationInput[];
  take?: number;
  skip?: number;
  cursor?: Prisma.TaskRunWhereUniqueInput;
};

const FRIENDLY_ID_PREFIX = "run_";

// The ids a set read sends at once: it holds at most this many records' replies at a time.
const SET_READ_ROUND = 100;

// The record's columns: any other key of a projection is a relation.
const COLUMNS: ReadonlySet<string> = new Set(Object.keys(ACTIVE_RUN_COLUMNS));

// As the run-ops Postgres store reads its arguments: an object with a `select` or `include` key is
// a projection, anything else a client.
function isProjection(argsOrClient: unknown): boolean {
  return (
    typeof argsOrClient === "object" &&
    argsOrClient !== null &&
    ("select" in argsOrClient || "include" in argsOrClient)
  );
}

function projectionOf(argsOrClient: unknown): Projection {
  return isProjection(argsOrClient) ? (argsOrClient as Projection) : {};
}

// The client of a read by id: the third argument after a projection, otherwise the second.
function clientOf(argsOrClient: unknown, client: unknown): unknown {
  return isProjection(argsOrClient) ? client : argsOrClient;
}

// A string, `{ equals: string }`, or undefined when the key is absent.
function idCondition(
  where: Prisma.TaskRunWhereInput,
  key: "id" | "friendlyId",
  operation: string
): string | undefined {
  const condition: unknown = where[key];
  if (condition === undefined) return undefined;
  if (typeof condition === "string") return condition;
  if (
    typeof condition === "object" &&
    condition !== null &&
    Object.keys(condition).length === 1 &&
    typeof (condition as { equals?: unknown }).equals === "string"
  ) {
    return (condition as { equals: string }).equals;
  }
  throw new ActiveRunStoreUnsupportedError(operation, `where.${key}`);
}

// The run id a predicate names: its id, or its public id with the prefix removed. `null` when the
// public id has no prefix (no run of this store has it); `undefined` when it names neither.
function runIdOf(where: Prisma.TaskRunWhereInput, operation: string): string | null | undefined {
  const id = idCondition(where, "id", operation);
  if (id !== undefined) return id;
  const friendlyId = idCondition(where, "friendlyId", operation);
  if (friendlyId === undefined) return undefined;
  return friendlyId.startsWith(FRIENDLY_ID_PREFIX)
    ? friendlyId.slice(FRIENDLY_ID_PREFIX.length)
    : null;
}

// Throws, before any command, for a predicate or projection this store does not serve, by applying
// both to a record with every column null, the projection with the relations the store answers
// itself. A read the store refuses for a held run is then refused for a missing one too, as the
// run-ops Postgres store rejects it either way.
function assertServedRead(
  where: Prisma.TaskRunWhereInput,
  projection: Projection,
  operation: string
): void {
  const emptyRow = decodeActiveRunRecord({});
  matchesActiveRunWhere(emptyRow, where, operation);
  projected(emptyRow, projection, operation);
}

// The columns a read needs: with a `select`, the columns `columnsKeptForProjection` names for the
// keys it requests (`id`, the selected columns and the id column of each relation answered from the
// record) and the columns `where` names, so the payload and output are not read unless selected;
// without one, `null`, as the answer is every column. `id` is always a field of a held record, so
// an all-nil reply is a run not held.
function columnsRead(
  where: Prisma.TaskRunWhereInput,
  projection: Projection
): Array<keyof TaskRun> | null {
  if (!projection.select) return null;
  const requested = Object.fromEntries(
    Object.entries(projection.select).filter(([, value]) => value)
  );
  const columns = new Set<keyof TaskRun>(
    columnsKeptForProjection({ select: requested }, undefined)
  );
  for (const key of Object.keys(where)) if (COLUMNS.has(key)) columns.add(key as keyof TaskRun);
  return [...columns];
}

function notFoundError(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError("No TaskRun found", {
    code: "P2025",
    clientVersion: Prisma.prismaVersion.client,
  });
}

// The ids a condition names when it is a string, `{ equals: string }` or `{ in: string[] }`.
function idList(condition: unknown): string[] | undefined {
  if (typeof condition === "string") return [condition];
  if (typeof condition !== "object" || condition === null) return undefined;
  if (Object.keys(condition).length !== 1) return undefined;
  const { equals, in: list } = condition as { equals?: unknown; in?: unknown };
  if (typeof equals === "string") return [equals];
  if (Array.isArray(list) && list.every((id) => typeof id === "string")) return list;
  return undefined;
}

// The run ids of an id-set read: `where.id`, otherwise `where.friendlyId` with each prefix removed
// (an element without it names no run of this store and is dropped). Undefined when neither key is
// in one of those forms.
function idSetOf(where: Prisma.TaskRunWhereInput): string[] | undefined {
  const ids = idList(where.id);
  if (ids) return ids;
  const friendlyIds = idList(where.friendlyId);
  if (!friendlyIds) return undefined;
  return friendlyIds
    .filter((id) => id.startsWith(FRIENDLY_ID_PREFIX))
    .map((id) => id.slice(FRIENDLY_ID_PREFIX.length));
}

function projected(row: TaskRun, projection: Projection, operation: string) {
  return projectActiveRun(
    row,
    projection,
    operation,
    rootRelationAnswers(row, projection, operation)
  );
}

export function readsByIdOperations(
  context: ActiveRunStoreContext
): Pick<
  RunStoreOperations,
  "findRun" | "findRunOrThrow" | "findRunOnPrimary" | "findRuns" | "findRunsByIds"
> {
  // One read of the record on the target's connection: HMGET of `columnsRead` with a `select`,
  // else HGETALL. `null` for a predicate the record does not match; a missing record answers as
  // `answerNotHeld` says.
  async function readRun(
    operation: string,
    where: Prisma.TaskRunWhereInput,
    projection: Projection,
    target: ReturnType<typeof readTarget>,
    throwsWhenMissing = false
  ): Promise<Record<string, unknown> | null> {
    const runId = runIdOf(where, operation);
    if (runId === undefined) return findRunByEntry(context, operation, where, projection, target);
    assertServedRead(where, projection, operation);
    if (runId === null) return null;
    const key = activeRunRecordKey(runId);
    const columns = columnsRead(where, projection);
    const hash = await context.runner.read(runId, operation, async () => {
      if (!columns) return target.redis.hgetall(key);
      const values = await target.redis.hmget(key, ...columns);
      const fields: Record<string, string> = {};
      columns.forEach((column, i) => {
        const value = values[i];
        if (value !== null && value !== undefined) fields[column] = value;
      });
      return fields;
    });
    if (Object.keys(hash).length === 0) {
      return answerNotHeld(context, {
        runIds: [runId],
        operation,
        readFrom: target.readFrom,
        answer: null,
        throwsWhenMissing,
      });
    }
    const row: TaskRun = decodeActiveRunRecord(hash);
    if (!matchesActiveRunWhere(row, where, operation)) return null;
    return projected(row, projection, operation);
  }

  const findRun = (where: Prisma.TaskRunWhereInput, argsOrClient?: unknown, client?: unknown) =>
    readRun(
      "findRun",
      where,
      projectionOf(argsOrClient),
      readTarget(context, clientOf(argsOrClient, client))
    );

  const findRunOrThrow = async (
    where: Prisma.TaskRunWhereInput,
    argsOrClient?: unknown,
    client?: unknown
  ) => {
    const run = await readRun(
      "findRunOrThrow",
      where,
      projectionOf(argsOrClient),
      readTarget(context, clientOf(argsOrClient, client)),
      true
    );
    if (!run) throw notFoundError();
    return run;
  };

  const findRunOnPrimary = (where: Prisma.TaskRunWhereInput, args?: Projection) =>
    readRun("findRunOnPrimary", where, args ?? {}, { redis: context.client, readFrom: "primary" });

  // One read per distinct id, sent in rounds of SET_READ_ROUND at once: with a `select`, an HMGET of
  // the columns the select, `where` and `orderBy` read; otherwise an HGETALL, as the whole row is
  // the answer. The held rows that match `where`, each cut to the columns its projection and order
  // read as its round is filtered, then ordered, paged and projected; and the ids with no record.
  async function readRunSet(args: FindRunsArgs, ids: string[], client: unknown) {
    const order = args.orderBy === undefined ? undefined : compareActiveRunRows(args.orderBy);
    const distinct = [...new Set(ids)];
    const target = readTarget(context, client);
    const projection = { select: args.select, include: args.include };
    const kept = rowKeptForProjection(projection, args.orderBy);
    const notHeld: string[] = [];
    const rows: TaskRun[] = [];
    // Built before any command, so a `where` this store refuses is refused whether or not a run of
    // the set is held, as one run's read refuses it; and read once for all rows. Every key of a
    // `where` it accepts is a column.
    const matches = activeRunWhereMatcher(args.where, "findRuns");
    const keptColumns = columnsKeptForProjection(projection, args.orderBy);
    const columns =
      keptColumns && ([...new Set([...keptColumns, ...Object.keys(args.where)])] as string[]);
    // The record's fields, or undefined when it is not held: an HGETALL with no field, or an HMGET
    // with every field absent (`id` is among them and every record has it).
    const readRecord = async (id: string): Promise<Record<string, string> | undefined> => {
      const key = activeRunRecordKey(id);
      if (!columns) {
        const hash = await context.runner.read(id, "findRuns", () => target.redis.hgetall(key));
        return Object.keys(hash).length === 0 ? undefined : hash;
      }
      const values = await context.runner.read(id, "findRuns", () =>
        target.redis.hmget(key, ...columns)
      );
      if (values.every((value) => value === null)) return undefined;
      const hash: Record<string, string> = {};
      columns.forEach((column, i) => {
        const value = values[i];
        if (value !== null) hash[column] = value;
      });
      return hash;
    };
    for (let start = 0; start < distinct.length; start += SET_READ_ROUND) {
      const round = distinct.slice(start, start + SET_READ_ROUND);
      const hashes = await Promise.all(round.map(readRecord));
      round.forEach((id, i) => {
        const hash = hashes[i];
        if (hash === undefined) {
          notHeld.push(id);
          return;
        }
        const row = decodeActiveRunRecord(hash);
        if (matches(row)) rows.push(kept(row));
      });
    }
    if (order) rows.sort(order);
    const skip = args.skip ?? 0;
    const page = rows.slice(skip, args.take === undefined ? undefined : skip + args.take);
    return {
      rows: page.map((row) => projected(row, projection, "findRuns")),
      notHeld,
      readFrom: target.readFrom,
    };
  }

  // An id set (`id` or `friendlyId`) is read by id; any other predicate goes to the reads by entry.
  // A negative `take` (Prisma reads it from the end) is refused, as a cursor is.
  const findRuns = async (args: FindRunsArgs, client?: unknown) => {
    if (args.cursor !== undefined) throw new ActiveRunStoreUnsupportedError("findRuns", "cursor");
    if (args.take !== undefined && args.take < 0) {
      throw new ActiveRunStoreUnsupportedError("findRuns", "take");
    }
    const ids = idSetOf(args.where);
    if (ids === undefined) return findRunsByEntry(context, args, client);
    const { rows, notHeld, readFrom } = await readRunSet(args, ids, client);
    return answerNotHeld(context, {
      runIds: notHeld,
      operation: "findRuns",
      readFrom,
      answer: rows,
      heldResult: rows,
    });
  };

  // As the run-ops Postgres store's: the client recovered from the second or third argument, `id`
  // forced into a `select` to key the map and removed again when the caller did not ask for it.
  const findRunsByIds = async (ids: string[], argsOrClient?: unknown, _client?: unknown) => {
    if (ids.length === 0) return new Map();
    const args = isProjection(argsOrClient) ? (argsOrClient as Projection) : undefined;
    const client = args === undefined ? (argsOrClient ?? _client) : _client;
    const projection = args?.select
      ? { select: { ...args.select, id: true } }
      : args?.include
        ? { include: args.include }
        : {};
    const { rows, notHeld, readFrom } = await readRunSet(
      { where: { id: { in: boundedIn(ids) } }, ...projection },
      ids,
      client
    );
    const byId = new Map<string, unknown>();
    const stripInjectedId = args?.select != null && !("id" in args.select);
    for (const row of rows) {
      const key = row.id as string;
      if (stripInjectedId) delete row.id;
      byId.set(key, row);
    }
    return answerNotHeld(context, {
      runIds: notHeld,
      operation: "findRunsByIds",
      readFrom,
      answer: byId,
      heldResult: byId,
    });
  };

  return {
    findRun: findRun as RunStoreOperations["findRun"],
    findRunOrThrow: findRunOrThrow as RunStoreOperations["findRunOrThrow"],
    findRunOnPrimary: findRunOnPrimary as RunStoreOperations["findRunOnPrimary"],
    findRuns: findRuns as RunStoreOperations["findRuns"],
    findRunsByIds: findRunsByIds as RunStoreOperations["findRunsByIds"],
  };
}
