import { json } from "@remix-run/server-runtime";
import { z } from "zod";
import {
  CreateInputStreamWaitpointRequestBody,
  type CreateInputStreamWaitpointResponseBody,
} from "@trigger.dev/core/v3";
import { parseWaitpointId, WaitpointId } from "@trigger.dev/core/v3/isomorphic";
import { $replica } from "~/db.server";
import { processStreamWaitpointCompletionPacket } from "~/runEngine/concerns/waitpointCompletionPacket.server";
import { runStore } from "~/v3/runStore.server";
import { createWaitpointTag, MAX_TAGS_PER_WAITPOINT } from "~/models/waitpointTag.server";
import {
  deleteInputStreamWaitpoint,
  setInputStreamWaitpoint,
} from "~/services/inputStreamWaitpointCache.server";
import { logger } from "~/services/logger.server";
import { getRealtimeStreamInstance } from "~/services/realtime/v1StreamsGlobal.server";
import {
  anyResource,
  createActionApiRoute,
  scopeAuthorizationError,
} from "~/services/routeBuilders/apiBuilder.server";
import { keyedWaitpointBudgetResponse } from "~/services/routeBuilders/keyedWaitpointBudget.server";
import { isDelayTooFarInFuture, parseDelay } from "~/utils/delays";
import {
  resolveIdempotencyKeyTTL,
  resolveRunWaitpointIdempotencyKey,
} from "~/utils/idempotencyKeys.server";
import { engine } from "~/v3/runEngine.server";
import { ServiceValidationError } from "~/v3/services/baseService.server";

const ParamsSchema = z.object({
  runFriendlyId: z.string(),
});

const { action, loader } = createActionApiRoute(
  {
    params: ParamsSchema,
    body: CreateInputStreamWaitpointRequestBody,
    maxContentLength: 1024 * 10, // 10KB
    method: "POST",
    authorization: {
      action: "write",
      resource: (params) => ({ type: "runs", id: params.runFriendlyId }),
    },
  },
  async ({ authentication, body, params, ability }) => {
    // The waitpoint delivers the next input record, so the caller must be able to read input,
    // under the same run grant the input stream reader accepts.
    const inputReaders = [
      { type: "inputStreams", id: params.runFriendlyId },
      { type: "runs", id: params.runFriendlyId },
    ];
    if (!ability.can("read", inputReaders)) {
      return json(
        { error: scopeAuthorizationError("read", anyResource(inputReaders)) },
        { status: 403 }
      );
    }

    try {
      const where = {
        friendlyId: params.runFriendlyId,
        runtimeEnvironmentId: authentication.environment.id,
      };
      const args = {
        select: {
          id: true,
          friendlyId: true,
          realtimeStreamsVersion: true,
          streamBasinName: true,
        },
      };
      // Replica lag can null out a live run; a spurious 404 fails the .wait() registration on a run
      // that exists. Re-read the owning primary on a replica miss.
      const run =
        (await runStore.findRun(where, args, $replica)) ??
        (await runStore.findRunOnPrimary(where, args));

      if (!run) {
        return json({ error: "Run not found" }, { status: 404 });
      }

      const idempotencyKeyExpiresAt = body.idempotencyKeyTTL
        ? resolveIdempotencyKeyTTL(body.idempotencyKeyTTL)
        : undefined;

      const timeout = await parseDelay(body.timeout);
      if (isDelayTooFarInFuture(body.timeout, timeout)) {
        return json({ error: "Timeout is too far in the future" }, { status: 400 });
      }

      // Process tags (same pattern as api.v1.waitpoints.tokens.ts)
      const bodyTags = typeof body.tags === "string" ? [body.tags] : body.tags;

      if (bodyTags && bodyTags.length > MAX_TAGS_PER_WAITPOINT) {
        throw new ServiceValidationError(
          `Waitpoints can only have ${MAX_TAGS_PER_WAITPOINT} tags, you're trying to set ${bodyTags.length}.`
        );
      }

      if (bodyTags && bodyTags.length > 0) {
        for (const tag of bodyTags) {
          await createWaitpointTag({
            tag,
            environmentId: authentication.environment.id,
            projectId: authentication.environment.projectId,
          });
        }
      }

      // Create the waitpoint. Co-locate it with the owning run (run-ops split) so a run-ops id
      // run's input-stream waitpoint lands on the run's DB and its block edge resolves.
      const result = await engine.createManualWaitpoint({
        runId: run.id,
        environmentId: authentication.environment.id,
        projectId: authentication.environment.projectId,
        organizationId: authentication.environment.organization.id,
        idempotencyKey: resolveRunWaitpointIdempotencyKey(
          body.idempotencyKey,
          params.runFriendlyId,
          ability
        ),
        idempotencyKeyExpiresAt,
        timeout,
        tags: bodyTags,
      });

      // Cache the mapping in Redis for fast lookup from .send()
      const ttlMs = timeout ? timeout.getTime() - Date.now() : undefined;
      await setInputStreamWaitpoint(
        run.friendlyId,
        body.streamId,
        result.waitpoint.id,
        ttlMs && ttlMs > 0 ? ttlMs : undefined
      );

      // Check if data was already sent to this input stream (race condition handling).
      // If .send() landed before .wait(), the data is in the S2 stream but no waitpoint
      // existed to complete. We check from the client's last known position.
      if (!result.isCached) {
        try {
          const realtimeStream = getRealtimeStreamInstance(
            authentication.environment,
            run.realtimeStreamsVersion,
            { run }
          );

          const records = await realtimeStream.readRecords(
            run.friendlyId,
            `$trigger.input:${body.streamId}`,
            body.lastSeqNum
          );

          if (records.length > 0) {
            const record = records[0]!;

            // Record data is the raw user payload — no wrapper to unwrap
            const storeDateTime =
              (await engine.waitpointSystem.isWaitpointStoreEnabled(
                authentication.environment.organization.id
              )) &&
              (result.waitpoint.type === "DATETIME" || result.waitpoint.type === "MANUAL") &&
              parseWaitpointId(result.waitpoint.id).format !== "legacy";
            const packet = storeDateTime
              ? await processStreamWaitpointCompletionPacket(
                  result.waitpoint.id,
                  record.data,
                  authentication.environment
                )
              : undefined;
            const completionInput: Parameters<typeof engine.completeWaitpoint>[0] = {
              id: result.waitpoint.id,
              output: {
                value: packet ? packet.data! : record.data,
                type: packet ? packet.dataType : "application/json",
                isError: false,
              },
              organizationId: authentication.environment.organization.id,
            };
            if (storeDateTime) completionInput.onlyIfPending = true;
            await engine.completeWaitpoint(completionInput);

            // Clean up the Redis cache since we completed it ourselves
            await deleteInputStreamWaitpoint(run.friendlyId, body.streamId, result.waitpoint.id);
          }
        } catch (error) {
          // Non-fatal: if the S2 check fails, the waitpoint is still PENDING.
          // The next .send() will complete it via the Redis cache path.
          logger.warn("input-stream wait race-check failed", {
            runId: run.friendlyId,
            streamId: body.streamId,
            waitpointId: WaitpointId.toFriendlyId(result.waitpoint.id),
            error,
            environmentId: authentication.environment.id,
          });
        }
      }

      const waitpointId = WaitpointId.toFriendlyId(result.waitpoint.id);
      const isBlocked = !ability.can("read", { type: "waitpoints", id: waitpointId });
      // Callers without waitpoint access must block through this run-authorized operation.
      if (isBlocked) {
        await engine.blockRunWithWaitpoint({
          runId: run.id,
          waitpoints: result.waitpoint.id,
          projectId: authentication.environment.projectId,
          organizationId: authentication.environment.organization.id,
          expectedEnvironmentId: authentication.environment.id,
        });
      }

      return json<CreateInputStreamWaitpointResponseBody>({
        waitpointId,
        isCached: result.isCached,
        ...(isBlocked ? { isBlocked: true } : {}),
      });
    } catch (error) {
      if (error instanceof ServiceValidationError) {
        return json({ error: error.message }, { status: 422 });
      }
      // Expected under load and retryable, so it is not reported as an error.
      const busy = keyedWaitpointBudgetResponse(error, {
        environmentId: authentication.environment.id,
      });
      if (busy) return busy;

      logger.error("Failed to create input-stream waitpoint", {
        error,
        environmentId: authentication.environment.id,
      });
      return json({ error: "Something went wrong" }, { status: 500 });
    }
  }
);

export { action, loader };
