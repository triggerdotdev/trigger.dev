import { generateJWT, type GenerateJWTOptions } from "@trigger.dev/core/v3/jwt";
import { PUBLIC_JWT_SIGNING_ALGORITHM, resolveJwtSigningKey } from "@trigger.dev/rbac";
import { decodeProtectedHeader } from "jose";
import { env } from "~/env.server";
import { json } from "@remix-run/server-runtime";
import { recordRootKeyDependency } from "~/services/rootKeyUsage.server";
import { logger } from "~/services/logger.server";
import {
  serverSigningKeys,
  signWithoutRootKeys,
  signWithServerKey,
} from "~/services/serverSigningKeys.server";

/** The environment a public JWT is minted for. A branch's tokens are signed by its parent. */
export type PublicJwtEnvironment = {
  id: string;
  projectId: string;
  organizationId: string;
  apiKey: string | null;
  organization?: { featureFlags: unknown };
  parentEnvironmentId?: string | null;
  parentEnvironment?: { id: string; apiKey: string | null } | null;
};

/**
 * Who a public JWT is minted for: the authentication of the request, or the dashboard. Absent
 * means a root API key caller.
 */
export type PublicJwtCaller = {
  type?: string;
  credentialKind?: string;
  // For a public JWT caller: whether a root key signed it.
  rootKeySigned?: boolean;
};

export const DASHBOARD_CALLER: PublicJwtCaller = { type: "DASHBOARD" };
/** A token that names its scoped `sk_` key, or carries no scopes, needs no root key behind it. */
export const SCOPED_API_KEY_CALLER: PublicJwtCaller = { credentialKind: "additional_api_key" };

/** The caller a token was minted for, as far as its signature tells: server-signed or not. */
export function callerOfToken(token: string): PublicJwtCaller {
  try {
    const { alg } = decodeProtectedHeader(token);
    return alg === PUBLIC_JWT_SIGNING_ALGORITHM ? SCOPED_API_KEY_CALLER : {};
  } catch {
    return {};
  }
}

/**
 * Whether a token minted for this caller must be signed with the root key. Rotating a root key ends
 * the tokens it minted, including ones minted with tokens it signed, so those keep root signing.
 */
function isRootKeyCaller(caller: PublicJwtCaller | undefined): boolean {
  if (!caller) return true;
  if (caller.type === "PAT" || caller.type === "OAT" || caller.type === "DASHBOARD") return false;
  if (caller.type === "PUBLIC_JWT" || caller.credentialKind === "public_jwt") {
    return caller.rootKeySigned !== false;
  }
  return caller.credentialKind !== "additional_api_key" && caller.credentialKind !== "run_token";
}

type SignOptions = Omit<GenerateJWTOptions, "secretKey">;

/**
 * Environments without a root always use the server key. Otherwise, root key callers keep
 * root signing and the `signWithoutRootKeys` flag controls signing for other callers.
 */
export async function signPublicJwt(
  environment: PublicJwtEnvironment,
  options: SignOptions,
  caller: PublicJwtCaller | undefined
): Promise<string> {
  const rootKey = resolveJwtSigningKey(environment);
  if (rootKey !== null && (isRootKeyCaller(caller) || !serverSigningEnabled(environment))) {
    const token = await generateJWT({ ...options, secretKey: rootKey });
    recordRootKeyDependency(environment, "jwt_signed");
    return token;
  }
  return signWithServerKey(environment, options);
}

/**
 * Loads the environment's server keys before a request creates anything, when its response will be
 * signed with them. A failure answers 503 before the write, so the caller can retry, instead of a
 * 500 after a run or waitpoint was created without the caller learning its id.
 */
export async function ensureServerSigningKeys(
  environment: PublicJwtEnvironment,
  caller: PublicJwtCaller | undefined,
  { callbackUrl = false }: { callbackUrl?: boolean } = {}
): Promise<void> {
  if (resolveJwtSigningKey(environment) !== null) {
    if (!serverSigningEnabled(environment)) return;
    if (!callbackUrl && isRootKeyCaller(caller)) return;
  }
  try {
    await serverSigningKeys(environment);
  } catch (error) {
    logger.warn("Server signing keys unavailable", {
      environmentId: environment.id,
      error: error instanceof Error ? error.message : String(error),
    });
    throw json(
      { error: "Signing keys are temporarily unavailable. Retry the request." },
      { status: 503 }
    );
  }
}

export function serverSigningEnabled(environment: {
  organization?: { featureFlags: unknown };
}): boolean {
  return (
    env.ENVIRONMENT_ENCRYPTION_ENABLED &&
    // oxlint-disable-next-line trigger-flags/no-raw-org-flags -- stored-only key: environments need their signing keys backfilled first.
    signWithoutRootKeys(environment.organization?.featureFlags)
  );
}
