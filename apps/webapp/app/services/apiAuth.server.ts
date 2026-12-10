import { json } from "@remix-run/server-runtime";
import { SignJWT } from "jose";
import { z } from "zod";

import { $replica } from "~/db.server";
import { env } from "~/env.server";
import { findProjectByRef } from "~/models/project.server";
import {
  authIncludeBase,
  authIncludeWithParent,
  findEnvironmentByApiKey,
  findEnvironmentByApiKeyWithResolution,
  findEnvironmentByPublicApiKey,
  toAuthenticated,
} from "~/models/runtimeEnvironment.server";
import type {
  BearerAuthOptions,
  BearerCredentialKind,
  RbacAbility,
  RbacResource,
  UserActorClaims,
} from "@trigger.dev/rbac";
import {
  assertUserActorEnvironment,
  assertUserActorEnvironmentAccess,
} from "./userActorEnvironment.server";
import { type RuntimeEnvironmentForEnvRepo } from "~/v3/environmentVariables/environmentVariablesRepository.server";
import {
  type PersonalAccessTokenAuthenticationResult,
  authenticateApiRequestWithPersonalAccessToken,
  isPersonalAccessToken,
} from "./personalAccessToken.server";
import {
  type OrganizationAccessTokenAuthenticationResult,
  authenticateApiRequestWithOrganizationAccessToken,
  isOrganizationAccessToken,
} from "./organizationAccessToken.server";
import { isPublicJWT, validatePublicJwtKey } from "./realtime/jwtAuth.server";
import { clientIpFromHeaders } from "@trigger.dev/rbac";
import { isApiKeyInGraceWindow } from "./apiKeyGraceWindow.server";
import { publicJwtActor, type PublicJwtActor } from "./publicJwtActor.server";
import { publicTokenSecret } from "./publicTokenSubject.server";
import { quarantinedSubjectRefusal, refuseQuarantinedApiKey } from "./quarantinedApiKey.server";
import { isAdditionalApiKey } from "@trigger.dev/core/v3/apiKeys";
import { isDefaultDevBranch, sanitizeBranchName } from "@trigger.dev/core/v3/utils/gitBranch";
import {
  authenticateAuthorizeBearerWithTelemetry,
  authenticateBearerWithTelemetry,
  observeLegacyBearerAuthentication,
} from "~/services/authTelemetry.server";
import {
  noteLegacyApiKeyAuthentication,
  noteOrganizationAccessTokenAuthentication,
  notePersonalAccessTokenAuthentication,
} from "~/services/auditLogs/auditContext.server";

import { DEV_WORKER_ACTION, DEV_WORKER_RESOURCE } from "./devWorkerAuthorization.server";

const ClaimsSchema = z.object({
  scopes: z.array(z.string()).optional(),
  // One-time use token
  otu: z.boolean().optional(),
  realtime: z
    .object({
      skipColumns: z.array(z.string()).optional(),
    })
    .optional(),
  // Identity only. Authorization comes from `sub` and `scopes`, never from `act`.
  act: z
    .object({
      sub: z.string(),
      client: z.string().optional(),
      pat: z.string().optional(),
      sig: z.string().optional(),
    })
    .optional(),
  exp: z.number().optional(),
});

// Re-export the slim shape defined in @trigger.dev/core. Single source of
// truth across the auth boundary (RBAC plugin contract → webapp handlers).
export type { AuthenticatedEnvironment } from "@trigger.dev/core/v3/auth/environment";
import type { AuthenticatedEnvironment } from "@trigger.dev/core/v3/auth/environment";

export type ApiAuthenticationResult =
  | ApiAuthenticationResultSuccess
  | ApiAuthenticationResultFailure;

export type ApiAuthenticationResultSuccess = {
  ok: true;
  apiKey: string;
  type: "PUBLIC" | "PRIVATE" | "PUBLIC_JWT";
  // Scoped credentials need resource authorization and packet namespace protections.
  environmentScoped?: boolean;
  credentialKind?: BearerCredentialKind;
  apiKeyIssuedBy?: "USER" | "SYSTEM";
  devWorkerSessionExpiresAt?: Date;
  environment: AuthenticatedEnvironment;
  oneTimeUse?: boolean;
  realtime?: {
    skipColumns?: string[];
  };
  // Present when authentication went through the RBAC bearer controller.
  // Legacy direct authentication intentionally omits it and remains fail-closed
  // for restricted additional keys.
  ability?: RbacAbility;
  // Present when the request used a public JWT minted from a PAT/UAT exchange
  // that stamped an `act` delegation claim. `actor.sub` is the acting user id,
  // used for attribution (e.g. who resolved an error). Absent for plain env
  // API keys (no user) and JWTs minted without delegation. `actor.verified` is
  // true only when the server signed the user onto the token; a JWT signed with
  // the root key alone can name any user. `actor.pat` is the source PAT, which
  // tokens minted for the request inherit.
  actor?: PublicJwtActor;
  // The sealed source organization access token of a public JWT exchanged from one, which tokens
  // minted for the request inherit.
  sourceOat?: string;
  // The root key that verified a public JWT, for audit attribution: its last 4 characters and its
  // SHA-256 hex, computed on demand. Never the key itself.
  jwtSigningKeyLast4?: string;
  jwtSigningKeyHash?: () => string;
  // For a public JWT: whether a root key signed it, so tokens minted with it are signed the same way.
  rootKeySigned?: boolean;
};

type ApiAuthenticationResultFailure = {
  ok: false;
  error: string;
};

type LegacyApiKeyOptions = {
  allowPublicKey?: boolean;
  allowJWT?: boolean;
  branchName?: string;
  // Checked against an additional key's allowed IP ranges; see ApiKeyLookupOptions.
  clientIp: string | null;
  // Names the route in the log line when a quarantined key is refused.
  request?: Request;
};

/** Legacy API-key authentication with telemetry, noting the caller for audit logs. */
async function observeLegacyApiKeyAuthentication<T extends ApiAuthenticationResult | undefined>(
  request: Request,
  operation: () => Promise<T>
): Promise<T> {
  const result = await observeLegacyBearerAuthentication(request, operation);
  noteLegacyApiKeyAuthentication(request, result);
  return result;
}

/** Reads an auth flag from the caller's own properties only. */
function ownFlag<T extends object>(options: T, key: keyof T & string): boolean {
  return Object.hasOwn(options, key) && options[key] === true;
}

/**
 * @deprecated Use `authenticateApiRequestWithFailure` instead.
 */
export async function authenticateApiRequest(
  request: Request,
  options: { allowPublicKey?: boolean; allowJWT?: boolean } = {}
): Promise<ApiAuthenticationResultSuccess | undefined> {
  const { apiKey, branchName } = getApiKeyFromRequest(request);

  if (!apiKey) {
    return;
  }

  return observeLegacyApiKeyAuthentication(request, () =>
    authenticateApiKey(apiKey, {
      ...options,
      branchName,
      clientIp: clientIpFromHeaders(request.headers),
    })
  );
}

/**
 * This method is the same as `authenticateApiRequest` but it returns a failure result instead of undefined.
 * It should be used from now on to ensure that the API key is always validated and provide a failure result.
 */
export async function authenticateApiRequestWithFailure(
  request: Request,
  options: { allowPublicKey?: boolean; allowJWT?: boolean } = {}
): Promise<ApiAuthenticationResult> {
  const { apiKey, branchName } = getApiKeyFromRequest(request);

  if (!apiKey) {
    return {
      ok: false,
      error: "Invalid API Key",
    };
  }

  return observeLegacyApiKeyAuthentication(request, () =>
    authenticateApiKeyWithFailure(apiKey, {
      ...options,
      branchName,
      clientIp: clientIpFromHeaders(request.headers),
      request,
    })
  );
}

/**
 * @deprecated Use `authenticateApiKeyWithFailure` instead.
 */
export async function authenticateApiKey(
  apiKey: string,
  options: LegacyApiKeyOptions
): Promise<ApiAuthenticationResultSuccess | undefined> {
  const result = getApiKeyResult(apiKey);

  if (!result) {
    return;
  }

  if (!ownFlag(options, "allowPublicKey") && result.type === "PUBLIC") {
    return;
  }

  if (!ownFlag(options, "allowJWT") && result.type === "PUBLIC_JWT") {
    return;
  }

  switch (result.type) {
    case "PUBLIC": {
      const environment = await findEnvironmentByPublicApiKey(result.apiKey, options.branchName);
      if (!environment) {
        return;
      }

      return {
        ok: true,
        ...result,
        environment,
      };
    }
    case "PRIVATE": {
      const environment = await findEnvironmentByApiKey(result.apiKey, {
        branchName: options.branchName,
        clientIp: options.clientIp,
      });
      if (!environment) {
        return;
      }

      return {
        ok: true,
        ...result,
        environment,
      };
    }
    case "PUBLIC_JWT": {
      const validationResults = await validatePublicJwtKey(result.apiKey);

      if (!validationResults.ok) {
        return;
      }

      const parsedClaims = ClaimsSchema.safeParse(validationResults.claims);

      return {
        ok: true,
        ...result,
        environment: validationResults.environment,
        oneTimeUse: parsedClaims.success ? parsedClaims.data.otu : false,
        realtime: parsedClaims.success ? parsedClaims.data.realtime : undefined,
        actor: parsedClaims.success
          ? publicJwtActor(publicTokenSecret(), parsedClaims.data.act, {
              environmentId: validationResults.environment.id,
              expiresAt: parsedClaims.data.exp,
              scopes: parsedClaims.data.scopes,
              oneTimeUse: parsedClaims.data.otu,
              realtime: parsedClaims.data.realtime,
            })
          : undefined,
        jwtSigningKeyLast4: validationResults.signingKeyLast4,
        jwtSigningKeyHash: validationResults.signingKeyHash,
        rootKeySigned: validationResults.signingKeyLast4 !== undefined,
      };
    }
  }
}

/**
 * This method is the same as `authenticateApiKey` but it returns a failure result instead of undefined.
 * It should be used from now on to ensure that the API key is always validated and provide a failure result.
 */
async function authenticateApiKeyWithFailure(
  apiKey: string,
  options: LegacyApiKeyOptions
): Promise<ApiAuthenticationResult> {
  const result = getApiKeyResult(apiKey);

  if (!result) {
    return {
      ok: false,
      error: "Invalid API Key",
    };
  }

  if (!ownFlag(options, "allowPublicKey") && result.type === "PUBLIC") {
    return {
      ok: false,
      error: "Public API keys are not allowed for this request",
    };
  }

  if (!ownFlag(options, "allowJWT") && result.type === "PUBLIC_JWT") {
    return {
      ok: false,
      error: "Public JWT API keys are not allowed for this request",
    };
  }

  switch (result.type) {
    case "PUBLIC": {
      const environment = await findEnvironmentByPublicApiKey(result.apiKey, options.branchName);
      if (!environment) {
        return {
          ok: false,
          error: "Invalid API Key",
        };
      }

      return {
        ok: true,
        ...result,
        environment,
      };
    }
    case "PRIVATE": {
      const resolution = await findEnvironmentByApiKeyWithResolution(result.apiKey, {
        branchName: options.branchName,
        clientIp: options.clientIp,
      });
      if (!resolution.ok) {
        switch (resolution.reason) {
          case "restricted":
            return {
              ok: false,
              error:
                "This endpoint does not support restricted API keys. Use an API key with full environment access.",
            };
          case "quarantined":
            return {
              ok: false,
              error: refuseQuarantinedApiKey(
                resolution.apiKeyId,
                resolution.expiresAt,
                options.request
              ),
            };
          // A disallowed IP gets the same answer as an unknown key, so the key's validity stays hidden.
          case "ip-not-allowed":
          case "not-found":
            return { ok: false, error: "Invalid API Key" };
        }
      }

      return {
        ok: true,
        ...result,
        environment: resolution.environment,
      };
    }
    case "PUBLIC_JWT": {
      const validationResults = await validatePublicJwtKey(result.apiKey);

      if (!validationResults.ok) {
        return validationResults;
      }

      const parsedClaims = ClaimsSchema.safeParse(validationResults.claims);

      return {
        ok: true,
        ...result,
        environment: validationResults.environment,
        oneTimeUse: parsedClaims.success ? parsedClaims.data.otu : false,
        realtime: parsedClaims.success ? parsedClaims.data.realtime : undefined,
        actor: parsedClaims.success
          ? publicJwtActor(publicTokenSecret(), parsedClaims.data.act, {
              environmentId: validationResults.environment.id,
              expiresAt: parsedClaims.data.exp,
              scopes: parsedClaims.data.scopes,
              oneTimeUse: parsedClaims.data.otu,
              realtime: parsedClaims.data.realtime,
            })
          : undefined,
        jwtSigningKeyLast4: validationResults.signingKeyLast4,
        jwtSigningKeyHash: validationResults.signingKeyHash,
        rootKeySigned: validationResults.signingKeyLast4 !== undefined,
      };
    }
  }
}

/** Authenticate a private API-key request without requiring a resource scope. */
export async function authenticateApiKeyRequest(
  request: Request,
  options: BearerAuthOptions = {},
  authenticateBearer: typeof authenticateBearerWithTelemetry = authenticateBearerWithTelemetry
): Promise<
  | { ok: true; authentication: ApiAuthenticationResultSuccess }
  | { ok: false; status: 401 | 403; error: string }
> {
  const apiKey = getApiKeyFromHeader(request.headers.get("Authorization"));
  if (!apiKey) {
    return { ok: false, status: 401, error: "Invalid or Missing API key" };
  }

  const result = await authenticateBearer(request, options);
  if (!result.ok) {
    return result;
  }
  if (result.subject.type === "runToken") {
    return { ok: false, status: 401, error: "Run tokens are not accepted for this endpoint" };
  }
  // No resource scope is checked here, so a quarantined key, which may only trigger, is refused.
  const quarantined = quarantinedSubjectRefusal(result.subject, request);
  if (quarantined) {
    return { ok: false, status: 403, error: quarantined };
  }

  return {
    ok: true,
    authentication: {
      ok: true,
      apiKey,
      type: "PRIVATE",
      environment: result.environment,
      ability: result.ability,
    },
  };
}

/**
 * Authenticate an API-key request for a legacy (non-apiBuilder) route that
 * needs to accept granular additional keys, then enforce that the key's ability
 * authorizes `action` on `resource`. Root keys (and grace-window root keys)
 * carry the unrestricted `admin` ability, preserving pre-granular behavior.
 *
 * Run tokens require an explicit opt-in after auditing the route's environment boundary.
 * No PAT / org token / public key. Use this for legacy routes with resource authorization.
 */
export type ApiKeyScopeAuthorization = {
  action: string;
  /** Several resources: any one of them authorizes the request. */
  resource: RbacResource | RbacResource[];
  allowJWT?: boolean;
  allowPreviewParent?: boolean;
  allowRunToken?: boolean;
};

// A rotated root key keeps working during its grace window so callers can
// switch over without downtime. It must not be able to ship code or change the
// environment's variables: deployed runs receive the current root key, so
// either would let the old key recover its replacement. It also can't read
// variables, which may hold secrets updated after the rotation.
function isDeniedDuringGraceWindow(
  action: string,
  resource: RbacResource | RbacResource[]
): boolean {
  return [resource].flat().some((candidate) => {
    if (candidate.type === "envvars" || candidate.type === "buildEnvVars") return true;
    return candidate.type === "deployments" && action !== "read";
  });
}

export async function authenticateApiKeyWithScope(
  request: Request,
  scope: ApiKeyScopeAuthorization,
  authorizeBearer: typeof authenticateAuthorizeBearerWithTelemetry = authenticateAuthorizeBearerWithTelemetry,
  isInGraceWindow: typeof isApiKeyInGraceWindow = isApiKeyInGraceWindow
): Promise<
  | { ok: true; authentication: ApiAuthenticationResultSuccess }
  | { ok: false; status: 401 | 403; error: string }
> {
  const { action, resource } = scope;
  const allowJWT = ownFlag(scope, "allowJWT");
  const allowPreviewParent = ownFlag(scope, "allowPreviewParent");
  const allowRunToken = ownFlag(scope, "allowRunToken");

  const apiKey = getApiKeyFromHeader(request.headers.get("Authorization"));
  if (!apiKey) {
    return { ok: false, status: 401, error: "Invalid or Missing API key" };
  }

  const result = await authorizeBearer(
    request,
    { action, resource },
    { allowJWT, allowPreviewParent }
  );
  if (!result.ok) {
    return result;
  }
  if (result.subject.type === "runToken" && !allowRunToken) {
    return { ok: false, status: 401, error: "Run tokens are not accepted for this endpoint" };
  }

  if (
    result.subject.type !== "runToken" &&
    isDeniedDuringGraceWindow(action, resource) &&
    !isAdditionalApiKey(apiKey.trim()) &&
    // The bearer resolvers trim the token, so the lookup must match on the same value.
    (await isInGraceWindow(apiKey.trim()))
  ) {
    return {
      ok: false,
      status: 401,
      error: "This API key has been rotated. Use the environment's current secret key.",
    };
  }

  return {
    ok: true,
    authentication: {
      ok: true,
      apiKey,
      type: "PRIVATE",
      environmentScoped:
        result.subject.type === "runToken" ||
        (result.subject.type === "apiKey" && result.subject.restricted),
      credentialKind:
        result.subject.type === "runToken" ? "run_token" : result.resolution.credentialKind,
      devWorkerSessionExpiresAt: result.resolution.devWorkerSessionExpiresAt,
      environment: result.environment,
      ability: result.ability,
    },
  };
}

export function authenticateDevWorker(request: Request) {
  return authenticateApiKeyWithScope(request, {
    action: DEV_WORKER_ACTION,
    resource: DEV_WORKER_RESOURCE,
  });
}

export type ScopedApiKeyAuthenticationDependencies = {
  authenticateRequest: typeof authenticateRequest;
  authenticateApiKeyWithScope: typeof authenticateApiKeyWithScope;
};

export async function authenticateRequestWithScopedApiKey(
  request: Request,
  {
    personalAccessToken,
    organizationAccessToken,
    apiKey,
  }: {
    personalAccessToken: true;
    organizationAccessToken: true;
    apiKey: ApiKeyScopeAuthorization;
  },
  dependencies: ScopedApiKeyAuthenticationDependencies = {
    authenticateRequest,
    authenticateApiKeyWithScope,
  }
): Promise<
  | { ok: true; authentication: AuthenticationResult }
  | { ok: false; status: 401 | 403; error: string }
> {
  const userOrOrganizationAuthentication = await dependencies.authenticateRequest(request, {
    personalAccessToken,
    organizationAccessToken,
    apiKey: false,
  });
  if (userOrOrganizationAuthentication) {
    return { ok: true, authentication: userOrOrganizationAuthentication };
  }

  const apiKeyAuthentication = await dependencies.authenticateApiKeyWithScope(request, apiKey);
  if (!apiKeyAuthentication.ok) {
    return apiKeyAuthentication;
  }

  return {
    ok: true,
    authentication: { type: "apiKey", result: apiKeyAuthentication.authentication },
  };
}

export async function authenticateAuthorizationHeader(
  authorization: string,
  options: { allowPublicKey?: boolean; allowJWT?: boolean; clientIp: string | null }
): Promise<ApiAuthenticationResult | undefined> {
  const apiKey = getApiKeyFromHeader(authorization);

  if (!apiKey) {
    return;
  }

  return authenticateApiKey(apiKey, {
    allowPublicKey: ownFlag(options, "allowPublicKey"),
    allowJWT: ownFlag(options, "allowJWT"),
    clientIp: options.clientIp,
  });
}

function isPublicApiKey(key: string) {
  return key.startsWith("pk_");
}

function isSecretApiKey(key: string) {
  return key.startsWith("tr_");
}

/**
 * Reads the branch off the `x-trigger-branch` header and sanitizes it.
 * Every server-side reader should go through here so sanitization is applied uniformly.
 * The dev `"default"` sentinel is intentionally NOT resolved here:
 * that translation is environment type-dependent.
 */
export function branchNameFromRequest(request: Request): string | undefined {
  return sanitizeBranchName(request.headers.get("x-trigger-branch")) ?? undefined;
}

function getApiKeyFromRequest(request: Request): {
  apiKey: string | undefined;
  branchName: string | undefined;
} {
  const apiKey = getApiKeyFromHeader(request.headers.get("Authorization"));
  const branchName = branchNameFromRequest(request);

  return { apiKey, branchName };
}

function getApiKeyFromHeader(authorization?: string | null) {
  if (typeof authorization !== "string" || !authorization) {
    return;
  }

  const apiKey = authorization.replace(/^Bearer /, "");
  return apiKey;
}

function getApiKeyResult(apiKey: string): {
  apiKey: string;
  type: "PUBLIC" | "PRIVATE" | "PUBLIC_JWT";
} {
  const type = isPublicApiKey(apiKey)
    ? "PUBLIC"
    : isSecretApiKey(apiKey)
      ? "PRIVATE"
      : isPublicJWT(apiKey)
        ? "PUBLIC_JWT"
        : "PRIVATE"; // Fallback to private key
  return { apiKey, type };
}

/**
 * The authenticated user-actor. A user-actor token authenticates as its user, so it is the same
 * shape a PAT authenticates to — that shape now carries the token's verified claims itself, so
 * any layer holding the actor holds its environment scope.
 */
export type UserActorAuthenticatedActor = PersonalAccessTokenAuthenticationResult;

export type AuthenticationResult =
  | {
      type: "personalAccessToken";
      result: UserActorAuthenticatedActor;
      /**
       * Claims of the delegated user-actor token the caller presented, if any. A UAT authenticates
       * as its user, so it rides on this variant; its environment scope is enforced on resolution.
       */
      userActor?: UserActorClaims;
    }
  | {
      type: "organizationAccessToken";
      result: OrganizationAccessTokenAuthenticationResult;
    }
  | {
      type: "apiKey";
      result: ApiAuthenticationResult;
    };

type AuthenticationMethod = "personalAccessToken" | "organizationAccessToken" | "apiKey";

type AllowedAuthenticationMethods = Record<AuthenticationMethod, boolean> &
  ({ personalAccessToken: true } | { organizationAccessToken: true } | { apiKey: true });

const defaultAllowedAuthenticationMethods: AllowedAuthenticationMethods = {
  personalAccessToken: true,
  organizationAccessToken: true,
  apiKey: true,
};

type FilteredAuthenticationResult<
  T extends AllowedAuthenticationMethods = AllowedAuthenticationMethods,
> =
  | (T["personalAccessToken"] extends true
      ? Extract<AuthenticationResult, { type: "personalAccessToken" }>
      : never)
  | (T["organizationAccessToken"] extends true
      ? Extract<AuthenticationResult, { type: "organizationAccessToken" }>
      : never)
  | (T["apiKey"] extends true ? Extract<AuthenticationResult, { type: "apiKey" }> : never);

/**
 * Authenticates an incoming request by checking for various token types.
 *
 * Supports personal access tokens, organization access tokens, and API keys.
 * Returns the appropriate authentication result based on the token type found.
 *
 * This method currently only allows private keys for the `apiKey` authentication method.
 *
 * @template T - The allowed authentication methods configuration type
 * @param request - The incoming HTTP request containing authentication headers
 * @param allowedAuthenticationMethods - Configuration object specifying which authentication methods are allowed.
 *   At least one method must be set to `true`. Defaults to allowing all methods.
 * @returns Authentication result with only the enabled auth method types, or undefined if no valid token found
 *
 * @example
 * ```typescript
 * // Only allow personal access tokens
 * const result = await authenticateRequest(request, {
 *   personalAccessToken: true,
 *   organizationAccessToken: false,
 *   apiKey: false,
 * });
 * // result type: { type: "personalAccessToken"; result: PersonalAccessTokenAuthenticationResult } | undefined
 * ```
 */
export async function authenticateRequest<
  T extends AllowedAuthenticationMethods = AllowedAuthenticationMethods,
>(
  request: Request,
  allowedAuthenticationMethods?: T
): Promise<FilteredAuthenticationResult<T> | undefined> {
  const allowedMethods = allowedAuthenticationMethods ?? defaultAllowedAuthenticationMethods;

  const { apiKey, branchName } = getApiKeyFromRequest(request);
  if (!apiKey) {
    return;
  }

  if (allowedMethods.personalAccessToken && isPersonalAccessToken(apiKey)) {
    const result = await authenticateApiRequestWithPersonalAccessToken(request);

    if (!result) {
      return;
    }

    notePersonalAccessTokenAuthentication(request, result);

    return {
      type: "personalAccessToken",
      result,
    } satisfies Extract<
      AuthenticationResult,
      { type: "personalAccessToken" }
    > as FilteredAuthenticationResult<T>;
  }

  if (allowedMethods.organizationAccessToken && isOrganizationAccessToken(apiKey)) {
    const result = await authenticateApiRequestWithOrganizationAccessToken(request);

    if (!result) {
      return;
    }

    noteOrganizationAccessTokenAuthentication(request, result);

    return {
      type: "organizationAccessToken",
      result,
    } satisfies Extract<
      AuthenticationResult,
      { type: "organizationAccessToken" }
    > as FilteredAuthenticationResult<T>;
  }

  if (allowedMethods.apiKey) {
    const result = await observeLegacyApiKeyAuthentication(request, () =>
      authenticateApiKey(apiKey, {
        allowPublicKey: false,
        branchName,
        clientIp: clientIpFromHeaders(request.headers),
      })
    );

    if (!result) {
      return;
    }

    return {
      type: "apiKey",
      result,
    } satisfies Extract<
      AuthenticationResult,
      { type: "apiKey" }
    > as FilteredAuthenticationResult<T>;
  }

  return;
}

/**
 * Resolve the environment a request targets, and enforce the caller's environment scope.
 *
 * Every route that turns an authentication result into an environment goes through here, so the
 * user-actor token's `environmentId` claim is checked once, at the seam — a new endpoint can't
 * forget it.
 */
export async function authenticatedEnvironmentForAuthentication(
  auth: AuthenticationResult,
  projectRef: string,
  slug: string,
  branch?: string,
  route?: { organizationScoped?: boolean }
): Promise<AuthenticatedEnvironment> {
  const environment = await resolveEnvironmentForAuthentication(auth, projectRef, slug, branch);

  if (auth.type === "personalAccessToken") {
    // Either place the claims ride: on the actor (the shape every layer keeps) or beside it.
    const userActor = auth.result.userActor ?? auth.userActor;

    if (route?.organizationScoped) {
      await assertUserActorEnvironmentAccess(userActor, environment);
    } else {
      assertUserActorEnvironment(userActor, environment.id);
    }
  }

  return environment;
}

async function resolveEnvironmentForAuthentication(
  auth: AuthenticationResult,
  projectRef: string,
  slug: string,
  branch?: string
): Promise<AuthenticatedEnvironment> {
  if (slug === "staging") {
    slug = "stg";
  }

  // Normalize the requested branch once: sanitize it, then collapse the dev
  // `"default"` sentinel to "no branch" so it resolves to the root dev env
  // rather than a (non-existent) branch literally named "default".
  // TODO this slug check is brittle
  const sanitizedBranch = sanitizeBranchName(branch);
  const resolvedBranch =
    slug === "dev" && isDefaultDevBranch(sanitizedBranch) ? null : sanitizedBranch;

  switch (auth.type) {
    case "apiKey": {
      if (!auth.result.ok) {
        throw json({ error: auth.result.error }, { status: 401 });
      }

      if (auth.result.environment.project.externalRef !== projectRef) {
        throw json(
          {
            error:
              "Invalid project ref for this API key. Make sure you are using an API key associated with that project.",
          },
          { status: 400 }
        );
      }

      const targetsBranch =
        auth.result.environment.parentEnvironmentId &&
        resolvedBranch === auth.result.environment.branchName &&
        slug === (auth.result.environment.type === "PREVIEW" ? "preview" : "dev");
      if (
        auth.result.credentialKind === "run_token" &&
        ((auth.result.environment.slug !== slug && !targetsBranch) ||
          (resolvedBranch && auth.result.environment.branchName !== resolvedBranch))
      ) {
        throw json(
          { error: "Run tokens cannot target another environment or branch" },
          { status: 403 }
        );
      }

      if (
        auth.result.environment.slug !== slug &&
        auth.result.environment.branchName !== resolvedBranch
      ) {
        throw json(
          {
            error:
              "Invalid environment slug for this API key. Make sure you are using an API key associated with that environment.",
          },
          { status: 400 }
        );
      }

      return auth.result.environment;
    }
    case "personalAccessToken": {
      const user = await $replica.user.findUnique({
        where: {
          id: auth.result.userId,
        },
      });

      if (!user) {
        throw json({ error: "Invalid or missing personal access token" }, { status: 401 });
      }

      const project = await findProjectByRef(projectRef, user.id);

      if (!project) {
        throw json({ error: "Project not found" }, { status: 404 });
      }

      if (!resolvedBranch) {
        const environment = await $replica.runtimeEnvironment.findFirst({
          where: {
            projectId: project.id,
            slug: slug,
            ...(slug === "dev"
              ? {
                  orgMember: {
                    userId: user.id,
                  },
                }
              : {}),
          },
          include: authIncludeBase,
        });

        if (!environment) {
          throw json({ error: "Environment not found" }, { status: 404 });
        }

        return toAuthenticated(environment);
      }

      const environment = await $replica.runtimeEnvironment.findFirst({
        where: {
          projectId: project.id,
          type: slug === "dev" ? "DEVELOPMENT" : "PREVIEW",
          branchName: resolvedBranch,
          ...(slug === "dev"
            ? {
                orgMember: {
                  userId: user.id,
                },
              }
            : {}),
          archivedAt: null,
        },
        include: authIncludeWithParent,
      });

      if (!environment) {
        throw json({ error: "Branch not found" }, { status: 404 });
      }

      if (!environment.parentEnvironment) {
        throw json({ error: "Branch not associated with a parent environment" }, { status: 400 });
      }

      // PREVIEW envs (and DEVELOPMENT branches) reuse the parent's apiKey for downstream auth flows
      // (signed JWTs, internal-fetch helpers). Override before mapping so
      // the slim shape carries the parent's key.
      return toAuthenticated({
        ...environment,
        apiKey: environment.parentEnvironment.apiKey,
      });
    }
    case "organizationAccessToken": {
      const organization = await $replica.organization.findUnique({
        where: {
          id: auth.result.organizationId,
        },
      });

      if (!organization) {
        throw json({ error: "Invalid or missing organization access token" }, { status: 401 });
      }

      const project = await $replica.project.findFirst({
        where: {
          organizationId: organization.id,
          externalRef: projectRef,
        },
      });

      if (!project) {
        throw json({ error: "Project not found" }, { status: 404 });
      }

      if (!resolvedBranch) {
        const environment = await $replica.runtimeEnvironment.findFirst({
          where: {
            projectId: project.id,
            slug: slug,
          },
          include: authIncludeBase,
        });

        if (!environment) {
          throw json({ error: "Environment not found" }, { status: 404 });
        }

        return toAuthenticated(environment);
      }

      const environment = await $replica.runtimeEnvironment.findFirst({
        where: {
          projectId: project.id,
          // No Development branches for OAT
          type: "PREVIEW",
          branchName: resolvedBranch,
          archivedAt: null,
        },
        include: authIncludeWithParent,
      });

      if (!environment) {
        throw json({ error: "Branch not found" }, { status: 404 });
      }

      if (!environment.parentEnvironment) {
        throw json({ error: "Branch not associated with a preview environment" }, { status: 400 });
      }

      return toAuthenticated({
        ...environment,
        apiKey: environment.parentEnvironment.apiKey,
      });
    }
    default: {
      auth satisfies never;
      throw json({ error: "Invalid authentication result" }, { status: 401 });
    }
  }
}

const JWT_SECRET = new TextEncoder().encode(env.SESSION_SECRET);
const JWT_ALGORITHM = "HS256";
const DEFAULT_JWT_EXPIRATION_IN_MS = 1000 * 60 * 60; // 1 hour

export async function generateJWTTokenForEnvironment(
  environment: Pick<RuntimeEnvironmentForEnvRepo, "id" | "organizationId" | "projectId">,
  payload: Record<string, string>
) {
  const jwt = await new SignJWT({
    environment_id: environment.id,
    org_id: environment.organizationId,
    project_id: environment.projectId,
    ...payload,
  })
    .setProtectedHeader({ alg: JWT_ALGORITHM })
    .setIssuedAt()
    .setIssuer("https://id.trigger.dev")
    .setAudience("https://api.trigger.dev")
    .setExpirationTime(calculateJWTExpiration())
    .sign(JWT_SECRET);

  return jwt;
}

function calculateJWTExpiration() {
  if (env.PROD_USAGE_HEARTBEAT_INTERVAL_MS) {
    return (
      (Date.now() + Math.max(DEFAULT_JWT_EXPIRATION_IN_MS, env.PROD_USAGE_HEARTBEAT_INTERVAL_MS)) /
      1000
    );
  }

  return (Date.now() + DEFAULT_JWT_EXPIRATION_IN_MS) / 1000;
}

export async function getOneTimeUseToken(
  auth: ApiAuthenticationResultSuccess
): Promise<string | undefined> {
  if (auth.type !== "PUBLIC_JWT") {
    return;
  }

  if (!auth.oneTimeUse) {
    return;
  }

  // Hash the API key to make it unique
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(auth.apiKey));

  return Buffer.from(hash).toString("hex");
}
