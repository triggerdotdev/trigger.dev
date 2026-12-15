import type { Prisma, PrismaClientOrTransaction, Project } from "@trigger.dev/database";
import { customAlphabet, nanoid } from "nanoid";
import slug from "slug";
import { $replica, prisma } from "~/db.server";
import { userActor } from "~/services/credentialFingerprints.server";
import { logger } from "~/services/logger.server";
import { projectCreated } from "~/services/projectCreated.server";
import { telemetry } from "~/services/telemetry.server";
import { ServiceValidationError } from "~/v3/services/common.server";
import {
  type Organization,
  createDevelopmentEnvironmentForMember,
  createEnvironment,
} from "./organization.server";
export type { Project } from "@trigger.dev/database";

const externalRefGenerator = customAlphabet("abcdefghijklmnopqrstuvwxyz", 20);

type Options = {
  organizationSlug: string;
  name: string;
  userId: string;
  version: "v2" | "v3";
  onboardingData?: Prisma.InputJsonValue;
};

export class ExceededProjectLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExceededProjectLimitError";
  }
}

export async function createProject(
  { organizationSlug, name, userId, version, onboardingData }: Options,
  attemptCount = 0
): Promise<Project & { organization: Organization }> {
  //check the user has permissions to do this
  const organization = await prisma.organization.findFirst({
    select: {
      id: true,
      slug: true,
      isActivated: true,
      maximumConcurrencyLimit: true,
      maximumProjectCount: true,
    },
    where: {
      slug: organizationSlug,
      members: { some: { userId } },
      deletedAt: null,
    },
  });

  if (!organization) {
    throw new Error(
      `User ${userId} does not have permission to create a project in organization ${organizationSlug}`
    );
  }

  if (version === "v3") {
    if (!organization.isActivated) {
      throw new ServiceValidationError(
        "You must select a plan for this organization before creating projects.",
        402
      );
    }
  }

  const projectCount = await prisma.project.count({
    where: {
      organizationId: organization.id,
      deletedAt: null,
    },
  });

  if (projectCount >= organization.maximumProjectCount) {
    throw new ExceededProjectLimitError(
      `This organization has reached the maximum number of projects (${organization.maximumProjectCount}).`
    );
  }

  //ensure the slug is globally unique
  const uniqueProjectSlug = `${slug(name)}-${nanoid(4)}`;
  const projectWithSameSlug = await prisma.project.findFirst({
    where: { slug: uniqueProjectSlug },
  });

  if (attemptCount > 100) {
    throw new Error(`Unable to create project with slug ${uniqueProjectSlug} after 100 attempts`);
  }

  if (projectWithSameSlug) {
    return createProject(
      {
        organizationSlug,
        name,
        userId,
        version,
        onboardingData,
      },
      attemptCount + 1
    );
  }

  const project = await prisma.project.create({
    data: {
      name,
      slug: uniqueProjectSlug,
      organization: {
        connect: {
          slug: organizationSlug,
        },
      },
      externalRef: `proj_${externalRefGenerator()}`,
      version: version === "v3" ? "V3" : "V2",
      // New projects run on the v2 engine. The Prisma column still defaults to V1
      // for historical rows; the V1->V2 upgrade guards on worker-register / deploy
      // stay in place to migrate existing legacy projects.
      engine: "V2",
      defaultRuntime: "node-24",
      onboardingData,
    },
    include: {
      organization: {
        include: {
          members: true,
        },
      },
    },
  });

  const createdBy = userActor(userId);
  try {
    await createEnvironment({
      organization: project.organization,
      project,
      type: "PRODUCTION",
      isBranchableEnvironment: false,
      createdBy,
    });

    for (const member of project.organization.members) {
      await createDevelopmentEnvironmentForMember({
        organization,
        project,
        member,
        createdBy,
      });
    }

    await projectCreated(organization, project, createdBy);
  } catch (error) {
    await removeIncompleteProject(project.id);
    throw error;
  }

  telemetry.project.new({ userId, organizationId: organization.id, project });

  return project;
}

export async function removeIncompleteProject(projectId: string) {
  try {
    await prisma.project.delete({ where: { id: projectId } });
  } catch (cleanupError) {
    logger.error("Failed to remove project after incomplete creation", {
      projectId,
      error: cleanupError,
    });
  }
}

/** The project's organization id, for resource routes that only have the project id. */
export async function resolveOrgIdFromProjectId(projectId: string): Promise<string | null> {
  const project = await $replica.project.findFirst({
    where: { id: projectId },
    select: { organizationId: true },
  });
  return project?.organizationId ?? null;
}

export async function findProjectBySlug(
  orgSlug: string,
  projectSlug: string,
  userId: string,
  db: PrismaClientOrTransaction = $replica
) {
  // Find the project scoped to the organization, making sure the user belongs to that org
  return await db.project.findFirst({
    where: {
      slug: projectSlug,
      deletedAt: null,
      organization: {
        slug: orgSlug,
        deletedAt: null,
        members: { some: { userId } },
      },
    },
  });
}

/**
 * The same membership-scoped lookup with the organization's feature flags attached, for a
 * request that has to answer an org flag as well: one read instead of two.
 */
export async function findProjectWithOrgFlagsBySlug(
  orgSlug: string,
  projectSlug: string,
  userId: string,
  db: PrismaClientOrTransaction = $replica
) {
  return await db.project.findFirst({
    where: {
      slug: projectSlug,
      deletedAt: null,
      organization: {
        slug: orgSlug,
        deletedAt: null,
        members: { some: { userId } },
      },
    },
    include: { organization: { select: { id: true, featureFlags: true } } },
  });
}

export async function findProjectByRef(
  externalRef: string,
  userId: string,
  db: PrismaClientOrTransaction = $replica
) {
  // Find the project scoped to the organization, making sure the user belongs to that org
  return await db.project.findFirst({
    where: {
      externalRef,
      deletedAt: null,
      organization: {
        deletedAt: null,
        members: { some: { userId } },
      },
    },
  });
}
