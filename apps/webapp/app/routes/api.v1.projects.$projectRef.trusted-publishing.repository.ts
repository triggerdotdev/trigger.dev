import { json } from "@remix-run/server-runtime";
import { TrustedDeployRepositorySettings } from "@trigger.dev/core/v3";
import { z } from "zod";
import { fromZodError } from "zod-validation-error";
import { createActionPATApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import {
  findTrustedPublishingProject,
  getTrustedPublishingConfig,
  readJsonBody,
  resolveTrustedPublishingAuthContext,
} from "~/services/trustedDeploys/api.server";
import {
  deleteTrustedDeployRepository,
  saveTrustedDeployRepository,
} from "~/services/trustedDeploys/settings.server";

const ParamsSchema = z.object({
  projectRef: z.string(),
});

export const action = createActionPATApiRoute(
  {
    method: ["PUT", "DELETE"],
    params: ParamsSchema,
    context: resolveTrustedPublishingAuthContext,
    authorization: { action: "manage", resource: () => ({ type: "project" }) },
  },
  async ({ request, params, authentication }) => {
    const project = await findTrustedPublishingProject(params.projectRef, authentication);

    if (request.method.toUpperCase() === "DELETE") {
      await deleteTrustedDeployRepository(project.id);
      return json(await getTrustedPublishingConfig(project.id));
    }

    const raw = await readJsonBody(request);
    if (!raw.ok) return raw.response;
    const body = TrustedDeployRepositorySettings.strict().safeParse(raw.body);
    if (!body.success) {
      return json({ error: fromZodError(body.error).toString() }, { status: 400 });
    }

    await saveTrustedDeployRepository(project.id, body.data);
    return json(await getTrustedPublishingConfig(project.id));
  }
);
