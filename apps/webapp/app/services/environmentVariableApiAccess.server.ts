import { json } from "@remix-run/server-runtime";
import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import { isUserActorToken } from "@trigger.dev/rbac";
import type { RbacAbility } from "@trigger.dev/rbac";
import {
  authenticateApiKeyRequest,
  authenticateRequest,
  authenticateRequestWithScopedApiKey,
  type AuthenticationResult,
  type ScopedApiKeyAuthenticationDependencies,
} from "~/services/apiAuth.server";
import {
  personalAccessTokenAuthFailureBody,
  resolveAndRecheckUserActorClaims,
} from "~/services/personalAccessToken.server";
import { notePersonalAccessTokenAuthentication } from "~/services/auditLogs/auditContext.server";
import { rbac } from "~/services/rbac.server";

type EnvironmentScopedResource =
  | "envvars"
  | "buildEnvVars"
  | "apiKeys"
  | "deployments"
  | "branches";

type EnvironmentScopedAuthentication =
  | { ok: true; authentication: AuthenticationResult }
  | { ok: false; status: 401 | 403; error: string };

/**
 * Returns the credential already presented by an authenticated API-key caller.
 * API-key exchanges must reuse this value instead of exposing the environment's
 * root credential.
 */
export function presentedApiKeyFromAuthentication(
  authentication: AuthenticationResult
): string | undefined {
  return authentication.type === "apiKey" && authentication.result.ok
    ? authentication.result.apiKey
    : undefined;
}

export function apiKeyForProjectEnvironmentBootstrap(
  authentication: AuthenticationResult,
  rootApiKey: string | null
): string | undefined {
  return presentedApiKeyFromAuthentication(authentication) ?? rootApiKey ?? undefined;
}

/**
 * Keep PAT/OAT authentication on the legacy path while routing machine API
 * keys through the RBAC controller, where plugin grants are applied.
 */
type AuthenticationDependencies = ScopedApiKeyAuthenticationDependencies;

type BootstrapAuthenticationDependencies = {
  authenticateRequest: typeof authenticateRequest;
  authenticateApiKeyRequest: typeof authenticateApiKeyRequest;
};

async function authenticateEnvironmentScopedApiRequest(
  request: Request,
  action: "read" | "write",
  resource: EnvironmentScopedResource | EnvironmentScopedResource[],
  dependencies?: AuthenticationDependencies
): Promise<EnvironmentScopedAuthentication> {
  return authenticateRequestWithScopedApiKey(
    request,
    {
      personalAccessToken: true,
      organizationAccessToken: true,
      apiKey: {
        action,
        resource: Array.isArray(resource) ? resource.map((type) => ({ type })) : { type: resource },
        allowRunToken: [resource].flat().includes("envvars"),
      },
    },
    dependencies
  );
}

/**
 * Bootstrap accepts any valid private environment key. Unlike env-var routes,
 * it intentionally does not require a resource scope because it only echoes
 * the credential the caller already presented.
 */
export async function authenticateEnvironmentBootstrapRequest(
  request: Request,
  dependencies: BootstrapAuthenticationDependencies = {
    authenticateRequest,
    authenticateApiKeyRequest,
  }
): Promise<EnvironmentScopedAuthentication> {
  const userOrOrganizationAuthentication = await dependencies.authenticateRequest(request, {
    personalAccessToken: true,
    organizationAccessToken: true,
    apiKey: false,
  });
  if (userOrOrganizationAuthentication) {
    return { ok: true, authentication: userOrOrganizationAuthentication };
  }

  const apiKeyAuthentication = await dependencies.authenticateApiKeyRequest(request, {
    allowPreviewParent: true,
  });
  if (!apiKeyAuthentication.ok) {
    return apiKeyAuthentication;
  }

  return {
    ok: true,
    authentication: { type: "apiKey", result: apiKeyAuthentication.authentication },
  };
}

/** Env var API routes: PAT/OAT on the legacy path, machine keys via RBAC. */
export function authenticateEnvVarApiRequest(
  request: Request,
  action: "read" | "write",
  dependencies?: AuthenticationDependencies
): Promise<EnvironmentScopedAuthentication> {
  return authenticateEnvironmentScopedApiRequest(request, action, "envvars", dependencies);
}

/** Env var writes that also take `write:buildEnvVars`. Every other env var route refuses it. */
export function authenticateEnvVarWriteRequest(
  request: Request,
  dependencies?: AuthenticationDependencies
): Promise<EnvironmentScopedAuthentication> {
  return authenticateEnvironmentScopedApiRequest(
    request,
    "write",
    ["envvars", "buildEnvVars"],
    dependencies
  );
}

/** Lacks full read or full write access to variables, so it may write only what builds can read. */
export function isBuildScopedKey(
  authentication: AuthenticationResult,
  envType: RuntimeEnvironmentType
): boolean {
  if (authentication.type !== "apiKey" || !authentication.result.ok) return false;
  const { ability } = authentication.result;
  if (!ability) return false;
  // Each `can` that passes is recorded as scope use, so full access is checked before build access.
  if (!ability.can("write", { type: "envvars", envType })) return true;
  return (
    !ability.can("read", { type: "envvars", envType }) &&
    ability.can("read", { type: "buildEnvVars", envType })
  );
}

const RESOURCE_LABELS: Record<EnvironmentScopedResource, string> = {
  envvars: "environment variables",
  buildEnvVars: "environment variables",
  apiKeys: "API keys",
  deployments: "deployments",
  branches: "branches",
};

/**
 * Env-tier RBAC for environment-scoped API routes.
 *
 * Machine credentials (an environment's API key) are authorized by the
 * ability returned by the RBAC bearer controller. A personal
 * access token (or a delegated user-actor token) carries a user, so enforce
 * that user's role for the targeted environment tier — e.g. a Developer can't
 * read deployed env vars or API keys via the API, matching the dashboard
 * restriction. Blocking the credential read for deployed tiers is also what
 * stops a restricted role deploying via the CLI (deploy needs the
 * environment's secret key).
 *
 * A user-actor token is stateless and lives for up to seven days, so its source
 * personal access token is re-checked here on every call: revoking that PAT is
 * the only way to retire the token, and this helper must not rely on a route
 * preamble having done the check already.
 *
 * Returns a `Response` to short-circuit with when access is denied, or
 * `undefined` when the request may proceed.
 */
export async function authorizePatEnvironmentAccess({
  request,
  authType,
  organizationId,
  projectId,
  envType,
  resource,
  action,
  ability,
}: {
  request: Request;
  authType: "personalAccessToken" | "organizationAccessToken" | "apiKey";
  organizationId: string;
  projectId: string;
  envType: RuntimeEnvironmentType;
  resource: EnvironmentScopedResource | EnvironmentScopedResource[];
  action: "read" | "write";
  // Controller ability for API-key credentials. Absent for PAT/OAT callers.
  ability?: RbacAbility;
}): Promise<Response | undefined> {
  const resources = Array.isArray(resource) ? resource : [resource];
  const resourceLabel = RESOURCE_LABELS[resources[0] ?? "branches"];
  const bearer = request.headers
    .get("Authorization")
    ?.replace(/^Bearer /, "")
    .trim();
  const userActorBearer = bearer && isUserActorToken(bearer) ? bearer : undefined;

  // Machine API keys are authorized by their controller ability. Root keys and
  // ungranted additional keys are permissive; granted keys are restricted.
  if (authType === "apiKey") {
    if (resources.some((candidate) => ability?.can(action, { type: candidate }))) {
      return undefined;
    }
    return json(
      {
        error: `You don't have permission to access this environment's ${resourceLabel}.`,
      },
      { status: 403 }
    );
  }

  // Org tokens carry no user role to enforce. A user-actor token carries a
  // user just like a PAT, so it's gated too.
  if (authType !== "personalAccessToken" && !userActorBearer) {
    return undefined;
  }

  const userAuth = userActorBearer
    ? await rbac.authenticateUserActor(request, { organizationId, projectId })
    : await rbac.authenticatePat(request, { organizationId, projectId });
  if (!userAuth.ok) {
    return json(personalAccessTokenAuthFailureBody(userAuth), { status: userAuth.status });
  }

  if (userActorBearer) {
    const claims = await resolveAndRecheckUserActorClaims(
      "claims" in userAuth ? userAuth.claims : undefined,
      userActorBearer
    );
    if (!claims) {
      return json({ error: "Invalid user-actor token" }, { status: 401 });
    }
    notePersonalAccessTokenAuthentication(request, { userId: userAuth.userId, userActor: claims });
  }

  if (!resources.some((candidate) => userAuth.ability.can(action, { type: candidate, envType }))) {
    return json(
      {
        error: `You don't have permission to access this environment's ${resourceLabel}.`,
      },
      { status: 403 }
    );
  }

  return undefined;
}

type EnvVarApiAuthorization = {
  request: Request;
  authType: "personalAccessToken" | "organizationAccessToken" | "apiKey";
  organizationId: string;
  projectId: string;
  envType: RuntimeEnvironmentType;
  ability?: RbacAbility;
};

/** Env-tier env var access for the env var API routes. */
export function authorizeEnvVarApiRequest(
  opts: EnvVarApiAuthorization & { action: "read" | "write" }
): Promise<Response | undefined> {
  return authorizePatEnvironmentAccess({ ...opts, resource: "envvars" });
}

/** Env-tier access for routes using `authenticateEnvVarWriteRequest`. */
export function authorizeEnvVarWriteRequest(
  opts: EnvVarApiAuthorization
): Promise<Response | undefined> {
  return authorizePatEnvironmentAccess({
    ...opts,
    action: "write",
    // Only a key's scopes can grant build variables; a user's role is checked for envvars alone.
    resource: opts.authType === "apiKey" ? ["envvars", "buildEnvVars"] : "envvars",
  });
}
