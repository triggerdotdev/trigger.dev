import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/server-runtime";
import { tryCatch, UpsertBranchRequestBody } from "@trigger.dev/core/v3";
import { DEFAULT_DEV_BRANCH, isDefaultDevBranch } from "@trigger.dev/core/v3/utils/gitBranch";
import { z } from "zod";
import { prisma } from "~/db.server";
import { authenticateRequestWithScopedApiKey } from "~/services/apiAuth.server";
import { authorizePatEnvironmentAccess } from "~/services/environmentVariableApiAccess.server";
import { logger } from "~/services/logger.server";
import {
  authenticateApiRequestWithPersonalAccessToken,
  personalAccessTokenUnauthorizedResponse,
} from "~/services/personalAccessToken.server";
import { UpsertBranchService } from "~/services/upsertBranch.server";
import { toBranchableEnvironmentType } from "~/utils/branchableEnvironment";

const ParamsSchema = z.object({
  projectRef: z.string(),
});

type ParamsSchema = z.infer<typeof ParamsSchema>;

export async function action({ request, params }: ActionFunctionArgs) {
  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, { status: 405 });
  }

  logger.info("project upsert branch", { url: request.url });

  const authentication = await authenticateRequestWithScopedApiKey(request, {
    personalAccessToken: true,
    organizationAccessToken: true,
    apiKey: {
      action: "write",
      resource: { type: "branches" },
      allowPreviewParent: true,
    },
  });
  if (!authentication.ok) {
    return authentication.status === 401
      ? personalAccessTokenUnauthorizedResponse(request, authentication.error)
      : json({ error: authentication.error }, { status: authentication.status });
  }
  const authenticationResult = authentication.authentication;

  const apiKeyEnvironment =
    authenticationResult.type === "apiKey" && authenticationResult.result.ok
      ? authenticationResult.result.environment
      : undefined;

  const parsedParams = ParamsSchema.safeParse(params);

  if (!parsedParams.success) {
    return json({ error: "Invalid Params" }, { status: 400 });
  }

  const { projectRef } = parsedParams.data;

  let project: { id: string; organizationId: string } | null | undefined;
  if (authenticationResult.type === "apiKey") {
    project =
      apiKeyEnvironment?.project.externalRef === projectRef
        ? { id: apiKeyEnvironment.project.id, organizationId: apiKeyEnvironment.organizationId }
        : undefined;
  } else {
    project = await prisma.project.findFirst({
      select: {
        id: true,
        organizationId: true,
      },
      where: {
        externalRef: projectRef,
        organization:
          authenticationResult.type === "organizationAccessToken"
            ? { id: authenticationResult.result.organizationId }
            : {
                members: {
                  some: {
                    userId: authenticationResult.result.userId,
                  },
                },
              },
      },
    });
  }
  if (!project) {
    return json({ error: "Project not found" }, { status: 404 });
  }

  const [error, body] = await tryCatch(request.json());
  if (error) {
    return json({ error: error.message }, { status: 400 });
  }

  const parsed = UpsertBranchRequestBody.safeParse(body);
  if (!parsed.success) {
    return json({ error: parsed.error.message }, { status: 400 });
  }

  const { branch, env, git } = parsed.data;

  if (env === "development" && authenticationResult.type === "organizationAccessToken") {
    return json(
      { error: "Cannot create dev branches with organization access tokens." },
      { status: 400 }
    );
  }

  // A key creates branches under its own root environment: Preview, or the dev
  // environment it belongs to.
  const requiredApiKeyEnvironmentType = env === "development" ? "DEVELOPMENT" : "PREVIEW";
  if (
    authenticationResult.type === "apiKey" &&
    (!apiKeyEnvironment ||
      apiKeyEnvironment.type !== requiredApiKeyEnvironmentType ||
      apiKeyEnvironment.parentEnvironmentId !== null)
  ) {
    return json(
      {
        error:
          env === "development"
            ? "API keys must belong to the root Development environment."
            : "API keys must belong to the parent Preview environment.",
      },
      { status: 403 }
    );
  }

  if (env === "development" && isDefaultDevBranch(branch)) {
    return json(
      { error: `Cannot create dev branch with name '${DEFAULT_DEV_BRANCH}'.` },
      { status: 400 }
    );
  }

  if (authenticationResult.type !== "apiKey") {
    const denied = await authorizePatEnvironmentAccess({
      request,
      authType: authenticationResult.type,
      organizationId: project.organizationId,
      projectId: project.id,
      envType: toBranchableEnvironmentType(env),
      resource: ["branches", "deployments"],
      action: "write",
    });
    if (denied) return denied;
  }

  let orgFilter:
    | { type: "userMembership"; userId: string }
    | { type: "orgId"; organizationId: string };
  if (authenticationResult.type === "personalAccessToken") {
    orgFilter = { type: "userMembership", userId: authenticationResult.result.userId };
  } else if (authenticationResult.type === "organizationAccessToken") {
    orgFilter = { type: "orgId", organizationId: authenticationResult.result.organizationId };
  } else {
    if (!apiKeyEnvironment) {
      return json({ error: "Invalid API key" }, { status: 401 });
    }
    if (env === "development") {
      // Dev branches belong to the member who owns the key's dev environment. Look the owner
      // up by id: not every credential resolver loads the orgMember relation.
      const owner = apiKeyEnvironment.orgMemberId
        ? await prisma.orgMember.findFirst({
            where: {
              id: apiKeyEnvironment.orgMemberId,
              organizationId: apiKeyEnvironment.organizationId,
            },
            select: { userId: true },
          })
        : null;
      const ownerUserId = owner?.userId;
      if (!ownerUserId) {
        return json({ error: "Development environment has no owner." }, { status: 400 });
      }
      orgFilter = { type: "userMembership", userId: ownerUserId };
    } else {
      orgFilter = { type: "orgId", organizationId: apiKeyEnvironment.organizationId };
    }
  }

  const service = new UpsertBranchService();
  const result = await service.call(orgFilter, {
    env,
    branchName: branch,
    projectId: project.id,
    git,
  });

  if (!result.success) {
    return json({ error: result.error }, { status: 400 });
  }

  return json({
    id: result.branch.id,
    autoArchivedBranches: result.autoArchivedBranches,
  });
}

export async function loader({ request, params }: LoaderFunctionArgs) {
  const authenticationResult = await authenticateApiRequestWithPersonalAccessToken(request);
  if (!authenticationResult) {
    return personalAccessTokenUnauthorizedResponse(request);
  }

  const parsedParams = ParamsSchema.safeParse(params);

  if (!parsedParams.success) {
    return json({ error: "Invalid Params" }, { status: 400 });
  }

  const { projectRef } = parsedParams.data;

  const project = await prisma.project.findFirst({
    select: {
      id: true,
    },
    where: {
      externalRef: projectRef,
      organization: {
        members: {
          some: {
            userId: authenticationResult.userId,
          },
        },
      },
    },
  });

  if (!project) {
    return json({ error: "Project not found" }, { status: 404 });
  }

  const previewEnvironment = await prisma.runtimeEnvironment.findFirst({
    select: {
      id: true,
    },
    where: {
      projectId: project.id,
      slug: "preview",
    },
  });

  if (!previewEnvironment) {
    return json(
      { error: "You don't have preview branches setup. Go to the dashboard to enable them." },
      { status: 400 }
    );
  }

  const branches = await prisma.runtimeEnvironment.findMany({
    where: {
      projectId: project.id,
      parentEnvironmentId: previewEnvironment.id,
      archivedAt: null,
    },
    select: {
      id: true,
      branchName: true,
      createdAt: true,
      updatedAt: true,
      git: true,
      paused: true,
    },
  });

  return json({
    branches: branches.map((branch) => ({
      id: branch.id,
      name: branch.branchName ?? "main",
      createdAt: branch.createdAt,
      updatedAt: branch.updatedAt,
      git: branch.git ?? undefined,
      isPaused: branch.paused,
    })),
  });
}
