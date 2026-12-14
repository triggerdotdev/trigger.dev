import { json } from "@remix-run/server-runtime";
import { BufferRequestBody } from "@trigger.dev/core/v3";
import { z } from "zod";
import { logger } from "~/services/logger.server";
import { createActionApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import { bufferedTasksEnabled } from "~/v3/buffer/bufferedTasksFlag.server";
import { rememberBufferRefusal } from "~/v3/buffer/bufferRefusals.server";
import { BufferResponseError } from "~/v3/buffer/bufferStore.server";
import { bufferTaskItems } from "~/v3/buffer/bufferTaskItems.server";
import { BufferRateLimitError } from "~/v3/buffer/bufferTrigger.server";
import { ServiceValidationError } from "~/v3/services/baseService.server";
import { orgFlags } from "~/v3/featureFlags.server";

const ParamsSchema = z.object({
  taskId: z.string(),
});

/**
 * The SDK splits requests at 4MB (BUFFER_REQUEST_BYTES in the SDK), so this only has to hold one
 * request of that size with room to spare. Items over 128KB still reach the handler and get a
 * 413 that names them.
 */
const MAX_REQUEST_BYTES = 10 * 1024 * 1024;

/**
 * Adds 1 to 1,000 items to a buffered task. Each item joins its key's open window. Answers 202
 * with no body once every item is stored; the window's run is created when it closes.
 */
const { action, loader } = createActionApiRoute(
  {
    params: ParamsSchema,
    body: z.compile(BufferRequestBody),
    // Public tokens are refused in the handler; accepting them here gives that a clear 403.
    allowJWT: true,
    maxContentLength: MAX_REQUEST_BYTES,
    authorization: {
      action: "trigger",
      resource: (params) => ({ type: "tasks", id: params.taskId }),
    },
    corsStrategy: "all",
  },
  async ({ body, params, authentication, request }) => {
    // Buffering is for backends: a frontend token could add items to another user's window.
    if (authentication.type === "PUBLIC_JWT") {
      return json(
        {
          error:
            "Buffered triggers need a secret key. Public access tokens can't buffer items; trigger from your backend instead.",
        },
        { status: 403, headers: { "x-should-retry": "false" } }
      );
    }

    if (!bufferedTasksEnabled(orgFlags(authentication.environment.organization))) {
      return json(
        { error: "Buffered tasks aren't enabled for this organization yet." },
        { status: 403, headers: { "x-should-retry": "false" } }
      );
    }

    try {
      await bufferTaskItems({
        taskId: params.taskId,
        environment: authentication.environment,
        items: body.items,
      });

      return new Response(null, { status: 202 });
    } catch (error) {
      if (error instanceof BufferResponseError) {
        // A flood of single-item requests is refused before auth for the rest of the window.
        if (error instanceof BufferRateLimitError && body.items.length === 1) {
          await rememberBufferRefusal(request, params.taskId, error);
        }
        return json({ error: error.message }, { status: error.status, headers: error.headers });
      }
      if (error instanceof ServiceValidationError) {
        return json({ error: error.message }, { status: error.status ?? 422 });
      }
      logger.error("Buffer request failed", {
        taskId: params.taskId,
        error: error instanceof Error ? error.message : String(error),
      });
      return json(
        { error: "Something went wrong storing these items; retry the request." },
        { status: 500 }
      );
    }
  }
);

export { action, loader };
