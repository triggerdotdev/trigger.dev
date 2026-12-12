import type { FieldMappingResolver, FieldMappings } from "@internal/clickhouse";
import type { PrismaReplicaClient } from "@trigger.dev/database";
import { $replica, Prisma, sqlDatabaseSchema } from "~/db.server";
import type { QueryScope } from "~/v3/querySchemas";
import { startActiveSpan } from "~/v3/tracer.server";
import { logger } from "./logger.server";

export type QueryFieldMappingsOptions = {
  organizationId: string;
  projectId: string;
  environmentId: string;
  scope: QueryScope;
  /** Global tables have no tenant columns, so there is nothing to map. */
  isGlobalTable: boolean;
};

/** Either fixed mappings or a resolver, as `executeTSQL` takes them. */
export type QueryFieldMappings =
  | { fieldMappings: FieldMappings; fieldMappingResolver?: never }
  | { fieldMappingResolver: FieldMappingResolver; fieldMappings?: never };

type ProjectRow = { id: string; externalRef: string };
type EnvironmentRow = { id: string; slug: string };

/**
 * The project id → ref and environment id → slug mappings for one query.
 *
 * Organization and project scope resolve on demand: only the refs and slugs the query
 * compares against, and only the ids in its result rows, so the reads are bounded by the
 * query and its result, not by how many environments the organization has. Environment
 * scope loads its one environment up front.
 *
 * Every read is limited to the query's scope: the enforced tenant filter already limits
 * result rows to it, so ids or values outside it can never appear in the output or match a
 * WHERE literal. Archived environments stay in, so past runs still show their slug.
 *
 * Reads go to the replica: slugs and refs don't change after creation, and lag can only
 * hide an environment created moments ago (for that query its cell shows empty and a WHERE
 * on its slug matches nothing).
 */
export async function queryFieldMappings(
  options: QueryFieldMappingsOptions,
  client: PrismaReplicaClient = $replica
): Promise<QueryFieldMappings> {
  if (options.isGlobalTable) {
    return { fieldMappings: { project: {}, environment: {} } };
  }
  if (options.scope === "environment") {
    return { fieldMappings: await loadEnvironmentFieldMappings(options, client) };
  }
  return { fieldMappingResolver: scopedFieldMappingResolver(options, client) };
}

/**
 * Logs a failed read with its scope and throws an error whose message is safe to show: a
 * database message names tables, columns or the database host.
 */
function readFailed(context: { scope: QueryScope; resolveBy?: "literals" | "results" }) {
  return (error: unknown): never => {
    logger.error("Query field mapping read failed", { ...context, error });
    throw new Error("The query failed unexpectedly. Try again later.");
  };
}

/** Environment and project ids are cuids (25 characters); this leaves plenty of room. */
const MAX_ID_LENGTH = 128;

/**
 * Values are query literals or result cells, so any string. Postgres text can't hold a NUL byte
 * (the read would fail), and no slug, ref or id contains one, so those can only match nothing.
 * Result cells are matched against ids, and a short query can make them huge
 * (`repeat('x', 1000000) AS environment`), so cells too long to be an id are not sent.
 */
function readableValues(by: "literals" | "results", values: string[] = []): string[] {
  return values.filter(
    (value) => !value.includes("\0") && (by === "literals" || value.length <= MAX_ID_LENGTH)
  );
}

function toFieldMappings(projects: ProjectRow[], environments: EnvironmentRow[]): FieldMappings {
  return {
    project: Object.fromEntries(projects.map((p) => [p.id, p.externalRef])),
    environment: Object.fromEntries(environments.map((e) => [e.id, e.slug])),
  };
}

function loadEnvironmentFieldMappings(
  { organizationId, projectId, environmentId }: QueryFieldMappingsOptions,
  client: PrismaReplicaClient
): Promise<FieldMappings> {
  return startActiveSpan("loadQueryFieldMappings", async (span) => {
    span.setAttribute("scope", "environment");
    const [projects, environments] = await Promise.all([
      client.$queryRaw<ProjectRow[]>`
        SELECT "id", "externalRef" FROM ${sqlDatabaseSchema}."Project"
        WHERE "id" = ${projectId} AND "organizationId" = ${organizationId}`,
      client.$queryRaw<EnvironmentRow[]>`
        SELECT "id", "slug" FROM ${sqlDatabaseSchema}."RuntimeEnvironment"
        WHERE "id" = ${environmentId} AND "organizationId" = ${organizationId}`,
    ]);

    span.setAttributes({
      projects_loaded: projects.length,
      environments_loaded: environments.length,
    });

    return toFieldMappings(projects, environments);
  }).catch(readFailed({ scope: "environment" }));
}

function scopedFieldMappingResolver(
  { organizationId, projectId, scope }: QueryFieldMappingsOptions,
  client: PrismaReplicaClient
): FieldMappingResolver {
  // Project scope pins every read to the project as well as the organization.
  const projectScope = scope === "project" ? Prisma.sql`AND "id" = ${projectId}` : Prisma.empty;
  const environmentScope =
    scope === "project" ? Prisma.sql`AND "projectId" = ${projectId}` : Prisma.empty;

  // `= ANY($1)` keeps one prepared statement whatever the number of values. The printer matches
  // literals case-insensitively. Refs are always lowercase, so an exact match on the
  // externalRef unique index is that match. Stored slugs can have uppercase letters, so the
  // slug read compares lower("slug") inside the scope: it walks the scope's index entries
  // (organizationId or projectId) but returns only the matches. There is deliberately no
  // expression index on lower("slug"): it would need a migration on a large, busy table.
  //
  // Each read looks the values up in a MATERIALIZED CTE and applies the scope filter to what
  // it found. Prepared statements move to a generic plan after a few runs, and a generic plan
  // can't tell two values from two thousand: given the scope filter in the same WHERE, an id
  // read would walk every environment in the project or organization and check each against
  // the list. The slug read is scoped inside the CTE on purpose, since it reads the scope anyway.
  const resolve = (by: "literals" | "results", values: Record<string, string[]>) =>
    startActiveSpan("resolveQueryFieldMappings", async (span) => {
      const projectValues = readableValues(by, values.project);
      const environmentValues = readableValues(by, values.environment);
      // Before the reads, so the span of a failed read still says what it asked for.
      span.setAttributes({
        scope,
        resolve_by: by,
        project_values: projectValues.length,
        environment_values: environmentValues.length,
      });
      const projectLookup =
        by === "literals"
          ? Prisma.sql`"externalRef" = ANY(${projectValues}::text[])`
          : Prisma.sql`"id" = ANY(${projectValues}::text[])`;
      const slugs = environmentValues.map((value) => value.toLowerCase());
      const environmentLookup =
        by === "results"
          ? Prisma.sql`"id" = ANY(${environmentValues}::text[])`
          : scope === "project"
            ? Prisma.sql`"projectId" = ${projectId} AND lower("slug") = ANY(${slugs}::text[])`
            : Prisma.sql`"organizationId" = ${organizationId} AND lower("slug") = ANY(${slugs}::text[])`;

      const [projects, environments] = await Promise.all([
        projectValues.length === 0
          ? []
          : client.$queryRaw<ProjectRow[]>`
              WITH found AS MATERIALIZED (
                SELECT "id", "externalRef", "organizationId" FROM ${sqlDatabaseSchema}."Project"
                WHERE ${projectLookup})
              SELECT "id", "externalRef" FROM found
              WHERE "organizationId" = ${organizationId} ${projectScope}`,
        environmentValues.length === 0
          ? []
          : client.$queryRaw<EnvironmentRow[]>`
              WITH found AS MATERIALIZED (
                SELECT "id", "slug", "organizationId", "projectId"
                FROM ${sqlDatabaseSchema}."RuntimeEnvironment"
                WHERE ${environmentLookup})
              SELECT "id", "slug" FROM found
              WHERE "organizationId" = ${organizationId} ${environmentScope}`,
      ]);

      span.setAttributes({
        projects_loaded: projects.length,
        environments_loaded: environments.length,
      });

      return toFieldMappings(projects, environments);
    }).catch(readFailed({ scope, resolveBy: by }));

  return {
    byExternalValues: (values) => resolve("literals", values),
    byInternalValues: (values) => resolve("results", values),
  };
}
