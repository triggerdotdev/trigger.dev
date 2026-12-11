import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { describe, expect, vi } from "vitest";
import { deploymentSyncSkippedVariables } from "~/presenters/v3/DeploymentSyncSkippedVariables.server";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

async function deploymentWith(prisma: PrismaClient, syncSkippedEnvVars?: string[]) {
  const { organization, project } = await createTestOrgProjectWithMember(prisma);
  const environment = await createRuntimeEnvironment(prisma, {
    projectId: project.id,
    organizationId: organization.id,
    type: "PRODUCTION",
  });
  return prisma.workerDeployment.create({
    data: {
      friendlyId: uniqueId("deployment"),
      shortCode: uniqueId("sc"),
      version: uniqueId("v"),
      contentHash: "hash",
      projectId: project.id,
      environmentId: environment.id,
      syncSkippedEnvVars,
    },
  });
}

describe("deploymentSyncSkippedVariables", () => {
  postgresTest("lists the names the deploy's sync skipped", async ({ prisma }) => {
    const deployment = await deploymentWith(prisma, ["AXIOM_TOKEN", "SENTRY_DSN"]);

    expect(
      await deploymentSyncSkippedVariables(prisma, {
        deploymentId: deployment.id,
        canRead: async () => true,
      })
    ).toEqual(["AXIOM_TOKEN", "SENTRY_DSN"]);
  });

  postgresTest(
    "shows nothing when the sync skipped nothing, without checking access",
    async ({ prisma }) => {
      const deployment = await deploymentWith(prisma);
      let checked = false;

      expect(
        await deploymentSyncSkippedVariables(prisma, {
          deploymentId: deployment.id,
          canRead: async () => {
            checked = true;
            return true;
          },
        })
      ).toBeNull();
      expect(checked).toBe(false);
    }
  );

  postgresTest(
    "shows nothing to a user who can't read the environment's variables",
    async ({ prisma }) => {
      const deployment = await deploymentWith(prisma, ["SENTRY_DSN"]);

      expect(
        await deploymentSyncSkippedVariables(prisma, {
          deploymentId: deployment.id,
          canRead: async () => false,
        })
      ).toBeNull();
    }
  );
});
