import type { LoaderFunctionArgs } from "@remix-run/server-runtime";
import { z } from "zod";
import { env } from "~/env.server";
import {
  createDownloadSlots,
  handleRunLogDownload,
  RUN_LOG_DOWNLOAD_MAX_CONCURRENT,
  runLogDownloadRateLimiter,
  runLogDownloadRedeemer,
} from "~/mcp/runLogDownload.server";
import { createRedisClient } from "~/redis.server";
import { getHttpContext, getRequestAbortSignal } from "~/services/httpAsyncStorage.server";
import { singleton } from "~/utils/singleton";

const downloadRateLimiter = singleton("mcpRunLogDownloadRateLimiter", () =>
  runLogDownloadRateLimiter("mcp:run-log-download")
);

const downloadSlots = singleton("mcpRunLogDownloadSlots", () =>
  createDownloadSlots(RUN_LOG_DOWNLOAD_MAX_CONCURRENT)
);

const redeemLink = singleton("mcpRunLogDownloadRedeemer", () =>
  runLogDownloadRedeemer(
    createRedisClient("mcp:run-log-download", {
      host: env.RATE_LIMIT_REDIS_HOST,
      port: env.RATE_LIMIT_REDIS_PORT,
      username: env.RATE_LIMIT_REDIS_USERNAME,
      password: env.RATE_LIMIT_REDIS_PASSWORD,
      tlsDisabled: env.RATE_LIMIT_REDIS_TLS_DISABLED === "true",
      clusterMode: env.RATE_LIMIT_REDIS_CLUSTER_MODE_ENABLED === "1",
      maxRetriesPerRequest: 1,
      commandTimeout: 500,
    })
  )
);

// Authenticated only by the link's token, which the MCP get_run_log_download tool mints.
export async function loader({ params, request }: LoaderFunctionArgs) {
  const { runId } = z.object({ runId: z.string() }).parse(params);
  return handleRunLogDownload(request, runId, {
    secret: env.SESSION_SECRET,
    limiter: downloadRateLimiter,
    slots: downloadSlots,
    redeem: redeemLink,
    signal: getRequestAbortSignal(),
    closeConnection: getHttpContext()?.closeConnection,
  });
}
