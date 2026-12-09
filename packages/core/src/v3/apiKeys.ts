import { customAlphabet } from "nanoid";

export const DEV_WORKER_SESSION_PRESET = "DEV_WORKER_SESSION";

const ADDITIONAL_API_KEY_PATTERN =
  /^tr_(dev|stg|prod|preview)_sk_(?:[0-9a-zA-Z]{24}|[0-9a-zA-Z]{30})$/;

/**
 * Returns whether a key has the additional environment API key format (v1 or v2).
 *
 * This is only a routing hint. It must never be used as a security boundary;
 * servers authenticate additional keys by resolving their stored hash.
 */
export function isAdditionalApiKey(key: string): boolean {
  return ADDITIONAL_API_KEY_PATTERN.test(key);
}

/**
 * v2 keys keep every v1 prefix (old CLIs read them) and differ from v1 only by body length:
 * environment keys are `tr_{env}_[sk_]` + 24 random + 6 checksum (v1: 20 or 24),
 * PATs and OATs are `tr_{pat|oat}_` + 36 random + 6 checksum (v1: 40).
 *
 * The checksum is CRC32 (IEEE) of every character before it, prefix included, in base62.
 * It lets secret scanners (and our own auth) tell a real key from a typo or a lookalike
 * without a database lookup. It is detection, not authentication: anyone can compute it.
 */
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const CHECKSUM_LENGTH = 6;
export const ENVIRONMENT_API_KEY_V2_RANDOM_LENGTH = 24;
export const ACCESS_TOKEN_V2_RANDOM_LENGTH = 36;

const V2_ENVIRONMENT_KEY_PATTERN = /^tr_(?:dev|stg|prod|preview)_(?:sk_)?[0-9A-Za-z]{30}$/;
const V2_ACCESS_TOKEN_PATTERN = /^tr_(?:pat|oat)_[0-9A-Za-z]{42}$/;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

// Keys are ASCII, so one char is one byte.
function crc32(value: string): number {
  let crc = 0xffffffff;
  for (let i = 0; i < value.length; i++) {
    crc = CRC32_TABLE[(crc ^ value.charCodeAt(i)) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** The 6 character base62 checksum of everything in a v2 key before the checksum. */
export function apiKeyChecksum(payload: string): string {
  let n = crc32(payload);
  let out = "";
  do {
    out = BASE62[n % 62] + out;
    n = Math.floor(n / 62);
  } while (n > 0);
  return out.padStart(CHECKSUM_LENGTH, "0");
}

const randomBodies = new Map<number, () => string>();

/** Generates a v2 key: `prefix` + `randomLength` base62 characters + checksum. */
export function generateChecksummedKey(prefix: string, randomLength: number): string {
  let random = randomBodies.get(randomLength);
  if (!random) {
    random = customAlphabet(BASE62, randomLength);
    randomBodies.set(randomLength, random);
  }
  const payload = `${prefix}${random()}`;
  return `${payload}${apiKeyChecksum(payload)}`;
}

/** Whether a token has a v2 length and prefix, whatever its checksum. */
function looksLikeV2Key(token: string): boolean {
  return V2_ENVIRONMENT_KEY_PATTERN.test(token) || V2_ACCESS_TOKEN_PATTERN.test(token);
}

/** Whether a token is a v2 key with a correct checksum. */
export function isChecksummedApiKey(token: string): boolean {
  if (!looksLikeV2Key(token)) return false;
  const split = token.length - CHECKSUM_LENGTH;
  return apiKeyChecksum(token.slice(0, split)) === token.slice(split);
}

/**
 * True when a token has a v2 shape but a wrong checksum: it can't be a key we issued, so
 * auth refuses it without a database lookup. False for v1 keys and anything else.
 */
export function hasInvalidApiKeyChecksum(token: string): boolean {
  return looksLikeV2Key(token) && !isChecksummedApiKey(token);
}
