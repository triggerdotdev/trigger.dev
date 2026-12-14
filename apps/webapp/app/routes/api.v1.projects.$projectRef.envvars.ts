import { type LoaderFunctionArgs, json } from "@remix-run/server-runtime";
import { tryCatch } from "@trigger.dev/core/v3";
import { isAdditionalApiKey } from "@trigger.dev/core/v3/apiKeys";
import { buildJwtAbility } from "@trigger.dev/rbac";
import { z } from "zod";
import { emptyEnvironmentVariableValuesEnabled } from "~/v3/environmentVariables/emptyValuesFlag.server";
import { $replica, prisma } from "~/db.server";
import { env } from "~/env.server";
import { authenticateApiKeyWithScope } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import { hashApiKey } from "~/utils/apiKeys";
import {
  environmentReadTarget,
  recordRolledUpEnvironmentVariableRead,
} from "~/services/auditLogs/envVarReadAudit.server";
import { envvarAvailabilityCliVersion } from "~/v3/cliVersionPolicyInstance.server";
import { cliVersionLabel } from "~/v3/environmentVariables/cliVersionLabel";
import { environmentVariablesForApiKeyResponse } from "~/v3/environmentVariables/environmentVariablesForApiKeyResponse.server";
import { resolveVariablesForEnvironment } from "~/v3/environmentVariables/environmentVariablesRepository.server";
import { orgFlags } from "~/v3/featureFlags.server";

const ParamsSchema = z.object({
  projectRef: z.string(),
});

const BUILD_ENVVARS_ONLY_ERROR = "This API key can only read build variables.";

async function buildEnvVarsOnlyError(request: Request): Promise<string | undefined> {
  const apiKey = request.headers
    .get("Authorization")
    ?.replace(/^Bearer /, "")
    .trim();
  if (!apiKey || !isAdditionalApiKey(apiKey)) return;
  const [error, key] = await tryCatch(
    $replica.apiKey.findFirst({ where: { keyHash: hashApiKey(apiKey) }, select: { scopes: true } })
  );
  if (error) logger.warn("Couldn't read the refused API key's scopes", { error });
  if (!key) return;
  const ability = buildJwtAbility(key.scopes);
  if (!ability.can("read", { type: "buildEnvVars" })) return;
  return ability.can("write", { type: "deployments" })
    ? `${BUILD_ENVVARS_ONLY_ERROR} To deploy with it, use trigger.dev ${cliVersionLabel(envvarAvailabilityCliVersion)} or later.`
    : BUILD_ENVVARS_ONLY_ERROR;
}

export async function loader({ request, params }: LoaderFunctionArgs) {
  const parsedParams = ParamsSchema.safeParse(params);

  if (!parsedParams.success) {
    return json({ error: "Invalid params" }, { status: 400 });
  }

  // Reading env vars requires the read:envvars scope (root keys authorize
  // everything).
  const authResult = await authenticateApiKeyWithScope(request, {
    action: "read",
    resource: { type: "envvars" },
  });
  if (!authResult.ok) {
    const buildOnlyError =
      authResult.status === 403 ? await buildEnvVarsOnlyError(request) : undefined;
    if (buildOnlyError) {
      return json({ error: buildOnlyError }, { status: 403 });
    }
    return json({ error: authResult.error }, { status: authResult.status });
  }
  const authenticationResult = authResult.authentication;

  const { projectRef } = parsedParams.data;

  const project = await prisma.project.findFirst({
    include: { organization: { select: { id: true, featureFlags: true } } },
    where: {
      externalRef: projectRef,
      environments: {
        some: {
          id: authenticationResult.environment.id,
        },
      },
    },
  });

  if (!project) {
    return json({ error: "Project not found" }, { status: 404 });
  }

  const envVarEnvironment = await prisma.runtimeEnvironment.findFirst({
    where: {
      id: authenticationResult.environment.id,
    },
    include: {
      parentEnvironment: true,
      // Feeds resolveProdApiOrigin; only loaded when internal-origin routing is possible.
      ...(env.INTERNAL_API_ORIGIN
        ? { organization: { select: { id: true, featureFlags: true } } }
        : {}),
    },
  });

  if (!envVarEnvironment) {
    return json({ error: "Environment not found" }, { status: 404 });
  }

  const variables = await resolveVariablesForEnvironment(
    envVarEnvironment,
    envVarEnvironment.parentEnvironment ?? undefined
  );

  recordRolledUpEnvironmentVariableRead({
    action: "envvar.listed",
    organizationId: envVarEnvironment.organizationId,
    projectId: envVarEnvironment.projectId,
    environmentId: envVarEnvironment.id,
    environmentType: envVarEnvironment.type,
    target: environmentReadTarget(envVarEnvironment),
  });

  return json({
    allowEmptyEnvironmentVariableValues: await emptyEnvironmentVariableValuesEnabled(
      orgFlags(project.organization)
    ),
    variables: environmentVariablesForApiKeyResponse(
      variables,
      authenticationResult.devWorkerSessionExpiresAt ? undefined : authenticationResult.apiKey
    ),
  });
}
