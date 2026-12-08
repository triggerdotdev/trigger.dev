import { json } from "@remix-run/server-runtime";
import { type RetrieveSessionResponseBody, UpdateSessionRequestBody } from "@trigger.dev/core/v3";
import {
  Prisma,
  hasReservedPrismaJsonKey,
  reservedPrismaJsonKeyMessage,
} from "@trigger.dev/database";
import type { RbacResource } from "@trigger.dev/plugins";
import { z } from "zod";
import { $replica, prisma } from "~/db.server";
import {
  UNSTORABLE_TEXT_MESSAGE,
  hasUnstorableText,
  isDecimalTagError,
  isJsonTooDeeplyNestedError,
  isUnstorableTextError,
} from "~/utils/prismaErrors";
import {
  SessionTriggerConfigSchema,
  sessionPinsInEffect,
} from "~/services/realtime/sessionRunManager.server";
import {
  resolveSessionByIdOrExternalId,
  serializeSessionWithFriendlyRunId,
} from "~/services/realtime/sessions.server";
import { reservedMetadataError, sessionUpdateData } from "~/services/realtime/sessionWrites.server";
import {
  anyResource,
  createActionApiRoute,
  createLoaderApiRoute,
} from "~/services/routeBuilders/apiBuilder.server";
import {
  acceptsSandboxedAgentGrants,
  sandboxedAgentGrantResource,
} from "~/services/realtime/sandboxedAgentGrants.server";

const ParamsSchema = z.object({
  session: z.string(),
});

export const loader = createLoaderApiRoute(
  {
    params: ParamsSchema,
    allowJWT: true,
    corsStrategy: "all",
    findResource: async (params, auth, _searchParams, subject) => {
      const session = await resolveSessionByIdOrExternalId(
        $replica,
        auth.environment.id,
        params.session
      );
      return session
        ? { session, sandboxedAgent: acceptsSandboxedAgentGrants(subject, auth) }
        : undefined;
    },
    authorization: {
      action: "read",
      // Multi-key: a session is addressable by both friendlyId and (when set)
      // externalId. A JWT scoped to either id grants access; type-level
      // `read:sessions` (no id) matches both elements; `read:all` / `admin`
      // bypass via the JWT ability's wildcard branches. A sandbox run token may
      // instead hold `sessionPins` for the session it was started for, which
      // reads only the version pins.
      resource: ({ session, sandboxedAgent }) =>
        anyResource([
          ...sessionReadResources(session),
          ...(sandboxedAgent ? [sandboxedAgentGrantResource("sessionPins", session)] : []),
        ]),
    },
  },
  async ({ resource: { session }, authentication, ability }) => {
    const body = await serializeSessionWithFriendlyRunId(session);
    // A pin below the skew protection threshold is ignored when runs start, so it reads as unset:
    // an agent that follows the pin would otherwise ask for a deployment it is never given.
    const stored = SessionTriggerConfigSchema.safeParse(session.triggerConfig);
    if (stored.success) {
      const inEffect = await sessionPinsInEffect(
        stored.data,
        authentication.environment,
        session.taskIdentifier
      );
      if (inEffect !== stored.data && body.triggerConfig) {
        body.triggerConfig = {
          ...body.triggerConfig,
          lockToVersion: inEffect.lockToVersion,
          externalDeploymentId: inEffect.externalDeploymentId,
        };
      }
    }
    if (!ability.can("read", sessionReadResources(session))) {
      return json<RetrieveSessionResponseBody>(pinsOnly(body));
    }
    return json<RetrieveSessionResponseBody>(body);
  }
);

function sessionReadResources(session: {
  friendlyId: string;
  externalId: string | null;
}): RbacResource[] {
  return [session.friendlyId, session.externalId]
    .filter((id): id is string => !!id)
    .map((id) => ({ type: "sessions", id }));
}

/** The session with everything but its identity and version pins left empty. */
function pinsOnly(body: RetrieveSessionResponseBody): RetrieveSessionResponseBody {
  return {
    ...body,
    tags: [],
    metadata: null,
    triggerConfig: body.triggerConfig && {
      basePayload: {},
      lockToVersion: body.triggerConfig.lockToVersion,
      externalDeploymentId: body.triggerConfig.externalDeploymentId,
    },
  };
}

const { action } = createActionApiRoute(
  {
    params: ParamsSchema,
    body: UpdateSessionRequestBody,
    maxContentLength: 1024 * 32,
    method: "PATCH",
    allowJWT: true,
    corsStrategy: "all",
    authorization: {
      action: "admin",
      resource: (params) => ({ type: "sessions", id: params.session }),
    },
  },
  async ({ authentication, params, body }) => {
    const existing = await resolveSessionByIdOrExternalId(
      $replica,
      authentication.environment.id,
      params.session
    );

    if (!existing) {
      return json({ error: "Session not found" }, { status: 404 });
    }

    // The externalId is the canonical addressing key once set: the S2
    // stream names, the waitpoint cache key, and the minted session PAT
    // scope all derive from it. Re-keying a session would orphan its
    // streams (the chat goes silent) and invalidate the PAT's scope, so
    // reject any change. Same-value PATCHes stay idempotent.
    if (body.externalId !== undefined && body.externalId !== existing.externalId) {
      return json(
        {
          error:
            "externalId cannot be changed after creation; close this session and create a new one with the desired externalId",
        },
        { status: 422 }
      );
    }

    const reserved = reservedMetadataError(body.metadata, existing.metadata);
    if (reserved) {
      return json({ error: reserved }, { status: 422 });
    }
    if (hasReservedPrismaJsonKey(body.metadata)) {
      return json({ error: reservedPrismaJsonKeyMessage("metadata") }, { status: 400 });
    }

    try {
      const updated = await prisma.session.update({
        where: { id: existing.id },
        data: sessionUpdateData(body, existing),
      });

      return json<RetrieveSessionResponseBody>(await serializeSessionWithFriendlyRunId(updated));
    } catch (error) {
      // A duplicate externalId in the same environment violates the
      // `(runtimeEnvironmentId, externalId)` unique constraint. Surface that
      // as a 409 rather than a generic 500.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002" &&
        Array.isArray((error.meta as { target?: string[] })?.target) &&
        ((error.meta as { target?: string[] }).target ?? []).includes("externalId")
      ) {
        return json(
          { error: "A session with this externalId already exists in this environment" },
          { status: 409 }
        );
      }
      // Prisma refused the caller's JSON before writing anything.
      if (isJsonTooDeeplyNestedError(error)) {
        return json({ error: "metadata is too deeply nested" }, { status: 400 });
      }
      if (isDecimalTagError(error, body.metadata)) {
        return json({ error: "metadata is not valid JSON for storage" }, { status: 400 });
      }
      if (isUnstorableTextError(error)) {
        return json(
          {
            error: hasUnstorableText(body.metadata)
              ? "metadata is not valid JSON for storage"
              : UNSTORABLE_TEXT_MESSAGE,
          },
          { status: 400 }
        );
      }
      throw error;
    }
  }
);

export { action };
