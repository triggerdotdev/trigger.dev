import {
  extractJWTHeader,
  importES256PublicKey,
  validateES256JWT,
  validateJWT,
  type ValidationResult,
} from "@trigger.dev/core/v3/jwt";
import type { PrismaClient } from "@trigger.dev/database";
import { createHash } from "node:crypto";

// Reads only, so a replica client without `$transaction` will do.
type Reader = Pick<PrismaClient, "runtimeEnvironment" | "revokedApiKey">;

export const PUBLIC_JWT_SIGNING_ALGORITHM = "ES256";

/** The environment whose keys sign an environment's public JWTs: a branch's parent, or itself. */
export type PublicJwtSigningEnvironment = {
  id: string;
  apiKey: string | null;
  // Undefined when the caller didn't load the column; it is then read here.
  publicJwtVerificationKey?: unknown;
};

export type PublicJwtSigner = {
  environmentId: string;
  // Root key attribution, only for tokens signed with a root key.
  last4: string | null;
  hash?: () => string;
};

const NO_MATCHING_KEY: ValidationResult = {
  ok: false,
  error: "No signing key matches",
  code: "ERR_JWKS_NO_MATCHING_KEY",
};

export type PublicJwtVerification = {
  result: ValidationResult;
  signer: PublicJwtSigner;
  // Rotated root keys were consulted, because the current one didn't verify.
  rotated: boolean;
};

/**
 * Verifies a public JWT's signature. A token whose `kid` names the environment's signing key is
 * checked against its public key; any other token against the root API key and then the rotated
 * root keys still in their grace period. Quarantined keys are skipped: a quarantined key is known
 * to be leaked, so what it signed proves nothing.
 */
export async function verifyPublicJwt(
  token: string,
  signing: PublicJwtSigningEnvironment,
  replica: Reader
): Promise<PublicJwtVerification> {
  const { alg, kid } = extractJWTHeader(token);
  if (alg === PUBLIC_JWT_SIGNING_ALGORITHM && kid !== undefined) {
    const stored =
      signing.publicJwtVerificationKey !== undefined
        ? signing.publicJwtVerificationKey
        : await readVerificationKey(replica, signing.id);
    const jwk = matchingJwk(stored, kid);
    const signer = { environmentId: signing.id, last4: null };
    if (!jwk) return { result: NO_MATCHING_KEY, signer, rotated: false };
    return {
      result: await validateES256JWT(token, await importedKey(jwk)),
      signer,
      rotated: false,
    };
  }

  if (signing.apiKey === null) {
    return {
      result: NO_MATCHING_KEY,
      signer: { environmentId: signing.id, last4: null },
      rotated: false,
    };
  }

  const rootKeySigner = (apiKey: string): PublicJwtSigner => ({
    environmentId: signing.id,
    last4: apiKey.slice(-4),
    hash: () => createHash("sha256").update(apiKey, "utf8").digest("hex"),
  });

  const result = await validateJWT(token, signing.apiKey);
  // An expired or malformed token fails for a reason no other key can fix.
  if (result.ok || result.code !== "ERR_JWS_SIGNATURE_VERIFICATION_FAILED") {
    return { result, signer: rootKeySigner(signing.apiKey), rotated: false };
  }

  const revoked = await replica.revokedApiKey.findMany({
    where: { runtimeEnvironmentId: signing.id, expiresAt: { gt: new Date() }, quarantinedAt: null },
    select: { apiKey: true },
  });
  for (const { apiKey } of revoked) {
    const retried = await validateJWT(token, apiKey);
    if (retried.ok) return { result: retried, signer: rootKeySigner(apiKey), rotated: true };
  }
  return { result, signer: rootKeySigner(signing.apiKey), rotated: revoked.length > 0 };
}

async function readVerificationKey(db: Reader, environmentId: string): Promise<unknown> {
  const row = await db.runtimeEnvironment.findFirst({
    where: { id: environmentId },
    select: { publicJwtVerificationKey: true },
  });
  return row?.publicJwtVerificationKey ?? null;
}

function matchingJwk(stored: unknown, kid: string): Record<string, unknown> | undefined {
  if (!stored || typeof stored !== "object") return;
  const jwk = stored as Record<string, unknown>;
  return jwk.kid === kid && jwk.kty === "EC" && jwk.crv === "P-256" ? jwk : undefined;
}

// Imported public keys by `kid`. A key is never reused under another `kid`, so entries can't go stale.
const MAX_IMPORTED_KEYS = 10_000;
const importedKeys = new Map<string, Promise<unknown>>();

function importedKey(jwk: Record<string, unknown>): Promise<unknown> {
  const kid = jwk.kid as string;
  let key = importedKeys.get(kid);
  if (!key) {
    if (importedKeys.size >= MAX_IMPORTED_KEYS) importedKeys.clear();
    key = importES256PublicKey(jwk);
    key.catch(() => importedKeys.delete(kid));
    importedKeys.set(kid, key);
  }
  return key;
}
