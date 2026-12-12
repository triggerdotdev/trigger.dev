import { postgresTest } from "@internal/testcontainers";
import { expect, test, vi } from "vitest";
import { Prisma, type PrismaClient, type PrismaReplicaClient } from "@trigger.dev/database";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  uniqueId,
} from "../../test/fixtures/environmentVariablesFixtures";
import { logger } from "./logger.server";
import { queryFieldMappings, type QueryFieldMappings } from "./queryFieldMappings.server";

async function seedOrg(prisma: PrismaClient) {
  const { organization, project } = await createTestOrgProjectWithMember(prisma);
  const other = await prisma.project.create({
    data: {
      name: "Other",
      slug: uniqueId("proj"),
      organizationId: organization.id,
      externalRef: uniqueId("ext"),
    },
  });
  const env = (projectId: string, type: "PRODUCTION" | "PREVIEW" = "PRODUCTION", slug?: string) =>
    createRuntimeEnvironment(prisma, { projectId, organizationId: organization.id, type, slug });
  // `prod` in two projects: one slug, several environments.
  const prod = await env(project.id, "PRODUCTION", "prod");
  const preview = await env(project.id, "PREVIEW");
  const branch = await env(project.id, "PREVIEW", `feature-${uniqueId("b")}`);
  const archived = await env(project.id, "PREVIEW");
  await prisma.runtimeEnvironment.update({
    where: { id: archived.id },
    data: { archivedAt: new Date(), parentEnvironmentId: preview.id },
  });
  await prisma.runtimeEnvironment.update({
    where: { id: branch.id },
    data: { parentEnvironmentId: preview.id },
  });
  const otherProd = await env(other.id, "PRODUCTION", "prod");
  // Stored slugs can have uppercase letters: one slug in two casings across projects, one archived.
  const mixed = await env(project.id, "PREVIEW", "Hotfix-Shared");
  await prisma.runtimeEnvironment.update({
    where: { id: mixed.id },
    data: { archivedAt: new Date(), parentEnvironmentId: preview.id },
  });
  const otherMixed = await env(other.id, "PREVIEW", "HOTFIX-shared");
  return {
    organization,
    project,
    other,
    prod,
    preview,
    branch,
    archived,
    otherProd,
    mixed,
    otherMixed,
  };
}

const ids = (map: Record<string, unknown>) => Object.keys(map).sort();

function resolverOf(mappings: QueryFieldMappings) {
  if (!mappings.fieldMappingResolver) throw new Error("expected a resolver");
  return mappings.fieldMappingResolver;
}

postgresTest(
  "field mappings resolve only what the query needs, within its scope",
  async ({ prisma }) => {
    const a = await seedOrg(prisma);
    const b = await seedOrg(prisma);
    const base = {
      organizationId: a.organization.id,
      projectId: a.project.id,
      environmentId: a.archived.id,
      isGlobalTable: false,
    };

    // Organization scope: result ids resolve within the org, archived included; other orgs' never.
    const org = resolverOf(await queryFieldMappings({ ...base, scope: "organization" }, prisma));
    const orgResults = await org.byInternalValues({
      project: [a.project.id, a.other.id, b.project.id],
      environment: [a.prod.id, a.archived.id, a.otherProd.id, b.prod.id, "missing"],
    });
    expect(orgResults.project).toEqual({
      [a.project.id]: a.project.externalRef,
      [a.other.id]: a.other.externalRef,
    });
    expect(orgResults.environment).toEqual({
      [a.prod.id]: "prod",
      [a.archived.id]: a.archived.slug,
      [a.otherProd.id]: "prod",
    });

    // Literals (lowercased by the printer) resolve to every environment in scope with that
    // slug, archived included, and another org's never.
    const orgLiterals = await org.byExternalValues({
      project: [a.other.externalRef.toLowerCase(), b.project.externalRef.toLowerCase()],
      environment: [
        "prod",
        a.branch.slug.toLowerCase(),
        a.archived.slug.toLowerCase(),
        "no-such-env",
      ],
    });
    expect(orgLiterals.project).toEqual({ [a.other.id]: a.other.externalRef });
    expect(ids(orgLiterals.environment)).toEqual(
      [a.prod.id, a.otherProd.id, a.branch.id, a.archived.id].sort()
    );
    expect(orgLiterals.environment[a.branch.id]).toBe(a.branch.slug);

    // Slugs match case-insensitively and keep their stored case; another org's never match.
    const mixedSlugs = { [a.mixed.id]: "Hotfix-Shared", [a.otherMixed.id]: "HOTFIX-shared" };
    expect(await org.byExternalValues({ environment: ["hotfix-shared"] })).toEqual({
      project: {},
      environment: mixedSlugs,
    });
    expect(await org.byExternalValues({ environment: ["HOTFIX-SHARED"] })).toEqual({
      project: {},
      environment: mixedSlugs,
    });

    // Odd values are bound as one array parameter: they match nothing and don't break the read.
    // A NUL byte (a result value like unhex('00')) can't be sent as Postgres text at all.
    const odd = ["", "x".repeat(10_000), "it's", "prød-🚀", "%", "\\", "a\u0000b"];
    const many = Array.from({ length: 5_000 }, (_, i) => `no-such-env-${i}`);
    expect(
      await org.byExternalValues({ project: odd, environment: [...odd, ...many, "prod"] })
    ).toEqual({
      project: {},
      environment: { [a.prod.id]: "prod", [a.otherProd.id]: "prod" },
    });
    expect(await org.byInternalValues({ project: odd, environment: odd })).toEqual({
      project: {},
      environment: {},
    });

    // Only the mappings asked for are read.
    expect(await org.byInternalValues({ environment: [a.prod.id] })).toEqual({
      project: {},
      environment: { [a.prod.id]: "prod" },
    });

    // Project scope pins every read to the project as well.
    const project = resolverOf(await queryFieldMappings({ ...base, scope: "project" }, prisma));
    const projectResults = await project.byInternalValues({
      project: [a.project.id, a.other.id],
      environment: [a.prod.id, a.otherProd.id, b.prod.id],
    });
    expect(projectResults).toEqual({
      project: { [a.project.id]: a.project.externalRef },
      environment: { [a.prod.id]: "prod" },
    });
    const projectLiterals = await project.byExternalValues({
      project: [a.project.externalRef.toLowerCase(), a.other.externalRef.toLowerCase()],
      environment: ["prod"],
    });
    expect(projectLiterals).toEqual({
      project: { [a.project.id]: a.project.externalRef },
      environment: { [a.prod.id]: "prod" },
    });
    expect(await project.byExternalValues({ environment: ["hotfix-shared"] })).toEqual({
      project: {},
      environment: { [a.mixed.id]: "Hotfix-Shared" },
    });

    // A project id from another org resolves nothing.
    const foreignProject = resolverOf(
      await queryFieldMappings({ ...base, projectId: b.project.id, scope: "project" }, prisma)
    );
    expect(
      await foreignProject.byInternalValues({ project: [b.project.id], environment: [b.prod.id] })
    ).toEqual({ project: {}, environment: {} });
    expect(await foreignProject.byExternalValues({ environment: ["prod"] })).toEqual({
      project: {},
      environment: {},
    });

    // Environment scope loads its one environment up front, archived or not.
    expect(await queryFieldMappings({ ...base, scope: "environment" }, prisma)).toEqual({
      fieldMappings: {
        project: { [a.project.id]: a.project.externalRef },
        environment: { [a.archived.id]: a.archived.slug },
      },
    });
    expect(
      await queryFieldMappings(
        { ...base, projectId: b.project.id, environmentId: b.prod.id, scope: "environment" },
        prisma
      )
    ).toEqual({ fieldMappings: { project: {}, environment: {} } });

    expect(
      await queryFieldMappings({ ...base, scope: "organization", isGlobalTable: true }, prisma)
    ).toEqual({ fieldMappings: { project: {}, environment: {} } });
  }
);

test("result values too long to be an id are not sent to the database", async () => {
  const sent: unknown[] = [];
  const recording = {
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      sent.push(...Prisma.sql(strings, ...(values as Prisma.Sql[])).values.filter(Array.isArray));
      return Promise.resolve([]);
    },
  } as unknown as PrismaReplicaClient;
  const org = resolverOf(
    await queryFieldMappings(
      {
        organizationId: "org",
        projectId: "proj",
        environmentId: "env",
        scope: "organization",
        isGlobalTable: false,
      },
      recording
    )
  );
  // What `SELECT concat(run_id, repeat('x', 1000000)) AS environment` puts in each cell.
  const huge = `run_1${"x".repeat(1_000_000)}`;

  await org.byInternalValues({ project: [huge], environment: [huge, "env_1"] });
  expect(sent).toEqual([["env_1"]]);

  // Literals are slugs and refs from the query text, so their length is the query's own.
  sent.length = 0;
  await org.byExternalValues({ environment: ["x".repeat(200)] });
  expect(sent).toEqual([["x".repeat(200)]]);
});

test("a failed read is logged with its scope, and its database message stays out of the error", async () => {
  const failing = {
    $queryRaw: () => Promise.reject(new Error('relation "RuntimeEnvironment" does not exist')),
  } as unknown as PrismaReplicaClient;
  const logged = vi.spyOn(logger, "error").mockImplementation(() => {});
  const base = {
    organizationId: "org",
    projectId: "proj",
    environmentId: "env",
    isGlobalTable: false,
  };
  const safe = /^The query failed unexpectedly\. Try again later\.$/;

  const org = resolverOf(await queryFieldMappings({ ...base, scope: "organization" }, failing));
  await expect(org.byInternalValues({ environment: ["env"] })).rejects.toThrow(safe);
  await expect(queryFieldMappings({ ...base, scope: "environment" }, failing)).rejects.toThrow(
    safe
  );

  expect(
    logged.mock.calls.map(([message, fields]) => [
      message,
      fields?.scope,
      fields?.resolveBy,
      (fields?.error as Error | undefined)?.message,
    ])
  ).toEqual([
    [
      "Query field mapping read failed",
      "organization",
      "results",
      expect.stringContaining("does not exist"),
    ],
    [
      "Query field mapping read failed",
      "environment",
      undefined,
      expect.stringContaining("does not exist"),
    ],
  ]);
  logged.mockRestore();
});
