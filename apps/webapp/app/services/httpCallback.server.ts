import { parseWaitpointId, WaitpointId } from "@trigger.dev/core/v3/isomorphic";
import nodeCrypto from "node:crypto";
import { recordRootKeyDependency } from "~/services/rootKeyUsage.server";
import { env } from "~/env.server";
import { generateScopedHttpCallbackHash } from "./httpCallbackHash.server";
import { serverSigningEnabled } from "./publicJwtSigning.server";
import {
  existingServerSigningKeys,
  serverSigningKeys,
  type SigningEnvironment,
} from "./serverSigningKeys.server";

type CallbackEnvironment = SigningEnvironment & {
  organizationId: string;
  organization?: { featureFlags: unknown };
  parentEnvironment?: { apiKey: string | null } | null;
};

/**
 * Use the callback secret when server signing is enabled or the environment has no root.
 * A branch can still have a legacy key after its parent loses its root.
 */
export async function httpCallbackKey(
  environment: CallbackEnvironment,
  rootApiKey: string | null
): Promise<string> {
  if (
    rootApiKey !== null &&
    environment.parentEnvironment?.apiKey !== null &&
    !serverSigningEnabled(environment)
  ) {
    recordRootKeyDependency(environment, "callback_signed");
    return rootApiKey;
  }
  return (await serverSigningKeys(environment)).callbackSecret;
}

/**
 * The environment's callback secret, if it has one, for verifying callback URLs. Throws
 * `EnvironmentKeyUnavailableError` when it can't be decrypted, so callers can answer a retryable
 * error instead of rejecting a valid URL.
 */
export async function serverHttpCallbackKey(
  environment: SigningEnvironment
): Promise<string | undefined> {
  return (await existingServerSigningKeys(environment))?.callbackSecret;
}

export function generateHttpCallbackUrl(
  waitpointId: string,
  apiKey: string,
  scope?: { environmentId: string }
) {
  const parsed = scope ? parseWaitpointId(waitpointId) : undefined;
  const hash =
    scope &&
    parsed &&
    parsed.format !== "legacy" &&
    (parsed.type === "DATETIME" || parsed.type === "MANUAL")
      ? generateScopedHttpCallbackHash({ waitpointId, environmentId: scope.environmentId }, apiKey)
      : generateHttpCallbackHash(waitpointId, apiKey);

  return `${env.API_ORIGIN ?? env.APP_ORIGIN}/api/v1/waitpoints/tokens/${WaitpointId.toFriendlyId(
    waitpointId
  )}/callback/${hash}`;
}

function generateHttpCallbackHash(waitpointId: string, apiKey: string) {
  const hmac = nodeCrypto.createHmac("sha256", apiKey);
  hmac.update(waitpointId);
  return hmac.digest("hex");
}

export function verifyHttpCallbackHash(waitpointId: string, hash: string, apiKey: string | null) {
  if (apiKey === null) return false;
  const expectedHash = generateHttpCallbackHash(waitpointId, apiKey);
  // Hex decoding stops at the first non-hex pair, so equal-length strings can decode to different byte lengths.
  const given = Buffer.from(hash, "hex");
  const expected = Buffer.from(expectedHash, "hex");

  return (
    hash.length === expectedHash.length &&
    given.length === expected.length &&
    nodeCrypto.timingSafeEqual(given, expected)
  );
}
