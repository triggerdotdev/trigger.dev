import type { PrismaClientOrTransaction, PrismaTransactionClient } from "@trigger.dev/database";
import type { AuditLogActor } from "@trigger.dev/plugins";
import pMap from "p-map";
import {
  type MemberRemovalCredentials,
  saveRootApiKeyFingerprints,
} from "~/services/credentialFingerprints.server";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import {
  type SealedServerSigningKeys,
  sealNewServerSigningKeys,
} from "~/services/serverSigningKeys.server";
import { generateRootApiKey } from "~/utils/apiKeys";

type MemberRemovalKeys = {
  rootKeys: ReadonlyMap<string, string>;
  signingKeys: ReadonlyMap<string, SealedServerSigningKeys>;
};

const SIGNING_KEYS_CONCURRENCY = 5;

/**
 * Timeout for a transaction that calls `deleteOrgMember`. A member can own any number of
 * development environments, archived branches included, so the removal does a fixed number of
 * statements whatever the count. This leaves room for tens of thousands of rows in each.
 */
export const MEMBER_REMOVAL_TRANSACTION_TIMEOUT_MS = 30_000;

/**
 * Call before the removal transaction. Prepares replacements for existing development root keys
 * and saves their fingerprints. If the save fails, the removal fails before anything changes.
 * Pass the keys to `deleteOrgMember`, also when the transaction is retried.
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
    select: {
      id: true,
      projectId: true,
      parentEnvironmentId: true,
      archivedAt: true,
      apiKey: true,
    },
  });
  const rooted = environments.filter((e) => e.apiKey !== null);
  const rootKeys = new Map(
    rooted.map((environment) => [environment.id, generateRootApiKey("DEVELOPMENT").apiKey])
  );
  await saveRootApiKeyFingerprints(
    rooted.map((environment) => ({
      apiKey: rootKeys.get(environment.id)!,
      environment: { ...environment, organizationId: member.organizationId },
    })),
    createdBy
  );
  const signingKeys = new Map<string, SealedServerSigningKeys>();
  if (!env.ENVIRONMENT_ENCRYPTION_ENABLED) return { rootKeys, signingKeys };

  // Keep KMS calls outside the transaction. Branches use their parent's keys.
  await pMap(
    environments.filter((e) => !e.parentEnvironmentId && !e.archivedAt),
    async (environment) => {
      try {
        signingKeys.set(
          environment.id,
          await sealNewServerSigningKeys(environment.id, environment.projectId)
        );
      } catch (error) {
        logger.warn("Couldn't make server signing keys for a removed member's environment", {
          environmentId: environment.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
    { concurrency: SIGNING_KEYS_CONCURRENCY }
  );
  return { rootKeys, signingKeys };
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
  { rootKeys, signingKeys }: MemberRemovalKeys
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
    const apiKeys = environments.map((environment) => {
      projectIds.set(environment.id, environment.projectId);
      if (environment.apiKey === null) return null;
      const preparedKey = rootKeys.get(environment.id);
      const apiKey = preparedKey ?? generateRootApiKey("DEVELOPMENT").apiKey;
      credentials.rotatedRootApiKeys.push({
        environmentId: environment.id,
        projectId: environment.projectId,
        previousApiKey: environment.apiKey,
        apiKey,
        fingerprintSaved: preparedKey !== undefined,
        archived: environment.archivedAt !== null,
      });
      return apiKey;
    });
    const ids = environments.map((environment) => environment.id);
    const signingSecrets = ids.map((id) =>
      JSON.stringify(signingKeys.get(id)?.serverSigningSecrets ?? null)
    );
    const verificationKeys = ids.map((id) =>
      JSON.stringify(signingKeys.get(id)?.publicJwtVerificationKey ?? null)
    );

    // unnest pairs each environment with its own new keys, so one UPDATE rotates them all.
    // Replacing the server signing keys ends the member's server-signed public tokens and callback
    // URLs too. Clear the old keys even if we couldn't generate replacements.
    await tx.$executeRaw`
      UPDATE "RuntimeEnvironment" e
      SET "apiKey" = CASE WHEN e."apiKey" IS NOT NULL THEN rotation.api_key END,
        "serverSigningSecrets" = NULLIF(rotation.signing_secrets, 'null'::jsonb),
        "publicJwtVerificationKey" = NULLIF(rotation.verification_key, 'null'::jsonb),
        "updatedAt" = ${rotatedAt}
      FROM unnest(
        ${ids}::text[], ${apiKeys}::text[], ${signingSecrets}::jsonb[], ${verificationKeys}::jsonb[]
      ) AS rotation(id, api_key, signing_secrets, verification_key)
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
