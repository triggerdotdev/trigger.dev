import { json } from "@remix-run/server-runtime";
import {
  CreateSessionStreamWaitpointRequestBody,
  type CreateSessionStreamWaitpointResponseBody,
} from "@trigger.dev/core/v3";
import { parseWaitpointId, WaitpointId } from "@trigger.dev/core/v3/isomorphic";
import { z } from "zod";
import { $replica } from "~/db.server";
import { processStreamWaitpointCompletionPacket } from "~/runEngine/concerns/waitpointCompletionPacket.server";
import { runStore } from "~/v3/runStore.server";
import { createWaitpointTag, MAX_TAGS_PER_WAITPOINT } from "~/models/waitpointTag.server";
import {
  canonicalSessionAddressingKey,
  isSessionFriendlyIdForm,
  resolveSessionByIdOrExternalId,
  sessionRowKeys,
} from "~/services/realtime/sessions.server";
import { S2RealtimeStreams } from "~/services/realtime/s2realtimeStreams.server";
import {
  appendedRecord,
  nativeSessionWaiterPacket,
  sessionRecordOutput,
  sessionWaiterOutput,
} from "~/services/realtime/sessionChannelAppend.server";
import { sessionStreamResources } from "~/services/realtime/sessionChannels.server";
import { getRealtimeStreamInstance } from "~/services/realtime/v1StreamsGlobal.server";
import {
  addSessionStreamWaitpoint,
  removeSessionStreamWaitpoint,
} from "~/services/sessionStreamWaitpointCache.server";
import {
  anyResource,
  createActionApiRoute,
  scopeAuthorizationError,
} from "~/services/routeBuilders/apiBuilder.server";
import { keyedWaitpointBudgetResponse } from "~/services/routeBuilders/keyedWaitpointBudget.server";
import { logger } from "~/services/logger.server";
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
    body: CreateSessionStreamWaitpointRequestBody,
    maxContentLength: 1024 * 10, // 10KB
    method: "POST",
    authorization: {
      action: "write",
      resource: (params) => ({ type: "runs", id: params.runFriendlyId }),
    },
  },
  async ({ authentication, body, params, ability }) => {
    if (body.io === "in" && authentication.type !== "PRIVATE") {
      return json(
        { error: "Reading the in channel requires secret key authentication" },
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

      // Row-optional addressing — see the .out / .in.append handlers.
      // The waitpoint cache + S2 stream key derive from the row's
      // canonical identity (externalId if set, else friendlyId), so
      // the agent's wait registration and the append-side drain
      // converge regardless of which URL form each side used.
      const maybeSession = await resolveSessionByIdOrExternalId(
        $replica,
        authentication.environment.id,
        body.session
      );

      if (!maybeSession && isSessionFriendlyIdForm(body.session)) {
        return json({ error: "Session not found" }, { status: 404 });
      }

      const addressingKey = canonicalSessionAddressingKey(maybeSession, body.session);
      const sessionKeys = new Set([addressingKey]);
      if (maybeSession) {
        for (const key of sessionRowKeys(maybeSession)) sessionKeys.add(key);
      }
      const resources = sessionStreamResources(body.io, sessionKeys);
      if (!ability.can("read", resources)) {
        return json(
          { error: scopeAuthorizationError("read", anyResource(resources)) },
          { status: 403 }
        );
      }

      const idempotencyKeyExpiresAt = body.idempotencyKeyTTL
        ? resolveIdempotencyKeyTTL(body.idempotencyKeyTTL)
        : undefined;

      const timeout = await parseDelay(body.timeout);
      if (isDelayTooFarInFuture(body.timeout, timeout)) {
        return json({ error: "Timeout is too far in the future" }, { status: 400 });
      }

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
      // run's session-stream waitpoint lands on the run's DB and its block edge resolves.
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

      // Register the waitpoint on the session channel so the next
      // append fires it. Keyed by (environmentId, addressingKey, io) — the
      // canonical string for the row, scoped to the environment because
      // externalIds are only unique per environment. The append handler
      // drains by the same key, so writers and readers converge regardless
      // of which URL form the agent vs. the appending caller used.
      const ttlMs = timeout ? timeout.getTime() - Date.now() : undefined;
      await addSessionStreamWaitpoint(
        authentication.environment.id,
        addressingKey,
        body.io,
        result.waitpoint.id,
        ttlMs && ttlMs > 0 ? ttlMs : undefined,
        { outputFormat: body.outputFormat }
      );

      // Race-check. If a record landed on the channel before this
      // .wait() call, complete the waitpoint synchronously with that data
      // and remove the pending registration.
      if (!result.isCached) {
        try {
          // Match the writer's basin resolution exactly: session if the
          // row exists, otherwise the org so we look at the same basin a
          // fresh row would be stamped with. Mirrors the PUT/GET sister
          // routes in `realtime.v1.sessions.$session.$io.ts`.
          const realtimeStream = getRealtimeStreamInstance(authentication.environment, "v2", {
            session: maybeSession,
            organization: maybeSession ? null : authentication.environment.organization,
          });

          if (realtimeStream instanceof S2RealtimeStreams) {
            const records = await realtimeStream.readSessionStreamRecords(
              addressingKey,
              body.io,
              body.lastSeqNum
            );

            if (records.length > 0) {
              const record = records[0]!;
              const storeDateTime =
                (await engine.waitpointSystem.isWaitpointStoreEnabled(
                  authentication.environment.organization.id
                )) &&
                (result.waitpoint.type === "DATETIME" || result.waitpoint.type === "MANUAL") &&
                parseWaitpointId(result.waitpoint.id).format !== "legacy";
              const recordOutput =
                body.outputFormat === "record"
                  ? sessionRecordOutput(record.data, appendedRecord(record.seqNum, record.id))
                  : undefined;
              const packet = storeDateTime
                ? await nativeSessionWaiterPacket(
                    record.data,
                    recordOutput,
                    body.outputFormat,
                    () =>
                      processStreamWaitpointCompletionPacket(
                        result.waitpoint.id,
                        record.data,
                        authentication.environment
                      )
                  )
                : sessionWaiterOutput(record.data, recordOutput, body.outputFormat);

              const completionInput: Parameters<typeof engine.completeWaitpoint>[0] = {
                id: result.waitpoint.id,
                output: {
                  value: packet.data!,
                  type: packet.dataType,
                  isError: false,
                },
                organizationId: authentication.environment.organization.id,
              };
              if (storeDateTime) completionInput.onlyIfPending = true;
              await engine.completeWaitpoint(completionInput);

              await removeSessionStreamWaitpoint(
                authentication.environment.id,
                addressingKey,
                body.io,
                result.waitpoint.id
              );
            }
          }
        } catch (error) {
          // Non-fatal: pending registration stays in Redis; the next append
          // will complete the waitpoint via the append handler path. Log so
          // a broken race-check doesn't silently degrade to timeout-only.
          logger.warn("session-stream wait race-check failed", {
            addressingKey,
            io: body.io,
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

      return json<CreateSessionStreamWaitpointResponseBody>({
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
      // Don't forward raw internal error messages (could leak Prisma/engine
      // details). Log server-side and return a generic 500.
      logger.error("Failed to create session-stream waitpoint", {
        error,
        environmentId: authentication.environment.id,
      });
      return json({ error: "Something went wrong" }, { status: 500 });
    }
  }
);

export { action, loader };
