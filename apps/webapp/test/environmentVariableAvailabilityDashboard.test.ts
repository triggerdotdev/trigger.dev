import { describe, expect, test, vi } from "vitest";

vi.mock("~/db.server", async () => {
  const { $transaction } = await import("@trigger.dev/database");
  type Callback = Parameters<typeof $transaction>[1];
  return {
    prisma: {},
    $replica: {},
    $transaction: (
      client: Parameters<typeof $transaction>[0],
      nameOrFn: string | Callback,
      fnOrOptions?: Callback
    ) => $transaction(client, (typeof nameOrFn === "string" ? fnOrOptions : nameOrFn)!, () => {}),
  };
});

import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient, RuntimeEnvironmentType } from "@trigger.dev/database";
import { z } from "zod";
import { effectiveEnvironmentVariables } from "~/services/secretProxy/variables.server";
import type { EnvironmentVariableAvailability } from "~/v3/environmentVariables/availability";
import { DEFAULT_PROXY_ALLOWED_HEADERS } from "~/services/secretProxy/proxyPolicy";
import {
  AVAILABLE_NOWHERE_MESSAGE,
  availabilityError,
  availabilityFormFields,
  createAvailabilityOptions,
  DEVELOPMENT_BUILDS_ONLY_MESSAGE,
  editAvailability,
  chooseAvailability,
  RUNS_ONLY,
  shownAvailability,
  type AvailabilityChoice,
  startingAvailability,
  VAULT_RUNS_ONLY_MESSAGE,
} from "~/v3/environmentVariables/dashboardAvailability";
import { EnvironmentVariablesRepository } from "~/v3/environmentVariables/environmentVariablesRepository.server";
import { parseEnvironmentVariableForm } from "~/v3/environmentVariables/forms";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const RUNS_AND_BUILDS = { runs: true, builds: true };
const BUILDS_ONLY = { runs: false, builds: true };
const ALLOWED_HOSTS = ["api.example.com"];

/** The form's "Available in" fields as the action parses them. Absent fields are left out. */
function form(fields: Record<string, string>) {
  const formData = new FormData();
  for (const [name, value] of Object.entries(fields)) formData.set(name, value);
  const submission = parseEnvironmentVariableForm(formData, z.object(availabilityFormFields));
  if (submission.status !== "success") throw new Error("The availability fields did not parse");
  return submission.value;
}

const RUNS_ONLY_UNTOUCHED = { availableInRuns: "true", availableInBuilds: "false" };
const BUILDS_ONLY_TOUCHED = {
  availableInRuns: "false",
  availableInBuilds: "true",
  availabilityTouched: "true",
};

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

  /** What the create dialog's action does with the submitted fields. */
  async function createFromDialog(
    environments: Array<{ id: string; type: RuntimeEnvironmentType }>,
    key: string,
    fields: Record<string, string>,
    context: { enabled: boolean; vault?: boolean; value?: string }
  ) {
    const options = createAvailabilityOptions(form(fields), {
      enabled: context.enabled,
      vault: context.vault ?? false,
      environmentTypes: environments.map((env) => env.type),
    });
    if ("error" in options) return { success: false as const, error: options.error };
    return repository.create(project.id, {
      override: true,
      environmentIds: environments.map((env) => env.id),
      variables: [{ key, value: context.value ?? "value" }],
      ...(context.vault && {
        isSecret: true,
        vaultPolicy: { allowedHosts: ALLOWED_HOSTS, allowedHeaders: DEFAULT_PROXY_ALLOWED_HEADERS },
      }),
      ...options,
      lastUpdatedBy,
    });
  }

  async function create(
    environmentIds: string[],
    key: string,
    availability?: { runs: boolean; builds: boolean }
  ) {
    const result = await repository.create(project.id, {
      override: true,
      environmentIds,
      variables: [{ key, value: "value" }],
      availability,
      lastUpdatedBy,
    });
    expect(result).toEqual({ success: true });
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

  async function effective(environmentId: string, key: string) {
    const values = await effectiveEnvironmentVariables(prisma, project.id, environmentId);
    return values.find((value) => value.key === key)?.availability;
  }

  async function valueOf(environmentId: string, key: string) {
    const values = await repository.getVariableValuesForKeys(project.id, [{ environmentId, key }]);
    return [...values.values()][0];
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

  async function setAvailability(
    environmentId: string,
    key: string,
    fields: Record<string, string>,
    environmentType: RuntimeEnvironmentType
  ) {
    const parsed = form(fields);
    const availability = { runs: parsed.availableInRuns, builds: parsed.availableInBuilds };
    const error = availabilityError(availability, [environmentType]);
    if (error) return { success: false as const, error };
    return repository.setAvailability(project.id, {
      id: await variableId(key),
      environmentId,
      availability,
      userId: user.id,
    });
  }

  return {
    prisma,
    project,
    repository,
    lastUpdatedBy,
    environment,
    branchOf,
    createFromDialog,
    create,
    variableId,
    stored,
    effective,
    valueOf,
    toVault,
    setAvailability,
    userId: user.id,
  };
}

describe("the create dialog's Available in setting", () => {
  postgresTest(
    "with the UI off the checkboxes are ignored and new values are available in runs and builds",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");

      expect(
        await f.createFromDialog([production], "OFF", BUILDS_ONLY_TOUCHED, { enabled: false })
      ).toEqual({ success: true });
      expect(await f.stored(production.id, "OFF")).toEqual(RUNS_AND_BUILDS);
    }
  );

  postgresTest(
    "untouched checkboxes set new values only, and touched ones also replace an existing value's setting on Override",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const staging = await f.environment("STAGING");
      const production = await f.environment("PRODUCTION");
      await f.create([production.id], "SHARED", RUNS_AND_BUILDS);

      expect(
        await f.createFromDialog([staging, production], "SHARED", RUNS_ONLY_UNTOUCHED, {
          enabled: true,
        })
      ).toEqual({ success: true });
      expect(await f.stored(staging.id, "SHARED")).toEqual(RUNS_ONLY);
      expect(await f.stored(production.id, "SHARED")).toEqual(RUNS_AND_BUILDS);

      expect(
        await f.createFromDialog([staging, production], "SHARED", BUILDS_ONLY_TOUCHED, {
          enabled: true,
        })
      ).toEqual({ success: true });
      expect(await f.stored(staging.id, "SHARED")).toEqual(BUILDS_ONLY);
      expect(await f.stored(production.id, "SHARED")).toEqual(BUILDS_ONLY);
    }
  );

  postgresTest("a form without the fields stores runs only", async ({ prisma }) => {
    const f = await setup(prisma);
    const production = await f.environment("PRODUCTION");

    expect(await f.createFromDialog([production], "NO_FIELDS", {}, { enabled: true })).toEqual({
      success: true,
    });
    expect(await f.stored(production.id, "NO_FIELDS")).toEqual(RUNS_ONLY);
  });

  postgresTest(
    "a new branch value stores what the dialog shows over its Preview value's setting, and the Preview value's when no setting is sent",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const preview = await f.environment("PREVIEW");
      const branch = await f.branchOf(preview.id);
      for (const key of ["BUILDS_PARENT", "FLAG_OFF", "API"]) {
        await f.create([preview.id], key, BUILDS_ONLY);
      }
      await f.create([preview.id], "RUNS_PARENT", RUNS_ONLY);

      expect(
        await f.createFromDialog([branch], "BUILDS_PARENT", RUNS_ONLY_UNTOUCHED, { enabled: true })
      ).toEqual({ success: true });
      expect(
        await f.createFromDialog(
          [branch],
          "RUNS_PARENT",
          { availableInRuns: "true", availableInBuilds: "true", availabilityTouched: "true" },
          { enabled: true }
        )
      ).toEqual({ success: true });
      expect(
        await f.createFromDialog([branch], "FLAG_OFF", RUNS_ONLY_UNTOUCHED, { enabled: false })
      ).toEqual({ success: true });
      await f.create([branch.id], "API");

      expect(await f.stored(branch.id, "BUILDS_PARENT")).toEqual(RUNS_ONLY);
      expect(await f.stored(branch.id, "RUNS_PARENT")).toEqual(RUNS_AND_BUILDS);
      expect(await f.stored(branch.id, "FLAG_OFF")).toEqual(BUILDS_ONLY);
      expect(await f.stored(branch.id, "API")).toEqual(BUILDS_ONLY);
    }
  );

  postgresTest(
    "a new branch value under a Preview value in Vault stores runs only with untouched checkboxes, and reads runs only either way",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const preview = await f.environment("PREVIEW");
      const branch = await f.branchOf(preview.id);
      for (const key of ["TRIGGER_BUILD_UNTOUCHED", "TOUCHED"]) {
        await f.create([preview.id], key, RUNS_ONLY);
        await f.toVault(preview.id, key);
      }

      expect(
        await f.createFromDialog(
          [branch],
          "TRIGGER_BUILD_UNTOUCHED",
          { availableInRuns: "true", availableInBuilds: "true" },
          { enabled: true }
        )
      ).toEqual({ success: true });
      expect(
        await f.createFromDialog([branch], "TOUCHED", BUILDS_ONLY_TOUCHED, { enabled: true })
      ).toEqual({ success: true });

      expect(await f.stored(branch.id, "TRIGGER_BUILD_UNTOUCHED")).toEqual(RUNS_ONLY);
      expect(await f.effective(branch.id, "TRIGGER_BUILD_UNTOUCHED")).toEqual(RUNS_ONLY);
      expect(await f.effective(branch.id, "TOUCHED")).toEqual(RUNS_ONLY);
    }
  );

  postgresTest(
    "with Agent Vault on the server ignores the checkboxes, for a new value and for one it replaces",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");

      expect(
        await f.createFromDialog([production], "NEW_VAULT", BUILDS_ONLY_TOUCHED, {
          enabled: true,
          vault: true,
        })
      ).toEqual({ success: true });
      expect(await f.stored(production.id, "NEW_VAULT")).toEqual(RUNS_AND_BUILDS);
      expect(await f.effective(production.id, "NEW_VAULT")).toEqual(RUNS_ONLY);

      await f.create([production.id], "SEALED", RUNS_ONLY);
      await f.toVault(production.id, "SEALED");
      expect(
        await f.createFromDialog([production], "SEALED", BUILDS_ONLY_TOUCHED, { enabled: true })
      ).toEqual({ success: true });
      expect(await f.stored(production.id, "SEALED")).toEqual(RUNS_ONLY);
      expect(await f.effective(production.id, "SEALED")).toEqual(RUNS_ONLY);
    }
  );

  test("refuses both unticked, and Builds only with Development among the targets", () => {
    const options = (fields: Record<string, string>, environmentTypes: RuntimeEnvironmentType[]) =>
      createAvailabilityOptions(form(fields), { enabled: true, vault: false, environmentTypes });

    expect(
      options(
        { availableInRuns: "false", availableInBuilds: "false", availabilityTouched: "true" },
        ["PRODUCTION"]
      )
    ).toEqual({ error: AVAILABLE_NOWHERE_MESSAGE });
    expect(options(BUILDS_ONLY_TOUCHED, ["DEVELOPMENT", "PRODUCTION"])).toEqual({
      error: DEVELOPMENT_BUILDS_ONLY_MESSAGE,
    });
    expect(
      options({ availableInRuns: "false", availableInBuilds: "false" }, ["DEVELOPMENT"])
    ).toEqual({ error: DEVELOPMENT_BUILDS_ONLY_MESSAGE });
  });

  // Catches: an explicit choice dropped on Override, or a reverted click turned into one, when a
  // key typed before or after it moves the default.
  test("clicks and keys reach Override as the dialog shows them", () => {
    const plain = startingAvailability(["API_KEY"]);
    const build = startingAvailability(["TRIGGER_BUILD_TOKEN"]);
    // Replays the dialog: each step's keys give the default, a click toggles one box.
    const submit = (
      steps: Array<{ keys: EnvironmentVariableAvailability; click?: "runs" | "builds" }>
    ) => {
      let choice: AvailabilityChoice = {};
      let keys = plain;
      for (const step of steps) {
        keys = step.keys;
        if (step.click) {
          const shown = shownAvailability(choice, keys);
          choice = chooseAvailability(choice, { [step.click]: !shown[step.click] }, keys);
        }
      }
      const shown = shownAvailability(choice, keys);
      return createAvailabilityOptions(
        form({
          availableInRuns: String(shown.runs),
          availableInBuilds: String(shown.builds),
          ...(Object.keys(choice).length > 0 && { availabilityTouched: "true" }),
        }),
        { enabled: true, vault: false, environmentTypes: ["PRODUCTION"] }
      );
    };

    // Builds ticked and unticked, then a TRIGGER_BUILD_ key: existing values keep theirs.
    expect(
      submit([{ keys: plain, click: "builds" }, { keys: plain, click: "builds" }, { keys: build }])
    ).toEqual({ newValueAvailability: RUNS_AND_BUILDS });
    // Builds ticked, then a TRIGGER_BUILD_ key.
    expect(submit([{ keys: plain, click: "builds" }, { keys: build }])).toEqual({
      availability: RUNS_AND_BUILDS,
    });
    // Builds ticked, a TRIGGER_BUILD_ key, then Builds unticked.
    expect(
      submit([
        { keys: plain, click: "builds" },
        { keys: build, click: "builds" },
      ])
    ).toEqual({
      availability: RUNS_ONLY,
    });
    // Builds unticked on a TRIGGER_BUILD_ key, then an ordinary key.
    expect(submit([{ keys: build, click: "builds" }, { keys: plain }])).toEqual({
      availability: RUNS_ONLY,
    });
    // Builds ticked, a TRIGGER_BUILD_ key, then Runs off and on again.
    expect(
      submit([
        { keys: plain, click: "builds" },
        { keys: build, click: "runs" },
        { keys: build, click: "runs" },
      ])
    ).toEqual({ availability: RUNS_AND_BUILDS });
  });

  test("starts with Builds ticked only when every key is a TRIGGER_BUILD_ name", () => {
    expect(startingAvailability(["TRIGGER_BUILD_TOKEN", ""])).toEqual(RUNS_AND_BUILDS);
    expect(startingAvailability(["TRIGGER_BUILD_TOKEN", "API_KEY"])).toEqual(RUNS_ONLY);
    expect(startingAvailability([""])).toEqual(RUNS_ONLY);
  });
});

describe("the edit dialog's Available in setting", () => {
  postgresTest(
    "the setting's own action changes the setting and leaves the value and its kind",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");
      const created = await f.repository.create(f.project.id, {
        override: true,
        environmentIds: [production.id],
        variables: [{ key: "TOKEN", value: "original" }],
        isSecret: true,
        lastUpdatedBy: f.lastUpdatedBy,
      });
      expect(created).toEqual({ success: true });

      expect(
        await f.setAvailability(production.id, "TOKEN", BUILDS_ONLY_TOUCHED, "PRODUCTION")
      ).toEqual({ success: true });

      expect(await f.stored(production.id, "TOKEN")).toEqual(BUILDS_ONLY);
      expect(await f.valueOf(production.id, "TOKEN")).toBe("original");
      const value = await prisma.environmentVariableValue.findFirstOrThrow({
        where: { environmentId: production.id, variable: { key: "TOKEN" } },
        select: { isSecret: true, version: true },
      });
      expect(value).toEqual({ isSecret: true, version: 2 });
    }
  );

  postgresTest(
    "the setting's own action refuses a value in Vault, directly or through its Preview value",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const preview = await f.environment("PREVIEW");
      const branch = await prisma.runtimeEnvironment.update({
        where: { id: (await f.environment("PREVIEW")).id },
        data: { parentEnvironmentId: preview.id, branchName: "feature" },
      });
      await f.create([preview.id], "SEALED", RUNS_ONLY);
      await f.create([branch.id], "SEALED", RUNS_ONLY);
      await f.toVault(preview.id, "SEALED");

      for (const environmentId of [preview.id, branch.id]) {
        expect(
          await f.setAvailability(
            environmentId,
            "SEALED",
            { availableInRuns: "true", availableInBuilds: "true" },
            "PREVIEW"
          )
        ).toEqual({ success: false, error: VAULT_RUNS_ONLY_MESSAGE });
        expect(await f.stored(environmentId, "SEALED")).toEqual(RUNS_ONLY);
      }
    }
  );

  postgresTest("refuses both unticked, and Builds only in Development", async ({ prisma }) => {
    const f = await setup(prisma);
    const development = await f.environment("DEVELOPMENT");
    const production = await f.environment("PRODUCTION");
    await f.create([development.id], "DEV", RUNS_ONLY);
    await f.create([production.id], "PROD", RUNS_ONLY);

    expect(
      await f.setAvailability(
        production.id,
        "PROD",
        { availableInRuns: "false", availableInBuilds: "false" },
        "PRODUCTION"
      )
    ).toEqual({ success: false, error: AVAILABLE_NOWHERE_MESSAGE });
    expect(
      await f.setAvailability(development.id, "DEV", BUILDS_ONLY_TOUCHED, "DEVELOPMENT")
    ).toEqual({ success: false, error: DEVELOPMENT_BUILDS_ONLY_MESSAGE });
    expect(await f.stored(production.id, "PROD")).toEqual(RUNS_ONLY);
    expect(await f.stored(development.id, "DEV")).toEqual(RUNS_ONLY);
  });

  postgresTest(
    "saving a new value with a changed setting writes both, and an untouched setting or one sent with the UI off is left alone",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const production = await f.environment("PRODUCTION");
      await f.create([production.id], "EDITED", RUNS_ONLY);
      const id = await f.variableId("EDITED");

      const edit = async (fields: Record<string, string>, enabled: boolean, value: string) => {
        const setting = editAvailability(form(fields), {
          enabled,
          environmentType: "PRODUCTION",
        });
        if ("error" in setting) throw new Error(setting.error);
        return f.repository.editValue(f.project.id, {
          id,
          environmentId: production.id,
          value,
          availability: setting.availability,
          lastUpdatedBy: f.lastUpdatedBy,
        });
      };

      expect(await edit(BUILDS_ONLY_TOUCHED, false, "flag-off")).toEqual({ success: true });
      expect(await f.stored(production.id, "EDITED")).toEqual(RUNS_ONLY);

      expect(
        await edit({ availableInRuns: "false", availableInBuilds: "true" }, true, "untouched")
      ).toEqual({ success: true });
      expect(await f.stored(production.id, "EDITED")).toEqual(RUNS_ONLY);

      expect(await edit(BUILDS_ONLY_TOUCHED, true, "both")).toEqual({ success: true });
      expect(await f.stored(production.id, "EDITED")).toEqual(BUILDS_ONLY);
      expect(await f.valueOf(production.id, "EDITED")).toBe("both");
    }
  );

  postgresTest("saving a Vault value's new value with a setting is refused", async ({ prisma }) => {
    const f = await setup(prisma);
    const production = await f.environment("PRODUCTION");
    await f.create([production.id], "SEALED", RUNS_ONLY);
    await f.toVault(production.id, "SEALED");

    const result = await f.repository.editValue(f.project.id, {
      id: await f.variableId("SEALED"),
      environmentId: production.id,
      value: "rotated",
      availability: { runs: true, builds: true },
      lastUpdatedBy: f.lastUpdatedBy,
    });

    expect(result).toEqual({ success: false, error: VAULT_RUNS_ONLY_MESSAGE });
    expect(await f.stored(production.id, "SEALED")).toEqual(RUNS_ONLY);
    const value = await prisma.environmentVariableValue.findFirstOrThrow({
      where: { environmentId: production.id, variable: { key: "SEALED" } },
      select: { version: true },
    });
    expect(value.version).toBe(2);
  });
});

describe("a dashboard copy out of Development", () => {
  postgresTest(
    "with the UI on a new value gets runs only, a Builds only value stays Builds only, and an existing value keeps its setting",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const development = await f.environment("DEVELOPMENT");
      const production = await f.environment("PRODUCTION");
      await f.create([development.id], "PLAIN_NEW", RUNS_AND_BUILDS);
      await f.create([development.id], "BUILDS_NEW", RUNS_ONLY);
      // Stored before Development refused Builds only values.
      await prisma.environmentVariableValue.updateMany({
        where: { environmentId: development.id, variableId: await f.variableId("BUILDS_NEW") },
        data: { availableInRuns: false, availableInBuilds: true },
      });
      await f.create([development.id], "PLAIN_OVER", RUNS_ONLY);
      await f.create([production.id], "PLAIN_OVER", RUNS_AND_BUILDS);
      const keys = ["PLAIN_NEW", "BUILDS_NEW", "PLAIN_OVER"];

      const result = await f.repository.copyValues(f.project.id, {
        sourceEnvironmentId: development.id,
        targetEnvironmentId: production.id,
        variableIds: await Promise.all(keys.map(f.variableId)),
        newValueAvailability: RUNS_ONLY,
        lastUpdatedBy: f.lastUpdatedBy,
      });

      expect(result).toMatchObject({ success: true });
      expect(await f.stored(production.id, "PLAIN_NEW")).toEqual(RUNS_ONLY);
      expect(await f.stored(production.id, "BUILDS_NEW")).toEqual(BUILDS_ONLY);
      expect(await f.stored(production.id, "PLAIN_OVER")).toEqual(RUNS_AND_BUILDS);

      // Into a branch, the dashboard default wins over the Preview value's setting too.
      const preview = await f.environment("PREVIEW");
      const branch = await f.branchOf(preview.id);
      await f.create([preview.id], "PLAIN_NEW", BUILDS_ONLY);
      await f.repository.copyValues(f.project.id, {
        sourceEnvironmentId: development.id,
        targetEnvironmentId: branch.id,
        variableIds: [await f.variableId("PLAIN_NEW")],
        newValueAvailability: RUNS_ONLY,
        lastUpdatedBy: f.lastUpdatedBy,
      });
      expect(await f.stored(branch.id, "PLAIN_NEW")).toEqual(RUNS_ONLY);
    }
  );
});
