import { type ActionFunctionArgs, json } from "@remix-run/server-runtime";
import { MAX_INLINE_COMPLETION_OUTPUT_BYTES } from "@internal/run-engine";
import type { CompleteWaitpointTokenResponseBody } from "@trigger.dev/core/v3";
import { WaitpointId } from "@trigger.dev/core/v3/isomorphic";
import { z } from "zod";
import { env } from "~/env.server";
import { jsonBodyPacket } from "~/runEngine/concerns/jsonBodyPacket.server";
import { processWaitpointCompletionPacket } from "~/runEngine/concerns/waitpointCompletionPacket.server";
import type { Waitpoint } from "@trigger.dev/database";
import { resolveScopedWaitpointCallback } from "~/services/scopedWaitpointCallback.server";
import { serverHttpCallbackKey, verifyHttpCallbackHash } from "~/services/httpCallback.server";
import { EnvironmentKeyUnavailableError } from "~/services/environmentEncryption/wrapping.server";
import { logger } from "~/services/logger.server";
import { unroutableIdResponse } from "~/services/routeBuilders/unroutableId.server";
import { controlPlaneResolver } from "~/v3/runOpsMigration/controlPlaneResolver.server";
import { engine } from "~/v3/runEngine.server";
import { runStore } from "~/v3/runStore.server";
import { completionGuard } from "~/v3/waitpointCompletionGuard.server";
import { orgFlags } from "~/v3/featureFlags.server";

const paramsSchema = z.object({
  waitpointFriendlyId: z.string(),
  hash: z.string(),
});

export async function action({ request, params }: ActionFunctionArgs) {
  if (request.method.toUpperCase() !== "POST") {
    return json({ error: "Method not allowed" }, { status: 405, headers: { Allow: "POST" } });
  }

  const contentLength = request.headers.get("content-length");
  if (!contentLength) {
    return json({ error: "Content-Length header is required" }, { status: 411 });
  }

  if (parseInt(contentLength) > env.TASK_PAYLOAD_MAXIMUM_SIZE) {
    return json({ error: "Request body too large" }, { status: 413 });
  }

  const { waitpointFriendlyId, hash } = paramsSchema.parse(params);
  const waitpointId = WaitpointId.toId(waitpointFriendlyId);

  try {
    let waitpoint: Pick<Waitpoint, "id" | "status" | "environmentId"> | null;
    let environment: Awaited<ReturnType<typeof controlPlaneResolver.resolveAuthenticatedEnv>>;
    // Anonymous callbacks must identify the signed scope before a trusted organization exists.
    // Ordinary legacy hashes retain their original lookup/authentication path without ID parsing.
    const storeDateTime = hash.startsWith("wp1.");
    if (storeDateTime) {
      const resolved = await resolveScopedWaitpointCallback(waitpointId, hash, {
        isWaitpointStoreEnabled: (organizationId) =>
          engine.waitpointSystem.isWaitpointStoreEnabled(organizationId),
        resolveEnvironment: (id) => controlPlaneResolver.resolveAuthenticatedEnv(id),
        serverCallbackKey: serverHttpCallbackKey,
        getWaitpoint: (scope) => engine.getStoreDateTimeWaitpoint(scope),
      });
      if ("error" in resolved) return json({ error: resolved.error }, { status: resolved.status });
      ({ waitpoint, environment } = resolved);
    } else {
      // Resolve wherever the waitpoint resides. The store routes by the waitpoint id's residency
      // (id-shape) and probes both run-ops DBs, so a token on either store resolves; the env is
      // resolved below from the row via the control-plane resolver.
      waitpoint = await runStore.findWaitpoint({
        where: {
          id: waitpointId,
        },
        select: { id: true, status: true, environmentId: true },
      });

      if (!waitpoint) {
        // Read-your-writes: a token whose callback fires right after mint may not have replicated
        // yet. Re-read the owning primary before 404ing (mirrors complete.ts's primary fallback).
        waitpoint = await runStore.findWaitpointOnPrimary({
          where: { id: waitpointId },
          select: { id: true, status: true, environmentId: true },
        });
      }

      if (!waitpoint) {
        return json({ error: "Waitpoint not found" }, { status: 404 });
      }

      environment = await controlPlaneResolver.resolveAuthenticatedEnv(waitpoint.environmentId);

      if (!environment) {
        return json({ error: "Waitpoint not found" }, { status: 404 });
      }

      if (
        // URLs signed with the root key, checked first because it needs no decryption.
        !verifyHttpCallbackHash(
          waitpoint.id,
          hash,
          environment.parentEnvironment?.apiKey ?? environment.apiKey
        ) &&
        // Keep callback URLs issued with a branch key before run-token auth was normalized.
        !(
          environment.parentEnvironment &&
          verifyHttpCallbackHash(waitpoint.id, hash, environment.apiKey)
        ) &&
        !(await verifiesWithServerKey(environment, (key) =>
          verifyHttpCallbackHash(waitpoint!.id, hash, key)
        ))
      ) {
        return json({ error: "Invalid URL, hash doesn't match" }, { status: 401 });
      }
    }

    if (waitpoint.status === "COMPLETED") {
      return json<CompleteWaitpointTokenResponseBody>({
        success: true,
      });
    }

    // If the request body is not valid JSON, return an empty object
    const body = await request.json().catch(() => ({}));

    const stringifiedData = jsonBodyPacket(body);
    const pathPrefix = `${WaitpointId.toFriendlyId(waitpointId)}/http-callback`;
    const finalData = await processWaitpointCompletionPacket(
      stringifiedData,
      environment,
      // A losing native completion must not replace the object referenced by the winner.
      storeDateTime ? `${pathPrefix}/${crypto.randomUUID()}` : pathPrefix,
      storeDateTime ? MAX_INLINE_COMPLETION_OUTPUT_BYTES : undefined
    );

    const completionInput: Parameters<typeof engine.completeWaitpoint>[0] = {
      id: waitpointId,
      output: finalData.data
        ? { type: finalData.dataType, value: finalData.data, isError: false }
        : undefined,
      organizationId: environment.organization.id,
      ...completionGuard(orgFlags(environment.organization)),
    };
    if (storeDateTime) completionInput.onlyIfPending = true;
    const _result = await engine.completeWaitpoint(completionInput);

    return json<CompleteWaitpointTokenResponseBody>(
      {
        success: true,
      },
      { status: 200 }
    );
  } catch (error) {
    if (error instanceof Response) return error;
    // The URL may be valid: the sender should retry once the key can be read.
    if (error instanceof EnvironmentKeyUnavailableError) {
      return json({ error: error.message }, { status: 503 });
    }

    // Same as the complete route: the waitpoint id comes off the URL, so an unconfigured shard
    // key is caller-supplied input and must answer 404 rather than 500. This route is a bare
    // Remix action, so the api-builder boundary never sees the error — answer it here.
    const unroutable = unroutableIdResponse(error);
    if (unroutable) {
      // Same reason as the complete route: a silent 404 would hide a dropped shard key.
      logger.warn("Unroutable waitpoint id on HTTP callback", {
        waitpointFriendlyId: params.waitpointFriendlyId,
        error: error instanceof Error ? error.message : error,
      });
      return unroutable;
    }

    logger.error("Failed to complete HTTP callback", { error });
    throw json({ error: "Failed to complete HTTP callback" }, { status: 500 });
  }
}

async function verifiesWithServerKey(
  environment: Parameters<typeof serverHttpCallbackKey>[0],
  verify: (key: string) => boolean
): Promise<boolean> {
  const key = await serverHttpCallbackKey(environment);
  return key !== undefined && verify(key);
}
