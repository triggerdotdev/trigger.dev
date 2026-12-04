import { FEATURE_FLAG, FeatureFlagCatalog } from "../featureFlags";
import { readGracedBoolean } from "../runOpsMigration/mintFlipGrace";
import type { ReadOrganizationFlags } from "./organizationFlags.server";

/**
 * The organization override, then the global value, then off, read through the flag's grace stamp:
 * after a change every process serves the previous value until `FlippedAt + graceMs`, so a cached
 * or replica copy of the flags decides the same way as a fresh one. Passed flags skip the read.
 */
export function createWaitpointStoreEnabledResolver(
  readFlags: () => Record<string, unknown> | undefined,
  readOrganizationFlags: ReadOrganizationFlags,
  graceMs: number
) {
  return async (organizationId: string, organizationFlags?: unknown): Promise<boolean> =>
    readGracedBoolean(
      FEATURE_FLAG.waitpointStoreEnabled,
      organizationFlags === undefined
        ? await readOrganizationFlags(organizationId)
        : organizationFlags,
      readFlags(),
      Date.now(),
      graceMs
    );
}

/**
 * Whether new standalone wait tokens may go to the waitpoint store (the store flag must be on as
 * well): the organization override from its loaded flags, then the global value, then off. No query.
 */
export function waitpointStoreStandaloneTokensEnabled(
  organizationFlags: unknown,
  globalFlags: { waitpointStoreStandaloneTokens?: boolean } | undefined
): boolean {
  const value =
    typeof organizationFlags === "object" &&
    organizationFlags !== null &&
    FEATURE_FLAG.waitpointStoreStandaloneTokens in organizationFlags
      ? (organizationFlags as Record<string, unknown>)[FEATURE_FLAG.waitpointStoreStandaloneTokens]
      : undefined;
  const parsed = FeatureFlagCatalog[FEATURE_FLAG.waitpointStoreStandaloneTokens].safeParse(value);
  return parsed.success ? parsed.data : (globalFlags?.waitpointStoreStandaloneTokens ?? false);
}
