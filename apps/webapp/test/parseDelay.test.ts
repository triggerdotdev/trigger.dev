import { describe, expect, it } from "vitest";
import { isDelayTooFarInFuture, parseDelay } from "~/utils/delays";

describe("parseDelay", () => {
  // Catches: a duration past the Date range returned an Invalid Date, and the reschedule route
  // threw "RangeError: Invalid time value" on toISOString() (a 500) instead of answering 400.
  it("returns undefined for a duration that overflows the Date range", async () => {
    expect(await parseDelay("99999999999w")).toBeUndefined();
  });

  it("still parses a normal duration", async () => {
    const before = Date.now();
    const date = await parseDelay("1h");
    expect(date).toBeInstanceOf(Date);
    expect(date!.getTime()).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(date!.getTime()).toBeLessThan(before + 3_600_000 + 5_000);
  });

  it("still parses a future ISO date", async () => {
    const iso = new Date(Date.now() + 86_400_000).toISOString();
    expect((await parseDelay(iso))?.toISOString()).toBe(iso);
  });
});

describe("isDelayTooFarInFuture", () => {
  // Catches: a trigger with options.delay past the Date range silently ran immediately, because
  // parseDelay returned undefined and the run was treated as undelayed.
  it("flags a well-formed duration that overflows the Date range", async () => {
    expect(isDelayTooFarInFuture("99999999999w", await parseDelay("99999999999w"))).toBe(true);
  });

  it("doesn't flag a normal duration", async () => {
    expect(isDelayTooFarInFuture("1h", await parseDelay("1h"))).toBe(false);
  });

  it("leaves unparseable strings and a missing delay alone", async () => {
    expect(isDelayTooFarInFuture("foo", await parseDelay("foo"))).toBe(false);
    expect(isDelayTooFarInFuture(undefined, undefined)).toBe(false);
  });
});
