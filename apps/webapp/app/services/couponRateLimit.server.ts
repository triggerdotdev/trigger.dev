import { Ratelimit } from "@upstash/ratelimit";
import { env } from "~/env.server";
import { createRedisRateLimitClient, RateLimiter } from "~/services/rateLimiter.server";
import { singleton } from "~/utils/singleton";

// Codes are bearer tokens, so only a few tries per hour: enough for typos, too few to guess.
function hourlyLimiter(name: string, keyPrefix: string, tries: number) {
  return singleton(
    name,
    () =>
      new RateLimiter({
        redisClient: createRedisRateLimitClient({
          port: env.RATE_LIMIT_REDIS_PORT,
          host: env.RATE_LIMIT_REDIS_HOST,
          username: env.RATE_LIMIT_REDIS_USERNAME,
          password: env.RATE_LIMIT_REDIS_PASSWORD,
          tlsDisabled: env.RATE_LIMIT_REDIS_TLS_DISABLED === "true",
          clusterMode: env.RATE_LIMIT_REDIS_CLUSTER_MODE_ENABLED === "1",
        }),
        keyPrefix,
        limiter: Ratelimit.slidingWindow(tries, "1 h"),
        // Fails closed: with Redis down, refuse rather than allow unlimited guesses.
        timeoutMs: 0,
        logSuccess: false,
        logFailure: true,
      })
  );
}

const redeemCodeRateLimiter = hourlyLimiter("redeemCodeRateLimiter", "coupons:redeem:user", 10);
const promoLinkRateLimiter = hourlyLimiter("promoLinkRateLimiter", "coupons:promo-link:ip", 20);

/** Whether the user may try another code now. */
export async function checkRedeemCodeRateLimit(userId: string): Promise<boolean> {
  const result = await redeemCodeRateLimiter.limit(userId);
  return result.success;
}

/** Whether a signed-out visitor may check another signup link now, keyed by IP. */
export async function checkPromoLinkRateLimit(ip: string | null): Promise<boolean> {
  // shortcut: visitors without a forwarded IP share one bucket; fine behind our load balancer.
  const result = await promoLinkRateLimiter.limit(ip ?? "unknown");
  return result.success;
}
