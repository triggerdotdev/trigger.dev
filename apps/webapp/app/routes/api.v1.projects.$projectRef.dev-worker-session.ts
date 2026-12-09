import { json } from "@remix-run/server-runtime";
import { DEV_WORKER_SESSION_PRESET } from "@trigger.dev/core/v3/apiKeys";
import { isDefaultDevBranch, sanitizeBranchName } from "@trigger.dev/core/v3/utils/gitBranch";
import { z } from "zod";
import { $replica, prisma } from "~/db.server";
import { env } from "~/env.server";
import { DEV_WORKER_ACTION, DEV_WORKER_RESOURCE } from "~/services/devWorkerAuthorization.server";
import { createActionPATApiRoute } from "~/services/routeBuilders/apiBuilder.server";
import { generateAdditionalApiKey } from "~/utils/apiKeys";

const DEV_WORKER_SESSION_TTL_MS = 15 * 60_000;
const DEV_TIER = { envType: "DEVELOPMENT" } as const;

export const action = createActionPATApiRoute(
  {
    method: "POST",
    params: z.object({ projectRef: z.string() }),
    headers: z.object({ "x-trigger-branch": z.string().optional() }),
    context: async ({ projectRef }) => {
      const project = await $replica.project.findFirst({
        where: { externalRef: projectRef, deletedAt: null, organization: { deletedAt: null } },
        select: { id: true, organizationId: true },
      });

      return project ? { projectId: project.id, organizationId: project.organizationId } : {};
    },
    // The existing dev task grant is a full-access run token. Keep the legacy
    // permission floor until dev tasks can run with narrower permissions.
    authorization: {
      action: "read",
      resource: () => ({ type: "apiKeys", ...DEV_TIER }),
    },
  },
  async ({ authentication, ability, params, headers }) => {
    if (authentication.userActor) {
      return json({ error: "Dev sessions require a personal access token" }, { status: 403 });
    }

    if (!ability.can("read", { type: "envvars", ...DEV_TIER })) {
      return json(
        { error: "You don't have permission to read development variables" },
        { status: 403 }
      );
    }

    const rawBranch = headers["x-trigger-branch"];
    const requestedBranch = sanitizeBranchName(rawBranch);
    if (rawBranch !== undefined && requestedBranch === null) {
      return json({ error: "Invalid development branch" }, { status: 400 });
    }
    const branchName = isDefaultDevBranch(requestedBranch) ? null : requestedBranch;

    const environment = await $replica.runtimeEnvironment.findFirst({
      where: {
        type: "DEVELOPMENT",
        branchName,
        ...(branchName
          ? { parentEnvironmentId: { not: null } }
          : { slug: "dev", parentEnvironmentId: null }),
        archivedAt: null,
        orgMember: { userId: authentication.userId },
        project: {
          externalRef: params.projectRef,
          deletedAt: null,
          organization: { deletedAt: null, members: { some: { userId: authentication.userId } } },
        },
      },
      select: { id: true, project: { select: { name: true } } },
    });

    if (!environment) {
      return json({ error: "Development environment or branch not found" }, { status: 404 });
    }

    const now = new Date();
    const expiresAt = new Date(
      Math.min(
        now.getTime() + DEV_WORKER_SESSION_TTL_MS,
        authentication.validUntil?.getTime() ?? Infinity
      )
    );
    if (expiresAt <= now) return json({ error: "Personal access token expired" }, { status: 401 });
    const { apiKey, keyHash, lastFour } = generateAdditionalApiKey("DEVELOPMENT");

    // Keep expired session rows from accumulating for active environments.
    await prisma.apiKey.deleteMany({
      where: {
        runtimeEnvironmentId: environment.id,
        issuedBy: "SYSTEM",
        presetId: DEV_WORKER_SESSION_PRESET,
        expiresAt: { lte: now },
      },
    });
    await prisma.apiKey.create({
      data: {
        name: "CLI dev session",
        keyHash,
        lastFour,
        expiresAt,
        runtimeEnvironmentId: environment.id,
        createdByUserId: authentication.userId,
        issuedBy: "SYSTEM",
        presetId: DEV_WORKER_SESSION_PRESET,
        scopes: [`${DEV_WORKER_ACTION}:${DEV_WORKER_RESOURCE.type}`, "read:envvars"],
      },
    });

    return json(
      {
        apiKey,
        expiresAt: expiresAt.toISOString(),
        apiUrl: env.API_ORIGIN ?? env.APP_ORIGIN,
        name: environment.project.name,
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
);
