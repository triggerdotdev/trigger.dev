import type { PrismaClientOrTransaction, PrismaTransactionClient } from "@trigger.dev/database";
import type { AuditLogActor } from "@trigger.dev/plugins";
import {
  type MemberRemovalCredentials,
  saveRootApiKeyFingerprints,
} from "~/services/credentialFingerprints.server";
import { generateRootApiKey } from "~/utils/apiKeys";

/** New root keys for a member's development environments, by environment id. */
export type MemberRemovalKeys = ReadonlyMap<string, string>;

/**
 * Timeout for a transaction that calls `deleteOrgMember`. A member can own any number of
 * development environments, archived branches included, so the removal does a fixed number of
 * statements whatever the count. This leaves room for tens of thousands of rows in each.
 */
export const MEMBER_REMOVAL_TRANSACTION_TIMEOUT_MS = 30_000;

/**
 * Call before the removal transaction. Makes a new root key for each of the member's development
 * environments and saves their fingerprints. Throws when the save fails, so the removal fails
 * before anything changes. Pass the keys to `deleteOrgMember`, also when the transaction is retried.
 *
 * Callers check the removal is allowed first. A removal that still fails afterwards, e.g. a
 * concurrent removal of the same member, leaves fingerprints for keys that were never issued.
 * They never authenticate, so no event is attributed to them.
 */
export async function prepareMemberRemovalKeys(
  prismaClient: PrismaClientOrTransaction,
  member: { id: string; organizationId: string },
  createdBy: AuditLogActor | null
): Promise<MemberRemovalKeys> {
  const environments = await prismaClient.runtimeEnvironment.findMany({
    where: {
      organizationId: member.organizationId,
      orgMemberId: member.id,
      type: "DEVELOPMENT",
    },
    select: { id: true, projectId: true },
  });
  const keys = new Map(
    environments.map((environment) => [environment.id, generateRootApiKey("DEVELOPMENT").apiKey])
  );
  await saveRootApiKeyFingerprints(
    environments.map((environment) => ({
      apiKey: keys.get(environment.id)!,
      environment: { ...environment, organizationId: member.organizationId },
    })),
    createdBy
  );
  return keys;
}

/**
 * Returns the deleted member and the credentials the removal rotated and revoked. Uses the keys
 * from `prepareMemberRemovalKeys`; an environment created since then gets a new key here, whose
 * fingerprint is saved after commit. Pass the credentials to `recordMemberRemovalCredentials`
 * after the transaction commits. Run it with `MEMBER_REMOVAL_TRANSACTION_TIMEOUT_MS`.
 *
 * Every environment is rotated, every additional key revoked and every rotated key's grace period
 * ended in one statement each, so the
 * time this takes barely grows with the member's environment count, which the member controls.
 * Archived branches are rotated too: their keys are never handed out, but root key auth doesn't
 * check `archivedAt`.
 */
export async function deleteOrgMember(
  tx: PrismaTransactionClient,
  member: { id: string; organizationId: string },
  newKeys: MemberRemovalKeys
) {
  // Prevent new development environments from being provisioned during removal.
  await tx.$queryRaw`
    SELECT "id" FROM "OrgMember"
    WHERE "id" = ${member.id} AND "organizationId" = ${member.organizationId}
    FOR UPDATE
  `;

  const environments = await tx.runtimeEnvironment.findMany({
    where: {
      organizationId: member.organizationId,
      orgMemberId: member.id,
      type: "DEVELOPMENT",
    },
    select: { id: true, projectId: true, apiKey: true, archivedAt: true },
  });
  const credentials: MemberRemovalCredentials = {
    organizationId: member.organizationId,
    rotatedRootApiKeys: [],
    revokedApiKeys: [],
    graceEndedRootApiKeys: [],
  };

  if (environments.length > 0) {
    const rotatedAt = new Date();
    const projectIds = new Map<string, string>();
    for (const environment of environments) {
      const preparedKey = newKeys.get(environment.id);
      projectIds.set(environment.id, environment.projectId);
      credentials.rotatedRootApiKeys.push({
        environmentId: environment.id,
        projectId: environment.projectId,
        previousApiKey: environment.apiKey,
        apiKey: preparedKey ?? generateRootApiKey("DEVELOPMENT").apiKey,
        fingerprintSaved: preparedKey !== undefined,
        archived: environment.archivedAt !== null,
      });
    }
    const ids = credentials.rotatedRootApiKeys.map((rotated) => rotated.environmentId);
    const apiKeys = credentials.rotatedRootApiKeys.map((rotated) => rotated.apiKey);

    // unnest pairs each environment with its own new key, so one UPDATE rotates them all. Dropping
    // the server signing keys ends the member's server-signed public tokens and callback URLs too.
    // Nothing should sign for them once the member is gone; anything that does gets a 503 until
    // the backfill gives them new keys.
    await tx.$executeRaw`
      UPDATE "RuntimeEnvironment" e
      SET "apiKey" = rotation.api_key, "serverSigningSecrets" = NULL,
        "publicJwtVerificationKey" = NULL, "updatedAt" = ${rotatedAt}
      FROM unnest(${ids}::text[], ${apiKeys}::text[]) AS rotation(id, api_key)
      WHERE e.id = rotation.id AND e."orgMemberId" = ${member.id}
    `;

    const revoked = await tx.$queryRaw<
      { id: string; name: string; lastFour: string; keyHash: string; environmentId: string }[]
    >`
      UPDATE "api_keys"
      SET "revoked_at" = ${rotatedAt}, "updated_at" = ${rotatedAt}
      WHERE "runtime_environment_id" = ANY(${ids}::text[]) AND "revoked_at" IS NULL
      RETURNING "id", "name", "last_four" AS "lastFour", "key_hash" AS "keyHash",
        "runtime_environment_id" AS "environmentId"
    `;
    credentials.revokedApiKeys = revoked.map((key) => ({
      ...key,
      projectId: projectIds.get(key.environmentId)!,
    }));

    // A root key rotated shortly before keeps working until its grace period ends. End it now,
    // or the member keeps using it after they're removed.
    const graceEnded = await tx.$queryRaw<{ apiKey: string; environmentId: string }[]>`
      UPDATE "RevokedApiKey"
      SET "expiresAt" = ${rotatedAt}
      WHERE "runtimeEnvironmentId" = ANY(${ids}::text[]) AND "expiresAt" > ${rotatedAt}
      RETURNING "apiKey", "runtimeEnvironmentId" AS "environmentId"
    `;
    credentials.graceEndedRootApiKeys = graceEnded.map((key) => ({
      ...key,
      projectId: projectIds.get(key.environmentId)!,
    }));
  }

  const deleted = await tx.orgMember.delete({
    where: { id: member.id, organizationId: member.organizationId },
  });
  return { member: deleted, credentials };
}
