import type { FeatureFlagChange } from "@trigger.dev/plugins";
import type { Prisma, PrismaClient, PrismaTransactionClient } from "@trigger.dev/database";
import { $transaction, boundedIn, type PrismaClientOrTransaction } from "~/db.server";
import { logger } from "~/services/logger.server";
import { type FeatureFlagKey, FeatureFlagCatalog, isPlainFlagObject } from "~/v3/featureFlags";
import { currentFeatureFlagRulesController } from "~/v3/featureFlagRules.server";

// Every write of an organization's stored overrides or a global flag value goes through here, so a
// flag rules plugin can keep its change history. Each writer keeps its own statements: what a
// write stores is the same with or without a plugin. Without one, nothing extra is read or sent.

/** Who made a flag change. No user id means the system did. */
export type FlagWriter = { userId?: string };

/** Global writes are validated here; a value the catalog refuses is never stored. */
function assertCatalogValue(key: string, value: unknown) {
  const schema = FeatureFlagCatalog[key as FeatureFlagKey];
  if (!schema) throw new Error(`Unknown feature flag "${key}"`);
  if (!schema.safeParse(value).success) {
    throw new Error(`Invalid value for feature flag "${key}"`);
  }
}

function sameValue(a: unknown, b: unknown) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

async function storedGlobals(client: PrismaClientOrTransaction, keys: string[]) {
  const rows = await client.featureFlag.findMany({
    where: { key: { in: boundedIn(keys) } },
    select: { key: true, value: true },
  });
  return new Map<string, unknown>(rows.map((row) => [row.key, row.value]));
}

/**
 * Upserts global values one statement per key, in order. Inside a transaction, report the returned
 * changes once it commits.
 */
export async function upsertGlobalFlags(
  client: PrismaClientOrTransaction,
  values: Record<string, unknown>
): Promise<{ written: { key: string; value: any }[]; changes: FeatureFlagChange[] }> {
  const written = Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ({ key, value }));
  for (const { key, value } of written) assertCatalogValue(key, value);

  const before = currentFeatureFlagRulesController()
    ? await storedGlobals(
        client,
        written.map((w) => w.key)
      )
    : undefined;

  for (const { key, value } of written) {
    await client.featureFlag.upsert({
      where: { key },
      create: { key, value: value as Prisma.InputJsonValue },
      update: { value: value as Prisma.InputJsonValue },
    });
  }

  const changes = before
    ? written
        .filter(({ key, value }) => !sameValue(before.get(key), value))
        .map(({ key, value }) => globalChange(key, before.get(key), value))
    : [];
  return { written, changes };
}

/** Deletes global values. Inside a transaction, report the returned changes once it commits. */
export async function deleteGlobalFlags(
  client: PrismaClientOrTransaction,
  keys: string[]
): Promise<FeatureFlagChange[]> {
  const before = currentFeatureFlagRulesController()
    ? await storedGlobals(client, keys)
    : undefined;
  await client.featureFlag.deleteMany({ where: { key: { in: boundedIn(keys) } } });
  return before ? [...before].map(([key, value]) => globalChange(key, value, undefined)) : [];
}

function globalChange(key: string, before: unknown, after: unknown): FeatureFlagChange {
  return { kind: "global", flagKey: key, before: before ?? null, after: after ?? null };
}

/**
 * The per-key changes between two stored override values. A non-object value counts as none. A key
 * added or removed is a change even when its value is null.
 */
export function overrideChanges(
  organizationId: string,
  before: unknown,
  after: unknown
): FeatureFlagChange[] {
  const b = isPlainFlagObject(before) ? before : {};
  const a = isPlainFlagObject(after) ? after : {};
  return [...new Set([...Object.keys(b), ...Object.keys(a)])]
    .filter((key) => Object.hasOwn(b, key) !== Object.hasOwn(a, key) || !sameValue(b[key], a[key]))
    .map((key) => overrideChange(organizationId, key, b[key], a[key]));
}

export type OrganizationFlagsCompute<T> = (
  stored: unknown,
  tx: PrismaTransactionClient
) => Promise<
  | { write: Prisma.InputJsonValue | Prisma.NullTypes.JsonNull; result: T }
  | { write?: undefined; result: T }
>;

/**
 * Replaces one organization's stored overrides with what `compute` derives from the stored value.
 * The row stays locked from the read to the commit, so a concurrent save can't be lost. `compute`
 * returns no `write` to leave the row as it is. Returns null when the organization doesn't exist.
 */
export async function updateOrganizationFlags<T>(
  client: PrismaClient,
  organizationId: string,
  writer: FlagWriter,
  compute: OrganizationFlagsCompute<T>
): Promise<{ result: T; organization?: { slug: string; featureFlags: unknown } } | null> {
  const outcome = await $transaction(client, "updateOrganizationFlags", async (tx) => {
    const rows = await tx.$queryRaw<{ featureFlags: unknown }[]>`
      SELECT "featureFlags" FROM "Organization" WHERE "id" = ${organizationId} FOR UPDATE`;
    if (rows.length === 0) return null;

    const stored = rows[0].featureFlags;
    const computed = await compute(stored, tx);
    if (computed.write === undefined) return { result: computed.result, changes: [] };

    const organization = await tx.organization.update({
      where: { id: organizationId },
      data: { featureFlags: computed.write },
      select: { slug: true, featureFlags: true },
    });
    return {
      result: computed.result,
      organization,
      changes: overrideChanges(organizationId, stored, organization.featureFlags),
    };
  });
  if (outcome === undefined) {
    throw new Error("updateOrganizationFlags: transaction did not complete");
  }
  if (!outcome) return null;

  await reportFlagChanges(outcome.changes, writer);
  return { result: outcome.result, organization: outcome.organization };
}

/** A change to one key of an organization's overrides that its writer made with its own statement. */
export function overrideChange(
  organizationId: string,
  flagKey: string,
  before: unknown,
  after: unknown
): FeatureFlagChange {
  return {
    kind: "override",
    flagKey,
    organizationId,
    before: before ?? null,
    after: after ?? null,
  };
}

/** How long a writer waits for the plugin's history before it returns. */
const FLAG_CHANGE_HISTORY_WAIT_MS = 5_000;

/**
 * Hands committed changes to the flag rules plugin for its history. A failure is logged and the
 * change stands: the stored value is the source of truth, the history row is a record of it. The
 * writer waits at most FLAG_CHANGE_HISTORY_WAIT_MS, so a slow plugin database never holds an
 * override save or a deploy; the history write carries on in the background.
 */
export async function reportFlagChanges(
  changes: FeatureFlagChange[],
  writer: FlagWriter = {},
  waitMs = FLAG_CHANGE_HISTORY_WAIT_MS
): Promise<void> {
  const controller = currentFeatureFlagRulesController();
  if (!controller || changes.length === 0) return;
  const recorded = (async () => {
    for (const change of changes) {
      try {
        await controller.recordChange({ ...change, actorUserId: writer.userId });
      } catch (error) {
        logger.error("Feature flag change not recorded in the flag rules history", {
          change,
          actorUserId: writer.userId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  })();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), waitMs);
  });
  const outcome = await Promise.race([recorded, timedOut]);
  clearTimeout(timer);
  if (outcome === "timeout") {
    logger.error("Feature flag change history not written in time; the change itself is saved", {
      waitMs,
      changes: changes.length,
      actorUserId: writer.userId,
    });
  }
}
