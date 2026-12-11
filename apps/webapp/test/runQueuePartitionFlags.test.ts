// The run-queue partition pins are only safe if a bad value is rejected at write, and if what the
// admin route stores is what placement reads. Pure, no containers.
import { describe, expect, it } from "vitest";
import {
  FEATURE_FLAG,
  GLOBAL_LOCKED_FLAGS,
  ORG_LOCKED_FLAGS,
  mergeReplacedOrgFlags,
  validateFeatureFlagValue,
} from "~/v3/featureFlags";
import { resolvePartitionPin } from "~/v3/runQueuePartitioning/pins";

/** What the org flags route stores for this request body, as placement will read it. */
function stored(requested: Record<string, unknown>) {
  const merged = mergeReplacedOrgFlags(requested, null);
  if (!merged.success) throw new Error(`rejected: ${merged.rejectedKeys.join(", ")}`);
  return merged.flags;
}

describe("runQueuePartition, the org pin", () => {
  const key = FEATURE_FLAG.runQueuePartition;

  it("rejects anything that is not a partition number", () => {
    for (const bad of [-1, 1.5, "abc", "1.5", "", "-1", null, true, 1e20, "99999999999999999999"]) {
      expect(validateFeatureFlagValue(key, bad).success, String(bad)).toBe(false);
    }
  });

  it("stores a number that placement reads, whether sent as a number or a string", () => {
    expect(resolvePartitionPin(stored({ [key]: 2 }), { id: "cenv1aaaaaaaaaaaaaaaaaaaa" })).toEqual({
      partition: 2,
      reason: "ORG_PIN",
    });
    expect(
      resolvePartitionPin(stored({ [key]: "3" }), { id: "cenv1aaaaaaaaaaaaaaaaaaaa" })
    ).toEqual({
      partition: 3,
      reason: "ORG_PIN",
    });
  });
});

describe("runQueuePartitionEnvPins, the per-environment pins", () => {
  const key = FEATURE_FLAG.runQueuePartitionEnvPins;

  it("rejects a blob that is not JSON, so a typo cannot silently un-pin every environment", () => {
    for (const bad of ["{not json", "", "null", "[]", '"a"', "42"]) {
      expect(validateFeatureFlagValue(key, bad).success, bad).toBe(false);
    }
  });

  it("rejects keys that aren't environment ids, so a typo can't sit there doing nothing", () => {
    for (const key of ["env_1", "proj_abc", "", "CENV1AAAAAAAAAAAAAAAAAAAA", "cenv1aaaa"]) {
      const blob = JSON.stringify({ [key]: 1 });
      expect(
        validateFeatureFlagValue(FEATURE_FLAG.runQueuePartitionEnvPins, blob).success,
        key
      ).toBe(false);
    }
  });

  it("rejects a map whose value is not a partition number", () => {
    for (const bad of [
      { cenv1aaaaaaaaaaaaaaaaaaaa: "1" },
      { cenv1aaaaaaaaaaaaaaaaaaaa: -1 },
      { cenv1aaaaaaaaaaaaaaaaaaaa: 1.5 },
      { cenv1aaaaaaaaaaaaaaaaaaaa: null },
    ]) {
      expect(validateFeatureFlagValue(key, JSON.stringify(bad)).success).toBe(false);
    }
  });

  it("stores pins that placement reads, ahead of the org pin", () => {
    const flags = stored({
      [FEATURE_FLAG.runQueuePartition]: 1,
      [key]: JSON.stringify({ cenv1aaaaaaaaaaaaaaaaaaaa: 4, cenv2aaaaaaaaaaaaaaaaaaaa: 0 }),
    });

    expect(resolvePartitionPin(flags, { id: "cenv1aaaaaaaaaaaaaaaaaaaa" })).toEqual({
      partition: 4,
      reason: "ENV_PIN",
    });
    expect(resolvePartitionPin(flags, { id: "cenv2aaaaaaaaaaaaaaaaaaaa" })).toEqual({
      partition: 0,
      reason: "ENV_PIN",
    });
    expect(resolvePartitionPin(flags, { id: "cenv3aaaaaaaaaaaaaaaaaaaa" })).toEqual({
      partition: 1,
      reason: "ORG_PIN",
    });
  });
});

describe("scope", () => {
  it("both pins are set per org: placement never reads a global row for them", () => {
    for (const key of [FEATURE_FLAG.runQueuePartition, FEATURE_FLAG.runQueuePartitionEnvPins]) {
      expect(GLOBAL_LOCKED_FLAGS).toContain(key);
      expect(ORG_LOCKED_FLAGS).not.toContain(key);
    }
  });
});
