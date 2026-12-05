import { containerTest } from "@internal/testcontainers";
import type { PrismaClient } from "@trigger.dev/database";
import { describe, expect, vi } from "vitest";
import type { UserFromSession } from "~/services/session.server";

vi.mock("~/db.server", () => ({ prisma: {}, $replica: {} }));

import { SelectBestEnvironmentPresenter } from "~/presenters/SelectBestEnvironmentPresenter.server";

vi.setConfig({ testTimeout: 60_000 });

function rand() {
  return Math.random().toString(36).slice(2, 10);
}

async function seedOrgWithProject(
  prisma: PrismaClient,
  userId: string,
  { deleted }: { deleted: boolean }
) {
  const slug = `org_${rand()}`;
  const organization = await prisma.organization.create({
    data: { title: slug, slug, deletedAt: deleted ? new Date() : null },
  });
  await prisma.orgMember.create({
    data: { userId, organizationId: organization.id, role: "ADMIN" },
  });
  const projectSlug = `proj_${rand()}`;
  const project = await prisma.project.create({
    data: {
      name: projectSlug,
      slug: projectSlug,
      externalRef: projectSlug,
      organizationId: organization.id,
    },
  });
  return { organization, project };
}

function sessionUser(id: string, currentProjectId?: string): UserFromSession {
  return {
    id,
    dashboardPreferences: { currentProjectId, projects: {} },
  } as unknown as UserFromSession;
}

describe("SelectBestEnvironmentPresenter.getBestProject with a deleted organization", () => {
  // Catches: the saved current project winning even though its organization was deleted.
  containerTest("skips a current project whose organization is deleted", async ({ prisma }) => {
    const user = await prisma.user.create({
      data: { email: `${rand()}@example.com`, authenticationMethod: "MAGIC_LINK" },
    });
    const live = await seedOrgWithProject(prisma, user.id, { deleted: false });
    // Created last, so it is also the most recently updated project.
    const orphan = await seedOrgWithProject(prisma, user.id, { deleted: true });

    const presenter = new SelectBestEnvironmentPresenter(prisma);
    const result = await presenter.getBestProject(sessionUser(user.id, orphan.project.id));

    expect(result.project.id).toBe(live.project.id);
    expect(result.organization.id).toBe(live.organization.id);
  });

  // Catches: the fallback picking a deleted organization's project when no live one exists.
  containerTest(
    "throws a 404 when the only project belongs to a deleted organization",
    async ({ prisma }) => {
      const user = await prisma.user.create({
        data: { email: `${rand()}@example.com`, authenticationMethod: "MAGIC_LINK" },
      });
      const orphan = await seedOrgWithProject(prisma, user.id, { deleted: true });

      const presenter = new SelectBestEnvironmentPresenter(prisma);
      const error = await presenter
        .getBestProject(sessionUser(user.id, orphan.project.id))
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(Response);
      expect((error as Response).status).toBe(404);
    }
  );
});
