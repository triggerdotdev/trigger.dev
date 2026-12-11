import { describe, expect, vi } from "vitest";

vi.mock("~/db.server", async () => {
  const { $transaction, Prisma } = await import("@trigger.dev/database");
  type Callback = Parameters<typeof $transaction>[1];
  return {
    prisma: {},
    $replica: {},
    sqlDatabaseSchema: Prisma.sql([`public`]),
    $transaction: (
      client: Parameters<typeof $transaction>[0],
      nameOrFn: string | Callback,
      fnOrOptions?: Callback
    ) => $transaction(client, (typeof nameOrFn === "string" ? fnOrOptions : nameOrFn)!, () => {}),
  };
});

import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient, RuntimeEnvironmentType } from "@trigger.dev/database";
import { EnvironmentVariableKeyPresenter } from "~/presenters/v3/EnvironmentVariableKeyPresenter.server";
import { EnvironmentVariablesPresenter } from "~/presenters/v3/EnvironmentVariablesPresenter.server";
import { viewAfterCreate } from "~/v3/environmentVariables/viewAfterCreate.server";
import { cliVersionLabel } from "~/v3/environmentVariables/cliVersionLabel";
import { DEFAULT_ENVVAR_AVAILABILITY_CLI_VERSION } from "~/v3/cliVersionPolicy.server";
import type { EnvironmentVariableAvailability } from "~/v3/environmentVariables/availability";
import type { AvailabilityFilter } from "~/v3/environmentVariables/availabilityView";
import type { EnvironmentVariablesSort } from "~/v3/environmentVariables/environmentFilter";
import { EnvironmentVariablesRepository } from "~/v3/environmentVariables/environmentVariablesRepository.server";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const RUNS_AND_BUILDS = { runs: true, builds: true };
const RUNS_ONLY = { runs: true, builds: false };
const BUILDS_ONLY = { runs: false, builds: true };

async function setup(prisma: PrismaClient, { enabled = true }: { enabled?: boolean } = {}) {
  const { user, organization, project, orgMember } = await createTestOrgProjectWithMember(prisma);
  await prisma.project.update({ where: { id: project.id }, data: { secretProxyEnabled: true } });
  const environment = (type: RuntimeEnvironmentType) =>
    createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type,
      orgMemberId: type === "DEVELOPMENT" ? orgMember.id : null,
    });
  const branchOf = async (parentEnvironmentId: string) => {
    const branch = await environment("PREVIEW");
    return prisma.runtimeEnvironment.update({
      where: { id: branch.id },
      data: { parentEnvironmentId, branchName: `branch-${branch.id}` },
    });
  };
  const repository = new EnvironmentVariablesRepository(prisma, prisma);

  async function create(
    environmentIds: string[],
    key: string,
    availability?: EnvironmentVariableAvailability
  ) {
    const result = await repository.create(project.id, {
      override: true,
      environmentIds,
      variables: [{ key, value: `${key}-value` }],
      availability,
      lastUpdatedBy: { type: "user", userId: user.id },
    });
    expect(result.success).toBe(true);
  }

  // Writes no longer accept it, but a stored Development value can still be Builds only.
  async function createDevelopmentBuildsOnly(environmentId: string, key: string) {
    await create([environmentId], key);
    await prisma.environmentVariableValue.updateMany({
      where: { environmentId, variable: { projectId: project.id, key } },
      data: { availableInRuns: false, availableInBuilds: true },
    });
  }

  async function toVault(environmentId: string, key: string) {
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
  }

  async function deploy(
    environment: { id: string },
    cliVersion: string | null,
    createdAt = new Date(),
    workerCliVersion?: string
  ) {
    const suffix = Math.random().toString(36).slice(2, 10);
    const worker =
      workerCliVersion === undefined
        ? undefined
        : await prisma.backgroundWorker.create({
            data: {
              friendlyId: `worker_${suffix}`,
              contentHash: suffix,
              version: suffix,
              metadata: {},
              cliVersion: workerCliVersion,
              projectId: project.id,
              runtimeEnvironmentId: environment.id,
            },
          });
    await prisma.workerDeployment.create({
      data: {
        workerId: worker?.id,
        friendlyId: `deployment_${suffix}`,
        shortCode: suffix,
        contentHash: suffix,
        version: suffix,
        status: "DEPLOYED",
        projectId: project.id,
        environmentId: environment.id,
        cliVersion,
        createdAt,
      },
    });
  }

  const presenter = new EnvironmentVariablesPresenter(prisma, prisma);
  async function list(
    options: {
      env?: "all" | "dev" | "stg" | "prod" | "preview";
      branches?: string[];
      availabilityFilter?: AvailabilityFilter;
      sort?: EnvironmentVariablesSort;
      currentEnvironmentSlug?: string;
      canRead?: (type: RuntimeEnvironmentType) => boolean;
      canReadDeployments?: (type: RuntimeEnvironmentType) => boolean;
      cliVersion?: string;
    } = {}
  ) {
    return presenter.call({
      userId: user.id,
      projectId: project.id,
      environmentFilter: options.env ?? "all",
      branches: options.branches,
      availabilityFilter: options.availabilityFilter,
      sort: options.sort,
      currentEnvironmentSlug: options.currentEnvironmentSlug,
      canRead: options.canRead,
      availabilityEnabled: enabled,
      recentDeploysSince: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      canReadDeployments: options.canReadDeployments,
      availabilityCliVersion: options.cliVersion ?? DEFAULT_ENVVAR_AVAILABILITY_CLI_VERSION,
    });
  }

  async function readings(options: Parameters<typeof list>[0] = {}) {
    const result = await list(options);
    return Object.fromEntries(
      result.environmentVariables.map((row) => [
        `${row.key}@${row.environment.type}${row.environment.branchName ? "-branch" : ""}`,
        row.availability,
      ])
    );
  }

  return {
    user,
    project,
    environment,
    branchOf,
    create,
    createDevelopmentBuildsOnly,
    toVault,
    deploy,
    list,
    readings,
  };
}

describe("variables page: where each value is available", () => {
  postgresTest("each stored setting reads in the column", async ({ prisma }) => {
    const f = await setup(prisma);
    const production = await f.environment("PRODUCTION");
    await f.create([production.id], "BOTH", RUNS_AND_BUILDS);
    await f.create([production.id], "RUNS", RUNS_ONLY);
    await f.create([production.id], "BUILDS", BUILDS_ONLY);
    // No setting sent: the API default.
    await f.create([production.id], "DEFAULT");

    const result = await f.list();
    expect(result.availabilityEnabled).toBe(true);
    expect(await f.readings()).toEqual({
      "BOTH@PRODUCTION": "runs-and-builds",
      "BUILDS@PRODUCTION": "builds",
      "DEFAULT@PRODUCTION": "runs-and-builds",
      "RUNS@PRODUCTION": "runs",
    });
  });

  postgresTest("a Development value never reads Builds", async ({ prisma }) => {
    const f = await setup(prisma);
    const development = await f.environment("DEVELOPMENT");
    await f.create([development.id], "BOTH", RUNS_AND_BUILDS);
    await f.create([development.id], "RUNS", RUNS_ONLY);
    await f.createDevelopmentBuildsOnly(development.id, "BUILDS");

    expect(await f.readings()).toEqual({
      "BOTH@DEVELOPMENT": "runs",
      "RUNS@DEVELOPMENT": "runs",
      "BUILDS@DEVELOPMENT": "none",
    });
  });

  postgresTest("a value in Vault reads Runs, whatever it stores", async ({ prisma }) => {
    const f = await setup(prisma);
    const production = await f.environment("PRODUCTION");
    await f.create([production.id], "TOKEN", BUILDS_ONLY);
    await f.toVault(production.id, "TOKEN");

    expect(await f.readings()).toEqual({ "TOKEN@PRODUCTION": "runs" });
  });

  postgresTest(
    "a branch value reads Runs when its Preview value is in Vault",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const preview = await f.environment("PREVIEW");
      const branch = await f.branchOf(preview.id);
      await f.create([preview.id], "TOKEN");
      await f.create([branch.id], "TOKEN", BUILDS_ONLY);
      await f.create([branch.id], "PLAIN", BUILDS_ONLY);
      await f.toVault(preview.id, "TOKEN");

      expect(await f.readings({ env: "preview" })).toEqual({
        "TOKEN@PREVIEW": "runs",
        "TOKEN@PREVIEW-branch": "runs",
        "PLAIN@PREVIEW-branch": "builds",
      });
    }
  );

  postgresTest(
    "the filter lists the values that read as it, leaving Vault and Development out of Builds",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const development = await f.environment("DEVELOPMENT");
      const production = await f.environment("PRODUCTION");
      const preview = await f.environment("PREVIEW");
      const branch = await f.branchOf(preview.id);
      await f.create([production.id], "BOTH", RUNS_AND_BUILDS);
      await f.create([production.id], "RUNS", RUNS_ONLY);
      await f.create([production.id], "BUILDS", BUILDS_ONLY);
      await f.create([development.id], "DEV_BOTH", RUNS_AND_BUILDS);
      await f.createDevelopmentBuildsOnly(development.id, "DEV_BUILDS");
      await f.create([production.id], "VAULT", BUILDS_ONLY);
      await f.toVault(production.id, "VAULT");
      await f.create([preview.id], "INHERITED");
      await f.create([branch.id], "INHERITED", RUNS_AND_BUILDS);
      await f.toVault(preview.id, "INHERITED");

      const keysFor = async (availabilityFilter: AvailabilityFilter) =>
        Object.keys(await f.readings({ availabilityFilter })).sort();

      expect(await keysFor("runs-and-builds")).toEqual(["BOTH@PRODUCTION"]);
      expect(await keysFor("runs")).toEqual([
        "DEV_BOTH@DEVELOPMENT",
        "INHERITED@PREVIEW",
        "INHERITED@PREVIEW-branch",
        "RUNS@PRODUCTION",
        "VAULT@PRODUCTION",
      ]);
      expect(await keysFor("builds")).toEqual(["BUILDS@PRODUCTION"]);

      // Every row the filter lists reads as the filter, and the count and pages follow it.
      const runs = await f.list({ availabilityFilter: "runs" });
      expect(runs.availabilityFilter).toBe("runs");
      expect(runs.environmentVariables.every((row) => row.availability === "runs")).toBe(true);
      expect(runs.pagination.totalCount).toBe(4);
      expect(runs.projectHasNoVariables).toBe(false);

      const none = await f.list({ env: "dev", availabilityFilter: "builds" });
      expect(none.environmentVariables).toEqual([]);
      expect(none.projectHasNoVariables).toBe(false);
    }
  );

  postgresTest(
    "the filter never matches an environment the role can't read",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const staging = await f.environment("STAGING");
      const production = await f.environment("PRODUCTION");
      await f.create([staging.id, production.id], "BUILDS", BUILDS_ONLY);
      const canRead = (type: RuntimeEnvironmentType) => type !== "PRODUCTION";

      for (const sort of [undefined, "updated"] as const) {
        expect(
          Object.keys(await f.readings({ availabilityFilter: "builds", canRead, sort }))
        ).toEqual(["BUILDS@STAGING"]);
      }
      expect(
        Object.keys(
          await f.readings({ env: "prod", availabilityFilter: "builds", canRead, sort: "updated" })
        )
      ).toEqual([]);

      // The empty list says why: the role can read none of the listed environments.
      const unreadable = (options: Parameters<typeof f.list>[0]) =>
        f.list({ canRead, ...options }).then((result) => result.availabilityUnreadable);
      expect(await unreadable({ env: "prod", availabilityFilter: "builds" })).toBe(true);
      expect(await unreadable({ env: "prod" })).toBe(false);
      expect(await unreadable({ env: "all", availabilityFilter: "runs" })).toBe(false);
    }
  );

  postgresTest("the filter applies to a page sorted by last update", async ({ prisma }) => {
    const f = await setup(prisma);
    const production = await f.environment("PRODUCTION");
    const preview = await f.environment("PREVIEW");
    const branch = await f.branchOf(preview.id);
    await f.create([production.id], "BOTH", RUNS_AND_BUILDS);
    await f.create([production.id], "BUILDS", BUILDS_ONLY);
    await f.create([production.id], "VAULT", BUILDS_ONLY);
    await f.toVault(production.id, "VAULT");
    await f.create([preview.id], "INHERITED");
    await f.create([branch.id], "INHERITED", BUILDS_ONLY);
    await f.create([branch.id], "BRANCH_BUILDS", BUILDS_ONLY);
    await f.toVault(preview.id, "INHERITED");

    for (const sort of ["updated", "updated-asc"] as const) {
      expect(
        Object.keys(await f.readings({ env: "prod", sort, availabilityFilter: "builds" }))
      ).toEqual(["BUILDS@PRODUCTION"]);
      // The Preview base and one branch: the walk over both environments.
      expect(
        Object.keys(
          await f.readings({
            env: "preview",
            branches: [branch.branchName!],
            sort,
            availabilityFilter: "builds",
          })
        )
      ).toEqual(["BRANCH_BUILDS@PREVIEW-branch"]);
      expect(
        Object.keys(
          await f.readings({
            env: "preview",
            branches: [branch.branchName!],
            sort,
            availabilityFilter: "runs",
          })
        ).sort()
      ).toEqual(["INHERITED@PREVIEW", "INHERITED@PREVIEW-branch"]);
    }
  });

  postgresTest(
    "the note names the oldest CLI among the listed environments' newest deploys",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");
      const staging = await f.environment("STAGING");
      const development = await f.environment("DEVELOPMENT");
      const preview = await f.environment("PREVIEW");
      const oldBranch = await f.branchOf(preview.id);
      const newBranch = await f.branchOf(preview.id);
      // The branches read KEY through their Preview base.
      await f.create([production.id, staging.id, preview.id], "KEY", RUNS_ONLY);
      const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
      const note = (options: Parameters<typeof f.list>[0]) =>
        f.list(options).then((result) => result.availabilityOlderCli);

      expect(await note({ env: "prod" })).toBeUndefined();

      await f.deploy(production, "4.8.10", at(1));
      expect(await note({ env: "prod" })).toEqual({
        version: "4.8.10",
        environment: { type: "PRODUCTION", branchName: null },
      });

      // The newest deploy counts: an upgrade clears the note, and 4.9 is still older.
      await f.deploy(production, "4.9.3", at(2));
      expect((await note({ env: "prod" }))?.version).toBe("4.9.3");
      await f.deploy(production, "4.10.0", at(2.5));
      expect(await note({ env: "prod" })).toBeUndefined();

      // A deploy outside the lookback window doesn't count.
      await f.deploy(staging, "4.8.10", at(-365 * 24 * 60));
      expect(await note({ env: "stg" })).toBeUndefined();

      // Prereleases of the minimum and snapshots don't read build variables.
      await f.deploy(staging, "4.10.0-rc.1", at(3));
      expect((await note({ env: "stg" }))?.version).toBe("4.10.0-rc.1");
      await f.deploy(staging, "0.0.0-prerelease-20261201120000", at(4));
      expect((await note({ env: "stg" }))?.version).toBe("0.0.0-prerelease-20261201120000");
      await f.deploy(staging, "4.10.0", at(4.5));
      expect(await note({ env: "stg" })).toBeUndefined();

      // Development has no builds.
      await f.deploy(development, "4.8.10", at(5));
      expect(await note({ env: "dev" })).toBeUndefined();

      // Each branch's newest deploy counts: a newer deploy on another branch doesn't hide it.
      await f.deploy(oldBranch, "4.8.2", at(6));
      await f.deploy(newBranch, "4.10.0", at(7));
      const oldBranchNote = {
        version: "4.8.2",
        environment: { type: "PREVIEW", branchName: oldBranch.branchName },
      };
      expect(await note({ env: "preview" })).toEqual(oldBranchNote);
      expect(await note({ env: "preview", branches: [newBranch.branchName!] })).toBeUndefined();
      expect(await note({ env: "all" })).toEqual(oldBranchNote);

      // The oldest one is named.
      await f.deploy(production, "4.8.1", at(8));
      expect(await note({ env: "all" })).toEqual({
        version: "4.8.1",
        environment: { type: "PRODUCTION", branchName: null },
      });

      // Only environments whose deployments the role can read count.
      expect(
        await note({ env: "all", canReadDeployments: (type) => type !== "PRODUCTION" })
      ).toEqual(oldBranchNote);

      // A deploy without its own CLI version uses its worker's; one with neither is skipped.
      await f.deploy(staging, null, at(9), "4.8.3");
      expect((await note({ env: "stg" }))?.version).toBe("4.8.3");
      await f.deploy(staging, null, at(10), "unknown");
      expect((await note({ env: "stg" }))?.version).toBe("4.8.3");
    }
  );

  postgresTest(
    "the note shows only for environments with a value that builds no longer read",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");
      const preview = await f.environment("PREVIEW");
      const branch = await f.branchOf(preview.id);
      await f.deploy(production, "4.8.10");
      await f.deploy(branch, "4.8.10");
      const note = (options: Parameters<typeof f.list>[0]) =>
        f.list(options).then((result) => result.availabilityOlderCli?.environment.type);

      // Values every build reads anyway: both, Builds only, and Runs only through Secret Proxy.
      await f.create([production.id], "BOTH", RUNS_AND_BUILDS);
      await f.create([production.id], "BUILDS", BUILDS_ONLY);
      await f.create([production.id], "VAULT", RUNS_ONLY);
      await f.toVault(production.id, "VAULT");
      await f.create([preview.id], "INHERITED");
      await f.toVault(preview.id, "INHERITED");
      await f.create([branch.id], "INHERITED", RUNS_ONLY);
      expect(await note({ env: "all" })).toBeUndefined();

      await f.create([production.id], "RUNS", RUNS_ONLY);
      expect(await note({ env: "all" })).toBe("PRODUCTION");
      expect(await note({ env: "preview" })).toBeUndefined();
      // A value the role cannot read does not count.
      expect(await note({ env: "all", canRead: (type) => type !== "PRODUCTION" })).toBeUndefined();

      // A branch reads a Runs only value of its Preview base, so the base's value counts for it.
      await f.create([preview.id], "BASE_RUNS", RUNS_ONLY);
      expect(await note({ env: "preview" })).toBe("PREVIEW");
      expect(await note({ env: "preview", branches: [branch.branchName!] })).toBe("PREVIEW");
      // Unless the branch overrides that key with a value builds read.
      await f.create([branch.id], "BASE_RUNS", RUNS_AND_BUILDS);
      expect(await note({ env: "preview" })).toBeUndefined();
    }
  );

  postgresTest(
    "the CLI version setting drives both the older-CLI check and its label",
    async ({ prisma }) => {
      expect(cliVersionLabel(DEFAULT_ENVVAR_AVAILABILITY_CLI_VERSION)).toBe("CLI v4.10.0");
      expect(cliVersionLabel("4.8.5")).toBe("CLI v4.8.5");

      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");
      await f.create([production.id], "KEY", RUNS_ONLY);
      const note = (cliVersion?: string) =>
        f.list({ env: "prod", cliVersion }).then((result) => result.availabilityOlderCli);

      await f.deploy(production, "4.8.10");
      expect((await note())?.version).toBe("4.8.10");
      expect(await note("4.8.5")).toBeUndefined();
      expect((await note("4.9.0"))?.version).toBe("4.8.10");
    }
  );

  postgresTest(
    "with the availability UI off, the filter and the note are ignored",
    async ({ prisma }) => {
      const f = await setup(prisma, { enabled: false });
      const production = await f.environment("PRODUCTION");
      await f.create([production.id], "BOTH", RUNS_AND_BUILDS);
      await f.create([production.id], "BUILDS", BUILDS_ONLY);
      await f.deploy(production, "4.8.10");

      const result = await f.list({
        availabilityFilter: "builds",
        currentEnvironmentSlug: production.slug,
      });
      expect(result.availabilityEnabled).toBe(false);
      expect(result.availabilityFilter).toBeUndefined();
      expect(result.availabilityOlderCli).toBeUndefined();
      expect(result.environmentVariables.map((row) => row.key).sort()).toEqual(["BOTH", "BUILDS"]);
    }
  );

  postgresTest("a new value opens the list without the availability filter", async ({ prisma }) => {
    const f = await setup(prisma);
    const production = await f.environment("PRODUCTION");
    await f.create([production.id], "NEW_KEY");

    const landing = await viewAfterCreate(prisma, {
      url: `http://localhost/new?env=prod&availability=builds&search=NEW`,
      userId: f.user.id,
      projectId: f.project.id,
      currentEnvironmentSlug: production.slug,
      savedEnvironmentIds: [production.id],
      key: "NEW_KEY",
    });

    expect(landing.url.searchParams.has("availability")).toBe(false);
    expect(landing.url.searchParams.get("search")).toBe("NEW");
  });

  postgresTest("the key panel shows the setting per environment", async ({ prisma }) => {
    const f = await setup(prisma);
    const development = await f.environment("DEVELOPMENT");
    const production = await f.environment("PRODUCTION");
    const preview = await f.environment("PREVIEW");
    const branch = await f.branchOf(preview.id);
    await f.createDevelopmentBuildsOnly(development.id, "KEY");
    await f.create([production.id], "KEY", RUNS_ONLY);
    await f.create([preview.id], "KEY");
    await f.create([branch.id], "KEY", BUILDS_ONLY);
    await f.toVault(preview.id, "KEY");

    const detail = await new EnvironmentVariableKeyPresenter(prisma, prisma).call({
      userId: f.user.id,
      projectId: f.project.id,
      key: "KEY",
      availabilityEnabled: true,
    });

    expect(detail.availabilityEnabled).toBe(true);
    expect(
      detail.environments.map(({ environment, variable }) => [
        environment.type,
        variable?.availability,
      ])
    ).toEqual([
      ["DEVELOPMENT", "none"],
      ["PREVIEW", "runs"],
      ["PRODUCTION", "runs"],
    ]);
    expect(detail.branches.variables.map((variable) => variable.availability)).toEqual(["runs"]);
  });
});
