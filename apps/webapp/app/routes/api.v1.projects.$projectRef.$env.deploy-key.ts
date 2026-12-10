import { type ActionFunctionArgs, json } from "@remix-run/server-runtime";
import { BuildRuntime, type GetProjectEnvResponse } from "@trigger.dev/core/v3";
import cuid from "cuid";
import * as semver from "semver";
import { z } from "zod";
import { prisma } from "~/db.server";
import { env as processEnv } from "~/env.server";
import {
  authenticatedEnvironmentForAuthentication,
  authenticateRequest,
  branchNameFromRequest,
} from "~/services/apiAuth.server";
import { saveCredentialFingerprint, userActor } from "~/services/credentialFingerprints.server";
import { authorizePatEnvironmentAccess } from "~/services/environmentVariableApiAccess.server";
import { logger } from "~/services/logger.server";
import { personalAccessTokenUnauthorizedResponse } from "~/services/personalAccessToken.server";
import { generateAdditionalApiKey } from "~/utils/apiKeys";
import { apiKeyPresetOptions } from "~/v3/buildEnvVarsCutoffInstance.server";

// Covers a slow deploy's queue, build and indexing timeouts back to back.
const DEPLOY_KEY_TTL_MS = 2 * 60 * 60_000;
// The first CLI whose deploys and image indexing read /build-envvars; older ones need read:envvars.
const BUILD_ENVVARS_CLI_VERSION = "4.10.0";
const readsBuildEnvVars = (cliVersion: string | null) => {
  const parsed = cliVersion ? semver.parse(cliVersion) : null;
  return !!parsed && semver.gte(parsed, BUILD_ENVVARS_CLI_VERSION);
};
const DEPLOY_ONLY_PRESET_ID = "DEPLOY_ONLY";
// The grants of the DEPLOY_ONLY API key preset, before and from the org's build env vars cutoff.
const deployOnlyScopes = (variables: "envvars" | "buildEnvVars") => [
  "read:deployments",
  "write:deployments",
  `read:${variables}`,
  `write:${variables}`,
  "write:branches",
];

const ParamsSchema = z.object({
  projectRef: z.string(),
  env: z.enum(["staging", "prod", "preview"]),
});

/**
 * Exchanges a PAT or OAT for a short-lived deploy-only key, so a logged-in CLI deploy never
 * holds the environment's root key. Authorized exactly like the root key bootstrap route.
 */
export async function action({ request, params }: ActionFunctionArgs) {
  if (request.method.toUpperCase() !== "POST") {
    return json({ error: "Method Not Allowed" }, { status: 405 });
  }

  const parsedParams = ParamsSchema.safeParse(params);
  if (!parsedParams.success) {
    return json({ error: "Invalid Params" }, { status: 400 });
  }
  const { projectRef, env } = parsedParams.data;

  try {
    const authentication = await authenticateRequest(request, {
      personalAccessToken: true,
      organizationAccessToken: true,
      apiKey: false,
    });
    if (!authentication) {
      return personalAccessTokenUnauthorizedResponse(request);
    }

    const environment = await authenticatedEnvironmentForAuthentication(
      authentication,
      projectRef,
      env,
      branchNameFromRequest(request)
    );

    const denied = await authorizePatEnvironmentAccess({
      request,
      authType: authentication.type,
      organizationId: environment.organizationId,
      projectId: environment.project.id,
      envType: environment.type,
      resource: "apiKeys",
      action: "read",
    });
    if (denied) return denied;

    const isPat = authentication.type === "personalAccessToken";
    const sourceExpiresAt = isPat
      ? authentication.result.validUntil
      : authentication.result.expiresAt;
    const now = Date.now();
    const expiresAt = new Date(
      Math.min(now + DEPLOY_KEY_TTL_MS, sourceExpiresAt?.getTime() ?? Infinity)
    );
    if (expiresAt.getTime() <= now) {
      return json({ error: "Access token expired" }, { status: 401 });
    }

    // Branch keys live on the Preview parent and select the branch with the x-trigger-branch
    // header, like every other Preview key.
    const keyEnvironmentId = environment.parentEnvironmentId ?? environment.id;
    const { deployReadsBuildEnvVarsOnly } = await apiKeyPresetOptions(
      environment.organizationId,
      environment.type
    );
    const { apiKey, keyHash, lastFour } = generateAdditionalApiKey(environment.type);
    const id = cuid();
    const name = "CLI deploy";

    await saveCredentialFingerprint({
      kind: "additional_api_key",
      value: apiKey,
      organizationId: environment.organizationId,
      projectId: environment.project.id,
      environmentId: keyEnvironmentId,
      credentialId: id,
      name,
      createdBy: isPat
        ? userActor(authentication.result.userId)
        : { type: "oat", id: authentication.result.tokenId },
      expiresAt,
    });
    await prisma.apiKey.create({
      data: {
        id,
        name,
        keyHash,
        lastFour,
        expiresAt,
        runtimeEnvironmentId: keyEnvironmentId,
        createdByUserId: isPat ? authentication.result.userId : null,
        issuedBy: "SYSTEM",
        presetId: DEPLOY_ONLY_PRESET_ID,
        scopes: deployOnlyScopes(
          deployReadsBuildEnvVarsOnly &&
            readsBuildEnvVars(request.headers.get("x-trigger-cli-version"))
            ? "buildEnvVars"
            : "envvars"
        ),
      },
    });

    const result: GetProjectEnvResponse = {
      apiKey,
      name: environment.project.name,
      apiUrl: processEnv.API_ORIGIN ?? processEnv.APP_ORIGIN,
      projectId: environment.project.id,
      defaultRuntime:
        BuildRuntime.nullable().safeParse(environment.project.defaultRuntime ?? null).data ?? null,
    };

    return json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Response) throw error;
    logger.error("Failed to create CLI deploy key", { error, projectRef });
    return json({ error: "Internal Server Error" }, { status: 500 });
  }
}
