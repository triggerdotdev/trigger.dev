import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient, RuntimeEnvironmentType } from "@trigger.dev/database";
import { describe, expect, vi } from "vitest";
import { resolveAttemptVariables } from "~/services/environmentEncryption/attemptVariables.server";
import type { EnvironmentVariableAvailability } from "~/v3/environmentVariables/availability";
import {
  EnvironmentVariablesRepository,
  resolveVariablesForEnvironment,
} from "~/v3/environmentVariables/environmentVariablesRepository.server";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";

const prismaHolder = vi.hoisted(() => ({ client: null as PrismaClient | null }));

vi.mock("~/db.server", async (importOriginal) => {
  // Resolved on use: the repository module keeps the client it gets on import.
  const testClient = new Proxy({} as PrismaClient, {
    get(_target, property) {
      const client = prismaHolder.client;
      if (!client) throw new Error("test prisma not set");
      const value = Reflect.get(client, property);
      return typeof value === "function" ? value.bind(client) : value;
    },
  });
  return {
    ...(await importOriginal<object>()),
    prisma: testClient,
    $replica: testClient,
  };
});

vi.setConfig({ testTimeout: 60_000 });

const RUNS_AND_BUILDS = { runs: true, builds: true };
const RUNS_ONLY = { runs: true, builds: false };
const BUILDS_ONLY = { runs: false, builds: true };

async function setup(prisma: PrismaClient) {
  prismaHolder.client = prisma;
  const { user, organization, project } = await createTestOrgProjectWithMember(prisma);
  await prisma.project.update({ where: { id: project.id }, data: { secretProxyEnabled: true } });
  const repository = new EnvironmentVariablesRepository(prisma, prisma);
  const environment = (type: RuntimeEnvironmentType) =>
    createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type,
    });

  return {
    project,
    environment,
    async branchOf(parent: { id: string; type: RuntimeEnvironmentType }) {
      const branch = await environment(parent.type);
      return prisma.runtimeEnvironment.update({
        where: { id: branch.id },
        data: { parentEnvironmentId: parent.id, branchName: `branch-${branch.id}` },
      });
    },
    async create(
      environmentId: string,
      key: string,
      value: string,
      availability?: EnvironmentVariableAvailability
    ) {
      const result = await repository.create(project.id, {
        override: true,
        environmentIds: [environmentId],
        variables: [{ key, value }],
        availability,
        lastUpdatedBy: { type: "user", userId: user.id },
      });
      expect(result).toEqual({ success: true });
    },
    async storeNotInRuns(environmentId: string, key: string) {
      await prisma.environmentVariableValue.updateMany({
        where: { environmentId, variable: { projectId: project.id, key } },
        data: { availableInRuns: false, availableInBuilds: true },
      });
    },
    async toSecretProxy(environmentId: string, key: string) {
      const variable = await prisma.environmentVariable.findFirstOrThrow({
        where: { projectId: project.id, key },
      });
      const result = await repository.saveVaultValue(project.id, {
        id: variable.id,
        environmentId,
        policy: { allowedHosts: ["api.example.com"] },
        userId: user.id,
      });
      expect(result).toEqual({ success: true });
    },
  };
}

function asRecord(variables: Array<{ key: string; value: string }>) {
  return Object.fromEntries(variables.map(({ key, value }) => [key, value]));
}

describe("run attempt variables and availability", () => {
  postgresTest(
    "a rootless preview never supplies the branch key to runs or builds",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const preview = await f.environment("PREVIEW");
      const branch = await f.branchOf(preview);
      const parent = { ...preview, apiKey: null };
      expect(
        asRecord((await resolveAttemptVariables(branch, parent)).variables)
      ).not.toHaveProperty("TRIGGER_SECRET_KEY");
      expect(asRecord(await resolveVariablesForEnvironment(branch, parent))).not.toHaveProperty(
        "TRIGGER_SECRET_KEY"
      );
    }
  );

  postgresTest(
    "a run gets values available in runs, and the envvars read for builds still returns every value",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");
      await f.create(production.id, "UNCHANGED", "unchanged");
      await f.create(production.id, "BOTH", "both", RUNS_AND_BUILDS);
      await f.create(production.id, "RUNS", "runs", RUNS_ONLY);
      await f.create(production.id, "BUILDS", "builds", BUILDS_ONLY);

      const run = asRecord((await resolveAttemptVariables(production)).variables);
      expect(run).toMatchObject({ UNCHANGED: "unchanged", BOTH: "both", RUNS: "runs" });
      expect(run).not.toHaveProperty("BUILDS");

      expect(asRecord(await resolveVariablesForEnvironment(production))).toMatchObject({
        UNCHANGED: "unchanged",
        BOTH: "both",
        RUNS: "runs",
        BUILDS: "builds",
      });
    }
  );

  postgresTest(
    "a branch value runs don't get hides its Preview value, and a branch value runs get wins",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const preview = await f.environment("PREVIEW");
      const branch = await f.branchOf(preview);
      await f.create(preview.id, "PARENT_BUILDS", "parent", BUILDS_ONLY);
      await f.create(preview.id, "PARENT_RUNS", "parent", RUNS_ONLY);
      await f.create(preview.id, "BRANCH_HIDES_PARENT", "parent", RUNS_AND_BUILDS);
      await f.create(branch.id, "BRANCH_HIDES_PARENT", "branch", BUILDS_ONLY);
      await f.create(preview.id, "BRANCH_REPLACES_PARENT", "parent", BUILDS_ONLY);
      await f.create(branch.id, "BRANCH_REPLACES_PARENT", "branch", RUNS_ONLY);

      const run = asRecord((await resolveAttemptVariables(branch, preview)).variables);
      expect(run).toMatchObject({ PARENT_RUNS: "parent", BRANCH_REPLACES_PARENT: "branch" });
      expect(run).not.toHaveProperty("PARENT_BUILDS");
      expect(run).not.toHaveProperty("BRANCH_HIDES_PARENT");

      const parentRun = asRecord((await resolveAttemptVariables(preview)).variables);
      expect(parentRun).toMatchObject({ PARENT_RUNS: "parent", BRANCH_HIDES_PARENT: "parent" });
      expect(parentRun).not.toHaveProperty("PARENT_BUILDS");
      expect(parentRun).not.toHaveProperty("BRANCH_REPLACES_PARENT");

      expect(asRecord(await resolveVariablesForEnvironment(branch, preview))).toMatchObject({
        PARENT_BUILDS: "parent",
        BRANCH_HIDES_PARENT: "branch",
        BRANCH_REPLACES_PARENT: "branch",
      });
    }
  );

  postgresTest(
    "a Secret Proxy value still reaches the run as a proxy value, also when its stored setting leaves out runs",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const preview = await f.environment("PREVIEW");
      const branch = await f.branchOf(preview);
      await f.create(preview.id, "API_TOKEN", "parent-token");
      await f.toSecretProxy(preview.id, "API_TOKEN");
      await f.create(branch.id, "API_TOKEN", "branch-token");
      await f.storeNotInRuns(branch.id, "API_TOKEN");
      await f.storeNotInRuns(preview.id, "API_TOKEN");

      const secretProxyValueIn = (environmentId: string) => [
        expect.objectContaining({
          key: "API_TOKEN",
          environmentId,
          isProxyOnly: true,
          availability: RUNS_ONLY,
        }),
      ];

      const previewRun = await resolveAttemptVariables(preview);
      expect(asRecord(previewRun.variables)).not.toHaveProperty("API_TOKEN");
      expect(previewRun.proxyValues).toEqual(secretProxyValueIn(preview.id));

      const branchRun = await resolveAttemptVariables(branch, preview);
      expect(asRecord(branchRun.variables)).not.toHaveProperty("API_TOKEN");
      expect(branchRun.proxyValues).toEqual(secretProxyValueIn(branch.id));
    }
  );

  postgresTest(
    "with an execution policy grant, a run gets granted values available in runs",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");
      await f.create(production.id, "RUNS", "runs", RUNS_ONLY);
      await f.create(production.id, "BUILDS", "builds", BUILDS_ONLY);
      await f.create(production.id, "NOT_GRANTED", "other", RUNS_AND_BUILDS);
      await f.create(production.id, "API_TOKEN", "token");
      await f.toSecretProxy(production.id, "API_TOKEN");

      const resolved = await resolveAttemptVariables(production, undefined, {
        grant: ["RUNS", "BUILDS", "API_TOKEN"],
      });
      const run = asRecord(resolved.variables);
      expect(run).toMatchObject({ RUNS: "runs" });
      expect(run).not.toHaveProperty("BUILDS");
      expect(run).not.toHaveProperty("NOT_GRANTED");
      expect(resolved.proxyValues.map((value) => value.key)).toEqual(["API_TOKEN"]);

      const preview = await f.environment("PREVIEW");
      const branch = await f.branchOf(preview);
      await f.create(preview.id, "OVERRIDE", "parent", RUNS_AND_BUILDS);
      await f.create(branch.id, "OVERRIDE", "branch", BUILDS_ONLY);
      const branchRun = await resolveAttemptVariables(branch, preview, { grant: ["OVERRIDE"] });
      expect(asRecord(branchRun.variables)).not.toHaveProperty("OVERRIDE");
    }
  );

  postgresTest(
    "a Development value that runs don't get reaches neither a dev attempt nor the dev envvars read",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const development = await f.environment("DEVELOPMENT");
      const devBranch = await f.branchOf(development);
      await f.create(development.id, "LOCAL", "local");
      await f.create(development.id, "BUILD_TOKEN", "parent");
      await f.storeNotInRuns(development.id, "BUILD_TOKEN");
      await f.create(development.id, "OVERRIDE", "parent");
      await f.create(devBranch.id, "OVERRIDE", "branch");
      await f.storeNotInRuns(devBranch.id, "OVERRIDE");

      const reads = async (environment: typeof development) => ({
        attempt: asRecord((await resolveAttemptVariables(environment)).variables),
        envvars: asRecord(await resolveVariablesForEnvironment(environment)),
      });

      for (const [path, read] of Object.entries(await reads(development))) {
        expect(read, path).toMatchObject({ LOCAL: "local", OVERRIDE: "parent" });
        expect(read, path).not.toHaveProperty("BUILD_TOKEN");
      }
      for (const [path, read] of Object.entries(await reads(devBranch))) {
        expect(read, path).toMatchObject({ LOCAL: "local" });
        expect(read, path).not.toHaveProperty("BUILD_TOKEN");
        expect(read, path).not.toHaveProperty("OVERRIDE");
      }
    }
  );
});
