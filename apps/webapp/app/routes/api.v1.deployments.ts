import { type ActionFunctionArgs, json } from "@remix-run/server-runtime";
import {
  ApiDeploymentListSearchParams,
  InitializeDeploymentRequestBody,
  type InitializeDeploymentResponseBody,
} from "@trigger.dev/core/v3";
import type { DeploymentInitiatedByCredential } from "@trigger.dev/database";
import { $replica } from "~/db.server";
import {
  type ApiAuthenticationResultSuccess,
  authenticateApiKeyWithScope,
} from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import { createLoaderApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import { ServiceValidationError } from "~/v3/services/baseService.server";
import { env } from "~/env.server";
import { resolveDeployBaseImages } from "~/v3/deployBaseImages.server";
import { cliCanFollowDeploymentLogs } from "~/v3/deploymentLogsS2.server";
import { InitializeDeploymentService } from "~/v3/services/initializeDeployment.server";
import { DeploymentAccessError } from "~/v3/deploymentAccess.server";
import { acceptedCliVersion } from "~/v3/cliVersion";

const DEPLOYMENT_ACCESS_DENIED_CODE = "DEPLOYMENT_ACCESS_DENIED";

export async function action({ request, params }: ActionFunctionArgs) {
  // Ensure this is a POST request
  if (request.method.toUpperCase() !== "POST") {
    return json({ error: "Method Not Allowed" }, { status: 405 });
  }

  // Next authenticate the request
  const authResult = await authenticateApiKeyWithScope(request, {
    action: "write",
    resource: { type: "deployments" },
  });

  if (!authResult.ok) {
    logger.info("Invalid or missing api key", { url: request.url });
    return json({ error: authResult.error }, { status: authResult.status });
  }

  const authenticationResult = authResult.authentication;

  // A body that isn't JSON fails the schema check (4xx) instead of throwing (500).
  const rawBody = await request.json().catch(() => undefined);
  const body = InitializeDeploymentRequestBody.safeParse(rawBody);

  if (!body.success) {
    return json({ error: "Invalid body", issues: body.error.issues }, { status: 400 });
  }

  const authenticatedEnv = authenticationResult.environment;

  const service = new InitializeDeploymentService();

  try {
    const result = await service.call(authenticatedEnv, body.data, {
      initiatedByCredential: initiatedByApiKey(authenticationResult.credentialKind),
      cliVersion: acceptedCliVersion(request.headers.get("x-trigger-cli-version")),
    });
    const { deployment, imageRef } = result;

    const responseBody: InitializeDeploymentResponseBody = {
      id: deployment.friendlyId,
      contentHash: deployment.contentHash,
      shortCode: deployment.shortCode,
      version: deployment.version,
      imageTag: imageRef,
      imagePlatform: deployment.imagePlatform,
      supportsMachineImages: true,
      externalId: deployment.externalId ?? undefined,
      outcome: result.outcome,
      ...(result.outcome === "created"
        ? {
            externalBuildData: result.deployment
              .externalBuildData as InitializeDeploymentResponseBody["externalBuildData"],
            baseImages: resolveDeployBaseImages(result.deployment.runtime, {
              base: env.DEPLOY_BASE_IMAGES,
              buildBase: env.DEPLOY_BUILD_BASE_IMAGES,
            }),
            eventStream: cliCanFollowDeploymentLogs() ? result.eventStream : undefined,
            canceledDeployments: result.canceledDeployments,
          }
        : { isPromoted: result.isPromoted }),
    };

    return json(responseBody, { status: 200 });
  } catch (error) {
    // The code tells a deploy refusal apart from an auth failure, so a caller can stop retrying.
    if (error instanceof DeploymentAccessError) {
      return json(
        { error: error.message, code: DEPLOYMENT_ACCESS_DENIED_CODE },
        { status: error.status ?? 403 }
      );
    }
    if (error instanceof ServiceValidationError) {
      return json({ error: error.message }, { status: error.status ?? 400 });
    }

    logger.error("Error initializing deployment", { error, environmentId: authenticatedEnv.id });
    return json({ error: "Internal server error" }, { status: 500 });
  }
}

function initiatedByApiKey(
  credentialKind: ApiAuthenticationResultSuccess["credentialKind"]
): DeploymentInitiatedByCredential | null {
  switch (credentialKind) {
    case "root_api_key":
      return "ROOT_API_KEY";
    case "additional_api_key":
      return "SCOPED_API_KEY";
    default:
      return null;
  }
}

export const loader = createLoaderApiRoute(
  {
    searchParams: ApiDeploymentListSearchParams,
    allowJWT: true,
    corsStrategy: "none",
    authorization: {
      action: "read",
      resource: () => ({ type: "deployments", id: "list" }),
    },
    findResource: async () => 1, // This is a dummy function, we don't need to find a resource
  },
  async ({ searchParams, authentication }) => {
    const limit = Math.max(Math.min(searchParams["page[size]"] ?? 20, 100), 5);

    const afterDeployment = searchParams["page[after]"]
      ? await $replica.workerDeployment.findFirst({
          where: {
            friendlyId: searchParams["page[after]"],
            environmentId: authentication.environment.id,
          },
        })
      : undefined;

    const deployments = await $replica.workerDeployment.findMany({
      where: {
        environmentId: authentication.environment.id,
        ...(afterDeployment ? { id: { lt: afterDeployment.id } } : {}),
        ...getCreatedAtFilter(searchParams),
        ...(searchParams.status ? { status: searchParams.status } : {}),
      },
      orderBy: {
        id: "desc",
      },
      take: limit + 1,
    });

    const hasMore = deployments.length > limit;
    const nextCursor = hasMore ? deployments[limit - 1].friendlyId : undefined;
    const data = hasMore ? deployments.slice(0, limit) : deployments;

    return json({
      data: data.map((deployment) => ({
        id: deployment.friendlyId,
        createdAt: deployment.createdAt,
        shortCode: deployment.shortCode,
        version: deployment.version.toString(),
        runtime: deployment.runtime,
        runtimeVersion: deployment.runtimeVersion,
        status: deployment.status,
        deployedAt: deployment.deployedAt,
        git: deployment.git ?? undefined,
        error: deployment.errorData ?? undefined,
        externalId: deployment.externalId ?? undefined,
      })),
      pagination: {
        next: nextCursor,
      },
    });
  }
);

import parseDuration from "parse-duration";
import { parseDate } from "@trigger.dev/core/v3/isomorphic";

function getCreatedAtFilter(searchParams: ApiDeploymentListSearchParams) {
  if (searchParams.period) {
    const duration = parseDuration(searchParams.period, "ms");

    if (!duration) {
      throw new ServiceValidationError(
        `Invalid search query parameter: period=${searchParams.period}`,
        400
      );
    }

    return {
      createdAt: {
        gte: new Date(Date.now() - duration),
        lte: new Date(),
      },
    };
  }

  if (searchParams.from && searchParams.to) {
    const fromDate = safeDateFromString(searchParams.from, "from");
    const toDate = safeDateFromString(searchParams.to, "to");

    return {
      createdAt: {
        gte: fromDate,
        lte: toDate,
      },
    };
  }

  if (searchParams.from) {
    const fromDate = safeDateFromString(searchParams.from, "from");
    return {
      createdAt: {
        gte: fromDate,
      },
    };
  }

  return {};
}

function safeDateFromString(value: string, paramName: string) {
  const date = parseDate(value);

  if (!date) {
    throw new ServiceValidationError(`Invalid search query parameter: ${paramName}=${value}`, 400);
  }
  return date;
}
