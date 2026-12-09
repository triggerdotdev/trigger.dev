import { json } from "@remix-run/server-runtime";
import { env } from "~/env.server";
import { devPresence } from "~/presenters/v3/DevPresence.server";
import { authenticateDevWorker } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import { createSSELoader } from "~/utils/sse";

export const loader = createSSELoader({
  timeout: env.DEV_PRESENCE_SSE_TIMEOUT,
  interval: env.DEV_PRESENCE_TTL_MS * 0.8,
  debug: false,
  handler: async ({ id, request }) => {
    const result = await authenticateDevWorker(request);

    if (!result.ok) {
      throw json({ error: result.error }, { status: result.status });
    }

    const { authentication } = result;
    const expiresAt = authentication.devWorkerSessionExpiresAt;
    const environmentId = authentication.environment.id;
    const projectId = authentication.environment.projectId;
    const userId = authentication.environment.orgMember?.userId;

    if (!userId || authentication.environment.type !== "DEVELOPMENT") {
      throw json({ error: "Not a dev environment" }, { status: 400 });
    }

    const ttl = env.DEV_PRESENCE_TTL_MS / 1000;

    return {
      beforeStream: async () => {
        logger.debug("Start dev presence SSE session", {
          environmentId,
        });
      },
      initStream: async ({ send }) => {
        // Set initial presence with more context
        await devPresence.setConnected({ userId, projectId, environmentId, ttl });
        send({ event: "start", data: `Started ${id}` });
      },
      iterator: async ({ send, date }) => {
        if (expiresAt && date >= expiresAt) return false;
        await devPresence.setConnected({ userId, projectId, environmentId, ttl });
        send({ event: "time", data: new Date().toISOString() });
      },
      cleanup: async () => {},
    };
  },
});
