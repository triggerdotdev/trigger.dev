import type { LoaderFunctionArgs } from "@remix-run/node";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { env } from "~/env.server";
import {
  authenticateApiKeyWithScope,
  type AuthenticatedEnvironment,
} from "~/services/apiAuth.server";
import { getRequestAbortSignal } from "~/services/httpAsyncStorage.server";
import { logger } from "~/services/logger.server";
import { safeJsonParse } from "~/utils/json";
import { readBodyWithCap } from "~/utils/readBodyWithCap.server";
import { FEATURE_FLAG, isPlainFlagObject } from "~/v3/featureFlags";
import { orgFlags } from "~/v3/featureFlags.server";
import { globalFlagsRegistry } from "~/v3/globalFlagsRegistry.server";
import { invokeBedrock } from "./bedrock.server";
import { models, prepareCompletion } from "./models";
import { completionStream, tokenUsage, type TokenUsage } from "./completionStream";

const MAX_ERROR_MESSAGE_CHARS = 1024;
const ProviderError = z.object({
  error: z.object({ message: z.string() }).optional(),
  message: z.string().optional(),
});

function failure(status: number, message: string) {
  const type =
    status >= 500
      ? "server_error"
      : status === 401
        ? "authentication_error"
        : status === 429
          ? "rate_limit_error"
          : "invalid_request_error";
  return Response.json({ error: { message, type, param: null, code: null } }, { status });
}

function gatewayRoute(
  method: string,
  action: "read" | "invoke",
  handle: (
    request: Request,
    environment: AuthenticatedEnvironment,
    callId: string
  ) => Promise<Response> | Response
) {
  async function dispatch(request: Request, callId: string) {
    if (!env.AI_GATEWAY_ENABLED) return failure(404, "Not found");
    if (request.method !== method) {
      const response = failure(405, "Method not allowed");
      response.headers.set("Allow", method);
      return response;
    }
    const auth = await authenticateApiKeyWithScope(request, {
      action,
      resource: { type: "gateway" },
      allowRunToken: true,
    });
    if (!auth.ok) return failure(auth.status, auth.error);
    const environment = auth.authentication.environment;
    const key = FEATURE_FLAG.aiGatewayEnabled;
    const flags = orgFlags(environment.organization);
    const override = isPlainFlagObject(flags) ? flags[key] : undefined;
    const enabled = typeof override === "boolean" ? override : globalFlagsRegistry.current()?.[key];
    return enabled ? handle(request, environment, callId) : failure(404, "Not found");
  }
  return async ({ request }: LoaderFunctionArgs) => {
    const callId = randomUUID();
    const response = await dispatch(request, callId).catch((error) => {
      logger.error("AI gateway request failed", {
        callId,
        errorType: error instanceof Error ? error.name : "unknown",
      });
      return failure(502, "The gateway could not complete the request");
    });
    response.headers.set("x-request-id", callId);
    response.headers.set("Cache-Control", "no-store, no-transform");
    return response;
  };
}

export const listModels = gatewayRoute("GET", "read", () =>
  Response.json({
    object: "list",
    data: Array.from(models.keys(), (id) => ({
      id,
      object: "model",
      created: 0,
      owned_by: "trigger",
    })),
  })
);

function recordUsage(
  callId: string,
  environment: AuthenticatedEnvironment,
  model: string,
  usage: TokenUsage | undefined,
  complete: boolean
) {
  logger.info("ai_gateway.usage", {
    callId,
    model,
    organizationId: environment.organizationId,
    projectId: environment.projectId,
    environmentId: environment.id,
    promptTokens: usage?.prompt_tokens ?? null,
    completionTokens: usage?.completion_tokens ?? null,
    complete,
  });
}

export const chatCompletions = gatewayRoute(
  "POST",
  "invoke",
  async (request, environment, callId) => {
    const limit = env.INGRESS_BODY_SIZE_LIMIT_MB * 1024 * 1024;
    // Drain up to one more body limit so a small overrun doesn't close the socket before the 413.
    const raw = await readBodyWithCap(request, limit, { discardExcessUpTo: limit * 2 });
    if (raw === null) return failure(413, "Chat completion request is too large");
    const completion = prepareCompletion(safeJsonParse(new TextDecoder().decode(raw)));
    if (!completion.ok) return failure(400, completion.message);
    const { body, publicModel, includeUsage } = completion;

    const finish = (usage: TokenUsage | undefined, complete: boolean) =>
      recordUsage(callId, environment, publicModel, usage, complete);
    try {
      const upstream = await invokeBedrock(body, getRequestAbortSignal());
      if (!upstream.ok || !upstream.body) {
        const { status } = upstream;
        if (status >= 400 && status < 500 && status !== 401 && status !== 403) {
          const parsed = ProviderError.safeParse(await upstream.json().catch(() => null));
          const message = parsed.data?.error?.message ?? parsed.data?.message;
          finish(undefined, false);
          return failure(
            status,
            message?.slice(0, MAX_ERROR_MESSAGE_CHARS) ||
              (status === 429
                ? "Model rate limit exceeded"
                : "The model provider rejected the request")
          );
        }
        await upstream.body?.cancel();
        finish(undefined, false);
        return failure(502, "The model provider could not complete the request");
      }
      if (body.stream)
        return new Response(completionStream(upstream.body, includeUsage, finish), {
          headers: { "Content-Type": "text/event-stream" },
        });
      const result = await upstream.json();
      const response = Response.json(result);
      finish(tokenUsage(result), true);
      return response;
    } catch (error) {
      finish(undefined, false);
      throw error;
    }
  }
);
