import { json } from "@remix-run/server-runtime";
import type { GetProjectResponseBody, GetProjectsResponseBody } from "@trigger.dev/core/v3";
import { CreateProjectRequestBody, tryCatch } from "@trigger.dev/core/v3";
import { z } from "zod";
import { prisma } from "~/db.server";
import {
  createProject,
  ExceededProjectLimitError,
  removeIncompleteProject,
} from "~/models/project.server";
import { RegionsPresenter } from "~/presenters/v3/RegionsPresenter.server";
import { logger } from "~/services/logger.server";
import {
  checkAuth,
  createActionPATApiRoute,
  createLoaderPATApiRoute,
  scopeAuthorizationError,
} from "~/services/routeBuilders/apiBuilder.server";
import { ServiceValidationError } from "~/v3/services/common.server";
import { setDefaultRegionByName } from "~/v3/services/setDefaultRegion.server";
import { orgParamWhere } from "~/utils/orgParamWhere";

const ParamsSchema = z.object({
  orgParam: z.string(),
});

export const loader = createLoaderPATApiRoute(
  {
    params: ParamsSchema,
  },
  async ({ params, authentication }) => {
    const projects = await prisma.project.findMany({
      where: {
        organization: {
          ...orgParamWhere(params.orgParam),
          deletedAt: null,
          members: {
            some: {
              userId: authentication.userId,
            },
          },
        },
        version: "V3",
        deletedAt: null,
      },
      include: {
        organization: true,
        defaultWorkerGroup: { select: { name: true } },
      },
    });

    if (!projects) {
      return json({ error: "Projects not found" }, { status: 404 });
    }

    const result: GetProjectsResponseBody = projects.map((project) => ({
      id: project.id,
      externalRef: project.externalRef,
      name: project.name,
      slug: project.slug,
      createdAt: project.createdAt,
      defaultRegion: project.defaultWorkerGroup?.name ?? null,
      organization: {
        id: project.organization.id,
        title: project.organization.title,
        slug: project.organization.slug,
        createdAt: project.organization.createdAt,
      },
    }));

    return json(result);
  }
);

export const action = createActionPATApiRoute(
  {
    method: "POST",
    params: ParamsSchema,
    body: CreateProjectRequestBody,
    // Resolve the org (id only, no membership) so the plugin can compute the
    // caller's role floor.
    context: async ({ orgParam }) => {
      const org = await prisma.organization.findFirst({
        where: { ...orgParamWhere(orgParam), deletedAt: null },
        select: { id: true },
      });
      return org ? { organizationId: org.id } : {};
    },
    // No authorization gate: creating a project is a member-level action
    // (mirrors the dashboard), not an owner-only one like rename/delete.
  },
  async ({ params, body, authentication, ability }) => {
    const organization = await prisma.organization.findFirst({
      where: {
        ...orgParamWhere(params.orgParam),
        deletedAt: null,
        members: {
          some: {
            userId: authentication.userId,
          },
        },
      },
    });

    if (!organization) {
      return json({ error: "Organization not found" }, { status: 404 });
    }

    if (body.defaultRegion !== undefined) {
      const manageProject = { type: "project" } as const;
      if (!checkAuth(ability, "manage", manageProject)) {
        return json(
          {
            error: scopeAuthorizationError("manage", manageProject),
            code: "unauthorized",
            param: "access_token",
            type: "authorization",
          },
          { status: 403 }
        );
      }
    }

    const [error, project] = await tryCatch(
      createProject({
        organizationSlug: organization.slug,
        name: body.name,
        userId: authentication.userId,
        version: "v3",
      })
    );

    if (error) {
      logger.error("Failed to create project", { error });
      if (error instanceof ServiceValidationError) {
        return json({ error: error.message }, { status: error.status ?? 400 });
      }
      if (error instanceof ExceededProjectLimitError) {
        return json({ error: error.message }, { status: 400 });
      }
      return json({ error: "Failed to create project" }, { status: 400 });
    }

    let defaultRegion = project.defaultWorkerGroupId
      ? ((
          await prisma.workerInstanceGroup.findFirst({
            where: { id: project.defaultWorkerGroupId },
            select: { name: true },
          })
        )?.name ?? null)
      : null;

    if (body.defaultRegion !== undefined) {
      const [regionError, regionResult] = await tryCatch(
        setDefaultRegionByName({
          userId: authentication.userId,
          project,
          regionName: body.defaultRegion,
          presenter: new RegionsPresenter(prisma, prisma),
        })
      );

      if (regionError) {
        await removeIncompleteProject(project.id);
        throw regionError;
      }

      if (!regionResult.ok) {
        await removeIncompleteProject(project.id);
        return json(regionResult.body, { status: 400 });
      }

      defaultRegion = regionResult.region.name;
    }

    const result: GetProjectResponseBody = {
      id: project.id,
      externalRef: project.externalRef,
      name: project.name,
      slug: project.slug,
      createdAt: project.createdAt,
      defaultRegion,
      organization: {
        id: project.organization.id,
        title: project.organization.title,
        slug: project.organization.slug,
        createdAt: project.organization.createdAt,
      },
    };

    return json(result);
  }
);
