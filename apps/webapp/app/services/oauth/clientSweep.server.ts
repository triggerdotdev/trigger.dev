import type { PrismaClientOrTransaction } from "@trigger.dev/database";
import { tryCatch } from "@trigger.dev/core";
import { fillClientFamilyKeys } from "./clients.server";

const SWEEP_BATCH_SIZE = 1_000;
const MAX_BATCHES_PER_RUN = 20;
const DELETE_CHUNK_SIZE = 100;
const DCR_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// Catches: PersonalAccessToken.oauthClientId is ON DELETE RESTRICT, so any grant PAT, live or dead, keeps its client.
export async function sweepOAuthClients(
  prisma: PrismaClientOrTransaction,
  now: Date = new Date(),
  { batchSize = SWEEP_BATCH_SIZE, maxBatches = MAX_BATCHES_PER_RUN } = {}
): Promise<{ deleted: number; failedChunks: number }> {
  for (let batch = 0; batch < maxBatches; batch++) {
    if ((await fillClientFamilyKeys(prisma, { batch: batchSize })) < batchSize) break;
  }
  let deleted = 0;
  let failedChunks = 0;
  let afterId = "";
  for (let batch = 0; batch < maxBatches; batch++) {
    const result = await sweepBatch(prisma, now, batchSize, afterId);
    deleted += result.deleted;
    failedChunks += result.failedChunks;
    if (result.lastId === null || result.candidates < batchSize) break;
    afterId = result.lastId;
  }
  return { deleted, failedChunks };
}

async function sweepBatch(
  prisma: PrismaClientOrTransaction,
  now: Date,
  batchSize: number,
  afterId: string
) {
  const candidates = await prisma.$queryRaw<{ id: string }[]>`
    SELECT c.id
    FROM "OAuthClient" c
    WHERE c.kind = 'DCR'
      AND c.id > ${afterId}
      AND COALESCE(c."metadataExpiresAt", c."updatedAt" + ${DCR_TTL_MS}::bigint * interval '1 millisecond') < ${now}
      AND NOT EXISTS (SELECT 1 FROM "PersonalAccessToken" p WHERE p."oauthClientId" = c.id)
      AND NOT EXISTS (SELECT 1 FROM "OAuthRefreshToken" r WHERE r."oauthClientId" = c.id)
      AND NOT EXISTS (SELECT 1 FROM "AuthorizationCode" a WHERE a."oauthClientId" = c.id)
      AND NOT EXISTS (SELECT 1 FROM "McpClientBlock" b WHERE b."oauthClientId" = c.id)
    ORDER BY c.id
    LIMIT ${batchSize}
  `;

  let deleted = 0;
  let failedChunks = 0;
  for (let i = 0; i < candidates.length; i += DELETE_CHUNK_SIZE) {
    const ids = candidates.slice(i, i + DELETE_CHUNK_SIZE).map((c) => c.id);
    const [error, count] = await tryCatch(
      prisma.$executeRaw`
        DELETE FROM "OAuthClient" c
        WHERE c.id = ANY(${ids})
          AND COALESCE(c."metadataExpiresAt", c."updatedAt" + ${DCR_TTL_MS}::bigint * interval '1 millisecond') < ${now}
          AND NOT EXISTS (SELECT 1 FROM "PersonalAccessToken" p WHERE p."oauthClientId" = c.id)
          AND NOT EXISTS (SELECT 1 FROM "OAuthRefreshToken" r WHERE r."oauthClientId" = c.id)
          AND NOT EXISTS (SELECT 1 FROM "AuthorizationCode" a WHERE a."oauthClientId" = c.id)
          AND NOT EXISTS (SELECT 1 FROM "McpClientBlock" b WHERE b."oauthClientId" = c.id)`
    );
    if (error) failedChunks++;
    else deleted += count;
  }
  return {
    candidates: candidates.length,
    lastId: candidates.at(-1)?.id ?? null,
    deleted,
    failedChunks,
  };
}
