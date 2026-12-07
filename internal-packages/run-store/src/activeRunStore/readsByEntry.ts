import type { Prisma } from "@trigger.dev/database";
import type { ActiveRunStoreContext } from "./context.js";
import { ActiveRunStoreUnsupportedError } from "./errors.js";

/**
 * A read of one run by a predicate that names neither its id nor its public id. Not served yet: it
 * rejects and sends no command.
 */
export function findRunByEntry(
  context: ActiveRunStoreContext,
  where: Prisma.TaskRunWhereInput,
  args: { select?: Prisma.TaskRunSelect; include?: Prisma.TaskRunInclude }
): Promise<never> {
  return Promise.reject(new ActiveRunStoreUnsupportedError("findRun", "where"));
}

/**
 * A read of runs by a predicate that names neither an id nor a public id. Not served yet: it rejects
 * and sends no command.
 */
export function findRunsByEntry(
  context: ActiveRunStoreContext,
  args: { where: Prisma.TaskRunWhereInput }
): Promise<never> {
  return Promise.reject(new ActiveRunStoreUnsupportedError("findRuns", "where"));
}
