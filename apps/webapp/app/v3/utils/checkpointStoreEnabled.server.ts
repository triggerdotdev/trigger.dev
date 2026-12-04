import { FEATURE_FLAG } from "../featureFlags";
import { readGracedBoolean } from "../runOpsMigration/mintFlipGrace";
import type { ReadOrganizationFlags } from "./organizationFlags.server";

/**
 * The organization override, then the global value, then off, read through the flag's grace stamp
 * (see createWaitpointStoreEnabledResolver). Read once per suspend.
 */
export function createCheckpointStoreEnabledResolver(
  readFlags: () => Record<string, unknown> | undefined,
  readOrganizationFlags: ReadOrganizationFlags,
  graceMs: number
) {
  return async (organizationId: string): Promise<boolean> =>
    readGracedBoolean(
      FEATURE_FLAG.checkpointStoreEnabled,
      await readOrganizationFlags(organizationId),
      readFlags(),
      Date.now(),
      graceMs
    );
}
