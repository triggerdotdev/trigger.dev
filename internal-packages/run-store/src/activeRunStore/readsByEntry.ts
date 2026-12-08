import type { Prisma, TaskRun } from "@trigger.dev/database";
import { readTarget, type ActiveRunStoreContext } from "./context.js";
import { deleteRunEntries, ENTRY_PAGE_SIZE } from "./entries.js";
import { ActiveRunStoreUnsupportedError } from "./errors.js";
import {
  activeRunBatchMembersEntryKey,
  activeRunChildrenEntryKey,
  activeRunParentSpanEntryKey,
  activeRunRecordKey,
  activeRunSpanEntryKey,
} from "./keys.js";
import { hydrateActiveRunRelations } from "./parentAndChild.js";
import {
  ACTIVE_RUN_COLUMNS,
  activeRunReadColumns,
  compareActiveRunRows,
  decodeActiveRunRecord,
  matchesActiveRunWhere,
  projectActiveRun,
} from "./record.js";

type Projection = { select?: Prisma.TaskRunSelect; include?: Prisma.TaskRunInclude };

type FindRunsArgs = Projection & {
  where: Prisma.TaskRunWhereInput;
  orderBy?: Prisma.TaskRunOrderByWithRelationInput | Prisma.TaskRunOrderByWithRelationInput[];
  take?: number;
  skip?: number;
};

type ReadTarget = ReturnType<typeof readTarget>;

// A row with every column `null`. `matchesActiveRunWhere` refuses a key, operator or operand by its
// shape alone, never by the row's values, so asking it about this row validates a predicate before
// any command is sent.
const NULL_ROW = Object.fromEntries(
  Object.keys(ACTIVE_RUN_COLUMNS).map((column) => [column, null])
) as unknown as TaskRun;

function validateWhere(where: Prisma.TaskRunWhereInput, operation: string): void {
  matchesActiveRunWhere(NULL_ROW, where, operation);
}

/**
 * A run's record on `target`: the whole hash, or with `columns` (which name `id`) one HMGET of
 * those columns, each with no field left out, so a record not held is `{}` either way.
 */
export function readRecordOn(
  context: ActiveRunStoreContext,
  operation: string,
  target: ReadTarget,
  runId: string,
  columns: ReadonlyArray<keyof TaskRun> | undefined
): Promise<Record<string, string>> {
  const key = activeRunRecordKey(runId);
  return context.runner.read(
    runId,
    operation,
    async () => {
      if (!columns) return target.redis.hgetall(key);
      const values = await target.redis.hmget(key, ...columns);
      const fields: Record<string, string> = {};
      columns.forEach((column, i) => {
        const value = values[i];
        if (value !== null && value !== undefined) fields[column] = value;
      });
      return fields;
    },
    target.redis
  );
}

// A string, or `{ equals: string }`; undefined for any other condition.
function stringCondition(condition: unknown): string | undefined {
  if (typeof condition === "string") return condition;
  if (
    typeof condition === "object" &&
    condition !== null &&
    Object.keys(condition).length === 1 &&
    typeof (condition as { equals?: unknown }).equals === "string"
  ) {
    return (condition as { equals: string }).equals;
  }
  return undefined;
}

// A string, `{ equals: string }` or `{ in: string[] }`.
function namesValues(condition: unknown): boolean {
  if (stringCondition(condition) !== undefined) return true;
  if (typeof condition !== "object" || condition === null) return false;
  if (Object.keys(condition).length !== 1) return false;
  const list = (condition as { in?: unknown }).in;
  return Array.isArray(list) && list.every((value) => typeof value === "string");
}

/**
 * Whether the predicate names keyed runs, a group this store holds none of: keyed runs are served
 * by the idempotency keys project's look-up, not by this store, and `createRun` refuses their
 * columns. Once the residency gate is open, every keyed trigger's look-up (the idempotency key
 * concern's) asks this store too, and a refusal would fail it, so it is answered "none held".
 */
function namesUnheldGroup(where: Prisma.TaskRunWhereInput): boolean {
  return namesValues(where.idempotencyKey);
}

// Whether the predicate names children or batch members, so its keys are judged before its shape:
// only a parent run id, or a batch id with an environment, each one value, is read from an entry.
function namesSpawnedGroup(where: Prisma.TaskRunWhereInput): boolean {
  return namesValues(where.parentTaskRunId) || namesValues(where.batchId);
}

type SetEntry = { key: string; removeLate: (runId: string) => Promise<void> };

// The children entry of a `parentTaskRunId`, else the members entry of a `batchId` with a
// `runtimeEnvironmentId`, each a string or `{ equals }`; undefined for any other predicate.
function spawnedEntryOf(
  context: ActiveRunStoreContext,
  where: Prisma.TaskRunWhereInput
): SetEntry | undefined {
  const parentTaskRunId = stringCondition(where.parentTaskRunId);
  if (parentTaskRunId !== undefined) {
    return {
      key: activeRunChildrenEntryKey(parentTaskRunId),
      removeLate: (id) => deleteRunEntries(context, { id, parentTaskRunId }),
    };
  }
  const batchId = stringCondition(where.batchId);
  const environmentId = stringCondition(where.runtimeEnvironmentId);
  if (batchId === undefined || environmentId === undefined) return undefined;
  return {
    key: activeRunBatchMembersEntryKey(environmentId, batchId),
    removeLate: (id) =>
      deleteRunEntries(context, { id, runtimeEnvironmentId: environmentId, batchId }),
  };
}

// The rows projected, with the relatives the projection names read on `target`. An id-less read
// never answers "not held": a relative this store does not hold is `null` under both forms.
async function projectedRows(
  context: ActiveRunStoreContext,
  rows: TaskRun[],
  projection: Projection,
  operation: string,
  target: ReadTarget
) {
  const { hydrated } = await hydrateActiveRunRelations(
    context,
    rows,
    projection,
    operation,
    target
  );
  return rows.map((row, i) => projectActiveRun(row, projection, operation, hydrated[i]));
}

/**
 * Removes the entries of the runs whose record was absent on the side read, once the primary
 * confirms the record is absent there too. An absence read on a replica may be lag: the entry and
 * the record are in different slots, whose replicas lag apart, so removing on a stale read would
 * unlist a live run for good. A confirmation or a removal that fails is logged and its entry left
 * to a later read; the rest of the answer stands.
 */
async function removeLateEntries(
  context: ActiveRunStoreContext,
  operation: string,
  target: ReadTarget,
  runIds: string[],
  remove: (runId: string) => Promise<void>
): Promise<void> {
  if (runIds.length === 0) return;
  let late = runIds;
  if (target.readFrom === "replica") {
    const present = await Promise.all(
      runIds.map((runId) =>
        context.runner
          .read(runId, operation, () => context.client.exists(activeRunRecordKey(runId)))
          .catch((error: unknown) => {
            context.logger.warn("ActiveRunStore could not confirm a late entry", {
              runId,
              operation,
              error: error instanceof Error ? error.message : String(error),
            });
            // Unconfirmed, so kept, as for lag.
            return 1;
          })
      )
    );
    late = runIds.filter((_, i) => present[i] === 0);
  }
  await Promise.all(
    late.map((runId) =>
      remove(runId).catch((error: unknown) => {
        context.logger.warn("ActiveRunStore could not remove a late entry", {
          runId,
          operation,
          error: error instanceof Error ? error.message : String(error),
        });
      })
    )
  );
}

/**
 * The runs of a set entry, page by page (`SSCAN ... COUNT ENTRY_PAGE_SIZE`), each member confirmed
 * against its record on `target`: kept, in page order, when the record matches `where`; left out
 * and kept in the set when it does not; passed to `removeLate` (see `removeLateEntries`) when the
 * record is absent. Stops once `enough` rows are kept. With `columns` (see `activeRunReadColumns`),
 * each record is read and each row answered with only those columns. Its commands grow with the
 * entry's members, never with the runs stored.
 */
export async function readSetEntry(
  context: ActiveRunStoreContext,
  operation: string,
  target: ReadTarget,
  entryKey: string,
  where: Prisma.TaskRunWhereInput,
  removeLate: (runId: string) => Promise<void>,
  enough?: number,
  columns?: ReadonlyArray<keyof TaskRun>
): Promise<TaskRun[]> {
  const seen = new Set<string>();
  const rows: TaskRun[] = [];
  let cursor = "0";
  do {
    const [next, members] = await context.runner.read(
      entryKey,
      operation,
      () => target.redis.sscan(entryKey, cursor, "COUNT", ENTRY_PAGE_SIZE),
      target.redis
    );
    cursor = next;
    // SSCAN may return a member twice.
    const fresh: string[] = [];
    for (const runId of members) {
      if (seen.has(runId)) continue;
      seen.add(runId);
      fresh.push(runId);
    }
    const hashes = await Promise.all(
      fresh.map((runId) => readRecordOn(context, operation, target, runId, columns))
    );
    const absent: string[] = [];
    fresh.forEach((runId, i) => {
      if (Object.keys(hashes[i]).length === 0) {
        absent.push(runId);
        return;
      }
      const row = decodeActiveRunRecord(hashes[i], columns);
      if (matchesActiveRunWhere(row, where, operation)) rows.push(row);
    });
    await removeLateEntries(context, operation, target, absent, removeLate);
    if (enough !== undefined && rows.length >= enough) break;
  } while (cursor !== "0");
  return rows;
}

/**
 * A read of one run by a predicate that names neither its id nor its public id, each entry
 * confirmed against the record: by its span entry, when `spanId` and `runtimeEnvironmentId` are
 * each a string or `{ equals }`; else by its parent's children entry for a `parentTaskRunId`, or its
 * batch's members entry for a `batchId` with a `runtimeEnvironmentId`, each a string or `{ equals }`;
 * "none held" (`null`, no command) for keyed runs. Any other predicate is refused with no command,
 * and a key or condition the store cannot judge is refused before any command. An id-less read
 * answers `null`, never "not held", for the run and for its relatives.
 */
export async function findRunByEntry(
  context: ActiveRunStoreContext,
  operation: string,
  where: Prisma.TaskRunWhereInput,
  projection: Projection,
  target: ReadTarget
): Promise<Record<string, unknown> | null> {
  const spanId = stringCondition(where.spanId);
  const environmentId = stringCondition(where.runtimeEnvironmentId);
  const bySpan = spanId !== undefined && environmentId !== undefined;
  const noneHeld = namesUnheldGroup(where);
  if (!noneHeld && !bySpan && !namesSpawnedGroup(where)) {
    throw new ActiveRunStoreUnsupportedError(operation, "where");
  }
  validateWhere(where, operation);
  if (noneHeld) return null;

  let row: TaskRun | undefined;
  if (bySpan) {
    const entryKey = activeRunSpanEntryKey(environmentId, spanId);
    const runId = await context.runner.read(
      entryKey,
      operation,
      () => target.redis.get(entryKey),
      target.redis
    );
    if (runId === null) return null;
    const hash = await context.runner.read(
      runId,
      operation,
      () => target.redis.hgetall(activeRunRecordKey(runId)),
      target.redis
    );
    if (Object.keys(hash).length === 0) {
      await removeLateEntries(context, operation, target, [runId], (id) =>
        deleteRunEntries(context, { id, runtimeEnvironmentId: environmentId, spanId })
      );
      return null;
    }
    // An entry for a run that does not match is left out and kept.
    row = decodeActiveRunRecord(hash);
    if (!matchesActiveRunWhere(row, where, operation)) return null;
  } else {
    const entry = spawnedEntryOf(context, where);
    if (entry === undefined) throw new ActiveRunStoreUnsupportedError(operation, "where");
    [row] = await readSetEntry(
      context,
      operation,
      target,
      entry.key,
      where,
      entry.removeLate,
      1,
      activeRunReadColumns(projection, where)
    );
    if (row === undefined) return null;
  }
  const [projected] = await projectedRows(context, [row], projection, operation, target);
  return projected;
}

/**
 * A read of runs by a predicate that names neither an id nor a public id, from a set entry (see
 * `readSetEntry`): the parent span entry when `parentSpanId` is a string or `{ equals }`; else the
 * children entry of a `parentTaskRunId`, or the members entry of a `batchId` with a
 * `runtimeEnvironmentId`, each a string or `{ equals }`; "none held" (`[]`, no command) for keyed
 * runs. Any other predicate is refused with no command, and a key, condition or order the store
 * cannot judge is refused before any command. A relative not held is answered `null`.
 */
export async function findRunsByEntry(
  context: ActiveRunStoreContext,
  args: FindRunsArgs,
  client: unknown
): Promise<Array<Record<string, unknown>>> {
  const operation = "findRuns";
  const { where } = args;
  const parentSpanId = stringCondition(where.parentSpanId);
  const noneHeld = namesUnheldGroup(where);
  if (!noneHeld && parentSpanId === undefined && !namesSpawnedGroup(where)) {
    throw new ActiveRunStoreUnsupportedError(operation, "where");
  }
  validateWhere(where, operation);
  if (noneHeld) return [];
  const order = args.orderBy === undefined ? undefined : compareActiveRunRows(args.orderBy);
  const entry: SetEntry | undefined =
    parentSpanId !== undefined
      ? {
          key: activeRunParentSpanEntryKey(parentSpanId),
          removeLate: (id) => deleteRunEntries(context, { id, parentSpanId }),
        }
      : spawnedEntryOf(context, where);
  if (entry === undefined) throw new ActiveRunStoreUnsupportedError(operation, "where");

  const target = readTarget(context, client);
  const skip = args.skip ?? 0;
  // Postgres gives no order without `orderBy`, so any rows that fill the page are a correct answer.
  const enough = order === undefined && args.take !== undefined ? skip + args.take : undefined;
  const rows = await readSetEntry(
    context,
    operation,
    target,
    entry.key,
    where,
    entry.removeLate,
    enough,
    activeRunReadColumns(args, where, args.orderBy)
  );

  if (order) rows.sort(order);
  const page = rows.slice(skip, args.take === undefined ? undefined : skip + args.take);
  const projection = { select: args.select, include: args.include };
  return projectedRows(context, page, projection, operation, target);
}
