import { env } from "~/env.server";
import { createRedisClient } from "~/redis.server";
import { singleton } from "~/utils/singleton";
import { logger } from "./logger.server";

const CLAIM_SECONDS = 60;
const CLAIM_TIMEOUT_MS = 500;

const redis = singleton("staffSessionEndRedis", () =>
  createRedisClient("trigger:staffSessionEnd", {
    host: env.CACHE_REDIS_HOST,
    port: env.CACHE_REDIS_PORT,
    username: env.CACHE_REDIS_USERNAME,
    password: env.CACHE_REDIS_PASSWORD,
    tlsDisabled: env.CACHE_REDIS_TLS_DISABLED === "true",
    clusterMode: env.CACHE_REDIS_CLUSTER_MODE_ENABLED === "1",
  })
);

type SetNx = {
  set(key: string, value: string, ex: "EX", seconds: number, nx: "NX"): Promise<unknown>;
};

/**
 * Whether this request is the first to end a lapsed staff Support Access session. A browser fires
 * several requests at once after a grant ends; only the first writes the STOP row and the
 * customer's audit event, across every instance. When Redis is slow or down every request claims
 * it: a duplicate audit row beats a missing one.
 */
export async function claimStaffSessionEnd(
  userId: string,
  grantId: string,
  client: SetNx = redis
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const answer = await Promise.race([
      client.set(`staff-session-ended:${userId}:${grantId}`, "1", "EX", CLAIM_SECONDS, "NX"),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), CLAIM_TIMEOUT_MS);
      }),
    ]);
    if (answer === "timeout") throw new Error("timed out");
    return answer === "OK";
  } catch (error) {
    logger.warn("Staff session end claim failed; recording it anyway", {
      userId,
      grantId,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  } finally {
    clearTimeout(timer);
  }
}
