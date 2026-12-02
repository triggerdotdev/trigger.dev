import { prisma, type PrismaClientOrTransaction } from "~/db.server";
import { FEATURE_FLAG, FeatureFlagCatalog, isPlainFlagObject } from "~/v3/featureFlags";

/** The organization's own value wins, then the global flag; off when neither is set. */
export function hasRemoteMcp(organizationFlags: unknown, globalValue: unknown): boolean {
  const schema = FeatureFlagCatalog[FEATURE_FLAG.hasRemoteMcp];
  const override = isPlainFlagObject(organizationFlags)
    ? organizationFlags[FEATURE_FLAG.hasRemoteMcp]
    : undefined;
  for (const value of [override, globalValue]) {
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
  }
  return false;
}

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
  return hasRemoteMcp(organization?.featureFlags, global?.value);
}
