import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import cuid from "cuid";
import { okAsync } from "neverthrow";
import { describe, expect, vi } from "vitest";
import { findEnvironmentById } from "~/models/runtimeEnvironment.server";
import { environmentEncryption } from "~/services/environmentEncryption/instance.server";
import { EnvironmentVariablesRepository } from "~/v3/environmentVariables/environmentVariablesRepository.server";
import { droppedBuildArgs, redeployOfShortCode } from "~/v3/redeploy";
import { DeploymentService } from "~/v3/services/deployment.server";
import { InitializeDeploymentService } from "~/v3/services/initializeDeployment.server";
import { RedeployDeploymentService } from "~/v3/services/redeployDeployment.server";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  enrollProxyOnlyValue,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

const RUNS_ONLY = { runs: true, builds: false };

async function setup(prisma: PrismaClient, { previewBranch = false } = {}) {
  const { user, organization, project } = await createTestOrgProjectWithMember(prisma);
  const environment = (type: "PRODUCTION" | "PREVIEW") =>
    createRuntimeEnvironment(prisma, {
      projectId: project.id,
      organizationId: organization.id,
      type,
    });
  const parentId = previewBranch ? (await environment("PREVIEW")).id : undefined;
  const { id: environmentId } = await environment(previewBranch ? "PREVIEW" : "PRODUCTION");
  if (parentId) {
    await prisma.runtimeEnvironment.update({
      where: { id: environmentId },
      data: { parentEnvironmentId: parentId, branchName: "feature" },
    });
  }
  const repository = new EnvironmentVariablesRepository(prisma, prisma);
  const encryption = environmentEncryption(prisma);
  const context = (objectId: string) => ({
    environmentId,
    purpose: "build-env-vars" as const,
    objectId,
  });

  async function variable(
    key: string,
    options: { environmentId?: string; availability?: typeof RUNS_ONLY } = {}
  ) {
    const created = await repository.create(project.id, {
      override: true,
      environmentIds: [options.environmentId ?? environmentId],
      variables: [{ key, value: "value" }],
      availability: options.availability,
      lastUpdatedBy: { type: "user", userId: user.id },
    });
    expect(created.success).toBe(true);
    return (
      await prisma.environmentVariable.findFirstOrThrow({ where: { projectId: project.id, key } })
    ).id;
  }

  async function bundleDeployment(buildArgs: Record<string, string>) {
    const deployment = await prisma.workerDeployment.create({
      data: {
        projectId: project.id,
        environmentId,
        friendlyId: `deployment_${cuid()}`,
        shortCode: cuid(),
        version: cuid(),
        status: "DEPLOYED",
        contentHash: "hash",
        type: "MANAGED",
        buildServerMetadata: {
          isNativeBuild: true,
          artifactKey: `bundles/${project.externalRef}/prod/bundle.tar.gz`,
          fromBundle: true,
        },
      },
    });
    const prepared = await encryption.prepareWrite({ projectId: project.id, environmentId });
    await prisma.workerDeployment.update({
      where: { id: deployment.id },
      data: {
        buildEnvVars: encryption.encrypt(
          prepared,
          context(deployment.id),
          JSON.stringify(buildArgs)
        ),
      },
    });
    return deployment;
  }

  async function redeploy(shortCode: string) {
    const enqueued: string[] = [];
    const result = await new RedeployDeploymentService({
      prisma,
      findEnvironment: (id) => findEnvironmentById(id, prisma),
      initialize: (environment, payload, options) =>
        new InitializeDeploymentService(prisma, prisma, null).call(environment, payload, options),
      enqueueArtifact: (_projectId, deploymentId) => {
        enqueued.push(deploymentId);
        return okAsync({ buildId: "build_1" });
      },
    }).call({ userId: user.id, projectId: project.id, deploymentShortCode: shortCode });
    if (result.isErr()) throw new Error(`Redeploy failed: ${JSON.stringify(result.error)}`);

    const created = await prisma.workerDeployment.findFirstOrThrow({
      where: { projectId: project.id, shortCode: result.value.shortCode },
    });
    expect(enqueued).toEqual([created.friendlyId]);
    const progressed = await new DeploymentService(prisma).progressDeployment(
      (await findEnvironmentById(environmentId, prisma))!,
      created.friendlyId,
      { buildServerMetadata: { buildId: "build_1" } }
    );
    expect(progressed.isOk()).toBe(true);
    const deployment = await prisma.workerDeployment.findFirstOrThrow({
      where: { id: created.id },
    });
    const [buildArgs] = await encryption.decryptMany([
      { projectId: project.id, value: deployment.buildEnvVars, context: context(deployment.id) },
    ]);
    return {
      deployment,
      copied: {
        buildArgs: JSON.parse(buildArgs!),
        dropped: droppedBuildArgs(deployment.buildServerMetadata),
        redeployOf: redeployOfShortCode(deployment.buildServerMetadata),
      },
    };
  }

  return {
    user,
    project,
    environmentId,
    parentId,
    repository,
    variable,
    bundleDeployment,
    redeploy,
  };
}

describe("redeploying a bundle deployment", () => {
  // Catches: a redeploy passing a value to its build after it became "Runs only" or moved into Vault, or a redeploy of that redeploy listing names its source never had.
  postgresTest(
    "drops build args named like a variable builds can no longer read, and lists them",
    async ({ prisma }) => {
      const f = await setup(prisma);
      const madeRunsOnly = await f.variable("MADE_RUNS_ONLY");
      const inVault = await f.variable("IN_VAULT");
      await f.variable("STILL_IN_BUILDS");
      const source = await f.bundleDeployment({
        MADE_RUNS_ONLY: "a",
        IN_VAULT: "b",
        STILL_IN_BUILDS: "c",
        NOT_A_VARIABLE: "d",
      });

      const edited = await f.repository.edit(f.project.id, {
        id: madeRunsOnly,
        values: [{ environmentId: f.environmentId, value: "value" }],
        availability: RUNS_ONLY,
      });
      expect(edited).toEqual({ success: true });
      await enrollProxyOnlyValue(prisma, {
        environmentId: f.environmentId,
        variableId: inVault,
        allowedHosts: ["api.example.com"],
      });

      const redeployed = await f.redeploy(source.shortCode);
      expect(redeployed.copied).toEqual({
        buildArgs: { STILL_IN_BUILDS: "c", NOT_A_VARIABLE: "d" },
        dropped: ["MADE_RUNS_ONLY", "IN_VAULT"],
        redeployOf: source.shortCode,
      });

      await prisma.workerDeployment.update({
        where: { id: redeployed.deployment.id },
        data: { status: "DEPLOYED" },
      });
      expect((await f.redeploy(redeployed.deployment.shortCode)).copied).toEqual({
        buildArgs: { STILL_IN_BUILDS: "c", NOT_A_VARIABLE: "d" },
        dropped: [],
        redeployOf: redeployed.deployment.shortCode,
      });
    }
  );

  // Catches: the filter changing a redeploy when every value is still available in builds.
  postgresTest("keeps every build arg when builds can read them all", async ({ prisma }) => {
    const f = await setup(prisma);
    await f.variable("DATABASE_URL");
    const source = await f.bundleDeployment({ DATABASE_URL: "a", EXTENSION_ARG: "b" });

    expect((await f.redeploy(source.shortCode)).copied).toEqual({
      buildArgs: { DATABASE_URL: "a", EXTENSION_ARG: "b" },
      dropped: [],
      redeployOf: source.shortCode,
    });
  });

  // Catches: a redeploy failing when its source stored no build args.
  postgresTest("redeploys a source with no build args", async ({ prisma }) => {
    const f = await setup(prisma);
    const source = await f.bundleDeployment({});
    expect((await f.redeploy(source.shortCode)).copied).toEqual({
      buildArgs: {},
      dropped: [],
      redeployOf: source.shortCode,
    });
  });

  // Catches: a redeploy failing, or storing no envelope, once every build arg is dropped.
  postgresTest("redeploys when every build arg is dropped", async ({ prisma }) => {
    const f = await setup(prisma);
    const id = await f.variable("ONLY_ARG");
    const source = await f.bundleDeployment({ ONLY_ARG: "a" });
    expect(
      await f.repository.edit(f.project.id, {
        id,
        values: [{ environmentId: f.environmentId, value: "value" }],
        availability: RUNS_ONLY,
      })
    ).toEqual({ success: true });
    expect((await f.redeploy(source.shortCode)).copied).toEqual({
      buildArgs: {},
      dropped: ["ONLY_ARG"],
      redeployOf: source.shortCode,
    });
  });
  // Catches: a preview branch's redeploy reading the branch's own values only, not what it inherits from its parent.
  postgresTest("reads a preview branch's values through its parent", async ({ prisma }) => {
    const f = await setup(prisma, { previewBranch: true });
    const parent = f.parentId!;
    await f.variable("PARENT_RUNS_ONLY", { environmentId: parent, availability: RUNS_ONLY });
    await f.variable("BRANCH_OVERRIDE", { environmentId: parent, availability: RUNS_ONLY });
    await f.variable("BRANCH_OVERRIDE", { availability: { runs: true, builds: true } });
    const vaultParent = await f.variable("PARENT_IN_VAULT", { environmentId: parent });
    await f.variable("PARENT_IN_VAULT");
    await enrollProxyOnlyValue(prisma, {
      environmentId: parent,
      variableId: vaultParent,
      allowedHosts: ["api.example.com"],
    });
    const source = await f.bundleDeployment({
      PARENT_RUNS_ONLY: "a",
      BRANCH_OVERRIDE: "b",
      PARENT_IN_VAULT: "c",
    });

    expect((await f.redeploy(source.shortCode)).copied).toEqual({
      buildArgs: { BRANCH_OVERRIDE: "b" },
      dropped: ["PARENT_RUNS_ONLY", "PARENT_IN_VAULT"],
      redeployOf: source.shortCode,
    });
  });
});

describe("redeploying a GitHub deployment", () => {
  // Catches: a redeploy reading the retired native build opt-out and starting a non-native build.
  postgresTest(
    "builds natively for a project that still stores the old native build opt-out",
    async ({ prisma }) => {
      const f = await setup(prisma);
      await prisma.project.update({
        where: { id: f.project.id },
        data: { buildSettings: { disableNativeBuildServer: true } },
      });
      const source = await prisma.workerDeployment.create({
        data: {
          projectId: f.project.id,
          environmentId: f.environmentId,
          friendlyId: `deployment_${cuid()}`,
          shortCode: cuid(),
          version: cuid(),
          status: "FAILED",
          contentHash: "hash",
          type: "MANAGED",
          triggeredVia: "git_integration:github",
          git: {
            provider: "github",
            source: "trigger_github_app",
            remoteUrl: "https://github.com/owner/repo",
            commitSha: "a".repeat(40),
            commitRef: "main",
            dirty: false,
          },
          buildServerMetadata: { isNativeBuild: true, skipEnqueue: true },
        },
      });

      const enqueued: string[] = [];
      const result = await new RedeployDeploymentService({
        prisma,
        findEnvironment: (id) => findEnvironmentById(id, prisma),
        initialize: (environment, payload, options) =>
          new InitializeDeploymentService(prisma, prisma, null).call(environment, payload, options),
        enqueueGithub: (_projectId, deploymentId) => {
          enqueued.push(deploymentId);
          return okAsync({ buildId: "build_1" });
        },
      }).call({
        userId: f.user.id,
        projectId: f.project.id,
        deploymentShortCode: source.shortCode,
      });
      if (result.isErr()) throw new Error(`Redeploy failed: ${JSON.stringify(result.error)}`);

      const created = await prisma.workerDeployment.findFirstOrThrow({
        where: { projectId: f.project.id, shortCode: result.value.shortCode },
      });
      expect(enqueued).toEqual([created.friendlyId]);
      expect(created.buildServerMetadata).toMatchObject({ isNativeBuild: true });
    }
  );
});
