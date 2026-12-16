import { boundedIn, type PrismaClientOrTransaction } from "@trigger.dev/database";
import { $transaction, prisma } from "~/db.server";
import { env } from "~/env.server";

/**
 * Whether this request may turn Agent Vault off: a platform admin, one impersonating a customer
 * (how support reaches a customer's project), or a staff grant holding `ORG_ADMIN_UI` in the org.
 * `act` when the request disables it, so a grant that allowed it lands on the admin audit event.
 */
export async function canDisableProjectVault(
  request: Request,
  user: { id: string; admin: boolean; email: string; isImpersonating: boolean },
  organizationId: string | undefined,
  use: "show" | "act" = "show"
) {
  if (!env.ADMIN_DASHBOARD_ENABLED) return false;
  // Loaded here, not at the top: API routes import this module, and the session code behind
  // staffAccessRoute needs dashboard-only env and packages they don't have.
  const { hasOrgAdminAccess } = await import("~/services/staffAccessRoute.server");
  return hasOrgAdminAccess(request, user, organizationId, use);
}

/**
 * Call inside any transaction that puts a value into Agent Vault. Takes a shared lock on the
 * project row and checks Vault is still on, so it can't interleave with `disableProjectVault`:
 * either the disable sees this write's Vault value and refuses, or this write sees Vault off.
 * FOR KEY SHARE, so ordinary updates to the project row don't wait on it.
 *
 * Also refuses Development: the proxy never serves it, so a Vault value there would stop every
 * run in that environment from starting.
 */
export async function assertProjectVaultEnabled(
  db: PrismaClientOrTransaction,
  projectId: string,
  environmentIds: string[]
) {
  const [project] = await db.$queryRaw<Array<{ secretProxyEnabled: boolean }>>`
    SELECT "secretProxyEnabled" FROM "Project" WHERE id = ${projectId} FOR KEY SHARE`;
  if (!project?.secretProxyEnabled) {
    throw new Error("Secret Proxy isn't enabled for this project.");
  }
  const development = await db.runtimeEnvironment.count({
    where: { projectId, id: { in: boundedIn(environmentIds) }, type: "DEVELOPMENT" },
  });
  if (development > 0) {
    throw new Error("Secret Proxy isn't available in Development.");
  }
}

/** Whether any value in the project is in Agent Vault. */
export async function projectHasVaultValues(db: PrismaClientOrTransaction, projectId: string) {
  const value = await db.environmentVariableValue.findFirst({
    where: { isProxyOnly: true, variable: { projectId } },
    select: { id: true },
  });
  return value !== null;
}

/**
 * Turns Agent Vault off for a project that has no Vault values. Locks the project row first, so a
 * Vault write either committed before the count (and the disable refuses) or waits and then sees
 * Vault off (and refuses).
 */
export async function disableProjectVault(
  projectId: string,
  db: PrismaClientOrTransaction = prisma
): Promise<{ success: true } | { success: false; error: string }> {
  const result = await $transaction(db, "disable project vault", async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Project" WHERE id = ${projectId} FOR UPDATE`;
    if (await projectHasVaultValues(tx, projectId)) {
      return { success: false as const, error: "Delete this project's Secret Proxy values first." };
    }
    await tx.project.update({ where: { id: projectId }, data: { secretProxyEnabled: false } });
    return { success: true as const };
  });
  return result ?? { success: false, error: "Something went wrong" };
}
