import { type ActionFunctionArgs, type LoaderFunctionArgs, json } from "@remix-run/server-runtime";
import { z } from "zod";
import { $replica } from "~/db.server";
import { withAdminApi } from "~/services/adminApi.server";
import { logger } from "~/services/logger.server";
import { requireAdminApiRequest } from "~/services/personalAccessToken.server";
import { AdminProjectAllowedRegionsService } from "~/v3/services/adminProjectAllowedRegions.server";
import { ServiceValidationError } from "~/v3/services/common.server";

const ParamsSchema = z.object({
  projectId: z.string(),
});

const RegionsSchema = z.array(z.string().min(1)).min(1);

const RequestBodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("add"),
    regions: RegionsSchema,
    expectedAllowedRegions: z.array(z.string()).optional(),
  }),
  z.object({
    action: z.literal("remove"),
    regions: RegionsSchema,
    expectedAllowedRegions: z.array(z.string()).optional(),
  }),
  z.object({
    action: z.literal("reset"),
    confirm: z.boolean().optional(),
    expectedAllowedRegions: z.array(z.string()).optional(),
  }),
]);

/** The org a grant must cover to change this project: read only when a grant is asked. */
async function projectOrganizationId(projectId: string | undefined): Promise<string | undefined> {
  if (!projectId) return undefined;
  const project = await $replica.project.findFirst({
    where: { id: projectId },
    select: { organizationId: true },
  });
  return project?.organizationId;
}

async function handleLoader({ request, params }: LoaderFunctionArgs) {
  await requireAdminApiRequest(request, {
    capability: "BACK_OFFICE_VIEW",
    organizationId: () => projectOrganizationId(params.projectId),
  });

  const { projectId } = ParamsSchema.parse(params);

  try {
    const result = await new AdminProjectAllowedRegionsService().get({ projectId });
    return json({ projectId, ...result });
  } catch (error) {
    if (error instanceof ServiceValidationError) {
      return json({ error: error.message }, { status: error.status ?? 400 });
    }
    throw error;
  }
}

async function handleAction({ request, params }: ActionFunctionArgs) {
  const adminUser = await requireAdminApiRequest(request, {
    capability: "BACK_OFFICE_EDIT",
    organizationId: () => projectOrganizationId(params.projectId),
  });

  if (request.method !== "POST") {
    return json({ error: "method not allowed" }, { status: 405, headers: { Allow: "POST" } });
  }

  const { projectId } = ParamsSchema.parse(params);

  const body = RequestBodySchema.safeParse(await request.json().catch(() => undefined));

  if (!body.success) {
    return json(
      {
        error:
          'body must be {"action": "add" | "remove", "regions": [masterQueue, ...]} or {"action": "reset"}, with an optional "expectedAllowedRegions" list',
      },
      { status: 400 }
    );
  }

  const service = new AdminProjectAllowedRegionsService();

  try {
    const result =
      body.data.action === "add"
        ? await service.add({ projectId, ...body.data })
        : body.data.action === "remove"
          ? await service.remove({ projectId, ...body.data })
          : await service.reset({
              projectId,
              expectedAllowedRegions: body.data.expectedAllowedRegions,
              confirm: body.data.confirm === true,
            });

    logger.info("Project allowed regions changed", {
      projectId,
      action: body.data.action,
      previous: result.previous,
      current: result.current,
      seededFrom: result.seededFrom,
      userId: adminUser.id,
    });

    return json({ projectId, allowedRegions: result });
  } catch (error) {
    if (error instanceof ServiceValidationError) {
      return json({ error: error.message }, { status: error.status ?? 400 });
    }
    throw error;
  }
}

export const loader = withAdminApi(handleLoader);
export const action = withAdminApi(handleAction);
