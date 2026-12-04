import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { describe, expect, vi } from "vitest";
import {
  createTestOrgProjectWithMember,
  createTestUser,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";

const db = vi.hoisted(() => ({ client: undefined as unknown as PrismaClient }));
const auth = vi.hoisted(() => ({ userId: "" }));
const devPresence = vi.hoisted(() => ({
  getRecentBranchIds: vi.fn(async () => new Map<string, Date>()),
  isConnectedMany: vi.fn(async () => new Map<string, boolean>()),
}));

vi.mock("~/db.server", async () => {
  const { boundedIn } = await import("@trigger.dev/database");
  const client = new Proxy(
    {},
    {
      get(_target, prop) {
        const value = (db.client as any)[prop];
        return typeof value === "function" ? value.bind(db.client) : value;
      },
    }
  );
  return { prisma: client, $replica: client, boundedIn };
});
// The real env module validates the whole process environment at import.
vi.mock("~/env.server", async () => {
  const { withLegacyEncryptionKeyring } = await import("./helpers/encryptionEnv");
  return {
    env: withLegacyEncryptionKeyring({
      SESSION_SECRET: "test-session-secret-for-dev-branch-list",
      ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
      APP_ORIGIN: "https://dashboard.example.test",
      RBAC_FORCE_FALLBACK: true,
    }),
  };
});
vi.mock("~/services/personalAccessToken.server", () => ({
  authenticateApiRequestWithPersonalAccessToken: vi.fn(async () => ({ userId: auth.userId })),
  personalAccessTokenUnauthorizedResponse: vi.fn(),
}));
vi.mock("~/services/environmentVariableApiAccess.server", () => ({
  authorizePatEnvironmentAccess: vi.fn(async () => undefined),
}));
vi.mock("~/presenters/v3/DevPresence.server", () => ({ devPresence }));

import { loader } from "~/routes/api.v1.projects.$projectRef.branches";

vi.setConfig({ testTimeout: 60_000 });

async function createDevEnv(
  prisma: PrismaClient,
  ids: { projectId: string; organizationId: string; orgMemberId: string },
  branch?: { name: string; parentEnvironmentId: string; archived?: boolean }
) {
  return prisma.runtimeEnvironment.create({
    data: {
      slug: branch ? `dev-${branch.name}-${uniqueId("s")}` : "dev",
      apiKey: uniqueId("tr_dev"),
      pkApiKey: uniqueId("pk_dev"),
      shortcode: uniqueId("sc"),
      type: "DEVELOPMENT",
      ...ids,
      branchName: branch?.name,
      parentEnvironmentId: branch?.parentEnvironmentId,
      archivedAt: branch?.archived ? new Date() : undefined,
    },
  });
}

async function listDevBranches(projectRef: string) {
  const response = await loader({
    request: new Request(
      `https://app.example.com/api/v1/projects/${projectRef}/branches?env=development`
    ),
    params: { projectRef },
    context: {},
  });
  return (await response.json()) as {
    env?: string;
    branches: Array<{ name: string; isConnected: boolean; lastActivityAt?: string }>;
  };
}

describe("GET /api/v1/projects/:projectRef/branches?env=development", () => {
  postgresTest("lists only the caller's active dev branches, with presence", async ({ prisma }) => {
    db.client = prisma;
    const { user, organization, project, orgMember } = await createTestOrgProjectWithMember(prisma);
    auth.userId = user.id;

    const ids = { projectId: project.id, organizationId: organization.id };
    const root = await createDevEnv(prisma, { ...ids, orgMemberId: orgMember.id });
    const active = await createDevEnv(
      prisma,
      { ...ids, orgMemberId: orgMember.id },
      { name: "feature-a", parentEnvironmentId: root.id }
    );
    await createDevEnv(
      prisma,
      { ...ids, orgMemberId: orgMember.id },
      { name: "old", parentEnvironmentId: root.id, archived: true }
    );

    const otherUser = await createTestUser(prisma);
    const otherMember = await prisma.orgMember.create({
      data: { userId: otherUser.id, organizationId: organization.id, role: "MEMBER" },
    });
    const otherRoot = await createDevEnv(prisma, { ...ids, orgMemberId: otherMember.id });
    await createDevEnv(
      prisma,
      { ...ids, orgMemberId: otherMember.id },
      { name: "someone-else", parentEnvironmentId: otherRoot.id }
    );

    const lastActive = new Date("2026-12-01T10:00:00Z");
    devPresence.getRecentBranchIds.mockResolvedValueOnce(new Map([[active.id, lastActive]]));
    devPresence.isConnectedMany.mockResolvedValueOnce(new Map([[active.id, true]]));

    const { env, branches } = await listDevBranches(project.externalRef);

    expect(env).toBe("development");

    expect(branches).toEqual([
      expect.objectContaining({
        name: "feature-a",
        isConnected: true,
        lastActivityAt: lastActive.toISOString(),
      }),
    ]);
  });
});
