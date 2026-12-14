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

const WAITPOINT_STORE_FLAG_KEYS = [
  FEATURE_FLAG.waitpointStoreEnabled,
  FEATURE_FLAG.waitpointStoreEnabledPrev,
  FEATURE_FLAG.waitpointStoreEnabledFlippedAt,
];

const hasWaitpointStoreFlag = (flags: unknown) =>
  typeof flags === "object" &&
  flags !== null &&
  WAITPOINT_STORE_FLAG_KEYS.some((key) => Object.hasOwn(flags, key));

/**
 * False only for an org that can hold no store-marked run: neither it nor the global flags have ever
 * set the store flag. Setting it leaves its grace stamps, which survive removing the override, so any
 * key counts. Reads the same cached flags as the enabled resolver.
 */
export function createWaitpointStoreMayHaveMarkedRunsResolver(
  readFlags: () => Record<string, unknown> | undefined,
  readOrganizationFlags: ReadOrganizationFlags
) {
  return async (organizationId: string): Promise<boolean> => {
    const globalFlags = readFlags();
    // Before the first global load the global value is unknown, so stay conservative.
    if (globalFlags === undefined || hasWaitpointStoreFlag(globalFlags)) return true;
    return hasWaitpointStoreFlag(await readOrganizationFlags(organizationId));
  };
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
