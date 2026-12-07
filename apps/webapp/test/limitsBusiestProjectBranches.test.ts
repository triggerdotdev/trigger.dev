import { postgresTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { describe, expect, vi } from "vitest";
import { busiestProjectActiveBranches } from "~/presenters/v3/LimitsPresenter.server";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

async function seedProject(prisma: PrismaClient, organizationId: string, slug: string) {
  const project = await prisma.project.create({
    data: { name: slug, slug, externalRef: `proj_${slug}`, organizationId },
  });
  const parent = await prisma.runtimeEnvironment.create({
    data: {
      type: "PREVIEW",
      slug: "preview",
      isBranchableEnvironment: true,
      projectId: project.id,
      organizationId,
      apiKey: `tr_${slug}`,
      pkApiKey: `pk_${slug}`,
      shortcode: `short_${slug}`,
    },
  });
  return { project, parent };
}

async function seedBranches(
  prisma: PrismaClient,
  seeded: Awaited<ReturnType<typeof seedProject>>,
  count: number,
  options: { archived?: boolean } = {}
) {
  for (let i = 0; i < count; i++) {
    const slug = `${seeded.project.slug}-${options.archived ? "a" : "b"}${i}`;
    await prisma.runtimeEnvironment.create({
      data: {
        type: "PREVIEW",
        slug,
        branchName: slug,
        parentEnvironmentId: seeded.parent.id,
        projectId: seeded.project.id,
        organizationId: seeded.project.organizationId,
        apiKey: `tr_${slug}`,
        pkApiKey: `pk_${slug}`,
        shortcode: `short_${slug}`,
        archivedAt: options.archived ? new Date() : null,
      },
    });
  }
}

describe("busiestProjectActiveBranches", () => {
  postgresTest(
    "returns the most active preview branches in one live project",
    async ({ prisma }) => {
      const org = await prisma.organization.create({ data: { title: "Org", slug: "org" } });
      const other = await prisma.organization.create({ data: { title: "Other", slug: "other" } });

      const busy = await seedProject(prisma, org.id, "busy");
      const quiet = await seedProject(prisma, org.id, "quiet");
      const deleted = await seedProject(prisma, org.id, "deleted");
      const foreign = await seedProject(prisma, other.id, "foreign");

      await seedBranches(prisma, busy, 3);
      await seedBranches(prisma, busy, 4, { archived: true });
      await seedBranches(prisma, quiet, 1);
      await seedBranches(prisma, deleted, 6);
      await prisma.project.update({
        where: { id: deleted.project.id },
        data: { deletedAt: new Date() },
      });
      await seedBranches(prisma, foreign, 9);

      expect(await busiestProjectActiveBranches(prisma, org.id)).toBe(3);
    }
  );

  postgresTest("returns 0 when the org has no branches", async ({ prisma }) => {
    const org = await prisma.organization.create({ data: { title: "Empty", slug: "empty" } });
    await seedProject(prisma, org.id, "lonely");

    expect(await busiestProjectActiveBranches(prisma, org.id)).toBe(0);
  });
});
