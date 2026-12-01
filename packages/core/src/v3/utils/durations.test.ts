import { describe, it, expect } from "vitest";
import {
  formatDurationMilliseconds,
  formatDurationNanoseconds,
  formatDuration,
} from "./durations.js";

describe("formatDurationMilliseconds", () => {
  describe("positive values", () => {
    it("formats sub-second durations in milliseconds", () => {
      expect(formatDurationMilliseconds(500)).toBe("500 milliseconds");
      expect(formatDurationMilliseconds(500, { style: "short" })).toBe("500ms");
    });

    it("formats durations >= 1 second in larger units", () => {
      expect(formatDurationMilliseconds(1500)).toBe("1.5 seconds");
      expect(formatDurationMilliseconds(1500, { style: "short" })).toBe("1.5s");
    });

    it("formats multi-unit durations", () => {
      expect(formatDurationMilliseconds(3661000, { style: "short" })).toBe("1h, 1m");
    });
  });

  describe("zero", () => {
    it("formats zero as 0 milliseconds", () => {
      expect(formatDurationMilliseconds(0)).toBe("0 milliseconds");
      expect(formatDurationMilliseconds(0, { style: "short" })).toBe("0ms");
    });
  });

  describe("negative values", () => {
    it("preserves sign for sub-second negative durations", () => {
      expect(formatDurationMilliseconds(-500)).toBe("-500 milliseconds");
      expect(formatDurationMilliseconds(-500, { style: "short" })).toBe("-500ms");
    });

    it("uses correct units based on magnitude for negative durations", () => {
      expect(formatDurationMilliseconds(-1500)).toBe("-1.5 seconds");
      expect(formatDurationMilliseconds(-1500, { style: "short" })).toBe("-1.5s");
    });

    it("formats multi-unit negative durations", () => {
      expect(formatDurationMilliseconds(-3661000, { style: "short" })).toBe("-1h, 1m");
    });
  });

  describe("options", () => {
    it("respects maxDecimalPoints", () => {
      expect(formatDurationMilliseconds(1555, { maxDecimalPoints: 2 })).toBe("1.56 seconds");
    });

    it("respects maxUnits", () => {
      expect(formatDurationMilliseconds(3661000, { maxUnits: 3, style: "short" })).toBe(
        "1h, 1m, 1s"
      );
    });

    it("respects custom units", () => {
      expect(formatDurationMilliseconds(3600000, { units: ["h"], style: "short" })).toBe("1h");
    });
  });
});

describe("formatDurationNanoseconds", () => {
  it("converts nanoseconds to milliseconds and formats", () => {
    expect(formatDurationNanoseconds(1_500_000_000, { style: "short" })).toBe("1.5s");
  });

  it("preserves sign for negative nanoseconds", () => {
    expect(formatDurationNanoseconds(-1_500_000_000, { style: "short" })).toBe("-1.5s");
  });
});

describe("formatDuration", () => {
  it("returns placeholder for null dates", () => {
    expect(formatDuration(null, new Date())).toBe("–");
    expect(formatDuration(new Date(), null)).toBe("–");
    expect(formatDuration(null, null)).toBe("–");
  });

  it("formats the absolute difference between two dates", () => {
    const start = new Date("2024-01-01T00:00:00.000Z");
    const end = new Date("2024-01-01T00:00:01.500Z");
    expect(formatDuration(start, end, { style: "short" })).toBe("1.5s");
    // Order should not matter - always absolute difference
    expect(formatDuration(end, start, { style: "short" })).toBe("1.5s");
  });
});
