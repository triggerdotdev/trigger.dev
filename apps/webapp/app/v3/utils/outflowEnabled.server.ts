import type { PrismaClient } from "@trigger.dev/database";
import { logger } from "~/services/logger.server";
import { BoundedTtlCache } from "~/services/realtime/boundedTtlCache";
import { FEATURE_FLAG, FeatureFlagCatalog } from "../featureFlags";
import { orgFlags } from "~/v3/featureFlags.server";

// The per-organization flag cache of the snapshot store rollout: its default lifetime and its cap.
const FLAGS_CACHE_TTL_MS = 5_000;
const FLAGS_CACHE_MAX_ENTRIES = 10_000;
// The audit recording flag's default lookup timeout.
const LOOKUP_TIMEOUT_MS = 5_000;

const LOOKUP_FAILED = Symbol("lookupFailed");

type ParentDecision = (
  organizationId: string,
  organizationFlags: unknown
) => boolean | Promise<boolean>;

/**
 * Whether the outflow may move an organization's runs: `outflowEnabled` (organization override, then
 * the global value, then off) and both parent decisions. One cached lookup serves all three; never rejects.
 * A lookup that takes longer than `lookupTimeoutMs` (default 5 seconds) counts as a failed one.
 */
export function createOutflowDecision(deps: {
  readGlobalFlags: () => { outflowEnabled?: boolean } | undefined;
  prisma: Pick<PrismaClient, "organization">;
  archiveStoreEnabled: ParentDecision;
  archiveReadPathEnabled: ParentDecision;
  lookupTimeoutMs?: number;
}): (organizationId: string) => Promise<boolean> {
  const lookupTimeoutMs = deps.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS;
  // Holds the lookup's promise from when it starts, so concurrent calls share it.
  const cache = new BoundedTtlCache<Promise<unknown>>(FLAGS_CACHE_TTL_MS, FLAGS_CACHE_MAX_ENTRIES);

  async function lookUp(organizationId: string): Promise<unknown> {
    // A silent connection can hold the query far past any driver timeout. The query keeps
    // running; only the decision stops waiting for it.
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out after ${lookupTimeoutMs} ms`)),
        lookupTimeoutMs
      );
    });
    try {
      const row = await Promise.race([
        deps.prisma.organization.findFirst({
          where: { id: organizationId },
          select: { featureFlags: true },
        }),
        timedOut,
      ]);
      return orgFlags({ id: organizationId, featureFlags: row?.featureFlags ?? null });
    } catch (error) {
      // Cached like an answer, so an outage costs one read and one line per org per lifetime.
      logger.error("Outflow flag decision: failed to read the organization's flags, not moving", {
        organizationId,
        error: error instanceof Error ? error.message : String(error),
      });
      return LOOKUP_FAILED;
    } finally {
      clearTimeout(timer);
    }
  }

  function organizationFlags(organizationId: string): Promise<unknown> {
    const cached = cache.get(organizationId);
    if (cached !== undefined) return cached;

    const flags = lookUp(organizationId);
    cache.set(organizationId, flags);
    void flags.then((result) => {
      if (result !== LOOKUP_FAILED) return;
      // A failure's lifetime starts when it settles, else a timeout as long as the lifetime is never
      // served. A newer lookup that has replaced this entry keeps its place. An entry that is gone
      // comes back only into a cache with room: one evicted at capacity must not evict another
      // organization's live entry. Reading an expired entry deletes it, which makes that room.
      const current = cache.get(organizationId);
      if (current === flags || (current === undefined && cache.size < FLAGS_CACHE_MAX_ENTRIES)) {
        cache.set(organizationId, flags);
      }
    });
    return flags;
  }

  return async (organizationId) => {
    const flags = await organizationFlags(organizationId);
    if (flags === LOOKUP_FAILED) return false;

    try {
      const value =
        typeof flags === "object" && flags !== null && "outflowEnabled" in flags
          ? flags.outflowEnabled
          : undefined;
      const parsed = FeatureFlagCatalog[FEATURE_FLAG.outflowEnabled].safeParse(value);
      const enabled = parsed.success
        ? parsed.data
        : (deps.readGlobalFlags()?.outflowEnabled ?? false);
      if (!enabled) return false;

      if (!(await deps.archiveStoreEnabled(organizationId, flags))) return false;
      return await deps.archiveReadPathEnabled(organizationId, flags);
    } catch (error) {
      logger.error("Outflow flag decision failed, not moving", {
        organizationId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  };
}
