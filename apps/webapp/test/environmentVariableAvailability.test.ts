import { readFile } from "node:fs/promises";
import { postgresTest } from "@internal/testcontainers";
import { describe, expect, vi } from "vitest";
import type { PrismaClient, RuntimeEnvironmentType } from "@trigger.dev/database";
import { Client } from "pg";
import { effectiveEnvironmentVariables } from "~/services/secretProxy/variables.server";
import type { EnvironmentVariableAvailability } from "~/v3/environmentVariables/availability";
import { EnvironmentVariablesRepository } from "~/v3/environmentVariables/environmentVariablesRepository.server";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const RUNS_AND_BUILDS = { runs: true, builds: true };
const RUNS_ONLY = { runs: true, builds: false };
const BUILDS_ONLY = { runs: false, builds: true };
const ALLOWED_HOSTS = ["api.example.com"];

async function setup(prisma: PrismaClient) {
  const { user, organization, project } = await createTestOrgProjectWithMember(prisma);
  await prisma.project.update({ where: { id: project.id }, data: { secretProxyEnabled: true } });
  const environment = (type: RuntimeEnvironmentType) =>
    createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type,
    });
  const branchOf = async (parentEnvironmentId: string) => {
    const branch = await environment("PREVIEW");
    return prisma.runtimeEnvironment.update({
      where: { id: branch.id },
      data: { parentEnvironmentId, branchName: `branch-${branch.id}` },
    });
  };
  const repository = new EnvironmentVariablesRepository(prisma, prisma);
  const lastUpdatedBy = { type: "user" as const, userId: user.id };

  async function create(
    environmentIds: string[],
    key: string,
    options: { availability?: EnvironmentVariableAvailability; value?: string } = {}
  ) {
    return repository.create(project.id, {
      override: true,
      environmentIds,
      variables: [{ key, value: options.value ?? "value" }],
      availability: options.availability,
      lastUpdatedBy,
    });
  }

  async function variableId(key: string) {
    return (
      await prisma.environmentVariable.findFirstOrThrow({ where: { projectId: project.id, key } })
    ).id;
  }

  async function stored(environmentId: string, key: string) {
    const value = await prisma.environmentVariableValue.findFirstOrThrow({
      where: { environmentId, variable: { projectId: project.id, key } },
      select: { availableInRuns: true, availableInBuilds: true },
    });
    return { runs: value.availableInRuns, builds: value.availableInBuilds };
  }

  /** Writes a setting the repository refuses, as a value stored before that rule would have. */
  async function setStored(
    environmentId: string,
    key: string,
    availability: EnvironmentVariableAvailability
  ) {
    await prisma.environmentVariableValue.updateMany({
      where: { environmentId, variable: { projectId: project.id, key } },
      data: { availableInRuns: availability.runs, availableInBuilds: availability.builds },
    });
  }

  async function effective(environmentId: string, key: string) {
    const values = await effectiveEnvironmentVariables(prisma, project.id, environmentId);
    return values.find((value) => value.key === key)?.availability;
  }

  async function toVault(environmentId: string, key: string) {
    const result = await repository.saveVaultValue(project.id, {
      id: await variableId(key),
      environmentId,
      policy: { allowedHosts: ALLOWED_HOSTS },
      userId: user.id,
    });
    expect(result).toEqual({ success: true });
  }

  return {
    project,
    repository,
    lastUpdatedBy,
    environment,
    branchOf,
    create,
    variableId,
    stored,
    setStored,
    effective,
    toVault,
    userId: user.id,
  };
}

describe("environment variable availability", () => {
  postgresTest(
    "the migration makes existing values available in runs and builds without rewriting the table",
    async ({ prisma, postgresContainer }) => {
      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");
      expect(await f.create([production.id], "EXISTING")).toEqual({ success: true });

      const client = new Client({ connectionString: postgresContainer.getConnectionUri() });
      await client.connect();
      try {
        await client.query(
          `ALTER TABLE "EnvironmentVariableValue" DROP COLUMN "availableInRuns", DROP COLUMN "availableInBuilds"`
        );
        const relfilenode = async () =>
          (
            await client.query(
              `SELECT relfilenode FROM pg_class WHERE oid = '"EnvironmentVariableValue"'::regclass`
            )
          ).rows[0].relfilenode;
        const before = await relfilenode();

        const migration = await readFile(
          new URL(
            "../../../internal-packages/database/prisma/migrations/20261130180000_add_environment_variable_value_availability/migration.sql",
            import.meta.url
          ),
          "utf8"
        );
        // Twice: a migration re-run after a partial apply must succeed.
        for (const sql of [migration, migration]) {
          await client.query(sql);
          expect((await client.query("SHOW lock_timeout")).rows).toEqual([{ lock_timeout: "0" }]);
        }

        expect(await relfilenode(), "the table was rewritten").toBe(before);
        const constraint = await client.query(
          `SELECT convalidated FROM pg_constraint WHERE conname = 'EnvironmentVariableValue_available_somewhere_check'`
        );
        expect(constraint.rows).toEqual([{ convalidated: false }]);
        expect(await f.stored(production.id, "EXISTING")).toEqual(RUNS_AND_BUILDS);
        await expect(
          client.query(
            `UPDATE "EnvironmentVariableValue" SET "availableInRuns" = false, "availableInBuilds" = false`
          )
        ).rejects.toMatchObject({ code: "23514" });
      } finally {
        await client.end();
      }
    }
  );

  postgresTest(
    "a value created without a setting is available in runs and builds",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");

      expect(await f.create([production.id], "PLAIN")).toEqual({ success: true });

      expect(await f.stored(production.id, "PLAIN")).toEqual(RUNS_AND_BUILDS);
      expect(await f.effective(production.id, "PLAIN")).toEqual(RUNS_AND_BUILDS);
    }
  );

  postgresTest(
    "create and edit refuse a value available nowhere and write nothing",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");
      const nowhere = { runs: false, builds: false };

      const created = await f.create([production.id], "NOWHERE", { availability: nowhere });
      expect(created).toMatchObject({ success: false });
      expect(await prisma.environmentVariable.count({ where: { projectId: f.project.id } })).toBe(
        0
      );

      await f.create([production.id], "SET", { availability: BUILDS_ONLY });
      const edited = await f.repository.edit(f.project.id, {
        id: await f.variableId("SET"),
        values: [{ environmentId: production.id, value: "changed" }],
        availability: nowhere,
      });
      expect(edited).toMatchObject({ success: false });
      expect(await f.stored(production.id, "SET")).toEqual(BUILDS_ONLY);
    }
  );

  postgresTest(
    "create stores the setting, an override replaces it and a write without one keeps it",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");

      await f.create([production.id], "TOKEN", { availability: BUILDS_ONLY });
      expect(await f.stored(production.id, "TOKEN")).toEqual(BUILDS_ONLY);
      expect(await f.effective(production.id, "TOKEN")).toEqual(BUILDS_ONLY);

      // Same value, new setting: still written.
      await f.create([production.id], "TOKEN", { availability: RUNS_ONLY });
      expect(await f.stored(production.id, "TOKEN")).toEqual(RUNS_ONLY);

      await f.create([production.id], "TOKEN", { value: "new value" });
      expect(await f.stored(production.id, "TOKEN")).toEqual(RUNS_ONLY);
    }
  );

  postgresTest("edit carries the setting, and keeps it when none is sent", async ({ prisma }) => {
    const f = await setup(prisma);
    const production = await f.environment("PRODUCTION");
    const staging = await f.environment("STAGING");
    await f.create([production.id], "TOKEN");
    const id = await f.variableId("TOKEN");

    expect(
      await f.repository.edit(f.project.id, {
        id,
        values: [
          { environmentId: production.id, value: "value" },
          { environmentId: staging.id, value: "new in staging" },
        ],
        availability: BUILDS_ONLY,
      })
    ).toEqual({ success: true });
    expect(await f.stored(production.id, "TOKEN")).toEqual(BUILDS_ONLY);
    expect(await f.stored(staging.id, "TOKEN")).toEqual(BUILDS_ONLY);

    await f.repository.edit(f.project.id, {
      id,
      values: [{ environmentId: production.id, value: "changed" }],
    });
    expect(await f.stored(production.id, "TOKEN")).toEqual(BUILDS_ONLY);
  });

  postgresTest(
    "Development is never available in builds, so a Builds only value there reaches nothing",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const development = await f.environment("DEVELOPMENT");
      const branch = await prisma.runtimeEnvironment.update({
        where: { id: (await f.environment("DEVELOPMENT")).id },
        data: { parentEnvironmentId: development.id, branchName: "dev-branch" },
      });

      await f.create([development.id], "BOTH");
      await f.create([development.id], "RUNS", { availability: RUNS_ONLY });
      expect(
        await f.create([development.id], "BUILDS", { availability: BUILDS_ONLY })
      ).toMatchObject({
        success: false,
        error: "Development has no builds, so a value there must be available in runs.",
      });
      await f.create([development.id], "BUILDS");
      await f.setStored(development.id, "BUILDS", BUILDS_ONLY);
      await f.create([branch.id], "BUILDS");

      expect(await f.effective(development.id, "BOTH")).toEqual(RUNS_ONLY);
      expect(await f.effective(development.id, "RUNS")).toEqual(RUNS_ONLY);
      expect(await f.effective(development.id, "BUILDS")).toEqual({ runs: false, builds: false });
      expect(await f.stored(branch.id, "BUILDS")).toEqual(BUILDS_ONLY);
      expect(await f.effective(branch.id, "BUILDS")).toEqual({ runs: false, builds: false });
    }
  );

  postgresTest(
    "a value in Vault is runs only, and moving it in leaves its stored setting alone",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");
      await f.create([production.id], "TOKEN", { availability: BUILDS_ONLY });

      await f.toVault(production.id, "TOKEN");

      expect(await f.effective(production.id, "TOKEN")).toEqual(RUNS_ONLY);
      expect(await f.stored(production.id, "TOKEN")).toEqual(BUILDS_ONLY);

      // An override of a Vault value ignores the sent setting.
      await f.create([production.id], "TOKEN", { availability: RUNS_AND_BUILDS, value: "rotated" });
      expect(await f.stored(production.id, "TOKEN")).toEqual(BUILDS_ONLY);
      expect(await f.effective(production.id, "TOKEN")).toEqual(RUNS_ONLY);

      expect(
        await f.repository.edit(f.project.id, {
          id: await f.variableId("TOKEN"),
          values: [{ environmentId: production.id, value: "edited" }],
          availability: RUNS_AND_BUILDS,
        })
      ).toEqual({ success: true });
      expect(await f.stored(production.id, "TOKEN")).toEqual(BUILDS_ONLY);
    }
  );

  postgresTest(
    "a branch value under a Vault Preview value is runs only, whatever it stores",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const preview = await f.environment("PREVIEW");
      const branch = await f.branchOf(preview.id);
      await f.create([preview.id], "TOKEN");
      await f.create([branch.id], "TOKEN", { availability: RUNS_AND_BUILDS });

      await f.toVault(preview.id, "TOKEN");

      expect(await f.stored(branch.id, "TOKEN")).toEqual(RUNS_AND_BUILDS);
      expect(await f.effective(branch.id, "TOKEN")).toEqual(RUNS_ONLY);
    }
  );

  postgresTest("a value taken out of Vault is stored as runs only", async ({ prisma }) => {
    const f = await setup(prisma);
    const production = await f.environment("PRODUCTION");
    await f.create([production.id], "TOKEN");
    await f.toVault(production.id, "TOKEN");

    const result = await f.repository.removeFromVault(f.project.id, {
      id: await f.variableId("TOKEN"),
      environmentId: production.id,
      userId: f.userId,
    });

    expect(result).toEqual({ success: true });
    expect(await f.stored(production.id, "TOKEN")).toEqual(RUNS_ONLY);
    expect(await f.effective(production.id, "TOKEN")).toEqual(RUNS_ONLY);
  });

  postgresTest(
    "a branch value under a Preview value that leaves Vault stays out of builds",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const preview = await f.environment("PREVIEW");
      const branch = await f.branchOf(preview.id);
      await f.create([preview.id], "TOKEN");
      await f.create([branch.id], "TOKEN", { availability: RUNS_AND_BUILDS });
      await f.toVault(preview.id, "TOKEN");

      const removed = await f.repository.removeFromVault(f.project.id, {
        id: await f.variableId("TOKEN"),
        environmentId: preview.id,
        userId: f.userId,
      });
      expect(removed).toEqual({ success: true });
      expect(await f.effective(preview.id, "TOKEN")).toEqual(RUNS_ONLY);
      expect(await f.effective(branch.id, "TOKEN")).toEqual(RUNS_ONLY);

      // The branch value stays in Vault on its own; taking it out stores runs only.
      const branchRemoved = await f.repository.removeFromVault(f.project.id, {
        id: await f.variableId("TOKEN"),
        environmentId: branch.id,
        userId: f.userId,
      });
      expect(branchRemoved).toEqual({ success: true });
      expect(await f.stored(branch.id, "TOKEN")).toEqual(RUNS_ONLY);
      expect(await f.effective(branch.id, "TOKEN")).toEqual(RUNS_ONLY);
    }
  );

  postgresTest(
    "a branch value stays out of builds when its Vault Preview value is deleted",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const preview = await f.environment("PREVIEW");
      const branch = await f.branchOf(preview.id);
      await f.create([preview.id], "TOKEN");
      await f.create([branch.id], "TOKEN", { availability: RUNS_AND_BUILDS });
      await f.toVault(preview.id, "TOKEN");

      expect(
        await f.repository.deleteValue(f.project.id, {
          id: await f.variableId("TOKEN"),
          environmentId: preview.id,
        })
      ).toEqual({ success: true });

      expect(await f.stored(branch.id, "TOKEN")).toEqual(RUNS_AND_BUILDS);
      expect(await f.effective(branch.id, "TOKEN")).toEqual(RUNS_ONLY);
    }
  );

  postgresTest("a new branch value starts with its Preview value's setting", async ({ prisma }) => {
    const f = await setup(prisma);
    const preview = await f.environment("PREVIEW");
    const branch = await f.branchOf(preview.id);
    const otherBranch = await f.branchOf(preview.id);
    await f.create([preview.id], "BUILD_TOKEN", { availability: BUILDS_ONLY });
    await f.create([preview.id], "VAULT_TOKEN");
    await f.toVault(preview.id, "VAULT_TOKEN");

    await f.create([branch.id], "BUILD_TOKEN");
    await f.create([branch.id], "VAULT_TOKEN");
    await f.create([branch.id], "BRANCH_ONLY");
    expect(await f.stored(branch.id, "BUILD_TOKEN")).toEqual(BUILDS_ONLY);
    expect(await f.stored(branch.id, "VAULT_TOKEN")).toEqual(RUNS_ONLY);
    expect(await f.stored(branch.id, "BRANCH_ONLY")).toEqual(RUNS_AND_BUILDS);

    // Through edit too, and a sent setting wins over the parent's.
    await f.repository.edit(f.project.id, {
      id: await f.variableId("BUILD_TOKEN"),
      values: [{ environmentId: otherBranch.id, value: "value" }],
    });
    expect(await f.stored(otherBranch.id, "BUILD_TOKEN")).toEqual(BUILDS_ONLY);
    await f.create([otherBranch.id], "VAULT_TOKEN", { availability: RUNS_AND_BUILDS });
    expect(await f.stored(otherBranch.id, "VAULT_TOKEN")).toEqual(RUNS_AND_BUILDS);
  });

  postgresTest("copy carries the setting, except into Vault", async ({ prisma }) => {
    const f = await setup(prisma);
    const staging = await f.environment("STAGING");
    const production = await f.environment("PRODUCTION");
    await f.create([staging.id], "NEW", { availability: BUILDS_ONLY });
    await f.create([staging.id], "EXISTING", { availability: RUNS_ONLY });
    await f.create([production.id], "EXISTING");
    await f.create([staging.id], "VAULT", { availability: BUILDS_ONLY });
    await f.toVault(staging.id, "VAULT");

    const result = await f.repository.copyValues(f.project.id, {
      sourceEnvironmentId: staging.id,
      targetEnvironmentId: production.id,
      variableIds: await Promise.all(["NEW", "EXISTING", "VAULT"].map(f.variableId)),
      lastUpdatedBy: f.lastUpdatedBy,
    });

    expect(result).toMatchObject({ success: true });
    expect(await f.stored(production.id, "NEW")).toEqual(BUILDS_ONLY);
    expect(await f.stored(production.id, "EXISTING")).toEqual(RUNS_ONLY);
    expect(await f.stored(production.id, "VAULT")).toEqual(RUNS_AND_BUILDS);
    expect(await f.effective(production.id, "VAULT")).toEqual(RUNS_ONLY);
  });

  postgresTest(
    "a copy out of Development keeps a Builds only value out of runs, and otherwise keeps the target's setting",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const development = await f.environment("DEVELOPMENT");
      const production = await f.environment("PRODUCTION");
      await f.create([development.id], "BUILDS_NEW");
      await f.setStored(development.id, "BUILDS_NEW", BUILDS_ONLY);
      await f.create([development.id], "BUILDS_OVER");
      await f.setStored(development.id, "BUILDS_OVER", BUILDS_ONLY);
      await f.create([production.id], "BUILDS_OVER", { availability: RUNS_ONLY });
      await f.create([development.id], "PLAIN_NEW");
      await f.create([development.id], "PLAIN_OVER", { availability: RUNS_ONLY });
      await f.create([production.id], "PLAIN_OVER", { availability: BUILDS_ONLY });
      const keys = ["BUILDS_NEW", "BUILDS_OVER", "PLAIN_NEW", "PLAIN_OVER"];

      const result = await f.repository.copyValues(f.project.id, {
        sourceEnvironmentId: development.id,
        targetEnvironmentId: production.id,
        variableIds: await Promise.all(keys.map(f.variableId)),
        lastUpdatedBy: f.lastUpdatedBy,
      });

      expect(result).toMatchObject({ success: true });
      expect(await f.stored(production.id, "BUILDS_NEW")).toEqual(BUILDS_ONLY);
      expect(await f.stored(production.id, "BUILDS_OVER")).toEqual(BUILDS_ONLY);
      expect(await f.stored(production.id, "PLAIN_NEW")).toEqual(RUNS_AND_BUILDS);
      expect(await f.stored(production.id, "PLAIN_OVER")).toEqual(BUILDS_ONLY);

      // A new branch value starts with its Preview value's setting instead.
      const preview = await f.environment("PREVIEW");
      const branch = await f.branchOf(preview.id);
      await f.create([preview.id], "PLAIN_NEW", { availability: BUILDS_ONLY });
      await f.repository.copyValues(f.project.id, {
        sourceEnvironmentId: development.id,
        targetEnvironmentId: branch.id,
        variableIds: [await f.variableId("PLAIN_NEW")],
        lastUpdatedBy: f.lastUpdatedBy,
      });
      expect(await f.stored(branch.id, "PLAIN_NEW")).toEqual(BUILDS_ONLY);
    }
  );

  postgresTest(
    "a copy into Development of a value not in runs stores it as Runs only, and others keep their setting",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");
      const development = await f.environment("DEVELOPMENT");
      await f.create([production.id], "BUILDS_NEW", { availability: BUILDS_ONLY });
      await f.create([production.id], "BUILDS_OVER", { availability: BUILDS_ONLY });
      await f.create([development.id], "BUILDS_OVER", { availability: RUNS_AND_BUILDS });
      await f.create([production.id], "BOTH_NEW");
      const keys = ["BUILDS_NEW", "BUILDS_OVER", "BOTH_NEW"];

      const result = await f.repository.copyValues(f.project.id, {
        sourceEnvironmentId: production.id,
        targetEnvironmentId: development.id,
        variableIds: await Promise.all(keys.map(f.variableId)),
        lastUpdatedBy: f.lastUpdatedBy,
      });

      expect(result).toMatchObject({ success: true });
      expect(await f.stored(development.id, "BUILDS_NEW")).toEqual(RUNS_ONLY);
      expect(await f.stored(development.id, "BUILDS_OVER")).toEqual(RUNS_ONLY);
      expect(await f.stored(development.id, "BOTH_NEW")).toEqual(RUNS_AND_BUILDS);
      expect(await f.stored(production.id, "BUILDS_NEW")).toEqual(BUILDS_ONLY);
    }
  );
});
