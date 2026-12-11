import { boundedIn, Prisma, type RuntimeEnvironmentType } from "@trigger.dev/database";
import { sqlDatabaseSchema } from "~/db.server";
import type { AvailabilityFilter } from "./availabilityView";

type FilteredEnvironment = {
  id: string;
  type: RuntimeEnvironmentType;
  parentEnvironmentId: string | null;
};

type Dialect<T> = {
  and: (...conditions: T[]) => T;
  or: (...conditions: T[]) => T;
  not: (condition: T) => T;
  never: T;
  environmentIn: (ids: string[]) => T;
  ownVault: T;
  parentVault: (parentEnvironmentId: string) => T;
  runs: T;
  builds: T;
};

function environmentGroups(environments: FilteredEnvironment[]) {
  const groups = new Map<
    string,
    { type: RuntimeEnvironmentType; parentId: string | null; ids: string[] }
  >();
  for (const environment of environments) {
    const groupKey = environment.parentEnvironmentId ?? environment.type;
    const group = groups.get(groupKey) ?? {
      type: environment.type,
      parentId: environment.parentEnvironmentId,
      ids: [],
    };
    group.ids.push(environment.id);
    groups.set(groupKey, group);
  }
  return [...groups.values()];
}

function inVaultCondition<T>(dialect: Dialect<T>, parentId: string | null): T {
  return parentId ? dialect.or(dialect.ownVault, dialect.parentVault(parentId)) : dialect.ownVault;
}

/** The values whose `effectiveAvailability` reads as `filter`, written in `dialect`. */
function availabilityCondition<T>(
  dialect: Dialect<T>,
  filter: AvailabilityFilter,
  environments: FilteredEnvironment[]
): T {
  const conditions = environmentGroups(environments).flatMap(({ type, parentId, ids }) => {
    const development = type === "DEVELOPMENT";
    if (development && filter !== "runs") return [];
    const inVault = inVaultCondition(dialect, parentId);
    let reads: T;
    switch (filter) {
      case "runs":
        reads = development
          ? dialect.or(inVault, dialect.runs)
          : dialect.or(inVault, dialect.and(dialect.runs, dialect.not(dialect.builds)));
        break;
      case "runs-and-builds":
        reads = dialect.and(dialect.not(inVault), dialect.runs, dialect.builds);
        break;
      case "builds":
        reads = dialect.and(dialect.not(inVault), dialect.not(dialect.runs), dialect.builds);
        break;
    }
    return [dialect.and(dialect.environmentIn(ids), reads)];
  });

  return conditions.length ? dialect.or(...conditions) : dialect.never;
}

const prismaDialect: Dialect<Prisma.EnvironmentVariableValueWhereInput> = {
  and: (...conditions) => ({ AND: conditions }),
  or: (...conditions) => ({ OR: conditions }),
  not: (condition) => ({ NOT: condition }),
  never: { id: { in: [] } },
  environmentIn: (ids) => ({ environmentId: { in: boundedIn(ids) } }),
  ownVault: { isProxyOnly: true },
  parentVault: (parentEnvironmentId) => ({
    variable: { values: { some: { environmentId: parentEnvironmentId, isProxyOnly: true } } },
  }),
  runs: { availableInRuns: true },
  builds: { availableInBuilds: true },
};

/** For a query over values aliased `val`. */
const sqlDialect: Dialect<Prisma.Sql> = {
  and: (...conditions) => Prisma.sql`(${Prisma.join(conditions, " AND ")})`,
  or: (...conditions) => Prisma.sql`(${Prisma.join(conditions, " OR ")})`,
  not: (condition) => Prisma.sql`(NOT ${condition})`,
  never: Prisma.sql`FALSE`,
  environmentIn: (ids) => Prisma.sql`val."environmentId" = ANY(${ids}::text[])`,
  ownVault: Prisma.sql`val."isProxyOnly"`,
  parentVault: (parentEnvironmentId) => Prisma.sql`EXISTS (
    SELECT 1 FROM ${sqlDatabaseSchema}."EnvironmentVariableValue" AS parent_val
    WHERE parent_val."variableId" = val."variableId"
      AND parent_val."environmentId" = ${parentEnvironmentId}
      AND parent_val."isProxyOnly"
  )`,
  runs: Prisma.sql`val."availableInRuns"`,
  builds: Prisma.sql`val."availableInBuilds"`,
};

export function availabilityValueWhere(
  filter: AvailabilityFilter,
  environments: FilteredEnvironment[]
): Prisma.EnvironmentVariableValueWhereInput {
  return availabilityCondition(prismaDialect, filter, environments);
}

/** Non-Development values that builds on a current CLI no longer read, outside Secret Proxy. */
export function withheldFromBuildsValueWhere(
  environments: FilteredEnvironment[]
): Prisma.EnvironmentVariableValueWhereInput {
  const d = prismaDialect;
  const conditions = environmentGroups(environments).flatMap(({ type, parentId, ids }) =>
    type === "DEVELOPMENT"
      ? []
      : [d.and(d.environmentIn(ids), d.not(inVaultCondition(d, parentId)), d.not(d.builds))]
  );
  return conditions.length ? d.or(...conditions) : d.never;
}

export function availabilityValueSql(
  filter: AvailabilityFilter,
  environments: FilteredEnvironment[]
): Prisma.Sql {
  return availabilityCondition(sqlDialect, filter, environments);
}
