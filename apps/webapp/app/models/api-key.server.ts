import type {
  PrismaClient,
  PrismaTransactionClient,
  RuntimeEnvironment,
} from "@trigger.dev/database";
import { CUSTOM_API_KEY_PRESET_ID } from "@trigger.dev/plugins";
import {
  FULL_ACCESS_PRESET_ID,
  parseIpRanges,
  scopesGrantFullAccess,
  type HostRbacController,
} from "@trigger.dev/rbac";
import cuid from "cuid";
import { customAlphabet } from "nanoid";
import { MAX_API_KEY_TASK_IDENTIFIERS } from "~/consts";
import { $transaction, boundedIn, prisma } from "~/db.server";
import { RuntimeEnvironmentType } from "~/database-types";
import { env } from "~/env.server";
import { apiKeyTelemetry, type ApiKeyTelemetry } from "~/services/apiKeyTelemetry.server";
import { auditLogs } from "~/services/auditLogs/auditLogs.server";
import {
  markCredentialHashRevoked,
  markRootApiKeyRevoked,
  saveCredentialFingerprint,
  saveRootApiKeyFingerprint,
  userActor,
} from "~/services/credentialFingerprints.server";
import {
  type AuditRecorder,
  recordApiKeyQuarantineEvent,
  rootApiKeyForAudit,
} from "~/services/apiKeyQuarantineAudit.server";
import { logger } from "~/services/logger.server";
import { rbac } from "~/services/rbac.server";
import { generateAdditionalApiKey, generateRootApiKey } from "~/utils/apiKeys";
import {
  EXPIRED_API_KEY_MESSAGE,
  MISSING_API_KEY_MESSAGE,
  REVOKED_API_KEY_MESSAGE,
} from "~/utils/apiKeyAccess";
import {
  API_KEY_NOTE_MAX_LENGTH,
  API_KEY_NOTE_TOO_LONG_MESSAGE,
  normalizeApiKeyNote,
} from "~/utils/apiKeyNote";
import { apiKeyPresetOptions } from "~/v3/buildEnvVarsCutoffInstance.server";
import { controlPlaneResolver } from "~/v3/runOpsMigration/controlPlaneResolver.server";

const apiKeyId = customAlphabet(
  "1234567890abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ",
  12
);

const REVOKED_API_KEY_GRACE_PERIOD_MS = 24 * 60 * 60 * 1000;

/** How long a leaked production or staging key keeps working for triggering only. */
export const API_KEY_QUARANTINE_MS = 24 * 60 * 60 * 1000;

type RootApiKeyMutationInput = {
  userId: string;
  environmentId: string;
};

type RegenerateApiKeyInput = RootApiKeyMutationInput & {
  revokeImmediately?: boolean;
  allowHidden?: boolean;
};

export class RootApiKeyNotVisibleError extends Error {
  constructor() {
    super("The root API key is no longer visible");
    this.name = "RootApiKeyNotVisibleError";
  }
}

export function isApiKeyUserError(error: unknown): boolean {
  return (
    error instanceof RootApiKeyNotVisibleError ||
    (error instanceof Error && error.constructor === Error)
  );
}

async function findRootApiKeyEnvironment(
  { userId, environmentId }: RootApiKeyMutationInput,
  prismaClient: PrismaClient,
  { allowHidden = false }: { allowHidden?: boolean } = {}
) {
  const requestedEnvironment = await prismaClient.runtimeEnvironment.findFirst({
    where: {
      id: environmentId,
      organization: { members: { some: { userId } } },
      OR: [
        { type: { not: RuntimeEnvironmentType.DEVELOPMENT } },
        {
          type: RuntimeEnvironmentType.DEVELOPMENT,
          orgMember: { userId },
        },
      ],
    },
    select: { id: true, parentEnvironmentId: true },
  });

  if (!requestedEnvironment) {
    throw new Error("User does not have permission to manage this root API key");
  }

  const environment = await prismaClient.runtimeEnvironment.findFirst({
    where: {
      id: requestedEnvironment.parentEnvironmentId ?? requestedEnvironment.id,
      organization: { members: { some: { userId } } },
      OR: [
        { type: { not: RuntimeEnvironmentType.DEVELOPMENT } },
        {
          type: RuntimeEnvironmentType.DEVELOPMENT,
          orgMember: { userId },
        },
      ],
    },
    select: {
      id: true,
      apiKey: true,
      pkApiKey: true,
      rootApiKeyHiddenAt: true,
      type: true,
      organizationId: true,
      projectId: true,
      branchName: true,
    },
  });

  if (!environment) {
    throw new Error("User does not have permission to manage this root API key");
  }

  if (environment.apiKey === null || (environment.rootApiKeyHiddenAt && !allowHidden)) {
    throw new RootApiKeyNotVisibleError();
  }

  return environment;
}

async function lockRootApiKeyEnvironment(
  prismaClient: PrismaTransactionClient,
  environmentId: string,
  { allowHidden = false }: { allowHidden?: boolean } = {}
) {
  const [environment] = await prismaClient.$queryRaw<
    Array<{ apiKey: string; rootApiKeyHiddenAt: Date | null }>
  >`
    SELECT "apiKey", "rootApiKeyHiddenAt"
    FROM "public"."RuntimeEnvironment"
    WHERE "id" = ${environmentId} AND "apiKey" IS NOT NULL
    FOR UPDATE
  `;

  if (!environment || (environment.rootApiKeyHiddenAt && !allowHidden)) {
    throw new RootApiKeyNotVisibleError();
  }

  return environment;
}

export async function regenerateApiKey(
  { revokeImmediately = false, allowHidden = false, ...input }: RegenerateApiKeyInput,
  { prismaClient = prisma }: { prismaClient?: PrismaClient } = {}
) {
  const environment = await findRootApiKeyEnvironment(input, prismaClient, { allowHidden });
  const newApiKey = createApiKeyForEnv(environment.type);
  const newPkApiKey = createPkApiKeyForEnv(environment.type);
  const revokedApiKeyExpiresAt = new Date(Date.now() + REVOKED_API_KEY_GRACE_PERIOD_MS);
  await saveRootApiKeyFingerprint(newApiKey, environment, userActor(input.userId));

  const rotatedEnvironment = await $transaction(
    prismaClient,
    "regenerate root API key",
    async (tx) => {
      const currentEnvironment = await lockRootApiKeyEnvironment(tx, environment.id, {
        allowHidden,
      });

      await tx.runtimeEnvironment.update({
        where: { id: environment.id },
        data: {
          apiKey: newApiKey,
          pkApiKey: newPkApiKey,
        },
      });

      let graceEndedApiKeys: string[] = [];
      if (revokeImmediately) {
        const now = new Date();
        const graceEnded = await tx.revokedApiKey.updateManyAndReturn({
          where: { runtimeEnvironmentId: environment.id, expiresAt: { gt: now } },
          data: { expiresAt: now },
          select: { apiKey: true },
        });
        graceEndedApiKeys = graceEnded.map((revoked) => revoked.apiKey);
      } else {
        await tx.revokedApiKey.create({
          data: {
            apiKey: currentEnvironment.apiKey,
            runtimeEnvironmentId: environment.id,
            expiresAt: revokedApiKeyExpiresAt,
          },
        });
      }

      return {
        updatedEnvironment: {
          ...environment,
          apiKey: newApiKey,
          pkApiKey: newPkApiKey,
          rootApiKeyHiddenAt: currentEnvironment.rootApiKeyHiddenAt,
        },
        previousApiKey: currentEnvironment.apiKey,
        graceEndedApiKeys,
      };
    }
  );

  if (!rotatedEnvironment) {
    throw new Error("The root API key could not be regenerated");
  }

  controlPlaneResolver.invalidateEnvironment(environment.id);

  // Each old key gets a fingerprint first if it has none (made before fingerprints), so its
  // revocation is recorded rather than lost.
  const revokedBy = userActor(input.userId);
  markRootApiKeyRevoked(rotatedEnvironment.previousApiKey, environment, {
    revokedBy,
    reason: revokeImmediately ? "rotated_immediately" : "rotated",
    graceUntil: revokeImmediately ? null : revokedApiKeyExpiresAt,
    replacedBy: newApiKey,
  });
  const graceEndedAt = new Date();
  for (const apiKey of rotatedEnvironment.graceEndedApiKeys) {
    markRootApiKeyRevoked(apiKey, environment, {
      revokedBy,
      reason: "rotated_immediately",
      graceUntil: graceEndedAt,
    });
  }
  auditLogs.record({
    category: "credentials",
    action: "api_key.rotated",
    ...rootApiKeyAuditFields(environment),
    // Ending the grace period of keys rotated earlier revokes them too.
    keyLast4s: [
      rotatedEnvironment.previousApiKey,
      newApiKey,
      ...rotatedEnvironment.graceEndedApiKeys,
    ].map((apiKey) => apiKey.slice(-4)),
    changes: {
      previousKeyLast4: rotatedEnvironment.previousApiKey.slice(-4),
      newKeyLast4: newApiKey.slice(-4),
      graceUntil: revokeImmediately ? null : revokedApiKeyExpiresAt.toISOString(),
    },
  });

  return rotatedEnvironment.updatedEnvironment;
}

/**
 * Ends a previous root key's grace period or quarantine now, without rotating the current key.
 * Lets the owner cut off a leaked key as soon as everything uses its replacement. Returns false
 * when the key had already stopped working.
 */
export async function revokePreviousRootApiKey(
  {
    environmentId,
    revokedApiKeyId,
    userId,
  }: { environmentId: string; revokedApiKeyId: string; userId: string },
  {
    prismaClient = prisma,
    auditLogs: recorder = auditLogs,
  }: { prismaClient?: PrismaClient; auditLogs?: AuditRecorder } = {}
): Promise<boolean> {
  const now = new Date();
  const [ended] = await prismaClient.revokedApiKey.updateManyAndReturn({
    where: { id: revokedApiKeyId, runtimeEnvironmentId: environmentId, expiresAt: { gt: now } },
    data: { expiresAt: now },
    select: {
      apiKey: true,
      runtimeEnvironment: {
        select: { id: true, type: true, organizationId: true, projectId: true },
      },
    },
  });
  if (!ended) return false;

  controlPlaneResolver.invalidateEnvironment(environmentId);
  const environment = ended.runtimeEnvironment;
  markRootApiKeyRevoked(ended.apiKey, environment, {
    revokedBy: userActor(userId),
    reason: "rotated_immediately",
    graceUntil: now,
  });
  recordApiKeyQuarantineEvent(recorder, rootApiKeyForAudit(ended.apiKey, environment), {
    action: "api_key.revoked",
    reason: "manual",
  });
  return true;
}

export async function disableRootApiKeyVisibility(
  input: RootApiKeyMutationInput,
  { prismaClient = prisma }: { prismaClient?: PrismaClient } = {}
) {
  const environment = await findRootApiKeyEnvironment(input, prismaClient);
  const newApiKey = createApiKeyForEnv(environment.type);
  const newPkApiKey = createPkApiKeyForEnv(environment.type);
  const rootApiKeyHiddenAt = new Date();
  const revokedApiKeyExpiresAt = new Date(Date.now() + REVOKED_API_KEY_GRACE_PERIOD_MS);
  await saveRootApiKeyFingerprint(newApiKey, environment, userActor(input.userId));

  const hiddenEnvironment = await $transaction(
    prismaClient,
    "disable root API key visibility",
    async (tx) => {
      const currentEnvironment = await lockRootApiKeyEnvironment(tx, environment.id);

      await tx.runtimeEnvironment.update({
        where: { id: environment.id },
        data: {
          apiKey: newApiKey,
          pkApiKey: newPkApiKey,
          rootApiKeyHiddenAt,
        },
      });

      await tx.revokedApiKey.create({
        data: {
          apiKey: currentEnvironment.apiKey,
          runtimeEnvironmentId: environment.id,
          expiresAt: revokedApiKeyExpiresAt,
        },
      });

      return {
        updatedEnvironment: {
          ...environment,
          apiKey: newApiKey,
          pkApiKey: newPkApiKey,
          rootApiKeyHiddenAt,
        },
        previousApiKey: currentEnvironment.apiKey,
      };
    }
  );

  if (!hiddenEnvironment) {
    throw new Error("Root API key visibility could not be disabled");
  }

  controlPlaneResolver.invalidateEnvironment(environment.id);

  markRootApiKeyRevoked(hiddenEnvironment.previousApiKey, environment, {
    revokedBy: userActor(input.userId),
    reason: "hidden",
    graceUntil: revokedApiKeyExpiresAt,
    replacedBy: newApiKey,
  });
  auditLogs.record({
    category: "credentials",
    action: "api_key.root_visibility_disabled",
    ...rootApiKeyAuditFields(environment),
    keyLast4s: [hiddenEnvironment.previousApiKey.slice(-4), newApiKey.slice(-4)],
    changes: {
      previousKeyLast4: hiddenEnvironment.previousApiKey.slice(-4),
      newKeyLast4: newApiKey.slice(-4),
      graceUntil: revokedApiKeyExpiresAt.toISOString(),
    },
  });

  return hiddenEnvironment.updatedEnvironment;
}

export async function createEnvironmentApiKey(
  {
    environmentId,
    taskEnvironmentId,
    userId,
    name,
    description,
    expiresAt,
    presetId,
    taskIdentifiers,
    capabilities,
    allowedIpRanges,
  }: {
    environmentId: string;
    taskEnvironmentId: string;
    userId: string;
    name: string;
    // Optional one-line note; blank becomes null.
    description?: string | null;
    expiresAt?: Date;
    presetId: string;
    taskIdentifiers?: string[];
    capabilities?: Record<string, string>;
    // Raw user input: addresses or CIDR ranges. Empty or omitted allows any IP.
    allowedIpRanges?: string[];
  },
  {
    prismaClient = prisma,
    rbacController = rbac,
    telemetryRecorder = apiKeyTelemetry,
    buildEnvVarsCutoff,
    allowPrivateIpRanges = env.API_KEY_ALLOW_PRIVATE_IP_RANGES,
  }: {
    prismaClient?: PrismaClient;
    rbacController?: Pick<HostRbacController, "prepareApiKeyPolicy">;
    telemetryRecorder?: ApiKeyTelemetry;
    buildEnvVarsCutoff?: Date;
    allowPrivateIpRanges?: boolean;
  } = {}
) {
  const environment = await prismaClient.runtimeEnvironment.findFirst({
    where: {
      id: environmentId,
      organization: { members: { some: { userId } } },
    },
    select: { id: true, type: true, organizationId: true, projectId: true },
  });

  if (!environment) {
    throw new Error("Environment not found");
  }

  if (expiresAt && expiresAt.getTime() <= Date.now()) {
    throw new Error("Expiration must be in the future");
  }

  const note = normalizeApiKeyNote(description);
  if (note !== null && note.length > API_KEY_NOTE_MAX_LENGTH) {
    throw new Error(API_KEY_NOTE_TOO_LONG_MESSAGE);
  }

  const ipRanges = parseIpRanges(allowedIpRanges ?? [], {
    allowNonPublicRanges: allowPrivateIpRanges,
  });
  if (!ipRanges.ok) {
    telemetryRecorder.recordOperation("create", "rejected", "invalid_ip_ranges");
    throw new Error(ipRanges.error);
  }

  const prepared = await prepareEnvironmentApiKeyPolicy(
    {
      environment,
      taskEnvironmentId,
      presetId,
      taskIdentifiers,
      capabilities,
    },
    { prismaClient, rbacController, telemetryRecorder, buildEnvVarsCutoff }
  );

  return issueEnvironmentApiKey(
    {
      environment,
      userId,
      name,
      description: note,
      expiresAt,
      policy: prepared.policy,
      allowedIpRanges: ipRanges.ranges,
    },
    { prismaClient, telemetryRecorder }
  );
}

/** Stores a new key whose settings have already been validated, and returns its secret once. */
async function issueEnvironmentApiKey(
  {
    environment,
    userId,
    name,
    description,
    expiresAt,
    policy,
    allowedIpRanges,
  }: {
    environment: AuditEnvironment;
    userId: string;
    name: string;
    description: string | null;
    expiresAt?: Date;
    policy: { presetId: string | null; scopes: string[] };
    allowedIpRanges: string[];
  },
  {
    prismaClient,
    telemetryRecorder,
  }: { prismaClient: PrismaClient; telemetryRecorder: ApiKeyTelemetry }
) {
  const generated = generateAdditionalApiKey(environment.type);
  // The id is chosen here so the key's fingerprint can name its row.
  const newApiKeyId = cuid();
  await saveCredentialFingerprint({
    kind: "additional_api_key",
    value: generated.apiKey,
    organizationId: environment.organizationId,
    projectId: environment.projectId,
    environmentId: environment.id,
    credentialId: newApiKeyId,
    name,
    createdBy: userActor(userId),
    expiresAt,
  });
  const apiKey = await (async () => {
    try {
      const create = (client: Pick<PrismaClient, "apiKey">) =>
        client.apiKey.create({
          data: {
            id: newApiKeyId,
            name,
            description,
            keyHash: generated.keyHash,
            lastFour: generated.lastFour,
            runtimeEnvironmentId: environment.id,
            createdByUserId: userId,
            expiresAt,
            presetId: policy.presetId,
            scopes: policy.scopes,
            allowedIpRanges,
          },
        });
      if (environment.type !== "DEVELOPMENT") {
        return await create(prismaClient);
      }
      const created = await $transaction(
        prismaClient,
        "create development API key",
        async (tx) => {
          const members = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT m."id" FROM "OrgMember" m
          JOIN "RuntimeEnvironment" e ON e."orgMemberId" = m."id"
          WHERE e."id" = ${environment.id}
            AND m."organizationId" = ${environment.organizationId}
            AND m."userId" = ${userId}
          FOR UPDATE OF m
        `;
          if (members.length === 0) {
            return null;
          }
          return create(tx);
        },
        { isolationLevel: "Serializable" }
      );
      if (created === undefined) {
        throw new Error("Failed to create development API key");
      }
      return created;
    } catch (error) {
      telemetryRecorder.recordOperation("create", "error", "database_error");
      throw error;
    }
  })();
  if (apiKey === null) {
    telemetryRecorder.recordOperation("create", "rejected", "membership_removed");
    throw new Error("Environment not found");
  }
  telemetryRecorder.recordOperation("create", "success");
  auditLogs.record({
    category: "credentials",
    action: "api_key.created",
    ...additionalApiKeyAuditFields(environment, apiKey),
    changes: {
      presetId: apiKey.presetId,
      scopes: sortedList(apiKey.scopes),
      expiresAt: apiKey.expiresAt?.toISOString() ?? null,
      allowedIpRanges: sortedList(apiKey.allowedIpRanges),
    },
  });

  return { apiKey, plaintext: generated.apiKey };
}

const API_KEY_NAME_MAX_LENGTH = 64;
const API_KEY_COPY_SUFFIX = " (copy)";
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Creates a new key with the same access, tasks, note, allowed IP ranges and lifetime as an
 * existing one. The access goes through the same policy check as a new key, and the copy is
 * refused unless that check grants exactly what the original holds.
 */
export async function duplicateEnvironmentApiKey(
  {
    environmentId,
    userId,
    apiKeyId,
  }: {
    environmentId: string;
    userId: string;
    apiKeyId: string;
  },
  {
    prismaClient = prisma,
    rbacController = rbac,
    telemetryRecorder = apiKeyTelemetry,
    buildEnvVarsCutoff,
  }: {
    prismaClient?: PrismaClient;
    rbacController?: Pick<HostRbacController, "prepareApiKeyPolicy" | "describeApiKeyPolicy">;
    telemetryRecorder?: ApiKeyTelemetry;
    buildEnvVarsCutoff?: Date;
  } = {}
) {
  const environment = await prismaClient.runtimeEnvironment.findFirst({
    where: {
      id: environmentId,
      organization: { members: { some: { userId } } },
    },
    select: { id: true, type: true, organizationId: true, projectId: true },
  });

  if (!environment) {
    throw new Error("Environment not found");
  }

  const source = await prismaClient.apiKey.findFirst({
    where: { id: apiKeyId, runtimeEnvironmentId: environment.id, issuedBy: "USER" },
    select: {
      name: true,
      description: true,
      createdAt: true,
      expiresAt: true,
      revokedAt: true,
      quarantinedAt: true,
      quarantineExpiresAt: true,
      presetId: true,
      scopes: true,
      allowedIpRanges: true,
    },
  });
  // Only a key that still works in full can be copied: a quarantined key keeps its stored
  // scopes, so a copy would get back the access the quarantine took away.
  const inactive = !source
    ? ({ reason: "not_found_or_revoked", message: MISSING_API_KEY_MESSAGE } as const)
    : source.revokedAt
      ? ({
          reason: "not_found_or_revoked",
          message: "This key was revoked, so it can't be duplicated.",
        } as const)
      : source.quarantinedAt || source.quarantineExpiresAt
        ? ({
            reason: "quarantined",
            message: "This key is quarantined, so it can't be duplicated.",
          } as const)
        : source.expiresAt && source.expiresAt.getTime() <= Date.now()
          ? ({
              reason: "expired",
              message: "This key has expired, so it can't be duplicated.",
            } as const)
          : undefined;
  if (!source || inactive) {
    telemetryRecorder.recordOperation(
      "create",
      "rejected",
      inactive?.reason ?? "not_found_or_revoked"
    );
    throw new Error(inactive?.message);
  }

  const policy = await prepareDuplicateApiKeyPolicy(
    { environment, source },
    { prismaClient, rbacController, telemetryRecorder, buildEnvVarsCutoff }
  );

  return issueEnvironmentApiKey(
    {
      environment,
      userId,
      name: duplicateApiKeyName(source.name),
      description: source.description,
      expiresAt: source.expiresAt
        ? duplicateApiKeyExpiry(source.createdAt, source.expiresAt)
        : undefined,
      policy,
      allowedIpRanges: source.allowedIpRanges,
    },
    { prismaClient, telemetryRecorder }
  );
}

function duplicateApiKeyName(name: string): string {
  const stem = name.slice(0, API_KEY_NAME_MAX_LENGTH - API_KEY_COPY_SUFFIX.length).trimEnd();
  return `${stem}${API_KEY_COPY_SUFFIX}`;
}

/** The original's lifetime in whole days, counted from today and ending at a UTC midnight. */
function duplicateApiKeyExpiry(createdAt: Date, expiresAt: Date, now = new Date()): Date {
  const days = Math.max(0, Math.floor((expiresAt.getTime() - createdAt.getTime()) / DAY_MS));
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + days + 1));
}

async function prepareDuplicateApiKeyPolicy(
  {
    environment,
    source,
  }: {
    environment: AuditEnvironment;
    source: { presetId: string | null; scopes: string[] };
  },
  {
    rbacController,
    ...options
  }: {
    prismaClient: PrismaClient;
    rbacController: Pick<HostRbacController, "prepareApiKeyPolicy" | "describeApiKeyPolicy">;
    telemetryRecorder: ApiKeyTelemetry;
    buildEnvVarsCutoff?: Date;
  }
) {
  const candidates: Array<{
    presetId: string;
    taskIdentifiers?: string[];
    capabilities?: Record<string, string>;
  }> = [];
  if (scopesGrantFullAccess(source.scopes)) {
    candidates.push({ presetId: FULL_ACCESS_PRESET_ID });
  } else {
    const { taskIdentifiers, capabilities } = await rbacController.describeApiKeyPolicy(source);
    // The key's preset first, then the same access as a custom key: the preset may have
    // changed or been deleted since the key was made.
    if (source.presetId && source.presetId !== CUSTOM_API_KEY_PRESET_ID) {
      candidates.push({ presetId: source.presetId, taskIdentifiers });
    }
    candidates.push({ presetId: CUSTOM_API_KEY_PRESET_ID, taskIdentifiers, capabilities });
  }

  const wanted = sortedList(source.scopes);
  let failure: unknown = new Error(
    "This key's access can't be copied to a new key. Create a new API key instead."
  );
  for (const candidate of candidates) {
    try {
      const { policy } = await prepareEnvironmentApiKeyPolicy(
        { environment, ...candidate },
        { rbacController, ...options }
      );
      if (sortedList(policy.scopes) === wanted) {
        return policy;
      }
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

async function prepareEnvironmentApiKeyPolicy(
  {
    environment,
    taskEnvironmentId,
    presetId,
    taskIdentifiers,
    capabilities,
  }: {
    environment: { id: string; organizationId: string; type: keyof typeof RuntimeEnvironmentType };
    /** The branch whose tasks can be selected. Left out, any environment the key works in counts. */
    taskEnvironmentId?: string;
    presetId: string;
    taskIdentifiers?: string[];
    capabilities?: Record<string, string>;
  },
  {
    prismaClient,
    rbacController,
    telemetryRecorder,
    buildEnvVarsCutoff,
  }: {
    prismaClient: PrismaClient;
    rbacController: Pick<HostRbacController, "prepareApiKeyPolicy">;
    telemetryRecorder: ApiKeyTelemetry;
    buildEnvVarsCutoff?: Date;
  }
) {
  const selectedTasks = [...new Set(taskIdentifiers?.map((task) => task.trim()).filter(Boolean))];

  if (selectedTasks.length > MAX_API_KEY_TASK_IDENTIFIERS) {
    throw new Error(`You can select at most ${MAX_API_KEY_TASK_IDENTIFIERS} tasks for an API key`);
  }
  if (selectedTasks.length > 0) {
    const matchingTasks = await prismaClient.taskIdentifier.groupBy({
      by: ["slug"],
      where: {
        runtimeEnvironmentId: taskEnvironmentId,
        slug: { in: boundedIn(selectedTasks) },
        runtimeEnvironment: {
          OR: [{ id: environment.id }, { parentEnvironmentId: environment.id }],
        },
      },
    });

    if (matchingTasks.length !== selectedTasks.length) {
      throw new Error("One or more selected tasks are not available in this environment");
    }
  }

  const presetOptions = await apiKeyPresetOptions(environment.organizationId, environment.type, {
    prismaClient,
    cutoff: buildEnvVarsCutoff,
  });
  let prepared: Awaited<ReturnType<typeof rbacController.prepareApiKeyPolicy>>;
  try {
    prepared = await rbacController.prepareApiKeyPolicy({
      organizationId: environment.organizationId,
      presetId,
      taskIdentifiers: selectedTasks.length > 0 ? selectedTasks : undefined,
      capabilities,
      presetOptions,
    });
  } catch (error) {
    telemetryRecorder.recordOperation("prepare_policy", "error", "policy_error");
    throw error;
  }

  if (!prepared.ok) {
    telemetryRecorder.recordOperation("prepare_policy", "rejected", "policy_rejected");
    throw new Error(prepared.error);
  }
  telemetryRecorder.recordOperation("prepare_policy", "success");

  return prepared;
}

export async function updateEnvironmentApiKeyAccess(
  {
    environmentId,
    taskEnvironmentId,
    userId,
    apiKeyId,
    presetId,
    taskIdentifiers,
    capabilities,
  }: {
    environmentId: string;
    taskEnvironmentId: string;
    userId: string;
    apiKeyId: string;
    presetId: string;
    taskIdentifiers?: string[];
    capabilities?: Record<string, string>;
  },
  {
    prismaClient = prisma,
    rbacController = rbac,
    telemetryRecorder = apiKeyTelemetry,
    buildEnvVarsCutoff,
  }: {
    prismaClient?: PrismaClient;
    rbacController?: Pick<HostRbacController, "prepareApiKeyPolicy">;
    telemetryRecorder?: ApiKeyTelemetry;
    buildEnvVarsCutoff?: Date;
  } = {}
) {
  const environment = await prismaClient.runtimeEnvironment.findFirst({
    where: {
      id: environmentId,
      organization: { members: { some: { userId } } },
    },
    select: { id: true, type: true, organizationId: true, projectId: true },
  });

  if (!environment) {
    throw new Error("Environment not found");
  }

  const findApiKey = () =>
    prismaClient.apiKey.findFirst({
      where: { id: apiKeyId, runtimeEnvironmentId: environment.id, issuedBy: "USER" },
      select: {
        id: true,
        name: true,
        lastFour: true,
        revokedAt: true,
        expiresAt: true,
        presetId: true,
        scopes: true,
      },
    });
  const reject = (uneditable: UneditableApiKey): never => {
    telemetryRecorder.recordOperation("update_access", "rejected", uneditable.reason);
    throw new Error(uneditable.message);
  };

  const current = await findApiKey();
  const uneditable = uneditableApiKeyReason(current);
  if (!current || uneditable) {
    return reject(uneditable ?? MISSING_API_KEY);
  }

  const prepared = await prepareEnvironmentApiKeyPolicy(
    { environment, taskEnvironmentId, presetId, taskIdentifiers, capabilities },
    { prismaClient, rbacController, telemetryRecorder, buildEnvVarsCutoff }
  );

  const result = await (async () => {
    try {
      return await prismaClient.apiKey.updateMany({
        where: {
          id: apiKeyId,
          runtimeEnvironmentId: environment.id,
          issuedBy: "USER",
          revokedAt: null,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        data: { presetId: prepared.policy.presetId, scopes: prepared.policy.scopes },
      });
    } catch (error) {
      telemetryRecorder.recordOperation("update_access", "error", "database_error");
      throw error;
    }
  })();

  if (result.count !== 1) {
    reject(uneditableApiKeyReason(await findApiKey()) ?? MISSING_API_KEY);
  }

  telemetryRecorder.recordOperation("update_access", "success");
  logger.info("API key access updated", {
    apiKeyId,
    environmentId: environment.id,
    userId,
    fromPresetId: current.presetId,
    toPresetId: prepared.policy.presetId,
    added: prepared.policy.scopes.filter((scope) => !current.scopes.includes(scope)),
    removed: current.scopes.filter((scope) => !prepared.policy.scopes.includes(scope)),
  });
  // "Before" is read ahead of the update, so concurrent edits can make it stale.
  const scopesBefore = sortedList(current.scopes);
  const scopesAfter = sortedList(prepared.policy.scopes);
  if (current.presetId !== prepared.policy.presetId || scopesBefore !== scopesAfter) {
    auditLogs.record({
      category: "credentials",
      action: "api_key.access_changed",
      ...additionalApiKeyAuditFields(environment, current),
      changes: {
        presetId: { before: current.presetId, after: prepared.policy.presetId },
        scopes: { before: scopesBefore, after: scopesAfter },
      },
    });
  }
  return prepared.policy;
}

type UneditableApiKey = { reason: "not_found_or_revoked" | "expired"; message: string };

const MISSING_API_KEY: UneditableApiKey = {
  reason: "not_found_or_revoked",
  message: MISSING_API_KEY_MESSAGE,
};

function uneditableApiKeyReason(
  apiKey: { revokedAt: Date | null; expiresAt: Date | null } | null
): UneditableApiKey | undefined {
  if (!apiKey) {
    return MISSING_API_KEY;
  }
  if (apiKey.revokedAt) {
    return {
      reason: "not_found_or_revoked",
      message: REVOKED_API_KEY_MESSAGE,
    };
  }
  if (apiKey.expiresAt && apiKey.expiresAt.getTime() <= Date.now()) {
    return { reason: "expired", message: EXPIRED_API_KEY_MESSAGE };
  }
  return undefined;
}

export async function revokeEnvironmentApiKey(
  {
    environmentId,
    apiKeyId,
    userId,
  }: {
    environmentId: string;
    apiKeyId: string;
    /** Who revoked the key, for its audit fingerprint. */
    userId?: string;
  },
  {
    prismaClient = prisma,
    telemetryRecorder = apiKeyTelemetry,
  }: {
    prismaClient?: Pick<PrismaClient, "apiKey">;
    telemetryRecorder?: ApiKeyTelemetry;
  } = {}
) {
  const revoked = await (async () => {
    try {
      return await prismaClient.apiKey.updateManyAndReturn({
        where: {
          id: apiKeyId,
          runtimeEnvironmentId: environmentId,
          issuedBy: "USER",
          revokedAt: null,
        },
        data: { revokedAt: new Date() },
        select: {
          id: true,
          name: true,
          lastFour: true,
          keyHash: true,
          revokedAt: true,
          runtimeEnvironment: {
            select: { id: true, type: true, organizationId: true, projectId: true },
          },
        },
      });
    } catch (error) {
      telemetryRecorder.recordOperation("revoke", "error", "database_error");
      throw error;
    }
  })();

  if (revoked.length !== 1) {
    telemetryRecorder.recordOperation("revoke", "rejected", "not_found_or_revoked");
    throw new Error("API key not found or already revoked");
  }

  telemetryRecorder.recordOperation("revoke", "success");
  markCredentialHashRevoked(revoked[0].keyHash, {
    revokedBy: userId ? userActor(userId) : null,
    reason: "revoked",
    revokedAt: revoked[0].revokedAt ?? undefined,
  });
  auditLogs.record({
    category: "credentials",
    action: "api_key.revoked",
    ...additionalApiKeyAuditFields(revoked[0].runtimeEnvironment, revoked[0]),
  });
}

/** Replace the IP ranges an API key may be used from. An empty list allows any IP. */
export async function updateEnvironmentApiKeyIpRanges(
  {
    environmentId,
    apiKeyId,
    allowedIpRanges,
  }: {
    environmentId: string;
    apiKeyId: string;
    allowedIpRanges: string[];
  },
  {
    prismaClient = prisma,
    telemetryRecorder = apiKeyTelemetry,
    allowPrivateIpRanges = env.API_KEY_ALLOW_PRIVATE_IP_RANGES,
  }: {
    prismaClient?: Pick<PrismaClient, "apiKey">;
    telemetryRecorder?: ApiKeyTelemetry;
    allowPrivateIpRanges?: boolean;
  } = {}
): Promise<string[]> {
  const ipRanges = parseIpRanges(allowedIpRanges, { allowNonPublicRanges: allowPrivateIpRanges });
  if (!ipRanges.ok) {
    telemetryRecorder.recordOperation("update_ip_ranges", "rejected", "invalid_ip_ranges");
    throw new Error(ipRanges.error);
  }

  const { previous, result } = await (async () => {
    try {
      // Read for the audit event only, so skipped when recording is off; concurrent edits can make
      // it stale.
      const previous = auditLogs.isRecordingEnabled()
        ? await prismaClient.apiKey.findFirst({
            where: { id: apiKeyId, runtimeEnvironmentId: environmentId, issuedBy: "USER" },
            select: { allowedIpRanges: true },
          })
        : null;
      const result = await prismaClient.apiKey.updateManyAndReturn({
        where: {
          id: apiKeyId,
          runtimeEnvironmentId: environmentId,
          issuedBy: "USER",
          revokedAt: null,
        },
        data: { allowedIpRanges: ipRanges.ranges },
        select: {
          id: true,
          name: true,
          lastFour: true,
          runtimeEnvironment: {
            select: { id: true, type: true, organizationId: true, projectId: true },
          },
        },
      });
      return { previous, result };
    } catch (error) {
      telemetryRecorder.recordOperation("update_ip_ranges", "error", "database_error");
      throw error;
    }
  })();

  if (result.length !== 1) {
    telemetryRecorder.recordOperation("update_ip_ranges", "rejected", "not_found_or_revoked");
    throw new Error("API key not found or already revoked");
  }

  telemetryRecorder.recordOperation("update_ip_ranges", "success");
  const rangesBefore = sortedList(previous?.allowedIpRanges ?? []);
  const rangesAfter = sortedList(ipRanges.ranges);
  if (rangesBefore !== rangesAfter) {
    auditLogs.record({
      category: "credentials",
      action: "api_key.ip_ranges_updated",
      ...additionalApiKeyAuditFields(result[0].runtimeEnvironment, result[0]),
      changes: { allowedIpRanges: { before: rangesBefore, after: rangesAfter } },
    });
  }
  return ipRanges.ranges;
}

/** A list as one comparable, readable value for an audit event. */
function sortedList(values: string[]): string {
  return [...values].sort().join(", ");
}

type AuditEnvironment = {
  id: string;
  type: RuntimeEnvironment["type"];
  organizationId: string;
  projectId: string;
};

/** Where a root key event happened. The key has no row of its own: its environment names it. */
function rootApiKeyAuditFields(environment: AuditEnvironment) {
  return {
    organizationId: environment.organizationId,
    projectId: environment.projectId,
    environmentId: environment.id,
    environmentType: environment.type,
    target: { type: "root_api_key", id: environment.id, name: null },
  };
}

function additionalApiKeyAuditFields(
  environment: AuditEnvironment,
  apiKey: { id: string; name: string; lastFour: string }
) {
  return {
    organizationId: environment.organizationId,
    projectId: environment.projectId,
    environmentId: environment.id,
    environmentType: environment.type,
    target: { type: "additional_api_key", id: apiKey.id, name: apiKey.name },
    keyLast4s: [apiKey.lastFour],
  };
}

export function createApiKeyForEnv(envType: RuntimeEnvironment["type"]) {
  return generateRootApiKey(envType).apiKey;
}

export function createPkApiKeyForEnv(envType: RuntimeEnvironment["type"]) {
  return `pk_${envSlug(envType)}_${apiKeyId(20)}`;
}

export type EnvSlug = "dev" | "stg" | "prod" | "preview";

export function envSlug(environmentType: RuntimeEnvironment["type"]): EnvSlug {
  switch (environmentType) {
    case "DEVELOPMENT": {
      return "dev";
    }
    case "PRODUCTION": {
      return "prod";
    }
    case "STAGING": {
      return "stg";
    }
    case "PREVIEW": {
      return "preview";
    }
  }
}

export function isEnvSlug(maybeSlug: string): maybeSlug is EnvSlug {
  return ["dev", "stg", "prod", "preview"].includes(maybeSlug);
}

/** Set or clear an API key's note. Changes nothing else about the key. */
export async function updateEnvironmentApiKeyDescription(
  {
    environmentId,
    apiKeyId,
    description,
  }: {
    environmentId: string;
    apiKeyId: string;
    description: string | null;
  },
  {
    prismaClient = prisma,
    telemetryRecorder = apiKeyTelemetry,
  }: {
    prismaClient?: Pick<PrismaClient, "apiKey">;
    telemetryRecorder?: ApiKeyTelemetry;
  } = {}
): Promise<string | null> {
  const note = normalizeApiKeyNote(description);
  if (note !== null && note.length > API_KEY_NOTE_MAX_LENGTH) {
    telemetryRecorder.recordOperation("update_description", "rejected", "invalid_description");
    throw new Error(API_KEY_NOTE_TOO_LONG_MESSAGE);
  }

  const result = await (async () => {
    try {
      return await prismaClient.apiKey.updateMany({
        where: {
          id: apiKeyId,
          runtimeEnvironmentId: environmentId,
          issuedBy: "USER",
          revokedAt: null,
        },
        data: { description: note },
      });
    } catch (error) {
      telemetryRecorder.recordOperation("update_description", "error", "database_error");
      throw error;
    }
  })();

  if (result.count !== 1) {
    telemetryRecorder.recordOperation("update_description", "rejected", "not_found_or_revoked");
    throw new Error("API key not found or already revoked");
  }

  telemetryRecorder.recordOperation("update_description", "success");
  return note;
}
