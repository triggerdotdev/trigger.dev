import { JWT_AUDIENCE, JWT_ISSUER, type GenerateJWTOptions } from "@trigger.dev/core/v3/jwt";
import { PUBLIC_JWT_SIGNING_ALGORITHM } from "@trigger.dev/rbac";
import { exportJWK, generateKeyPair, importJWK, SignJWT, type KeyLike } from "jose";
import { LRUCache } from "lru-cache";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { $replica, prisma } from "~/db.server";
import { environmentEncryption } from "~/services/environmentEncryption/instance.server";
import { logger } from "~/services/logger.server";
import { FEATURE_FLAG, FeatureFlagCatalog } from "~/v3/featureFlags";
import { globalFlagsRegistry } from "~/v3/globalFlagsRegistry.server";

const KID_BYTES = 8;
const CALLBACK_SECRET_BYTES = 32;
const CACHE_ENTRIES = 30_000;
const SECRETS_PURPOSE = "server-signing-keys";

const SecretsSchema = z.object({
  kid: z.string().min(1),
  privateJwk: z.record(z.string(), z.unknown()),
  callbackSecret: z.string().min(1),
});

/**
 * An environment's server-held signing keys: an ES256 key pair for public JWTs and a secret for
 * waitpoint callback URLs. They don't change when the root API key rotates.
 */
export type ServerSigningKeys = { kid: string; privateKey: KeyLike; callbackSecret: string };

/** An environment whose keys sign for it: a branch's parent, or itself. */
export type SigningEnvironment = {
  id: string;
  projectId: string;
  parentEnvironmentId?: string | null;
  parentEnvironment?: { id: string } | null;
};

function signingEnvironmentId(environment: SigningEnvironment): string {
  return environment.parentEnvironment?.id ?? environment.parentEnvironmentId ?? environment.id;
}

/** Whether new public JWTs and waitpoint callback URLs are signed without root API keys. */
export function signWithoutRootKeys(organizationFlags: unknown): boolean {
  const flag = FEATURE_FLAG.signWithoutRootKeys;
  const orgValue =
    typeof organizationFlags === "object" && organizationFlags !== null
      ? (organizationFlags as Record<string, unknown>)[flag]
      : undefined;
  const parsed = FeatureFlagCatalog[flag].safeParse(orgValue);
  return parsed.success ? parsed.data : (globalFlagsRegistry.current()?.[flag] ?? false);
}

export async function signWithServerKey(
  environment: SigningEnvironment,
  options: Omit<GenerateJWTOptions, "secretKey">
): Promise<string> {
  await dropIfReplaced(environment);
  const { kid, privateKey } = await serverSigningKeys(environment);
  const jwt = new SignJWT(options.payload)
    .setIssuer(JWT_ISSUER)
    .setAudience(options.audience ?? JWT_AUDIENCE)
    .setProtectedHeader({ alg: PUBLIC_JWT_SIGNING_ALGORITHM, kid })
    .setExpirationTime(options.expirationTime ?? "15m");
  if (!options.omitIssuedAt) jwt.setIssuedAt();
  return jwt.sign(privateKey);
}

// Keys only change when they are revoked. Signing also checks for that every
// REPLACED_CHECK_INTERVAL_MS; this bounds how long callbacks are verified with stale keys.
const KEYS_TTL_MS = 5 * 60_000;
const cache = new LRUCache<string, Promise<ServerSigningKeys>>({
  max: CACHE_ENTRIES,
  ttl: KEYS_TTL_MS,
});

// How often signing checks, per environment and process, that its cached keys weren't replaced.
const REPLACED_CHECK_INTERVAL_MS = 30_000;
const lastReplacedCheck = new LRUCache<string, number>({ max: CACHE_ENTRIES });

/**
 * Drops an environment's cached keys if they were replaced, so a revocation in another process
 * stops this one signing with the old key within the check interval. Reads only the public key's
 * `kid` from a replica: no decryption unless it changed.
 */
async function dropIfReplaced(environment: SigningEnvironment): Promise<void> {
  const environmentId = signingEnvironmentId(environment);
  const cached = cache.get(environmentId);
  if (!cached) return;
  const now = Date.now();
  if (now - (lastReplacedCheck.get(environmentId) ?? 0) < REPLACED_CHECK_INTERVAL_MS) return;
  lastReplacedCheck.set(environmentId, now);

  let row;
  try {
    row = await $replica.runtimeEnvironment.findFirst({
      where: { id: environmentId },
      select: { publicJwtVerificationKey: true },
    });
  } catch (error) {
    // The cached key keeps signing; a revocation is only noticed one interval later.
    logger.warn("Couldn't check whether server signing keys were revoked", {
      environmentId,
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  const storedKid = (row?.publicJwtVerificationKey as { kid?: unknown } | null)?.kid;
  const keys = await cached.catch(() => undefined);
  // Only when the replica has a different key: no key yet means it hasn't caught up.
  if (typeof storedKid === "string" && keys && storedKid !== keys.kid) {
    cache.delete(environmentId);
  }
}

/** The environment's keys, created on first use. */
export function serverSigningKeys(environment: SigningEnvironment): Promise<ServerSigningKeys> {
  return cachedKeys(environment, (environmentId) =>
    loadOrCreate(environmentId, environment.projectId)
  );
}

/** The environment's keys if it has any, read from a replica; never creates them. For verifying. */
export async function existingServerSigningKeys(
  environment: SigningEnvironment
): Promise<ServerSigningKeys | undefined> {
  try {
    return await cachedKeys(environment, async (environmentId) => {
      const row = await $replica.runtimeEnvironment.findFirst({
        where: { id: environmentId },
        select: { serverSigningSecrets: true },
      });
      if (!row?.serverSigningSecrets) throw new NoKeysYet();
      return open(row.serverSigningSecrets, environmentId, environment.projectId);
    });
  } catch (error) {
    if (error instanceof NoKeysYet) return undefined;
    throw error;
  }
}

class NoKeysYet extends Error {}

function cachedKeys(
  environment: SigningEnvironment,
  load: (environmentId: string) => Promise<ServerSigningKeys>
): Promise<ServerSigningKeys> {
  const environmentId = signingEnvironmentId(environment);
  let keys = cache.get(environmentId);
  if (!keys) {
    keys = load(environmentId);
    // A failure, or no keys yet, isn't kept, so the next request reads again.
    keys.catch(() => cache.delete(environmentId));
    cache.set(environmentId, keys);
  }
  return keys;
}

async function loadOrCreate(environmentId: string, projectId: string): Promise<ServerSigningKeys> {
  // The primary, so keys are never created twice because the replica lags.
  const row = await prisma.runtimeEnvironment.findFirst({
    where: { id: environmentId },
    select: { serverSigningSecrets: true },
  });
  if (row?.serverSigningSecrets) return open(row.serverSigningSecrets, environmentId, projectId);

  await createServerSigningKeys(environmentId, projectId);
  const winner = await prisma.runtimeEnvironment.findFirstOrThrow({
    where: { id: environmentId },
    select: { serverSigningSecrets: true },
  });
  return open(winner.serverSigningSecrets, environmentId, projectId);
}

/**
 * Creates keys for an environment that has none, and returns whether it did. Pass the environment
 * itself, not a branch: branches sign with their parent's keys.
 */
export async function createServerSigningKeys(
  environmentId: string,
  projectId: string
): Promise<boolean> {
  const { secrets, publicJwk } = await newKeyPair(
    randomBytes(CALLBACK_SECRET_BYTES).toString("hex")
  );
  const sealed = await seal(secrets, environmentId, projectId);
  // Only fills empty columns, so concurrent creators agree on one set of keys.
  const created = await prisma.$executeRaw`
    UPDATE "RuntimeEnvironment"
    SET "serverSigningSecrets" = ${sealed}::jsonb,
        "publicJwtVerificationKey" = ${publicJwk}::jsonb
    WHERE "id" = ${environmentId} AND "serverSigningSecrets" IS NULL
  `;
  return created > 0;
}

/**
 * Replaces the environment's public JWT key pair, so every public JWT it signed stops verifying at
 * once. Keeps the callback secret: waitpoint callback URLs already handed out keep working. Returns
 * false when the environment has no keys yet, so there was nothing to revoke.
 */
export async function rotatePublicJwtKey(environment: SigningEnvironment): Promise<boolean> {
  const environmentId = signingEnvironmentId(environment);
  const row = await prisma.runtimeEnvironment.findFirst({
    where: { id: environmentId },
    select: { serverSigningSecrets: true },
  });
  if (!row?.serverSigningSecrets) return false;

  const current = await open(row.serverSigningSecrets, environmentId, environment.projectId);
  const { secrets, publicJwk } = await newKeyPair(current.callbackSecret);
  const sealed = await seal(secrets, environmentId, environment.projectId);
  // Only replaces the keys it read, so a concurrent rotation isn't lost.
  const replaced = await prisma.$executeRaw`
    UPDATE "RuntimeEnvironment"
    SET "serverSigningSecrets" = ${sealed}::jsonb,
        "publicJwtVerificationKey" = ${publicJwk}::jsonb
    WHERE "id" = ${environmentId}
      AND "serverSigningSecrets" = ${row.serverSigningSecrets as object}::jsonb
  `;
  // Other processes pick up the new keys within the cache TTL; this one does at once.
  cache.delete(environmentId);
  return replaced > 0;
}

async function newKeyPair(callbackSecret: string) {
  const { privateKey, publicKey } = await generateKeyPair(PUBLIC_JWT_SIGNING_ALGORITHM, {
    extractable: true,
  });
  const kid = randomBytes(KID_BYTES).toString("hex");
  return {
    secrets: { kid, privateJwk: await exportJWK(privateKey), callbackSecret },
    publicJwk: { ...(await exportJWK(publicKey)), kid, alg: PUBLIC_JWT_SIGNING_ALGORITHM },
  };
}

async function seal(secrets: object, environmentId: string, projectId: string) {
  const encryption = environmentEncryption();
  const prepared = await encryption.prepareWrite({ projectId, environmentId });
  if (!prepared.keyId)
    throw new Error("Environment encryption is required for server signing keys");
  return encryption.encrypt(prepared, context(environmentId), JSON.stringify(secrets));
}

async function open(
  stored: unknown,
  environmentId: string,
  projectId: string
): Promise<ServerSigningKeys> {
  const [plaintext] = await environmentEncryption().decryptMany([
    { projectId, context: context(environmentId), value: stored },
  ]);
  const secrets = SecretsSchema.parse(JSON.parse(plaintext!));
  return {
    kid: secrets.kid,
    privateKey: (await importJWK(secrets.privateJwk, PUBLIC_JWT_SIGNING_ALGORITHM)) as KeyLike,
    callbackSecret: secrets.callbackSecret,
  };
}

function context(environmentId: string) {
  return { environmentId, purpose: SECRETS_PURPOSE, objectId: environmentId } as const;
}
