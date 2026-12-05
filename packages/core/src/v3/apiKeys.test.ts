import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ACCESS_TOKEN_V2_RANDOM_LENGTH,
  ENVIRONMENT_API_KEY_V2_RANDOM_LENGTH,
  apiKeyChecksum,
  generateChecksummedKey,
  hasInvalidApiKeyChecksum,
  isAdditionalApiKey,
  isChecksummedApiKey,
} from "./apiKeys.js";

const vectors = JSON.parse(readFileSync(join(__dirname, "apiKeys.vectors.json"), "utf8")) as {
  valid: { payload: string; checksum: string }[];
  invalidChecksum: { payload: string; checksum: string; why: string }[];
  v1: { key: string; why: string }[];
};

describe("isAdditionalApiKey", () => {
  it.each(["dev", "stg", "prod", "preview"])("recognizes %s additional keys", (environment) => {
    expect(isAdditionalApiKey(`tr_${environment}_sk_0123456789abcdefghijklmn`)).toBe(true);
  });

  it("recognizes v2 additional keys", () => {
    const key = generateChecksummedKey("tr_prod_sk_", ENVIRONMENT_API_KEY_V2_RANDOM_LENGTH);
    expect(isAdditionalApiKey(key)).toBe(true);
    expect(isAdditionalApiKey(generateChecksummedKey("tr_prod_", 24))).toBe(false);
  });

  it.each([
    "tr_prod_0123456789abcdefghijklmn",
    "tr_prod_sk_too-short",
    "tr_prod_sk_0123456789abcdefghijklmn_extra",
    "tr_test_sk_0123456789abcdefghijklmn",
    "tr_prod_sk_0123456789abcdefghijkl_",
  ])("rejects %s", (key) => {
    expect(isAdditionalApiKey(key)).toBe(false);
  });
});

describe("v2 key checksum vectors", () => {
  it.each(vectors.valid)("$payload checks as $checksum", ({ payload, checksum }) => {
    expect(apiKeyChecksum(payload)).toBe(checksum);
    expect(hasInvalidApiKeyChecksum(payload + checksum)).toBe(false);
  });

  it.each(vectors.invalidChecksum)("refuses $why", ({ payload, checksum }) => {
    expect(hasInvalidApiKeyChecksum(payload + checksum)).toBe(true);
  });

  it.each(vectors.v1)("never refuses $why, a v1 key with no checksum", ({ key }) => {
    expect(hasInvalidApiKeyChecksum(key)).toBe(false);
  });
});

describe("generateChecksummedKey", () => {
  it.each([
    ["tr_dev_", ENVIRONMENT_API_KEY_V2_RANDOM_LENGTH, 37],
    ["tr_preview_sk_", ENVIRONMENT_API_KEY_V2_RANDOM_LENGTH, 44],
    ["tr_pat_", ACCESS_TOKEN_V2_RANDOM_LENGTH, 49],
    ["tr_oat_", ACCESS_TOKEN_V2_RANDOM_LENGTH, 49],
  ])("generates valid %s keys", (prefix, randomLength, length) => {
    for (let i = 0; i < 200; i++) {
      const key = generateChecksummedKey(prefix, randomLength);
      expect(key).toHaveLength(length);
      expect(key.startsWith(prefix)).toBe(true);
      expect(key.slice(-6)).toBe(apiKeyChecksum(key.slice(0, -6)));
      expect(hasInvalidApiKeyChecksum(key)).toBe(false);
    }
  });
});

describe("isChecksummedApiKey", () => {
  // Catches: the dashboard labelling a new-format root key "Legacy".
  it("tells a v2 key from a v1 key", () => {
    expect(isChecksummedApiKey(generateChecksummedKey("tr_prod_", 24))).toBe(true);
    for (const { key } of vectors.v1) expect(isChecksummedApiKey(key)).toBe(false);
  });
});
