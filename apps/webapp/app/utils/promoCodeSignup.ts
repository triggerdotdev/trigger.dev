export const PROMO_CODE_COOKIE_MAX_AGE_SECONDS = 60 * 60; // enough to complete signup

/**
 * Anyone signed out can set the cookie, so it only counts for an org and an account made while it
 * was alive: a signup, not an existing org picking Free.
 */
export function isPromoCodeSignup(orgCreatedAt: Date, userCreatedAt: Date, now = Date.now()) {
  const since = now - PROMO_CODE_COOKIE_MAX_AGE_SECONDS * 1000;
  return orgCreatedAt.getTime() >= since && userCreatedAt.getTime() >= since;
}
