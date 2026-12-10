import { json } from "@remix-run/server-runtime";
import { BatchTriggerTaskV2RequestBody } from "@trigger.dev/core/v3";
import { ensureServerSigningKeys } from "~/services/publicJwtSigning.server";
import { env } from "~/env.server";
import { getOneTimeUseToken } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import {
  STORED_PAYLOAD_FORBIDDEN_ERROR,
  storedPayloadPointerPolicy,
} from "~/services/packetApi.server";
import { createActionApiRoute, everyResource } from "~/services/routeBuilders/apiBuilder.server";
import { resolveIdempotencyKeyTTL } from "~/utils/idempotencyKeys.server";
import { ServiceValidationError } from "~/v3/services/baseService.server";
import {
  BatchProcessingStrategy,
  BatchTriggerV3Service,
} from "~/v3/services/batchTriggerV3.server";
import { OutOfEntitlementError } from "~/v3/services/triggerTask.server";
import { sanitizeTriggerSource } from "~/utils/triggerSource";
import { HeadersSchema } from "./api.v1.tasks.$taskId.trigger";
import { determineRealtimeStreamsVersion } from "~/services/realtime/v1StreamsGlobal.server";
import { publicAccessTokenResponseHeaders } from "~/services/publicAccessTokenResponse.server";

const { action, loader } = createActionApiRoute(
  {
    headers: HeadersSchema.extend({
      "batch-processing-strategy": BatchProcessingStrategy.nullish(),
    }),
    body: BatchTriggerTaskV2RequestBody,
    allowJWT: true,
    maxContentLength: env.BATCH_TASK_PAYLOAD_MAXIMUM_SIZE,
    authorization: {
      action: "batchTrigger",
      // Each item in the batch is a distinct task — every one must be
      // authorized, not just any one of them. `everyResource` flips
      // the auth check to AND semantics so a JWT scoped to taskA can't
      // submit a batch that also includes taskB / taskC.
      resource: (_, __, ___, body) =>
        everyResource(
          Array.from(new Set(body.items.map((i) => i.task))).map((id) => ({
            type: "tasks",
            id,
          }))
        ),
    },
    corsStrategy: "all",
  },
  async ({ body, headers, params, authentication, subject }) => {
    const allowStoredPayload = storedPayloadPointerPolicy(subject, authentication.environment);
    if (
      body.items.some(
        (item) =>
          item.options?.payloadType === "application/store" && !allowStoredPayload(item.payload)
      )
    ) {
      return json({ error: STORED_PAYLOAD_FORBIDDEN_ERROR }, { status: 403 });
    }

    if (!body.items.length) {
      return json({ error: "Batch cannot be triggered with no items" }, { status: 400 });
    }

    // Check the there are fewer than MAX_BATCH_V2_TRIGGER_ITEMS items
    if (body.dependentAttempt) {
      if (body.items.length > env.MAX_BATCH_AND_WAIT_V2_TRIGGER_ITEMS) {
        return json(
          {
            error: `Batch size of ${body.items.length} is too large. Maximum allowed batch size is ${env.MAX_BATCH_AND_WAIT_V2_TRIGGER_ITEMS} when batchTriggerAndWait.`,
          },
          { status: 400 }
        );
      }
    } else {
      if (body.items.length > env.MAX_BATCH_V2_TRIGGER_ITEMS) {
        return json(
          {
            error: `Batch size of ${body.items.length} is too large. Maximum allowed batch size is ${env.MAX_BATCH_V2_TRIGGER_ITEMS}.`,
          },
          { status: 400 }
        );
      }
    }

    const {
      "idempotency-key": idempotencyKey,
      "idempotency-key-ttl": idempotencyKeyTTL,
      "trigger-version": triggerVersion,
      "x-trigger-span-parent-as-link": spanParentAsLink,
      "x-trigger-worker": isFromWorker,
      "x-trigger-client": triggerClient,
      "x-trigger-engine-version": _engineVersion,
      "batch-processing-strategy": batchProcessingStrategy,
      "x-trigger-realtime-streams-version": realtimeStreamsVersion,
      "x-trigger-source": triggerSourceHeader,
      traceparent,
      tracestate,
    } = headers;

    const oneTimeUseToken = await getOneTimeUseToken(authentication);

    logger.debug("Batch trigger request", {
      idempotencyKey,
      idempotencyKeyTTL,
      triggerVersion,
      spanParentAsLink,
      isFromWorker,
      triggerClient,
      traceparent,
      tracestate,
      batchProcessingStrategy,
    });

    const traceContext =
      traceparent && isFromWorker // If the request is from a worker, we should pass the trace context
        ? { traceparent, tracestate }
        : undefined;

    // By default, the idempotency key expires in 30 days
    const idempotencyKeyExpiresAt =
      resolveIdempotencyKeyTTL(idempotencyKeyTTL) ??
      new Date(Date.now() + 24 * 60 * 60 * 1000 * 30);

    // Before anything is created, so a missing key answers 503 instead of orphaning the result.
    await ensureServerSigningKeys(authentication.environment, authentication);
    const service = new BatchTriggerV3Service(batchProcessingStrategy ?? undefined);

    try {
      const batch = await service.call(authentication.environment, body, {
        idempotencyKey: idempotencyKey ?? undefined,
        idempotencyKeyExpiresAt,
        triggerVersion: triggerVersion ?? undefined,
        traceContext,
        spanParentAsLink: spanParentAsLink === 1,
        oneTimeUseToken,
        realtimeStreamsVersion: determineRealtimeStreamsVersion(
          realtimeStreamsVersion ?? undefined,
          authentication.environment.organization.streamBasinName
        ),
        triggerSource: isFromWorker ? "sdk" : (sanitizeTriggerSource(triggerSourceHeader) ?? "api"),
        triggerAction: "trigger",
      });

      const $responseHeaders = await publicAccessTokenResponseHeaders({
        environment: authentication.environment,
        scopes: [`read:batch:${batch.id}`],
        expirationTime: "1h",
        source: authentication,
      });

      return json(batch, { status: 202, headers: $responseHeaders });
    } catch (error) {
      // Customer-facing validation/quota failures (invalid batch shape,
      // entitlements exhausted). The handler returns 422 with the message;
      // system handles it gracefully, no alert needed.
      if (error instanceof ServiceValidationError) {
        logger.warn("Batch trigger error", {
          error: error.message,
          environmentId: authentication.environment.id,
        });
        return json({ error: error.message }, { status: 422 });
      }
      if (error instanceof OutOfEntitlementError) {
        logger.warn("Batch trigger error", {
          error: error.message,
          environmentId: authentication.environment.id,
        });
        return json({ error: error.message }, { status: 422 });
      }

      logger.error("Batch trigger error", {
        error: {
          message: (error as Error).message,
          stack: (error as Error).stack,
        },
        environmentId: authentication.environment.id,
      });

      if (error instanceof Error) {
        return json(
          { error: "Something went wrong" },
          { status: 500, headers: { "x-should-retry": "false" } }
        );
      }

      return json({ error: "Something went wrong" }, { status: 500 });
    }
  }
);

export { action, loader };
