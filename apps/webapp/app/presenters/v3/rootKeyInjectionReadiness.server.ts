import { CURRENT_DEPLOYMENT_LABEL } from "@trigger.dev/core/v3/isomorphic";
import type { RuntimeEnvironment } from "@trigger.dev/database";
import type { RbacAbility } from "@trigger.dev/rbac";
import { lt, valid } from "semver";
import type { PrismaReplicaClient } from "~/db.server";

const minimumCli = "4.8.9";

export async function rootKeyInjectionReadiness(
  db: Pick<PrismaReplicaClient, "workerDeploymentPromotion">,
  environment: Pick<RuntimeEnvironment, "id" | "type">,
  projectId: string,
  ability: RbacAbility | undefined
) {
  if (environment.type === "DEVELOPMENT") return null;

  const promotions = await db.workerDeploymentPromotion.findMany({
    where: {
      label: CURRENT_DEPLOYMENT_LABEL,
      environment: {
        projectId,
        archivedAt: null,
        type: { not: "DEVELOPMENT" },
        ...(environment.type === "PRODUCTION"
          ? {}
          : { OR: [{ id: environment.id }, { parentEnvironmentId: environment.id }] }),
      },
    },
    select: {
      environment: {
        select: {
          type: true,
          slug: true,
          branchName: true,
          rootKeyInjectionDisabledAt: true,
          parentEnvironment: { select: { rootKeyInjectionDisabledAt: true } },
        },
      },
      deployment: {
        select: { version: true, cliVersion: true, worker: { select: { cliVersion: true } } },
      },
    },
  });

  let checked = 0;
  let unknown = false;
  for (const { environment: env, deployment } of promotions) {
    if ((env.parentEnvironment ?? env).rootKeyInjectionDisabledAt) continue;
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
    checked++;
  }

  return {
    blocked: false,
    message: unknown
      ? `Some active deployments have no recorded CLI version. Check that they were built with v${minimumCli} or later.`
      : checked === 0
        ? "No active deployments to check."
        : `Active deployment CLI check passed (v${minimumCli} or later).`,
  };
}
