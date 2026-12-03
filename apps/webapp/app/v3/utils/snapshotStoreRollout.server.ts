import type { SnapshotStoreDial } from "@internal/run-store";
import { FEATURE_FLAG, FeatureFlagCatalog } from "../featureFlags";
import type { ReadOrganizationFlags } from "./organizationFlags.server";

export type SnapshotRolloutFlags = { snapshotStoreMode?: SnapshotStoreDial };

/**
 * Use the normal org flag, falling back to the already-polled global default. Org overrides come
 * through `readOrganizationFlags`, whose cache decides how long a flag change takes to apply.
 */
export function createSnapshotRolloutResolver(
  readFlags: () => SnapshotRolloutFlags | undefined,
  readOrganizationFlags: ReadOrganizationFlags
) {
  return {
    async resolveDial(
      organizationId: string,
      organizationFlags?: unknown
    ): Promise<SnapshotStoreDial> {
      // undefined means not loaded; null/{} means loaded with no override. Do not refetch those.
      const overrides =
        organizationFlags === undefined
          ? await readOrganizationFlags(organizationId)
          : organizationFlags;
      const value =
        typeof overrides === "object" && overrides !== null && "snapshotStoreMode" in overrides
          ? overrides.snapshotStoreMode
          : undefined;
      if (value !== undefined) {
        const parsed = FeatureFlagCatalog[FEATURE_FLAG.snapshotStoreMode].safeParse(value);
        if (parsed.success) return parsed.data;
      }
      return readFlags()?.snapshotStoreMode ?? "off";
    },
  };
}
