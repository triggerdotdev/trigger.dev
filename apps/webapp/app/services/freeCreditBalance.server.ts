import { tryCatch } from "@trigger.dev/core/v3";
import type { BillingCreditBalance } from "@trigger.dev/billing";
import { createCache, Namespace } from "@unkey/cache";
import { env } from "~/env.server";
import { createRedisClient } from "~/redis.server";
import { billingPlugin } from "~/services/billingPlugin.server";
import { logger } from "~/services/logger.server";
import { singleton } from "~/utils/singleton";
import { RedisCacheStore } from "./unkey/redisCacheStore.server";
import { CREDIT_BALANCE_REFRESH_SECONDS, createCreditBalanceReader } from "./freeCreditBalance";

const redisOptions = () => ({
  host: env.CACHE_REDIS_HOST,
  port: env.CACHE_REDIS_PORT,
  username: env.CACHE_REDIS_USERNAME,
  password: env.CACHE_REDIS_PASSWORD,
  tlsDisabled: env.CACHE_REDIS_TLS_DISABLED === "true",
  clusterMode: env.CACHE_REDIS_CLUSTER_MODE_ENABLED === "1",
});

// Redis only: a per-process memory tier would keep serving its own stale copy after another
// instance refreshed the shared one.
const cache = () =>
  singleton("creditBalanceCache", () =>
    createCache({
      // A refresh that loses the lock or fails rejects; it must not surface as unhandled.
      balance: new Namespace<BillingCreditBalance>(
        { waitUntil: (p) => void p.catch(() => {}) },
        {
          stores: [
            new RedisCacheStore({
              connection: { keyPrefix: "tr:cache:credit-balance:", ...redisOptions() },
            }),
          ],
          fresh: CREDIT_BALANCE_REFRESH_SECONDS * 1000,
          stale: 10 * 60_000,
        }
      ),
    })
  );

const lockRedis = () =>
  singleton("creditBalanceRefreshLock", () =>
    createRedisClient("trigger:credit-balance-refresh", redisOptions())
  );

const quietErrors = new Set(["feature_disabled", "not_configured", "customer_not_found"]);

export const getCreditBalance = createCreditBalanceReader({
  swr: async (organizationId, load) => {
    const result = await cache().balance.swr(organizationId, load);
    return result.err ? undefined : result.val;
  },
  claimRefresh: async (organizationId) => {
    const [error, claimed] = await tryCatch(
      lockRedis().set(
        `credit-balance:refresh:${organizationId}`,
        "1",
        "EX",
        CREDIT_BALANCE_REFRESH_SECONDS,
        "NX"
      )
    );
    if (error) logger.warn("Credit balance refresh lock failed", { organizationId, error });
    return claimed === "OK";
  },
  read: async (organizationId) => {
    const result = await billingPlugin.getCreditBalance(organizationId);
    if (result.isOk()) return result.value;
    if (!quietErrors.has(result.error)) {
      logger.warn("Credit balance read failed", { organizationId, error: result.error });
    }
    return undefined;
  },
});
