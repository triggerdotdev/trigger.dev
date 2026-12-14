import { type LoaderFunctionArgs, json } from "@remix-run/server-runtime";
import { z } from "zod";
import { emptyEnvironmentVariableValuesEnabled } from "~/v3/environmentVariables/emptyValuesFlag.server";
import { orgFlags } from "~/v3/featureFlags.server";
import { prisma } from "~/db.server";
import { env } from "~/env.server";
import { authenticateApiKeyWithScope } from "~/services/apiAuth.server";
import {
  environmentReadTarget,
  recordRolledUpEnvironmentVariableRead,
} from "~/services/auditLogs/envVarReadAudit.server";
import { environmentVariablesForApiKeyResponse } from "~/v3/environmentVariables/environmentVariablesForApiKeyResponse.server";
import { resolveBuildVariablesForEnvironment } from "~/v3/environmentVariables/environmentVariablesRepository.server";

const ParamsSchema = z.object({
  projectRef: z.string(),
});

export async function loader({ request, params }: LoaderFunctionArgs) {
  const parsedParams = ParamsSchema.safeParse(params);

  if (!parsedParams.success) {
    return json({ error: "Invalid params" }, { status: 400 });
  }

  const authResult = await authenticateApiKeyWithScope(request, {
    action: "read",
    resource: [{ type: "buildEnvVars" }, { type: "envvars" }],
  });
  if (!authResult.ok) {
    return json({ error: authResult.error }, { status: authResult.status });
  }
  const authenticationResult = authResult.authentication;
  const { projectRef } = parsedParams.data;

  if (authenticationResult.environment.type === "DEVELOPMENT") {
    return json(
      {
        error: `Development environments have no builds. Read Development variables from /api/v1/projects/${projectRef}/envvars.`,
      },
      { status: 400 }
    );
  }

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
      ...(env.INTERNAL_API_ORIGIN ? { organization: { select: { featureFlags: true } } } : {}),
    },
  });

  if (!envVarEnvironment) {
    return json({ error: "Environment not found" }, { status: 404 });
  }

  const variables = await resolveBuildVariablesForEnvironment(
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
    buildVariablesOnly: true,
  });

  return json({
    allowEmptyEnvironmentVariableValues: await emptyEnvironmentVariableValuesEnabled(
      orgFlags(project.organization)
    ),
    variables: environmentVariablesForApiKeyResponse(variables, authenticationResult.apiKey),
  });
}
