import { createHash } from "node:crypto";
import type { RequestHandler } from "express";
import { env } from "~/env.server";
import { createRedisClient } from "~/redis.server";
import { logger } from "~/services/logger.server";
import { bearerTokenFromAuthorizationHeader } from "~/utils/bearerToken";
import { singleton } from "~/utils/singleton";
import type { BufferRateLimitError } from "./bufferTrigger.server";

/** The cache Redis for buffer refusals: fails fast so a Redis outage doesn't slow the route. */
const bufferCacheRedis = () =>
  singleton("bufferCacheRedis", () =>
    createRedisClient("trigger:bufferCache", {
      host: env.CACHE_REDIS_HOST,
      port: env.CACHE_REDIS_PORT,
      username: env.CACHE_REDIS_USERNAME,
      password: env.CACHE_REDIS_PASSWORD,
      tlsDisabled: env.CACHE_REDIS_TLS_DISABLED === "true",
      clusterMode: env.CACHE_REDIS_CLUSTER_MODE_ENABLED === "1",
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      commandTimeout: 500,
    })
  );

/**
 * A single-item buffer request refused with a 429 is remembered in Redis until the limit resets, keyed by
 * the caller's token and the task. The next trigger with that token for that task gets the same
 * 429 from an Express middleware, before Remix, authentication and body parsing, which is where
 * a refused request spent its time. Only a request that authenticated can write the entry, so
 * replaying it needs the same token; a key revoked inside the window gets the 429 instead of a
 * 401 for at most that long.
 */

/** A held-cap refusal asks for 5s; nothing is remembered longer. */
const MAX_REMEMBER_MS = 5_000;

const PATH = /^\/api\/v1\/tasks\/([^/]+)\/buffer$/;

type Refusal = { message: string; headers: Record<string, string> };

function refusalKey(authorization: string, taskId: string) {
  const token = bearerTokenFromAuthorizationHeader(authorization);
  const hash = createHash("sha256").update(`Bearer ${token}`).digest("hex");
  return `buffer:refused:${hash}:${taskId}`;
}

/** Remembers a single-item refusal (an empty bucket or a held cap refuses any request too). */
export async function rememberBufferRefusal(
  request: Request,
  taskId: string,
  error: BufferRateLimitError
) {
  const authorization = request.headers.get("authorization");
  if (!authorization) return;
  const reset = Number(error.headers["x-ratelimit-reset"]);
  const ttl = Math.min(MAX_REMEMBER_MS, Math.max(1, reset - Date.now()));
  const value: Refusal = { message: error.message, headers: error.headers };
  try {
    await bufferCacheRedis().set(
      refusalKey(authorization, taskId),
      JSON.stringify(value),
      "PX",
      ttl
    );
  } catch (error) {
    logger.debug("Couldn't remember a buffered trigger refusal", { error });
  }
}

/** Answers a remembered refusal; anything else, or Redis failing, goes on as usual. */
export const bufferRefusalMiddleware: RequestHandler = async (req, res, next) => {
  const authorization = req.headers.authorization;
  const match = req.method === "POST" && authorization ? PATH.exec(req.path) : null;
  if (!match) return next();

  let refusal: Refusal | undefined;
  try {
    const raw = await bufferCacheRedis().get(
      refusalKey(authorization!, decodeURIComponent(match[1]))
    );
    refusal = raw ? (JSON.parse(raw) as Refusal) : undefined;
  } catch {
    return next();
  }
  if (!refusal) return next();

  // set, not append: replaces the API rate limiter's x-ratelimit-* headers, as the route does.
  res.set(refusal.headers);
  res.status(429).json({ error: refusal.message });
};
