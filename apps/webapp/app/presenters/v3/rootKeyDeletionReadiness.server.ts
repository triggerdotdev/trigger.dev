import { CURRENT_DEPLOYMENT_LABEL } from "@trigger.dev/core/v3/isomorphic";
import type { RuntimeEnvironment } from "@trigger.dev/database";
import type { RbacAbility } from "@trigger.dev/rbac";
import { lt, valid } from "semver";
import type { PrismaReplicaClient } from "~/db.server";
import { ROOTLESS_MIN_CLI_VERSION as minimumCli } from "~/v3/cliVersionPolicy.server";

export function canDeleteRootKeys(ability: RbacAbility, type: RuntimeEnvironment["type"]) {
  if (type !== "PRODUCTION") return ability.can("write", { type: "apiKeys", envType: type });
  return (
    ability.can("manage", { type: "project" }) &&
    (["DEVELOPMENT", "PREVIEW", "STAGING", "PRODUCTION"] as const).every((envType) =>
      ability.can("write", { type: "apiKeys", envType })
    )
  );
}

export async function rootKeyDeletionReadiness(
  db: Pick<PrismaReplicaClient, "workerDeploymentPromotion">,
  environment: Pick<RuntimeEnvironment, "id" | "type">,
  projectId: string,
  ability: RbacAbility | undefined
) {
  if (environment.type === "DEVELOPMENT") {
    return {
      blocked: false,
      message: `Upgrade your CLI to v${minimumCli} or later before deleting.`,
    };
  }

  const promotions = await db.workerDeploymentPromotion.findMany({
    where: {
      label: CURRENT_DEPLOYMENT_LABEL,
      environment: {
        projectId,
        archivedAt: null,
        type: { not: "DEVELOPMENT" },
        OR: [
          { parentEnvironmentId: null, apiKey: { not: null } },
          { parentEnvironment: { apiKey: { not: null } } },
        ],
        ...(environment.type === "PRODUCTION"
          ? {}
          : { AND: { OR: [{ id: environment.id }, { parentEnvironmentId: environment.id }] } }),
      },
    },
    select: {
      environment: {
        select: {
          type: true,
          slug: true,
          branchName: true,
        },
      },
      deployment: {
        select: { version: true, cliVersion: true, worker: { select: { cliVersion: true } } },
      },
    },
  });

  let unknown = false;
  for (const { environment: env, deployment } of promotions) {
    const cli = valid(deployment.worker?.cliVersion) ?? valid(deployment.cliVersion);
    if (!cli) unknown = true;
    else if (lt(cli, minimumCli)) {
      const reason = ability?.can("read", { type: "deployments", envType: env.type })
        ? `Deployment ${deployment.version} (${env.branchName ?? env.slug}) was built with CLI v${cli}.`
        : "An active deployment was built with an older CLI.";
      return {
        blocked: true,
        message: `${reason} Promote a deployment built with v${minimumCli} or later.`,
      };
    }
  }

  if (unknown) {
    return {
      blocked: false,
      message: `Some CLI versions are unknown. Check that all active deploys use v${minimumCli} or later.`,
    };
  }

  const status =
    promotions.length === 0
      ? `Use CLI v${minimumCli} or later.`
      : promotions.length === 1
        ? `Latest deploy uses v${minimumCli} or later.`
        : `Active deploys use v${minimumCli} or later.`;
  return {
    blocked: false,
    message: `${status} After deletion, deploys with an older version will fail.`,
  };
}
