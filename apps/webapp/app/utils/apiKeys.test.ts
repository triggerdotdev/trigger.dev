import { hasInvalidApiKeyChecksum, isAdditionalApiKey } from "@trigger.dev/core/v3/apiKeys";
import { afterEach, describe, expect, test, vi } from "vitest";
import { apiKeyPrefix } from "./apiKeyPrefix";
import {
  generateAdditionalApiKey,
  generateRootApiKey,
  hashApiKey,
  obfuscateApiKey,
} from "./apiKeys";

describe("API key utilities", () => {
  test.each([
    ["DEVELOPMENT", "tr_dev_"],
    ["STAGING", "tr_stg_"],
    ["PRODUCTION", "tr_prod_"],
    ["PREVIEW", "tr_preview_"],
  ] as const)("generates %s keys", (environmentType, prefix) => {
    const root = generateRootApiKey(environmentType);
    const additional = generateAdditionalApiKey(environmentType);

    expect(root.apiKey).toMatch(new RegExp(`^${prefix}[A-Za-z0-9]{24}$`));
    expect(root.keyHash).toBe(hashApiKey(root.apiKey));
    expect(root.lastFour).toBe(root.apiKey.slice(-4));
    expect(additional.apiKey).toMatch(new RegExp(`^${prefix}sk_[A-Za-z0-9]{24}$`));
    expect(additional.keyHash).toBe(hashApiKey(additional.apiKey));
    expect(additional.lastFour).toBe(additional.apiKey.slice(-4));
    expect(apiKeyPrefix(environmentType)).toBe(prefix);
    expect(obfuscateApiKey(environmentType, root.lastFour)).toBe(
      `${prefix}••••••••${root.lastFour}`
    );
    expect(obfuscateApiKey(environmentType, additional.lastFour, "additional")).toBe(
      `${prefix}sk_••••••••${additional.lastFour}`
    );
  });

  test("generates unique keys", () => {
    const keys = new Set(
      Array.from({ length: 100 }, () => generateAdditionalApiKey("PRODUCTION").apiKey)
    );

    expect(keys.size).toBe(100);
  });

  describe("with API_KEY_FORMAT_V2=1", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    test("generates checksummed root and additional keys", () => {
      vi.stubEnv("API_KEY_FORMAT_V2", "1");
      const root = generateRootApiKey("PRODUCTION");
      const additional = generateAdditionalApiKey("PRODUCTION");

      expect(root.apiKey).toMatch(/^tr_prod_[A-Za-z0-9]{30}$/);
      expect(hasInvalidApiKeyChecksum(root.apiKey)).toBe(false);
      expect(isAdditionalApiKey(root.apiKey)).toBe(false);
      expect(additional.apiKey).toMatch(/^tr_prod_sk_[A-Za-z0-9]{30}$/);
      expect(hasInvalidApiKeyChecksum(additional.apiKey)).toBe(false);
      expect(isAdditionalApiKey(additional.apiKey)).toBe(true);
      expect(additional.lastFour).toBe(additional.apiKey.slice(-4));
    });
  });
});
