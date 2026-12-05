import { createHash } from "node:crypto";
import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import {
  ENVIRONMENT_API_KEY_V2_RANDOM_LENGTH,
  generateChecksummedKey,
} from "@trigger.dev/core/v3/apiKeys";
import { customAlphabet } from "nanoid";
import { apiKeyPrefix } from "./apiKeyPrefix";

const apiKeyId = customAlphabet(
  "1234567890abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
  24
);

export function hashApiKey(apiKey: string): string {
  return createHash("sha256").update(apiKey, "utf8").digest("hex");
}

/**
 * v2 keys carry a checksum (see @trigger.dev/core/v3/apiKeys); off until registered with GitHub.
 * Declared in env.server; read from process.env here so this util stays importable without the
 * full server env (unit tests import it).
 */
export function isApiKeyFormatV2Enabled() {
  return process.env.API_KEY_FORMAT_V2 === "1";
}

function generatedApiKey(prefix: string) {
  const apiKey = isApiKeyFormatV2Enabled()
    ? generateChecksummedKey(prefix, ENVIRONMENT_API_KEY_V2_RANDOM_LENGTH)
    : `${prefix}${apiKeyId()}`;
  return {
    apiKey,
    keyHash: hashApiKey(apiKey),
    // For a v2 key these are checksum characters; still unique enough to tell keys apart.
    lastFour: apiKey.slice(-4),
  };
}

export function generateRootApiKey(environmentType: RuntimeEnvironmentType) {
  // Root keys intentionally use the same 24-character entropy as additional keys.
  return generatedApiKey(apiKeyPrefix(environmentType));
}

export function generateAdditionalApiKey(environmentType: RuntimeEnvironmentType) {
  return generatedApiKey(`${apiKeyPrefix(environmentType)}sk_`);
}

export function obfuscateApiKey(
  environmentType: RuntimeEnvironmentType,
  lastFour: string,
  kind: "root" | "additional" = "root"
): string {
  const discriminator = kind === "additional" ? "sk_" : "";
  return `${apiKeyPrefix(environmentType)}${discriminator}••••••••${lastFour}`;
}
