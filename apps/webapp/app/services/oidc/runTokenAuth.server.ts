import { trace } from "@opentelemetry/api";
import type { AuthenticatedEnvironment } from "@trigger.dev/core/v3/auth/environment";
import { buildJwtAbility, withActionAliases, type RbacAbility } from "@trigger.dev/rbac";
import { env } from "~/env.server";
import { findEnvironmentById } from "~/models/runtimeEnvironment.server";
import { DEV_WORKER_RESOURCE } from "~/services/devWorkerAuthorization.server";
import { internalRunSigningService } from "./instance.server";
import { DEV_RUN_TOKEN_ISSUER, devRunSigningKey } from "./runToken.server";
import { verifyRunToken, type RunTokenClaims } from "./runTokenVerify";

export type RunTokenAuthResult =
  | { ok: false; status: 401; error: string }
  | {
      ok: true;
      environment: AuthenticatedEnvironment;
      ability: RbacAbility;
      claims: RunTokenClaims;
    };

async function verifyRunTokenWithActiveKeys(token: string): Promise<RunTokenClaims | undefined> {
  // Internal keys only. Never accept the external JWKS here.
  return verifyRunToken(
    env.RUN_TOKEN_ISSUER_URL
      ? {
          token,
          issuer: env.RUN_TOKEN_ISSUER_URL,
          jwks: await internalRunSigningService.getPublicJwks(),
        }
      : { token, issuer: DEV_RUN_TOKEN_ISSUER, devSigningKey: devRunSigningKey() }
  );
}

/**
 * Verifies a run token locally against the cached internal keys, then loads its environment with
 * one lookup. Rejects archived environments and any org or project mismatch. Does not check that
 * the run is still executing. Tokens have an independent one-hour lifetime: root-key rotation
 * does not revoke them. There is no per-token emergency revocation.
 */
export async function resolveRunToken(
  token: string
): Promise<{ claims: RunTokenClaims; environment: AuthenticatedEnvironment } | undefined> {
  const claims = await verifyRunTokenWithActiveKeys(token);
  if (!claims) return undefined;

  const environment = await findEnvironmentById(claims.environment_id);
  if (
    !environment ||
    environment.archivedAt !== null ||
    (!env.RUN_TOKEN_ISSUER_URL && environment.type !== "DEVELOPMENT") ||
    environment.organizationId !== claims.org_id ||
    environment.projectId !== claims.project_id
  ) {
    return undefined;
  }

  if (environment.parentEnvironment) {
    environment.apiKey = environment.parentEnvironment.apiKey;
  }

  return { claims, environment };
}

export async function authenticateRunToken(token: string): Promise<RunTokenAuthResult> {
  const resolved = await resolveRunToken(token);
  if (!resolved) {
    return { ok: false, status: 401, error: "Invalid run token" };
  }
  const { claims, environment } = resolved;

  trace.getActiveSpan()?.setAttributes({
    "auth.run_token.run_id": claims.run_id,
    "auth.run_token.attempt": claims.attempt,
  });

  const ability = withActionAliases(buildJwtAbility(claims.scopes));

  return {
    ok: true,
    environment,
    ability: {
      can: (action, resource) =>
        (Array.isArray(resource) ? resource : [resource]).some(
          (target) => target.type !== DEV_WORKER_RESOURCE.type && ability.can(action, target)
        ),
      canSuper: () => false,
    },
    claims,
  };
}
