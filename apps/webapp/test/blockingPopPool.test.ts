import { describe, expect, it } from "vitest";
import { isBlockingPopPoolOn } from "~/v3/blockingPopPool";
import { validateFeatureFlagValue } from "~/v3/featureFlags";

describe("blockingPopPoolPercent", () => {
  it("accepts whole numbers from 0 to 100", () => {
    for (const valid of [0, 25, 100, "25"]) {
      expect(validateFeatureFlagValue("blockingPopPoolPercent", valid).success).toBe(true);
    }
    for (const invalid of [-1, 101, 1.5, "lots"]) {
      expect(validateFeatureFlagValue("blockingPopPoolPercent", invalid).success).toBe(false);
    }
  });

  it("is off before the first flags snapshot, even with the env fallback on", () => {
    expect(isBlockingPopPoolOn(0, undefined, "1")).toBe(false);
  });

  it("pools while the percent is above the slot, and follows changes", () => {
    const at = (percent: number) =>
      isBlockingPopPoolOn(30, { blockingPopPoolPercent: percent }, "0");
    expect([0, 10, 30, 31, 50, 100, 25].map(at)).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
      false,
    ]);
  });

  it("turns slot 0 on at 1 and slot 99 only at 100", () => {
    expect(isBlockingPopPoolOn(0, { blockingPopPoolPercent: 0 }, "0")).toBe(false);
    expect(isBlockingPopPoolOn(0, { blockingPopPoolPercent: 1 }, "0")).toBe(true);
    expect(isBlockingPopPoolOn(99, { blockingPopPoolPercent: 99 }, "0")).toBe(false);
    expect(isBlockingPopPoolOn(99, { blockingPopPoolPercent: 100 }, "0")).toBe(true);
  });

  it("falls back to the env when the flag is unset: 1 is every slot, anything else none", () => {
    expect(isBlockingPopPoolOn(99, {}, "1")).toBe(true);
    expect(isBlockingPopPoolOn(0, {}, "0")).toBe(false);
  });

  it("a set flag wins over the env fallback", () => {
    expect(isBlockingPopPoolOn(0, { blockingPopPoolPercent: 0 }, "1")).toBe(false);
  });
});
