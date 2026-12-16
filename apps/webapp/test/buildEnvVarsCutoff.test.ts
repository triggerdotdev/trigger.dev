import { containerTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import type { RoleBaseAccessController } from "@trigger.dev/rbac";
import { describe, expect, it, vi } from "vitest";
import { createEnvironmentApiKey, updateEnvironmentApiKeyAccess } from "~/models/api-key.server";
import type { ApiKeyTelemetry } from "~/services/apiKeyTelemetry.server";
import {
  apiKeyPresetOptionsFor,
  buildEnvVarsCutoffFor,
  parseBuildEnvVarsCutoff,
} from "~/v3/buildEnvVarsCutoff.server";
import {
  apiKeyPresetOptions,
  organizationApiKeyAccessOptions,
} from "~/v3/buildEnvVarsCutoffInstance.server";
import { FEATURE_FLAG } from "~/v3/featureFlags";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";

// Unread by the cutoff: set so a cutoff that waits for the CLI enforcement date fails these tests.
vi.hoisted(() => {
  process.env.DEPLOY_MIN_CLI_VERSION = "4.5.0";
  process.env.DEPLOY_MIN_CLI_VERSION_ENFORCED_FROM = "2099-01-01T00:00:00Z";
});

vi.setConfig({ testTimeout: 60_000 });

const cutoff = new Date("2027-01-15T00:00:00.000Z");
const before = new Date("2027-01-14T23:59:59.000Z");
const later = "2027-03-01T00:00:00.000Z";
const org = (flags: Record<string, unknown> = {}) => ({ featureFlags: flags });
const keysFrom = (date: unknown) => org({ [FEATURE_FLAG.deployKeysBuildEnvVarsOnlyFrom]: date });
const buildOnly = (flags: { featureFlags: unknown }, at: Date | undefined, now: Date) =>
  apiKeyPresetOptionsFor(flags, at, { now }).deployReadsBuildEnvVarsOnly;

describe("parseBuildEnvVarsCutoff", () => {
  // Catches: a typo in the env var turning on the cutoff, or an unset var read as a date.
  it("is off when unset, blank or not an ISO datetime", () => {
    for (const raw of [undefined, "", "  ", "15/01/2027", "soon"]) {
      expect(parseBuildEnvVarsCutoff(raw), String(raw)).toBeUndefined();
    }
    expect(parseBuildEnvVarsCutoff(" 2027-01-15T00:00:00Z ")).toEqual(cutoff);
  });
});

describe("apiKeyPresetOptionsFor", () => {
  // Catches: comparing against the wrong side of the cutoff instant.
  it("reads build variables only from the cutoff", () => {
    expect(buildOnly(org(), cutoff, before)).toBe(false);
    expect(buildOnly(org(), cutoff, cutoff)).toBe(true);
  });

  // Catches: an org flag turning the cutoff on when the env var is unset.
  it("never changes the preset without the env var", () => {
    expect(buildOnly(keysFrom(later), undefined, new Date("2030-01-01"))).toBe(false);
  });

  // Catches: the org flag pulling the cutoff earlier, or a malformed flag exempting the org.
  it("lets the org flag only move the cutoff later", () => {
    expect(buildEnvVarsCutoffFor(keysFrom(later), cutoff)).toEqual(new Date(later));
    expect(buildEnvVarsCutoffFor(keysFrom("2026-12-01T00:00:00Z"), cutoff)).toEqual(cutoff);
    expect(buildEnvVarsCutoffFor(keysFrom("soon"), cutoff)).toEqual(cutoff);
    expect(buildEnvVarsCutoffFor({ featureFlags: null }, cutoff)).toEqual(cutoff);
    expect(buildOnly(keysFrom(later), cutoff, new Date("2027-02-01T00:00:00Z"))).toBe(false);
    expect(buildOnly(keysFrom(later), cutoff, new Date(later))).toBe(true);
  });
});

const telemetryRecorder: ApiKeyTelemetry = {
  recordOperation: () => {},
  recordPublicTokenMint: () => {},
};

function policyController(): Pick<RoleBaseAccessController, "prepareApiKeyPolicy"> {
  return {
    prepareApiKeyPolicy: vi.fn(async ({ presetId }) => ({
      ok: true as const,
      policy: { presetId, scopes: ["read:deployments"] },
    })),
  };
}

async function setup(
  prisma: PrismaClient,
  featureFlags?: Record<string, string>,
  type: "PRODUCTION" | "DEVELOPMENT" = "PRODUCTION"
) {
  const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
  if (featureFlags) {
    await prisma.organization.update({ where: { id: organization.id }, data: { featureFlags } });
  }
  const environment = await createRuntimeEnvironment(prisma, {
    projectId: project.id,
    organizationId: organization.id,
    type,
    slug: uniqueId(type === "PRODUCTION" ? "prod" : "dev"),
    // A Development environment belongs to its member.
    orgMemberId:
      type === "DEVELOPMENT"
        ? (
            await prisma.orgMember.findFirstOrThrow({
              where: { organizationId: organization.id, userId: user.id },
            })
          ).id
        : null,
  });
  const ids = {
    environmentId: environment.id,
    taskEnvironmentId: environment.id,
    userId: user.id,
    presetId: "DEPLOY_ONLY",
  };
  return { organization, ids };
}

const past = new Date("2026-01-01T00:00:00.000Z");

describe("apiKeyPresetOptions", () => {
  // Catches: the org flag read from the wrong row.
  containerTest("reads the org's flag from the database", async ({ prisma }) => {
    const plain = await setup(prisma);
    const deferred = await setup(prisma, { [FEATURE_FLAG.deployKeysBuildEnvVarsOnlyFrom]: later });
    const now = new Date("2026-12-01T00:00:00.000Z");
    const options = (organizationId: string, at?: Date) =>
      apiKeyPresetOptions(organizationId, "PRODUCTION", { prismaClient: prisma, cutoff: at, now });

    await expect(options(plain.organization.id, past)).resolves.toEqual({
      deployReadsBuildEnvVarsOnly: true,
    });
    await expect(options(deferred.organization.id, past)).resolves.toEqual({
      deployReadsBuildEnvVarsOnly: false,
    });
    await expect(options(plain.organization.id)).resolves.toEqual({
      deployReadsBuildEnvVarsOnly: false,
    });
  });

  // Catches: a later CLI enforcement date, global or the org's own, deferring the cutoff.
  containerTest("switches at the cutoff whatever the CLI enforcement date", async ({ prisma }) => {
    const cliLater = await setup(prisma, {
      [FEATURE_FLAG.deployCliVersionEnforcedFrom]: "2099-06-01T00:00:00Z",
    });

    await expect(
      apiKeyPresetOptions(cliLater.organization.id, "PRODUCTION", {
        prismaClient: prisma,
        cutoff,
        now: cutoff,
      })
    ).resolves.toEqual({ deployReadsBuildEnvVarsOnly: true });
  });
});

describe("Development keys and the cutoff", () => {
  // Catches: a Development Deploy only key given build variable scopes, which can read nothing
  // there because Development has no builds.
  containerTest("keep reading every variable after the cutoff", async ({ prisma }) => {
    const { organization, ids } = await setup(prisma, undefined, "DEVELOPMENT");
    const beforeCutoff = expect.objectContaining({
      presetOptions: { deployReadsBuildEnvVarsOnly: false },
    });
    const dependencies = () => ({
      prismaClient: prisma,
      rbacController: policyController(),
      telemetryRecorder,
      buildEnvVarsCutoff: past,
    });

    const create = dependencies();
    const created = await createEnvironmentApiKey({ ...ids, name: "Local deploys" }, create);
    expect(create.rbacController.prepareApiKeyPolicy).toHaveBeenCalledWith(beforeCutoff);

    const updateToPreset = dependencies();
    await updateEnvironmentApiKeyAccess({ ...ids, apiKeyId: created.apiKey.id }, updateToPreset);
    expect(updateToPreset.rbacController.prepareApiKeyPolicy).toHaveBeenCalledWith(beforeCutoff);

    const apiKeyAccessOptions = vi.fn().mockResolvedValue(null);
    for (const envType of ["DEVELOPMENT", "PRODUCTION"] as const) {
      await organizationApiKeyAccessOptions(organization.id, envType, {
        prismaClient: prisma,
        rbacController: { apiKeyAccessOptions },
        cutoff: past,
      });
    }
    expect(apiKeyAccessOptions.mock.calls).toEqual([
      [organization.id, { deployReadsBuildEnvVarsOnly: false }],
      [organization.id, { deployReadsBuildEnvVarsOnly: true }],
    ]);
  });
});

describe("Deploy only keys and the cutoff", () => {
  // Catches: key creation or an access update not passing the org's cutoff to the preset, or an
  // existing key's stored scopes changing when a new key is made from the cutoff.
  containerTest(
    "creation and access updates pass the org's cutoff, and creating a key leaves stored keys alone",
    async ({ prisma }) => {
      const { ids } = await setup(prisma);
      const existing = await prisma.apiKey.create({
        data: {
          name: "Deploy key from before the cutoff",
          keyHash: uniqueId("hash"),
          lastFour: "abcd",
          runtimeEnvironmentId: ids.environmentId,
          createdByUserId: ids.userId,
          presetId: "DEPLOY_ONLY",
          scopes: ["read:deployments", "write:deployments", "read:envvars", "write:envvars"],
        },
      });
      const dependencies = () => ({
        prismaClient: prisma,
        rbacController: policyController(),
        telemetryRecorder,
        buildEnvVarsCutoff: past,
      });
      const fromCutoff = expect.objectContaining({
        presetOptions: { deployReadsBuildEnvVarsOnly: true },
      });

      const create = dependencies();
      await createEnvironmentApiKey({ ...ids, name: "CI deploys" }, create);
      expect(create.rbacController.prepareApiKeyPolicy).toHaveBeenCalledWith(fromCutoff);
      await expect(
        prisma.apiKey.findFirstOrThrow({ where: { id: existing.id }, select: { scopes: true } })
      ).resolves.toEqual({ scopes: existing.scopes });

      const update = dependencies();
      await updateEnvironmentApiKeyAccess({ ...ids, apiKeyId: existing.id }, update);
      expect(update.rbacController.prepareApiKeyPolicy).toHaveBeenCalledWith(fromCutoff);
    }
  );

  // Catches: the org flag ignored on the key creation path.
  containerTest("an org with a later date keeps today's preset until then", async ({ prisma }) => {
    const { ids } = await setup(prisma, {
      [FEATURE_FLAG.deployKeysBuildEnvVarsOnlyFrom]: "2099-01-01T00:00:00Z",
    });
    const rbacController = policyController();

    await createEnvironmentApiKey(
      { ...ids, name: "CI deploys" },
      { prismaClient: prisma, rbacController, telemetryRecorder, buildEnvVarsCutoff: past }
    );

    expect(rbacController.prepareApiKeyPolicy).toHaveBeenCalledWith(
      expect.objectContaining({ presetOptions: { deployReadsBuildEnvVarsOnly: false } })
    );
  });
});
