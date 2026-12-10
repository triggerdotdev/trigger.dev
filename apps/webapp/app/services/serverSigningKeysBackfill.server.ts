import { Prisma } from "@trigger.dev/database";
import pMap from "p-map";
import { $replica } from "~/db.server";
import { logger } from "~/services/logger.server";
import { createServerSigningKeys } from "~/services/serverSigningKeys.server";

// Each environment can cost a few KMS calls (its encryption key on first use, then the seal).
const BATCH_SIZE = 50;
const CONCURRENCY = 5;

// Branches sign with their parent's keys. Archived environments are included so unarchiving one
// doesn't need keys created on demand.
const missingKeys = {
  parentEnvironmentId: null,
  serverSigningSecrets: { equals: Prisma.DbNull },
  project: { deletedAt: null },
} satisfies Prisma.RuntimeEnvironmentWhereInput;

export function countEnvironmentsWithoutServerSigningKeys(): Promise<number> {
  return $replica.runtimeEnvironment.count({ where: missingKeys });
}

/**
 * Creates keys for the next batch of environments without them, after `cursor` in id order.
 * Returns the cursor for the next batch, or undefined when done. Safe to rerun: environments that
 * have keys are skipped and never changed. Throws when a whole batch fails, so the job retries with
 * backoff rather than skipping past every environment while, say, KMS is down.
 */
export async function backfillServerSigningKeys(
  cursor: string | undefined
): Promise<{ cursor: string | undefined; created: number; failed: number }> {
  const environments = await $replica.runtimeEnvironment.findMany({
    where: { ...missingKeys, ...(cursor ? { id: { gt: cursor } } : {}) },
    select: { id: true, projectId: true },
    orderBy: { id: "asc" },
    take: BATCH_SIZE,
  });

  let created = 0;
  let failed = 0;
  let lastError: unknown;
  await pMap(
    environments,
    async (environment) => {
      try {
        if (await createServerSigningKeys(environment.id, environment.projectId)) created++;
      } catch (error) {
        failed++;
        lastError = error;
        logger.warn("Couldn't create server signing keys", {
          environmentId: environment.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    { concurrency: CONCURRENCY }
  );

  if (environments.length > 0 && failed === environments.length) throw lastError;
  return {
    cursor: environments.length === BATCH_SIZE ? environments.at(-1)!.id : undefined,
    created,
    failed,
  };
}
