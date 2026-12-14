import type { PrismaClient, PrismaReplicaClient } from "@trigger.dev/database";
import { logger } from "~/services/logger.server";
import { BoundedTtlCache } from "~/services/realtime/boundedTtlCache";
import { orgFlags } from "~/v3/featureFlags.server";

/** An organization's flags as `orgFlags` resolves them; `null` when it has none or doesn't exist. */
export type ReadOrganizationFlags = (organizationId: string) => Promise<unknown>;

/**
 * Reads `Organization.featureFlags`, caching each organization's row for `ttlMs` (0 turns the
 * cache off) with at most `maxEntries` organizations. Concurrent reads of one organization share
 * one query. A failed read is not cached: the caller gets the error and the next call reads again.
 *
 * Only flags read through their grace stamp (`readGracedBoolean`) or whose staleness is harmless
 * may be decided from this: a cached copy can be up to `ttlMs` behind an admin write.
 */
export function createOrganizationFlagsReader(options: {
  prisma: Pick<PrismaClient | PrismaReplicaClient, "organization">;
  ttlMs: number;
  maxEntries: number;
}): ReadOrganizationFlags {
  const { prisma, ttlMs, maxEntries } = options;
  const cache = ttlMs > 0 ? new BoundedTtlCache<Promise<unknown>>(ttlMs, maxEntries) : undefined;

  async function read(organizationId: string): Promise<unknown> {
    const row = await prisma.organization.findFirst({
      where: { id: organizationId },
      select: { featureFlags: true },
    });
    return orgFlags({ id: organizationId, featureFlags: row?.featureFlags ?? null });
  }

  return (organizationId) => {
    if (!cache) return read(organizationId);

    const cached = cache.get(organizationId);
    if (cached !== undefined) return cached;

    const flags = read(organizationId);
    cache.set(organizationId, flags);
    flags.catch((error) => {
      // Drop only this read's entry: a newer read may already have replaced it.
      if (cache.get(organizationId) === flags) cache.delete(organizationId);
      logger.debug("Organization flags read failed, not cached", {
        organizationId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return flags;
  };
}

/**
 * A graced flag change only reaches every process together when the grace outlasts every copy a
 * process may still decide from: its cached organization flags and its in-memory global flags.
 */
export function isOrganizationFlagsGraceTooShort(params: {
  graceMs: number;
  cacheTtlMs: number;
  globalFlagsReloadIntervalMs: number;
}): boolean {
  return params.graceMs <= params.cacheTtlMs + params.globalFlagsReloadIntervalMs;
}
