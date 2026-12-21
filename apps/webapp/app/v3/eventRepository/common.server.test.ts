import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { calculateDurationFromStart, convertDateToNanoseconds, getNowInNanoseconds } from "./common.server";

// 1797847200007 is 2026-12-21T10:00:00.007Z. Multiplying it by 1_000_000 as a
// double lands 64ns away from the exact value, which is the bug this covers.
const INEXACT_EPOCH_MS = [1797847200007, 1797847200014, 1797847200021, 1797847200035];

describe("epoch nanoseconds", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps getNowInNanoseconds an exact multiple of one millisecond", () => {
    for (const ms of INEXACT_EPOCH_MS) {
      vi.setSystemTime(new Date(ms));

      expect(getNowInNanoseconds()).toBe(BigInt(ms) * 1_000_000n);
    }
  });

  it("keeps calculateDurationFromStart exact to the nanosecond", () => {
    for (const ms of INEXACT_EPOCH_MS) {
      const start = new Date(ms - 1_234);
      const end = new Date(ms);
      const startNanos = convertDateToNanoseconds(start);

      expect(calculateDurationFromStart(startNanos, end)).toBe(1_234 * 1_000_000);
    }
  });

  it("still applies the minimum duration", () => {
    const start = new Date(INEXACT_EPOCH_MS[0] - 10);
    const end = new Date(INEXACT_EPOCH_MS[0]);

    expect(calculateDurationFromStart(convertDateToNanoseconds(start), end, 5_000_000)).toBe(5_000_000);
  });
});
