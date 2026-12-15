import type { PrismaClient, RuntimeEnvironment } from "@trigger.dev/database";
import { $transaction, prisma, Prisma } from "~/db.server";
import { auditLogs } from "~/services/auditLogs/auditLogs.server";
import { recordRootKeyDeletion } from "~/services/credentialFingerprints.server";
import { controlPlaneResolver } from "~/v3/runOpsMigration/controlPlaneResolver.server";

type Environment = Pick<RuntimeEnvironment, "id" | "projectId" | "organizationId" | "type">;
type Root = Pick<RuntimeEnvironment, "id" | "type"> & { apiKey: string };

export async function deleteRootApiKeys(
  environment: Environment,
  userId: string,
  db: PrismaClient = prisma
) {
  const { projectId, organizationId } = environment;
  const projectWide = environment.type === "PRODUCTION";
  const deleted = await $transaction(db, "delete root API keys", async (tx) => {
    // Provisioning takes a shared lock on Production (new environments) or the parent
    // (new branches). Read children in a fresh statement after any in-flight inserts commit.
    if (projectWide) {
      await tx.$queryRaw`
        SELECT "id" FROM "RuntimeEnvironment" WHERE "id" = ${environment.id} FOR UPDATE
      `;
    }
    const parents = await tx.$queryRaw<(Root & { ready: boolean })[]>`
      SELECT "id", "type", "apiKey",
        ("archivedAt" IS NOT NULL OR
          ("serverSigningSecrets" IS NOT NULL AND "publicJwtVerificationKey" IS NOT NULL)) AS ready
      FROM "RuntimeEnvironment"
      WHERE "projectId" = ${projectId} AND "organizationId" = ${organizationId}
        AND "parentEnvironmentId" IS NULL AND "apiKey" IS NOT NULL
        ${projectWide ? Prisma.empty : Prisma.sql`AND "id" = ${environment.id}`}
      ORDER BY "id" FOR UPDATE
    `;
    if (!parents.some((row) => row.id === environment.id && row.type === environment.type)) {
      throw new Error("This environment has no root key to delete.");
    }
    if (parents.some((row) => !row.ready)) {
      throw new Error("Server signing keys aren't ready for every affected environment.");
    }

    const branches = await tx.$queryRaw<Root[]>`
      SELECT "id", "type", "apiKey" FROM "RuntimeEnvironment"
      WHERE "projectId" = ${projectId} AND "parentEnvironmentId" IS NOT NULL AND "apiKey" IS NOT NULL
        ${projectWide ? Prisma.empty : Prisma.sql`AND "parentEnvironmentId" = ${environment.id}`}
      ORDER BY "id" FOR UPDATE
    `;
    const roots = [...parents, ...branches];
    const ids = roots.map(({ id }) => id);
    await tx.$executeRaw`
      UPDATE "RuntimeEnvironment" SET "apiKey" = NULL, "updatedAt" = NOW()
      WHERE "id" = ANY(${ids}::text[])
    `;
    // No previous key, including a quarantined one, may outlive the root.
    const previous = await tx.$queryRaw<{ environmentId: string; apiKey: string }[]>`
      WITH removed AS (
        DELETE FROM "RevokedApiKey" WHERE "runtimeEnvironmentId" = ANY(${ids}::text[])
        RETURNING "runtimeEnvironmentId", "apiKey", "expiresAt"
      )
      SELECT "runtimeEnvironmentId" AS "environmentId", "apiKey"
      FROM removed WHERE "expiresAt" > NOW()
    `;
    return { roots, previous };
  });

  if (!deleted) throw new Error("Could not delete root keys.");
  for (const root of deleted.roots) controlPlaneResolver.invalidateEnvironment(root.id);
  recordRootKeyDeletion({ projectId, organizationId, ...deleted }, userId);
  auditLogs.record({
    category: "credentials",
    action: "api_key.revoked",
    organizationId,
    projectId,
    environmentId: projectWide ? undefined : environment.id,
    environmentType: environment.type,
    target: projectWide
      ? { type: "project", id: projectId, name: null }
      : { type: "root_api_key", id: environment.id, name: null },
    changes: {
      rootKeysDeleted: deleted.roots.length,
      previousKeysRevoked: deleted.previous.length,
    },
  });
}
