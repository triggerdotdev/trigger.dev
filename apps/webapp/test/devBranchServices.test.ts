import { postgresTest } from "@internal/testcontainers";
import { type PrismaClient } from "@trigger.dev/database";
import slug from "slug";
import { describe, expect, vi } from "vitest";
import { ArchiveBranchService } from "~/services/archiveBranch.server";
import { branchSlugFor, UpsertBranchService } from "~/services/upsertBranch.server";
import {
  createTestOrgProjectWithMember,
  createTestUser,
  uniqueId,
} from "./fixtures/environmentVariablesFixtures";
import { raceAgainstUncommittedInsert } from "./helpers/uncommittedInsertRace";

const devPresence = vi.hoisted(() => ({
  getRecentBranchIds: vi.fn(),
  isConnectedMany: vi.fn(),
}));

vi.mock("~/presenters/v3/DevPresence.server", () => ({ devPresence }));
vi.mock("~/services/platform.v3.server", () => ({
  getCurrentPlan: vi.fn().mockResolvedValue(null),
  getLimit: vi.fn().mockResolvedValue(5),
}));

const { deleteEnvironmentSignalStreams } = vi.hoisted(() => ({
  deleteEnvironmentSignalStreams: vi.fn(async (_environments: unknown[]) => undefined),
}));
vi.mock("~/services/realtime/environmentSignals.server", () => ({
  deleteEnvironmentSignalStreams,
}));

vi.setConfig({ testTimeout: 60_000 });

async function createDevRoot(
  prisma: PrismaClient,
  projectId: string,
  organizationId: string,
  orgMemberId: string
) {
  return prisma.runtimeEnvironment.create({
    data: {
      slug: "dev",
      apiKey: uniqueId("tr_dev"),
      pkApiKey: uniqueId("pk_dev"),
      shortcode: uniqueId("sc"),
      projectId,
      organizationId,
      type: "DEVELOPMENT",
      orgMemberId,
      maximumConcurrencyLimit: 17,
    },
  });
}

describe("UpsertBranchService — DEVELOPMENT parent", () => {
  postgresTest(
    "creates a child branch that inherits the parent's ownership",
    async ({ prisma }) => {
      const { organization, project, user, orgMember } =
        await createTestOrgProjectWithMember(prisma);
      const devRoot = await createDevRoot(prisma, project.id, organization.id, orgMember.id);

      const result = await new UpsertBranchService(prisma).call(
        { type: "userMembership", userId: user.id },
        { projectId: project.id, env: "development", branchName: "my-feature" }
      );

      expect(result.success).toBe(true);
      if (!result.success) return;

      const { branch } = result;
      expect(branch.type).toBe("DEVELOPMENT");
      expect(branch.parentEnvironmentId).toBe(devRoot.id);
      expect(branch.branchName).toBe("my-feature");
      // The key dev-vs-preview divergence: dev branches MUST copy the parent's
      // orgMemberId (preview parents have none).
      expect(branch.orgMemberId).toBe(orgMember.id);
      // Children inherit the parent's concurrency limit at creation.
      expect(branch.maximumConcurrencyLimit).toBe(17);
      expect(branch.slug).toBe(slug(`${devRoot.slug}-my-feature`));
    }
  );

  postgresTest(
    "is idempotent — upserting the same branch returns the existing row",
    async ({ prisma }) => {
      const { organization, project, user, orgMember } =
        await createTestOrgProjectWithMember(prisma);
      await createDevRoot(prisma, project.id, organization.id, orgMember.id);
      const orgFilter = { type: "userMembership" as const, userId: user.id };
      const options = { projectId: project.id, env: "development" as const, branchName: "dup" };

      const first = await new UpsertBranchService(prisma).call(orgFilter, options);
      const second = await new UpsertBranchService(prisma).call(orgFilter, options);

      expect(first.success && second.success).toBe(true);
      if (!first.success || !second.success) return;
      expect(first.alreadyExisted).toBe(false);
      expect(second.alreadyExisted).toBe(true);
      expect(second.branch.id).toBe(first.branch.id);
    }
  );

  postgresTest("allows different members to use the same branch name", async ({ prisma }) => {
    const {
      organization,
      project,
      user: firstUser,
      orgMember: firstMember,
    } = await createTestOrgProjectWithMember(prisma);
    const secondUser = await createTestUser(prisma);
    const secondMember = await prisma.orgMember.create({
      data: {
        organizationId: organization.id,
        userId: secondUser.id,
        role: "MEMBER",
      },
    });

    const [firstRoot, secondRoot] = await Promise.all([
      createDevRoot(prisma, project.id, organization.id, firstMember.id),
      createDevRoot(prisma, project.id, organization.id, secondMember.id),
    ]);

    const options = {
      projectId: project.id,
      env: "development" as const,
      branchName: "shared-name",
    };
    const [firstResult, secondResult] = await Promise.all([
      new UpsertBranchService(prisma).call(
        { type: "userMembership", userId: firstUser.id },
        options
      ),
      new UpsertBranchService(prisma).call(
        { type: "userMembership", userId: secondUser.id },
        options
      ),
    ]);

    expect(firstResult.success && secondResult.success).toBe(true);
    if (!firstResult.success || !secondResult.success) return;
    expect(firstResult.branch.id).not.toBe(secondResult.branch.id);
    expect(firstResult.branch.slug).toBe(secondResult.branch.slug);
    expect(firstResult.branch.shortcode).toBe(`dev-shared-name-${firstRoot.shortcode}`);
    expect(secondResult.branch.shortcode).toBe(`dev-shared-name-${secondRoot.shortcode}`);
    expect(firstResult.branch.orgMemberId).toBe(firstMember.id);
    expect(secondResult.branch.orgMemberId).toBe(secondMember.id);

    const firstRetry = await new UpsertBranchService(prisma).call(
      { type: "userMembership", userId: firstUser.id },
      options
    );
    expect(firstRetry.success).toBe(true);
    if (!firstRetry.success) return;
    expect(firstRetry.alreadyExisted).toBe(true);
    expect(firstRetry.branch.id).toBe(firstResult.branch.id);
  });

  postgresTest(
    "archives up to three stale branches when creating at the limit",
    async ({ prisma }) => {
      const { organization, project, user, orgMember } =
        await createTestOrgProjectWithMember(prisma);
      const devRoot = await createDevRoot(prisma, project.id, organization.id, orgMember.id);
      const service = new UpsertBranchService(prisma);
      const orgFilter = { type: "userMembership" as const, userId: user.id };

      for (const branchName of ["old-1", "old-2", "old-3", "old-4"]) {
        expect(
          (
            await service.call(orgFilter, {
              projectId: project.id,
              env: "development",
              branchName,
            })
          ).success
        ).toBe(true);
      }

      await prisma.runtimeEnvironment.updateMany({
        where: { parentEnvironmentId: devRoot.id },
        data: { createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
      });
      devPresence.getRecentBranchIds.mockResolvedValue(new Map());
      devPresence.isConnectedMany.mockImplementation(
        async (ids: string[]) => new Map(ids.map((id) => [id, false]))
      );

      const result = await service.call(orgFilter, {
        projectId: project.id,
        env: "development",
        branchName: "new-branch",
      });

      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.autoArchivedBranches).toHaveLength(3);
    }
  );

  // Catches: a caller that must not archive (MCP) still archiving stale branches at the limit.
  postgresTest(
    "refuses at the limit without archiving when archiving to make room is off",
    async ({ prisma }) => {
      const { organization, project, user, orgMember } =
        await createTestOrgProjectWithMember(prisma);
      const devRoot = await createDevRoot(prisma, project.id, organization.id, orgMember.id);
      const service = new UpsertBranchService(prisma);
      const orgFilter = { type: "userMembership" as const, userId: user.id };
      for (const branchName of ["old-1", "old-2", "old-3", "old-4"]) {
        await service.call(orgFilter, { projectId: project.id, env: "development", branchName });
      }
      await prisma.runtimeEnvironment.updateMany({
        where: { parentEnvironmentId: devRoot.id },
        data: { createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
      });
      devPresence.getRecentBranchIds.mockResolvedValue(new Map());
      devPresence.isConnectedMany.mockImplementation(
        async (ids: string[]) => new Map(ids.map((id) => [id, false]))
      );

      const result = await service.call(
        orgFilter,
        { projectId: project.id, env: "development", branchName: "new-branch" },
        { archiveToMakeRoom: false }
      );

      expect(result).toEqual({
        success: false,
        error:
          "You've used all 5 of 5 branches for your plan. Use the CLI to view your existing branches and archive any you no longer need.",
        limits: { used: 5, limit: 5, isAtLimit: true },
      });
      const branches = await prisma.runtimeEnvironment.findMany({
        where: { parentEnvironmentId: devRoot.id },
        select: { branchName: true, archivedAt: true },
        orderBy: { branchName: "asc" },
      });
      expect(branches).toEqual(
        ["old-1", "old-2", "old-3", "old-4"].map((branchName) => ({ branchName, archivedAt: null }))
      );
    }
  );

  postgresTest(
    "rejects an invalid branch name without touching the database",
    async ({ prisma }) => {
      const { organization, project, user, orgMember } =
        await createTestOrgProjectWithMember(prisma);
      await createDevRoot(prisma, project.id, organization.id, orgMember.id);

      const result = await new UpsertBranchService(prisma).call(
        { type: "userMembership", userId: user.id },
        { projectId: project.id, env: "development", branchName: "bad branch name!" }
      );

      expect(result.success).toBe(false);
    }
  );
});

describe("ArchiveBranchService — DEVELOPMENT", () => {
  postgresTest(
    "archives a dev branch and frees its slug/shortcode for reuse",
    async ({ prisma }) => {
      const { organization, project, user, orgMember } =
        await createTestOrgProjectWithMember(prisma);
      await createDevRoot(prisma, project.id, organization.id, orgMember.id);
      const orgFilter = { type: "userMembership" as const, userId: user.id };

      const created = await new UpsertBranchService(prisma).call(orgFilter, {
        projectId: project.id,
        env: "development",
        branchName: "reuse-me",
      });
      expect(created.success).toBe(true);
      if (!created.success) return;
      const originalSlug = created.branch.slug;

      const archived = await new ArchiveBranchService(prisma).call(orgFilter, {
        environmentId: created.branch.id,
      });
      expect(archived.success).toBe(true);
      if (!archived.success) return;
      expect(archived.branch.archivedAt).not.toBeNull();
      // Slug + shortcode are randomized on archive so the name can be reused.
      expect(archived.branch.slug).not.toBe(originalSlug);
      // Catches: the signal stream left behind, or looked up by the renamed slug (a different stream).
      expect(deleteEnvironmentSignalStreams).toHaveBeenCalledWith([
        expect.objectContaining({ id: created.branch.id, slug: originalSlug }),
      ]);

      // The same branch name can now be created again (new row, deterministic slug).
      const recreated = await new UpsertBranchService(prisma).call(orgFilter, {
        projectId: project.id,
        env: "development",
        branchName: "reuse-me",
      });
      expect(recreated.success).toBe(true);
      if (!recreated.success) return;
      expect(recreated.branch.id).not.toBe(created.branch.id);
      expect(recreated.branch.slug).toBe(originalSlug);
    }
  );

  postgresTest("refuses to archive the default branch (the dev root)", async ({ prisma }) => {
    const { organization, project, user, orgMember } = await createTestOrgProjectWithMember(prisma);
    const devRoot = await createDevRoot(prisma, project.id, organization.id, orgMember.id);

    const result = await new ArchiveBranchService(prisma).call(
      { type: "userMembership", userId: user.id },
      { environmentId: devRoot.id }
    );

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toBe("The default development branch cannot be archived.");
  });
});

// Catches: the request that loses a create race on a branch's unique key failing with the
// database's unique constraint message instead of returning the branch the other request created.
describe("UpsertBranchService — another request creates the same branch first", () => {
  // In production the losing request usually reads its clock before the winner's insert lands,
  // so the winner's row is newer than anything the loser timed. A createdAt in the future
  // reproduces that: the loser can only report alreadyExisted from the row it got back.
  const winnerCreatedAt = () => new Date(Date.now() + 60_000);

  postgresTest("returns the winner's preview branch as an existing branch", async ({ prisma }) => {
    const { organization, project } = await createTestOrgProjectWithMember(prisma);
    const previewRoot = await prisma.runtimeEnvironment.create({
      data: {
        slug: "preview",
        apiKey: uniqueId("tr_preview"),
        pkApiKey: uniqueId("pk_preview"),
        shortcode: uniqueId("sc"),
        projectId: project.id,
        organizationId: organization.id,
        type: "PREVIEW",
        isBranchableEnvironment: true,
      },
    });
    const branchSlug = branchSlugFor(previewRoot.slug, "raced");

    const { winner, contender } = await raceAgainstUncommittedInsert(
      prisma,
      (tx) =>
        tx.runtimeEnvironment.create({
          data: {
            slug: branchSlug,
            shortcode: branchSlug,
            apiKey: uniqueId("tr_preview"),
            pkApiKey: uniqueId("pk_preview"),
            projectId: project.id,
            organizationId: organization.id,
            type: "PREVIEW",
            parentEnvironmentId: previewRoot.id,
            branchName: "raced",
            createdAt: winnerCreatedAt(),
          },
        }),
      () =>
        new UpsertBranchService(prisma).call(
          { type: "orgId", organizationId: organization.id },
          { projectId: project.id, env: "preview", branchName: "raced" }
        )
    );

    if (contender.status === "rejected") throw contender.reason;
    expect(contender.value).toMatchObject({
      success: true,
      alreadyExisted: true,
      branch: { id: winner.id, organization: { id: organization.id }, project: { id: project.id } },
    });
    await expect(
      prisma.runtimeEnvironment.count({ where: { parentEnvironmentId: previewRoot.id } })
    ).resolves.toBe(1);
  });

  postgresTest("returns the winner's dev branch as an existing branch", async ({ prisma }) => {
    const { organization, project, user, orgMember } = await createTestOrgProjectWithMember(prisma);
    const devRoot = await createDevRoot(prisma, project.id, organization.id, orgMember.id);
    const branchSlug = branchSlugFor(devRoot.slug, "raced");

    const { winner, contender } = await raceAgainstUncommittedInsert(
      prisma,
      (tx) =>
        tx.runtimeEnvironment.create({
          data: {
            slug: branchSlug,
            shortcode: `${branchSlug}-${devRoot.shortcode}`,
            apiKey: uniqueId("tr_dev"),
            pkApiKey: uniqueId("pk_dev"),
            projectId: project.id,
            organizationId: organization.id,
            orgMemberId: orgMember.id,
            type: "DEVELOPMENT",
            parentEnvironmentId: devRoot.id,
            branchName: "raced",
            createdAt: winnerCreatedAt(),
          },
        }),
      () =>
        new UpsertBranchService(prisma).call(
          { type: "userMembership", userId: user.id },
          { projectId: project.id, env: "development", branchName: "raced" }
        )
    );

    if (contender.status === "rejected") throw contender.reason;
    expect(contender.value).toMatchObject({
      success: true,
      alreadyExisted: true,
      branch: { id: winner.id },
    });
    await expect(
      prisma.runtimeEnvironment.count({ where: { parentEnvironmentId: devRoot.id } })
    ).resolves.toBe(1);
  });
});
