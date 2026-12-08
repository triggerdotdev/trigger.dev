/**
 * The relations of spawned runs: a run's parent and root, read by their ids, and its children, read
 * from the parent's children entry (`activeRunChildrenEntryKey`, written by `writeRunEntries`).
 * Each relative is projected by its own sub-projection, as the run-ops Postgres store answers
 * Prisma's relations on its `TaskRun`.
 */
import type { TaskRun } from "@trigger.dev/database";
import type { ActiveRunStoreContext, readTarget } from "./context.js";
import { deleteRunEntries } from "./entries.js";
import { ActiveRunStoreUnsupportedError } from "./errors.js";
import { activeRunChildrenEntryKey } from "./keys.js";
import { readRecordOn, readSetEntry } from "./readsByEntry.js";
import {
  activeRunReadColumns,
  decodeActiveRunRecord,
  projectActiveRun,
  rootRelationAnswers,
} from "./record.js";

type Projection = { select?: object; include?: object };

type ReadTarget = ReturnType<typeof readTarget>;

// The relations to one run, each with the run's column that names it.
const RELATIVES: ReadonlyArray<
  ["parentTaskRun" | "rootTaskRun", "parentTaskRunId" | "rootTaskRunId"]
> = [
  ["parentTaskRun", "parentTaskRunId"],
  ["rootTaskRun", "rootTaskRunId"],
];

// The keys of a `childRuns` sub-projection this store serves: the relation has no order of its own.
const CHILD_RUNS_KEYS: ReadonlySet<string> = new Set(["select", "include"]);

/**
 * The children of a run: its children entry, page by page, each member kept when its record names
 * this parent. A member whose record is absent on the side read and on the primary is removed; one
 * whose record names another parent is left out and kept. In no order, as today's relation. Each
 * record is read with only the columns `sub` and the parent check read (`activeRunReadColumns`).
 */
function readActiveRunChildren(
  context: ActiveRunStoreContext,
  parentRunId: string,
  target: ReadTarget,
  operation: string,
  sub: Projection
): Promise<TaskRun[]> {
  const where = { parentTaskRunId: parentRunId };
  return readSetEntry(
    context,
    operation,
    target,
    activeRunChildrenEntryKey(parentRunId),
    where,
    (id) => deleteRunEntries(context, { id, parentTaskRunId: parentRunId }),
    undefined,
    activeRunReadColumns(sub, where)
  );
}

// A relation's sub-projection: `{}` for `true`, else its `select` or `include`.
function subProjection(value: unknown): Projection {
  if (typeof value !== "object" || value === null) return {};
  const { select, include } = value as Projection;
  return select ? { select } : include ? { include } : {};
}

// A relative projected by its sub-projection. A `select` gives exactly its fields, as the
// counterpart's join answers a nested `select`: `id` only when named.
function projectRelative(relative: TaskRun, value: unknown, operation: string) {
  const sub = subProjection(value);
  const projected = projectActiveRun(
    relative,
    sub,
    operation,
    rootRelationAnswers(relative, sub, operation)
  );
  if (sub.select && !(sub.select as Record<string, unknown>).id) delete projected.id;
  return projected;
}

/**
 * The relations of each row the projection names, as one `hydrated` map per row for
 * `projectActiveRun`, and the ids of the relatives this store does not hold.
 *
 * Each map starts as `rootRelationAnswers`. `parentTaskRun` and `rootTaskRun` with their id column
 * set are read by id, each distinct id once over all rows; one not held is answered `null` and
 * named in `notHeld`. `childRuns` is read from each row's children entry. All of them are read at
 * once on `target`, each record only for the columns its sub-projections read (the whole record
 * for `true` or an `include`), and each relative is projected by its own sub-projection, where a relation
 * other than `batch` and `attempts` is refused as `projectActiveRun` refuses it, after the read.
 *
 * Refused before any read: a `childRuns` sub-projection with a key other than `select` and
 * `include`, and inside a transaction unit a requested `childRuns`, or a requested parent or root
 * whose id column is set. A projection that names none of them sends no command.
 */
export async function hydrateActiveRunRelations(
  context: ActiveRunStoreContext,
  rows: TaskRun[],
  args: Projection,
  operation: string,
  target: ReadTarget
): Promise<{ hydrated: Array<Record<string, unknown>>; notHeld: string[] }> {
  const kind = args.select ? "select" : "include";
  const projection = (args.select ?? args.include) as Record<string, unknown> | undefined;
  if (!projection) return { hydrated: rows.map(() => ({})), notHeld: [] };
  const hydrated = rows.map((row) => rootRelationAnswers(row, args, operation));

  const children = projection.childRuns;
  if (children && typeof children === "object") {
    for (const key of Object.keys(children)) {
      if (!CHILD_RUNS_KEYS.has(key)) {
        throw new ActiveRunStoreUnsupportedError(operation, `${kind}.childRuns.${key}`);
      }
    }
  }
  const relatives = RELATIVES.filter(([relation]) => projection[relation]);
  // Each distinct relative id, with the columns its relations' sub-projections read, joined
  // (`undefined`, the whole record, when any of them reads it whole).
  const columnsOf = new Map<string, Set<keyof TaskRun> | undefined>();
  const neededBy = relatives.map(([relation]) =>
    activeRunReadColumns(subProjection(projection[relation]), {})
  );
  for (const row of rows) {
    for (const [r, [, column]] of relatives.entries()) {
      const id = row[column];
      if (id === null) continue;
      const needed = neededBy[r];
      const known = columnsOf.get(id);
      columnsOf.set(
        id,
        needed === undefined || (columnsOf.has(id) && known === undefined)
          ? undefined
          : new Set([...(known ?? []), ...needed])
      );
    }
  }
  const ids = [...columnsOf.keys()];
  const columnsFor = (id: string) => {
    const columns = columnsOf.get(id);
    return columns && [...columns];
  };
  if (context.unit && (children || ids.length > 0)) {
    throw new ActiveRunStoreUnsupportedError(operation, "inside a transaction unit");
  }

  const [hashes, childRows] = await Promise.all([
    Promise.all(ids.map((id) => readRecordOn(context, operation, target, id, columnsFor(id)))),
    Promise.all(
      children
        ? rows.map((row) =>
            readActiveRunChildren(context, row.id, target, operation, subProjection(children))
          )
        : []
    ),
  ]);
  const notHeld: string[] = [];
  const relativeOf = new Map<string, TaskRun | null>();
  ids.forEach((id, i) => {
    const held = Object.keys(hashes[i]).length > 0;
    if (!held) notHeld.push(id);
    relativeOf.set(id, held ? decodeActiveRunRecord(hashes[i], columnsFor(id)) : null);
  });
  rows.forEach((row, i) => {
    for (const [relation, column] of relatives) {
      const id = row[column];
      if (id === null) continue;
      const relative = relativeOf.get(id) ?? null;
      hydrated[i][relation] = relative
        ? projectRelative(relative, projection[relation], operation)
        : null;
    }
    if (children) {
      hydrated[i].childRuns = childRows[i].map((child) =>
        projectRelative(child, children, operation)
      );
    }
  });
  return { hydrated, notHeld };
}
