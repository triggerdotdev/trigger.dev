import { json } from "@remix-run/server-runtime";
import { type WaitForWaitpointTokenResponseBody } from "@trigger.dev/core/v3";
import { parseWaitpointId, RunId, WaitpointId } from "@trigger.dev/core/v3/isomorphic";
import { z } from "zod";
import { prisma, type PrismaReplicaClient } from "~/db.server";
import { resolveWaitpointThroughReadThrough } from "~/runEngine/concerns/resolveWaitpointThroughReadThrough.server";
import { logger } from "~/services/logger.server";
import {
  createActionApiRoute,
  scopeAuthorizationError,
} from "~/services/routeBuilders/apiBuilder.server";
import { engine } from "~/v3/runEngine.server";
import { runStore } from "~/v3/runStore.server";

const { action } = createActionApiRoute(
  {
    params: z.object({
      runFriendlyId: z.string(),
      waitpointFriendlyId: z.string(),
    }),
    maxContentLength: 1024 * 10, // 10KB
    method: "POST",
    authorization: {
      action: "write",
      resource: (params) => ({ type: "runs", id: params.runFriendlyId }),
    },
  },
  async ({ authentication, params, ability, subject }) => {
    const waitpointResource = { type: "waitpoints", id: params.waitpointFriendlyId };
    const canRead = ability.can("read", waitpointResource);
    const ownRun = subject?.type === "runToken" && subject.runId === params.runFriendlyId;
    const forbidden = () =>
      json({ error: scopeAuthorizationError("read", waitpointResource) }, { status: 403 });
    if (!canRead && !ownRun) return forbidden();

    // Resume tokens are actually just waitpoints
    const waitpointId = WaitpointId.toId(params.waitpointFriendlyId);
    const runId = RunId.toId(params.runFriendlyId);

    try {
      const run = await runStore.findRun(
        {
          id: runId,
          runtimeEnvironmentId: authentication.environment.id,
        },
        { select: { id: true, attemptNumber: true, completedAt: true } },
        prisma
      );

      if (!run) {
        throw new Response("You don't have permissions for this run", { status: 401 });
      }

      // Routed by id shape, not the org flag, so a token minted before the flag went off still resolves.
      const parsed = engine.waitpointSystem.isStoreRoutingWired
        ? parseWaitpointId(waitpointId)
        : undefined;
      const storeDateTime =
        parsed !== undefined &&
        parsed.format !== "legacy" &&
        (parsed.type === "DATETIME" || parsed.type === "MANUAL");
      let waitpoint;
      if (storeDateTime) {
        waitpoint = await engine.getStoreDateTimeWaitpoint({
          waitpointId,
          environmentId: authentication.environment.id,
          projectId: authentication.environment.project.id,
          organizationId: authentication.environment.organization.id,
        });
      } else {
        waitpoint = await resolveWaitpointThroughReadThrough({
          waitpointId,
          environmentId: authentication.environment.id,
          read: (client: PrismaReplicaClient) =>
            // runops-exception(legacy-teardown): wait-for-token legacy read, removed with the legacy database
            client.waitpoint.findFirst({
              where: {
                id: waitpointId,
                environmentId: authentication.environment.id,
              },
            }),
        });
      }

      if (!waitpoint) {
        // Retryable: a miss here can be replica lag. resolveWaitpointThroughReadThrough
        // deliberately does not read the legacy primary, so it relies on the caller retrying.
        // A plain 404 is not retried by the SDK, which would turn a transient miss into a
        // permanent failure.
        throw json(
          { error: "Waitpoint not found" },
          { status: 404, headers: { "x-should-retry": "true" } }
        );
      }

      if (waitpoint.ownerRunId != null) {
        if (
          waitpoint.ownerRunId !== run.id ||
          (subject?.type === "runToken" &&
            (!ownRun || subject.attemptNumber !== run.attemptNumber)) ||
          run.completedAt
        ) {
          return json({ error: "Waitpoint not found" }, { status: 404 });
        }
      } else if (!canRead) {
        return forbidden();
      }

      const blockOperation = storeDateTime
        ? await engine.waitpointSystem.buildStoreBlockOperation({
            runId: run.id,
            waitpointId,
            organizationId: authentication.environment.organization.id,
          })
        : undefined;
      const _result = await engine.blockRunWithWaitpoint({
        runId: run.id,
        waitpoints: [waitpointId],
        projectId: authentication.environment.project.id,
        organizationId: authentication.environment.organization.id,
        ...(storeDateTime
          ? { blockOperation, expectedEnvironmentId: authentication.environment.id }
          : {}),
      });

      return json<WaitForWaitpointTokenResponseBody>(
        {
          success: true,
        },
        { status: 200 }
      );
    } catch (error) {
      // A Response thrown inside the try is a deliberate status (the 404 above), not a
      // failure. Re-throw it untouched, or every intentional 4xx here becomes a 500.
      if (error instanceof Response) {
        throw error;
      }
      logger.error("Failed to wait for waitpoint", {
        runId,
        waitpointId,
        error,
        environmentId: authentication.environment.id,
      });
      throw json({ error: "Failed to wait for waitpoint token" }, { status: 500 });
    }
  }
);

export { action };
