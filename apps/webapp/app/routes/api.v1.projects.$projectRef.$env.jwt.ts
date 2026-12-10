import { type ActionFunctionArgs, json } from "@remix-run/node";
import {
  buildJwtAbility,
  CAPLESS_USER_ACTOR_SCOPES,
  isUserActorToken,
  scopesWithinAbility,
  verifyUserActorToken,
  type UserActorClaims,
} from "@trigger.dev/rbac";
import { z } from "zod";
import {
  authenticatedEnvironmentForAuthentication,
  authenticateRequest,
  branchNameFromRequest,
  type AuthenticationResult,
} from "~/services/apiAuth.server";
import { signPublicJwt } from "~/services/publicJwtSigning.server";
import { env as appEnv } from "~/env.server";
import {
  assertSourcePatActive,
  personalAccessTokenUnauthorizedResponse,
} from "~/services/personalAccessToken.server";
import { validateJwtExpiration } from "~/services/jwtExpiration.server";
import { logger } from "~/services/logger.server";
import { authorizePatEnvironmentAccess } from "~/services/environmentVariableApiAccess.server";
import { signPublicJwtActor } from "~/services/publicJwtActor.server";
import {
  isDashboardAgentUserActor,
  readScopeType,
  userActorReadableScopes,
} from "~/services/userActorEnvironment.server";
import {
  publicTokenSecret,
  publicTokenSubject,
  sourceOrganizationAccessTokens,
  sourcePersonalAccessTokens,
} from "~/services/publicTokenSubject.server";

const ParamsSchema = z.object({
  projectRef: z.string(),
  env: z.enum(["dev", "staging", "prod", "preview"]),
});

const RequestBodySchema = z.object({
  claims: z
    .object({
      scopes: z.array(z.string()).default([]),
    })
    .optional(),
  expirationTime: z.union([z.number(), z.string()]).optional(),
});

export async function action({ request, params }: ActionFunctionArgs) {
  try {
    const bearer = request.headers
      .get("Authorization")
      ?.replace(/^Bearer /, "")
      .trim();
    const isUat = !!bearer && isUserActorToken(bearer);

    // A delegated user-actor token authenticates as its user, like a PAT. We
    // resolve it here (not through authenticateRequest) so the exchange stays
    // scoped to this route — UATs deliberately aren't accepted on every
    // PAT route. `uatCap` (the token's optional scope cap) ceilings the
    // minted env JWT below.
    let uatCap: string[] | undefined;
    let userActorId: string | undefined;
    let userActor: UserActorClaims | undefined;
    let authenticationResult: AuthenticationResult | undefined;
    if (isUat) {
      const claims = await verifyUserActorToken(appEnv.SESSION_SECRET, bearer!);
      if (!claims) {
        return json({ error: "Invalid or Missing Access Token" }, { status: 401 });
      }
      // A token minted from a PAT dies with it — the PAT must still be live.
      if (!(await assertSourcePatActive(claims))) {
        return json({ error: "Invalid or Missing Access Token" }, { status: 401 });
      }
      uatCap = claims.cap;
      userActorId = claims.userId;
      userActor = claims;
      // The env lookup keys purely on the user, identical to a PAT.
      authenticationResult = {
        type: "personalAccessToken",
        result: { userId: claims.userId },
        userActor: claims,
      };
    } else {
      authenticationResult = await authenticateRequest(request, {
        personalAccessToken: true,
        organizationAccessToken: true,
        apiKey: false,
      });
    }

    if (!authenticationResult) {
      return personalAccessTokenUnauthorizedResponse(request);
    }

    const parsedParams = ParamsSchema.safeParse(params);

    if (!parsedParams.success) {
      return json({ error: "Invalid Params" }, { status: 400 });
    }

    const { projectRef, env } = parsedParams.data;
    const triggerBranch = branchNameFromRequest(request);

    // Org-scoped: an org-claim token mints for any environment of its organization, gated on live
    // membership; an environment-claim token still mints only for the one it names.
    const runtimeEnv = await authenticatedEnvironmentForAuthentication(
      authenticationResult,
      projectRef,
      env,
      triggerBranch,
      { organizationScoped: true }
    );

    // A bare "preview" resolves the family's parent, which is nobody's address — the branch is the
    // rest of it. An environment claim refuses the mismatch by itself; an org claim doesn't.
    if (userActor?.organizationId && runtimeEnv.type === "PREVIEW" && !runtimeEnv.branchName) {
      return json({ error: "Missing branch for the preview environment" }, { status: 400 });
    }

    // This mints a JWT signed with the environment's secret key. For a PAT
    // (a user), gate it on env-tier read:apiKeys so a restricted role can't
    // obtain deployed-environment credentials (and therefore can't deploy).
    const authorizeApiKeyRead = () =>
      authorizePatEnvironmentAccess({
        request,
        authType: authenticationResult.type,
        organizationId: runtimeEnv.organizationId,
        projectId: runtimeEnv.project.id,
        envType: runtimeEnv.type,
        resource: "apiKeys",
        action: "read",
      });
    const dashboardAgent = isDashboardAgentUserActor(userActor);
    if (!dashboardAgent) {
      const denied = await authorizeApiKeyRead();
      if (denied) return denied;
    }

    // A body that isn't JSON fails the schema check (4xx) instead of throwing (500).
    const parsedBody = RequestBodySchema.safeParse(await request.json().catch(() => undefined));

    if (!parsedBody.success) {
      return json(
        { error: "Invalid request body", issues: parsedBody.error.issues },
        { status: 400 }
      );
    }

    // The env JWT carries scopes only — downstream auth builds its ability
    // from them with no role context. So for a user-actor token we ceiling
    // the scopes here (a read-only agent token can't widen its grant through
    // the exchange) and stamp the user via `act` so the minted env JWT stays
    // attributable. A capless token's ceiling is read-only, never full access.
    // The ceiling is applied through the scope grammar, not literal membership:
    // `read:all` is a wildcard no literal request string equals, so a literal
    // filter against it would wrongly deny every read.
    const requestedScopes = parsedBody.data.claims?.scopes;
    let scopes: string[] | undefined;
    if (isUat) {
      const ceiling = uatCap && uatCap.length > 0 ? uatCap : CAPLESS_USER_ACTOR_SCOPES;
      const ability = buildJwtAbility(ceiling);
      const scopeGranted = (scope: string) => scopesWithinAbility([scope], ability).ok;
      scopes =
        requestedScopes && requestedScopes.length > 0
          ? requestedScopes.filter(scopeGranted)
          : ceiling;
    } else {
      scopes = requestedScopes;
    }

    if (dashboardAgent) {
      const readOnly =
        !!requestedScopes?.length && requestedScopes.every((scope) => readScopeType(scope));
      if (readOnly) {
        const readable = await userActorReadableScopes(
          request,
          runtimeEnv,
          scopes ?? [],
          userActor!
        );
        if (readable instanceof Response) return readable;
        scopes = readable;
      } else {
        const denied = await authorizeApiKeyRead();
        if (denied) return denied;
      }
    }

    // Attribution: stamp the acting user on the minted env JWT. A UAT carries
    // its user as `userActorId`; a PAT exchange resolves the user from the
    // authentication result. Either way downstream handlers read `act.sub`
    // (e.g. the errors API records who resolved/ignored an error). An org
    // access token has no user, so `act` is omitted.
    const actorUserId =
      userActorId ??
      (authenticationResult.type === "personalAccessToken"
        ? authenticationResult.result.userId
        : undefined);

    // The PAT this JWT derives from (a UAT's source PAT, or the PAT itself). Every use of the
    // JWT rechecks it, so revoking or expiring the PAT ends the JWT too.
    const sourcePatId = isUat
      ? userActor?.pat
      : authenticationResult.type === "personalAccessToken"
        ? authenticationResult.result.tokenId
        : undefined;

    // A JWT from an organization access token names that token instead, also checked on every use.
    const sourceOatId =
      authenticationResult.type === "organizationAccessToken"
        ? authenticationResult.result.tokenId
        : undefined;

    const nowSec = Math.floor(Date.now() / 1000);
    const expiry = validateJwtExpiration(parsedBody.data.expirationTime, nowSec);
    if (expiry.error !== undefined) {
      return json({ error: expiry.error }, { status: 400 });
    }

    // A JWT can't outlive the token it was exchanged from, whether a delegated token or a PAT.
    const sourceExpiresAt = isUat
      ? userActor?.expiresAt
      : authenticationResult.type === "personalAccessToken" &&
          authenticationResult.result.validUntil
        ? Math.floor(authenticationResult.result.validUntil.getTime() / 1000)
        : undefined;
    const expirationTime =
      sourceExpiresAt !== undefined
        ? Math.min(expiry.expirationTime, sourceExpiresAt)
        : expiry.expirationTime;

    const act = actorUserId
      ? {
          sub: actorUserId,
          client: userActor?.client ?? "personal-access-token",
          // Sealed, so the PAT's id never appears in the token.
          ...(sourcePatId ? { pat: sourcePersonalAccessTokens.encode(sourcePatId) } : {}),
        }
      : undefined;

    const claims = {
      sub: publicTokenSubject(runtimeEnv.id),
      pub: true,
      ...(scopes ? { scopes } : {}),
      ...(act
        ? {
            act: {
              ...act,
              // Proves the server minted this token for this user: it covers the user and every
              // claim the server reads, and the root key can't make it.
              sig: signPublicJwtActor(publicTokenSecret(), act, {
                environmentId: runtimeEnv.id,
                expiresAt: expirationTime,
                scopes,
              }),
            },
          }
        : sourceOatId
          ? { act: { oat: sourceOrganizationAccessTokens.encode(sourceOatId) } }
          : {}),
    };

    // Exchanged from a PAT, UAT or organization access token, which the token names and ends with.
    const jwt = await signPublicJwt(
      runtimeEnv,
      {
        payload: claims,
        expirationTime,
      },
      { type: "PAT" }
    );

    return json({ token: jwt, environmentId: runtimeEnv.id });
  } catch (error) {
    if (error instanceof Response) throw error;
    logger.error("Failed to generate env JWT", { error, projectRef: params.projectRef });
    return json({ error: "Internal Server Error" }, { status: 500 });
  }
}
