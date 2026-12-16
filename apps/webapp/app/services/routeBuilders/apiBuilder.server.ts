import { ZodError, type z } from "zod";
import type {
  ApiAuthenticationResultSuccess,
  AuthenticatedEnvironment,
  UserActorAuthenticatedActor,
} from "../apiAuth.server";
import { quarantinedSubjectRefusal } from "../quarantinedApiKey.server";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/server-runtime";
import { json } from "@remix-run/server-runtime";
import { fromZodError } from "zod-validation-error";
import { apiCors } from "~/utils/apiCors";
import { logger } from "../logger.server";
import { rbac } from "../rbac.server";
import { authenticateBearerWithTelemetry } from "~/services/authTelemetry.server";
import { notePersonalAccessTokenAuthentication } from "~/services/auditLogs/auditContext.server";
import {
  authenticateProjectAccessToken,
  type ProjectAccessTokenAuthentication,
} from "~/services/projectAccessToken.server";
import type { RbacAbility, RbacResource } from "@trigger.dev/rbac";
import type { RbacSubject } from "@trigger.dev/plugins";
import { isUserActorToken } from "@trigger.dev/rbac";
import { presentedBearerToken } from "~/services/apiKeyGraceWindow.server";
import { decodeJwt } from "jose";
import {
  personalAccessTokenAuthFailureBody,
  resolveAndRecheckUserActorClaims,
  updateLastAccessedAtIfStale,
} from "../personalAccessToken.server";
import { assertTokenOrganizationClaim, assertUserActorScope } from "../userActorEnvironment.server";
import { safeJsonParse } from "~/utils/json";
import {
  callerOfToken,
  SCOPED_API_KEY_CALLER,
  signPublicJwt,
  type PublicJwtEnvironment,
} from "~/services/publicJwtSigning.server";
import { sanitizeHttpUrl } from "~/utils/sanitizeHttpUrl";
import type { AuthenticatedWorkerInstance } from "~/v3/services/worker/workerGroupTokenService.server";
import { WorkerGroupTokenService } from "~/v3/services/worker/workerGroupTokenService.server";
import {
  applyWorkerActionTokenGate,
  type WorkerActionTokenStartVersion,
} from "~/v3/services/worker/workerActionToken.server";
import type { WorkerActionTokenRouteAction } from "~/v3/services/worker/workerActionTokenVerifier.server";
import type { API_VERSIONS } from "~/api/versions";
import { getApiVersion } from "~/api/versions";
import { WORKER_HEADERS } from "@trigger.dev/core/v3/runEngineWorker";
import { ServiceValidationError } from "~/v3/services/common.server";
import { EngineServiceValidationError } from "@internal/run-engine";
import { bearerPublicJwtActor } from "~/services/publicJwtActor.server";
import { publicTokenSecret, publicTokenSubject } from "~/services/publicTokenSubject.server";
import { sourceApiKeyClaimFor } from "~/services/publicAccessTokenResponse.server";
import { unroutableIdResponse } from "./unroutableId.server";
import { keyedWaitpointBudgetResponse } from "./keyedWaitpointBudget.server";
import { activeRunStoreUnavailableResponse } from "./activeRunStoreUnavailable.server";
import { tenantContext, tenantContextFromAuthEnvironment } from "~/services/tenantContext.server";
import { organizationContext, type OrganizationContext } from "@internal/run-store";
import { withRequestFeature, type RequestFeatureName } from "~/services/requestFeature.server";
import { orgFlags } from "~/v3/featureFlags.server";

// Client aborts and service-level validation errors aren't bugs — they're
// expected at API boundaries. Log them at `warn` so they stay in stdout
// without flowing to Sentry via Logger.onError.
type DrizzleQueryError = Error & {
  query: string;
  params: unknown[];
  cause?: unknown;
};

function isDrizzleQueryError(error: unknown): error is DrizzleQueryError {
  if (!(error instanceof Error)) return false;

  try {
    return (
      error.message.startsWith("Failed query:") &&
      typeof (error as Partial<DrizzleQueryError>).query === "string" &&
      Array.isArray((error as Partial<DrizzleQueryError>).params)
    );
  } catch {
    return false;
  }
}

function safeErrorCode(error: unknown): string | number | boolean | undefined {
  if ((typeof error !== "object" && typeof error !== "function") || error === null) return;

  try {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" || typeof code === "number" || typeof code === "boolean"
      ? code
      : undefined;
  } catch {
    return;
  }
}

export function boundaryErrorLogValue(error: unknown) {
  if (isDrizzleQueryError(error)) {
    const code = safeErrorCode(error.cause);
    return {
      name: "DrizzleQueryError",
      message: "Database query failed",
      ...(code === undefined ? {} : { causeCode: code }),
    };
  }

  return error instanceof Error
    ? { name: error.name, message: error.message, stack: error.stack }
    : String(error);
}

function logBoundaryError(
  message: "Error in loader" | "Error in action" | "Unroutable id",
  error: unknown,
  url: string
) {
  const formatted = boundaryErrorLogValue(error);
  const sanitizedUrl = sanitizeHttpUrl(url);
  const isExpected =
    error instanceof Error &&
    (error.name === "AbortError" ||
      error instanceof ServiceValidationError ||
      error instanceof EngineServiceValidationError);
  if (isExpected) {
    logger.warn(message, { error: formatted, url: sanitizedUrl });
  } else {
    logger.error(message, { error: formatted, url: sanitizedUrl });
  }
}

async function authenticateRequestForApiBuilder<AllowAccessTokens extends boolean = false>(
  request: Request,
  options: { allowJWT: boolean },
  allowAccessTokens?: AllowAccessTokens
): Promise<BuilderAuthResult<AllowAccessTokens>>;
async function authenticateRequestForApiBuilder(
  request: Request,
  { allowJWT }: { allowJWT: boolean },
  allowAccessTokens?: boolean
): Promise<BuilderAuthResult<boolean>> {
  if (allowAccessTokens) {
    const accessToken = await authenticateProjectAccessToken(request);
    if (accessToken) return { ...accessToken, ok: true, restrictedApiKey: false };
  }

  const result = await authenticateBearerWithTelemetry(request, { allowJWT });
  if (!result.ok) {
    // Plugin auth distinguishes 401 (who are you?) from 403 (you're not
    // allowed) — e.g. a suspended account or IP block returns 403.
    // Forwarding the status preserves that semantic for client retry logic.
    return { ok: false, status: result.status, error: result.error };
  }

  // Plugins return the full AuthenticatedEnvironment shape directly — no
  // follow-up DB lookup. The fallback fetches via Prisma, the cloud plugin
  // via Drizzle; both produce the same slim contract type.
  // Scoped credentials must fail closed on routes without an authorization check.
  const restrictedApiKey =
    (result.subject.type === "apiKey" && result.subject.restricted) ||
    result.subject.type === "publicJWT" ||
    result.subject.type === "runToken";
  const apiKey = result.environment.apiKey ?? presentedBearerToken(request);
  if (!apiKey) return { ok: false, status: 401, error: "Missing bearer token" };
  const authentication: ApiAuthenticationResultSuccess = {
    ok: true,
    apiKey,
    type: result.subject.type === "publicJWT" ? "PUBLIC_JWT" : "PRIVATE",
    environmentScoped: restrictedApiKey,
    credentialKind: result.resolution.credentialKind,
    apiKeyIssuedBy: result.resolution.apiKeyIssuedBy,
    devWorkerSessionExpiresAt: result.resolution.devWorkerSessionExpiresAt,
    environment: result.environment,
    realtime: result.jwt?.realtime,
    oneTimeUse: result.jwt?.oneTimeUse,
    // Surface the delegation actor (PAT/UAT-exchanged JWT) so handlers can
    // attribute writes to the acting user.
    actor: bearerPublicJwtActor(publicTokenSecret(), result.environment.id, result.jwt),
    sourceOat: result.jwt?.oat,
    rootKeySigned:
      result.subject.type === "publicJWT"
        ? result.resolution.jwtSigningKey?.last4 != null
        : undefined,
  };

  return {
    ok: true,
    authentication,
    ability: result.ability,
    restrictedApiKey,
    subject: result.subject,
  };
}

type BuilderAuthentication<AllowAccessTokens extends boolean> = AllowAccessTokens extends true
  ? ApiAuthenticationResultSuccess | ProjectAccessTokenAuthentication
  : ApiAuthenticationResultSuccess;

type BuilderSubject<AllowAccessTokens extends boolean> = AllowAccessTokens extends true
  ? RbacSubject | undefined
  : RbacSubject;

type BuilderAuthResult<AllowAccessTokens extends boolean> =
  | { ok: false; status: 401 | 403; error: string }
  | {
      ok: true;
      authentication: BuilderAuthentication<AllowAccessTokens>;
      ability: RbacAbility;
      restrictedApiKey: boolean;
      subject: BuilderSubject<AllowAccessTokens>;
    };

/**
 * The sealed `key` claim a token minted for this request should carry: the request's own scoped
 * key, or the one named by the public token it authenticated with. Undefined when neither.
 */
export function requestSourceApiKeyClaim(
  subject: RbacSubject | undefined,
  request: Request
): string | undefined {
  const own = sourceApiKeyClaimFor(subject).key;
  if (own || subject?.type !== "publicJWT") return own;
  try {
    // Already verified by authentication; only the claim is read here.
    const bearer =
      request.headers
        .get("Authorization")
        ?.replace(/^Bearer /, "")
        .trim() ?? "";
    const inherited = decodeJwt(bearer).key;
    return typeof inherited === "string" ? inherited : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The token a trigger, batch or waitpoint-token response carries is signed with the root key, so
 * a scoped key's leak wouldn't end it. When the request came from a live scoped key, or from a
 * public token minted for one, the response token names that key too (the `key` claim), and ends
 * with it.
 */
export async function withSourceApiKeyPublicToken(
  subject: RbacSubject | undefined,
  request: Request,
  environment: PublicJwtEnvironment,
  response: Response
): Promise<Response> {
  const token = response.headers.get("x-trigger-jwt");
  if (token === null) return response;

  const key = requestSourceApiKeyClaim(subject, request);
  if (!key) return response;

  let payload: Record<string, unknown>;
  try {
    payload = decodeJwt(token);
  } catch {
    return response;
  }
  const { exp, iat: _iat, ...claims } = payload;
  // Signed as the token it replaces was, so a root-signed one still ends with the root key.
  const jwt = await signPublicJwt(
    environment,
    { payload: { ...claims, key }, expirationTime: typeof exp === "number" ? exp : "1h" },
    callerOfToken(token)
  );

  const headers = new Headers(response.headers);
  headers.set("x-trigger-jwt", jwt);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** How long a public token in a response lasts when its own expiry can't be read. */
const DEFAULT_PUBLIC_TOKEN_TTL_MS = 60 * 60 * 1000;

/**
 * A quarantined key may trigger tasks, but the public token a trigger, batch or waitpoint-token
 * response carries would let it read the run, and it could outlive the quarantine. Such a key
 * gets a token with no scopes instead, expiring by the quarantine deadline. Dropping the header
 * isn't enough: current SDKs then mint a token themselves, are refused, and throw after the run
 * was created.
 */
export async function withQuarantinedPublicToken(
  subject: RbacSubject | undefined,
  environment: PublicJwtEnvironment,
  response: Response,
  now: Date = new Date()
): Promise<Response> {
  if (subject?.type !== "apiKey" || !subject.quarantineExpiresAt) return response;
  const token = response.headers.get("x-trigger-jwt");
  if (token === null) return response;

  let expiresAtMs = now.getTime() + DEFAULT_PUBLIC_TOKEN_TTL_MS;
  try {
    const { exp } = decodeJwt(token);
    if (typeof exp === "number") expiresAtMs = exp * 1000;
  } catch {
    // Keep the default.
  }
  expiresAtMs = Math.min(expiresAtMs, subject.quarantineExpiresAt.getTime());

  const claims = { sub: publicTokenSubject(environment.id), pub: true, scopes: [] as string[] };
  const jwt = await signPublicJwt(
    environment,
    { payload: claims, expirationTime: Math.floor(expiresAtMs / 1000) },
    SCOPED_API_KEY_CALLER
  );

  const headers = new Headers(response.headers);
  headers.set("x-trigger-jwt", jwt);
  headers.set("x-trigger-jwt-claims", JSON.stringify(claims));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function shouldRejectRestrictedKeyWithoutAuthorization(
  restrictedApiKey: boolean,
  hasAuthorization: boolean
): boolean {
  return restrictedApiKey && !hasAuthorization;
}

async function rejectRestrictedKeyWithoutAuthorization({
  request,
  restrictedApiKey,
  hasAuthorization,
  useCors,
}: {
  request: Request;
  restrictedApiKey: boolean;
  hasAuthorization: boolean;
  useCors: boolean;
}): Promise<Response | undefined> {
  if (!shouldRejectRestrictedKeyWithoutAuthorization(restrictedApiKey, hasAuthorization)) return;

  return wrapResponse(
    request,
    json(
      {
        error: "Unauthorized",
        code: "unauthorized",
        param: "access_token",
        type: "authorization",
      },
      { status: 403 }
    ),
    useCors
  );
}

type AnyZodSchema = z.ZodType;

// A recursive body schema (e.g. run metadata) overflows the stack on a body nested deeper than it
// can validate; report that as an invalid body instead of a 500.
function safeParseBody(schema: AnyZodSchema, value: unknown) {
  try {
    return schema.safeParse(value);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    // No `input` on the issue: some routes return the raw issues, which would echo the body back.
    const issue = {
      code: "custom" as const,
      path: [],
      message: "Request body is too deeply nested",
    };
    return { success: false as const, error: new ZodError([issue]) };
  }
}

// A multi-resource auth check has two possible directions, and route authors
// have to pick one explicitly:
//
//  - `anyResource(...)` — succeed if *any* element passes. Used when a single
//    record carries multiple identifiers (a run is addressable by friendlyId /
//    batch / tags / task) so a JWT scoped to *any* of them grants access.
//
//  - `everyResource(...)` — succeed only if *every* element passes. Used for
//    batch operations where each element is a *distinct* resource and a JWT
//    scoped to one element must not authorize the others.
//
// Bare `RbacResource[]` is intentionally *not* part of `AuthResource` — the
// type system forces every multi-resource site to disambiguate. The original
// pre-RBAC apiBuilder had a separate `superScopes: [...]` whitelist for
// "broader-than-this-resource" access; post-RBAC that's expressed via the JWT
// ability's wildcard branches (`*:all` and `admin*` — see
// `internal-packages/rbac/src/ability.ts`) plus a collection-level shape
// `{ type: "<subject>" }` (no id) in the `anyResource` array so a
// `<action>:<subject>` JWT matches it. No code knob needed.
//
// Markers are Symbols so they can't collide with arbitrary RbacResource fields.
const ANY_RESOURCE_MARKER = Symbol.for("@trigger.dev/rbac.anyResource");
const EVERY_RESOURCE_MARKER = Symbol.for("@trigger.dev/rbac.everyResource");

type AnyResourceAuth = {
  readonly [ANY_RESOURCE_MARKER]: true;
  readonly resources: readonly RbacResource[];
};

type EveryResourceAuth = {
  readonly [EVERY_RESOURCE_MARKER]: true;
  readonly resources: readonly RbacResource[];
  readonly orResources: readonly RbacResource[];
};

export function anyResource(resources: RbacResource[]): AnyResourceAuth {
  return { [ANY_RESOURCE_MARKER]: true, resources };
}

export function everyResource(
  resources: RbacResource[],
  orResources: RbacResource[] = []
): EveryResourceAuth {
  return { [EVERY_RESOURCE_MARKER]: true, resources, orResources };
}

function isAnyResource(value: unknown): value is AnyResourceAuth {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<symbol, unknown>)[ANY_RESOURCE_MARKER] === true
  );
}

function isEveryResource(value: unknown): value is EveryResourceAuth {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<symbol, unknown>)[EVERY_RESOURCE_MARKER] === true
  );
}

type AuthResource = RbacResource | AnyResourceAuth | EveryResourceAuth;

export function scopeAuthorizationError(action: string, resource: AuthResource): string {
  const describe = (target: RbacResource) => `${action}:${target.type}`;
  const list = (targets: readonly RbacResource[], separator: string) =>
    [...new Set(targets.map(describe))].join(separator);
  let required: string;
  if (isEveryResource(resource)) {
    required = list(resource.resources, " and ");
    if (resource.orResources.length > 0) {
      required = `(${required}) or ${list(resource.orResources, " or ")}`;
    }
  } else if (isAnyResource(resource)) {
    required = list(resource.resources, " or ");
  } else {
    required = describe(resource);
  }

  return `Unauthorized. Missing permission: ${required || action}`;
}

export function checkAuth(ability: RbacAbility, action: string, resource: AuthResource): boolean {
  if (isEveryResource(resource)) {
    // A broad collection grant may be supplied as an alternative to all
    // instance checks. This preserves scopes such as read:runs while making
    // mixed selected-task filters require access to every requested task.
    if (resource.orResources.length > 0 && ability.can(action, [...resource.orResources])) {
      return true;
    }

    // Empty array via [].every() is vacuously true — would let any token
    // pass auth. Routes building everyResource() from request bodies
    // (e.g. batch trigger items) should never produce zero elements
    // because body validation rejects empty arrays first, but defending
    // here anyway since the auth layer should never grant on no input.
    if (resource.resources.length === 0) return false;
    return resource.resources.every((r) => ability.can(action, r));
  }
  if (isAnyResource(resource)) {
    // Symmetric guard: anyResource([]) is benign for most abilities
    // (.some() is false on empty), but the permissive ability would
    // still grant. Treat empty as "no resource declared" → deny.
    if (resource.resources.length === 0) return false;
    return ability.can(action, [...resource.resources]);
  }
  return ability.can(action, resource);
}

type ApiKeyRouteBuilderOptions<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
  TResource = never,
  AllowAccessTokens extends boolean = false,
> = {
  params?: TParamsSchema;
  searchParams?: TSearchParamsSchema;
  headers?: THeadersSchema;
  allowJWT?: boolean;
  allowAccessTokens?: AllowAccessTokens;
  corsStrategy?: "all" | "none";
  findResource: (
    params: TParamsSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
      ? z.infer<TParamsSchema>
      : undefined,
    authentication: BuilderAuthentication<AllowAccessTokens>,
    searchParams: TSearchParamsSchema extends
      | z.ZodFirstPartySchemaTypes
      | z.ZodDiscriminatedUnion<any, any>
      ? z.infer<TSearchParamsSchema>
      : undefined,
    subject: BuilderSubject<AllowAccessTokens>
  ) => Promise<TResource | undefined>;
  shouldRetryNotFound?: boolean;
  // Opt-in metrics label for the request and its ClickHouse queries.
  feature?: RequestFeatureName;
  authorization?: {
    action: string;
    resource: (
      resource: NonNullable<TResource>,
      params: TParamsSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
        ? z.infer<TParamsSchema>
        : undefined,
      searchParams: TSearchParamsSchema extends
        | z.ZodFirstPartySchemaTypes
        | z.ZodDiscriminatedUnion<any, any>
        ? z.infer<TSearchParamsSchema>
        : undefined,
      headers: THeadersSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
        ? z.infer<THeadersSchema>
        : undefined
    ) => AuthResource;
  };
};

type ApiKeyHandlerFunction<
  TParamsSchema extends AnyZodSchema | undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
  TResource = never,
  AllowAccessTokens extends boolean = false,
> = (args: {
  params: TParamsSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
    ? z.infer<TParamsSchema>
    : undefined;
  searchParams: TSearchParamsSchema extends
    | z.ZodFirstPartySchemaTypes
    | z.ZodDiscriminatedUnion<any, any>
    ? z.infer<TSearchParamsSchema>
    : undefined;
  headers: THeadersSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
    ? z.infer<THeadersSchema>
    : undefined;
  authentication: BuilderAuthentication<AllowAccessTokens>;
  ability: RbacAbility;
  request: Request;
  resource: NonNullable<TResource>;
  apiVersion: API_VERSIONS;
}) => Promise<Response>;

function organizationContextOf(environment: AuthenticatedEnvironment): OrganizationContext {
  return {
    organizationId: environment.organization.id,
    environmentId: environment.id,
    featureFlags: orgFlags(environment.organization),
  };
}

export function createLoaderApiRoute<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
  TResource = never,
  AllowAccessTokens extends boolean = false,
>(
  options: ApiKeyRouteBuilderOptions<
    TParamsSchema,
    TSearchParamsSchema,
    THeadersSchema,
    TResource,
    AllowAccessTokens
  >,
  handler: ApiKeyHandlerFunction<
    TParamsSchema,
    TSearchParamsSchema,
    THeadersSchema,
    TResource,
    AllowAccessTokens
  >
) {
  // Read the options once, when the route is created.
  const {
    params: paramsSchema,
    searchParams: searchParamsSchema,
    headers: headersSchema,
    allowJWT = false,
    corsStrategy = "none",
    authorization,
    findResource,
    shouldRetryNotFound,
    feature,
  } = options;

  const allowAccessTokens = Object.hasOwn(options, "allowAccessTokens")
    ? options.allowAccessTokens
    : undefined;
  if (allowAccessTokens && !authorization) {
    throw new Error("Access-token routes must declare resource authorization");
  }

  const loader = async function ({ request, params }: LoaderFunctionArgs) {
    if (corsStrategy !== "none" && request.method.toUpperCase() === "OPTIONS") {
      return apiCors(request, json({}));
    }

    try {
      const authResult = await authenticateRequestForApiBuilder(
        request,
        { allowJWT },
        allowAccessTokens
      );
      if (!authResult.ok) {
        return await wrapResponse(
          request,
          json({ error: authResult.error }, { status: authResult.status }),
          corsStrategy !== "none"
        );
      }
      const { authentication: authenticationResult, ability } = authResult;
      const orgContext = organizationContextOf(authenticationResult.environment);
      const restrictedKeyRejection = await rejectRestrictedKeyWithoutAuthorization({
        request,
        restrictedApiKey: authResult.restrictedApiKey,
        hasAuthorization: authorization !== undefined,
        useCors: corsStrategy !== "none",
      });
      if (restrictedKeyRejection) return restrictedKeyRejection;

      let parsedParams: any = undefined;
      if (paramsSchema) {
        const parsed = paramsSchema.safeParse(params);
        if (!parsed.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Params Error", details: fromZodError(parsed.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedParams = parsed.data;
      }

      let parsedSearchParams: any = undefined;
      if (searchParamsSchema) {
        const searchParams = Object.fromEntries(new URL(request.url).searchParams);
        const parsed = searchParamsSchema.safeParse(searchParams);
        if (!parsed.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Query Error", details: fromZodError(parsed.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedSearchParams = parsed.data;
      }

      let parsedHeaders: any = undefined;
      if (headersSchema) {
        const rawHeaders = Object.fromEntries(request.headers);
        const headers = headersSchema.safeParse(rawHeaders);
        if (!headers.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Headers Error", details: fromZodError(headers.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedHeaders = headers.data;
      }

      // Find the resource
      const resource = await organizationContext.run(orgContext, () =>
        findResource(parsedParams, authenticationResult, parsedSearchParams, authResult.subject)
      );

      if (!resource) {
        return await wrapResponse(
          request,
          json(
            { error: "Not found" },
            { status: 404, headers: { "x-should-retry": shouldRetryNotFound ? "true" : "false" } }
          ),
          corsStrategy !== "none"
        );
      }

      if (authorization) {
        const { action, resource: authResource } = authorization;
        const $authResource = authResource(
          resource,
          parsedParams,
          parsedSearchParams,
          parsedHeaders
        );

        if (!checkAuth(ability, action, $authResource)) {
          return await wrapResponse(
            request,
            json(
              {
                error:
                  quarantinedSubjectRefusal(authResult.subject, request) ??
                  scopeAuthorizationError(action, $authResource),
                code: "unauthorized",
                param: "access_token",
                type: "authorization",
              },
              { status: 403 }
            ),
            corsStrategy !== "none"
          );
        }
      }

      const apiVersion = getApiVersion(request);

      const result = await tenantContext.run(
        tenantContextFromAuthEnvironment(
          authenticationResult.environment,
          authenticationResult.actor
        ),
        () =>
          organizationContext.run(orgContext, () =>
            handler({
              params: parsedParams,
              searchParams: parsedSearchParams,
              headers: parsedHeaders,
              authentication: authenticationResult,
              ability,
              request,
              resource,
              apiVersion,
            })
          )
      );
      return await wrapResponse(request, result, corsStrategy !== "none");
    } catch (error) {
      try {
        if (error instanceof Response) {
          return await wrapResponse(request, error, corsStrategy !== "none");
        }

        const unroutable = unroutableIdResponse(error);
        if (unroutable) {
          logBoundaryError("Unroutable id", error, request.url);
          return await wrapResponse(request, unroutable, corsStrategy !== "none");
        }

        logBoundaryError("Error in loader", error, request.url);

        return await wrapResponse(
          request,
          json({ error: "Internal Server Error" }, { status: 500 }),
          corsStrategy !== "none"
        );
      } catch (innerError) {
        logger.error("[apiBuilder] Failed to handle error", {
          error: boundaryErrorLogValue(error),
          innerError: boundaryErrorLogValue(innerError),
        });

        return json({ error: "Internal Server Error" }, { status: 500 });
      }
    }
  };

  return (args: LoaderFunctionArgs) => withRequestFeature(feature, () => loader(args));
}

// `environmentId` is checked against a user-actor token's environment claim, so an env-scoped
// route enforces the scope by declaring it here.
type PATRouteContext = { organizationId?: string; projectId?: string; environmentId?: string };

type PATRouteBuilderOptions<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
> = {
  params?: TParamsSchema;
  searchParams?: TSearchParamsSchema;
  headers?: THeadersSchema;
  corsStrategy?: "all" | "none";
  // Resolves the target org/project for the request. Fed to
  // `rbac.authenticatePat` so the plugin can compute the user's role
  // floor (their authority in that org) for the cap intersection.
  // When omitted, the PAT runs in identity-only mode — no role floor,
  // no per-route ability gating beyond what authorization (if any)
  // declares against a permissive baseline. Routes added before TRI-9087
  // run in this mode by default.
  context?: (
    params: TParamsSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
      ? z.infer<TParamsSchema>
      : undefined,
    request: Request
  ) => PATRouteContext | Promise<PATRouteContext>;
  authorization?: {
    action: string;
    resource: (
      params: TParamsSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
        ? z.infer<TParamsSchema>
        : undefined,
      searchParams: TSearchParamsSchema extends
        | z.ZodFirstPartySchemaTypes
        | z.ZodDiscriminatedUnion<any, any>
        ? z.infer<TSearchParamsSchema>
        : undefined,
      headers: THeadersSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
        ? z.infer<THeadersSchema>
        : undefined
    ) => AuthResource;
  };
  bindsTokenEnvironment?: true;
};

type PATLoaderRouteBuilderOptions<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
> = PATRouteBuilderOptions<TParamsSchema, TSearchParamsSchema, THeadersSchema> & {
  // Opts a contextless route into being reachable by an environment-scoped user-actor token.
  // Only for routes whose answer is the caller's own identity (their orgs, their projects) and
  // which mutate nothing — otherwise such a token is refused for want of anything to check.
  // Loaders only: an action mutates by definition, so the action options forbid it.
  identityOnly?: true;
  // Opts a read into being reachable by an organization-scoped user-actor token: the claim is
  // checked against the organization the route names (or an environment's / project's), and the
  // user's membership is rechecked from the replica. `true` requires the route to name one, and
  // is refused when it names nothing. `"tokenOrganization"` is the explicit opt-in for an
  // org-level read that names nothing and filters its own queries by `userActor.organizationId`.
  // Tokens without an organization claim are unaffected.
  organizationScoped?: true | "tokenOrganization";
};

type PATHandlerFunction<
  TParamsSchema extends AnyZodSchema | undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
> = (args: {
  params: TParamsSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
    ? z.infer<TParamsSchema>
    : undefined;
  searchParams: TSearchParamsSchema extends
    | z.ZodFirstPartySchemaTypes
    | z.ZodDiscriminatedUnion<any, any>
    ? z.infer<TSearchParamsSchema>
    : undefined;
  headers: THeadersSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
    ? z.infer<THeadersSchema>
    : undefined;
  authentication: UserActorAuthenticatedActor;
  ability: RbacAbility;
  request: Request;
  apiVersion: API_VERSIONS;
}) => Promise<Response>;

export function createLoaderPATApiRoute<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
>(
  options: PATLoaderRouteBuilderOptions<TParamsSchema, TSearchParamsSchema, THeadersSchema>,
  handler: PATHandlerFunction<TParamsSchema, TSearchParamsSchema, THeadersSchema>
) {
  // Read the options once, when the route is created.
  const {
    params: paramsSchema,
    searchParams: searchParamsSchema,
    headers: headersSchema,
    corsStrategy = "none",
    context: contextFn,
    identityOnly,
    organizationScoped,
    bindsTokenEnvironment,
    authorization,
  } = options;

  return async function loader({ request, params }: LoaderFunctionArgs) {
    if (corsStrategy !== "none" && request.method.toUpperCase() === "OPTIONS") {
      return apiCors(request, json({}));
    }

    try {
      let parsedParams: any = undefined;
      if (paramsSchema) {
        const parsed = paramsSchema.safeParse(params);
        if (!parsed.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Params Error", details: fromZodError(parsed.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedParams = parsed.data;
      }

      let parsedSearchParams: any = undefined;
      if (searchParamsSchema) {
        const searchParams = Object.fromEntries(new URL(request.url).searchParams);
        const parsed = searchParamsSchema.safeParse(searchParams);
        if (!parsed.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Query Error", details: fromZodError(parsed.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedSearchParams = parsed.data;
      }

      let parsedHeaders: any = undefined;
      if (headersSchema) {
        const rawHeaders = Object.fromEntries(request.headers);
        const headers = headersSchema.safeParse(rawHeaders);
        if (!headers.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Headers Error", details: fromZodError(headers.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedHeaders = headers.data;
      }

      const apiVersion = getApiVersion(request);

      // Single PAT auth roundtrip. `rbac.authenticatePat` validates the
      // token AND computes the cap-and-floor ability in one DB query
      // (the OSS fallback does the validation only and returns a
      // permissive ability; the cloud plugin returns the joined
      // cap/floor result). We previously called
      // `authenticateApiRequestWithPersonalAccessToken` here first as
      // belt-and-braces, but that meant two PAT lookups per request
      // for routes with `context`/`authorization` declared. Routes
      // without those still get a working `authentication` object —
      // we pass an empty ctx and the fallback validates fine.
      //
      // `lastAccessedAt` is plumbed through the plugin result so the
      // host can decide whether to fire the update (smart-skip in
      // `updateLastAccessedAtIfStale` — no DB roundtrip when the
      // cached timestamp is fresher than the throttle window).
      const ctx: PATRouteContext = contextFn ? await contextFn(parsedParams, request) : {};

      let authenticationResult: UserActorAuthenticatedActor;
      let ability: RbacAbility;

      const bearer = request.headers
        .get("Authorization")
        ?.replace(/^Bearer /, "")
        .trim();
      if (bearer && isUserActorToken(bearer)) {
        // A user-actor token validates + computes the cap-and-floor ability
        // in one call, same shape as a PAT.
        const uatAuth = await rbac.authenticateUserActor(request, ctx);
        if (!uatAuth.ok) {
          return await wrapResponse(
            request,
            json({ error: uatAuth.error }, { status: uatAuth.status }),
            corsStrategy !== "none"
          );
        }
        const claims = await resolveAndRecheckUserActorClaims(uatAuth.claims, bearer);
        if (!claims) {
          return await wrapResponse(
            request,
            json({ error: "Invalid user-actor token" }, { status: 401 }),
            corsStrategy !== "none"
          );
        }
        await assertUserActorScope(claims, ctx, {
          identityOnly,
          organizationScoped,
          bindsTokenEnvironment,
        });
        authenticationResult = { userId: uatAuth.userId, userActor: claims };
        notePersonalAccessTokenAuthentication(request, authenticationResult);
        ability = uatAuth.ability;
      } else {
        // PAT: validate + compute the cap-and-floor ability in one query.
        const patAuth = await rbac.authenticatePat(request, ctx);
        if (!patAuth.ok) {
          return await wrapResponse(
            request,
            json(personalAccessTokenAuthFailureBody(patAuth), { status: patAuth.status }),
            corsStrategy !== "none"
          );
        }
        authenticationResult = { userId: patAuth.userId };
        notePersonalAccessTokenAuthentication(request, {
          userId: patAuth.userId,
          tokenId: patAuth.tokenId,
        });
        ability = patAuth.ability;
        // Throttled in the helper (no DB write when the cached value is fresh).
        await updateLastAccessedAtIfStale(patAuth.tokenId, patAuth.lastAccessedAt);
      }

      if (organizationScoped === "tokenOrganization") {
        assertTokenOrganizationClaim(authenticationResult.userActor);

        const claimedOrganizationId = authenticationResult.userActor?.organizationId;
        if (claimedOrganizationId && !ctx.organizationId) {
          const flooredAuth = await rbac.authenticateUserActor(request, {
            ...ctx,
            organizationId: claimedOrganizationId,
          });
          if (!flooredAuth.ok) {
            return await wrapResponse(
              request,
              json({ error: flooredAuth.error }, { status: 403 }),
              corsStrategy !== "none"
            );
          }
          ability = flooredAuth.ability;
        }
      }

      if (authorization) {
        const $resource = authorization.resource(parsedParams, parsedSearchParams, parsedHeaders);
        if (!checkAuth(ability, authorization.action, $resource)) {
          return await wrapResponse(
            request,
            json(
              {
                error: scopeAuthorizationError(authorization.action, $resource),
                code: "unauthorized",
                param: "access_token",
                type: "authorization",
              },
              { status: 403 }
            ),
            corsStrategy !== "none"
          );
        }
      }

      // PAT auth carries `userId` but no environment — enrich the scope
      // the Express middleware established with the authenticated user so
      // Sentry events from this handler get user-level attribution.
      tenantContext.enrich({ userId: authenticationResult.userId });

      const result = await handler({
        params: parsedParams,
        searchParams: parsedSearchParams,
        headers: parsedHeaders,
        authentication: authenticationResult,
        ability,
        request,
        apiVersion,
      });
      return await wrapResponse(request, result, corsStrategy !== "none");
    } catch (error) {
      try {
        if (error instanceof Response) {
          return await wrapResponse(request, error, corsStrategy !== "none");
        }

        const unroutable = unroutableIdResponse(error);
        if (unroutable) {
          logBoundaryError("Unroutable id", error, request.url);
          return await wrapResponse(request, unroutable, corsStrategy !== "none");
        }
        return await wrapResponse(
          request,
          json({ error: "Internal Server Error" }, { status: 500 }),
          corsStrategy !== "none"
        );
      } catch (innerError) {
        logger.error("[apiBuilder] Failed to handle error", {
          error: boundaryErrorLogValue(error),
          innerError: boundaryErrorLogValue(innerError),
        });

        return json({ error: "Internal Server Error" }, { status: 500 });
      }
    }
  };
}

// The mutation counterpart to `createLoaderPATApiRoute`. Same PAT/user-actor
// auth + `context` role-floor + `authorization` gating + `tenantContext`
// user attribution, plus a method guard, body parsing, and — unlike the
// loader — `ServiceValidationError` is mapped to its `.status` so services
// can raise typed 4xx errors instead of the route string-matching messages.
// Deliberately self-contained (not sharing internals with the loader) so
// existing PAT loader routes are untouched.
type PATActionMethod = "POST" | "PUT" | "DELETE" | "PATCH";

type PATActionRouteBuilderOptions<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
  TBodySchema extends AnyZodSchema | undefined = undefined,
> = PATRouteBuilderOptions<TParamsSchema, TSearchParamsSchema, THeadersSchema> & {
  // A single verb, or a list for multi-method routes (e.g. ["PATCH", "DELETE"]).
  method?: PATActionMethod | PATActionMethod[];
  body?: TBodySchema;
  maxContentLength?: number;
  // `identityOnly` waives the contextless refusal for reads that mutate nothing. An action
  // never qualifies, so it cannot be declared here.
  identityOnly?: never;
};

type PATActionHandlerFunction<
  TParamsSchema extends AnyZodSchema | undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
  TBodySchema extends AnyZodSchema | undefined = undefined,
> = (args: {
  params: TParamsSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
    ? z.infer<TParamsSchema>
    : undefined;
  searchParams: TSearchParamsSchema extends
    | z.ZodFirstPartySchemaTypes
    | z.ZodDiscriminatedUnion<any, any>
    ? z.infer<TSearchParamsSchema>
    : undefined;
  headers: THeadersSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
    ? z.infer<THeadersSchema>
    : undefined;
  body: TBodySchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
    ? z.infer<TBodySchema>
    : undefined;
  authentication: UserActorAuthenticatedActor;
  ability: RbacAbility;
  request: Request;
  apiVersion: API_VERSIONS;
}) => Promise<Response>;

export function createActionPATApiRoute<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
  TBodySchema extends AnyZodSchema | undefined = undefined,
>(
  options: PATActionRouteBuilderOptions<
    TParamsSchema,
    TSearchParamsSchema,
    THeadersSchema,
    TBodySchema
  >,
  handler: PATActionHandlerFunction<TParamsSchema, TSearchParamsSchema, THeadersSchema, TBodySchema>
) {
  // Read the options once, when the route is created.
  const {
    params: paramsSchema,
    searchParams: searchParamsSchema,
    headers: headersSchema,
    body: bodySchema,
    corsStrategy = "none",
    context: contextFn,
    authorization,
    bindsTokenEnvironment,
    method,
    maxContentLength,
  } = options;

  return async function action({ request, params }: ActionFunctionArgs) {
    if (corsStrategy !== "none" && request.method.toUpperCase() === "OPTIONS") {
      return apiCors(request, json({}));
    }

    const allowedMethods = method ? (Array.isArray(method) ? method : [method]) : undefined;
    if (allowedMethods && !(allowedMethods as string[]).includes(request.method.toUpperCase())) {
      return await wrapResponse(
        request,
        json(
          { error: "Method not allowed" },
          { status: 405, headers: { Allow: allowedMethods.join(", ") } }
        ),
        corsStrategy !== "none"
      );
    }

    try {
      let parsedParams: any = undefined;
      if (paramsSchema) {
        const parsed = paramsSchema.safeParse(params);
        if (!parsed.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Params Error", details: fromZodError(parsed.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedParams = parsed.data;
      }

      let parsedSearchParams: any = undefined;
      if (searchParamsSchema) {
        const searchParams = Object.fromEntries(new URL(request.url).searchParams);
        const parsed = searchParamsSchema.safeParse(searchParams);
        if (!parsed.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Query Error", details: fromZodError(parsed.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedSearchParams = parsed.data;
      }

      let parsedHeaders: any = undefined;
      if (headersSchema) {
        const rawHeaders = Object.fromEntries(request.headers);
        const headers = headersSchema.safeParse(rawHeaders);
        if (!headers.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Headers Error", details: fromZodError(headers.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedHeaders = headers.data;
      }

      const apiVersion = getApiVersion(request);

      // `context` resolves the target org/project so the plugin can compute the
      // caller's role floor for the cap intersection (see the loader builder).
      const ctx = contextFn ? await contextFn(parsedParams, request) : {};

      let authenticationResult: UserActorAuthenticatedActor;
      let ability: RbacAbility;

      const bearer = request.headers
        .get("Authorization")
        ?.replace(/^Bearer /, "")
        .trim();
      if (bearer && isUserActorToken(bearer)) {
        const uatAuth = await rbac.authenticateUserActor(request, ctx);
        if (!uatAuth.ok) {
          return await wrapResponse(
            request,
            json({ error: uatAuth.error }, { status: uatAuth.status }),
            corsStrategy !== "none"
          );
        }
        const claims = await resolveAndRecheckUserActorClaims(uatAuth.claims, bearer);
        if (!claims) {
          return await wrapResponse(
            request,
            json({ error: "Invalid user-actor token" }, { status: 401 }),
            corsStrategy !== "none"
          );
        }
        await assertUserActorScope(claims, ctx, { bindsTokenEnvironment });
        authenticationResult = { userId: uatAuth.userId, userActor: claims };
        notePersonalAccessTokenAuthentication(request, authenticationResult);
        ability = uatAuth.ability;
      } else {
        const patAuth = await rbac.authenticatePat(request, ctx);
        if (!patAuth.ok) {
          return await wrapResponse(
            request,
            json(personalAccessTokenAuthFailureBody(patAuth), { status: patAuth.status }),
            corsStrategy !== "none"
          );
        }
        authenticationResult = {
          userId: patAuth.userId,
          tokenId: patAuth.tokenId,
          validUntil: patAuth.expiresAt ?? undefined,
        };
        notePersonalAccessTokenAuthentication(request, authenticationResult);
        ability = patAuth.ability;
        await updateLastAccessedAtIfStale(patAuth.tokenId, patAuth.lastAccessedAt);
      }

      if (authorization) {
        const $resource = authorization.resource(parsedParams, parsedSearchParams, parsedHeaders);
        if (!checkAuth(ability, authorization.action, $resource)) {
          return await wrapResponse(
            request,
            json(
              {
                error: scopeAuthorizationError(authorization.action, $resource),
                code: "unauthorized",
                param: "access_token",
                type: "authorization",
              },
              { status: 403 }
            ),
            corsStrategy !== "none"
          );
        }
      }

      if (maxContentLength) {
        const contentLength = request.headers.get("content-length");

        if (!contentLength || parseInt(contentLength) > maxContentLength) {
          return await wrapResponse(
            request,
            json({ error: "Request body too large" }, { status: 413 }),
            corsStrategy !== "none"
          );
        }
      }

      let parsedBody: any = undefined;
      if (bodySchema) {
        const rawBody = await request.text();
        if (rawBody.length === 0) {
          return await wrapResponse(
            request,
            json({ error: "Request body is empty" }, { status: 400 }),
            corsStrategy !== "none"
          );
        }

        const rawParsedJson = safeJsonParse(rawBody);
        if (!rawParsedJson) {
          return await wrapResponse(
            request,
            json({ error: "Invalid JSON" }, { status: 400 }),
            corsStrategy !== "none"
          );
        }

        const body = safeParseBody(bodySchema, rawParsedJson);
        if (!body.success) {
          return await wrapResponse(
            request,
            json({ error: fromZodError(body.error).toString() }, { status: 400 }),
            corsStrategy !== "none"
          );
        }
        parsedBody = body.data;
      }

      // PAT auth carries `userId` but no environment — enrich the scope the
      // Express middleware established so Sentry events get user attribution.
      tenantContext.enrich({ userId: authenticationResult.userId });

      const result = await handler({
        params: parsedParams,
        searchParams: parsedSearchParams,
        headers: parsedHeaders,
        body: parsedBody,
        authentication: authenticationResult,
        ability,
        request,
        apiVersion,
      });
      return await wrapResponse(request, result, corsStrategy !== "none");
    } catch (error) {
      try {
        if (error instanceof Response) {
          return await wrapResponse(request, error, corsStrategy !== "none");
        }

        const unroutable = unroutableIdResponse(error);
        if (unroutable) {
          logBoundaryError("Unroutable id", error, request.url);
          return await wrapResponse(request, unroutable, corsStrategy !== "none");
        }

        logBoundaryError("Error in action", error, request.url);

        // Typed validation errors map to their own status (default 400);
        // logBoundaryError already classified them as expected (no Sentry).
        if (error instanceof ServiceValidationError) {
          return await wrapResponse(
            request,
            json({ error: error.message }, { status: error.status ?? 400 }),
            corsStrategy !== "none"
          );
        }

        return await wrapResponse(
          request,
          json({ error: "Internal Server Error" }, { status: 500 }),
          corsStrategy !== "none"
        );
      } catch (innerError) {
        logger.error("[apiBuilder] Failed to handle error", {
          error: boundaryErrorLogValue(error),
          innerError: boundaryErrorLogValue(innerError),
        });

        return json({ error: "Internal Server Error" }, { status: 500 });
      }
    }
  };
}

type ApiKeyActionRouteBuilderOptions<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
  TBodySchema extends AnyZodSchema | undefined = undefined,
  TResource = never,
  AllowAccessTokens extends boolean = false,
> = {
  params?: TParamsSchema;
  searchParams?: TSearchParamsSchema;
  headers?: THeadersSchema;
  allowJWT?: boolean;
  allowAccessTokens?: AllowAccessTokens;
  corsStrategy?: "all" | "none";
  method?: "POST" | "PUT" | "DELETE" | "PATCH";
  findResource?: (
    params: TParamsSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
      ? z.infer<TParamsSchema>
      : undefined,
    authentication: BuilderAuthentication<AllowAccessTokens>,
    searchParams: TSearchParamsSchema extends
      | z.ZodFirstPartySchemaTypes
      | z.ZodDiscriminatedUnion<any, any>
      ? z.infer<TSearchParamsSchema>
      : undefined,
    subject: BuilderSubject<AllowAccessTokens>
  ) => Promise<TResource | undefined>;
  authorization?: {
    action: string;
    or?: (
      subject: BuilderSubject<AllowAccessTokens>
    ) => { action: string; resource: RbacResource } | undefined;
    resource: (
      params: TParamsSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
        ? z.infer<TParamsSchema>
        : undefined,
      searchParams: TSearchParamsSchema extends
        | z.ZodFirstPartySchemaTypes
        | z.ZodDiscriminatedUnion<any, any>
        ? z.infer<TSearchParamsSchema>
        : undefined,
      headers: THeadersSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
        ? z.infer<THeadersSchema>
        : undefined,
      body: TBodySchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
        ? z.infer<TBodySchema>
        : undefined,
      // The resolved resource from `findResource`. `undefined` when the route
      // doesn't declare `findResource`. Routes that need to expand the auth
      // scope to alternate identifiers of the same row (e.g. friendlyId +
      // externalId for sessions) read it here so a JWT minted for either form
      // authorizes both URL forms.
      resource: TResource | undefined
    ) => AuthResource;
  };
  maxContentLength?: number;
  body?: TBodySchema;
};

type ApiKeyActionHandlerFunction<
  TParamsSchema extends AnyZodSchema | undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
  TBodySchema extends AnyZodSchema | undefined = undefined,
  TResource = never,
  AllowAccessTokens extends boolean = false,
> = (args: {
  params: TParamsSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
    ? z.infer<TParamsSchema>
    : undefined;
  searchParams: TSearchParamsSchema extends
    | z.ZodFirstPartySchemaTypes
    | z.ZodDiscriminatedUnion<any, any>
    ? z.infer<TSearchParamsSchema>
    : undefined;
  headers: THeadersSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
    ? z.infer<THeadersSchema>
    : undefined;
  body: TBodySchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
    ? z.infer<TBodySchema>
    : undefined;
  authentication: BuilderAuthentication<AllowAccessTokens>;
  restrictedApiKey: boolean;
  subject: BuilderSubject<AllowAccessTokens>;
  ability: RbacAbility;
  request: Request;
  resource?: TResource;
}) => Promise<Response>;

export function createActionApiRoute<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
  TBodySchema extends AnyZodSchema | undefined = undefined,
  TResource = never,
  AllowAccessTokens extends boolean = false,
>(
  options: ApiKeyActionRouteBuilderOptions<
    TParamsSchema,
    TSearchParamsSchema,
    THeadersSchema,
    TBodySchema,
    TResource,
    AllowAccessTokens
  >,
  handler: ApiKeyActionHandlerFunction<
    TParamsSchema,
    TSearchParamsSchema,
    THeadersSchema,
    TBodySchema,
    TResource,
    AllowAccessTokens
  >
) {
  const {
    params: paramsSchema,
    searchParams: searchParamsSchema,
    headers: headersSchema,
    body: bodySchema,
    allowJWT = false,
    corsStrategy = "none",
    authorization,
    maxContentLength,
    method,
    findResource,
  } = options;

  const allowAccessTokens = Object.hasOwn(options, "allowAccessTokens")
    ? options.allowAccessTokens
    : undefined;
  if (allowAccessTokens && !authorization) {
    throw new Error("Access-token routes must declare resource authorization");
  }

  async function loader({ request, params }: LoaderFunctionArgs) {
    if (corsStrategy !== "none" && request.method.toUpperCase() === "OPTIONS") {
      return apiCors(request, json({}));
    }

    return new Response(null, { status: 405 });
  }

  async function action({ request, params }: ActionFunctionArgs) {
    if (method) {
      if (request.method.toUpperCase() !== method) {
        return await wrapResponse(
          request,
          json({ error: "Method not allowed" }, { status: 405, headers: { Allow: method } }),
          corsStrategy !== "none"
        );
      }
    }

    try {
      const authResult = await authenticateRequestForApiBuilder(
        request,
        { allowJWT },
        allowAccessTokens
      );
      if (!authResult.ok) {
        return await wrapResponse(
          request,
          json({ error: authResult.error }, { status: authResult.status }),
          corsStrategy !== "none"
        );
      }
      const { authentication: authenticationResult, ability } = authResult;
      const orgContext = organizationContextOf(authenticationResult.environment);
      // The request's own context too, for what runs outside the handler.
      tenantContext.enrich(
        tenantContextFromAuthEnvironment(
          authenticationResult.environment,
          authenticationResult.actor
        )
      );
      const restrictedKeyRejection = await rejectRestrictedKeyWithoutAuthorization({
        request,
        restrictedApiKey: authResult.restrictedApiKey,
        hasAuthorization: authorization !== undefined,
        useCors: corsStrategy !== "none",
      });
      if (restrictedKeyRejection) return restrictedKeyRejection;

      if (maxContentLength) {
        const contentLength = request.headers.get("content-length");

        if (!contentLength || parseInt(contentLength) > maxContentLength) {
          return await wrapResponse(
            request,
            json({ error: "Request body too large" }, { status: 413 }),
            corsStrategy !== "none"
          );
        }
      }

      let parsedParams: any = undefined;
      if (paramsSchema) {
        const parsed = paramsSchema.safeParse(params);
        if (!parsed.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Params Error", details: fromZodError(parsed.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedParams = parsed.data;
      }

      let parsedSearchParams: any = undefined;
      if (searchParamsSchema) {
        const searchParams = Object.fromEntries(new URL(request.url).searchParams);
        const parsed = searchParamsSchema.safeParse(searchParams);
        if (!parsed.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Query Error", details: fromZodError(parsed.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedSearchParams = parsed.data;
      }

      let parsedHeaders: any = undefined;
      if (headersSchema) {
        const rawHeaders = Object.fromEntries(request.headers);
        const headers = headersSchema.safeParse(rawHeaders);
        if (!headers.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Headers Error", details: fromZodError(headers.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedHeaders = headers.data;
      }

      let parsedBody: any = undefined;
      if (bodySchema) {
        const rawBody = await request.text();
        if (rawBody.length === 0) {
          return await wrapResponse(
            request,
            json({ error: "Request body is empty" }, { status: 400 }),
            corsStrategy !== "none"
          );
        }

        const rawParsedJson = safeJsonParse(rawBody);

        if (!rawParsedJson) {
          return await wrapResponse(
            request,
            json({ error: "Invalid JSON" }, { status: 400 }),
            corsStrategy !== "none"
          );
        }

        const body = safeParseBody(bodySchema, rawParsedJson);
        if (!body.success) {
          return await wrapResponse(
            request,
            json({ error: fromZodError(body.error).toString() }, { status: 400 }),
            corsStrategy !== "none"
          );
        }
        parsedBody = body.data;
      }

      // Resolve the resource before authorization so the auth scope check
      // can expand to alternate identifiers of the same row (e.g. a Session
      // is addressable by both `friendlyId` and `externalId` and a JWT minted
      // for either form should authorize both URL forms). Mirrors the
      // ordering in `createLoaderApiRoute`.
      const resource = findResource
        ? await organizationContext.run(orgContext, () =>
            findResource(parsedParams, authenticationResult, parsedSearchParams, authResult.subject)
          )
        : undefined;

      // Run authorization first — but with the resolved resource available
      // as the 5th arg so the auth scope check can expand to alternate
      // identifiers of the same row (e.g. a Session is addressable by both
      // `friendlyId` and `externalId`). Resource-null is checked AFTER auth
      // so:
      //   - underscoped JWT + missing resource → 403 (no info leak)
      //   - underscoped JWT + existing resource → 403 (existing behavior)
      //   - PRIVATE key + missing resource → auth passes → 404 (correct)
      //   - PRIVATE key + existing resource → auth passes → handler runs
      if (authorization) {
        const { action, resource: authResource } = authorization;
        const $resource = authResource(
          parsedParams,
          parsedSearchParams,
          parsedHeaders,
          parsedBody,
          resource
        );

        const alternative = authorization.or?.(authResult.subject);
        if (
          !checkAuth(ability, action, $resource) &&
          !(alternative && ability.can(alternative.action, alternative.resource))
        ) {
          return await wrapResponse(
            request,
            json(
              {
                error:
                  quarantinedSubjectRefusal(authResult.subject, request) ??
                  scopeAuthorizationError(action, $resource),
                code: "unauthorized",
                param: "access_token",
                type: "authorization",
              },
              { status: 403 }
            ),
            corsStrategy !== "none"
          );
        }
      }

      if (findResource && !resource) {
        return await wrapResponse(
          request,
          json({ error: "Resource not found" }, { status: 404 }),
          corsStrategy !== "none"
        );
      }

      const result = await tenantContext.run(
        tenantContextFromAuthEnvironment(
          authenticationResult.environment,
          authenticationResult.actor
        ),
        () =>
          organizationContext.run(orgContext, () =>
            handler({
              params: parsedParams,
              searchParams: parsedSearchParams,
              headers: parsedHeaders,
              body: parsedBody,
              authentication: authenticationResult,
              restrictedApiKey: authResult.restrictedApiKey,
              subject: authResult.subject,
              ability,
              request,
              resource,
            })
          )
      );
      return await wrapResponse(
        request,
        await withQuarantinedPublicToken(
          authResult.subject,
          authenticationResult.environment,
          await withSourceApiKeyPublicToken(
            authResult.subject,
            request,
            authenticationResult.environment,
            result
          )
        ),
        corsStrategy !== "none"
      );
    } catch (error) {
      try {
        if (error instanceof Response) {
          return await wrapResponse(request, error, corsStrategy !== "none");
        }

        const unroutable = unroutableIdResponse(error);
        if (unroutable) {
          logBoundaryError("Unroutable id", error, request.url);
          return await wrapResponse(request, unroutable, corsStrategy !== "none");
        }

        const busy = keyedWaitpointBudgetResponse(error, { url: sanitizeHttpUrl(request.url) });
        if (busy) return await wrapResponse(request, busy, corsStrategy !== "none");

        const refused = activeRunStoreUnavailableResponse(error, {
          url: sanitizeHttpUrl(request.url),
        });
        if (refused) return await wrapResponse(request, refused, corsStrategy !== "none");

        logBoundaryError("Error in action", error, request.url);

        return await wrapResponse(
          request,
          json({ error: "Internal Server Error" }, { status: 500 }),
          corsStrategy !== "none"
        );
      } catch (innerError) {
        logger.error("[apiBuilder] Failed to handle error", {
          error: boundaryErrorLogValue(error),
          innerError: boundaryErrorLogValue(innerError),
        });

        return json({ error: "Internal Server Error" }, { status: 500 });
      }
    }
  }

  return { loader, action };
}

// ---------------------------------------------------------------------------
// Multi-method action route builder
// ---------------------------------------------------------------------------

type HttpMethod = "POST" | "PUT" | "PATCH" | "DELETE";

type InferZod<T> = T extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
  ? z.infer<T>
  : undefined;

type MethodHandlerArgs<TParamsSchema, TSearchParamsSchema, THeadersSchema, TBodySchema> = {
  params: InferZod<TParamsSchema>;
  searchParams: InferZod<TSearchParamsSchema>;
  headers: InferZod<THeadersSchema>;
  body: InferZod<TBodySchema>;
  authentication: ApiAuthenticationResultSuccess;
  request: Request;
};

type MethodConfig<TParamsSchema, TSearchParamsSchema, THeadersSchema> = {
  body?: AnyZodSchema;
  handler: (
    args: MethodHandlerArgs<TParamsSchema, TSearchParamsSchema, THeadersSchema, any>
  ) => Promise<Response>;
};

type MultiMethodApiRouteOptions<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
> = {
  params?: TParamsSchema;
  searchParams?: TSearchParamsSchema;
  headers?: THeadersSchema;
  allowJWT?: boolean;
  corsStrategy?: "all" | "none";
  authorization?: {
    action: string;
    resource: (params: InferZod<TParamsSchema>) => AuthResource;
  };
  maxContentLength?: number;
  methods: Partial<
    Record<HttpMethod, MethodConfig<TParamsSchema, TSearchParamsSchema, THeadersSchema>>
  >;
};

/**
 * Creates a Remix route that dispatches to different handlers based on HTTP method.
 * Shares authentication, param parsing, CORS, and authorization across all methods.
 * Each method can define its own body schema.
 */
export function createMultiMethodApiRoute<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
>(options: MultiMethodApiRouteOptions<TParamsSchema, TSearchParamsSchema, THeadersSchema>) {
  const {
    params: paramsSchema,
    searchParams: searchParamsSchema,
    headers: headersSchema,
    allowJWT = false,
    corsStrategy = "none",
    authorization,
    maxContentLength,
    methods,
  } = options;

  const allowedMethods = Object.keys(methods).join(", ");

  async function loader({ request }: LoaderFunctionArgs) {
    if (corsStrategy !== "none" && request.method.toUpperCase() === "OPTIONS") {
      return apiCors(request, json({}));
    }
    return new Response(null, { status: 405 });
  }

  async function action({ request, params }: ActionFunctionArgs) {
    const method = request.method.toUpperCase() as HttpMethod;
    const methodConfig = methods[method];

    if (!methodConfig) {
      return await wrapResponse(
        request,
        json({ error: "Method not allowed" }, { status: 405, headers: { Allow: allowedMethods } }),
        corsStrategy !== "none"
      );
    }

    try {
      // Authenticate
      const authResult = await authenticateRequestForApiBuilder(request, { allowJWT });
      if (!authResult.ok) {
        return await wrapResponse(
          request,
          json({ error: authResult.error }, { status: authResult.status }),
          corsStrategy !== "none"
        );
      }
      const { authentication: authenticationResult, ability } = authResult;
      const orgContext = organizationContextOf(authenticationResult.environment);
      // The request's own context too, for what runs outside the handler.
      tenantContext.enrich(
        tenantContextFromAuthEnvironment(
          authenticationResult.environment,
          authenticationResult.actor
        )
      );
      const restrictedKeyRejection = await rejectRestrictedKeyWithoutAuthorization({
        request,
        restrictedApiKey: authResult.restrictedApiKey,
        hasAuthorization: authorization !== undefined,
        useCors: corsStrategy !== "none",
      });
      if (restrictedKeyRejection) return restrictedKeyRejection;

      if (maxContentLength) {
        const contentLength = request.headers.get("content-length");
        if (!contentLength || parseInt(contentLength) > maxContentLength) {
          return await wrapResponse(
            request,
            json({ error: "Request body too large" }, { status: 413 }),
            corsStrategy !== "none"
          );
        }
      }

      // Parse params
      let parsedParams: any = undefined;
      if (paramsSchema) {
        const parsed = paramsSchema.safeParse(params);
        if (!parsed.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Params Error", details: fromZodError(parsed.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedParams = parsed.data;
      }

      // Parse search params
      let parsedSearchParams: any = undefined;
      if (searchParamsSchema) {
        const searchParams = Object.fromEntries(new URL(request.url).searchParams);
        const parsed = searchParamsSchema.safeParse(searchParams);
        if (!parsed.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Query Error", details: fromZodError(parsed.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedSearchParams = parsed.data;
      }

      // Parse headers
      let parsedHeaders: any = undefined;
      if (headersSchema) {
        const rawHeaders = Object.fromEntries(request.headers);
        const headers = headersSchema.safeParse(rawHeaders);
        if (!headers.success) {
          return await wrapResponse(
            request,
            json(
              { error: "Headers Error", details: fromZodError(headers.error).details },
              { status: 400 }
            ),
            corsStrategy !== "none"
          );
        }
        parsedHeaders = headers.data;
      }

      // Authorize
      if (authorization) {
        const { action, resource } = authorization;
        const $resource = resource(parsedParams);

        if (!checkAuth(ability, action, $resource)) {
          return await wrapResponse(
            request,
            json(
              {
                error:
                  quarantinedSubjectRefusal(authResult.subject, request) ??
                  scopeAuthorizationError(action, $resource),
                code: "unauthorized",
                param: "access_token",
                type: "authorization",
              },
              { status: 403 }
            ),
            corsStrategy !== "none"
          );
        }
      }

      // Parse body (per-method schema)
      let parsedBody: any = undefined;
      if (methodConfig.body) {
        const rawBody = await request.text();
        if (rawBody.length === 0) {
          return await wrapResponse(
            request,
            json({ error: "Request body is empty" }, { status: 400 }),
            corsStrategy !== "none"
          );
        }

        const rawParsedJson = safeJsonParse(rawBody);
        if (!rawParsedJson) {
          return await wrapResponse(
            request,
            json({ error: "Invalid JSON" }, { status: 400 }),
            corsStrategy !== "none"
          );
        }

        const body = safeParseBody(methodConfig.body, rawParsedJson);
        if (!body.success) {
          return await wrapResponse(
            request,
            json({ error: fromZodError(body.error).toString() }, { status: 400 }),
            corsStrategy !== "none"
          );
        }
        parsedBody = body.data;
      }

      // Dispatch to method handler
      const result = await tenantContext.run(
        tenantContextFromAuthEnvironment(
          authenticationResult.environment,
          authenticationResult.actor
        ),
        () =>
          organizationContext.run(orgContext, () =>
            methodConfig.handler({
              params: parsedParams,
              searchParams: parsedSearchParams,
              headers: parsedHeaders,
              body: parsedBody,
              authentication: authenticationResult,
              request,
            })
          )
      );
      return await wrapResponse(request, result, corsStrategy !== "none");
    } catch (error) {
      try {
        if (error instanceof Response) {
          return await wrapResponse(request, error, corsStrategy !== "none");
        }

        const unroutable = unroutableIdResponse(error);
        if (unroutable) {
          logBoundaryError("Unroutable id", error, request.url);
          return await wrapResponse(request, unroutable, corsStrategy !== "none");
        }

        logBoundaryError("Error in action", error, request.url);

        return await wrapResponse(
          request,
          json({ error: "Internal Server Error" }, { status: 500 }),
          corsStrategy !== "none"
        );
      } catch (innerError) {
        logger.error("[apiBuilder] Failed to handle error", {
          error: boundaryErrorLogValue(error),
          innerError: boundaryErrorLogValue(innerError),
        });
        return json({ error: "Internal Server Error" }, { status: 500 });
      }
    }
  }

  return { loader, action };
}

async function wrapResponse(
  request: Request,
  response: Response,
  useCors: boolean
): Promise<Response> {
  return useCors
    ? await apiCors(request, response, {
        exposedHeaders: ["x-trigger-jwt", "x-trigger-jwt-claims"],
      })
    : response;
}

type WorkerLoaderRouteBuilderOptions<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
> = {
  params?: TParamsSchema;
  searchParams?: TSearchParamsSchema;
  headers?: THeadersSchema;
  workerActionToken?: WorkerActionTokenRouteAction;
};

type WorkerActionTokenHandlerArgs = {
  environmentId?: string;
  sandboxRunId?: string;
  tokenEnvironmentId?: string;
  startVersion?: WorkerActionTokenStartVersion;
};

async function workerActionTokenHandlerArgs(
  action: WorkerActionTokenRouteAction | undefined,
  request: Request,
  worker: AuthenticatedWorkerInstance,
  params: unknown,
  plain: { environmentId?: string; sandboxRunId?: string }
): Promise<WorkerActionTokenHandlerArgs> {
  const runFriendlyId =
    typeof params === "object" && params !== null && "runFriendlyId" in params
      ? params.runFriendlyId
      : undefined;

  if (!action || typeof runFriendlyId !== "string") {
    return plain;
  }

  return applyWorkerActionTokenGate({
    action,
    request,
    worker,
    runFriendlyId,
    ...plain,
  });
}

type WorkerLoaderHandlerFunction<
  TParamsSchema extends AnyZodSchema | undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
> = (
  args: {
    params: TParamsSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
      ? z.infer<TParamsSchema>
      : undefined;
    searchParams: TSearchParamsSchema extends
      | z.ZodFirstPartySchemaTypes
      | z.ZodDiscriminatedUnion<any, any>
      ? z.infer<TSearchParamsSchema>
      : undefined;
    authenticatedWorker: AuthenticatedWorkerInstance;
    request: Request;
    headers: THeadersSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
      ? z.infer<THeadersSchema>
      : undefined;
    runnerId?: string;
  } & WorkerActionTokenHandlerArgs
) => Promise<Response>;

export function createLoaderWorkerApiRoute<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
>(
  options: WorkerLoaderRouteBuilderOptions<TParamsSchema, TSearchParamsSchema, THeadersSchema>,
  handler: WorkerLoaderHandlerFunction<TParamsSchema, TSearchParamsSchema, THeadersSchema>
) {
  // Read the options once, when the route is created.
  const {
    params: paramsSchema,
    searchParams: searchParamsSchema,
    headers: headersSchema,
    workerActionToken,
  } = options;

  return async function loader({ request, params }: LoaderFunctionArgs) {
    try {
      const service = new WorkerGroupTokenService();
      const authenticationResult = await service.authenticate(request);

      if (!authenticationResult) {
        return json({ error: "Invalid or missing worker token" }, { status: 401 });
      }

      let parsedParams: any = undefined;
      if (paramsSchema) {
        const parsed = paramsSchema.safeParse(params);
        if (!parsed.success) {
          return json(
            { error: "Params Error", details: fromZodError(parsed.error).details },
            { status: 400 }
          );
        }
        parsedParams = parsed.data;
      }

      let parsedSearchParams: any = undefined;
      if (searchParamsSchema) {
        const searchParams = Object.fromEntries(new URL(request.url).searchParams);
        const parsed = searchParamsSchema.safeParse(searchParams);
        if (!parsed.success) {
          return json(
            { error: "Query Error", details: fromZodError(parsed.error).details },
            { status: 400 }
          );
        }
        parsedSearchParams = parsed.data;
      }

      let parsedHeaders: any = undefined;
      if (headersSchema) {
        const rawHeaders = Object.fromEntries(request.headers);
        const headers = headersSchema.safeParse(rawHeaders);
        if (!headers.success) {
          return json(
            { error: "Headers Error", details: fromZodError(headers.error).details },
            { status: 400 }
          );
        }
        parsedHeaders = headers.data;
      }

      const runnerId = request.headers.get(WORKER_HEADERS.RUNNER_ID) ?? undefined;
      // `|| undefined` so a blank header can't become a zero-match snapshot filter (→ false reject).
      const environmentId = request.headers.get(WORKER_HEADERS.ENVIRONMENT_ID) || undefined;
      const sandboxRunId = request.headers.get(WORKER_HEADERS.SANDBOX_RUN_ID) || undefined;
      const tokenArgs = await workerActionTokenHandlerArgs(
        workerActionToken,
        request,
        authenticationResult,
        parsedParams,
        { environmentId, sandboxRunId }
      );

      const result = await handler({
        params: parsedParams,
        searchParams: parsedSearchParams,
        authenticatedWorker: authenticationResult,
        request,
        headers: parsedHeaders,
        runnerId,
        ...tokenArgs,
      });
      return result;
    } catch (error) {
      console.error("Error in API route:", error);
      if (error instanceof Response) {
        return error;
      }

      const unroutable = unroutableIdResponse(error);
      if (unroutable) {
        logBoundaryError("Unroutable id", error, request.url);
        return unroutable;
      }

      logBoundaryError("Error in loader", error, request.url);

      return json({ error: "Internal Server Error" }, { status: 500 });
    }
  };
}

type WorkerActionRouteBuilderOptions<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
  TBodySchema extends AnyZodSchema | undefined = undefined,
> = {
  params?: TParamsSchema;
  searchParams?: TSearchParamsSchema;
  headers?: THeadersSchema;
  body?: TBodySchema;
  method?: "POST" | "PUT" | "DELETE" | "PATCH";
  bodyValidationErrorStatus?: 400 | 422 | ((error: z.ZodError) => 400 | 422);
  workerActionToken?: WorkerActionTokenRouteAction;
};

type WorkerActionHandlerFunction<
  TParamsSchema extends AnyZodSchema | undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
  TBodySchema extends AnyZodSchema | undefined = undefined,
> = (
  args: {
    params: TParamsSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
      ? z.infer<TParamsSchema>
      : undefined;
    searchParams: TSearchParamsSchema extends
      | z.ZodFirstPartySchemaTypes
      | z.ZodDiscriminatedUnion<any, any>
      ? z.infer<TSearchParamsSchema>
      : undefined;
    authenticatedWorker: AuthenticatedWorkerInstance;
    request: Request;
    headers: THeadersSchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
      ? z.infer<THeadersSchema>
      : undefined;
    body: TBodySchema extends z.ZodFirstPartySchemaTypes | z.ZodDiscriminatedUnion<any, any>
      ? z.infer<TBodySchema>
      : undefined;
    runnerId?: string;
  } & WorkerActionTokenHandlerArgs
) => Promise<Response>;

export function createActionWorkerApiRoute<
  TParamsSchema extends AnyZodSchema | undefined = undefined,
  TSearchParamsSchema extends AnyZodSchema | undefined = undefined,
  THeadersSchema extends AnyZodSchema | undefined = undefined,
  TBodySchema extends AnyZodSchema | undefined = undefined,
>(
  options: WorkerActionRouteBuilderOptions<
    TParamsSchema,
    TSearchParamsSchema,
    THeadersSchema,
    TBodySchema
  >,
  handler: WorkerActionHandlerFunction<
    TParamsSchema,
    TSearchParamsSchema,
    THeadersSchema,
    TBodySchema
  >
) {
  // Read the options once, when the route is created.
  const {
    params: paramsSchema,
    searchParams: searchParamsSchema,
    body: bodySchema,
    headers: headersSchema,
    method,
    bodyValidationErrorStatus,
    workerActionToken,
  } = options;

  return async function action({ request, params }: ActionFunctionArgs) {
    if (method) {
      if (request.method.toUpperCase() !== method) {
        return json({ error: "Method not allowed" }, { status: 405, headers: { Allow: method } });
      }
    }

    try {
      const service = new WorkerGroupTokenService();
      const authenticationResult = await service.authenticate(request);

      if (!authenticationResult) {
        return json({ error: "Invalid or missing worker token" }, { status: 401 });
      }

      let parsedParams: any = undefined;
      if (paramsSchema) {
        const parsed = paramsSchema.safeParse(params);
        if (!parsed.success) {
          return json(
            { error: "Params Error", details: fromZodError(parsed.error).details },
            { status: 400 }
          );
        }
        parsedParams = parsed.data;
      }

      let parsedSearchParams: any = undefined;
      if (searchParamsSchema) {
        const searchParams = Object.fromEntries(new URL(request.url).searchParams);
        const parsed = searchParamsSchema.safeParse(searchParams);
        if (!parsed.success) {
          return json(
            { error: "Query Error", details: fromZodError(parsed.error).details },
            { status: 400 }
          );
        }
        parsedSearchParams = parsed.data;
      }

      let parsedHeaders: any = undefined;
      if (headersSchema) {
        const rawHeaders = Object.fromEntries(request.headers);
        const headers = headersSchema.safeParse(rawHeaders);
        if (!headers.success) {
          return json(
            { error: "Headers Error", details: fromZodError(headers.error).details },
            { status: 400 }
          );
        }
        parsedHeaders = headers.data;
      }

      let parsedBody: any = undefined;
      if (bodySchema) {
        // A body that isn't JSON fails the schema below (400) instead of throwing (500).
        const body = await request
          .clone()
          .json()
          .catch(() => undefined);
        const parsed = safeParseBody(bodySchema, body);
        if (!parsed.success) {
          return json(
            { error: "Body Error", details: fromZodError(parsed.error).details },
            {
              status:
                typeof bodyValidationErrorStatus === "function"
                  ? bodyValidationErrorStatus(parsed.error)
                  : (bodyValidationErrorStatus ?? 400),
            }
          );
        }
        parsedBody = parsed.data;
      }

      const runnerId = request.headers.get(WORKER_HEADERS.RUNNER_ID) ?? undefined;
      // `|| undefined` so a blank header can't become a zero-match snapshot filter (→ false reject).
      const environmentId = request.headers.get(WORKER_HEADERS.ENVIRONMENT_ID) || undefined;
      const sandboxRunId = request.headers.get(WORKER_HEADERS.SANDBOX_RUN_ID) || undefined;
      const tokenArgs = await workerActionTokenHandlerArgs(
        workerActionToken,
        request,
        authenticationResult,
        parsedParams,
        { environmentId, sandboxRunId }
      );

      const result = await handler({
        params: parsedParams,
        searchParams: parsedSearchParams,
        authenticatedWorker: authenticationResult,
        request,
        body: parsedBody,
        headers: parsedHeaders,
        runnerId,
        ...tokenArgs,
      });
      return result;
    } catch (error) {
      if (error instanceof Response) {
        return error;
      }

      if (error instanceof EngineServiceValidationError) {
        return json({ error: error.message }, { status: error.status ?? 422 });
      }

      if (error instanceof ServiceValidationError) {
        return json({ error: error.message }, { status: error.status ?? 422 });
      }

      const unroutable = unroutableIdResponse(error);
      if (unroutable) {
        logBoundaryError("Unroutable id", error, request.url);
        return unroutable;
      }

      const refused = activeRunStoreUnavailableResponse(error, {
        url: sanitizeHttpUrl(request.url),
      });
      if (refused) return refused;

      logBoundaryError("Error in action", error, request.url);

      return json({ error: "Internal Server Error" }, { status: 500 });
    }
  };
}
