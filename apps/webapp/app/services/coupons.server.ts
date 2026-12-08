import type { CouponRefusal, CouponsController, CouponsPlugin } from "@trigger.dev/plugins";
import { logger } from "~/services/logger.server";
import { singleton } from "~/utils/singleton";

const MODULE_NAME = "@triggerdotdev/plugins/coupons";

/**
 * Loads the plugin. Null when it isn't installed (self-hosted) or can't start. With
 * REQUIRE_PLUGINS=1 a plugin that doesn't load throws.
 */
export async function loadCouponsController({
  requirePlugins,
  moduleName = MODULE_NAME,
}: {
  requirePlugins: boolean;
  moduleName?: string;
}): Promise<CouponsController | null> {
  try {
    const plugin = ((await import(/* @vite-ignore */ moduleName)) as { default: CouponsPlugin })
      .default;
    return plugin.create();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (requirePlugins) {
      throw new Error(`REQUIRE_PLUGINS=1 but plugin "${moduleName}" did not load: ${message}`, {
        cause: error,
      });
    }
    return null;
  }
}

/** The coupons plugin, or null when promo codes aren't offered here. */
export function couponsController(): Promise<CouponsController | null> {
  return singleton("couponsController", async () => {
    const { env } = await import("~/env.server");
    return loadCouponsController({ requirePlugins: env.REQUIRE_PLUGINS === "1" });
  });
}

/** Whether to show promo code fields, links and pages. Never throws. */
export async function isUsingCouponsPlugin(): Promise<boolean> {
  try {
    return (await couponsController()) !== null;
  } catch (error) {
    logger.error("Coupons plugin failed to load", { error });
    return false;
  }
}

// Every refusal that would confirm a guessed code exists reads like a wrong code.
const INVALID = "That promo code isn't valid.";
const REFUSAL_MESSAGES: Record<CouponRefusal, string> = {
  invalid: INVALID,
  not_started: INVALID,
  expired: INVALID,
  max_redemptions_reached: INVALID,
  not_allowed_here: INVALID,
  org_too_old: INVALID,
  exclusive_conflict: INVALID,
  // Only this org or user can have redeemed it, so they already know the code.
  already_redeemed: "That promo code has already been used by this organization or by you.",
};

export function couponRefusalMessage(reason: CouponRefusal): string {
  return REFUSAL_MESSAGES[reason];
}
