import { FEATURE_FLAG, type FeatureFlagCatalog } from "./featureFlags";

/**
 * Whether a process with this slot (0 to 99, drawn once at start) reuses blocking-pop connections.
 * Off until the first global flags snapshot loads. Otherwise on while blockingPopPoolPercent is
 * above the slot; unset, the env fallback "1" means every process and anything else none.
 */
export function isBlockingPopPoolOn(
  slot: number,
  flags: Partial<FeatureFlagCatalog> | undefined,
  envFallback: string
): boolean {
  if (!flags) return false;
  const percent = flags[FEATURE_FLAG.blockingPopPoolPercent] ?? (envFallback === "1" ? 100 : 0);
  return slot < percent;
}
