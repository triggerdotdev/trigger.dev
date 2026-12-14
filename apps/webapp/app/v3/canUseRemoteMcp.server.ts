import {
  $replica,
  prisma,
  type PrismaClientOrTransaction,
  type PrismaReplicaClient,
} from "~/db.server";
import type { ReloadingRegistry } from "~/utils/reloadingRegistry.server";
import { FEATURE_FLAG, type FeatureFlagCatalog } from "~/v3/featureFlags";
import { hasRemoteMcp } from "~/v3/remoteMcpFlag";
import { globalFlagsRegistry } from "~/v3/globalFlagsRegistry.server";
import { orgFlags } from "~/v3/featureFlags.server";

export async function canUseRemoteMcp(
  organizationId: string,
  db: PrismaClientOrTransaction = prisma
): Promise<boolean> {
  const [organization, global] = await Promise.all([
    db.organization.findFirst({ where: { id: organizationId }, select: { featureFlags: true } }),
    db.featureFlag.findFirst({
      where: { key: FEATURE_FLAG.hasRemoteMcp },
      select: { value: true },
    }),
  ]);
  return hasRemoteMcp(
    orgFlags({ id: organizationId, featureFlags: organization?.featureFlags }),
    global?.value
  );
}

/** Open to anyone only when a global flag says so; closed until the global flags have loaded. */
export function remoteMcpOpen(
  registry: Pick<ReloadingRegistry<Partial<FeatureFlagCatalog>>, "current"> = globalFlagsRegistry
): boolean {
  const global = registry.current();
  return (
    global?.[FEATURE_FLAG.hasRemoteMcp] === true ||
    global?.[FEATURE_FLAG.hasRemoteMcpEndpoints] === true
  );
}

/** True when the user belongs to a live organization that can use the remote MCP server. */
export async function userHasRemoteMcp(
  userId: string,
  db: PrismaReplicaClient = $replica
): Promise<boolean> {
  const [organizations, global] = await Promise.all([
    db.organization.findMany({
      where: { deletedAt: null, members: { some: { userId } } },
      select: { id: true, featureFlags: true },
    }),
    db.featureFlag.findFirst({
      where: { key: FEATURE_FLAG.hasRemoteMcp },
      select: { value: true },
    }),
  ]);
  return organizations.some((organization) => hasRemoteMcp(orgFlags(organization), global?.value));
}
