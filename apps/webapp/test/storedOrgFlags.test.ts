import { describe, expect, it } from "vitest";
import {
  FEATURE_FLAG,
  ORG_LOCKED_FLAGS,
  ORG_LOCKED_FLAG_EFFECT,
  isUnchangedInvalidFlag,
  parseStoredOrgFlags,
  validatePartialFeatureFlags,
} from "~/v3/featureFlags";

describe("parseStoredOrgFlags", () => {
  it("matches validatePartialFeatureFlags for an all-valid blob", () => {
    const blob = {
      [FEATURE_FLAG.hasComputeAccess]: true,
      [FEATURE_FLAG.workerQueueChannel]: "stable",
      [FEATURE_FLAG.computeMigrationFreePercentage]: "40",
    };

    const expected = validatePartialFeatureFlags(blob);
    if (!expected.success) throw expected.error;

    expect(parseStoredOrgFlags(blob)).toEqual({
      valid: expected.data,
      invalid: {},
      unknownKeys: {},
    });
  });

  it("keeps the valid keys when one value is invalid", () => {
    const result = parseStoredOrgFlags({
      [FEATURE_FLAG.hasComputeAccess]: true,
      [FEATURE_FLAG.workerQueueChannel]: "stable",
      [FEATURE_FLAG.snapshotStoreMode]: "not-a-mode",
    });

    expect(result.valid).toEqual({
      [FEATURE_FLAG.hasComputeAccess]: true,
      [FEATURE_FLAG.workerQueueChannel]: "stable",
    });
    expect(result.invalid).toEqual({ [FEATURE_FLAG.snapshotStoreMode]: "not-a-mode" });
    expect(result.unknownKeys).toEqual({});
  });

  it("returns unknown keys with their raw values", () => {
    const result = parseStoredOrgFlags({
      someNewerFlag: { nested: 1 },
      [FEATURE_FLAG.hasDocsPanel]: true,
    });

    expect(result.valid).toEqual({ [FEATURE_FLAG.hasDocsPanel]: true });
    expect(result.invalid).toEqual({});
    expect(result.unknownKeys).toEqual({ someNewerFlag: { nested: 1 } });
  });

  it("treats inherited object keys as unknown, not as catalog flags", () => {
    const result = parseStoredOrgFlags(JSON.parse('{"toString": true}'));

    expect(result.unknownKeys).toEqual({ toString: true });
    expect(result.valid).toEqual({});
  });

  it.each([null, undefined, [], ["a"], "flags", 1])("returns nothing for %j", (raw) => {
    expect(parseStoredOrgFlags(raw)).toEqual({ valid: {}, invalid: {}, unknownKeys: {} });
  });
});

describe("ORG_LOCKED_FLAG_EFFECT", () => {
  it("classifies every org-locked flag and nothing else", () => {
    expect(Object.keys(ORG_LOCKED_FLAG_EFFECT).sort()).toEqual([...ORG_LOCKED_FLAGS].sort());
  });
});

describe("isUnchangedInvalidFlag", () => {
  const KEY = FEATURE_FLAG.workerQueueEnvironmentOverrides;
  const invalid = { [KEY]: { x: null } };

  it("is true while the draft still holds the stored invalid value", () => {
    expect(isUnchangedInvalidFlag(KEY, { [KEY]: { x: null } }, invalid)).toBe(true);
  });

  it("is false once the admin edits or unsets it", () => {
    expect(isUnchangedInvalidFlag(KEY, { [KEY]: { PRODUCTION: { compat: "any" } } }, invalid)).toBe(
      false
    );
    expect(isUnchangedInvalidFlag(KEY, {}, invalid)).toBe(false);
  });

  it("is false when nothing invalid is stored for the key", () => {
    expect(isUnchangedInvalidFlag(KEY, { [KEY]: { x: null } }, undefined)).toBe(false);
    expect(isUnchangedInvalidFlag(KEY, { [KEY]: { x: null } }, {})).toBe(false);
  });
});
