import { describe, expect, it } from "vitest";
import { isPromoCodeSignup } from "~/utils/promoCodeSignup";

describe("isPromoCodeSignup", () => {
  const now = Date.parse("2026-12-03T12:00:00Z");
  const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000);

  it("counts a new org and a new account, but not an existing one", () => {
    expect(isPromoCodeSignup(minutesAgo(5), minutesAgo(10), now)).toBe(true);
    expect(isPromoCodeSignup(minutesAgo(5), minutesAgo(60 * 24), now)).toBe(false);
    expect(isPromoCodeSignup(minutesAgo(60 * 24), minutesAgo(10), now)).toBe(false);
  });
});
