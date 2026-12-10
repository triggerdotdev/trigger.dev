import { containerTest, postgresTest } from "@internal/testcontainers";
import type { ApiKeyCapabilityCatalogue } from "@trigger.dev/plugins";
import { expect, vi } from "vitest";
import { ApiKeysPresenter } from "~/presenters/v3/ApiKeysPresenter.server";
import { rootKeyInjectionReadiness } from "~/presenters/v3/rootKeyInjectionReadiness.server";
import { FEATURE_FLAG } from "~/v3/featureFlags";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  createTestUser,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

postgresTest(
  "project readiness discloses only deployments readable in their own environment",
  async ({ prisma }) => {
    const { organization, project } = await createTestOrgProjectWithMember(prisma);
    const scope = { organizationId: organization.id, projectId: project.id };
    const production = await createRuntimeEnvironment(prisma, { ...scope, type: "PRODUCTION" });
    const staging = await createRuntimeEnvironment(prisma, { ...scope, type: "STAGING" });
    await prisma.workerDeployment.create({
      data: {
        environmentId: staging.id,
        projectId: project.id,
        contentHash: "hash",
        friendlyId: uniqueId("deployment"),
        shortCode: "stg",
        version: "20261207.1",
        cliVersion: "4.8.8",
        promotions: { create: { environmentId: staging.id, label: "current" } },
      },
    });
    const check = (readableEnv: string) =>
      rootKeyInjectionReadiness(prisma, production, project.id, {
        can: (action, resource) =>
          !Array.isArray(resource) &&
          action === "read" &&
          resource.type === "deployments" &&
          resource.envType === readableEnv,
        canSuper: () => false,
      });
    expect(await check("PRODUCTION")).toEqual({
      blocked: true,
      message:
        "An active deployment was built with an older CLI. Promote a deployment built with v4.8.9 or later.",
    });
    expect(await check("STAGING")).toMatchObject({
      blocked: true,
      message: expect.stringContaining(`20261207.1 (${staging.slug}) was built with CLI v4.8.8`),
    });
  }
);

containerTest("binds API key reads to the organization in the route", async ({ prisma }) => {
  const first = await createTestOrgProjectWithMember(prisma);
  const second = await createTestOrgProjectWithMember(prisma, { userId: first.user.id });
  const environment = await createRuntimeEnvironment(prisma, {
    projectId: second.project.id,
    organizationId: second.organization.id,
    type: "PRODUCTION",
    slug: uniqueId("prod"),
  });
  const presenter = new ApiKeysPresenter(prisma);

  await expect(
    presenter.call({
      userId: first.user.id,
      organizationSlug: first.organization.slug,
      projectSlug: second.project.slug,
      environmentSlug: environment.slug,
    })
  ).rejects.toThrow("Environment not found");
});

postgresTest(
  "uses the org override before the global flag for a preview branch’s inherited setting",
  async ({ prisma }) => {
    const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
    const scope = { projectId: project.id, organizationId: organization.id };
    const parent = await createRuntimeEnvironment(prisma, { ...scope, type: "PREVIEW" });
    const branch = await createRuntimeEnvironment(prisma, { ...scope, type: "PREVIEW" });
    await prisma.runtimeEnvironment.update({
      where: { id: branch.id },
      data: { parentEnvironmentId: parent.id },
    });
    await prisma.runtimeEnvironment.update({
      where: { id: parent.id },
      data: { rootKeyInjectionDisabledAt: new Date() },
    });

    const presenter = new ApiKeysPresenter(prisma);
    const load = () =>
      presenter.call({
        userId: user.id,
        organizationSlug: organization.slug,
        projectSlug: project.slug,
        environmentSlug: branch.slug,
      });

    expect((await load()).rootKeyInjection).toBeNull();

    await prisma.featureFlag.create({
      data: { key: FEATURE_FLAG.rootKeyInjectionSettings, value: true },
    });
    expect((await load()).rootKeyInjection).toEqual({
      disabled: true,
      projectWide: false,
      inherited: true,
    });

    await prisma.organization.update({
      where: { id: organization.id },
      data: { featureFlags: { [FEATURE_FLAG.rootKeyInjectionSettings]: false } },
    });
    expect((await load()).rootKeyInjection).toBeNull();

    await prisma.featureFlag.update({
      where: { key: FEATURE_FLAG.rootKeyInjectionSettings },
      data: { value: false },
    });
    await prisma.organization.update({
      where: { id: organization.id },
      data: { featureFlags: { [FEATURE_FLAG.rootKeyInjectionSettings]: true } },
    });
    expect((await load()).rootKeyInjection).toEqual({
      disabled: true,
      projectWide: false,
      inherited: true,
    });
  }
);

postgresTest(
  "keeps Development settings per member unless the project disables injection",
  async ({ prisma }) => {
    const { organization, project, orgMember } = await createTestOrgProjectWithMember(prisma);
    const teammate = await prisma.orgMember.create({
      data: {
        organizationId: organization.id,
        userId: (await createTestUser(prisma)).id,
        role: "MEMBER",
      },
    });
    await prisma.organization.update({
      where: { id: organization.id },
      data: { featureFlags: { [FEATURE_FLAG.rootKeyInjectionSettings]: true } },
    });

    const devFor = (orgMemberId: string) =>
      createRuntimeEnvironment(prisma, {
        projectId: project.id,
        organizationId: organization.id,
        type: "DEVELOPMENT",
        orgMemberId,
      });
    const ownerDev = await devFor(orgMember.id);
    const teammateDev = await devFor(teammate.id);
    const load = async (userId: string, environmentSlug: string) =>
      (
        await new ApiKeysPresenter(prisma).call({
          userId,
          environmentSlug,
          organizationSlug: organization.slug,
          projectSlug: project.slug,
        })
      ).rootKeyInjection;

    await prisma.runtimeEnvironment.update({
      where: { id: ownerDev.id },
      data: { rootKeyInjectionDisabledAt: new Date() },
    });
    expect((await load(orgMember.userId, ownerDev.slug))?.disabled).toBe(true);
    expect((await load(teammate.userId, teammateDev.slug))?.disabled).toBe(false);

    await prisma.project.update({
      where: { id: project.id },
      data: { rootKeyInjectionDisabledAt: new Date() },
    });
    expect(await load(teammate.userId, teammateDev.slug)).toEqual({
      disabled: true,
      projectWide: true,
      inherited: false,
    });
  }
);

containerTest(
  "describes stored full, catalogued, and unknown policies without exposing scopes",
  async ({ prisma }) => {
    const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
    const environment = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type: "PRODUCTION",
      slug: uniqueId("prod"),
    });
    await prisma.apiKey.create({
      data: {
        name: "Full access",
        keyHash: uniqueId("full-hash"),
        lastFour: "full",
        runtimeEnvironmentId: environment.id,
        createdByUserId: user.id,
        presetId: null,
        scopes: ["admin"],
      },
    });
    await prisma.apiKey.create({
      data: {
        name: "Restricted access",
        keyHash: uniqueId("restricted-hash"),
        lastFour: "rstr",
        runtimeEnvironmentId: environment.id,
        createdByUserId: user.id,
        presetId: "RESTRICTED_TEST_PRESET",
        scopes: ["read:deployments"],
      },
    });
    await prisma.apiKey.create({
      data: {
        name: "Unknown preset",
        keyHash: uniqueId("unknown-hash"),
        lastFour: "unkn",
        runtimeEnvironmentId: environment.id,
        createdByUserId: user.id,
        presetId: "REMOVED_PRESET",
        scopes: ["trigger:tasks:send-email"],
      },
    });
    await prisma.apiKey.create({
      data: {
        name: "Restricted without preset",
        keyHash: uniqueId("null-restricted-hash"),
        lastFour: "null",
        runtimeEnvironmentId: environment.id,
        createdByUserId: user.id,
        presetId: null,
        scopes: ["read:runs"],
      },
    });
    await prisma.apiKey.create({
      data: {
        name: "Revoked key",
        keyHash: uniqueId("revoked-hash"),
        lastFour: "rvkd",
        runtimeEnvironmentId: environment.id,
        createdByUserId: user.id,
        presetId: null,
        scopes: ["admin"],
        revokedAt: new Date(),
      },
    });
    const describeApiKeyPolicy = vi.fn(async (policy: { scopes: string[] }) =>
      policy.scopes.includes("trigger:tasks:send-email") ? { taskIdentifiers: ["send-email"] } : {}
    );
    const apiKeyAccessOptions = vi.fn().mockResolvedValue({
      presets: [
        {
          id: "RESTRICTED_TEST_PRESET",
          label: "Restricted access",
          description: "Restricted test access",
          scopes: ["read:deployments"],
          usesTaskSelection: false,
          available: true,
        },
      ],
      catalogue: { available: true, capabilities: [] },
    });
    const presenter = new ApiKeysPresenter(prisma, {
      describeApiKeyPolicy,
      apiKeyAccessOptions,
    });

    const result = await presenter.call({
      userId: user.id,
      organizationSlug: organization.slug,
      projectSlug: project.slug,
      environmentSlug: environment.slug,
    });
    const keysByName = new Map(result.apiKeys.map((key) => [key.name, key]));

    expect(describeApiKeyPolicy).toHaveBeenCalledTimes(4);
    expect(describeApiKeyPolicy).toHaveBeenCalledWith({
      presetId: null,
      scopes: ["admin"],
    });
    expect(apiKeyAccessOptions).toHaveBeenCalledWith(organization.id, {
      deployReadsBuildEnvVarsOnly: false,
    });
    expect(result.presets).toEqual([
      {
        id: "RESTRICTED_TEST_PRESET",
        label: "Restricted access",
        description: "Restricted test access",
        fullAccess: false,
        usesTaskSelection: false,
        available: true,
      },
    ]);
    expect(result.rootApiKey?.obfuscated).toBe(`tr_prod_••••••••${environment.apiKey.slice(-4)}`);
    expect(keysByName.get("Full access")?.obfuscated).toBe("tr_prod_sk_••••••••full");
    expect(keysByName.get("Full access")?.access).toMatchObject({
      presetId: null,
      label: "Full access",
      isCustom: false,
      usesTaskSelection: false,
    });
    expect(keysByName.get("Restricted access")?.access).toMatchObject({
      presetId: "RESTRICTED_TEST_PRESET",
      label: "Restricted access",
      isCustom: false,
      usesTaskSelection: false,
      presetDeleted: false,
    });
    expect(keysByName.get("Restricted without preset")?.access).toMatchObject({
      presetId: null,
      label: "Custom",
      isCustom: true,
      usesTaskSelection: false,
      presetDeleted: false,
    });
    expect(keysByName.get("Unknown preset")?.access).toEqual({
      presetId: "REMOVED_PRESET",
      label: "Custom",
      isCustom: true,
      isOrganizationPreset: false,
      // Catches: a key whose saved preset was deleted reading as a plain custom key.
      presetDeleted: true,
      taskIdentifiers: ["send-email"],
      fullAccess: false,
      usesTaskSelection: true,
      drift: [],
      matchesPreset: false,
    });
    expect(keysByName.get("Full access")).not.toHaveProperty("scopes");
    expect(keysByName.get("Restricted access")).not.toHaveProperty("scopes");
    expect(keysByName.has("Revoked key")).toBe(false);
  }
);

containerTest(
  "masks a hidden root key to its last four characters and preserves additional keys",
  async ({ prisma }) => {
    const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
    const environment = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type: "PRODUCTION",
      slug: uniqueId("prod"),
      apiKey: `tr_prod_${uniqueId("hidden-root")}_xQ9Z`,
      rootApiKeyHiddenAt: new Date(),
    });
    await prisma.apiKey.create({
      data: {
        name: "Application key",
        keyHash: uniqueId("app-hash"),
        lastFour: "safe",
        runtimeEnvironmentId: environment.id,
        createdByUserId: user.id,
        presetId: null,
        scopes: ["admin"],
      },
    });
    const presenter = new ApiKeysPresenter(prisma, {
      apiKeyAccessOptions: async () => null,
      describeApiKeyPolicy: async () => ({}),
    });

    const result = await presenter.call({
      userId: user.id,
      organizationSlug: organization.slug,
      projectSlug: project.slug,
      environmentSlug: environment.slug,
    });
    const serialized = JSON.stringify(result);

    expect(result.rootApiKey).toEqual({
      id: environment.id,
      name: "Root API key",
      isLegacyFormat: true,
      obfuscated: "tr_prod_••••••••xQ9Z",
    });
    expect(result.apiKeys).toHaveLength(1);
    expect(result.apiKeys[0]?.name).toBe("Application key");
    expect(serialized).not.toContain(environment.apiKey);
    expect(serialized).not.toContain(environment.apiKey.slice("tr_prod_".length, -4));
    expect(serialized).not.toContain(environment.apiKey.slice(-5));
  }
);

containerTest(
  "masks root keys for legacy environments without a visibility timestamp",
  async ({ prisma }) => {
    const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
    const environment = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type: "PRODUCTION",
      slug: uniqueId("prod"),
      apiKey: `tr_prod_${uniqueId("visible-root")}_aB3c`,
      rootApiKeyHiddenAt: null,
    });
    const presenter = new ApiKeysPresenter(prisma, {
      apiKeyAccessOptions: async () => null,
      describeApiKeyPolicy: async () => ({}),
    });

    const result = await presenter.call({
      userId: user.id,
      organizationSlug: organization.slug,
      projectSlug: project.slug,
      environmentSlug: environment.slug,
    });

    expect(result.rootApiKey).toEqual({
      id: environment.id,
      name: "Root API key",
      isLegacyFormat: true,
      obfuscated: "tr_prod_••••••••aB3c",
    });
    expect(JSON.stringify(result)).not.toContain(environment.apiKey);
  }
);

containerTest(
  "shows only the parent environment's masked root key for branches",
  async ({ prisma }) => {
    const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
    const parent = await createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type: "PREVIEW",
      slug: uniqueId("preview"),
      rootApiKeyHiddenAt: new Date(),
    });
    const branch = await prisma.runtimeEnvironment.create({
      data: {
        slug: uniqueId("preview-branch"),
        type: "PREVIEW",
        projectId: project.id,
        organizationId: organization.id,
        parentEnvironmentId: parent.id,
        branchName: "feature/hidden-root",
        apiKey: uniqueId("api"),
        pkApiKey: uniqueId("pk"),
        shortcode: uniqueId("sc"),
      },
    });
    const presenter = new ApiKeysPresenter(prisma);

    const result = await presenter.call({
      userId: user.id,
      organizationSlug: organization.slug,
      projectSlug: project.slug,
      environmentSlug: branch.slug,
    });
    const serialized = JSON.stringify(result);

    expect(result.rootApiKey).toMatchObject({
      id: parent.id,
      obfuscated: `tr_preview_••••••••${parent.apiKey.slice(-4)}`,
    });
    expect(serialized).not.toContain(parent.apiKey);
    expect(serialized).not.toContain(branch.apiKey);
  }
);

containerTest(
  "does not expose another member's named development branch keys",
  async ({ prisma }) => {
    const owner = await createTestOrgProjectWithMember(prisma);
    const otherUser = await createTestUser(prisma);
    const otherMember = await prisma.orgMember.create({
      data: {
        organizationId: owner.organization.id,
        userId: otherUser.id,
        role: "MEMBER",
      },
    });
    const otherRoot = await createRuntimeEnvironment(prisma, {
      projectId: owner.project.id,
      organizationId: owner.organization.id,
      type: "DEVELOPMENT",
      orgMemberId: otherMember.id,
      slug: uniqueId("other-dev"),
    });
    const branch = await prisma.runtimeEnvironment.create({
      data: {
        slug: uniqueId("named-branch"),
        type: "DEVELOPMENT",
        projectId: owner.project.id,
        organizationId: owner.organization.id,
        orgMemberId: otherMember.id,
        parentEnvironmentId: otherRoot.id,
        branchName: "feature/secret",
        apiKey: uniqueId("api"),
        pkApiKey: uniqueId("pk"),
        shortcode: uniqueId("sc"),
      },
    });
    const presenter = new ApiKeysPresenter(prisma);

    await expect(
      presenter.call({
        userId: owner.user.id,
        organizationSlug: owner.organization.slug,
        projectSlug: owner.project.slug,
        environmentSlug: branch.slug,
      })
    ).rejects.toThrow("Environment not found");
  }
);

containerTest("marks only keys missing access their preset grants today", async ({ prisma }) => {
  const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
  const environment = await createRuntimeEnvironment(prisma, {
    projectId: project.id,
    organizationId: organization.id,
    type: "PRODUCTION",
    slug: uniqueId("prod"),
  });
  const keys: [string, string, string[]][] = [
    ["Older operator", "OPERATOR", ["read:tasks"]],
    ["Operator", "OPERATOR", ["read:tasks", "trigger:tasks"]],
    ["Extended operator", "OPERATOR", ["read:tasks", "trigger:tasks", "read:deployments"]],
    ["Custom", "CUSTOM", ["read:tasks"]],
    ["Deleted preset", "apikeypreset_gone", ["read:tasks"]],
    ["Build-scoped operator", "OPERATOR", ["read:tasks", "trigger:tasks", "read:buildEnvVars"]],
  ];
  for (const [name, presetId, scopes] of keys) {
    await prisma.apiKey.create({
      data: {
        name,
        keyHash: uniqueId("hash"),
        lastFour: "drft",
        runtimeEnvironmentId: environment.id,
        createdByUserId: user.id,
        presetId,
        scopes,
      },
    });
  }
  const catalogue: ApiKeyCapabilityCatalogue = {
    available: true,
    capabilities: [
      {
        id: "tasks",
        label: "Tasks",
        levels: [
          { id: "none", label: "None", scopes: [] },
          { id: "read", label: "Read", scopes: ["read:tasks"] },
          {
            id: "readTrigger",
            label: "Read and trigger",
            scopes: ["read:tasks", "trigger:tasks"],
          },
        ],
      },
      {
        id: "deployments",
        label: "Deployments",
        levels: [
          { id: "none", label: "None", scopes: [] },
          { id: "read", label: "Read", scopes: ["read:deployments"] },
        ],
      },
      {
        id: "envvars",
        label: "Env vars",
        levels: [
          { id: "none", label: "None", scopes: [] },
          { id: "read", label: "Read", scopes: ["read:envvars"] },
        ],
      },
      {
        id: "buildEnvVars",
        label: "Build env vars",
        hidden: true,
        levels: [
          { id: "none", label: "None", scopes: [] },
          { id: "read", label: "Read", scopes: ["read:buildEnvVars"] },
        ],
      },
    ],
  };
  const presenter = new ApiKeysPresenter(prisma, {
    apiKeyAccessOptions: async () => ({
      presets: [
        {
          id: "OPERATOR",
          label: "Operator",
          description: "",
          scopes: ["read:tasks", "trigger:tasks", "read:envvars"],
          usesTaskSelection: false,
          available: true,
          capabilities: { tasks: "readTrigger", envvars: "read" },
        },
      ],
      catalogue,
    }),
    describeApiKeyPolicy: async ({ scopes }) => ({
      capabilities: {
        tasks: scopes.includes("trigger:tasks") ? "readTrigger" : "read",
        ...(scopes.includes("read:deployments") ? { deployments: "read" } : {}),
        ...(scopes.includes("read:buildEnvVars") ? { buildEnvVars: "read" } : { envvars: "read" }),
      },
      unmatchedScopes: [],
    }),
  });

  const result = await presenter.call({
    userId: user.id,
    organizationSlug: organization.slug,
    projectSlug: project.slug,
    environmentSlug: environment.slug,
  });
  const access = Object.fromEntries(
    result.apiKeys.map((key) => [
      key.name,
      { label: key.access.label, drift: key.access.drift, matchesPreset: key.access.matchesPreset },
    ])
  );

  expect(access).toEqual({
    "Older operator": {
      label: "Operator",
      drift: [
        { capabilityId: "tasks", from: "read", to: "readTrigger", gains: true, loses: false },
      ],
      matchesPreset: false,
    },
    Operator: { label: "Operator", drift: [], matchesPreset: true },
    "Build-scoped operator": { label: "Operator", drift: [], matchesPreset: false },
    "Extended operator": { label: "Operator", drift: [], matchesPreset: false },
    Custom: { label: "Custom", drift: [], matchesPreset: false },
    "Deleted preset": { label: "Custom", drift: [], matchesPreset: false },
  });
});

containerTest("never lists system-issued keys", async ({ prisma }) => {
  const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
  const environment = await createRuntimeEnvironment(prisma, {
    projectId: project.id,
    organizationId: organization.id,
    type: "PRODUCTION",
    slug: uniqueId("prod"),
  });
  const userKey = await prisma.apiKey.create({
    data: {
      name: "User key",
      keyHash: uniqueId("user-hash"),
      lastFour: "user",
      runtimeEnvironmentId: environment.id,
      createdByUserId: user.id,
      presetId: null,
      scopes: ["read:deployments"],
    },
  });
  const createSystemKey = (name: string, revokedAt: Date | null) =>
    prisma.apiKey.create({
      data: {
        name,
        keyHash: uniqueId(`${name}-hash`),
        lastFour: "sysk",
        runtimeEnvironmentId: environment.id,
        presetId: "DEPLOY_ONLY",
        scopes: ["read:deployments"],
        issuedBy: "SYSTEM",
        revokedAt,
      },
    });
  await createSystemKey("Build key", null);
  await createSystemKey("Revoked build key", new Date());
  const presenter = new ApiKeysPresenter(prisma, {
    apiKeyAccessOptions: async () => null,
    describeApiKeyPolicy: async () => ({}),
  });
  const list = (showRevoked: boolean) =>
    presenter.call({
      userId: user.id,
      organizationSlug: organization.slug,
      projectSlug: project.slug,
      environmentSlug: environment.slug,
      showRevoked,
    });

  expect((await list(false)).apiKeys.map((key) => key.id)).toEqual([userKey.id]);
  expect((await list(true)).apiKeys.map((key) => key.id)).toEqual([userKey.id]);
});
