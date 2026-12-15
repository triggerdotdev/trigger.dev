import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { CreateEnvironmentVariableRequestBody } from "@trigger.dev/core/v3";
import { z } from "zod";
import {
  authenticatedEnvironmentForAuthentication,
  branchNameFromRequest,
} from "~/services/apiAuth.server";
import {
  environmentReadTarget,
  recordRolledUpEnvironmentVariableRead,
} from "~/services/auditLogs/envVarReadAudit.server";
import {
  authenticateEnvVarApiRequest,
  authenticateEnvVarWriteRequest,
  authorizeEnvVarApiRequest,
  authorizeEnvVarWriteRequest,
  isBuildScopedKey,
} from "~/services/environmentVariableApiAccess.server";
import { refuseBuildScopedAvailability } from "~/v3/environmentVariables/availabilityApi.server";
import { EnvironmentVariablesRepository } from "~/v3/environmentVariables/environmentVariablesRepository.server";
import { HIDDEN_FROM_BUILDS_ERROR } from "~/v3/environmentVariables/repository";

const ParamsSchema = z.object({
  projectRef: z.string(),
  slug: z.string(),
});

const CreateBody = CreateEnvironmentVariableRequestBody.extend({
  createOnly: z.boolean().optional(),
});

export async function action({ params, request }: ActionFunctionArgs) {
  const parsedParams = ParamsSchema.safeParse(params);

  if (!parsedParams.success) {
    return json({ error: "Invalid params" }, { status: 400 });
  }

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

  // A body that isn't JSON fails the schema check (4xx) instead of throwing (500).
  const jsonBody = await request.json().catch(() => undefined);

  const body = CreateBody.safeParse(jsonBody);

  if (!body.success) {
    return json({ error: "Invalid request body", issues: body.error.issues }, { status: 400 });
  }

  const refused = refuseBuildScopedAvailability(
    authenticationResult,
    environment.type,
    body.data.availability
  );
  if (refused) return refused;

  const repository = new EnvironmentVariablesRepository();

  const result = await repository.create(environment.project.id, {
    override: true,
    createOnly: body.data.createOnly,
    environmentIds: [environment.id],
    isSecret: body.data.isSecret,
    availability: body.data.availability,
    variables: [
      {
        key: body.data.name,
        value: body.data.value,
      },
    ],
    fromBuild: isBuildScopedKey(authenticationResult, environment.type),
  });

  if (result.success && result.skippedKeys?.length) {
    return json({ error: HIDDEN_FROM_BUILDS_ERROR }, { status: 403 });
  }
  if (result.success) {
    return json({ success: true });
  } else {
    return json(
      { error: result.error, variableErrors: result.variableErrors },
      { status: result.conflict ? 409 : 400 }
    );
  }
}

export async function loader({ params, request }: LoaderFunctionArgs) {
  const parsedParams = ParamsSchema.safeParse(params);

  if (!parsedParams.success) {
    return json({ error: "Invalid params" }, { status: 400 });
  }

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

  const repository = new EnvironmentVariablesRepository();

  const variables = await repository.getEnvironmentWithRedactedSecrets(
    environment.project.id,
    environment.id,
    environment.parentEnvironmentId ?? undefined
  );

  recordRolledUpEnvironmentVariableRead({
    action: "envvar.listed",
    organizationId: environment.organizationId,
    projectId: environment.project.id,
    environmentId: environment.id,
    environmentType: environment.type,
    target: environmentReadTarget(environment),
  });

  return json(
    variables.map((variable) => ({
      name: variable.key,
      value: variable.value,
      isSecret: variable.isSecret,
      ...(variable.isSecretProxy && { isSecretProxy: true }),
      availability: variable.availability,
    }))
  );
}
