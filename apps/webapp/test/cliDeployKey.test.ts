import { postgresTest } from "@internal/testcontainers";
import { GetProjectEnvResponse } from "@trigger.dev/core/v3";
import { randomBytes } from "node:crypto";
import { describe, expect, vi } from "vitest";
import {
  createRuntimeEnvironment,
  createTestOrgProjectWithMember,
  createTestUser,
} from "./fixtures/environmentVariablesFixtures";
import { seedTestPAT } from "./helpers/seedTestPAT";

vi.setConfig({ testTimeout: 60_000 });

describe("CLI deploy key", () => {
  postgresTest(
    "exchanges a PAT or OAT for a short-lived deploy-only key on the target environment or branch",
    async ({ prisma, postgresContainer }) => {
      Object.assign(process.env, {
        DATABASE_URL: postgresContainer.getConnectionUri(),
        DIRECT_URL: postgresContainer.getConnectionUri(),
        RBAC_FORCE_FALLBACK: "true",
        // Matches the key seedTestPAT encrypts with.
        ENCRYPTION_KEY: "test-encryption-key-for-e2e!!!!!",
      });
      delete process.env.DATABASE_READ_REPLICA_URL;

      const { action: mintRoute } =
        await import("~/routes/api.v1.projects.$projectRef.$env.deploy-key");
      const { authenticateApiKeyWithScope } = await import("~/services/apiAuth.server");
      const { hashApiKey } = await import("~/utils/apiKeys");
      const { hashToken } = await import("~/utils/tokens.server");

      const { user, project, organization } = await createTestOrgProjectWithMember(prisma);
      const { token: pat } = await seedTestPAT(prisma, user.id);
      const { token: outsiderPat } = await seedTestPAT(prisma, (await createTestUser(prisma)).id);
      const prod = await createRuntimeEnvironment(prisma, {
        projectId: project.id,
        organizationId: organization.id,
        type: "PRODUCTION",
        slug: "prod",
      });
      const preview = await createRuntimeEnvironment(prisma, {
        projectId: project.id,
        organizationId: organization.id,
        type: "PREVIEW",
        slug: "preview",
      });
      const branch = "feature-x";
      const branchEnv = await prisma.runtimeEnvironment.create({
        data: {
          type: "PREVIEW",
          slug: "preview-feature-x",
          projectId: project.id,
          organizationId: organization.id,
          parentEnvironmentId: preview.id,
          branchName: branch,
          apiKey: "branch-root",
          pkApiKey: "branch-public",
          shortcode: "branch-short",
        },
      });

      function req(token: string, targetBranch?: string, method = "POST") {
        return new Request("http://localhost/deploy-key", {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(targetBranch ? { "x-trigger-branch": targetBranch } : {}),
          },
        });
      }
      // Remix sends a thrown Response as the response.
      function mint(token: string, env: string, targetBranch?: string): Promise<Response> {
        return mintRoute({
          request: req(token, targetBranch),
          params: { projectRef: project.externalRef, env },
          context: {},
        }).catch((error: unknown) => {
          if (error instanceof Response) return error;
          throw error;
        });
      }
      function canDeploy(apiKey: string, targetBranch?: string) {
        return authenticateApiKeyWithScope(req(apiKey, targetBranch, "GET"), {
          action: "write",
          resource: { type: "deployments" },
        });
      }

      const before = Date.now();
      const prodRes = await mint(pat, "prod");
      const prodBody = await prodRes.json();
      expect(prodRes.status, JSON.stringify(prodBody)).toBe(200);
      const prodKey = GetProjectEnvResponse.parse(prodBody);
      expect(prodKey.apiKey).not.toBe(prod.apiKey);
      expect(prodKey.projectId).toBe(project.id);
      const row = await prisma.apiKey.findUniqueOrThrow({
        where: { keyHash: hashApiKey(prodKey.apiKey) },
      });
      expect(row).toMatchObject({
        runtimeEnvironmentId: prod.id,
        issuedBy: "SYSTEM",
        presetId: "DEPLOY_ONLY",
        createdByUserId: user.id,
      });
      expect(row.expiresAt!.getTime()).toBeLessThanOrEqual(before + 2 * 60 * 60_000 + 5_000);

      const prodAuth = await canDeploy(prodKey.apiKey);
      expect(prodAuth).toMatchObject({
        ok: true,
        authentication: { environment: { id: prod.id }, credentialKind: "additional_api_key" },
      });
      if (prodAuth.ok) {
        expect(prodAuth.authentication.ability.can("write", { type: "envvars" })).toBe(true);
        expect(prodAuth.authentication.ability.can("read", { type: "apiKeys" })).toBe(false);
        expect(prodAuth.authentication.ability.can("trigger", { type: "tasks" })).toBe(false);
      }

      // Like the Preview root key, the key lives on the Preview parent and the branch header picks the branch.
      const previewKey = GetProjectEnvResponse.parse(
        await (await mint(pat, "preview", branch)).json()
      );
      expect(await canDeploy(previewKey.apiKey, branch)).toMatchObject({
        ok: true,
        authentication: { environment: { id: branchEnv.id } },
      });

      // An OAT works too, and the key never outlives it.
      const oat = `tr_oat_${randomBytes(20).toString("hex")}`;
      const oatExpiresAt = new Date(Date.now() + 60_000);
      await prisma.organizationAccessToken.create({
        data: {
          name: "ci",
          organizationId: organization.id,
          hashedToken: hashToken(oat),
          expiresAt: oatExpiresAt,
        },
      });
      const oatKey = GetProjectEnvResponse.parse(await (await mint(oat, "prod")).json());
      const oatRow = await prisma.apiKey.findUniqueOrThrow({
        where: { keyHash: hashApiKey(oatKey.apiKey) },
      });
      expect(oatRow.expiresAt!.getTime()).toBeLessThanOrEqual(oatExpiresAt.getTime());
      expect(oatRow.createdByUserId).toBeNull();

      // Only PAT/OAT holders with access can mint; an environment key can't upgrade itself.
      expect((await mint(prodKey.apiKey, "prod")).status).toBe(401);
      expect((await mint(prod.apiKey, "prod")).status).toBe(401);
      expect((await mint(outsiderPat, "prod")).status).toBe(404);
      expect((await mint(pat, "dev")).status).toBe(400);

      await prisma.apiKey.update({ where: { id: row.id }, data: { expiresAt: new Date(0) } });
      expect(await canDeploy(prodKey.apiKey)).toMatchObject({ ok: false, status: 401 });
    }
  );
});
