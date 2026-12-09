import type { RuntimeEnvironmentType } from "@trigger.dev/database";

export type EnvironmentVariableAvailability = { runs: boolean; builds: boolean };

/** `inVault` as `effectiveProxyValues` resolves it, so including Vault through a Preview parent. */
export function effectiveAvailability(
  stored: { availableInRuns: boolean; availableInBuilds: boolean },
  context: { inVault: boolean; environmentType: RuntimeEnvironmentType }
): EnvironmentVariableAvailability {
  if (context.inVault) return { runs: true, builds: false };
  if (context.environmentType === "DEVELOPMENT") {
    return { runs: stored.availableInRuns, builds: false };
  }
  return { runs: stored.availableInRuns, builds: stored.availableInBuilds };
}

export function availabilityColumns(availability: EnvironmentVariableAvailability) {
  return { availableInRuns: availability.runs, availableInBuilds: availability.builds };
}
