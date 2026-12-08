/**
 * Promo codes: an org redeems a code for credits, on managed cloud only.
 *
 * The plugin owns what a code is worth, who may redeem it, and granting the credits. Without it the
 * host shows no promo code field, link or page.
 */

/** Where a code is redeemed; a code can be limited to some of these. */
export type CouponSource = "signup" | "upgrade" | "redeem_page";

/** Why a code can't be redeemed. */
export type CouponRefusal =
  | "invalid"
  | "not_started"
  | "expired"
  | "max_redemptions_reached"
  | "not_allowed_here"
  | "org_too_old"
  | "exclusive_conflict"
  | "already_redeemed";

export type CouponCheck =
  | { valid: true; amountInCents: number; creditExpiresAt: string | null }
  | { valid: false; reason: CouponRefusal };

export type CouponRedemption =
  | { applied: true; amountInCents: number; creditExpiresAt: string | null }
  | { applied: false; reason: CouponRefusal };

export type RedeemedCoupon = {
  code: string;
  amountInCents: number;
  source: CouponSource | null;
  redeemedAt: string;
  creditExpiresAt: string | null;
};

export type CouponCheckParams = {
  code: string;
  source: CouponSource;
  /** Also checks the rules about the org, such as its age and the codes it already holds. */
  organizationId?: string;
  /** Also refuses a code this user already redeemed. */
  userId?: string;
};

export type CouponRedeemParams = {
  code: string;
  source: CouponSource;
  organizationId: string;
  userId: string;
};

/** Every method throws when the coupon service can't be reached; refusals are results. */
export interface CouponsController {
  check(params: CouponCheckParams): Promise<CouponCheck>;
  redeem(params: CouponRedeemParams): Promise<CouponRedemption>;
  /** The org's redeemed codes, newest first. */
  listRedemptions(organizationId: string): Promise<RedeemedCoupon[]>;
}

export interface CouponsPlugin {
  create(): CouponsController;
}
