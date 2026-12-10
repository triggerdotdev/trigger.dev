import { postgresTest } from "@internal/testcontainers";
import { GetProjectEnvResponse } from "@trigger.dev/core/v3";
import { describe, expect, vi } from "vitest";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
} from "./fixtures/environmentVariablesFixtures";
import { seedTestPAT } from "./helpers/seedTestPAT";

vi.setConfig({ testTimeout: 60_000 });

describe("CLI deploy key from the build env vars cutoff", () => {
  // Catches: a logged-in CLI deploy after the org's cutoff getting a key that reads and writes
  // every variable, or a CLI that still reads /envvars getting one that can't.
  postgresTest(
    "mints build variable scopes from the org's cutoff for a CLI that reads them",
    async ({ prisma, postgresContainer }) => {
      Object.assign(process.env, {
        DATABASE_URL: postgresContainer.getConnectionUri(),
        DIRECT_URL: postgresContainer.getConnectionUri(),
        RBAC_FORCE_FALLBACK: "true",
        ENCRYPTION_KEY: "test-encryption-key-for-e2e!!!!!",
        DEPLOY_KEYS_BUILD_ENVVARS_ONLY_FROM: "2026-01-01T00:00:00Z",
      });
      delete process.env.DATABASE_READ_REPLICA_URL;

      const { action: mintRoute } =
        await import("~/routes/api.v1.projects.$projectRef.$env.deploy-key");
      const { hashApiKey } = await import("~/utils/apiKeys");
      const { user, project, organization } = await createTestOrgProjectWithMember(prisma);
      const { token: pat } = await seedTestPAT(prisma, user.id);
      await createRuntimeEnvironment(prisma, {
        projectId: project.id,
        organizationId: organization.id,
        type: "PRODUCTION",
        slug: "prod",
      });

      const scopesFor = async (cliVersion?: string) => {
        const response = await mintRoute({
          request: new Request("http://localhost/deploy-key", {
            method: "POST",
            headers: {
              authorization: `Bearer ${pat}`,
              ...(cliVersion ? { "x-trigger-cli-version": cliVersion } : {}),
            },
          }),
          params: { projectRef: project.externalRef, env: "prod" },
          context: {},
        });
        const body = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(200);
        const key = GetProjectEnvResponse.parse(body);
        const row = await prisma.apiKey.findUniqueOrThrow({
          where: { keyHash: hashApiKey(key.apiKey) },
        });
        expect(row.presetId).toBe("DEPLOY_ONLY");
        return row.scopes;
      };
      const deployScopes = (variables: string) => [
        "read:deployments",
        "write:deployments",
        `read:${variables}`,
        `write:${variables}`,
        "write:branches",
      ];

      expect(await scopesFor("4.10.0")).toEqual(deployScopes("buildEnvVars"));
      expect(await scopesFor("4.11.2")).toEqual(deployScopes("buildEnvVars"));
      // Older CLIs read /envvars while deploying and indexing, so they keep reading every variable.
      expect(await scopesFor("4.9.6")).toEqual(deployScopes("envvars"));
      expect(await scopesFor("4.10.0-beta.1")).toEqual(deployScopes("envvars"));
      expect(await scopesFor()).toEqual(deployScopes("envvars"));
      expect(await scopesFor("not-a-version")).toEqual(deployScopes("envvars"));
    }
  );
});
