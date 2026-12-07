import { Prisma, type TaskRun } from "@trigger.dev/database";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import { ActiveRunStoreUnsupportedError, refuseOperations } from "./errors.js";
import { activeRunRecordKey } from "./keys.js";
import { findRunByEntry, findRunsByEntry } from "./readsByEntry.js";
import {
  ACTIVE_RUN_COLUMNS,
  decodeActiveRunRecord,
  matchesActiveRunWhere,
  projectActiveRun,
} from "./record.js";

type Projection = { select?: Prisma.TaskRunSelect; include?: Prisma.TaskRunInclude };

const FRIENDLY_ID_PREFIX = "run_";

// The record's columns: any other key of a projection is a relation.
const COLUMNS: ReadonlySet<string> = new Set(Object.keys(ACTIVE_RUN_COLUMNS));

// As the run-ops Postgres store reads its arguments: an object with a `select` or `include` key is
// a projection, anything else a client. Every read goes to the one client.
function projectionOf(argsOrClient: unknown): Projection {
  const isProjection =
    typeof argsOrClient === "object" &&
    argsOrClient !== null &&
    ("select" in argsOrClient || "include" in argsOrClient);
  return isProjection ? (argsOrClient as Projection) : {};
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
// both to a record with every column null. A read the store refuses for a held run is then refused
// for a missing one too, as the run-ops Postgres store rejects it either way.
function assertServedRead(
  where: Prisma.TaskRunWhereInput,
  projection: Projection,
  operation: string
): void {
  const emptyRow = decodeActiveRunRecord({});
  matchesActiveRunWhere(emptyRow, where, operation);
  projectActiveRun(emptyRow, projection, operation);
}

// The columns a read needs: with a `select`, `id`, the selected columns and the columns `where`
// names, so the payload and output are not read unless selected; without one, `null`, as the answer
// is every column. `id` is always a field of a held record, so an all-nil reply is a run not held.
function columnsRead(
  where: Prisma.TaskRunWhereInput,
  projection: Projection
): Array<keyof TaskRun> | null {
  if (!projection.select) return null;
  const columns = new Set<keyof TaskRun>(["id"]);
  const add = (key: string) => {
    if (COLUMNS.has(key)) columns.add(key as keyof TaskRun);
  };
  for (const [key, requested] of Object.entries(projection.select)) if (requested) add(key);
  for (const key of Object.keys(where)) add(key);
  return [...columns];
}

function notFoundError(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError("No TaskRun found", {
    code: "P2025",
    clientVersion: Prisma.prismaVersion.client,
  });
}

export function readsByIdOperations(
  context: ActiveRunStoreContext
): Pick<
  RunStoreOperations,
  "findRun" | "findRunOrThrow" | "findRunOnPrimary" | "findRuns" | "findRunsByIds"
> {
  // One read of the record: HMGET of `columnsRead` with a `select`, else HGETALL. `null` for a
  // missing record or a predicate it does not match.
  async function readRun(
    operation: string,
    where: Prisma.TaskRunWhereInput,
    projection: Projection
  ): Promise<Record<string, unknown> | null> {
    const runId = runIdOf(where, operation);
    if (runId === undefined) return findRunByEntry(context, where, projection);
    assertServedRead(where, projection, operation);
    if (runId === null) return null;
    const key = activeRunRecordKey(runId);
    const columns = columnsRead(where, projection);
    const hash = await context.runner.read(runId, operation, async () => {
      if (!columns) return context.client.hgetall(key);
      const values = await context.client.hmget(key, ...columns);
      const fields: Record<string, string> = {};
      columns.forEach((column, i) => {
        const value = values[i];
        if (value !== null && value !== undefined) fields[column] = value;
      });
      return fields;
    });
    if (Object.keys(hash).length === 0) return null;
    const row: TaskRun = decodeActiveRunRecord(hash);
    if (!matchesActiveRunWhere(row, where, operation)) return null;
    return projectActiveRun(row, projection, operation);
  }

  const findRun = (where: Prisma.TaskRunWhereInput, argsOrClient?: unknown) =>
    readRun("findRun", where, projectionOf(argsOrClient));

  const findRunOrThrow = async (where: Prisma.TaskRunWhereInput, argsOrClient?: unknown) => {
    const run = await readRun("findRunOrThrow", where, projectionOf(argsOrClient));
    if (!run) throw notFoundError();
    return run;
  };

  const findRunOnPrimary = (where: Prisma.TaskRunWhereInput, args?: Projection) =>
    readRun("findRunOnPrimary", where, args ?? {});

  // An id set is not served yet; a predicate with no id goes to the reads by entry.
  const findRuns = (args: { where: Prisma.TaskRunWhereInput }) =>
    args.where.id !== undefined || args.where.friendlyId !== undefined
      ? Promise.reject(new ActiveRunStoreUnsupportedError("findRuns"))
      : findRunsByEntry(context, args);

  return {
    findRun: findRun as RunStoreOperations["findRun"],
    findRunOrThrow: findRunOrThrow as RunStoreOperations["findRunOrThrow"],
    findRunOnPrimary: findRunOnPrimary as RunStoreOperations["findRunOnPrimary"],
    findRuns: findRuns as RunStoreOperations["findRuns"],
    ...refuseOperations(["findRunsByIds"]),
  };
}
