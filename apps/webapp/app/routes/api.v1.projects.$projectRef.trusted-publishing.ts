import { json } from "@remix-run/server-runtime";
import { z } from "zod";
import { createLoaderPATApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import {
  findTrustedPublishingProject,
  getTrustedPublishingConfig,
  resolveTrustedPublishingAuthContext,
} from "~/services/trustedDeploys/api.server";

const ParamsSchema = z.object({
  projectRef: z.string(),
});

export const loader = createLoaderPATApiRoute(
  {
    params: ParamsSchema,
    context: resolveTrustedPublishingAuthContext,
    authorization: { action: "manage", resource: () => ({ type: "project" }) },
  },
  async ({ params, authentication }) => {
    const project = await findTrustedPublishingProject(params.projectRef, authentication);
    return json(await getTrustedPublishingConfig(project.id));
  }
);
