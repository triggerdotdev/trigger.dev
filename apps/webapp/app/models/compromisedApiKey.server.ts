import type { Prisma, PrismaClient, RuntimeEnvironmentType } from "@trigger.dev/database";
import { $transaction, prisma } from "~/db.server";
import {
  markCredentialHashRevoked,
  markRootApiKeyRevoked,
  saveRootApiKeyFingerprint,
  SYSTEM_ACTOR,
  updateCredentialGrace,
} from "~/services/credentialFingerprints.server";
import { auditLogs } from "~/services/auditLogs/auditLogs.server";
import {
  type AuditRecorder,
  LEAK_RESPONDER,
  recordApiKeyQuarantineEvent,
  rootApiKeyForAudit,
} from "~/services/apiKeyQuarantineAudit.server";
import { revokePersonalAccessToken } from "~/services/personalAccessToken.server";
import { hashApiKey } from "~/utils/apiKeys";
import { controlPlaneResolver } from "~/v3/runOpsMigration/controlPlaneResolver.server";
import { API_KEY_QUARANTINE_MS, createApiKeyForEnv, createPkApiKeyForEnv } from "./api-key.server";

/** When a quarantine on an environment of this type ends, or null if it should be revoked. */
function quarantineDeadline(
  environmentType: RuntimeEnvironmentType,
  now: Date = new Date()
): Date | null {
  switch (environmentType) {
    case "PRODUCTION":
    case "STAGING":
      return new Date(now.getTime() + API_KEY_QUARANTINE_MS);
    default:
      // Development and preview keys rarely back production traffic, so they're revoked.
      return null;
  }
}

export type CompromisedCredentialResult =
  | { outcome: "quarantined"; quarantineExpiresAt: Date }
  | { outcome: "revoked" }
  /** The credential was already revoked or expired; nothing changed. */
  | { outcome: "not_current" };

type AuditedEnvironment = {
  id: string;
  type: RuntimeEnvironmentType;
  organizationId: string;
  projectId: string;
};

function recordLeakedRootKeyOutcome(
  recorder: AuditRecorder,
  apiKey: string,
  environment: AuditedEnvironment,
  result: CompromisedCredentialResult
): void {
  const key = rootApiKeyForAudit(apiKey, environment);
  if (result.outcome === "quarantined") {
    recordApiKeyQuarantineEvent(
      recorder,
      key,
      { action: "api_key.quarantined", reason: "leaked", expiresAt: result.quarantineExpiresAt },
      LEAK_RESPONDER
    );
  } else if (result.outcome === "revoked") {
    recordApiKeyQuarantineEvent(
      recorder,
      key,
      { action: "api_key.revoked", reason: "leaked" },
      LEAK_RESPONDER
    );
  }
}

type RotatedRootKeyRow = {
  id: string;
  apiKey: string;
  expiresAt: Date;
  quarantinedAt: Date | null;
};

type RotatedRootKeyChange = {
  result: CompromisedCredentialResult;
  /** The audit grace end to record, when the row changed. */
  graceUntil?: Date;
  apiKey: string;
};

/**
 * Contains a compromised root key that is in its rotation grace period. It may still be backing
 * production while the owner rolls out the replacement, so it's quarantined like a current key
 * rather than cut off, but never for longer than the grace period it already had. A key already
 * quarantined keeps its deadline, so a report from a second location can't end it early.
 */
async function containRotatedRootKey(
  tx: Prisma.TransactionClient,
  row: RotatedRootKeyRow,
  deadline: Date | null,
  now: Date
): Promise<RotatedRootKeyChange> {
  // The row is locked, and the writes only touch it while it's still live, so a containment never
  // brings back a key its owner revoked meanwhile.
  const live = { id: row.id, expiresAt: { gt: now } };
  // Development and preview keys are revoked outright.
  if (!deadline) {
    await tx.revokedApiKey.updateMany({ where: live, data: { expiresAt: now } });
    return { result: { outcome: "revoked" }, graceUntil: now, apiKey: row.apiKey };
  }

  if (row.quarantinedAt) {
    return {
      result: { outcome: "quarantined", quarantineExpiresAt: row.expiresAt },
      apiKey: row.apiKey,
    };
  }

  const expiresAt = row.expiresAt < deadline ? row.expiresAt : deadline;
  await tx.revokedApiKey.updateMany({ where: live, data: { quarantinedAt: now, expiresAt } });
  return {
    result: { outcome: "quarantined", quarantineExpiresAt: expiresAt },
    graceUntil: expiresAt,
    apiKey: row.apiKey,
  };
}

/**
 * Responds to a compromised root API key. A current key is rotated either way, so new runs pick
 * up a fresh key straight away (runs receive the environment's root key). In production and
 * staging the old key stays usable for triggering until the deadline; elsewhere it, and any key
 * still in its grace period, stops working now.
 *
 * `apiKeySha256` identifies the compromised key. If the environment was rotated since the key was
 * reported, the key is looked for among those still in their grace period and contained there,
 * so the replacement is never rotated by a late report.
 */
export async function respondToCompromisedRootApiKey(
  {
    environmentId,
    apiKeySha256,
  }: {
    environmentId: string;
    apiKeySha256: string;
  },
  {
    prismaClient = prisma,
    auditLogs: recorder = auditLogs,
  }: { prismaClient?: PrismaClient; auditLogs?: AuditRecorder } = {}
): Promise<CompromisedCredentialResult> {
  const environment = await prismaClient.runtimeEnvironment.findFirst({
    where: { id: environmentId },
    select: { id: true, type: true, organizationId: true, projectId: true, apiKey: true },
  });

  if (!environment?.apiKey) {
    return { outcome: "not_current" };
  }

  const now = new Date();
  const deadline = quarantineDeadline(environment.type, now);
  const newApiKey = createApiKeyForEnv(environment.type);
  const newPkApiKey = createPkApiKeyForEnv(environment.type);
  // Saved before the key can be used, as regenerating does, so requests made with it are
  // attributed from the start. Skipped when the reported key was already rotated, since no new
  // key is issued then.
  if (hashApiKey(environment.apiKey) === apiKeySha256) {
    await saveRootApiKeyFingerprint(newApiKey, environment, SYSTEM_ACTOR);
  }

  const change = await $transaction(
    prismaClient,
    "respond to compromised root API key",
    async (tx) => {
      const [current] = await tx.$queryRaw<Array<{ apiKey: string }>>`
        SELECT "apiKey"
        FROM "public"."RuntimeEnvironment"
        WHERE "id" = ${environment.id} AND "apiKey" IS NOT NULL
        FOR UPDATE
      `;

      if (!current) {
        return { kind: "none" as const };
      }

      if (hashApiKey(current.apiKey) !== apiKeySha256) {
        // Locked, so "Revoke now" on the same key either lands first (and the row is read with
        // its new deadline) or waits for this containment.
        const rotated = await tx.$queryRaw<RotatedRootKeyRow[]>`
          SELECT "id", "apiKey", "expiresAt", "quarantinedAt"
          FROM "public"."RevokedApiKey"
          WHERE "runtimeEnvironmentId" = ${environment.id} AND "expiresAt" > ${now}
          FOR UPDATE
        `;
        const row = rotated.find((r) => hashApiKey(r.apiKey) === apiKeySha256);
        if (!row) {
          return { kind: "none" as const };
        }
        return {
          kind: "rotated" as const,
          ...(await containRotatedRootKey(tx, row, deadline, now)),
        };
      }

      await tx.runtimeEnvironment.update({
        where: { id: environment.id },
        data: { apiKey: newApiKey, pkApiKey: newPkApiKey },
      });

      if (deadline) {
        await tx.revokedApiKey.create({
          data: {
            apiKey: current.apiKey,
            runtimeEnvironmentId: environment.id,
            expiresAt: deadline,
            quarantinedAt: now,
          },
        });

        return {
          kind: "current" as const,
          previousApiKey: current.apiKey,
          graceEndedApiKeys: [] as string[],
          result: { outcome: "quarantined", quarantineExpiresAt: deadline } as const,
        };
      }

      const graceEnded = await tx.revokedApiKey.updateManyAndReturn({
        where: { runtimeEnvironmentId: environment.id, expiresAt: { gt: now } },
        data: { expiresAt: now },
        select: { apiKey: true },
      });

      return {
        kind: "current" as const,
        previousApiKey: current.apiKey,
        graceEndedApiKeys: graceEnded.map((r) => r.apiKey),
        result: { outcome: "revoked" } as const,
      };
    }
  );

  if (!change) {
    throw new Error("The compromised root API key could not be contained");
  }

  if (change.kind === "none") {
    return { outcome: "not_current" };
  }

  controlPlaneResolver.invalidateEnvironment(environment.id);

  if (change.kind === "rotated") {
    if (change.graceUntil) {
      updateCredentialGrace(change.apiKey, change.graceUntil);
      recordLeakedRootKeyOutcome(recorder, change.apiKey, environment, change.result);
    }
    return change.result;
  }

  recordLeakedRootKeyOutcome(recorder, change.previousApiKey, environment, change.result);

  markRootApiKeyRevoked(change.previousApiKey, environment, {
    revokedBy: SYSTEM_ACTOR,
    reason: deadline ? "rotated" : "rotated_immediately",
    graceUntil: deadline,
    replacedBy: newApiKey,
  });
  for (const apiKey of change.graceEndedApiKeys) {
    markRootApiKeyRevoked(apiKey, environment, {
      revokedBy: SYSTEM_ACTOR,
      reason: "rotated_immediately",
      graceUntil: now,
    });
  }

  return change.result;
}

/**
 * Responds to a compromised additional API key. These aren't handed to runs, so a quarantine
 * applies to the key in place: it keeps working for triggering until the deadline, then stops.
 */
export async function respondToCompromisedApiKey(
  { apiKeyId }: { apiKeyId: string },
  {
    prismaClient = prisma,
    auditLogs: recorder = auditLogs,
  }: { prismaClient?: PrismaClient; auditLogs?: AuditRecorder } = {}
): Promise<CompromisedCredentialResult> {
  const now = new Date();
  const key = await prismaClient.apiKey.findFirst({
    where: {
      id: apiKeyId,
      revokedAt: null,
      AND: [
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        // A key past its quarantine deadline already stopped working.
        { OR: [{ quarantineExpiresAt: null }, { quarantineExpiresAt: { gt: now } }] },
      ],
    },
    select: {
      id: true,
      name: true,
      lastFour: true,
      keyHash: true,
      expiresAt: true,
      quarantineExpiresAt: true,
      runtimeEnvironment: {
        select: { id: true, type: true, organizationId: true, projectId: true },
      },
    },
  });

  if (!key) {
    return { outcome: "not_current" };
  }

  const quarantineEnd = quarantineDeadline(key.runtimeEnvironment.type, now);
  // A key that expires sooner still stops then: the deadline we report must not promise longer.
  const deadline =
    quarantineEnd && key.expiresAt && key.expiresAt < quarantineEnd ? key.expiresAt : quarantineEnd;
  const audited = additionalApiKeyForAudit(key);

  if (!deadline) {
    const revoked = await prismaClient.apiKey.updateMany({
      where: { id: key.id, revokedAt: null },
      data: { revokedAt: now },
    });
    if (revoked.count === 0) return { outcome: "not_current" };

    markCredentialHashRevoked(key.keyHash, { revokedBy: SYSTEM_ACTOR, reason: "revoked" });
    recordApiKeyQuarantineEvent(
      recorder,
      audited,
      { action: "api_key.revoked", reason: "leaked" },
      LEAK_RESPONDER
    );
    return { outcome: "revoked" };
  }

  // A second report must not push an existing quarantine further out.
  if (key.quarantineExpiresAt) {
    return { outcome: "quarantined", quarantineExpiresAt: key.quarantineExpiresAt };
  }

  const quarantined = await prismaClient.apiKey.updateMany({
    where: { id: key.id, revokedAt: null, quarantineExpiresAt: null },
    data: { quarantinedAt: now, quarantineExpiresAt: deadline },
  });
  if (quarantined.count === 0) {
    // Another report quarantined it first.
    return respondToCompromisedApiKey({ apiKeyId }, { prismaClient, auditLogs: recorder });
  }

  markCredentialHashRevoked(key.keyHash, {
    revokedBy: SYSTEM_ACTOR,
    reason: "revoked",
    graceUntil: deadline,
  });
  recordApiKeyQuarantineEvent(
    recorder,
    audited,
    { action: "api_key.quarantined", reason: "leaked", expiresAt: deadline },
    LEAK_RESPONDER
  );
  return { outcome: "quarantined", quarantineExpiresAt: deadline };
}

/**
 * Revokes a compromised personal access token. It has no environment, so it is never quarantined.
 */
export async function respondToCompromisedPersonalAccessToken(
  personalAccessTokenId: string,
  { prismaClient = prisma }: { prismaClient?: PrismaClient } = {}
): Promise<CompromisedCredentialResult> {
  const token = await prismaClient.personalAccessToken.findFirst({
    where: { id: personalAccessTokenId, revokedAt: null },
    select: { id: true, userId: true },
  });
  if (!token) {
    return { outcome: "not_current" };
  }

  // The system revokes it: billing's admin request has no actor, and the owner didn't do it.
  try {
    await revokePersonalAccessToken(token.id, token.userId, {
      reason: "revoked",
      auditReason: "leaked",
      revokedBy: LEAK_RESPONDER,
    });
  } catch (error) {
    // Revoked since the read, by the owner or a concurrent report of the same token.
    const live = await prismaClient.personalAccessToken.findFirst({
      where: { id: token.id, revokedAt: null },
      select: { id: true },
    });
    if (!live) return { outcome: "not_current" };
    throw error;
  }
  return { outcome: "revoked" };
}

/**
 * Revokes a compromised organization access token and records `oat.revoked`. Like a PAT, it has
 * no environment, so it is never quarantined. OATs have no credential fingerprints to mark.
 */
export async function respondToCompromisedOrganizationAccessToken(
  organizationAccessTokenId: string,
  {
    prismaClient = prisma,
    auditLogs: recorder = auditLogs,
  }: { prismaClient?: PrismaClient; auditLogs?: AuditRecorder } = {}
): Promise<CompromisedCredentialResult> {
  // Revoked once: a second report finds it already revoked and records nothing.
  const [token] = await prismaClient.organizationAccessToken.updateManyAndReturn({
    where: { id: organizationAccessTokenId, revokedAt: null },
    data: { revokedAt: new Date() },
    select: { id: true, name: true, organizationId: true },
  });
  if (!token) {
    return { outcome: "not_current" };
  }

  recorder.record({
    category: "credentials",
    action: "oat.revoked",
    organizationId: token.organizationId,
    target: { type: "oat", id: token.id, name: token.name },
    changes: { reason: "leaked" },
    actor: LEAK_RESPONDER,
    source: "system",
  });
  return { outcome: "revoked" };
}

function additionalApiKeyForAudit(key: {
  id: string;
  name: string;
  lastFour: string;
  runtimeEnvironment: AuditedEnvironment;
}) {
  return {
    kind: "additional_api_key" as const,
    id: key.id,
    name: key.name,
    last4: key.lastFour,
    environment: key.runtimeEnvironment,
  };
}
