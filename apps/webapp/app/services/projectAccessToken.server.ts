import { json } from "@remix-run/server-runtime";
import { isDefaultDevBranch, isValidGitBranchName } from "@trigger.dev/core/v3/utils/gitBranch";
import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import type { RbacAbility, RbacResource } from "@trigger.dev/rbac";
import { z } from "zod";
import { $replica } from "~/db.server";
import { authIncludeBase, toAuthenticated } from "~/models/runtimeEnvironment.server";
import { branchNameFromRequest } from "~/services/apiAuth.server";
import {
  noteOrganizationAccessTokenAuthentication,
  notePersonalAccessTokenAuthentication,
} from "~/services/auditLogs/auditContext.server";
import {
  authenticateApiRequestWithOrganizationAccessToken,
  isOrganizationAccessToken,
} from "~/services/organizationAccessToken.server";
import {
  isPersonalAccessToken,
  personalAccessTokenAuthFailureBody,
  updateLastAccessedAtIfStale,
} from "~/services/personalAccessToken.server";
import { rbac } from "~/services/rbac.server";

const TargetSchema = z.object({
  projectRef: z.string().min(1),
  env: z.enum(["dev", "staging", "preview", "prod"]),
});

const ENV_TYPES = {
  dev: "DEVELOPMENT",
  staging: "STAGING",
  preview: "PREVIEW",
  prod: "PRODUCTION",
} as const satisfies Record<z.infer<typeof TargetSchema>["env"], RuntimeEnvironmentType>;

// OATs have no role or scope beyond their organization.
const organizationTokenAbility: RbacAbility = { can: () => true, canSuper: () => false };

/**
 * Authenticate PATs/OATs only. A recognized access token never falls back to env-key auth.
 * `recordAccess: false` skips the audit identity and the PAT's last-used update, for callers that
 * only need to know which environment the token reaches.
 */
export async function authenticateProjectAccessToken(
  request: Request,
  { recordAccess = true }: { recordAccess?: boolean } = {}
) {
  const token = request.headers
    .get("Authorization")
    ?.replace(/^Bearer /, "")
    .trim();
  if (!token) return;
  const isPat = isPersonalAccessToken(token);
  if (!isPat && !isOrganizationAccessToken(token)) return;

  const target = TargetSchema.safeParse({
    projectRef: request.headers.get("x-trigger-project-ref"),
    env: request.headers.get("x-trigger-environment"),
  });
  if (!target.success) {
    throw json({ error: "Specify a project ref and environment" }, { status: 400 });
  }

  const { projectRef, env } = target.data;
  const envType = ENV_TYPES[env];
  const branch = branchNameFromRequest(request);
  if (request.headers.has("x-trigger-branch")) {
    if (env !== "dev" && env !== "preview") {
      throw json({ error: "A branch requires the dev or preview environment" }, { status: 400 });
    }
    if (!branch || !isValidGitBranchName(branch)) {
      throw json({ error: "Invalid branch" }, { status: 400 });
    }
  } else if (env === "preview") {
    throw json({ error: "Specify a preview branch" }, { status: 400 });
  }
  const branchName = env === "dev" && isDefaultDevBranch(branch) ? null : (branch ?? null);

  const oat = isPat ? undefined : await authenticateApiRequestWithOrganizationAccessToken(request);
  if (!isPat && !oat) {
    throw json({ error: "Invalid organization access token" }, { status: 401 });
  }
  if (oat && env === "dev") {
    throw json(
      { error: "Use a personal access token to target a dev environment" },
      { status: 403 }
    );
  }
  if (oat && recordAccess) noteOrganizationAccessTokenAuthentication(request, oat);

  const project = await $replica.project.findFirst({
    where: {
      externalRef: projectRef,
      deletedAt: null,
      organization: { deletedAt: null },
      ...(oat ? { organizationId: oat.organizationId } : {}),
    },
    select: { id: true, organizationId: true },
  });
  const pat = isPat
    ? await rbac.authenticatePat(request, {
        organizationId: project?.organizationId,
        projectId: project?.id,
      })
    : undefined;
  if (pat && !pat.ok) throw json(personalAccessTokenAuthFailureBody(pat), { status: pat.status });
  if (!project) throw json({ error: "Project not found" }, { status: 404 });
  if (pat && recordAccess) {
    notePersonalAccessTokenAuthentication(request, pat);
    await updateLastAccessedAtIfStale(pat.tokenId, pat.lastAccessedAt);
  }

  const row = await $replica.runtimeEnvironment.findFirst({
    where: {
      projectId: project.id,
      organizationId: project.organizationId,
      type: envType,
      archivedAt: null,
      branchName,
      ...(branchName === null
        ? { parentEnvironmentId: null }
        : { parentEnvironment: { archivedAt: null } }),
      // The OSS controller does not enforce a role. Keep membership in the query for both hosts.
      ...(pat ? { organization: { members: { some: { userId: pat.userId } } } } : {}),
      ...(env === "dev" && pat ? { orgMember: { userId: pat.userId } } : {}),
    },
    include: authIncludeBase,
  });
  if (!row) throw json({ error: "Environment not found" }, { status: 404 });

  const environment = toAuthenticated(row);
  if (pat) {
    const withTier = (resource: RbacResource) => ({ ...resource, envType });
    const ability: RbacAbility = {
      can: (action, resource) =>
        pat.ability.can(
          action,
          Array.isArray(resource) ? resource.map(withTier) : withTier(resource)
        ),
      canSuper: () => false,
    };
    return {
      authentication: {
        type: "PAT" as const,
        environment,
        actor: { sub: pat.userId },
        tokenId: pat.tokenId,
      },
      ability,
      subject: pat.subject,
    };
  }

  if (oat) {
    return {
      authentication: { type: "OAT" as const, environment, actor: undefined, tokenId: oat.tokenId },
      ability: organizationTokenAbility,
      subject: undefined,
    };
  }
}

export type ProjectAccessTokenAuthentication = NonNullable<
  Awaited<ReturnType<typeof authenticateProjectAccessToken>>
>["authentication"];
