import { json } from "@remix-run/server-runtime";
import {
  CreateWaitpointTokenRequestBody,
  hasPinnedExecutionPolicy,
  type CreateWaitpointTokenResponseBody,
} from "@trigger.dev/core/v3";
import { WaitpointId } from "@trigger.dev/core/v3/isomorphic";
import { Ratelimit } from "@upstash/ratelimit";
import { RateLimiter } from "~/services/rateLimiter.server";
import { singleton } from "~/utils/singleton";
import { runStore } from "~/v3/runStore.server";
import { ensureServerSigningKeys } from "~/services/publicJwtSigning.server";
import { createWaitpointTag, MAX_TAGS_PER_WAITPOINT } from "~/models/waitpointTag.server";
import {
  ApiWaitpointListPresenter,
  ApiWaitpointListSearchParams,
} from "~/presenters/v3/ApiWaitpointListPresenter.server";
import {
  runOpsNewReplicaClient,
  runOpsLegacyReplica,
  runOpsSplitReadEnabled,
  type PrismaClientOrTransaction,
} from "~/db.server";
import { resolveRunIdMintKind } from "~/v3/engineVersion.server";
import { resolveMintShard } from "~/v3/runOpsMigration/runOpsMintShard.server";
import { logger } from "~/services/logger.server";
import { generateHttpCallbackUrl, httpCallbackKey } from "~/services/httpCallback.server";
import { publicAccessTokenResponseHeaders } from "~/services/publicAccessTokenResponse.server";
import {
  createActionApiRoute,
  createLoaderApiRoute,
} from "~/services/routeBuilders/apiBuilder.server";
import { keyedWaitpointBudgetResponse } from "~/services/routeBuilders/keyedWaitpointBudget.server";
import { isDelayTooFarInFuture, parseDelay } from "~/utils/delays";
import { withWaitpointUrlForAbility } from "~/utils/waitpointTokenUrl";
import { resolveIdempotencyKeyTTL, runTokenWaitpointKey } from "~/utils/idempotencyKeys.server";
import { engine } from "~/v3/runEngine.server";
import { globalFlagsRegistry } from "~/v3/globalFlagsRegistry.server";
import { waitpointStoreStandaloneTokensEnabled } from "~/v3/utils/waitpointStoreEnabled.server";
import { ServiceValidationError } from "~/v3/services/baseService.server";
import { orgFlags } from "~/v3/featureFlags.server";

export const loader = createLoaderApiRoute(
  {
    searchParams: ApiWaitpointListSearchParams,
    findResource: async () => 1, // This is a dummy function, we don't need to find a resource
    authorization: {
      action: "read",
      resource: () => ({ type: "waitpoints" }),
    },
  },
  async ({ searchParams, authentication, ability }) => {
    const presenter = new ApiWaitpointListPresenter(undefined, undefined, {
      runOpsNew: runOpsNewReplicaClient as unknown as PrismaClientOrTransaction,
      runOpsLegacyReplica: runOpsLegacyReplica as unknown as PrismaClientOrTransaction,
      splitEnabled: runOpsSplitReadEnabled,
    });
    const result = await presenter.call(authentication.environment, searchParams);

    return json({
      ...result,
      data: result.data.map((token) => withWaitpointUrlForAbility(ability, token)),
    });
  }
);

const MAX_RUN_WAITPOINT_DAYS = 30;
const RUN_WAITPOINT_REQUESTS_PER_DAY = 1_000;

const { action } = createActionApiRoute(
  {
    body: CreateWaitpointTokenRequestBody,
    maxContentLength: 1024 * 10, // 10KB
    method: "POST",
    authorization: {
      action: "write",
      resource: () => ({ type: "waitpoints" }),
      or: (subject) =>
        subject.type === "runToken"
          ? { action: "create", resource: { type: "waitpoints", id: subject.runId } }
          : undefined,
    },
  },
  async ({ authentication, body, subject, ability }) => {
    const { environment } = authentication;
    const flags = orgFlags(environment.organization);
    let ownerRunId: string | undefined;
    if (!ability.can("write", { type: "waitpoints" })) {
      if (subject.type !== "runToken") {
        return json({ error: "Run-owned waitpoints are unavailable" }, { status: 403 });
      }

      const limiter = singleton(
        "runWaitpointCreates",
        () =>
          new RateLimiter({
            keyPrefix: "run-waitpoint-creates",
            limiter: Ratelimit.fixedWindow(RUN_WAITPOINT_REQUESTS_PER_DAY, "1 d"),
            timeoutMs: 0,
          })
      );
      const limit = await limiter.limit(subject.runId);
      if (!limit.success) {
        return json(
          { error: "Too many waitpoint requests for this run" },
          {
            status: 429,
            headers: {
              "Retry-After": String(Math.max(1, Math.ceil((limit.reset - Date.now()) / 1000))),
            },
          }
        );
      }
      const run = await runStore.findRunOnPrimary(
        { friendlyId: subject.runId, runtimeEnvironmentId: environment.id },
        { select: { id: true, annotations: true, attemptNumber: true, status: true } }
      );
      if (
        !run ||
        run.status !== "EXECUTING" ||
        run.attemptNumber !== subject.attemptNumber ||
        !hasPinnedExecutionPolicy(run.annotations)
      ) {
        return json({ error: "Expected an active sandbox attempt" }, { status: 403 });
      }
      ownerRunId = run.id;
    }

    // Before anything is created, so a missing key answers 503 instead of orphaning the waitpoint.
    await ensureServerSigningKeys(authentication.environment, authentication, {
      callbackUrl: true,
    });
    try {
      let idempotencyKeyExpiresAt = body.idempotencyKeyTTL
        ? resolveIdempotencyKeyTTL(body.idempotencyKeyTTL)
        : undefined;

      let timeout = await parseDelay(body.timeout);
      if (isDelayTooFarInFuture(body.timeout, timeout)) {
        return json({ error: "Timeout is too far in the future" }, { status: 400 });
      }

      if (ownerRunId) {
        const now = Date.now();
        const latest = new Date(now + MAX_RUN_WAITPOINT_DAYS * 24 * 60 * 60 * 1000);
        if (body.timeout === undefined) timeout = latest;
        if (!timeout || timeout.getTime() <= now || timeout > latest) {
          return json(
            { error: `Expected a timeout within ${MAX_RUN_WAITPOINT_DAYS} days` },
            { status: 400 }
          );
        }
        if (body.idempotencyKey !== undefined) {
          if (!body.idempotencyKey)
            return json({ error: "Expected a nonempty idempotency key" }, { status: 400 });
          if (body.idempotencyKeyTTL === undefined) idempotencyKeyExpiresAt = latest;
          if (
            !idempotencyKeyExpiresAt ||
            idempotencyKeyExpiresAt.getTime() <= now ||
            idempotencyKeyExpiresAt > latest
          ) {
            return json(
              { error: `Expected an idempotency key TTL within ${MAX_RUN_WAITPOINT_DAYS} days` },
              { status: 400 }
            );
          }
        }
      }

      const bodyTags = typeof body.tags === "string" ? [body.tags] : body.tags;

      if (bodyTags && bodyTags.length > MAX_TAGS_PER_WAITPOINT) {
        throw new ServiceValidationError(
          `Waitpoints can only have ${MAX_TAGS_PER_WAITPOINT} tags, you're trying to set ${bodyTags.length}.`
        );
      }

      // The tag catalogue and standalone tokens follow the environment, not the owning run.
      const mint = {
        organizationId: environment.organizationId,
        id: environment.id,
        orgFeatureFlags: flags,
      };
      const useNew =
        (!ownerRunId || !!bodyTags?.length) && (await resolveRunIdMintKind(mint)) === "runOpsId";
      const residency = useNew ? "NEW" : "LEGACY";
      const shardKey = useNew ? await resolveMintShard(mint) : undefined;

      if (bodyTags && bodyTags.length > 0) {
        for (const tag of bodyTags) {
          await createWaitpointTag({
            tag,
            environmentId: authentication.environment.id,
            projectId: authentication.environment.projectId,
            residency,
            shardKey,
          });
        }
      }

      const result = await engine.createManualWaitpoint({
        environmentId: authentication.environment.id,
        projectId: authentication.environment.projectId,
        organizationId: authentication.environment.organization.id,
        ownerRunId,
        idempotencyKey:
          ownerRunId && body.idempotencyKey
            ? runTokenWaitpointKey(ownerRunId, body.idempotencyKey)
            : body.idempotencyKey,
        idempotencyKeyExpiresAt,
        timeout,
        tags: bodyTags,
        ...(!ownerRunId && {
          standaloneResidency: residency,
          standaloneShardKey: shardKey,
          standaloneStoreEligible: waitpointStoreStandaloneTokensEnabled(
            flags,
            globalFlagsRegistry.current()
          ),
        }),
      });

      const waitpointId = WaitpointId.toFriendlyId(result.waitpoint.id);
      const $responseHeaders = await publicAccessTokenResponseHeaders({
        environment: authentication.environment,
        scopes: [`write:waitpoints:${waitpointId}`],
        expirationTime: "24h",
        source: authentication,
      });

      return json<CreateWaitpointTokenResponseBody>(
        {
          id: waitpointId,
          isCached: result.isCached,
          url: generateHttpCallbackUrl(
            result.waitpoint.id,
            await httpCallbackKey(authentication.environment, authentication.environment.apiKey),
            { environmentId: authentication.environment.id }
          ),
        },
        { status: 200, headers: $responseHeaders }
      );
    } catch (error) {
      if (error instanceof ServiceValidationError) {
        return json({ error: error.message }, { status: 422 });
      }
      // Expected under load and retryable, so it is not reported as an error.
      const busy = keyedWaitpointBudgetResponse(error, {
        environmentId: authentication.environment.id,
      });
      if (busy) return busy;

      logger.error("Failed to create waitpoint token", {
        error,
        environmentId: authentication.environment.id,
      });
      return json({ error: "Something went wrong" }, { status: 500 });
    }
  }
);

export { action };
