import { json } from "@remix-run/server-runtime";
import { TrustedDeployPolicy } from "@trigger.dev/core/v3";
import { z } from "zod";
import { fromZodError } from "zod-validation-error";
import { prisma } from "~/db.server";
import { createActionPATApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import {
  findTrustedPublishingEnvironment,
  findTrustedPublishingProject,
  getTrustedPublishingConfig,
  readJsonBody,
  resolveTrustedPublishingAuthContext,
  TrustedPublishingEnvironmentName,
} from "~/services/trustedDeploys/api.server";
import {
  deleteTrustedDeployEnvironment,
  saveTrustedDeployEnvironment,
  TrustedDeploySettingsError,
} from "~/services/trustedDeploys/settings.server";

const ParamsSchema = z.object({
  projectRef: z.string(),
  env: TrustedPublishingEnvironmentName,
});

const GrantRequestBody = z
  .object({
    scope: z.unknown(),
    scopeValue: z.unknown().optional(),
    additionalClaims: z.unknown().optional(),
  })
  .strict();

export const action = createActionPATApiRoute(
  {
    method: ["PUT", "DELETE"],
    params: ParamsSchema,
    context: resolveTrustedPublishingAuthContext,
    authorization: { action: "manage", resource: () => ({ type: "project" }) },
  },
  async ({ request, params, authentication }) => {
    const project = await findTrustedPublishingProject(params.projectRef, authentication);
    const environment = await findTrustedPublishingEnvironment(project.id, params.env);

    if (request.method.toUpperCase() === "DELETE") {
      await deleteTrustedDeployEnvironment(project.id, environment.id);
      return json(await getTrustedPublishingConfig(project.id));
    }

    const raw = await readJsonBody(request);
    if (!raw.ok) return raw.response;
    const body = GrantRequestBody.safeParse(raw.body);
    if (!body.success) {
      return json({ error: fromZodError(body.error).toString() }, { status: 400 });
    }
    const policy = TrustedDeployPolicy.safeParse({
      scope: body.data.scope,
      scopeValue: body.data.scopeValue === undefined ? null : body.data.scopeValue,
      additionalClaims: body.data.additionalClaims === undefined ? {} : body.data.additionalClaims,
    });
    if (!policy.success) {
      return json({ error: fromZodError(policy.error).toString() }, { status: 400 });
    }

    const repository = await prisma.trustedDeployRepository.findFirst({
      where: { projectId: project.id },
      select: { updatedAt: true },
    });
    if (!repository) {
      return json({ error: "Save the repository first." }, { status: 409 });
    }

    try {
      await saveTrustedDeployEnvironment(project.id, {
        runtimeEnvironmentId: environment.id,
        type: environment.type,
        repositoryUpdatedAt: repository.updatedAt.toISOString(),
        ...policy.data,
      });
    } catch (error) {
      if (error instanceof TrustedDeploySettingsError) {
        return json({ error: error.message }, { status: 409 });
      }
      throw error;
    }

    return json(await getTrustedPublishingConfig(project.id));
  }
);
