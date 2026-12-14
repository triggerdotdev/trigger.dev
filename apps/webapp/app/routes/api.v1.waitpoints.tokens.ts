import { json } from "@remix-run/server-runtime";
import {
  CreateWaitpointTokenRequestBody,
  type CreateWaitpointTokenResponseBody,
} from "@trigger.dev/core/v3";
import { WaitpointId } from "@trigger.dev/core/v3/isomorphic";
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
import { resolveIdempotencyKeyTTL } from "~/utils/idempotencyKeys.server";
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

const { action } = createActionApiRoute(
  {
    body: CreateWaitpointTokenRequestBody,
    maxContentLength: 1024 * 10, // 10KB
    method: "POST",
    authorization: {
      action: "write",
      resource: () => ({ type: "waitpoints" }),
    },
  },
  async ({ authentication, body }) => {
    // Before anything is created, so a missing key answers 503 instead of orphaning the waitpoint.
    await ensureServerSigningKeys(authentication.environment, authentication, {
      callbackUrl: true,
    });
    try {
      const idempotencyKeyExpiresAt = body.idempotencyKeyTTL
        ? resolveIdempotencyKeyTTL(body.idempotencyKeyTTL)
        : undefined;

      const timeout = await parseDelay(body.timeout);
      if (isDelayTooFarInFuture(body.timeout, timeout)) {
        return json({ error: "Timeout is too far in the future" }, { status: 400 });
      }

      // A token (and its tags) has no owning run, so it can't co-locate. Resolve the env mint kind so a
      // minted-new env creates them on the run-ops DB (NEW) instead of defaulting to the draining LEGACY
      // DB by their cuid id-shape.
      const mintKind = await resolveRunIdMintKind({
        organizationId: authentication.environment.organizationId,
        id: authentication.environment.id,
        orgFeatureFlags: orgFlags(authentication.environment.organization),
      });
      const residency = mintKind === "runOpsId" ? "NEW" : "LEGACY";

      // No extra query: the org flags are already loaded on the authenticated env.
      const standaloneShardKey =
        mintKind === "runOpsId"
          ? await resolveMintShard({
              id: authentication.environment.id,
              orgFeatureFlags: orgFlags(authentication.environment.organization),
            })
          : undefined;

      //upsert tags
      let tags: { id: string; name: string }[] = [];
      const bodyTags = typeof body.tags === "string" ? [body.tags] : body.tags;

      if (bodyTags && bodyTags.length > MAX_TAGS_PER_WAITPOINT) {
        throw new ServiceValidationError(
          `Waitpoints can only have ${MAX_TAGS_PER_WAITPOINT} tags, you're trying to set ${bodyTags.length}.`
        );
      }

      if (bodyTags && bodyTags.length > 0) {
        for (const tag of bodyTags) {
          const tagRecord = await createWaitpointTag({
            tag,
            environmentId: authentication.environment.id,
            projectId: authentication.environment.projectId,
            residency,
            shardKey: standaloneShardKey,
          });
          if (tagRecord) {
            tags.push(tagRecord);
          }
        }
      }

      const result = await engine.createManualWaitpoint({
        environmentId: authentication.environment.id,
        projectId: authentication.environment.projectId,
        organizationId: authentication.environment.organization.id,
        idempotencyKey: body.idempotencyKey,
        idempotencyKeyExpiresAt,
        timeout,
        tags: bodyTags,
        standaloneResidency: residency,
        standaloneShardKey,
        standaloneStoreEligible: waitpointStoreStandaloneTokensEnabled(
          orgFlags(authentication.environment.organization),
          globalFlagsRegistry.current()
        ),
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
            (await engine.waitpointSystem.isWaitpointStoreEnabled(
              authentication.environment.organization.id
            ))
              ? { environmentId: authentication.environment.id }
              : undefined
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
