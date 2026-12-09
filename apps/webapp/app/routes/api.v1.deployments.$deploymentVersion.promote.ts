import type { ActionFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { z } from "zod";
import { $replica, prisma } from "~/db.server";
import { authenticateApiKeyWithScope } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import { authenticateProjectAccessToken } from "~/services/projectAccessToken.server";
import { scopeAuthorizationError } from "~/services/routeBuilders/apiBuilder.server";
import { tenantContext, tenantContextFromAuthEnvironment } from "~/services/tenantContext.server";
import { ServiceValidationError } from "~/v3/services/baseService.server";
import { ChangeCurrentDeploymentService } from "~/v3/services/changeCurrentDeployment.server";
import { apiKeyActorName } from "~/v3/services/skewProtectionThreshold.server";

const ParamsSchema = z.object({
  deploymentVersion: z.string(),
});

const promotionPermission = { action: "write", resource: { type: "deployments" } };

export async function action({ request, params }: ActionFunctionArgs) {
  // Ensure this is a POST request
  if (request.method.toUpperCase() !== "POST") {
    return json({ error: "Method Not Allowed" }, { status: 405 });
  }

  const parsedParams = ParamsSchema.safeParse(params);

  if (!parsedParams.success) {
    return json({ error: "Invalid params" }, { status: 400 });
  }

  try {
    const accessToken = await authenticateProjectAccessToken(request);
    if (
      accessToken &&
      !accessToken.ability.can(promotionPermission.action, promotionPermission.resource)
    ) {
      return json(
        {
          error: scopeAuthorizationError(promotionPermission.action, promotionPermission.resource),
        },
        { status: 403 }
      );
    }

    // Keep the legacy key checks, including the rotation grace window.
    const authResult = accessToken
      ? { ok: true as const, authentication: accessToken.authentication }
      : await authenticateApiKeyWithScope(request, promotionPermission);
    if (!authResult.ok) {
      logger.info("Invalid or missing api key", { url: request.url });
      return json({ error: authResult.error }, { status: authResult.status });
    }

    const { authentication } = authResult;
    const authenticatedEnv = authentication.environment;
    if (accessToken) {
      tenantContext.enrich(
        tenantContextFromAuthEnvironment(authenticatedEnv, authentication.actor)
      );
    }

    const url = new URL(request.url);
    const allowRollbacks = url.searchParams.get("allowRollbacks") === "true";

    const { deploymentVersion } = parsedParams.data;

    const deployment = await prisma.workerDeployment.findFirst({
      where: {
        version: deploymentVersion,
        environmentId: authenticatedEnv.id,
      },
    });

    if (!deployment) {
      return json({ error: "Deployment not found" }, { status: 404 });
    }

    try {
      const service = new ChangeCurrentDeploymentService();
      const result = await service.call(deployment, "promote", {
        disableVersionCheck: allowRollbacks,
        actor:
          authentication.type === "PAT"
            ? { userId: authentication.actor.sub }
            : authentication.type === "OAT"
              ? undefined
              : { apiKeyName: await apiKeyActorName($replica, authentication.apiKey) },
      });

      return json(
        {
          id: deployment.friendlyId,
          version: deployment.version,
          shortCode: deployment.shortCode,
          ...(result.skewProtectionThresholdsCleared
            ? {
                // The same layout as GET /api/v1/deployments/skew-protection-threshold.
                skewProtectionThresholdCleared: {
                  threshold: result.skewProtectionThresholdsCleared.environment ?? null,
                  tasks: Object.fromEntries(
                    result.skewProtectionThresholdsCleared.tasks.map(({ task, version }) => [
                      task,
                      { version },
                    ])
                  ),
                },
              }
            : {}),
        },
        { status: 200 }
      );
    } catch (error) {
      if (error instanceof ServiceValidationError) {
        return json({ error: error.message }, { status: 400 });
      } else {
        return json({ error: "Failed to promote deployment" }, { status: 500 });
      }
    }
  } catch (error) {
    if (error instanceof Response) throw error;
    logger.error("Failed to promote deployment", { error });
    return json({ error: "Internal Server Error" }, { status: 500 });
  }
}
