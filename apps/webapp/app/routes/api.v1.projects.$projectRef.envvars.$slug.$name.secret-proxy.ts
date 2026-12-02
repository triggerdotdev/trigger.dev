import type { ActionFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { SetSecretProxyVariableRequestBody } from "@trigger.dev/core/v3";
import { z } from "zod";
import { prisma } from "~/db.server";
import {
  authenticatedEnvironmentForAuthentication,
  branchNameFromRequest,
} from "~/services/apiAuth.server";
import {
  authenticateEnvVarApiRequest,
  authorizeEnvVarApiRequest,
} from "~/services/environmentVariableApiAccess.server";
import { logger } from "~/services/logger.server";
import {
  checkProxyPolicy,
  DEFAULT_PROXY_ALLOWED_HEADERS,
} from "~/services/secretProxy/placeholder.server";
import { EnvironmentVariablesRepository } from "~/v3/environmentVariables/environmentVariablesRepository.server";

const ParamsSchema = z.object({
  projectRef: z.string(),
  slug: z.string(),
  name: z.string(),
});

const BRANCH_HEADER = "x-trigger-branch";

/**
 * Creates or updates a Secret Proxy value, or moves an existing value into Secret Proxy. Never
 * returns a value.
 */
export async function action({ params, request }: ActionFunctionArgs) {
  if (request.method.toUpperCase() !== "PUT") {
    return json({ error: "Method not allowed" }, { status: 405 });
  }

  const parsedParams = ParamsSchema.safeParse(params);
  if (!parsedParams.success) {
    return json({ error: "Invalid params" }, { status: 400 });
  }

  // Elsewhere a branch on another environment's slug, or one that sanitizes away, resolves to a
  // different environment than the caller named. Refuse both rather than write there.
  const branchHeader = request.headers.get(BRANCH_HEADER);
  const branch = branchNameFromRequest(request);
  if (branchHeader !== null && (parsedParams.data.slug !== "preview" || !branch)) {
    return json(
      { error: "A branch can only be given for the preview environment, as a branch name." },
      { status: 400 }
    );
  }

  try {
    const authResult = await authenticateEnvVarApiRequest(request, "write");
    if (!authResult.ok) {
      return json({ error: authResult.error }, { status: authResult.status });
    }
    const authentication = authResult.authentication;
    // Task code holds its environment's API key and a run token. Either could widen a policy to a
    // host it controls and receive the real value, so only a user may change Secret Proxy values.
    if (authentication.type !== "personalAccessToken") {
      return json(
        { error: "Changing Secret Proxy values needs a personal login. Run `trigger login`." },
        { status: 403 }
      );
    }

    const environment = await authenticatedEnvironmentForAuthentication(
      authentication,
      parsedParams.data.projectRef,
      parsedParams.data.slug,
      branch
    );

    // As in the dashboard, a user who can't read a tier's values can't use Secret Proxy there.
    for (const action of ["write", "read"] as const) {
      const denied = await authorizeEnvVarApiRequest({
        request,
        authType: authentication.type,
        organizationId: environment.organizationId,
        projectId: environment.project.id,
        envType: environment.type,
        action,
      });
      if (denied) return denied;
    }

    // The body holds a credential, and a JSON syntax error can quote it, so the error itself is
    // neither returned nor logged.
    const rawBody: unknown = await request.json().catch(() => undefined);
    const body = SetSecretProxyVariableRequestBody.safeParse(rawBody);
    if (!body.success) {
      return json({ error: "Invalid request body" }, { status: 400 });
    }

    const current = await prisma.environmentVariableValue.findFirst({
      where: {
        environmentId: environment.id,
        variable: { projectId: environment.project.id, key: parsedParams.data.name },
      },
      select: { variableId: true },
    });

    const userId = authentication.result.userId;
    const repository = new EnvironmentVariablesRepository();
    let result;
    if (current) {
      // Fields left out are filled in by the repository, from the policy it reads under its lock.
      result = await repository.saveVaultValue(environment.project.id, {
        id: current.variableId,
        environmentId: environment.id,
        policy: {
          ...(body.data.allowedHosts && { allowedHosts: body.data.allowedHosts }),
          ...(body.data.allowedHeaders && { allowedHeaders: body.data.allowedHeaders }),
        },
        value: body.data.value,
        userId,
      });
    } else {
      if (body.data.value === undefined) {
        return json(
          { error: "This variable has no value in this environment. Pass a value to create it." },
          { status: 404 }
        );
      }
      const checked = checkProxyPolicy({
        allowedHosts: body.data.allowedHosts ?? [],
        allowedHeaders: body.data.allowedHeaders ?? DEFAULT_PROXY_ALLOWED_HEADERS,
      });
      if (!checked.policy) {
        return json({ error: checked.message }, { status: 400 });
      }
      result = await repository.create(environment.project.id, {
        override: true,
        isSecret: true,
        vaultPolicy: checked.policy,
        environmentIds: [environment.id],
        parentEnvironmentId: environment.parentEnvironmentId ?? undefined,
        variables: [{ key: parsedParams.data.name, value: body.data.value }],
        lastUpdatedBy: { type: "user", userId },
      });
    }

    if (!result.success) {
      return json({ error: result.error }, { status: result.conflict ? 409 : 400 });
    }
    return json({ success: true });
  } catch (error) {
    if (error instanceof Response) throw error;
    logger.error("Failed to set Secret Proxy variable", { error, projectRef: params.projectRef });
    return json({ error: "Internal Server Error" }, { status: 500 });
  }
}
