import type { ActionFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { ImportEnvironmentVariablesRequestBody } from "@trigger.dev/core/v3";
import { parse } from "dotenv";
import { z } from "zod";
import {
  authenticatedEnvironmentForAuthentication,
  branchNameFromRequest,
} from "~/services/apiAuth.server";
import {
  authenticateEnvVarApiRequest,
  authorizeEnvVarApiRequest,
} from "~/services/environmentVariableApiAccess.server";
import { ENVIRONMENT_VARIABLE_KEY_TOO_LONG_ERROR } from "~/v3/environmentVariableRules.server";
import { EnvironmentVariablesRepository } from "~/v3/environmentVariables/environmentVariablesRepository.server";

const ParamsSchema = z.object({
  projectRef: z.string(),
  slug: z.string(),
});

export async function action({ params, request }: ActionFunctionArgs) {
  const parsedParams = ParamsSchema.safeParse(params);

  if (!parsedParams.success) {
    return json({ error: "Invalid params" }, { status: 400 });
  }

  const authResult = await authenticateEnvVarApiRequest(request, "write");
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
    action: "write",
  });
  if (denied) return denied;

  const repository = new EnvironmentVariablesRepository();

  const body = await parseImportBody(request);
  if (
    authenticationResult.type === "apiKey" &&
    authenticationResult.result.ok &&
    authenticationResult.result.credentialKind === "run_token" &&
    body.parentVariables &&
    Object.keys(body.parentVariables).length > 0
  ) {
    return json({ error: "Run tokens cannot write parent environment variables" }, { status: 403 });
  }

  const result = await repository.create(
    environment.project.id,
    {
      override: typeof body.override === "boolean" ? body.override : false,
      isSecret: body.isSecret,
      environmentIds: [environment.id],
      // Pass parent environment ID so new variables can inherit isSecret from parent
      parentEnvironmentId: environment.parentEnvironmentId ?? undefined,
      variables: Object.entries(body.variables).map(([key, value]) => ({
        key,
        value,
      })),
      lastUpdatedBy: body.source,
    },
    { imported: true }
  );

  // Only sync parent variables if this is a branch environment
  if (environment.parentEnvironmentId && body.parentVariables) {
    const parentResult = await repository.create(
      environment.project.id,
      {
        override: typeof body.override === "boolean" ? body.override : false,
        isSecret: body.isSecret,
        environmentIds: [environment.parentEnvironmentId],
        variables: Object.entries(body.parentVariables).map(([key, value]) => ({
          key,
          value,
        })),
        lastUpdatedBy: body.source,
      },
      { imported: true }
    );

    const childFailure = !result.success ? result : undefined;
    const parentFailure = !parentResult.success ? parentResult : undefined;
    const variableErrors = [childFailure, parentFailure].flatMap((failure) =>
      failure?.overlongKeys ? (failure.variableErrors ?? []) : []
    );

    if (variableErrors.length > 0) {
      return json(
        { error: ENVIRONMENT_VARIABLE_KEY_TOO_LONG_ERROR, variableErrors },
        { status: 400 }
      );
    }

    if (result.success || parentResult.success) {
      return json({ success: true });
    } else {
      return json(
        {
          error: childFailure?.error || parentFailure?.error || "Unknown error",
          variableErrors: childFailure?.variableErrors || parentFailure?.variableErrors,
        },
        { status: (childFailure ?? parentFailure)?.conflict ? 409 : 400 }
      );
    }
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

async function parseImportBody(request: Request): Promise<ImportEnvironmentVariablesRequestBody> {
  const contentType = request.headers.get("content-type") ?? "application/json";

  if (contentType.includes("multipart/form-data")) {
    // A body that doesn't parse as multipart falls through to "Invalid file" (4xx), not a 500.
    const formData = await request.formData().catch(() => null);

    const file = formData?.get("variables");
    const override = formData?.get("override") === "true";

    if (file instanceof File) {
      const buffer = await file.arrayBuffer();

      const variables = parse(Buffer.from(buffer));

      return { variables, override };
    } else {
      throw json({ error: "Invalid file" }, { status: 400 });
    }
  } else {
    // A body that isn't JSON fails the schema check (4xx) instead of throwing (500).
    const rawBody = await request.json().catch(() => undefined);

    const body = ImportEnvironmentVariablesRequestBody.safeParse(rawBody);

    if (!body.success) {
      throw json({ error: "Invalid body" }, { status: 400 });
    }

    return body.data;
  }
}
