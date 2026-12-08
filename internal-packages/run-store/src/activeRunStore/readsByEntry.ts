import type { Prisma, TaskRun } from "@trigger.dev/database";
import { readTarget, type ActiveRunStoreContext } from "./context.js";
import { deleteRunEntries, ENTRY_PAGE_SIZE } from "./entries.js";
import { ActiveRunStoreUnsupportedError } from "./errors.js";
import { activeRunParentSpanEntryKey, activeRunRecordKey, activeRunSpanEntryKey } from "./keys.js";
import {
  ACTIVE_RUN_COLUMNS,
  compareActiveRunRows,
  decodeActiveRunRecord,
  matchesActiveRunWhere,
  projectActiveRun,
  rootRelationAnswers,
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
 * Whether the predicate names runs of a group this store holds none of: a keyed run, a child or a
 * batch member. `createRun` refuses those columns and the trigger service refuses children and
 * batches of these runs, so no run of this store has any of them set. Once the residency gate is
 * open, every keyed trigger's look-up (the idempotency key concern's) and the batch completion's
 * member read of a Postgres-born batch (by `batchId` and environment) ask this store too, and a
 * refusal would fail them, so they are answered "none held".
 */
function namesUnheldGroup(where: Prisma.TaskRunWhereInput): boolean {
  return (
    namesValues(where.idempotencyKey) ||
    namesValues(where.parentTaskRunId) ||
    namesValues(where.batchId)
  );
}

function projected(row: TaskRun, projection: Projection, operation: string) {
  return projectActiveRun(
    row,
    projection,
    operation,
    rootRelationAnswers(row, projection, operation)
  );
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
 * A read of one run by a predicate that names neither its id nor its public id: by its span entry,
 * when `spanId` and `runtimeEnvironmentId` are each a string or `{ equals }`, confirmed against the
 * record; "none held" (`null`, no command) for a group this store holds none of. Any other
 * predicate is refused with no command, and a key or condition the store cannot judge is refused
 * before any command. An id-less read answers `null`, never "not held".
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
  const noneHeld = namesUnheldGroup(where);
  if (!noneHeld && (spanId === undefined || environmentId === undefined)) {
    throw new ActiveRunStoreUnsupportedError(operation, "where");
  }
  validateWhere(where, operation);
  if (noneHeld || spanId === undefined || environmentId === undefined) return null;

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
  const row = decodeActiveRunRecord(hash);
  if (!matchesActiveRunWhere(row, where, operation)) return null;
  return projected(row, projection, operation);
}

/**
 * A read of runs by a predicate that names neither an id nor a public id: by the parent span entry,
 * when `parentSpanId` is a string or `{ equals }`, page by page, each member confirmed against its
 * record; "none held" (`[]`, no command) for a group this store holds none of. Any other predicate
 * is refused with no command, and a key, condition or order the store cannot judge is refused
 * before any command. Its commands grow with the entry's members, never with the runs stored.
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
  if (!noneHeld && parentSpanId === undefined) {
    throw new ActiveRunStoreUnsupportedError(operation, "where");
  }
  validateWhere(where, operation);
  if (noneHeld || parentSpanId === undefined) return [];
  const order = args.orderBy === undefined ? undefined : compareActiveRunRows(args.orderBy);

  const target = readTarget(context, client);
  const entryKey = activeRunParentSpanEntryKey(parentSpanId);
  const skip = args.skip ?? 0;
  // Postgres gives no order without `orderBy`, so any rows that fill the page are a correct answer.
  const enough = order === undefined && args.take !== undefined ? skip + args.take : undefined;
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
      fresh.map((runId) =>
        context.runner.read(
          runId,
          operation,
          () => target.redis.hgetall(activeRunRecordKey(runId)),
          target.redis
        )
      )
    );
    const absent: string[] = [];
    fresh.forEach((runId, i) => {
      if (Object.keys(hashes[i]).length === 0) {
        absent.push(runId);
        return;
      }
      const row = decodeActiveRunRecord(hashes[i]);
      if (matchesActiveRunWhere(row, where, operation)) rows.push(row);
    });
    await removeLateEntries(context, operation, target, absent, (id) =>
      deleteRunEntries(context, { id, parentSpanId })
    );
    if (enough !== undefined && rows.length >= enough) break;
  } while (cursor !== "0");

  if (order) rows.sort(order);
  const page = rows.slice(skip, args.take === undefined ? undefined : skip + args.take);
  const projection = { select: args.select, include: args.include };
  return page.map((row) => projected(row, projection, operation));
}
