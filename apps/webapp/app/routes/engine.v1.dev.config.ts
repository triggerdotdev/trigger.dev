import { json, type TypedResponse } from "@remix-run/server-runtime";
import { DEV_RUN_TOKENS_HEADER, type DevConfigResponseBody } from "@trigger.dev/core/v3/schemas";
import { z } from "zod";
import { prisma } from "~/db.server";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import {
  devWorkerAuthorization,
  isNamedDevWorkerKey,
} from "~/services/devWorkerAuthorization.server";
import { createLoaderApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import { findRootKeyInjectionDisabled } from "~/v3/services/worker/rootKeyInjectionPolicy.server";

export const loader = createLoaderApiRoute(
  {
    authorization: devWorkerAuthorization,
    findResource: async () => 1,
    headers: z.object({
      "x-forwarded-for": z.string().optional(),
      [DEV_RUN_TOKENS_HEADER]: z.string().optional(),
    }),
  },
  async ({ authentication, headers }): Promise<TypedResponse<DevConfigResponseBody>> => {
    logger.debug("Get dev settings", { environmentId: authentication.environment.id });

    try {
      const useNamedKeyForTasks = isNamedDevWorkerKey(authentication);
      // Read once per session, from the primary so a just-changed policy is never missed.
      const requiresRunToken =
        !useNamedKeyForTasks &&
        (!!authentication.devWorkerSessionExpiresAt ||
          (await findRootKeyInjectionDisabled(prisma, authentication.environment)));
      // An older CLI would pass its own key to task code while indexing, before any attempt
      // starts, so refuse it here rather than at the first run.
      if (requiresRunToken && headers[DEV_RUN_TOKENS_HEADER] !== "1") {
        throw json(
          {
            error:
              "This environment requires run tokens. Upgrade the trigger.dev CLI to run `trigger dev`.",
          },
          { status: 409 }
        );
      }

      return json({
        environmentId: authentication.environment.id,
        projectRef: authentication.environment.project.externalRef,
        dequeueIntervalWithRun: env.DEV_DEQUEUE_INTERVAL_WITH_RUN,
        dequeueIntervalWithoutRun: env.DEV_DEQUEUE_INTERVAL_WITHOUT_RUN,
        // Limit max runs to smaller of an optional global limit and the environment limit
        maxConcurrentRuns: Math.min(
          env.DEV_MAX_CONCURRENT_RUNS ?? authentication.environment.maximumConcurrencyLimit,
          authentication.environment.maximumConcurrencyLimit
        ),
        engineUrl: env.DEV_ENGINE_URL,
        requiresRunToken,
        ...(useNamedKeyForTasks ? { useNamedKeyForTasks } : {}),
      });
    } catch (error) {
      if (error instanceof Response) throw error;
      logger.error("Failed to get dev settings", {
        environmentId: authentication.environment.id,
        error,
      });
      throw error;
    }
  }
);
