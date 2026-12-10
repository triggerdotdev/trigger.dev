import type { PrismaClient } from "@trigger.dev/database";
import { FEATURE_FLAG, FeatureFlagCatalog } from "../featureFlags";

/** The archive flag: organization override, then global default, then off. Not nested. */
export function createArchiveStoreEnabledResolver(
  readFlags: () => { archiveStoreEnabled?: boolean } | undefined,
  prisma: Pick<PrismaClient, "organization">
) {
  return async (organizationId: string, organizationFlags?: unknown): Promise<boolean> => {
    const overrides =
      organizationFlags === undefined
        ? (
            await prisma.organization.findFirst({
              where: { id: organizationId },
              select: { featureFlags: true },
            })
          )?.featureFlags
        : organizationFlags;
    const value =
      typeof overrides === "object" && overrides !== null && "archiveStoreEnabled" in overrides
        ? overrides.archiveStoreEnabled
        : undefined;
    const parsed = FeatureFlagCatalog[FEATURE_FLAG.archiveStoreEnabled].safeParse(value);
    return parsed.success ? parsed.data : (readFlags()?.archiveStoreEnabled ?? false);
  };
}
