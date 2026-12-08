import { describe, expect, it } from "vitest";
import { couponRefusalMessage, loadCouponsController } from "~/services/coupons.server";

describe("loadCouponsController", () => {
  it("is null when the plugin isn't installed (self-hosted), which hides promo codes", async () => {
    await expect(
      loadCouponsController({ requirePlugins: false, moduleName: "@nope/missing-plugin" })
    ).resolves.toBeNull();
  });

  it("throws with REQUIRE_PLUGINS=1 when the plugin doesn't load", async () => {
    await expect(
      loadCouponsController({ requirePlugins: true, moduleName: "@nope/missing-plugin" })
    ).rejects.toThrow(/REQUIRE_PLUGINS=1/);
  });
});

describe("couponRefusalMessage", () => {
  it("never confirms that a guessed code exists", () => {
    for (const reason of [
      "expired",
      "not_started",
      "max_redemptions_reached",
      "exclusive_conflict",
    ] as const) {
      expect(couponRefusalMessage(reason)).toBe(couponRefusalMessage("invalid"));
    }
  });
});
