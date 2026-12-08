import { describe, expect, it } from "vitest";
import { confettiPath } from "~/utils/confetti";

describe("confettiPath", () => {
  it("flies out to its side, rises, then ends below where it started", () => {
    const left = confettiPath({ vx: -400, vy: -700 });
    const right = confettiPath({ vx: 400, vy: -700 });

    expect(Math.hypot(left[0]!.x, left[0]!.y)).toBe(0);
    expect(left.at(-1)!.x).toBeLessThan(-100);
    expect(right.at(-1)!.x).toBeGreaterThan(100);
    expect(Math.min(...left.map((p) => p.y))).toBeLessThan(0);
    expect(left.at(-1)!.y).toBeGreaterThan(0);
    // Falls "a bit": stays within a few hundred pixels.
    expect(left.at(-1)!.y).toBeLessThan(400);
  });
});
