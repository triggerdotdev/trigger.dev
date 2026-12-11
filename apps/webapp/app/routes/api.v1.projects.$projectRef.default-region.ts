import { json } from "@remix-run/server-runtime";
import { z } from "zod";
import { prisma } from "~/db.server";
import { createActionPATApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import { setDefaultRegionByName } from "~/v3/services/setDefaultRegion.server";

const ParamsSchema = z.object({
  projectRef: z.string(),
});

const SetDefaultRegionRequestBody = z.object({
  // The worker group name (region name), e.g. "aws-us-east-1".
  region: z.string().min(1),
});

// Clearing the default is unsupported: SetDefaultRegionService has no path to
// unset defaultWorkerGroupId, so only PUT is implemented (other methods 405).
export const action = createActionPATApiRoute(
  {
    method: "PUT",
    params: ParamsSchema,
    body: SetDefaultRegionRequestBody,
    // Resolve the org (id only, no membership) so the plugin can compute the
    // caller's role floor for the manage:project gate below.
    context: async ({ projectRef }) => {
      const project = await prisma.project.findFirst({
        where: { externalRef: projectRef, deletedAt: null },
        select: { organizationId: true },
      });
      return project ? { organizationId: project.organizationId } : {};
    },
    authorization: { action: "manage", resource: () => ({ type: "project" }) },
  },
  async ({ params, body, authentication }) => {
    // Membership floor: resolve scoped to the caller so a non-member gets a 404
    // (the authorization block enforces the role; this enforces membership).
    const project = await prisma.project.findFirst({
      where: {
        externalRef: params.projectRef,
        organization: {
          deletedAt: null,
          members: { some: { userId: authentication.userId } },
        },
        deletedAt: null,
      },
      select: { id: true, slug: true },
    });

    if (!project) {
      return json({ error: "Project not found" }, { status: 404 });
    }

    const result = await setDefaultRegionByName({
      userId: authentication.userId,
      project,
      regionName: body.region,
    });

    if (!result.ok) {
      return json(result.body, { status: 400 });
    }

    return json({ id: result.region.id, name: result.region.name });
  }
);
