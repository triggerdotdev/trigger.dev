import { json } from "@remix-run/server-runtime";
import {
  EndAndContinueSessionRequestBody,
  type EndAndContinueSessionResponseBody,
} from "@trigger.dev/core/v3";
import type { RbacResource } from "@trigger.dev/plugins";
import { z } from "zod";
import { $replica, prisma } from "~/db.server";
import { logger } from "~/services/logger.server";
import { swapSessionRun } from "~/services/realtime/sessionRunManager.server";
import { resolveSessionByIdOrExternalId } from "~/services/realtime/sessions.server";
import { anyResource, createActionApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import {
  acceptsSandboxedAgentGrants,
  sandboxedAgentGrantResource,
} from "~/services/realtime/sandboxedAgentGrants.server";
import { SESSION_RUN_REASONS } from "~/utils/sessionMove";
import { runStore } from "~/v3/runStore.server";

const ParamsSchema = z.object({
  session: z.string(),
});

/** True when `runId` is the session's current run, re-reading the primary if the replica disagrees. */
async function ownsSession(
  session: { id: string; currentRunId: string | null },
  runId: string
): Promise<boolean> {
  if (session.currentRunId === runId) return true;
  const fresh = await prisma.session.findFirst({
    where: { id: session.id },
    select: { currentRunId: true },
  });
  return fresh?.currentRunId === runId;
}

function sessionResources(
  urlKey: string,
  session: { friendlyId: string; externalId: string | null } | undefined
): RbacResource[] {
  const ids = new Set<string>([urlKey]);
  if (session) {
    ids.add(session.friendlyId);
    if (session.externalId) ids.add(session.externalId);
  }
  return [...ids].map((id) => ({ type: "sessions", id }));
}

// POST /api/v1/sessions/:session/end-and-continue
//
// Generic "the running run is exiting; please trigger a fresh one for
// this session and swap `currentRunId` to it" endpoint. The agent calls
// this from `chat.requestUpgrade` and other planned-handoff paths. The
// transport's `.out` SSE keeps streaming across the swap because S2 is
// keyed on the session, not the run — v1's last chunks land, v2's new
// chunks land on the same stream.
//
// Auth: `write:sessions:{ext}` — the running agent's internal API key
// (PRIVATE) bypasses authorization; a browser holding the session PAT
// can also reach this endpoint, which is fine: if you have the session
// PAT, you own the chat.
const { action, loader } = createActionApiRoute(
  {
    params: ParamsSchema,
    body: EndAndContinueSessionRequestBody,
    method: "POST",
    maxContentLength: 1024,
    allowJWT: true,
    corsStrategy: "all",
    // Resolved before authorization so the auth scope can expand to both
    // addressing forms (friendlyId + externalId). Handler reads the row
    // from `resource` instead of re-fetching.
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
      action: "write",
      // Multi-key: the session is addressable by URL param, friendlyId,
      // and externalId — a JWT scoped to any of them grants access.
      // Type-level `write:sessions` (no id) also matches; `write:all` /
      // `admin` bypass via the JWT ability's wildcard branches.
      // A sandbox run token may instead hold `sessionHandoffs` for the session it was started for.
      resource: (params, _, __, ___, resource) => {
        const resources = sessionResources(params.session, resource?.session);
        if (resource?.sandboxedAgent) {
          resources.push(sandboxedAgentGrantResource("sessionHandoffs", resource.session));
        }
        return anyResource(resources);
      },
    },
  },
  async ({ authentication, params, body, resource, ability, subject }) => {
    const session = resource?.session;
    if (!session) {
      // Unreachable — `findResource` 404s before this runs. Type narrow.
      return json({ error: "Session not found" }, { status: 404 });
    }

    // Through the narrow grant, a run can only hand over its own place in the session.
    const narrowGrant =
      subject.type === "runToken" &&
      !ability.can("write", sessionResources(params.session, session));
    if (narrowGrant && body.callingRunId !== subject.runId) {
      return json({ error: "A run can only hand over its own session run" }, { status: 403 });
    }

    if (session.closedAt) {
      return json({ error: "Cannot end-and-continue a closed session" }, { status: 400 });
    }

    if (session.expiresAt && session.expiresAt.getTime() < Date.now()) {
      return json({ error: "Cannot end-and-continue an expired session" }, { status: 400 });
    }

    // The wire `callingRunId` is a friendlyId (that's what the agent
    // SDK exposes via `ctx.run.id`). Internally `Session.currentRunId`
    // stores the TaskRun.id cuid, so resolve before handing to the
    // optimistic-claim service.
    let callingRun = await runStore.findRun(
      {
        friendlyId: body.callingRunId,
        runtimeEnvironmentId: authentication.environment.id,
      },
      { select: { id: true } },
      $replica
    );
    if (!callingRun) {
      // Replica lag: `callingRunId` is the agent's own live run (it is executing this request), so it
      // exists on the owning primary even when the read replica has not caught up. Re-read the primary
      // before 404ing — otherwise a lagging replica turns a legitimate handoff into a spurious
      // "callingRunId not found in this environment".
      callingRun = await runStore.findRunOnPrimary(
        {
          friendlyId: body.callingRunId,
          runtimeEnvironmentId: authentication.environment.id,
        },
        { select: { id: true } }
      );
    }
    if (!callingRun) {
      return json({ error: "callingRunId not found in this environment" }, { status: 404 });
    }

    // A run another run already replaced must not start a successor. The swap only refuses it after
    // triggering one, which a narrow grant would otherwise let a replaced sandbox run do at will.
    if (narrowGrant && !(await ownsSession(session, callingRun.id))) {
      return json({ error: "This run no longer owns the session" }, { status: 409 });
    }

    try {
      // Body's `reason` is free-form for forward-compat (audit metadata
      // only); narrow into the closed `EnsureRunReason` set, defaulting
      // to `"manual"` for unknown labels. `skew-threshold`: a run handing
      // its turn over because the skew protection threshold passed it.
      const reason = SESSION_RUN_REASONS.find((known) => known === body.reason) ?? "manual";

      const result = await swapSessionRun({
        session,
        callingRunId: callingRun.id,
        environment: authentication.environment,
        reason,
        externalDeploymentId: body.externalDeploymentId,
        // Only the run itself hands a reply over: a browser's session token can move the chat but
        // can't record a mid-reply handover.
        handover: authentication.type === "PRIVATE" ? body.handover : undefined,
      });

      // Read-after-write: the swap just triggered (or claimed) the
      // run on the writer, so read it from `prisma` rather than
      // `$replica`. A replica miss here would silently fall back to
      // returning the internal cuid, which the public API contract
      // says is a friendlyId.
      const run = await runStore.findRun(
        { id: result.runId },
        { select: { friendlyId: true } },
        prisma
      );

      const responseBody: EndAndContinueSessionResponseBody = {
        runId: run?.friendlyId ?? result.runId,
        swapped: result.swapped,
        pendingVersion: result.pendingVersion,
      };
      return json<EndAndContinueSessionResponseBody>(responseBody);
    } catch (error) {
      logger.error("Failed end-and-continue", {
        sessionId: session.id,
        error,
        environmentId: authentication.environment.id,
      });
      return json({ error: "Failed to swap session run" }, { status: 500 });
    }
  }
);

export { action, loader };
