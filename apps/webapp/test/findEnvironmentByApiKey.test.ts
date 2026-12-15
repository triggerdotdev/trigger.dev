import { postgresTest } from "@internal/testcontainers";
import { type PrismaClient } from "@trigger.dev/database";
import { describe, expect, it, vi } from "vitest";
import {
  findEnvironmentByApiKey,
  resolvePrivateApiKeyRateLimitScope,
} from "~/models/runtimeEnvironment.server";
import { generateAdditionalApiKey, generateRootApiKey, hashApiKey } from "~/utils/apiKeys";
import { createTestOrgProjectWithMember, uniqueId } from "./fixtures/environmentVariablesFixtures";

vi.setConfig({ testTimeout: 60_000 });

type EnvOverrides = {
  type: "DEVELOPMENT" | "PREVIEW" | "PRODUCTION";
  orgMemberId?: string | null;
  parentEnvironmentId?: string | null;
  branchName?: string | null;
  isBranchableEnvironment?: boolean;
  archivedAt?: Date | null;
};

async function createEnv(
  prisma: PrismaClient,
  projectId: string,
  organizationId: string,
  overrides: EnvOverrides
) {
  return prisma.runtimeEnvironment.create({
    data: {
      slug: uniqueId("env"),
      apiKey: uniqueId("tr"),
      pkApiKey: uniqueId("pk"),
      shortcode: uniqueId("sc"),
      projectId,
      organizationId,
      type: overrides.type,
      orgMemberId: overrides.orgMemberId ?? null,
      parentEnvironmentId: overrides.parentEnvironmentId ?? null,
      branchName: overrides.branchName ?? null,
      isBranchableEnvironment: overrides.isBranchableEnvironment ?? false,
      archivedAt: overrides.archivedAt ?? null,
    },
  });
}

describe("findEnvironmentByApiKey — DEVELOPMENT branch resolution", () => {
  postgresTest(
    "resolves the full dev auth matrix from the parent's api key",
    async ({ prisma }) => {
      const { organization, project, orgMember } = await createTestOrgProjectWithMember(prisma);

      // The existing per-member dev env IS the default branch (no branchName).
      const devRoot = await createEnv(prisma, project.id, organization.id, {
        type: "DEVELOPMENT",
        orgMemberId: orgMember.id,
      });

      const namedBranch = await createEnv(prisma, project.id, organization.id, {
        type: "DEVELOPMENT",
        orgMemberId: orgMember.id,
        parentEnvironmentId: devRoot.id,
        branchName: "my-feature",
      });

      await createEnv(prisma, project.id, organization.id, {
        type: "DEVELOPMENT",
        orgMemberId: orgMember.id,
        parentEnvironmentId: devRoot.id,
        branchName: "archived-feature",
        archivedAt: new Date(),
      });

      // No header → the root dev env (unchanged, day-one behaviour).
      const noHeader = await findEnvironmentByApiKey(
        devRoot.apiKey,
        { branchName: undefined, clientIp: null },
        prisma
      );
      expect(noHeader?.id).toBe(devRoot.id);

      // "default" sentinel → also the root dev env.
      const defaultHeader = await findEnvironmentByApiKey(
        devRoot.apiKey,
        { branchName: "default", clientIp: null },
        prisma
      );
      expect(defaultHeader?.id).toBe(devRoot.id);

      // A named branch that exists → the child env...
      const child = await findEnvironmentByApiKey(
        devRoot.apiKey,
        { branchName: "my-feature", clientIp: null },
        prisma
      );
      expect(child?.id).toBe(namedBranch.id);
      expect(child?.branchName).toBe("my-feature");
      // ...but carrying the PARENT's api key and ownership, not the child's own key.
      expect(child?.apiKey).toBe(devRoot.apiKey);
      expect(child?.orgMemberId).toBe(orgMember.id);

      // A named branch that doesn't exist → null (not a silent fall-through to root).
      const missing = await findEnvironmentByApiKey(
        devRoot.apiKey,
        { branchName: "does-not-exist", clientIp: null },
        prisma
      );
      expect(missing).toBeNull();

      // An archived branch → null (archivedAt filter on the child include).
      const archived = await findEnvironmentByApiKey(
        devRoot.apiKey,
        { branchName: "archived-feature", clientIp: null },
        prisma
      );
      expect(archived).toBeNull();
    }
  );

  postgresTest("a branch name is sanitized before lookup", async ({ prisma }) => {
    const { organization, project, orgMember } = await createTestOrgProjectWithMember(prisma);

    const devRoot = await createEnv(prisma, project.id, organization.id, {
      type: "DEVELOPMENT",
      orgMemberId: orgMember.id,
    });
    const namedBranch = await createEnv(prisma, project.id, organization.id, {
      type: "DEVELOPMENT",
      orgMemberId: orgMember.id,
      parentEnvironmentId: devRoot.id,
      branchName: "feature/login",
    });

    // refs/heads/ prefix is stripped to match the stored branch name.
    const resolved = await findEnvironmentByApiKey(
      devRoot.apiKey,
      { branchName: "refs/heads/feature/login", clientIp: null },
      prisma
    );
    expect(resolved?.id).toBe(namedBranch.id);
  });
});

describe("findEnvironmentByApiKey — PREVIEW (regression guard)", () => {
  postgresTest(
    "preview still requires a branch and never resolves the parent",
    async ({ prisma }) => {
      const { organization, project } = await createTestOrgProjectWithMember(prisma);

      const previewParent = await createEnv(prisma, project.id, organization.id, {
        type: "PREVIEW",
        isBranchableEnvironment: true,
      });
      const previewBranch = await createEnv(prisma, project.id, organization.id, {
        type: "PREVIEW",
        parentEnvironmentId: previewParent.id,
        branchName: "pr-123",
      });

      // No header on a preview key → null (preview has no default).
      const noHeader = await findEnvironmentByApiKey(
        previewParent.apiKey,
        { branchName: undefined, clientIp: null },
        prisma
      );
      expect(noHeader).toBeNull();

      // With a branch → the child, carrying the parent's api key.
      const resolved = await findEnvironmentByApiKey(
        previewParent.apiKey,
        { branchName: "pr-123", clientIp: null },
        prisma
      );
      expect(resolved?.id).toBe(previewBranch.id);
      expect(resolved?.apiKey).toBe(previewParent.apiKey);
    }
  );

  postgresTest(
    "rate limit scope resolves root and additional keys to the preview parent",
    async ({ prisma }) => {
      const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
      const previewParent = await createEnv(prisma, project.id, organization.id, {
        type: "PREVIEW",
        isBranchableEnvironment: true,
      });
      const additional = generateAdditionalApiKey("PREVIEW").apiKey;

      await prisma.apiKey.create({
        data: {
          name: "Preview integration",
          keyHash: hashApiKey(additional),
          lastFour: additional.slice(-4),
          runtimeEnvironmentId: previewParent.id,
          createdByUserId: user.id,
          presetId: null,
          scopes: ["admin"],
        },
      });

      const rootScope = await resolvePrivateApiKeyRateLimitScope(previewParent.apiKey, prisma);
      const additionalScope = await resolvePrivateApiKeyRateLimitScope(additional, prisma);

      expect(rootScope).toMatchObject({
        environmentId: previewParent.id,
        organizationId: organization.id,
        projectId: project.id,
      });
      expect(additionalScope).toMatchObject({
        environmentId: previewParent.id,
        organizationId: organization.id,
        projectId: project.id,
      });
    }
  );
});

describe("findEnvironmentByApiKey — non-branchable", () => {
  postgresTest(
    "a production key ignores the branch header and returns itself",
    async ({ prisma }) => {
      const { organization, project } = await createTestOrgProjectWithMember(prisma);

      const prod = await createEnv(prisma, project.id, organization.id, { type: "PRODUCTION" });

      const resolved = await findEnvironmentByApiKey(
        prod.apiKey,
        { branchName: "some-branch", clientIp: null },
        prisma
      );
      expect(resolved?.id).toBe(prod.id);
    }
  );

  postgresTest("an unknown api key returns null", async ({ prisma }) => {
    const resolved = await findEnvironmentByApiKey(
      "tr_dev_nonexistent",
      { branchName: undefined, clientIp: null },
      prisma
    );
    expect(resolved).toBeNull();
  });

  it("queries only the additional-key store for a valid additional-key format", async () => {
    const runtimeEnvironmentFind = vi.fn();
    const revokedApiKeyFind = vi.fn();
    const apiKeyFind = vi.fn(async () => null);
    const tx = {
      runtimeEnvironment: { findFirst: runtimeEnvironmentFind },
      revokedApiKey: { findFirst: revokedApiKeyFind },
      apiKey: { findFirst: apiKeyFind },
    } as unknown as PrismaClient;

    await expect(
      findEnvironmentByApiKey(
        "tr_prod_sk_0123456789abcdefghijklmn",
        { branchName: undefined, clientIp: null },
        tx
      )
    ).resolves.toBeNull();
    expect(apiKeyFind).toHaveBeenCalledOnce();
    expect(runtimeEnvironmentFind).not.toHaveBeenCalled();
    expect(revokedApiKeyFind).not.toHaveBeenCalled();
  });

  it.each(["tr_prod_ak_0123456789abcdefghijklmn", "tr_prod_sk_too-short"])(
    "keeps malformed additional-key formats on the root lookup path: %s",
    async (apiKey) => {
      const runtimeEnvironmentFind = vi.fn(async () => null);
      const revokedApiKeyFind = vi.fn(async () => null);
      const apiKeyFind = vi.fn();
      const tx = {
        runtimeEnvironment: { findFirst: runtimeEnvironmentFind },
        revokedApiKey: { findFirst: revokedApiKeyFind },
        apiKey: { findFirst: apiKeyFind },
      } as unknown as PrismaClient;

      await expect(
        findEnvironmentByApiKey(apiKey, { branchName: undefined, clientIp: null }, tx)
      ).resolves.toBeNull();
      expect(runtimeEnvironmentFind).toHaveBeenCalledOnce();
      expect(revokedApiKeyFind).toHaveBeenCalledOnce();
      expect(apiKeyFind).not.toHaveBeenCalled();
    }
  );
});

describe("findEnvironmentByApiKey — additional keys", () => {
  // Catches: checksummed keys only working while API_KEY_FORMAT_V2 is on, which would make turning
  // the flag off a breaking change for every key minted while it was on.
  postgresTest(
    "authenticates v2 root and additional keys with the v2 flag off",
    async ({ prisma }) => {
      vi.stubEnv("API_KEY_FORMAT_V2", "1");
      const root = generateRootApiKey("PRODUCTION").apiKey;
      const additional = generateAdditionalApiKey("PRODUCTION").apiKey;
      vi.stubEnv("API_KEY_FORMAT_V2", "0");
      try {
        expect(root).toMatch(/^tr_prod_[A-Za-z0-9]{30}$/);
        expect(additional).toMatch(/^tr_prod_sk_[A-Za-z0-9]{30}$/);

        const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
        const environment = await createEnv(prisma, project.id, organization.id, {
          type: "PRODUCTION",
        });
        await prisma.runtimeEnvironment.update({
          where: { id: environment.id },
          data: { apiKey: root },
        });
        await prisma.apiKey.create({
          data: {
            name: "v2 key",
            keyHash: hashApiKey(additional),
            lastFour: additional.slice(-4),
            runtimeEnvironmentId: environment.id,
            createdByUserId: user.id,
            presetId: null,
            scopes: ["admin"],
          },
        });

        for (const key of [root, additional]) {
          const resolved = await findEnvironmentByApiKey(
            key,
            { branchName: undefined, clientIp: null },
            prisma
          );
          expect(resolved?.id).toBe(environment.id);
        }
      } finally {
        vi.unstubAllEnvs();
      }
    }
  );

  postgresTest("authenticates an active additional key", async ({ prisma }) => {
    const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
    const environment = await createEnv(prisma, project.id, organization.id, {
      type: "PRODUCTION",
    });
    const plaintext = generateAdditionalApiKey("PRODUCTION").apiKey;

    await prisma.apiKey.create({
      data: {
        name: "External integration",
        keyHash: hashApiKey(plaintext),
        lastFour: plaintext.slice(-4),
        runtimeEnvironmentId: environment.id,
        createdByUserId: user.id,
        presetId: null,
        scopes: ["admin"],
      },
    });

    const resolved = await findEnvironmentByApiKey(
      plaintext,
      { branchName: undefined, clientIp: null },
      prisma
    );

    expect(resolved?.id).toBe(environment.id);
    expect(resolved?.apiKey).toBe(environment.apiKey);

    await prisma.runtimeEnvironment.update({
      where: { id: environment.id },
      data: { apiKey: null },
    });
    await expect(
      findEnvironmentByApiKey(plaintext, { branchName: undefined, clientIp: null }, prisma)
    ).resolves.toMatchObject({
      id: environment.id,
      apiKey: null,
    });
  });

  postgresTest(
    "rejects restricted scopes on the legacy authentication path",
    async ({ prisma }) => {
      const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
      const environment = await createEnv(prisma, project.id, organization.id, {
        type: "PRODUCTION",
      });
      const plaintext = generateAdditionalApiKey("PRODUCTION").apiKey;

      await prisma.apiKey.create({
        data: {
          name: "Task-scoped",
          keyHash: hashApiKey(plaintext),
          lastFour: plaintext.slice(-4),
          runtimeEnvironmentId: environment.id,
          createdByUserId: user.id,
          presetId: "TASK_SELECTION_TEST_PRESET",
          scopes: ["trigger:tasks"],
        },
      });

      await expect(
        findEnvironmentByApiKey(plaintext, { branchName: undefined, clientIp: null }, prisma)
      ).resolves.toBeNull();
    }
  );

  postgresTest("rejects an additional key with empty scopes", async ({ prisma }) => {
    const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
    const environment = await createEnv(prisma, project.id, organization.id, {
      type: "PRODUCTION",
    });
    const plaintext = generateAdditionalApiKey("PRODUCTION").apiKey;

    await prisma.apiKey.create({
      data: {
        name: "Empty policy",
        keyHash: hashApiKey(plaintext),
        lastFour: plaintext.slice(-4),
        runtimeEnvironmentId: environment.id,
        createdByUserId: user.id,
        presetId: null,
        scopes: [],
      },
    });

    await expect(
      findEnvironmentByApiKey(plaintext, { branchName: undefined, clientIp: null }, prisma)
    ).resolves.toBeNull();
  });

  postgresTest("rejects revoked and expired additional keys", async ({ prisma }) => {
    const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
    const environment = await createEnv(prisma, project.id, organization.id, {
      type: "PRODUCTION",
    });
    const revoked = generateAdditionalApiKey("PRODUCTION").apiKey;
    const expired = generateAdditionalApiKey("PRODUCTION").apiKey;

    await prisma.apiKey.createMany({
      data: [
        {
          name: "Revoked",
          keyHash: hashApiKey(revoked),
          lastFour: revoked.slice(-4),
          runtimeEnvironmentId: environment.id,
          createdByUserId: user.id,
          presetId: null,
          scopes: ["admin"],
          revokedAt: new Date(),
        },
        {
          name: "Expired",
          keyHash: hashApiKey(expired),
          lastFour: expired.slice(-4),
          runtimeEnvironmentId: environment.id,
          createdByUserId: user.id,
          presetId: null,
          scopes: ["admin"],
          expiresAt: new Date(Date.now() - 1_000),
        },
      ],
    });

    await expect(
      findEnvironmentByApiKey(revoked, { branchName: undefined, clientIp: null }, prisma)
    ).resolves.toBeNull();
    await expect(
      findEnvironmentByApiKey(expired, { branchName: undefined, clientIp: null }, prisma)
    ).resolves.toBeNull();
  });

  postgresTest(
    "resolves the same environment from the root key and an additional key",
    async ({ prisma }) => {
      const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
      const environment = await createEnv(prisma, project.id, organization.id, {
        type: "PRODUCTION",
      });
      const additional = generateAdditionalApiKey("PRODUCTION").apiKey;

      await prisma.apiKey.create({
        data: {
          name: "Replacement",
          keyHash: hashApiKey(additional),
          lastFour: additional.slice(-4),
          runtimeEnvironmentId: environment.id,
          createdByUserId: user.id,
          presetId: null,
          scopes: ["admin"],
        },
      });

      await expect(
        findEnvironmentByApiKey(
          environment.apiKey,
          { branchName: undefined, clientIp: null },
          prisma
        )
      ).resolves.toMatchObject({ id: environment.id });
      await expect(
        findEnvironmentByApiKey(additional, { branchName: undefined, clientIp: null }, prisma)
      ).resolves.toMatchObject({
        id: environment.id,
      });
    }
  );

  postgresTest("does not resolve additional keys for deleted projects", async ({ prisma }) => {
    const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
    const environment = await createEnv(prisma, project.id, organization.id, {
      type: "PRODUCTION",
    });
    const additional = generateAdditionalApiKey("PRODUCTION").apiKey;

    await prisma.apiKey.create({
      data: {
        name: "Deleted project key",
        keyHash: hashApiKey(additional),
        lastFour: additional.slice(-4),
        runtimeEnvironmentId: environment.id,
        createdByUserId: user.id,
        presetId: null,
        scopes: ["admin"],
      },
    });
    await prisma.project.update({
      where: { id: project.id },
      data: { deletedAt: new Date() },
    });

    await expect(resolvePrivateApiKeyRateLimitScope(additional, prisma)).resolves.toBeNull();
  });

  // Catches: the holder of a leaked key past its quarantine deadline draining the environment's
  // rate limit (rate limiting runs before auth), so live keys get 429s.
  postgresTest(
    "rate limit scope ignores an additional key past its quarantine deadline",
    async ({ prisma }) => {
      const { organization, project, user } = await createTestOrgProjectWithMember(prisma);
      const environment = await createEnv(prisma, project.id, organization.id, {
        type: "PRODUCTION",
      });
      const key = async (quarantineExpiresAt: Date) => {
        const additional = generateAdditionalApiKey("PRODUCTION").apiKey;
        await prisma.apiKey.create({
          data: {
            name: "Leaked key",
            keyHash: hashApiKey(additional),
            lastFour: additional.slice(-4),
            runtimeEnvironmentId: environment.id,
            createdByUserId: user.id,
            presetId: null,
            scopes: ["admin"],
            quarantinedAt: new Date(),
            quarantineExpiresAt,
          },
        });
        return additional;
      };

      const dead = await key(new Date(Date.now() - 1000));
      const quarantined = await key(new Date(Date.now() + 60 * 60 * 1000));

      await expect(resolvePrivateApiKeyRateLimitScope(dead, prisma)).resolves.toBeNull();
      await expect(resolvePrivateApiKeyRateLimitScope(quarantined, prisma)).resolves.toMatchObject({
        environmentId: environment.id,
      });
    }
  );

  postgresTest(
    "rate limit scope resolves a recently revoked root key to its environment",
    async ({ prisma }) => {
      const { organization, project } = await createTestOrgProjectWithMember(prisma);
      const environment = await createEnv(prisma, project.id, organization.id, {
        type: "PRODUCTION",
      });
      const revoked = `tr_prod_${uniqueId("revoked")}`;

      await prisma.revokedApiKey.create({
        data: {
          apiKey: revoked,
          runtimeEnvironmentId: environment.id,
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      });

      await expect(resolvePrivateApiKeyRateLimitScope(revoked, prisma)).resolves.toMatchObject({
        environmentId: environment.id,
        organizationId: organization.id,
        projectId: project.id,
      });
    }
  );
});
