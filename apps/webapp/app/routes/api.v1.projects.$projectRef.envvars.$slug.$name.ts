import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { UpdateEnvironmentVariableRequestBody } from "@trigger.dev/core/v3";
import { z } from "zod";
import { prisma } from "~/db.server";
import {
  authenticatedEnvironmentForAuthentication,
  branchNameFromRequest,
} from "~/services/apiAuth.server";
import {
  environmentVariableReadTarget,
  recordRolledUpEnvironmentVariableRead,
} from "~/services/auditLogs/envVarReadAudit.server";
import { logger } from "~/services/logger.server";
import {
  authenticateEnvVarApiRequest,
  authenticateEnvVarWriteRequest,
  authorizeEnvVarApiRequest,
  authorizeEnvVarWriteRequest,
  isBuildScopedKey,
} from "~/services/environmentVariableApiAccess.server";
import { refuseBuildScopedAvailability } from "~/v3/environmentVariables/availabilityApi.server";
import { EnvironmentVariablesRepository } from "~/v3/environmentVariables/environmentVariablesRepository.server";
import {
  VALUE_NOT_FOUND_ERROR,
  VARIABLE_NOT_FOUND_ERROR,
} from "~/v3/environmentVariables/repository";

const ParamsSchema = z.object({
  projectRef: z.string(),
  slug: z.string(),
  name: z.string(),
});

export async function action({ params, request }: ActionFunctionArgs) {
  const parsedParams = ParamsSchema.safeParse(params);

  if (!parsedParams.success) {
    return json({ error: "Invalid params" }, { status: 400 });
  }

  try {
    const authResult = await authenticateEnvVarWriteRequest(request);
    if (!authResult.ok) {
      return json({ error: authResult.error }, { status: authResult.status });
    }
    const authenticationResult = authResult.authentication;

    const environment = await authenticatedEnvironmentForAuthentication(
      authenticationResult,
      parsedParams.data.projectRef,
      parsedParams.data.slug,
      branchNameFromRequest(request)
    );

    const denied = await authorizeEnvVarWriteRequest({
      request,
      authType: authenticationResult.type,
      ability:
        authenticationResult.type === "apiKey" && authenticationResult.result.ok
          ? authenticationResult.result.ability
          : undefined,
      organizationId: environment.organizationId,
      projectId: environment.project.id,
      envType: environment.type,
    });
    if (denied) return denied;

    // Find the environment variable
    const variable = await prisma.environmentVariable.findFirst({
      where: {
        key: parsedParams.data.name,
        projectId: environment.project.id,
      },
    });

    if (!variable) {
      return json({ error: "Environment variable not found" }, { status: 404 });
    }

    const repository = new EnvironmentVariablesRepository();
    const fromBuild = isBuildScopedKey(authenticationResult, environment.type);

    switch (request.method.toUpperCase()) {
      case "DELETE": {
        const result = await repository.deleteValue(
          environment.project.id,
          { id: variable.id, environmentId: environment.id },
          { fromBuild }
        );

        if (result.success) {
          return json({ success: true });
        } else {
          return json(
            { error: result.error },
            {
              status:
                result.error === VALUE_NOT_FOUND_ERROR || result.error === VARIABLE_NOT_FOUND_ERROR
                  ? 404
                  : failureStatus(result),
            }
          );
        }
      }
      case "PUT":
      case "POST": {
        // A body that isn't JSON fails the schema check (4xx) instead of throwing (500).
        const jsonBody = await request.json().catch(() => undefined);

        const body = UpdateEnvironmentVariableRequestBody.safeParse(jsonBody);

        if (!body.success) {
          return json(
            { error: "Invalid request body", issues: body.error.issues },
            { status: 400 }
          );
        }

        const refused = refuseBuildScopedAvailability(
          authenticationResult,
          environment.type,
          body.data.availability
        );
        if (refused) return refused;

        const result = await repository.edit(environment.project.id, {
          values: [
            {
              value: body.data.value,
              environmentId: environment.id,
            },
          ],
          id: variable.id,
          fromBuild,
          availability: body.data.availability,
        });

        if (result.success) {
          return json({ success: true });
        } else {
          return json({ error: result.error }, { status: failureStatus(result) });
        }
      }
    }
  } catch (error) {
    if (error instanceof Response) throw error;
    logger.error("Failed to update environment variable", { error, projectRef: params.projectRef });
    return json({ error: "Internal Server Error" }, { status: 500 });
  }
}

function failureStatus(failure: { conflict?: true; hiddenFromBuilds?: true }) {
  return failure.hiddenFromBuilds ? 403 : failure.conflict ? 409 : 400;
}

export async function loader({ params, request }: LoaderFunctionArgs) {
  const parsedParams = ParamsSchema.safeParse(params);

  if (!parsedParams.success) {
    return json({ error: "Invalid params" }, { status: 400 });
  }

  try {
    const authResult = await authenticateEnvVarApiRequest(request, "read");
    if (!authResult.ok) {
      return json({ error: authResult.error }, { status: authResult.status });
    }
    const authenticationResult = authResult.authentication;

    const environment = await authenticatedEnvironmentForAuthentication(
      authenticationResult,
      parsedParams.data.projectRef,
      parsedParams.data.slug,
      branchNameFromRequest(request)
    );

    const denied = await authorizeEnvVarApiRequest({
      request,
      authType: authenticationResult.type,
      ability:
        authenticationResult.type === "apiKey" && authenticationResult.result.ok
          ? authenticationResult.result.ability
          : undefined,
      organizationId: environment.organizationId,
      projectId: environment.project.id,
      envType: environment.type,
      action: "read",
    });
    if (denied) return denied;

    // Find the environment variable
    const variable = await prisma.environmentVariable.findFirst({
      where: {
        key: parsedParams.data.name,
        projectId: environment.project.id,
      },
    });

    if (!variable) {
      return json({ error: "Environment variable not found" }, { status: 404 });
    }

    const repository = new EnvironmentVariablesRepository();

    const variables = await repository.getEnvironmentWithRedactedSecrets(
      environment.project.id,
      environment.id,
      environment.parentEnvironmentId ?? undefined
    );

    const environmentVariable = variables.find((v) => v.key === parsedParams.data.name);

    if (!environmentVariable) {
      return json({ error: "Environment variable not found" }, { status: 404 });
    }

    recordRolledUpEnvironmentVariableRead({
      action: "envvar.read",
      organizationId: environment.organizationId,
      projectId: environment.project.id,
      environmentId: environment.id,
      environmentType: environment.type,
      target: environmentVariableReadTarget(variable),
    });

    return json({
      name: environmentVariable.key,
      value: environmentVariable.value,
      isSecret: environmentVariable.isSecret,
      ...(environmentVariable.isSecretProxy && { isSecretProxy: true }),
      availability: environmentVariable.availability,
    });
  } catch (error) {
    if (error instanceof Response) throw error;
    logger.error("Failed to get environment variable", { error, projectRef: params.projectRef });
    return json({ error: "Internal Server Error" }, { status: 500 });
  }
}
