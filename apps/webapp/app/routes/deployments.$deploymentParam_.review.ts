import { redirect, type LoaderFunctionArgs } from "@remix-run/server-runtime";
import { z } from "zod";
import { prisma } from "~/db.server";
import { redirectWithErrorMessage } from "~/models/message.server";
import { requireUser } from "~/services/session.server";
import { DEPLOYMENT_REVIEW_SEARCH_PARAM } from "~/utils/deploymentReview";
import { rootPath, v3DeploymentPath } from "~/utils/pathBuilder";

const ParamsSchema = z.object({
  deploymentParam: z.string(),
});

/**
 * The link a refused deploy gives: opens the deployment, by its friendly ID, with the review
 * request dialog open. Only for a member of the deployment's org.
 */
export async function loader({ params, request }: LoaderFunctionArgs) {
  const user = await requireUser(request);

  const { deploymentParam } = ParamsSchema.parse(params);

  const deployment = await prisma.workerDeployment.findFirst({
    where: {
      friendlyId: deploymentParam,
      project: {
        organization: {
          members: {
            some: {
              userId: user.id,
            },
          },
        },
      },
    },
    select: {
      shortCode: true,
      environment: {
        select: {
          slug: true,
        },
      },
      project: {
        select: {
          slug: true,
          organization: {
            select: {
              slug: true,
            },
          },
        },
      },
    },
  });

  if (!deployment) {
    return redirectWithErrorMessage(
      rootPath(),
      request,
      "Deployment either doesn't exist or you don't have permission to view it",
      {
        ephemeral: false,
      }
    );
  }

  const path = v3DeploymentPath(
    { slug: deployment.project.organization.slug },
    { slug: deployment.project.slug },
    { slug: deployment.environment.slug },
    { shortCode: deployment.shortCode },
    0
  );
  return redirect(`${path}${path.includes("?") ? "&" : "?"}${DEPLOYMENT_REVIEW_SEARCH_PARAM}=1`);
}
