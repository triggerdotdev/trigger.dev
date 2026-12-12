import { describe, expect, it } from "vitest";
import { formatDurationMilliseconds, formatDurationNanoseconds } from "./durations";

describe("formatDurationMilliseconds", () => {
  it("formats positive durations", () => {
    expect(formatDurationMilliseconds(500, { style: "short" })).toBe("500ms");
    expect(formatDurationMilliseconds(5000, { style: "short" })).toBe("5s");
    expect(formatDurationMilliseconds(90_000, { style: "short" })).toBe("1m, 30s");
  });

  it("preserves the negative sign and unit selection for negative durations", () => {
    expect(formatDurationMilliseconds(-500, { style: "short" })).toBe("-500ms");
    expect(formatDurationMilliseconds(-5000, { style: "short" })).toBe("-5s");
    expect(formatDurationMilliseconds(-90_000, { style: "short" })).toBe("-1m, 30s");
    expect(formatDurationMilliseconds(-5000)).toBe("-5 seconds");
  });

  it("formats zero without a negative sign", () => {
    expect(formatDurationMilliseconds(0, { style: "short" })).toBe("0ms");
    expect(formatDurationMilliseconds(-0, { style: "short" })).toBe("0ms");
  });
});

describe("formatDurationNanoseconds", () => {
  it("preserves the negative sign for negative nanosecond durations", () => {
    expect(formatDurationNanoseconds(-5_000_000_000, { style: "short" })).toBe("-5s");
    expect(formatDurationNanoseconds(-250_000_000, { style: "short" })).toBe("-250ms");
  });
});
