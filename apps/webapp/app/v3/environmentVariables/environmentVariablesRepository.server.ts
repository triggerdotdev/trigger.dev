import cuid from "cuid";
import { EnvironmentKeyUnavailableError } from "~/services/environmentEncryption/wrapping.server";
import {
  EMPTY_ENV_VALUES_DISABLED,
  emptyEnvironmentVariableValuesEnabled,
} from "./emptyValuesFlag.server";
import { envVarGranted, type EnvVarGrant } from "@trigger.dev/core/v3";
import type { AuthenticatedEnvironment } from "@trigger.dev/core/v3/auth/environment";
import type { AuditLogChanges } from "@trigger.dev/plugins";
import {
  boundedIn,
  Prisma,
  type PrismaClient,
  type EnvironmentEncryptionPolicy,
  type RuntimeEnvironmentType,
} from "@trigger.dev/database";
import { z } from "zod";
import { environmentFullTitle } from "~/components/environments/EnvironmentLabel";
import {
  $replica,
  $transaction,
  prisma,
  type PrismaReplicaClient,
  type PrismaClientOrTransaction,
} from "~/db.server";
import { env } from "~/env.server";
import { auditLogs } from "~/services/auditLogs/auditLogs.server";
import { logger } from "~/services/logger.server";
import {
  checkProxyPolicy,
  DEFAULT_PROXY_ALLOWED_HEADERS,
  intersectProxyPolicy,
  parseProxyConfig,
  type ProxyPolicy,
} from "~/services/secretProxy/placeholder.server";
import { assertProjectVaultEnabled } from "~/services/secretProxy/projectVault.server";
import {
  assertVaultPoliciesValid,
  assertVaultValueSize,
  effectiveEnvironmentVariables,
  effectiveVaultPolicies,
  isInVault,
  lockVariableKeys,
} from "~/services/secretProxy/variables.server";
import { environmentEncryption } from "~/services/environmentEncryption/instance.server";
import {
  EnvironmentSecretStore,
  protectedSecretKeys,
  secretKeyPolicies,
} from "~/services/environmentEncryption/secretStore.server";
import type {
  EnvironmentEncryptionService,
  PreparedEnvironmentWrite,
} from "~/services/environmentEncryption/service.server";
import { deduplicateVariableArray } from "../deduplicateVariableArray.server";
import {
  availabilityColumns,
  effectiveAvailability,
  type EnvironmentVariableAvailability,
} from "./availability";
import { availabilityReading, type AvailabilityFilter } from "./availabilityView";
import {
  availabilityForChoice,
  availabilityOutcome,
  emptyAvailabilityCounts,
  isChange,
} from "./bulkAvailability";
import { VAULT_RUNS_ONLY_MESSAGE } from "./dashboardAvailability";
import {
  ENVIRONMENT_VARIABLE_KEY_TOO_LONG_ERROR,
  isBlacklistedVariable,
  MAX_ENVIRONMENT_VARIABLE_KEY_LENGTH,
  newKeysOverMaxLength,
  removeBlacklistedVariables,
} from "../environmentVariableRules.server";
import { generateFriendlyId } from "../friendlyIdentifiers";
import {
  type CreateAuditOptions,
  type CreateEnvironmentVariables,
  type CreateResult,
  type DeleteEnvironmentVariableValue,
  type DeleteValuesResult,
  type CopyEnvironmentVariableValues,
  type CopyValuesResult,
  type EnvironmentVariableUpdater,
  type EditEnvironmentVariable,
  type EditEnvironmentVariableValue,
  type EnvironmentVariable,
  type EnvironmentVariableWithSecret,
  type ProjectEnvironmentVariable,
  HIDDEN_FROM_BUILDS_ERROR,
  VALUE_NOT_FOUND_ERROR,
  VARIABLE_NOT_FOUND_ERROR,
  type Repository,
  type Result,
  type SetValuesAvailabilityResult,
} from "./repository";
import { orgFlags } from "~/v3/featureFlags.server";

function secretKeyProjectPrefix(projectId: string) {
  return `environmentvariable:${projectId}:`;
}

function secretKeyEnvironmentPrefix(projectId: string, environmentId: string) {
  return `${secretKeyProjectPrefix(projectId)}${environmentId}:`;
}

/**
 * A saved value ends an ignore of its Empty reason on the needs attention page: the situation
 * changed, so if the value is still empty the page shows it again. Every value write runs this in
 * its transaction (`create`, `copyValues`, `edit`, `editValue`).
 */
function clearIgnoredEmpty(
  tx: PrismaClientOrTransaction,
  variableIds: string[],
  environmentIds: string[]
) {
  return tx.environmentVariableIgnore.deleteMany({
    where: {
      variableId: { in: boundedIn(variableIds) },
      environmentId: { in: boundedIn(environmentIds) },
      reason: "EMPTY",
    },
  });
}

function secretKey(projectId: string, environmentId: string, key: string) {
  return `${secretKeyEnvironmentPrefix(projectId, environmentId)}${key}`;
}

function parseSecretKey(key: string) {
  const parts = key.split(":");
  return {
    projectId: parts[1],
    environmentId: parts[2],
    key: parts[3],
  };
}

const SecretValue = z.object({ secret: z.string() });

const REDACTED_VALUE = "<redacted>";

/** A committed change to one variable in one environment. Never carries the value. */
type EnvironmentVariableChange = {
  action: "envvar.created" | "envvar.updated" | "envvar.value_updated" | "envvar.deleted";
  variable: { id: string; key: string };
  environmentId: string;
  changes?: AuditLogChanges;
};

type AuditedProject = {
  organizationId: string;
  environments: Array<{ id: string; type: RuntimeEnvironmentType }>;
};

function environmentTypeOf(project: AuditedProject, environmentId: string) {
  return project.environments.find((e) => e.id === environmentId)?.type ?? null;
}

/** Call only after the transaction that made the changes has committed. */
function recordEnvironmentVariableChanges(
  projectId: string,
  project: AuditedProject,
  changes: EnvironmentVariableChange[]
) {
  for (const change of changes) {
    auditLogs.record({
      category: "envvars",
      action: change.action,
      organizationId: project.organizationId,
      projectId,
      environmentId: change.environmentId,
      environmentType: environmentTypeOf(project, change.environmentId),
      target: { type: "environment_variable", id: change.variable.id, name: change.variable.key },
      changes: change.changes ?? null,
    });
  }
}

async function keysHiddenFromBuilds(
  db: PrismaClientOrTransaction,
  projectId: string,
  environmentIds: string[],
  keys: string[]
) {
  const hidden = new Set<string>();
  for (const environmentId of environmentIds) {
    const values = await effectiveEnvironmentVariables(
      db,
      projectId,
      environmentId,
      undefined,
      keys
    );
    for (const value of values) {
      if (!value.availability.builds) hidden.add(value.key);
    }
  }
  return hidden;
}

/** Key of a stored value read for the audit log: one variable in one environment. */
function storedValueKey(variableId: string, environmentId: string) {
  return `${variableId}:${environmentId}`;
}

/** A value read before a write's transaction, with the id and version of its row. */
type StoredValue = { id: string; version: number; value: string };

/**
 * Whether a write of `value` kept the stored value: the row it replaced is the one read, at the
 * version read, and that held `value`. A row deleted and created again restarts its version, so
 * the id is compared too.
 */
function keepsStoredValue(
  stored: StoredValue | undefined,
  value: string,
  replaced: { id: string; version: number }
) {
  return (
    stored !== undefined &&
    stored.value === value &&
    stored.id === replaced.id &&
    stored.version === replaced.version
  );
}

type StoredAvailability = { availableInRuns: boolean; availableInBuilds: boolean };

/** What `#writeVariable` did to one environment's value. */
type WrittenValue = {
  created: boolean;
  /** The value row as this write replaced it; null when the value was new. */
  previous: { id: string; version: number; isSecret: boolean } | null;
  /** Whether the value is a secret after this write. */
  isSecret: boolean;
  availabilityChanges?: AuditLogChanges;
};

/** How long a write waits to learn whether its org records audit events before reading anyway. */
const AUDIT_RECORDING_CHECK_WAIT_MS = 200;

function availabilityChange(
  before: StoredAvailability,
  after: StoredAvailability
): AuditLogChanges | undefined {
  const changes: AuditLogChanges = {};
  if (before.availableInRuns !== after.availableInRuns) {
    changes.availableInRuns = { before: before.availableInRuns, after: after.availableInRuns };
  }
  if (before.availableInBuilds !== after.availableInBuilds) {
    changes.availableInBuilds = {
      before: before.availableInBuilds,
      after: after.availableInBuilds,
    };
  }
  return Object.keys(changes).length > 0 ? changes : undefined;
}

function newValueAvailabilityChanges(availability: StoredAvailability | undefined) {
  return availability && !(availability.availableInRuns && availability.availableInBuilds)
    ? availability
    : undefined;
}

function settingsChange(previous: { isSecret: boolean }, written: WrittenValue): AuditLogChanges {
  return {
    ...(previous.isSecret !== written.isSecret
      ? { isSecret: { before: previous.isSecret, after: written.isSecret } }
      : undefined),
    ...written.availabilityChanges,
  };
}

const RUNS_ONLY_COLUMNS = { availableInRuns: true, availableInBuilds: false };

/** Development has no builds: a bulk change only ever gives its values runs. */
const DEVELOPMENT_AVAILABILITY_WRITE = { availableInRuns: true };

/** Development has no builds: a copy out of it only carries a Builds only value, and one into it is always in runs. */
function copiedAvailability(
  stored: StoredAvailability,
  sourceType: RuntimeEnvironmentType,
  targetType: RuntimeEnvironmentType
): EnvironmentVariableAvailability | undefined {
  if (targetType === "DEVELOPMENT" && !stored.availableInRuns) return { runs: true, builds: false };
  if (sourceType === "DEVELOPMENT" && stored.availableInRuns) return undefined;
  return { runs: stored.availableInRuns, builds: stored.availableInBuilds };
}

const AVAILABLE_NOWHERE_ERROR = "A value must be available in runs, in builds or in both.";

const hiddenFromBuildsFailure = {
  success: false as const,
  error: HIDDEN_FROM_BUILDS_ERROR,
  hiddenFromBuilds: true as const,
};

function nowhereAvailable(availability: EnvironmentVariableAvailability | undefined) {
  return availability !== undefined && !availability.runs && !availability.builds;
}

const DEVELOPMENT_RUNS_REQUIRED_ERROR =
  "Development has no builds, so a value there must be available in runs.";

function developmentWithoutRuns(
  availability: EnvironmentVariableAvailability | undefined,
  environments: Array<{ type: RuntimeEnvironmentType }>
) {
  return (
    availability !== undefined &&
    !availability.runs &&
    environments.some((environment) => environment.type === "DEVELOPMENT")
  );
}

/**
 * What a caller is told when a write throws. An error from the database never reaches them as
 * text (it names tables, constraints and source lines): it is logged here and replaced with a
 * sentence. Errors raised by this app keep their own message.
 */
const POLICY_UPDATE_BATCH_SIZE = 1000;

/**
 * The policy `saveVaultValue` stores: the submitted fields over the value's current policy. Call
 * with the variable's lock held, so a concurrent save of another field isn't undone. `covered`
 * when the value was already in Vault, itself or through its parent.
 */
async function vaultPolicyToSave(
  tx: PrismaClientOrTransaction,
  variableId: string,
  environmentId: string,
  submitted: Partial<ProxyPolicy>
): Promise<{ policy: ProxyPolicy | "inherited"; covered: boolean }> {
  const environment = await tx.runtimeEnvironment.findFirstOrThrow({
    where: { id: environmentId },
    select: { parentEnvironmentId: true },
  });
  const values = await tx.environmentVariableValue.findMany({
    where: {
      variableId,
      isProxyOnly: true,
      environmentId: {
        in: boundedIn(
          environment.parentEnvironmentId
            ? [environmentId, environment.parentEnvironmentId]
            : [environmentId]
        ),
      },
    },
    select: { environmentId: true, proxyConfig: true },
  });
  const configOf = (id: string | null) =>
    values.find((value) => value.environmentId === id)?.proxyConfig;
  const own = configOf(environmentId);
  const inherited = configOf(environment.parentEnvironmentId);
  const covered = own !== undefined || inherited !== undefined;
  // A branch override in Vault through its parent follows the parent's policy until it's given
  // its own, so a save that sets no policy leaves it that way.
  if (
    own === undefined &&
    inherited !== undefined &&
    submitted.allowedHosts === undefined &&
    submitted.allowedHeaders === undefined
  ) {
    return { policy: "inherited", covered };
  }
  const currentConfig = own ?? inherited;
  const current = currentConfig === undefined ? undefined : parseProxyConfig(currentConfig);
  const checked = checkProxyPolicy({
    allowedHosts: submitted.allowedHosts ?? current?.allowedHosts ?? [],
    allowedHeaders:
      submitted.allowedHeaders ?? current?.allowedHeaders ?? DEFAULT_PROXY_ALLOWED_HEADERS,
  });
  if (!checked.policy) throw new Error(checked.message);
  return { policy: checked.policy, covered };
}

/**
 * Before these values are deleted or removed from Vault: a Preview branch's own value under one
 * of them keeps the policy it had through it, so a parent leaving Vault never unseals a branch or
 * widens its domains. Returns the environments whose Vault policy changes, to check once it's done.
 */
async function keepBranchVaultPolicies(
  tx: PrismaClientOrTransaction,
  projectId: string,
  deleting: Array<{ variableId: string; environmentId: string }>
): Promise<string[]> {
  const deletingKeys = new Set(deleting.map((v) => `${v.variableId}:${v.environmentId}`));
  const environments = await tx.runtimeEnvironment.findMany({
    where: { projectId, id: { in: boundedIn([...new Set(deleting.map((v) => v.environmentId))]) } },
    select: { id: true, parentEnvironmentId: true },
  });
  const scope = [
    ...new Set(environments.flatMap((env) => [env.id, env.parentEnvironmentId ?? env.id])),
  ];
  const vaultValues = await tx.environmentVariableValue.findMany({
    where: {
      isProxyOnly: true,
      variableId: { in: boundedIn([...new Set(deleting.map((v) => v.variableId))]) },
      environmentId: { in: boundedIn(scope) },
    },
    select: { variableId: true, environmentId: true, proxyConfig: true },
  });
  const parentOf = new Map(environments.map((env) => [env.id, env.parentEnvironmentId]));
  const affected = new Set(
    deleting
      .filter((v) =>
        vaultValues.some(
          (vault) =>
            vault.variableId === v.variableId &&
            (vault.environmentId === v.environmentId ||
              vault.environmentId === parentOf.get(v.environmentId))
        )
      )
      .map((v) => v.environmentId)
  );

  const deletedParents = vaultValues.filter((vault) =>
    deletingKeys.has(`${vault.variableId}:${vault.environmentId}`)
  );
  if (deletedParents.length) {
    const children = await tx.environmentVariableValue.findMany({
      where: {
        OR: deletedParents.map((parent) => ({
          variableId: parent.variableId,
          environment: { parentEnvironmentId: parent.environmentId },
        })),
      },
      select: {
        id: true,
        variableId: true,
        environmentId: true,
        isProxyOnly: true,
        proxyConfig: true,
        environment: { select: { parentEnvironmentId: true } },
      },
    });
    // Grouped by the policy each override ends up with, so an override that only inherited
    // protection (the common case) is one statement per deleted parent, however many branches
    // there are. Archived branches are included: one can be restored, and must stay sealed.
    const byPolicy = new Map<string, { policy: ProxyPolicy; ids: string[] }>();
    for (const child of children) {
      if (deletingKeys.has(`${child.variableId}:${child.environmentId}`)) continue;
      const parentPolicy = parseProxyConfig(
        deletedParents.find(
          (parent) =>
            parent.variableId === child.variableId &&
            parent.environmentId === child.environment.parentEnvironmentId
        )!.proxyConfig
      );
      const policy = child.isProxyOnly
        ? intersectProxyPolicy(parentPolicy, parseProxyConfig(child.proxyConfig))
        : parentPolicy;
      const policyKey = JSON.stringify(policy);
      const group = byPolicy.get(policyKey) ?? { policy, ids: [] };
      group.ids.push(child.id);
      byPolicy.set(policyKey, group);
    }
    for (const { policy, ids } of byPolicy.values()) {
      for (let start = 0; start < ids.length; start += POLICY_UPDATE_BATCH_SIZE) {
        await tx.environmentVariableValue.updateMany({
          where: { id: { in: boundedIn(ids.slice(start, start + POLICY_UPDATE_BATCH_SIZE)) } },
          data: {
            isProxyOnly: true,
            isSecret: true,
            proxyConfig: policy,
            version: { increment: 1 },
          },
        });
      }
    }
  }
  return [...affected];
}

function overlongKeyFailure(keys: string[]): CreateResult {
  return {
    success: false,
    error: ENVIRONMENT_VARIABLE_KEY_TOO_LONG_ERROR,
    overlongKeys: true,
    variableErrors: keys.map((key) => ({ key, error: ENVIRONMENT_VARIABLE_KEY_TOO_LONG_ERROR })),
  };
}

const CHANGED_MEANWHILE_ERROR =
  "This environment variable was changed by someone else while your change was being saved. Try again.";

class VariableAlreadyHasValue extends Error {
  constructor(readonly key: string) {
    super(`Environment variable ${key} already has a value in this environment.`);
  }
}

function writeFailure(error: unknown, operation: string, projectId: string) {
  if (!(error instanceof Error) || !error.name.startsWith("PrismaClient")) {
    return {
      success: false as const,
      error: error instanceof Error ? error.message : "Something went wrong",
    };
  }

  const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined;
  // P2003 and P2025: a row this write depends on was deleted under it, in practice the variable
  // or the value, by a delete that committed first. P2002: another request wrote the same row.
  if (code === "P2003" || code === "P2025" || code === "P2002") {
    logger.warn("Environment variable write lost to a concurrent change", {
      operation,
      projectId,
      error,
    });
    return {
      success: false as const,
      conflict: true as const,
      error:
        code === "P2002"
          ? CHANGED_MEANWHILE_ERROR
          : "This environment variable was deleted while your change was being saved. Try again.",
    };
  }

  logger.error("Environment variable write failed", { operation, projectId, error });
  return {
    success: false as const,
    error: "Something went wrong and your change wasn't saved. Try again.",
  };
}

export class EnvironmentVariablesRepository implements Repository {
  #encryption?: EnvironmentEncryptionService;

  constructor(
    private prismaClient: PrismaClient = prisma,
    private replicaClient: PrismaReplicaClient = $replica,
    encryption?: EnvironmentEncryptionService,
    /** Whether each client reads through the pg driver adapter, where the raw secret read is faster. */
    private driverAdapter = {
      writer: env.CONTROL_PLANE_DATABASE_WRITER_DRIVER_ADAPTER === "1",
      replica: env.CONTROL_PLANE_DATABASE_REPLICA_DRIVER_ADAPTER === "1",
    }
  ) {
    this.#encryption = encryption;
  }

  private get encryption() {
    return (this.#encryption ??= environmentEncryption(this.prismaClient));
  }

  #secretStore(
    db: PrismaClientOrTransaction,
    projectId: string,
    environmentIds: string[],
    prepared?: Map<string, PreparedEnvironmentWrite>,
    protectedKeys?: ReadonlySet<string>
  ) {
    // A transaction runs on the writer. When there is no separate replica, both are the writer.
    const rawReads =
      db !== this.prismaClient && db === this.replicaClient
        ? this.driverAdapter.replica
        : this.driverAdapter.writer;
    return new EnvironmentSecretStore(
      db,
      this.encryption,
      projectId,
      environmentIds,
      prepared,
      protectedKeys,
      rawReads
    );
  }

  async #prepareWrites(
    projectId: string,
    environments: Array<{
      id: string;
      encryptionPolicy: Pick<EnvironmentEncryptionPolicy, "activeKeyId" | "revision"> | null;
    }>
  ) {
    return new Map(
      await Promise.all(
        environments.map(
          async (environment) =>
            [
              environment.id,
              await this.encryption.prepareWrite(
                { projectId, environmentId: environment.id },
                environment.encryptionPolicy
              ),
            ] as const
        )
      )
    );
  }

  /**
   * Whether the org records audit events, so a write reads stored values only for an event that
   * may be recorded. `featureFlags` are the org's, as the write already read them: an uncached
   * lookup then reads at most the global flag. That read can wait on the replica: after
   * `AUDIT_RECORDING_CHECK_WAIT_MS` this answers whether recording is on at all, as before the
   * per-org check, so a write never waits longer than that. Never rejects.
   */
  #recordsAuditEvents(organizationId: string, featureFlags: unknown): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(
        () => resolve(auditLogs.isRecordingEnabled()),
        AUDIT_RECORDING_CHECK_WAIT_MS
      );
    });
    return Promise.race([
      auditLogs.isRecordingEnabledFor(organizationId, { featureFlags }),
      timedOut,
    ]).finally(() => clearTimeout(timer));
  }

  /**
   * The stored values of the given variables in the given environments, each with the value row's
   * id and version read before it, keyed by `storedValueKey`. Read before a write's transaction
   * only to tell whether the write changes anything: a value that can't be read is left out, so it
   * counts as changed and never blocks the write.
   */
  async #readStoredValues(
    projectId: string,
    variableIds: string[],
    environmentIds: string[]
  ): Promise<Map<string, StoredValue>> {
    try {
      // Versions first: a write committed between the two reads then shows as a newer version.
      const rows = await this.prismaClient.environmentVariableValue.findMany({
        where: {
          variableId: { in: boundedIn(variableIds) },
          environmentId: { in: boundedIn(environmentIds) },
        },
        select: {
          id: true,
          variableId: true,
          environmentId: true,
          version: true,
          variable: { select: { key: true } },
        },
      });
      const secrets = await this.#secretStore(
        this.prismaClient,
        projectId,
        environmentIds
      ).getSecretsByKeys(
        SecretValue,
        rows.map((row) => secretKey(projectId, row.environmentId, row.variable.key))
      );
      const values = new Map(secrets.map((secret) => [secret.key, secret.value.secret]));
      const stored = new Map<string, StoredValue>();
      for (const row of rows) {
        const value = values.get(secretKey(projectId, row.environmentId, row.variable.key));
        if (value !== undefined) {
          stored.set(storedValueKey(row.variableId, row.environmentId), {
            id: row.id,
            version: row.version,
            value,
          });
        }
      }
      return stored;
    } catch {
      return new Map();
    }
  }

  async #parentValue(
    tx: PrismaClientOrTransaction,
    variableId: string,
    parentEnvironmentId: string | null | undefined
  ) {
    if (!parentEnvironmentId) return null;
    return tx.environmentVariableValue.findFirst({
      where: { variableId, environmentId: parentEnvironmentId },
      select: { isProxyOnly: true, availableInRuns: true, availableInBuilds: true },
    });
  }

  /** A new branch value's starting availability: its parent's value's, runs only if that is in Vault. */
  async #parentAvailability(
    tx: PrismaClientOrTransaction,
    variableId: string,
    parentEnvironmentId: string | null | undefined
  ): Promise<StoredAvailability | undefined> {
    const parent = await this.#parentValue(tx, variableId, parentEnvironmentId);
    if (!parent) return undefined;
    return parent.isProxyOnly
      ? RUNS_ONLY_COLUMNS
      : { availableInRuns: parent.availableInRuns, availableInBuilds: parent.availableInBuilds };
  }

  /**
   * Writes one variable's value to each of the environments, inside the caller's transaction: the
   * save path of `create` and `copyValues`. `isSecret` set changes the kind of an existing value;
   * left out, an existing value keeps its kind and a new one takes its parent environment's,
   * then `newValueIsSecret`. `availability` follows the same rule, except that `newValueAvailability`
   * wins over the parent's unless the parent is in Vault; neither is written into Vault.
   * Returns the variable and, per environment written, what the write did.
   */
  async #writeVariable(
    tx: PrismaClientOrTransaction,
    projectId: string,
    {
      key: variableKey,
      value,
      environments,
      isSecret,
      newValueIsSecret,
      vaultPolicy,
      availability,
      newValueAvailability,
      parentEnvironmentId,
      lastUpdatedBy,
      prepared,
      unchanged,
      clearsIgnoredEmpty = true,
      createOnly = false,
    }: {
      createOnly?: boolean;
      key: string;
      value: string;
      environments: Array<{ id: string; parentEnvironmentId: string | null }>;
      isSecret?: boolean;
      newValueIsSecret?: boolean;
      vaultPolicy?: ProxyPolicy;
      availability?: EnvironmentVariableAvailability;
      newValueAvailability?: EnvironmentVariableAvailability;
      parentEnvironmentId?: string;
      lastUpdatedBy?: EnvironmentVariableUpdater;
      prepared: Map<string, PreparedEnvironmentWrite>;
      /** Whether an existing value is left as it is, because it already holds this value. */
      unchanged?: (
        environmentId: string,
        existing: {
          id: string;
          version: number;
          isSecret: boolean;
          isProxyOnly: boolean;
        } & StoredAvailability
      ) => boolean;
      /** False when the caller clears ignored Empty reasons itself, once for every key it writes. */
      clearsIgnoredEmpty?: boolean;
    }
  ): Promise<{ id: string; written: Map<string, WrittenValue> }> {
    const environmentIds = environments.map((env) => env.id);
    const written = new Map<string, WrittenValue>();
    const environmentVariable = await tx.environmentVariable.upsert({
      where: {
        projectId_key: {
          key: variableKey,
          projectId,
        },
      },
      create: {
        key: variableKey,
        friendlyId: generateFriendlyId("envvar"),
        project: {
          connect: {
            id: projectId,
          },
        },
      },
      update: {},
    });

    const secretStore = this.#secretStore(tx, projectId, environmentIds, prepared, new Set());

    // If parentEnvironmentId is provided and isSecret is not explicitly set,
    // look up if the parent has this variable marked as secret
    let inheritedIsSecret: boolean | undefined = undefined;
    if (isSecret === undefined && parentEnvironmentId) {
      const parentVariableValue = await tx.environmentVariableValue.findFirst({
        where: {
          variableId: environmentVariable.id,
          environmentId: parentEnvironmentId,
        },
        select: {
          isSecret: true,
        },
      });
      if (parentVariableValue?.isSecret) {
        inheritedIsSecret = true;
      }
    }

    const effectiveIsSecret = isSecret ?? inheritedIsSecret ?? newValueIsSecret;
    const vaultFields = vaultPolicy ? { isProxyOnly: true, proxyConfig: vaultPolicy } : {};
    const writtenAvailability =
      availability && !vaultPolicy ? availabilityColumns(availability) : undefined;
    const writtenNewValueAvailability =
      newValueAvailability && !vaultPolicy ? availabilityColumns(newValueAvailability) : undefined;

    //set the secret values and references
    for (const environmentId of environmentIds) {
      const key = secretKey(projectId, environmentId, variableKey);

      const existingValueRecord = await tx.environmentVariableValue.findFirst({
        where: {
          variableId: environmentVariable.id,
          environmentId,
        },
      });

      if (existingValueRecord && createOnly) {
        throw new VariableAlreadyHasValue(variableKey);
      }

      // Check if value already exists and is the same, and no metadata change (e.g. isSecret toggle)
      if (existingValueRecord && unchanged?.(environmentId, existingValueRecord)) {
        continue;
      }

      //create the secret reference
      const secretReference = await tx.secretReference.upsert({
        where: {
          key,
        },
        create: {
          key,
          provider: "DATABASE",
        },
        update: {},
      });

      // The row as this write replaced it. Its version comes from the update, which holds the
      // row's lock, so a write committed since the read above shows as a newer version.
      let previous: WrittenValue["previous"] = null;
      let availabilityChanges: AuditLogChanges | undefined;
      if (existingValueRecord) {
        const availabilityFields = existingValueRecord.isProxyOnly
          ? undefined
          : writtenAvailability;
        const updated = await tx.environmentVariableValue.update({
          where: {
            id: existingValueRecord.id,
          },
          select: { version: true, availableInRuns: true, availableInBuilds: true },
          data: {
            version: {
              increment: 1,
            },
            ...(lastUpdatedBy ? { lastUpdatedBy } : {}),
            valueReferenceId: secretReference.id,
            // A Vault value stays a secret: it is never readable.
            ...(isSecret !== undefined && !existingValueRecord.isProxyOnly ? { isSecret } : {}),
            ...availabilityFields,
            ...vaultFields,
          },
        });
        previous = {
          id: existingValueRecord.id,
          version: updated.version - 1,
          isSecret: existingValueRecord.isSecret,
        };
        availabilityChanges = availabilityChange(existingValueRecord, updated);
      } else {
        const parent = vaultPolicy
          ? null
          : await this.#parentValue(
              tx,
              environmentVariable.id,
              environments.find((env) => env.id === environmentId)?.parentEnvironmentId
            );
        const newAvailability =
          writtenAvailability ??
          (parent?.isProxyOnly
            ? RUNS_ONLY_COLUMNS
            : (writtenNewValueAvailability ??
              (parent
                ? {
                    availableInRuns: parent.availableInRuns,
                    availableInBuilds: parent.availableInBuilds,
                  }
                : undefined)));
        availabilityChanges = newValueAvailabilityChanges(newAvailability);
        await tx.environmentVariableValue.create({
          data: {
            variableId: environmentVariable.id,
            environmentId: environmentId,
            valueReferenceId: secretReference.id,
            isSecret: effectiveIsSecret,
            ...newAvailability,
            ...vaultFields,
            version: 1,
            lastUpdatedBy: lastUpdatedBy ? lastUpdatedBy : Prisma.JsonNull,
          },
        });
      }

      await secretStore.setSecret<{ secret: string }>(key, { secret: value });
      written.set(environmentId, {
        created: !existingValueRecord,
        previous,
        isSecret: existingValueRecord
          ? existingValueRecord.isProxyOnly || (isSecret ?? existingValueRecord.isSecret)
          : (effectiveIsSecret ?? false),
        availabilityChanges,
      });
    }

    if (vaultPolicy) {
      await assertProjectVaultEnabled(tx, projectId, environmentIds);
    }
    // A write under a Vault parent (or into Vault) changes what runs in its branches get.
    if (vaultPolicy || (await isInVault(tx, projectId, environmentVariable.id, environmentIds))) {
      assertVaultValueSize(value);
      await assertVaultPoliciesValid(tx, projectId, environmentIds);
    }

    if (clearsIgnoredEmpty && written.size > 0) {
      await clearIgnoredEmpty(tx, [environmentVariable.id], [...written.keys()]);
    }

    return { id: environmentVariable.id, written };
  }

  async create(
    projectId: string,
    options: CreateEnvironmentVariables,
    { imported = false, via }: CreateAuditOptions = {}
  ): Promise<CreateResult> {
    if (options.environmentIds.length === 0) {
      return { success: false as const, error: "At least one environment is required" };
    }
    if (nowhereAvailable(options.availability) || nowhereAvailable(options.newValueAvailability)) {
      return { success: false as const, error: AVAILABLE_NOWHERE_ERROR };
    }

    const project = await this.prismaClient.project.findFirst({
      where: {
        id: projectId,
        deletedAt: null,
      },
      select: {
        organizationId: true,
        organization: { select: { id: true, featureFlags: true } },
        environments: {
          where: { id: { in: boundedIn(options.environmentIds) } },
          select: {
            id: true,
            type: true,
            parentEnvironmentId: true,
            encryptionPolicy: { select: { activeKeyId: true, revision: true } },
          },
        },
        environmentVariables: {
          where: {
            key: { in: boundedIn(options.variables.map((v) => v.key)) },
          },
          select: {
            key: true,
            values: {
              where: {
                environmentId: { in: boundedIn(options.environmentIds) },
              },
              select: {
                id: true,
                version: true,
                environment: {
                  select: { id: true, type: true },
                },
              },
            },
          },
        },
      },
    });

    if (!project) {
      return { success: false as const, error: "Project not found" };
    }

    // Reject if ANY supplied environmentId is outside the caller's project.
    // `.some` (not `.every`) so one in-project id can't let a mixed array
    // through.
    if (options.environmentIds.some((v) => !project.environments.some((e) => e.id === v))) {
      return { success: false as const, error: `Environment not found` };
    }
    if (developmentWithoutRuns(options.availability, project.environments)) {
      return { success: false as const, error: DEVELOPMENT_RUNS_REQUIRED_ERROR };
    }

    // Remove `TRIGGER_SECRET_KEY` or `TRIGGER_API_URL`
    let values = removeBlacklistedVariables(options.variables);
    const removedBlacklisted = values.length !== options.variables.length;

    //get rid of variables with an empty key (an empty value is a valid value)
    values = values.filter((v) => v.key.trim() !== "");

    // Before value checks and the override check: a skip never fails, and never names the variable.
    const skippedKeys: string[] = [];
    const succeeded = () => ({
      success: true as const,
      ...(skippedKeys.length > 0 ? { skippedKeys } : {}),
      ...(options.fromBuild
        ? { writtenKeys: values.map((v) => v.key).filter((key) => !skippedKeys.includes(key)) }
        : {}),
    });
    if (options.fromBuild) {
      const hidden = await keysHiddenFromBuilds(
        this.prismaClient,
        projectId,
        options.environmentIds,
        values.map((v) => v.key)
      );
      skippedKeys.push(...values.filter((v) => hidden.has(v.key)).map((v) => v.key));
      values = values.filter((v) => !hidden.has(v.key));
    }
    if (
      values.some((v) => v.value.trim() === "") &&
      // Resolve the existing flag first, preserving its reads and failure behavior.
      (!(await emptyEnvironmentVariableValuesEnabled(
        orgFlags(project.organization),
        this.prismaClient
      )) ||
        (options.lastUpdatedBy?.type === "integration" &&
          options.lastUpdatedBy.integration === "vercel"))
    ) {
      values = values.filter((v) => v.value.trim() !== "");
      // Automated sync must remain a no-op when every supplied value is disabled.
      if (
        values.length === 0 &&
        options.lastUpdatedBy?.type === "integration" &&
        !removedBlacklisted
      ) {
        return succeeded();
      }
    }
    // Vercel sync preserves upstream keys. Only the server can set `via`.
    if (via !== "vercel") {
      const tooLongKeys = newKeysOverMaxLength(
        values.map((v) => v.key),
        new Set(project.environmentVariables.map((v) => v.key))
      );
      if (tooLongKeys.length > 0) {
        return overlongKeyFailure(tooLongKeys);
      }
    }
    if (values.length === 0) {
      if (skippedKeys.length > 0) return succeeded();
      return {
        success: false as const,
        error: `You must set at least one valid variable.${
          removedBlacklisted ? " All the variables submitted are not allowed." : ""
        }`,
      };
    }

    //check if any of them exist in an environment we're setting
    if (!options.override) {
      const existingVariableKeys: { key: string; environments: RuntimeEnvironmentType[] }[] = [];
      for (const variable of values) {
        const existingVariable = project.environmentVariables.find((v) => v.key === variable.key);
        if (
          existingVariable &&
          existingVariable.values.some((v) => options.environmentIds.includes(v.environment.id))
        ) {
          existingVariableKeys.push({
            key: variable.key,
            environments: existingVariable.values
              .filter((v) => options.environmentIds.includes(v.environment.id))
              .map((v) => v.environment.type),
          });
        }
      }

      if (existingVariableKeys.length > 0) {
        return {
          success: false as const,
          error: `Some of the variables are already set for these environments. Set override to true to override them.`,
          variableErrors: existingVariableKeys.map((val) => ({
            key: val.key,
            error: `Variable already set in ${val.environments
              .map((e) => environmentFullTitle({ type: e }))
              .join(", ")}.`,
          })),
        };
      }
    }

    // Imported keys are recorded like any other, with a marker saying where they came from.
    const importMarker: AuditLogChanges = {
      ...(imported ? { imported: true } : {}),
      ...(via ? { via } : {}),
    };

    const environments = options.environmentIds.map((id) =>
      project.environments.find((env) => env.id === id)!
    );

    try {
      const prepared = await this.#prepareWrites(projectId, project.environments);
      const existingSecrets = new Map(
        (
          await this.#secretStore(
            this.prismaClient,
            projectId,
            options.environmentIds
          ).getSecretsByKeys(
            SecretValue,
            values.flatMap((v) =>
              options.environmentIds.map((id) => secretKey(projectId, id, v.key))
            )
          )
        ).map((secret) => [secret.key, secret.value])
      );
      for (const variable of values) {
        // Whether the stored value, read above and not replaced since, is the one sent.
        const holdsSentValue = (
          environmentId: string,
          existingValueRecord: { id: string; version: number }
        ) => {
          const existingSecret = existingSecrets.get(
            secretKey(projectId, environmentId, variable.key)
          );
          const previousValue = project.environmentVariables
            .find((v) => v.key === variable.key)
            ?.values.find((v) => v.environment.id === environmentId);
          return Boolean(
            existingSecret &&
            existingSecret.secret === variable.value &&
            existingValueRecord.id === previousValue?.id &&
            existingValueRecord.version === previousValue.version
          );
        };
        const committed = await $transaction(this.prismaClient, "create env var", async (tx) => {
          const locked = await lockVariableKeys(tx, projectId, [variable.key]);
          // Keep a concurrent delete from turning a grandfathered update into an insert.
          if (
            locked.length === 0 &&
            via !== "vercel" &&
            variable.key.length > MAX_ENVIRONMENT_VARIABLE_KEY_LENGTH
          ) {
            return null;
          }
          await this.encryption.assertWrite(tx, [...prepared.values()]);
          if (options.fromBuild) {
            // A name created since the lock above is checked under its own lock.
            let createdMeanwhile = false;
            if (locked.length === 0) {
              const inserted =
                await tx.$executeRaw`INSERT INTO "EnvironmentVariable" (id, "friendlyId", key, "projectId", "updatedAt") VALUES (${cuid()}, ${generateFriendlyId("envvar")}, ${variable.key}, ${projectId}, now()) ON CONFLICT ("projectId", key) DO NOTHING`;
              createdMeanwhile = inserted === 0;
              await lockVariableKeys(tx, projectId, [variable.key]);
            }
            const hidden = await keysHiddenFromBuilds(tx, projectId, options.environmentIds, [
              variable.key,
            ]);
            if (hidden.has(variable.key)) return "skipped" as const;
            if (
              createdMeanwhile &&
              !options.override &&
              (await tx.environmentVariableValue.count({
                where: {
                  variable: { projectId, key: variable.key },
                  environmentId: { in: boundedIn(options.environmentIds) },
                },
              })) > 0
            ) {
              return "conflict" as const;
            }
          }
          return this.#writeVariable(tx, projectId, {
            key: variable.key,
            value: variable.value,
            environments,
            isSecret: options.isSecret,
            newValueIsSecret: options.newValueIsSecret,
            vaultPolicy: options.vaultPolicy,
            availability: options.availability,
            newValueAvailability: options.newValueAvailability,
            parentEnvironmentId: options.parentEnvironmentId,
            lastUpdatedBy: options.lastUpdatedBy,
            prepared,
            createOnly: options.createOnly,
            // Left as it is when it already holds this value, unchanged since it was read above.
            unchanged: (environmentId, existingValueRecord) =>
              !options.vaultPolicy &&
              holdsSentValue(environmentId, existingValueRecord) &&
              (options.isSecret === undefined ||
                existingValueRecord.isSecret === options.isSecret) &&
              (options.availability === undefined ||
                existingValueRecord.isProxyOnly ||
                availabilityChange(
                  existingValueRecord,
                  availabilityColumns(options.availability)
                ) === undefined),
          });
        });

        if (committed === null) return overlongKeyFailure([variable.key]);
        if (committed === "conflict") {
          return {
            success: false as const,
            conflict: true as const,
            error: CHANGED_MEANWHILE_ERROR,
          };
        }
        if (committed === "skipped") {
          skippedKeys.push(variable.key);
          continue;
        }

        // Each variable commits on its own, so a later failure keeps these.
        if (committed) {
          recordEnvironmentVariableChanges(
            projectId,
            project,
            [...committed.written].map(([environmentId, written]): EnvironmentVariableChange => {
              const variableRef = { id: committed.id, key: variable.key };
              if (!written.previous) {
                return {
                  action: "envvar.created",
                  variable: variableRef,
                  environmentId,
                  changes: {
                    isSecret: written.isSecret,
                    ...written.availabilityChanges,
                    ...importMarker,
                  },
                };
              }
              const settings = settingsChange(written.previous, written);
              // Only settings changed when the value written is the one stored.
              const onlySettingsChanged =
                Object.keys(settings).length > 0 && holdsSentValue(environmentId, written.previous);
              const recordedChanges = { ...settings, ...importMarker };
              return {
                action: onlySettingsChanged ? "envvar.updated" : "envvar.value_updated",
                variable: variableRef,
                environmentId,
                changes: Object.keys(recordedChanges).length > 0 ? recordedChanges : undefined,
              };
            })
          );
        }
      }

      return succeeded();
    } catch (error) {
      if (error instanceof VariableAlreadyHasValue) {
        return {
          success: false as const,
          conflict: true as const,
          error: error.message,
          variableErrors: [{ key: error.key, error: error.message }],
        };
      }
      return writeFailure(error, "create", projectId);
    }
  }

  async edit(projectId: string, options: EditEnvironmentVariable): Promise<Result> {
    if (nowhereAvailable(options.availability)) {
      return { success: false as const, error: AVAILABLE_NOWHERE_ERROR };
    }
    const project = await this.prismaClient.project.findFirst({
      where: {
        id: projectId,
        deletedAt: null,
      },
      select: {
        organizationId: true,
        organization: { select: { id: true, featureFlags: true } },
        environments: {
          where: { id: { in: boundedIn(options.values.map((value) => value.environmentId)) } },
          select: {
            id: true,
            type: true,
            parentEnvironmentId: true,
            encryptionPolicy: { select: { activeKeyId: true, revision: true } },
          },
        },
      },
    });

    if (!project) {
      return { success: false as const, error: "Project not found" };
    }

    // Same guard as `create()`: reject if ANY supplied environmentId is
    // outside the caller's project (`.some`, not `.every`).
    if (options.values.some((v) => !project.environments.some((e) => e.id === v.environmentId))) {
      return { success: false as const, error: `Environment not found` };
    }
    if (developmentWithoutRuns(options.availability, project.environments)) {
      return { success: false as const, error: DEVELOPMENT_RUNS_REQUIRED_ERROR };
    }

    // An empty string is a valid, distinct value stored verbatim, never
    // treated as "absent" or "delete". Removal is a separate operation.
    if (
      options.values.some((v) => v.value.trim() === "") &&
      !(await emptyEnvironmentVariableValuesEnabled(
        orgFlags(project.organization),
        this.prismaClient
      ))
    ) {
      return { success: false as const, error: EMPTY_ENV_VALUES_DISABLED };
    }
    const values = options.values;

    const environmentVariable = await this.prismaClient.environmentVariable.findFirst({
      select: {
        id: true,
        key: true,
      },
      where: {
        id: options.id,
      },
    });
    if (!environmentVariable) {
      return { success: false as const, error: "Environment variable not found" };
    }

    try {
      // Started first, so it overlaps the encryption setup.
      const recordsAuditEvents = this.#recordsAuditEvents(
        project.organizationId,
        orgFlags(project.organization)
      );
      const prepared = await this.#prepareWrites(projectId, project.environments);
      // Kept for the record step: a write that skipped the read records nothing, or a value it
      // couldn't compare would be recorded as changed if the org starts recording meanwhile.
      const recordsEvents = await recordsAuditEvents;
      // Read only to decide whether to record an event, so skipped when the org doesn't record.
      const storedValues = recordsEvents
        ? await this.#readStoredValues(
            projectId,
            [environmentVariable.id],
            values.map((value) => value.environmentId)
          )
        : new Map<string, StoredValue>();
      const committed = await $transaction(this.prismaClient, "edit env var", async (tx) => {
        const changes: EnvironmentVariableChange[] = [];
        await lockVariableKeys(tx, projectId, [environmentVariable.key]);
        if (options.fromBuild) {
          const hidden = await keysHiddenFromBuilds(
            tx,
            projectId,
            values.map((value) => value.environmentId),
            [environmentVariable.key]
          );
          if (hidden.has(environmentVariable.key)) return "hidden" as const;
        }
        for (const value of values) {
          if (await isInVault(tx, projectId, environmentVariable.id, [value.environmentId])) {
            assertVaultValueSize(value.value);
          }
        }
        await this.encryption.assertWrite(tx, [...prepared.values()]);
        const secretStore = this.#secretStore(
          tx,
          projectId,
          [...prepared.keys()],
          prepared,
          new Set()
        );
        const writtenAvailability = options.availability
          ? availabilityColumns(options.availability)
          : undefined;

        //create the secret values and references
        for (const value of values) {
          const key = secretKey(projectId, value.environmentId, environmentVariable.key);
          const existingValue = await tx.environmentVariableValue.findFirst({
            where: {
              variableId: environmentVariable.id,
              environmentId: value.environmentId,
            },
          });

          if (existingValue && existingValue.valueReferenceId) {
            await secretStore.setSecret<{ secret: string }>(key, {
              secret: value.value,
            });
            const updated = await tx.environmentVariableValue.update({
              where: {
                variableId_environmentId: {
                  variableId: environmentVariable.id,
                  environmentId: value.environmentId,
                },
              },
              data: {
                version: {
                  increment: 1,
                },
                lastUpdatedBy: options.lastUpdatedBy ? options.lastUpdatedBy : undefined,
                ...(existingValue.isProxyOnly ? undefined : writtenAvailability),
              },
            });
            const availabilityChanges = availabilityChange(existingValue, updated);
            // Saving the stored value again is still written, but changes nothing to record.
            // Unchanged only if no other write landed since the stored value was read.
            const stored = storedValues.get(
              storedValueKey(environmentVariable.id, value.environmentId)
            );
            const valueChanged = !keepsStoredValue(stored, value.value, {
              id: updated.id,
              version: updated.version - 1,
            });
            if (valueChanged || availabilityChanges) {
              changes.push({
                action: valueChanged ? "envvar.value_updated" : "envvar.updated",
                variable: environmentVariable,
                environmentId: value.environmentId,
                changes: availabilityChanges,
              });
            }
            continue;
          }

          //create the secret reference
          const secretReference = await tx.secretReference.create({
            data: {
              key,
              provider: "DATABASE",
            },
          });

          const newAvailability =
            writtenAvailability ??
            (await this.#parentAvailability(
              tx,
              environmentVariable.id,
              project.environments.find((env) => env.id === value.environmentId)
                ?.parentEnvironmentId
            ));
          const _variableValue = await tx.environmentVariableValue.create({
            data: {
              variableId: environmentVariable.id,
              environmentId: value.environmentId,
              valueReferenceId: secretReference.id,
              version: 1,
              lastUpdatedBy: options.lastUpdatedBy ? options.lastUpdatedBy : Prisma.JsonNull,
              ...newAvailability,
            },
          });

          await secretStore.setSecret<{ secret: string }>(key, {
            secret: value.value,
          });
          changes.push({
            action: "envvar.created",
            variable: environmentVariable,
            environmentId: value.environmentId,
            changes: { isSecret: false, ...newValueAvailabilityChanges(newAvailability) },
          });
        }

        await clearIgnoredEmpty(
          tx,
          [environmentVariable.id],
          values.map((value) => value.environmentId)
        );

        return changes;
      });
      if (committed === "hidden") return hiddenFromBuildsFailure;
      if (recordsEvents) recordEnvironmentVariableChanges(projectId, project, committed ?? []);

      return {
        success: true as const,
      };
    } catch (error) {
      return writeFailure(error, "edit", projectId);
    }
  }

  /** `availability` is refused for a value in Vault. */
  async editValue(
    projectId: string,
    options: EditEnvironmentVariableValue & { availability?: EnvironmentVariableAvailability }
  ): Promise<Result> {
    if (nowhereAvailable(options.availability)) {
      return { success: false as const, error: AVAILABLE_NOWHERE_ERROR };
    }
    const project = await this.prismaClient.project.findFirst({
      where: {
        id: projectId,
        deletedAt: null,
      },
      select: {
        organizationId: true,
        organization: { select: { id: true, featureFlags: true } },
        environments: {
          where: { id: options.environmentId },
          select: {
            id: true,
            type: true,
            encryptionPolicy: { select: { activeKeyId: true, revision: true } },
          },
        },
      },
    });

    if (!project) {
      return { success: false as const, error: "Project not found" };
    }

    if (!project.environments.some((e) => e.id === options.environmentId)) {
      return { success: false as const, error: "Environment not found" };
    }

    const environmentVariable = await this.prismaClient.environmentVariable.findFirst({
      select: {
        id: true,
        key: true,
        values: {
          where: {
            environmentId: options.environmentId,
          },
          select: {
            valueReferenceId: true,
            isSecret: true,
          },
        },
      },
      where: {
        id: options.id,
      },
    });

    if (!environmentVariable) {
      return { success: false as const, error: "Environment variable not found" };
    }

    if (environmentVariable.values.length === 0) {
      return { success: false as const, error: "Environment variable value not found" };
    }

    const value = options.setEmptyValue === "true" ? "" : options.value;
    if (
      value.trim() === "" &&
      !(await emptyEnvironmentVariableValuesEnabled(
        orgFlags(project.organization),
        this.prismaClient
      ))
    ) {
      return { success: false as const, error: EMPTY_ENV_VALUES_DISABLED };
    }
    if (
      environmentVariable.values[0].isSecret &&
      value === "" &&
      options.setEmptyValue !== "true"
    ) {
      return {
        success: false as const,
        error: 'Enter a new secret value or select "Set to an empty string".',
      };
    }

    try {
      // Started first, so it overlaps the encryption setup.
      const recordsAuditEvents = this.#recordsAuditEvents(
        project.organizationId,
        orgFlags(project.organization)
      );
      const prepared = await this.#prepareWrites(projectId, project.environments);
      // Kept for the record step, as in `edit`.
      const recordsEvents = await recordsAuditEvents;
      // Read only to decide whether to record an event, so skipped when the org doesn't record.
      const stored = recordsEvents
        ? (
            await this.#readStoredValues(
              projectId,
              [environmentVariable.id],
              [options.environmentId]
            )
          ).get(storedValueKey(environmentVariable.id, options.environmentId))
        : undefined;
      const editOutcome = await $transaction(
        this.prismaClient,
        "edit env var value",
        async (tx) => {
          await lockVariableKeys(tx, projectId, [environmentVariable.key]);
          const inVault = await isInVault(tx, projectId, environmentVariable.id, [
            options.environmentId,
          ]);
          if (inVault) {
            if (options.availability) throw new Error(VAULT_RUNS_ONLY_MESSAGE);
            assertVaultValueSize(value);
          }
          await this.encryption.assertWrite(tx, [...prepared.values()]);
          const secretStore = this.#secretStore(
            tx,
            projectId,
            [options.environmentId],
            prepared,
            new Set()
          );

          const key = secretKey(projectId, options.environmentId, environmentVariable.key);
          await secretStore.setSecret<{ secret: string }>(key, {
            secret: value,
          });

          const before = options.availability
            ? await tx.environmentVariableValue.findFirst({
                where: {
                  variableId: environmentVariable.id,
                  environmentId: options.environmentId,
                },
                select: { availableInRuns: true, availableInBuilds: true },
              })
            : null;
          const updated = await tx.environmentVariableValue.update({
            where: {
              variableId_environmentId: {
                variableId: environmentVariable.id,
                environmentId: options.environmentId,
              },
            },
            data: {
              version: {
                increment: 1,
              },
              lastUpdatedBy: options.lastUpdatedBy ? options.lastUpdatedBy : undefined,
              ...(options.availability ? availabilityColumns(options.availability) : undefined),
            },
          });

          await clearIgnoredEmpty(tx, [environmentVariable.id], [options.environmentId]);

          return {
            // Unchanged only if no other write landed since the stored value was read.
            valueChanged: !keepsStoredValue(stored, value, {
              id: updated.id,
              version: updated.version - 1,
            }),
            availabilityChanges: before ? availabilityChange(before, updated) : undefined,
          };
        }
      );
      // Saving the stored value again is still written, but changes nothing to record.
      if (recordsEvents && (editOutcome?.valueChanged || editOutcome?.availabilityChanges)) {
        recordEnvironmentVariableChanges(projectId, project, [
          {
            action: editOutcome.valueChanged ? "envvar.value_updated" : "envvar.updated",
            variable: { id: environmentVariable.id, key: environmentVariable.key },
            environmentId: options.environmentId,
            changes: editOutcome.availabilityChanges,
          },
        ]);
      }

      return {
        success: true as const,
      };
    } catch (error) {
      return writeFailure(error, "editValue", projectId);
    }
  }

  /** Changes where a value is available, and nothing else. Refused for a value in Vault. */
  async setAvailability(
    projectId: string,
    options: {
      id: string;
      environmentId: string;
      availability: EnvironmentVariableAvailability;
      userId: string;
    }
  ): Promise<Result> {
    if (nowhereAvailable(options.availability)) {
      return { success: false as const, error: AVAILABLE_NOWHERE_ERROR };
    }
    const project = await this.prismaClient.project.findFirst({
      where: { id: projectId, deletedAt: null },
      select: {
        organizationId: true,
        environments: {
          where: { id: options.environmentId, archivedAt: null },
          select: { id: true, type: true },
        },
      },
    });
    const variable = await this.prismaClient.environmentVariable.findFirst({
      where: { id: options.id, projectId },
      select: { id: true, key: true },
    });
    if (!project?.environments.length || !variable) {
      return { success: false as const, error: "Environment variable not found" };
    }

    try {
      const changes = await $transaction(
        this.prismaClient,
        "set env var value availability",
        async (tx) => {
          await lockVariableKeys(tx, projectId, [variable.key]);
          const value = await tx.environmentVariableValue.findFirst({
            where: { variableId: variable.id, environmentId: options.environmentId },
            select: { id: true, availableInRuns: true, availableInBuilds: true },
          });
          if (!value) {
            throw new Error("Environment variable value not found");
          }
          if (await isInVault(tx, projectId, variable.id, [options.environmentId])) {
            throw new Error(VAULT_RUNS_ONLY_MESSAGE);
          }
          const after = availabilityColumns(options.availability);
          const change = availabilityChange(value, after);
          if (!change) return undefined;
          await tx.environmentVariableValue.update({
            where: { id: value.id },
            data: {
              ...after,
              version: { increment: 1 },
              lastUpdatedBy: { type: "user", userId: options.userId },
            },
          });
          return change;
        }
      );
      if (changes) {
        recordEnvironmentVariableChanges(projectId, project, [
          { action: "envvar.updated", variable, environmentId: options.environmentId, changes },
        ]);
      }
      return { success: true as const };
    } catch (error) {
      return writeFailure(error, "setAvailability", projectId);
    }
  }

  /**
   * Stores a value in Agent Vault, sent only as its policy allows. Moves an ordinary value in, or
   * changes a Vault value's policy and, when `value` is set, its value. Never takes a value out.
   * Policy fields left out keep the value's current policy, read under the variable's lock: its
   * own, else its Vault parent's, else the defaults. There is no default for hosts.
   */
  async saveVaultValue(
    projectId: string,
    options: {
      id: string;
      environmentId: string;
      policy: Partial<ProxyPolicy>;
      value?: string;
      userId: string;
    }
  ): Promise<Result> {
    const project = await this.prismaClient.project.findFirst({
      where: { id: projectId, deletedAt: null },
      select: {
        organizationId: true,
        environments: {
          where: { id: options.environmentId },
          select: {
            id: true,
            type: true,
            encryptionPolicy: { select: { activeKeyId: true, revision: true } },
          },
        },
      },
    });
    const variable = await this.prismaClient.environmentVariable.findFirst({
      where: { id: options.id, projectId },
      select: { id: true, key: true },
    });
    if (!project?.environments.length || !variable) {
      return { success: false as const, error: "Environment variable not found" };
    }

    try {
      const prepared =
        options.value === undefined
          ? undefined
          : await this.#prepareWrites(projectId, project.environments);
      await $transaction(this.prismaClient, "save env var value in vault", async (tx) => {
        await lockVariableKeys(tx, projectId, [variable.key]);
        await assertProjectVaultEnabled(tx, projectId, [options.environmentId]);
        const { policy, covered } = await vaultPolicyToSave(
          tx,
          variable.id,
          options.environmentId,
          options.policy
        );
        if (prepared && options.value !== undefined) {
          assertVaultValueSize(options.value);
          await this.encryption.assertWrite(tx, [...prepared.values()]);
          await this.#secretStore(
            tx,
            projectId,
            [options.environmentId],
            prepared,
            new Set()
          ).setSecret<{ secret: string }>(
            secretKey(projectId, options.environmentId, variable.key),
            { secret: options.value }
          );
        }
        // The proxy refuses large credentials. A move into Vault newly covers this value, unless
        // it was just replaced, and the branch overrides under it. Those stored values are read
        // only to measure them, inside the transaction. A value already in Vault covers them
        // already, so they aren't read again.
        const newlyCovered = covered
          ? []
          : await tx.environmentVariableValue.findMany({
              where: {
                variableId: variable.id,
                isProxyOnly: false,
                OR: [
                  ...(options.value === undefined
                    ? [{ environmentId: options.environmentId }]
                    : []),
                  { environment: { parentEnvironmentId: options.environmentId, archivedAt: null } },
                ],
              },
              select: { environmentId: true },
            });
        if (newlyCovered.length) {
          const stored = await this.#secretStore(
            tx,
            projectId,
            newlyCovered.map((value) => value.environmentId),
            undefined,
            new Set()
          ).getSecretsByKeys(
            SecretValue,
            newlyCovered.map((value) => secretKey(projectId, value.environmentId, variable.key))
          );
          stored.forEach((secret) => assertVaultValueSize(secret.value.secret));
        }
        await tx.environmentVariableValue.update({
          where: {
            variableId_environmentId: {
              variableId: variable.id,
              environmentId: options.environmentId,
            },
          },
          data: {
            ...(policy === "inherited"
              ? {}
              : { isProxyOnly: true, isSecret: true, proxyConfig: policy }),
            version: { increment: 1 },
            lastUpdatedBy: { type: "user", userId: options.userId },
          },
        });
        await assertVaultPoliciesValid(tx, projectId, [options.environmentId]);
      });
      recordEnvironmentVariableChanges(projectId, project, [
        {
          action: options.value === undefined ? "envvar.updated" : "envvar.value_updated",
          variable,
          environmentId: options.environmentId,
        },
      ]);
      return { success: true as const };
    } catch (error) {
      return writeFailure(error, "saveVaultValue", projectId);
    }
  }

  /**
   * Takes a value out of Agent Vault and keeps it secret, so runs get it as an ordinary secret
   * environment variable. Branch overrides under it stay in Vault with the domains they had.
   */
  async removeFromVault(
    projectId: string,
    options: { id: string; environmentId: string; userId: string }
  ): Promise<Result> {
    const project = await this.prismaClient.project.findFirst({
      where: { id: projectId, deletedAt: null },
      select: {
        organizationId: true,
        environments: {
          where: { id: options.environmentId },
          select: { id: true, type: true, parentEnvironmentId: true },
        },
      },
    });
    const variable = await this.prismaClient.environmentVariable.findFirst({
      where: { id: options.id, projectId },
      select: { id: true, key: true },
    });
    const environment = project?.environments[0];
    if (!project || !environment || !variable) {
      return { success: false as const, error: "Environment variable not found" };
    }

    try {
      let removed: AuditLogChanges | undefined;
      await $transaction(this.prismaClient, "remove env var value from vault", async (tx) => {
        await lockVariableKeys(tx, projectId, [variable.key]);
        const value = await tx.environmentVariableValue.findFirst({
          where: { variableId: variable.id, environmentId: environment.id },
          select: { isProxyOnly: true, availableInRuns: true, availableInBuilds: true },
        });
        if (
          environment.parentEnvironmentId &&
          (await isInVault(tx, projectId, variable.id, [environment.parentEnvironmentId]))
        ) {
          throw new Error(
            "This value inherits Secret Proxy settings from its Preview value. Remove that value from Secret Proxy first."
          );
        }
        if (!value?.isProxyOnly) {
          throw new Error("Secret Proxy isn't enabled for this value.");
        }
        const affected = await keepBranchVaultPolicies(tx, projectId, [
          { variableId: variable.id, environmentId: environment.id },
        ]);
        await tx.environmentVariableValue.update({
          where: {
            variableId_environmentId: {
              variableId: variable.id,
              environmentId: environment.id,
            },
          },
          data: {
            isProxyOnly: false,
            proxyConfig: Prisma.DbNull,
            isSecret: true,
            ...RUNS_ONLY_COLUMNS,
            version: { increment: 1 },
            lastUpdatedBy: { type: "user", userId: options.userId },
          },
        });
        await assertVaultPoliciesValid(tx, projectId, affected);
        removed = availabilityChange(value, RUNS_ONLY_COLUMNS);
      });
      recordEnvironmentVariableChanges(projectId, project, [
        { action: "envvar.updated", variable, environmentId: environment.id, changes: removed },
      ]);
      return { success: true as const };
    } catch (error) {
      return writeFailure(error, "removeFromVault", projectId);
    }
  }

  async getProject(projectId: string): Promise<ProjectEnvironmentVariable[]> {
    const project = await this.prismaClient.project.findFirst({
      where: {
        id: projectId,
        deletedAt: null,
      },
      select: {
        environments: {
          select: {
            id: true,
            type: true,
          },
        },
      },
    });

    if (!project) {
      return [];
    }

    const secretStore = this.#secretStore(
      this.prismaClient,
      projectId,
      project.environments.map((e) => e.id)
    );

    const secrets = await secretStore.getSecrets(SecretValue, secretKeyProjectPrefix(projectId));

    const values = secrets.map((secret) => {
      const { projectId, environmentId, key } = parseSecretKey(secret.key);
      return {
        projectId,
        environmentId,
        key,
        value: secret.value.secret,
      };
    });

    //now group the values together by key and environment ID into ProjectEnvironmentVariable[]
    //and add the type of environment to the result
    const results: ProjectEnvironmentVariable[] = [];
    for (const value of values) {
      const environment = project.environments.find((e) => e.id === value.environmentId);
      if (!environment) {
        throw new Error("Environment not found");
      }

      const existing = results.find((r) => r.key === value.key);
      if (existing) {
        existing.values.push({
          value: value.value,
          environment: {
            id: value.environmentId,
            type: environment.type,
          },
        });
      } else {
        results.push({
          key: value.key,
          values: [
            {
              value: value.value,
              environment: {
                id: value.environmentId,
                type: environment.type,
              },
            },
          ],
        });
      }
    }

    return results;
  }

  async getVariableValuesForKeys(
    projectId: string,
    items: Array<{ environmentId: string; key: string }>
  ): Promise<Map<string, string>> {
    if (items.length === 0) {
      return new Map();
    }

    const uniqueItems = new Map<string, { environmentId: string; key: string }>();
    for (const item of items) {
      uniqueItems.set(`${item.environmentId}:${item.key}`, item);
    }

    const secretStore = this.#secretStore(
      this.replicaClient,
      projectId,
      items.map((item) => item.environmentId)
    );

    const storeKeys = Array.from(uniqueItems.values()).map((item) =>
      secretKey(projectId, item.environmentId, item.key)
    );

    const secrets = await secretStore.getSecretsByKeys(SecretValue, storeKeys);
    const secretsByStoreKey = new Map(secrets.map((secret) => [secret.key, secret.value.secret]));

    const values = new Map<string, string>();
    for (const item of uniqueItems.values()) {
      const storeKey = secretKey(projectId, item.environmentId, item.key);
      const value = secretsByStoreKey.get(storeKey);
      if (value !== undefined) {
        values.set(`${item.environmentId}:${item.key}`, value);
      }
    }

    return values;
  }

  async getEnvironmentWithRedactedSecrets(
    projectId: string,
    environmentId: string,
    parentEnvironmentId?: string
  ): Promise<EnvironmentVariableWithSecret[]> {
    const project = await this.prismaClient.project.findFirst({
      where: { id: projectId, deletedAt: null, environments: { some: { id: environmentId } } },
      select: { id: true },
    });
    if (!project) {
      return [];
    }

    const environmentIds = parentEnvironmentId
      ? [parentEnvironmentId, environmentId]
      : [environmentId];
    // Settings and ciphertext from one snapshot, so a value made secret or moved into Secret Proxy
    // meanwhile is never decrypted. Decryption can wait on KMS, so it runs after.
    const snapshot = await $transaction(
      this.prismaClient,
      "getEnvironmentWithRedactedSecrets",
      async (tx) => {
        const values = await effectiveEnvironmentVariables(
          tx,
          projectId,
          environmentId,
          parentEnvironmentId
        );
        // A key is secret if its value in either environment is, as a branch value can be
        // ordinary under a secret parent value.
        const secretValues = await tx.environmentVariableValue.findMany({
          where: { environmentId: { in: boundedIn(environmentIds) }, isSecret: true },
          select: { variable: { select: { key: true } } },
        });
        const secretKeys = new Set(secretValues.map((r) => r.variable.key));
        const listed = values.filter((value) => !isBlacklistedVariable(value.key));
        // Only readable values are decrypted. Secret and Secret Proxy values are listed from
        // their metadata, and the store refuses to decrypt Secret Proxy values anyway.
        const readableKeys = listed
          .filter((value) => !value.isProxyOnly && !secretKeys.has(value.key))
          .map((value) => value.secretKey);
        return {
          listed,
          secretKeys,
          rows: readableKeys.length
            ? await tx.secretStore.findMany({ where: { key: { in: boundedIn(readableKeys) } } })
            : [],
          protectedKeys: await protectedSecretKeys(tx, projectId, environmentIds),
        };
      },
      { isolationLevel: "RepeatableRead" }
    );
    if (!snapshot) throw new Error("Failed to read environment variables");
    const { listed, secretKeys } = snapshot;

    const decrypted = await this.#secretStore(
      this.prismaClient,
      projectId,
      environmentIds,
      undefined,
      snapshot.protectedKeys
    ).parseSecrets(SecretValue, snapshot.rows);
    const readableValues = new Map(decrypted.map((secret) => [secret.key, secret.value.secret]));

    return listed.flatMap((value): EnvironmentVariableWithSecret[] => {
      const { key, availability } = value;
      if (value.isProxyOnly) {
        return [{ key, value: REDACTED_VALUE, isSecret: true, isSecretProxy: true, availability }];
      }
      if (secretKeys.has(key)) {
        return [{ key, value: REDACTED_VALUE, isSecret: true, availability }];
      }
      const readableValue = readableValues.get(value.secretKey);
      return readableValue === undefined
        ? []
        : [{ key, value: readableValue, isSecret: false, availability }];
    });
  }

  async getEnvironment(
    projectId: string,
    environmentId: string,
    parentEnvironmentId?: string
  ): Promise<EnvironmentVariable[]> {
    const project = await this.prismaClient.project.findFirst({
      where: {
        id: projectId,
        deletedAt: null,
      },
      select: {
        environments: {
          select: {
            id: true,
          },
          where: {
            id: environmentId,
          },
        },
      },
    });

    if (!project || project.environments.length === 0) {
      return [];
    }

    return this.getEnvironmentVariables(projectId, environmentId, parentEnvironmentId);
  }

  async resolveEnvironmentVariables(
    projectId: string,
    environmentId: string,
    parentEnvironmentId?: string,
    // Unset `grant` means every variable. `forRuns` leaves out values runs don't get.
    options?: { readFromReplica?: boolean; grant?: EnvVarGrant; forRuns?: boolean }
  ) {
    const grant = options?.grant ?? "all";
    if (grant !== "all" && grant.length === 0) return { variables: [], proxyValues: [] };
    const db = options?.readFromReplica ? this.replicaClient : this.prismaClient;
    const environmentIds = parentEnvironmentId
      ? [parentEnvironmentId, environmentId]
      : [environmentId];
    const { protectedKeys, notInRuns } = await secretKeyPolicies(db, projectId, environmentIds, {
      notInRuns: options?.forRuns,
    });
    const proxyValues = protectedKeys.size
      ? (
          await effectiveEnvironmentVariables(db, projectId, environmentId, parentEnvironmentId)
        ).filter((value) => value.isProxyOnly && envVarGranted(grant, value.key))
      : [];
    // A protected child value must not fall back to an ordinary parent value.
    for (const value of proxyValues) {
      for (const id of environmentIds) protectedKeys.add(secretKey(projectId, id, value.key));
    }
    for (const value of notInRuns) {
      // A branch value runs don't get hides its parent's value too.
      const hiddenIn =
        value.environmentId === environmentId ? environmentIds : [value.environmentId];
      for (const id of hiddenIn) protectedKeys.add(secretKey(projectId, id, value.key));
    }
    const secretStore = new EnvironmentSecretStore(
      db,
      this.encryption,
      projectId,
      environmentIds,
      undefined,
      protectedKeys
    );
    const secretsFor = (id: string) =>
      grant === "all"
        ? secretStore.getSecrets(SecretValue, secretKeyEnvironmentPrefix(projectId, id))
        : secretStore.getSecretsByKeys(
            SecretValue,
            grant.map((key) => secretKey(projectId, id, key))
          );
    const parentSecrets = parentEnvironmentId ? await secretsFor(parentEnvironmentId) : [];
    const childSecrets = await secretsFor(environmentId);
    const merged = new Map<string, string>();
    for (const secret of [...parentSecrets, ...childSecrets]) {
      merged.set(parseSecretKey(secret.key).key, secret.value.secret);
    }
    return {
      variables: removeBlacklistedVariables([...merged].map(([key, value]) => ({ key, value }))),
      proxyValues,
    };
  }

  /** The values whose effective setting makes them available in builds. Never a Vault value. */
  async resolveBuildEnvironmentVariables(
    projectId: string,
    environmentId: string,
    parentEnvironmentId?: string
  ) {
    const environmentIds = parentEnvironmentId
      ? [parentEnvironmentId, environmentId]
      : [environmentId];
    // Settings and secrets from one snapshot; decryption can wait on KMS, so it runs after.
    const snapshot = await $transaction(
      this.prismaClient,
      "resolveBuildEnvironmentVariables",
      async (tx) => {
        const values = await effectiveEnvironmentVariables(
          tx,
          projectId,
          environmentId,
          parentEnvironmentId
        );
        const keys = values
          .filter((value) => value.availability.builds)
          .map((value) => value.secretKey);
        return {
          rows: keys.length
            ? await tx.secretStore.findMany({ where: { key: { in: boundedIn(keys) } } })
            : [],
          protectedKeys: await protectedSecretKeys(tx, projectId, environmentIds),
        };
      },
      { isolationLevel: "RepeatableRead" }
    );
    if (!snapshot) throw new Error("Failed to read build environment variables");
    const secrets = await this.#secretStore(
      this.prismaClient,
      projectId,
      environmentIds,
      undefined,
      snapshot.protectedKeys
    ).parseSecrets(SecretValue, snapshot.rows);
    // Branch values last, so a branch value wins when a rename maps two keys to one name.
    const branchPrefix = secretKeyEnvironmentPrefix(projectId, environmentId);
    secrets.sort(
      (a, b) => Number(a.key.startsWith(branchPrefix)) - Number(b.key.startsWith(branchPrefix))
    );
    return removeBlacklistedVariables(
      secrets.map((secret) => ({ key: parseSecretKey(secret.key).key, value: secret.value.secret }))
    );
  }

  async getEnvironmentVariables(
    projectId: string,
    environmentId: string,
    parentEnvironmentId?: string,
    options?: { readFromReplica?: boolean }
  ): Promise<EnvironmentVariable[]> {
    return (
      await this.resolveEnvironmentVariables(projectId, environmentId, parentEnvironmentId, options)
    ).variables;
  }

  async deleteValue(
    projectId: string,
    options: DeleteEnvironmentVariableValue,
    { fromBuild = false }: { fromBuild?: boolean } = {}
  ): Promise<Result> {
    const project = await this.prismaClient.project.findFirst({
      where: {
        id: projectId,
        deletedAt: null,
      },
      select: {
        id: true,
      },
    });

    if (!project) {
      return { success: false as const, error: "Project not found" };
    }

    // Through the batch path, which locks the variable: whether this is its last value is
    // decided inside the transaction, so a value being added meanwhile keeps its variable.
    const result = await this.deleteValues(projectId, [options], { fromBuild });
    if (!result.success) {
      return result;
    }
    if (result.deleted.length > 0) {
      return { success: true as const };
    }

    const environmentVariable = await this.prismaClient.environmentVariable.findFirst({
      select: { id: true },
      where: { id: options.id, projectId },
    });

    return {
      success: false as const,
      error: environmentVariable ? VALUE_NOT_FOUND_ERROR : VARIABLE_NOT_FOUND_ERROR,
    };
  }

  /**
   * Deletes several values in one transaction: all of them or none. Each value goes with its
   * secret, its secret reference and its row, and a variable left with no value goes with it. A value that is already gone is skipped, so the result lists
   * what was deleted. The caller authorizes every environment first.
   */
  async deleteValues(
    projectId: string,
    values: DeleteEnvironmentVariableValue[],
    { fromBuild = false }: { fromBuild?: boolean } = {}
  ): Promise<DeleteValuesResult> {
    const requested = new Set(values.map((value) => `${value.id}:${value.environmentId}`));
    const variableIds = [...new Set(values.map((value) => value.id))];
    const environmentIds = [...new Set(values.map((value) => value.environmentId))];
    // The organization and environment types the events need, read before the delete and only
    // while recording is on, so the events don't depend on the project still being there after.
    const auditedProject = auditLogs.isRecordingEnabled()
      ? await this.#readAuditedProject(projectId, environmentIds)
      : null;

    try {
      const deleted = await $transaction(this.prismaClient, "delete env var values", async (tx) => {
        // Lock the variables first, in id order, so overlapping batches queue instead of
        // deadlocking and each counts only what it deleted. A value being added to one of them
        // meanwhile either commits first, and keeps its variable below, or waits for this
        // transaction and then fails on the deleted variable: never deleted unseen by the cascade.
        await tx.$queryRaw`SELECT id FROM "EnvironmentVariable" WHERE "projectId" = ${projectId} AND id = ANY(${variableIds}) ORDER BY id FOR UPDATE`;

        const variables = await tx.environmentVariable.findMany({
          where: { projectId, id: { in: boundedIn(variableIds) } },
          select: {
            id: true,
            key: true,
            values: {
              where: { environmentId: { in: boundedIn(environmentIds) } },
              select: {
                id: true,
                environmentId: true,
                valueReference: { select: { key: true } },
              },
            },
          },
        });

        const found = variables.flatMap((variable) =>
          variable.values
            .filter((value) => requested.has(`${variable.id}:${value.environmentId}`))
            .map((value) => ({ variable, value }))
        );
        if (found.length === 0) {
          return [];
        }
        if (fromBuild) {
          for (const { variable, value } of found) {
            const hidden = await keysHiddenFromBuilds(
              tx,
              projectId,
              [value.environmentId],
              [variable.key]
            );
            if (hidden.size > 0) return "hidden" as const;
          }
        }

        const vaultEnvironmentIds = await keepBranchVaultPolicies(
          tx,
          projectId,
          found.map(({ variable, value }) => ({
            variableId: variable.id,
            environmentId: value.environmentId,
          }))
        );

        // By set, so a batch is four statements however many values it holds, and a row another
        // request removed in the meantime doesn't fail the rest.
        await tx.secretStore.deleteMany({
          where: {
            key: {
              in: boundedIn(
                found.map(({ variable, value }) =>
                  secretKey(projectId, value.environmentId, variable.key)
                )
              ),
            },
          },
        });
        await tx.secretReference.deleteMany({
          where: {
            key: {
              in: boundedIn(found.flatMap(({ value }) => value.valueReference?.key ?? [])),
            },
          },
        });
        await tx.environmentVariableValue.deleteMany({
          where: { id: { in: boundedIn(found.map(({ value }) => value.id)) } },
        });
        // A branch that falls back to its parent's Vault value may now exceed the run limits.
        await assertVaultPoliciesValid(tx, projectId, vaultEnvironmentIds);

        // Checked after the values are gone, so a variable that gained a value first stays.
        await tx.environmentVariable.deleteMany({
          where: {
            projectId,
            id: { in: boundedIn([...new Set(found.map(({ variable }) => variable.id))]) },
            values: { none: {} },
          },
        });

        return found.map(({ variable, value }) => ({
          id: variable.id,
          key: variable.key,
          environmentId: value.environmentId,
        }));
      });

      if (!deleted) {
        return { success: false as const, error: "Something went wrong" };
      }
      if (deleted === "hidden") return hiddenFromBuildsFailure;

      if (auditedProject) {
        recordEnvironmentVariableChanges(
          projectId,
          auditedProject,
          deleted.map((value) => ({
            action: "envvar.deleted" as const,
            variable: { id: value.id, key: value.key },
            environmentId: value.environmentId,
          }))
        );
      }
      return { success: true as const, deleted };
    } catch (error) {
      return writeFailure(error, "deleteValues", projectId);
    }
  }

  /** A value that is already gone is left out. The caller authorizes every environment first. */
  async setValuesAvailability(
    projectId: string,
    options: {
      values: DeleteEnvironmentVariableValue[];
      choice: AvailabilityFilter;
      userId: string;
    }
  ): Promise<SetValuesAvailabilityResult> {
    const variableIds = [...new Set(options.values.map((value) => value.id))];
    const environmentIds = [...new Set(options.values.map((value) => value.environmentId))];
    const auditedProject = auditLogs.isRecordingEnabled()
      ? await this.#readAuditedProject(projectId, environmentIds)
      : null;
    const after = availabilityColumns(availabilityForChoice(options.choice));

    try {
      const outcome = await $transaction(
        this.prismaClient,
        "set env var values availability",
        async (tx) => {
          const variables = new Map(
            (
              await tx.environmentVariable.findMany({
                where: { projectId, id: { in: boundedIn(variableIds) } },
                select: { id: true, key: true },
              })
            ).map((variable) => [variable.id, variable])
          );
          await lockVariableKeys(
            tx,
            projectId,
            [...variables.values()].map((variable) => variable.key)
          );
          const rows = await tx.environmentVariableValue.findMany({
            where: {
              variable: { projectId },
              OR: options.values.map((value) => ({
                variableId: value.id,
                environmentId: value.environmentId,
              })),
            },
            select: {
              id: true,
              variableId: true,
              environmentId: true,
              isProxyOnly: true,
              proxyConfig: true,
              availableInRuns: true,
              availableInBuilds: true,
              environment: { select: { type: true, parentEnvironmentId: true } },
            },
          });
          const vault = await effectiveVaultPolicies(
            tx,
            rows,
            rows.map((row) => ({
              id: row.environmentId,
              parentEnvironmentId: row.environment.parentEnvironmentId,
            }))
          );

          const counts = emptyAvailabilityCounts();
          const changes: EnvironmentVariableChange[] = [];
          const deployedIds: string[] = [];
          const developmentIds: string[] = [];
          for (const row of rows) {
            const environmentType = row.environment.type;
            const inVault = vault.has(storedValueKey(row.variableId, row.environmentId));
            const result = availabilityOutcome(
              {
                inVault,
                environmentType,
                reading: availabilityReading(
                  effectiveAvailability(row, { inVault, environmentType })
                ),
              },
              options.choice
            );
            counts[result]++;
            if (!isChange(result)) continue;
            const isDevelopment = result === "developmentRuns";
            (isDevelopment ? developmentIds : deployedIds).push(row.id);
            changes.push({
              action: "envvar.updated",
              variable: variables.get(row.variableId)!,
              environmentId: row.environmentId,
              changes: availabilityChange(row, {
                ...row,
                ...(isDevelopment ? DEVELOPMENT_AVAILABILITY_WRITE : after),
              }),
            });
          }
          const written = {
            version: { increment: 1 },
            lastUpdatedBy: { type: "user", userId: options.userId },
          };
          if (deployedIds.length > 0) {
            await tx.environmentVariableValue.updateMany({
              where: { id: { in: boundedIn(deployedIds) } },
              data: { ...after, ...written },
            });
          }
          if (developmentIds.length > 0) {
            await tx.environmentVariableValue.updateMany({
              where: { id: { in: boundedIn(developmentIds) } },
              data: { ...DEVELOPMENT_AVAILABILITY_WRITE, ...written },
            });
          }
          return { changes, counts };
        }
      );

      if (!outcome) {
        return { success: false as const, error: "Something went wrong" };
      }
      if (auditedProject) {
        recordEnvironmentVariableChanges(projectId, auditedProject, outcome.changes);
      }
      return { success: true as const, ...outcome.counts };
    } catch (error) {
      return writeFailure(error, "setValuesAvailability", projectId);
    }
  }

  /** Null when the read fails: auditing never fails the write. */
  async #readAuditedProject(
    projectId: string,
    environmentIds: string[]
  ): Promise<AuditedProject | null> {
    try {
      return await this.prismaClient.project.findFirst({
        where: { id: projectId },
        select: {
          organizationId: true,
          environments: {
            where: { id: { in: boundedIn(environmentIds) } },
            select: { id: true, type: true },
          },
        },
      });
    } catch (error) {
      logger.warn("Audit logs: failed to read the project for env var delete events", {
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Copies the values of the given variables from one environment to another, in one
   * transaction: all of them or none. The values are read here, never taken from the caller. A
   * secret stays a secret: a value copied from a secret is a secret in the target, and a target
   * that is a secret stays one. The caller authorizes both environments first.
   */
  async copyValues(
    projectId: string,
    options: CopyEnvironmentVariableValues
  ): Promise<CopyValuesResult> {
    const { sourceEnvironmentId, targetEnvironmentId, lastUpdatedBy } = options;
    const variableIds = [...new Set(options.variableIds)];
    const refuse = (reason: string) => new CopyRefusedError(`Nothing was copied. ${reason}`);

    const project = await this.prismaClient.project.findFirst({
      where: { id: projectId, deletedAt: null },
      select: {
        organizationId: true,
        organization: { select: { id: true, featureFlags: true } },
        environments: {
          where: { id: { in: [sourceEnvironmentId, targetEnvironmentId] }, archivedAt: null },
          select: {
            id: true,
            type: true,
            slug: true,
            branchName: true,
            parentEnvironmentId: true,
            encryptionPolicy: { select: { activeKeyId: true, revision: true } },
          },
        },
      },
    });
    if (!project) {
      return { success: false as const, error: "Project not found" };
    }
    const source = project.environments.find((e) => e.id === sourceEnvironmentId);
    const target = project.environments.find((e) => e.id === targetEnvironmentId);
    if (!source || !target || source.id === target.id) {
      return { success: false as const, error: "Nothing was copied. Environment not found." };
    }

    const emptyAllowed = await emptyEnvironmentVariableValuesEnabled(
      orgFlags(project.organization),
      this.prismaClient
    );

    try {
      // Started first, so it overlaps the encryption setup.
      const recordsAuditEvents = this.#recordsAuditEvents(
        project.organizationId,
        orgFlags(project.organization)
      );
      const prepared = await this.#prepareWrites(projectId, [target]);
      // Kept for the record step, as in `edit`.
      const recordsEvents = await recordsAuditEvents;
      // The target's values, read only to tell a copy that changes nothing, so skipped when the
      // org doesn't record.
      const storedTargetValues = recordsEvents
        ? await this.#readStoredValues(projectId, variableIds, [target.id])
        : new Map<string, StoredValue>();
      // Flat, so every field of `changes` stays a value or a before/after pair.
      const copiedFrom = {
        copiedFromEnvironmentId: source.id,
        copiedFromEnvironmentName: source.branchName ?? source.slug,
      };
      const copied = await $transaction(this.prismaClient, "copy env var values", async (tx) => {
        // Locks the variables first, in the order every batch takes them, so what is read below
        // is what a save or delete that held them left behind.
        await tx.$queryRaw`SELECT id FROM "EnvironmentVariable" WHERE "projectId" = ${projectId} AND id = ANY(${variableIds}) ORDER BY id FOR UPDATE`;
        // Then the source values: a save that doesn't lock the variable (create, with the secret
        // proxy off) still holds the value row, so whether it's a secret and its plaintext are
        // read from the same save.
        await tx.$queryRaw`SELECT id FROM "EnvironmentVariableValue" WHERE "environmentId" = ${source.id} AND "variableId" = ANY(${variableIds}) ORDER BY id FOR UPDATE`;
        const variables = await tx.environmentVariable.findMany({
          where: { projectId, id: { in: boundedIn(variableIds) } },
          select: {
            id: true,
            key: true,
            values: {
              where: { environmentId: { in: [source.id, target.id] } },
              select: {
                environmentId: true,
                isSecret: true,
                isProxyOnly: true,
                proxyConfig: true,
                availableInRuns: true,
                availableInBuilds: true,
              },
            },
          },
          orderBy: { key: "asc" },
        });
        if (variables.length !== variableIds.length) {
          throw refuse("A selected variable wasn't found in this project.");
        }
        const keys = variables.map((variable) => variable.key);
        const named = (list: string[]) =>
          `${list.slice(0, 5).join(", ")}${list.length > 5 ? ` and ${list.length - 5} more` : ""}`;

        const notSet = variables.filter(
          (variable) => !variable.values.some((v) => v.environmentId === source.id)
        );
        if (notSet.length > 0) {
          throw refuse(
            `${named(notSet.map((v) => v.key))} ${notSet.length === 1 ? "isn't" : "aren't"} set in ${environmentFullTitle(source)}.`
          );
        }
        const reserved = keys.filter(isBlacklistedVariable);
        if (reserved.length > 0) {
          throw refuse(`${named(reserved)} can't be set.`);
        }

        const sourceValue = (variable: (typeof variables)[number]) =>
          variable.values.find((v) => v.environmentId === source.id)!;
        // A value in Vault, directly or through its parent, copies into Vault with the policy
        // its runs get. A target already in Vault stays there.
        const sourceVaultPolicies = await effectiveVaultPolicies(
          tx,
          variables.map((variable) => ({ ...sourceValue(variable), variableId: variable.id })),
          [{ id: source.id, parentEnvironmentId: source.parentEnvironmentId }]
        );
        await this.encryption.assertWrite(tx, [...prepared.values()]);

        // Read after the lock, so what is copied is the value as it is now. Vault values are
        // read too: they are written straight back into Vault, never returned.
        const sourceValues = new Map(
          (
            await this.#secretStore(
              tx,
              projectId,
              [source.id],
              undefined,
              new Set()
            ).getSecretsByKeys(
              SecretValue,
              keys.map((key) => secretKey(projectId, source.id, key))
            )
          ).map((secret) => [parseSecretKey(secret.key).key, secret.value.secret])
        );
        const unreadable = keys.filter((key) => !sourceValues.has(key));
        if (unreadable.length > 0) {
          throw refuse(`${named(unreadable)} can't be read in ${environmentFullTitle(source)}.`);
        }
        const empty = keys.filter((key) => sourceValues.get(key)!.trim() === "");
        if (empty.length > 0 && !emptyAllowed) {
          throw refuse(
            `${named(empty)} ${empty.length === 1 ? "is" : "are"} empty. ${EMPTY_ENV_VALUES_DISABLED}`
          );
        }

        const result: Array<{ id: string; key: string; created: boolean }> = [];
        const changes: EnvironmentVariableChange[] = [];
        for (const variable of variables) {
          const { isSecret: sourceIsSecret } = sourceValue(variable);
          const vaultPolicy = sourceVaultPolicies.get(`${variable.id}:${source.id}`)?.policy;
          const value = sourceValues.get(variable.key)!;
          const { written } = await this.#writeVariable(tx, projectId, {
            key: variable.key,
            value,
            environments: [target],
            // Only ever made a secret: a plain value copied onto a secret leaves it a secret.
            isSecret: sourceIsSecret || vaultPolicy ? true : undefined,
            vaultPolicy,
            availability: copiedAvailability(sourceValue(variable), source.type, target.type),
            newValueAvailability: options.newValueAvailability,
            parentEnvironmentId: target.parentEnvironmentId ?? undefined,
            lastUpdatedBy,
            prepared,
            clearsIgnoredEmpty: false,
          });
          result.push({
            id: variable.id,
            key: variable.key,
            created: written.get(target.id)?.created ?? false,
          });

          const write = written.get(target.id);
          if (write) {
            const change = copyChange(
              { id: variable.id, key: variable.key },
              target.id,
              write,
              value,
              storedTargetValues.get(storedValueKey(variable.id, target.id)),
              copiedFrom
            );
            if (change) changes.push(change);
          }
        }
        // Every copied value was written: one statement for all of them.
        await clearIgnoredEmpty(
          tx,
          variables.map((variable) => variable.id),
          [target.id]
        );
        return { result, changes };
      });

      if (!copied) {
        return { success: false as const, error: "Something went wrong" };
      }
      if (recordsEvents) recordEnvironmentVariableChanges(projectId, project, copied.changes);
      return { success: true as const, copied: copied.result };
    } catch (error) {
      if (error instanceof CopyRefusedError) {
        return { success: false as const, error: error.message };
      }
      if (error instanceof EnvironmentKeyUnavailableError) {
        return {
          success: false as const,
          error:
            "Nothing was copied. An encryption key for one of these environments is unavailable right now. Try again later.",
        };
      }
      return writeFailure(error, "copyValues", projectId);
    }
  }
}

/** A copy refused before anything was written, with the sentence for the user. */
class CopyRefusedError extends Error {}

/**
 * The change one copied value made to the target, or null when it changed nothing: the target
 * already held the value, unchanged since it was read before the copy, and stays the same kind.
 */
function copyChange(
  variable: { id: string; key: string },
  environmentId: string,
  write: WrittenValue,
  value: string,
  stored: StoredValue | undefined,
  copiedFrom: { copiedFromEnvironmentId: string; copiedFromEnvironmentName: string }
): EnvironmentVariableChange | null {
  if (!write.previous) {
    return {
      action: "envvar.created",
      variable,
      environmentId,
      changes: { isSecret: write.isSecret, ...write.availabilityChanges, ...copiedFrom },
    };
  }
  const settings = settingsChange(write.previous, write);
  const sameValue = keepsStoredValue(stored, value, write.previous);
  if (sameValue && Object.keys(settings).length === 0) return null;
  return {
    // The value already there, with new settings: only the settings changed.
    action: sameValue ? "envvar.updated" : "envvar.value_updated",
    variable,
    environmentId,
    changes: { ...settings, ...copiedFrom },
  };
}

// Derived from the slim AuthenticatedEnvironment so a full AE satisfies
// this type — the legacy Prisma payload had `builtInEnvironmentVariableOverrides`
// as Prisma's JsonValue, which is a subtype of `unknown` in the slim
// shape, causing assignability errors in the JWT/queue paths that pass
// AE values straight through. Using Pick<AE, ...> aligns them.
export type RuntimeEnvironmentForEnvRepo = Pick<
  AuthenticatedEnvironment,
  | "id"
  | "slug"
  | "type"
  | "projectId"
  | "apiKey"
  | "organizationId"
  | "branchName"
  | "parentEnvironmentId"
  | "builtInEnvironmentVariableOverrides"
> & { organization?: { featureFlags: unknown } | null };

const environmentVariablesRepository = new EnvironmentVariablesRepository();

export async function resolveVariablesForEnvironment(
  runtimeEnvironment: RuntimeEnvironmentForEnvRepo,
  parentEnvironment?: RuntimeEnvironmentForEnvRepo
) {
  // Development has no builds, so only its runs read it.
  const forRuns = runtimeEnvironment.type === "DEVELOPMENT";
  return (await prepareVariablesForEnvironment(runtimeEnvironment, parentEnvironment, { forRuns }))
    .variables;
}

export async function resolveBuildVariablesForEnvironment(
  runtimeEnvironment: RuntimeEnvironmentForEnvRepo,
  parentEnvironment?: RuntimeEnvironmentForEnvRepo
) {
  return (
    await prepareVariablesForEnvironment(runtimeEnvironment, parentEnvironment, {
      buildsOnly: true,
    })
  ).variables;
}

export async function prepareVariablesForEnvironment(
  runtimeEnvironment: RuntimeEnvironmentForEnvRepo,
  parentEnvironment?: RuntimeEnvironmentForEnvRepo,
  options?: { grant?: EnvVarGrant; forRuns?: boolean; buildsOnly?: boolean }
) {
  const parentEnvironmentId =
    (runtimeEnvironment.type === "DEVELOPMENT"
      ? runtimeEnvironment.parentEnvironmentId
      : parentEnvironment?.id) ?? undefined;
  const resolved = options?.buildsOnly
    ? {
        variables: await environmentVariablesRepository.resolveBuildEnvironmentVariables(
          runtimeEnvironment.projectId,
          runtimeEnvironment.id,
          parentEnvironmentId
        ),
        proxyValues: [],
      }
    : await environmentVariablesRepository.resolveEnvironmentVariables(
        runtimeEnvironment.projectId,
        runtimeEnvironment.id,
        parentEnvironmentId,
        {
          readFromReplica: env.CONTROL_PLANE_DEQUEUE_READS_FROM_REPLICA === "1",
          grant: options?.grant,
          forRuns: options?.forRuns,
        }
      );

  const renames = { OTEL_RESOURCE_ATTRIBUTES: "CUSTOM_OTEL_RESOURCE_ATTRIBUTES" };
  const projectSecrets = renameVariables(resolved.variables, renames);

  const overridableTriggerVariables = await resolveOverridableTriggerVariables(runtimeEnvironment);

  const builtInVariables =
    runtimeEnvironment.type === "DEVELOPMENT"
      ? await resolveBuiltInDevVariables(runtimeEnvironment)
      : await resolveBuiltInProdVariables(runtimeEnvironment, parentEnvironment);

  const overridableOtelVariables =
    runtimeEnvironment.type === "DEVELOPMENT"
      ? await resolveOverridableOtelDevVariables(runtimeEnvironment)
      : [];

  const result = deduplicateVariableArray([
    ...overridableTriggerVariables,
    ...overridableOtelVariables,
    ...projectSecrets,
    ...builtInVariables,
  ]);

  return {
    variables: result,
    proxyValues: resolved.proxyValues
      .filter(
        (value) =>
          !isBlacklistedVariable(value.key) &&
          !builtInVariables.some((builtIn) => builtIn.key === value.key)
      )
      .map((value) => ({ ...value, key: renames[value.key as keyof typeof renames] ?? value.key })),
  };
}

function renameVariables(variables: EnvironmentVariable[], renameMap: Record<string, string>) {
  return variables.map((variable) => {
    return {
      ...variable,
      key: renameMap[variable.key] ?? variable.key,
    };
  });
}

async function resolveOverridableTriggerVariables(
  runtimeEnvironment: RuntimeEnvironmentForEnvRepo
) {
  let result: Array<EnvironmentVariable> = [
    {
      key: "TRIGGER_REALTIME_STREAM_VERSION",
      value: env.REALTIME_STREAM_VERSION,
    },
    {
      key: "TRIGGER_DASHBOARD_URL",
      value: env.APP_ORIGIN.replace(/\/$/, ""),
    },
  ];

  return result;
}

async function resolveBuiltInDevVariables(runtimeEnvironment: RuntimeEnvironmentForEnvRepo) {
  let result: Array<EnvironmentVariable> = [
    {
      key: "TRIGGER_OTEL_EXPORTER_OTLP_ENDPOINT",
      value: env.DEV_OTEL_EXPORTER_OTLP_ENDPOINT ?? `${env.APP_ORIGIN.replace(/\/$/, "")}/otel`,
    },
    {
      key: "TRIGGER_API_URL",
      value: env.API_ORIGIN ?? env.APP_ORIGIN,
    },
    {
      key: "TRIGGER_STREAM_URL",
      value: env.STREAM_ORIGIN ?? env.API_ORIGIN ?? env.APP_ORIGIN,
    },
  ];

  if (env.DEV_OTEL_METRICS_ENDPOINT) {
    result.push({
      key: "TRIGGER_OTEL_METRICS_ENDPOINT",
      value: env.DEV_OTEL_METRICS_ENDPOINT,
    });
  }

  if (env.DEV_OTEL_METRICS_EXPORT_INTERVAL_MILLIS) {
    result.push({
      key: "TRIGGER_OTEL_METRICS_EXPORT_INTERVAL_MILLIS",
      value: env.DEV_OTEL_METRICS_EXPORT_INTERVAL_MILLIS,
    });
  }

  if (env.DEV_OTEL_METRICS_EXPORT_TIMEOUT_MILLIS) {
    result.push({
      key: "TRIGGER_OTEL_METRICS_EXPORT_TIMEOUT_MILLIS",
      value: env.DEV_OTEL_METRICS_EXPORT_TIMEOUT_MILLIS,
    });
  }

  if (env.DEV_OTEL_METRICS_COLLECTION_INTERVAL_MILLIS) {
    result.push({
      key: "TRIGGER_OTEL_METRICS_COLLECTION_INTERVAL_MILLIS",
      value: env.DEV_OTEL_METRICS_COLLECTION_INTERVAL_MILLIS,
    });
  }

  if (env.DEV_OTEL_BATCH_PROCESSING_ENABLED === "1") {
    result = result.concat([
      {
        key: "TRIGGER_OTEL_BATCH_PROCESSING_ENABLED",
        value: "1",
      },
      {
        key: "TRIGGER_OTEL_SPAN_MAX_EXPORT_BATCH_SIZE",
        value: env.DEV_OTEL_SPAN_MAX_EXPORT_BATCH_SIZE,
      },
      {
        key: "TRIGGER_OTEL_SPAN_SCHEDULED_DELAY_MILLIS",
        value: env.DEV_OTEL_SPAN_SCHEDULED_DELAY_MILLIS,
      },
      {
        key: "TRIGGER_OTEL_SPAN_EXPORT_TIMEOUT_MILLIS",
        value: env.DEV_OTEL_SPAN_EXPORT_TIMEOUT_MILLIS,
      },
      {
        key: "TRIGGER_OTEL_SPAN_MAX_QUEUE_SIZE",
        value: env.DEV_OTEL_SPAN_MAX_QUEUE_SIZE,
      },
      {
        key: "TRIGGER_OTEL_LOG_MAX_EXPORT_BATCH_SIZE",
        value: env.DEV_OTEL_LOG_MAX_EXPORT_BATCH_SIZE,
      },
      {
        key: "TRIGGER_OTEL_LOG_SCHEDULED_DELAY_MILLIS",
        value: env.DEV_OTEL_LOG_SCHEDULED_DELAY_MILLIS,
      },
      {
        key: "TRIGGER_OTEL_LOG_EXPORT_TIMEOUT_MILLIS",
        value: env.DEV_OTEL_LOG_EXPORT_TIMEOUT_MILLIS,
      },
      {
        key: "TRIGGER_OTEL_LOG_MAX_QUEUE_SIZE",
        value: env.DEV_OTEL_LOG_MAX_QUEUE_SIZE,
      },
      {
        key: "OTEL_BATCH_PROCESSING_ENABLED",
        value: "1",
      },
      {
        key: "OTEL_SPAN_MAX_EXPORT_BATCH_SIZE",
        value: env.DEV_OTEL_SPAN_MAX_EXPORT_BATCH_SIZE,
      },
      {
        key: "OTEL_SPAN_SCHEDULED_DELAY_MILLIS",
        value: env.DEV_OTEL_SPAN_SCHEDULED_DELAY_MILLIS,
      },
      {
        key: "OTEL_SPAN_EXPORT_TIMEOUT_MILLIS",
        value: env.DEV_OTEL_SPAN_EXPORT_TIMEOUT_MILLIS,
      },
      {
        key: "OTEL_SPAN_MAX_QUEUE_SIZE",
        value: env.DEV_OTEL_SPAN_MAX_QUEUE_SIZE,
      },
      {
        key: "OTEL_LOG_MAX_EXPORT_BATCH_SIZE",
        value: env.DEV_OTEL_LOG_MAX_EXPORT_BATCH_SIZE,
      },
      {
        key: "OTEL_LOG_SCHEDULED_DELAY_MILLIS",
        value: env.DEV_OTEL_LOG_SCHEDULED_DELAY_MILLIS,
      },
      {
        key: "OTEL_LOG_EXPORT_TIMEOUT_MILLIS",
        value: env.DEV_OTEL_LOG_EXPORT_TIMEOUT_MILLIS,
      },
      {
        key: "OTEL_LOG_MAX_QUEUE_SIZE",
        value: env.DEV_OTEL_LOG_MAX_QUEUE_SIZE,
      },
    ]);
  }

  // Dev branches set branchName too, so carry it to the task via the same
  // TRIGGER_PREVIEW_BRANCH var the prod path uses.
  if (runtimeEnvironment.branchName) {
    result = result.concat([
      {
        key: "TRIGGER_PREVIEW_BRANCH",
        value: runtimeEnvironment.branchName,
      },
    ]);
  }

  const commonVariables = await resolveCommonBuiltInVariables(runtimeEnvironment);

  return [...result, ...commonVariables];
}

async function resolveOverridableOtelDevVariables(
  runtimeEnvironment: RuntimeEnvironmentForEnvRepo
) {
  let result: Array<EnvironmentVariable> = [
    {
      key: "OTEL_EXPORTER_OTLP_ENDPOINT",
      value: env.DEV_OTEL_EXPORTER_OTLP_ENDPOINT ?? `${env.APP_ORIGIN.replace(/\/$/, "")}/otel`,
    },
  ];

  return result;
}

// Deployed runs normally get the public API origin. When INTERNAL_API_ORIGIN is
// set and the org's internalApiOriginEnabled flag resolves on (org override wins
// in both directions; INTERNAL_API_ORIGIN_ENABLED is the global default applied
// only when the org has not set it), they get the internal origin instead. The
// global default is the cached DB flag with INTERNAL_API_ORIGIN_ENABLED as the
// fallback; org flags are read in-memory, so a flip applies on the next attempt.
function resolveProdApiOrigin(runtimeEnvironment: RuntimeEnvironmentForEnvRepo): string {
  const publicOrigin = env.API_ORIGIN ?? env.APP_ORIGIN;

  if (!env.INTERNAL_API_ORIGIN) {
    return publicOrigin;
  }

  return env.INTERNAL_API_ORIGIN_ENABLED === "1" ? env.INTERNAL_API_ORIGIN : publicOrigin;
}

async function resolveBuiltInProdVariables(
  runtimeEnvironment: RuntimeEnvironmentForEnvRepo,
  parentEnvironment?: RuntimeEnvironmentForEnvRepo
) {
  const apiOrigin = resolveProdApiOrigin(runtimeEnvironment);

  const apiKey = (parentEnvironment ?? runtimeEnvironment).apiKey;
  let result: Array<EnvironmentVariable> = [
    ...(apiKey === null ? [] : [{ key: "TRIGGER_SECRET_KEY", value: apiKey }]),
    {
      key: "TRIGGER_API_URL",
      value: apiOrigin,
    },
    {
      // Deliberately not switched by internalApiOriginEnabled: streams are
      // long-lived connections served on their own path.
      key: "TRIGGER_STREAM_URL",
      value: env.STREAM_ORIGIN ?? env.API_ORIGIN ?? env.APP_ORIGIN,
    },
    {
      key: "TRIGGER_RUNTIME_WAIT_THRESHOLD_IN_MS",
      value: String(env.CHECKPOINT_THRESHOLD_IN_MS),
    },
    {
      key: "TRIGGER_ORG_ID",
      value: runtimeEnvironment.organizationId,
    },
  ];

  if (runtimeEnvironment.branchName) {
    result = result.concat([
      {
        key: "TRIGGER_PREVIEW_BRANCH",
        value: runtimeEnvironment.branchName,
      },
    ]);
  }

  if (env.PROD_OTEL_METRICS_EXPORT_INTERVAL_MILLIS) {
    result.push({
      key: "TRIGGER_OTEL_METRICS_EXPORT_INTERVAL_MILLIS",
      value: env.PROD_OTEL_METRICS_EXPORT_INTERVAL_MILLIS,
    });
  }

  if (env.PROD_OTEL_METRICS_EXPORT_TIMEOUT_MILLIS) {
    result.push({
      key: "TRIGGER_OTEL_METRICS_EXPORT_TIMEOUT_MILLIS",
      value: env.PROD_OTEL_METRICS_EXPORT_TIMEOUT_MILLIS,
    });
  }

  if (env.PROD_OTEL_METRICS_COLLECTION_INTERVAL_MILLIS) {
    result.push({
      key: "TRIGGER_OTEL_METRICS_COLLECTION_INTERVAL_MILLIS",
      value: env.PROD_OTEL_METRICS_COLLECTION_INTERVAL_MILLIS,
    });
  }

  if (env.PROD_OTEL_BATCH_PROCESSING_ENABLED === "1") {
    result = result.concat([
      {
        key: "TRIGGER_OTEL_BATCH_PROCESSING_ENABLED",
        value: "1",
      },
      {
        key: "TRIGGER_OTEL_SPAN_MAX_EXPORT_BATCH_SIZE",
        value: env.PROD_OTEL_SPAN_MAX_EXPORT_BATCH_SIZE,
      },
      {
        key: "TRIGGER_OTEL_SPAN_SCHEDULED_DELAY_MILLIS",
        value: env.PROD_OTEL_SPAN_SCHEDULED_DELAY_MILLIS,
      },
      {
        key: "TRIGGER_OTEL_SPAN_EXPORT_TIMEOUT_MILLIS",
        value: env.PROD_OTEL_SPAN_EXPORT_TIMEOUT_MILLIS,
      },
      {
        key: "TRIGGER_OTEL_SPAN_MAX_QUEUE_SIZE",
        value: env.PROD_OTEL_SPAN_MAX_QUEUE_SIZE,
      },
      {
        key: "TRIGGER_OTEL_LOG_MAX_EXPORT_BATCH_SIZE",
        value: env.PROD_OTEL_LOG_MAX_EXPORT_BATCH_SIZE,
      },
      {
        key: "TRIGGER_OTEL_LOG_SCHEDULED_DELAY_MILLIS",
        value: env.PROD_OTEL_LOG_SCHEDULED_DELAY_MILLIS,
      },
      {
        key: "TRIGGER_OTEL_LOG_EXPORT_TIMEOUT_MILLIS",
        value: env.PROD_OTEL_LOG_EXPORT_TIMEOUT_MILLIS,
      },
      {
        key: "TRIGGER_OTEL_LOG_MAX_QUEUE_SIZE",
        value: env.PROD_OTEL_LOG_MAX_QUEUE_SIZE,
      },
      {
        key: "OTEL_BATCH_PROCESSING_ENABLED",
        value: "1",
      },
      {
        key: "OTEL_SPAN_MAX_EXPORT_BATCH_SIZE",
        value: env.PROD_OTEL_SPAN_MAX_EXPORT_BATCH_SIZE,
      },
      {
        key: "OTEL_SPAN_SCHEDULED_DELAY_MILLIS",
        value: env.PROD_OTEL_SPAN_SCHEDULED_DELAY_MILLIS,
      },
      {
        key: "OTEL_SPAN_EXPORT_TIMEOUT_MILLIS",
        value: env.PROD_OTEL_SPAN_EXPORT_TIMEOUT_MILLIS,
      },
      {
        key: "OTEL_SPAN_MAX_QUEUE_SIZE",
        value: env.PROD_OTEL_SPAN_MAX_QUEUE_SIZE,
      },
      {
        key: "OTEL_LOG_MAX_EXPORT_BATCH_SIZE",
        value: env.PROD_OTEL_LOG_MAX_EXPORT_BATCH_SIZE,
      },
      {
        key: "OTEL_LOG_SCHEDULED_DELAY_MILLIS",
        value: env.PROD_OTEL_LOG_SCHEDULED_DELAY_MILLIS,
      },
      {
        key: "OTEL_LOG_EXPORT_TIMEOUT_MILLIS",
        value: env.PROD_OTEL_LOG_EXPORT_TIMEOUT_MILLIS,
      },
      {
        key: "OTEL_LOG_MAX_QUEUE_SIZE",
        value: env.PROD_OTEL_LOG_MAX_QUEUE_SIZE,
      },
    ]);
  }

  if (env.PROD_USAGE_HEARTBEAT_INTERVAL_MS && env.USAGE_EVENT_URL) {
    result = result.concat([
      {
        key: "USAGE_HEARTBEAT_INTERVAL_MS",
        value: String(env.PROD_USAGE_HEARTBEAT_INTERVAL_MS),
      },
      {
        key: "USAGE_EVENT_URL",
        value: env.USAGE_EVENT_URL,
      },
    ]);

    if (env.USAGE_RETRY_AMBIGUOUS_REPORTS === "1") {
      result = result.concat([{ key: "USAGE_RETRY_AMBIGUOUS_REPORTS", value: "1" }]);
    }
  }

  if (env.PROD_TASK_HEARTBEAT_INTERVAL_MS) {
    result = result.concat([
      {
        key: "HEARTBEAT_INTERVAL_MS",
        value: String(env.PROD_TASK_HEARTBEAT_INTERVAL_MS),
      },
    ]);
  }

  const commonVariables = await resolveCommonBuiltInVariables(runtimeEnvironment);

  return [...result, ...commonVariables];
}

async function resolveCommonBuiltInVariables(
  runtimeEnvironment: RuntimeEnvironmentForEnvRepo
): Promise<Array<EnvironmentVariable>> {
  return [
    {
      key: "TRIGGER_OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT",
      value: resolveBuiltInEnvironmentVariableOverrides(
        "TRIGGER_OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT",
        runtimeEnvironment,
        String(env.TRIGGER_OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT)
      ),
    },
    {
      key: "TRIGGER_OTEL_LOG_ATTRIBUTE_COUNT_LIMIT",
      value: resolveBuiltInEnvironmentVariableOverrides(
        "TRIGGER_OTEL_LOG_ATTRIBUTE_COUNT_LIMIT",
        runtimeEnvironment,
        String(env.TRIGGER_OTEL_LOG_ATTRIBUTE_COUNT_LIMIT)
      ),
    },
    {
      key: "TRIGGER_OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT",
      value: resolveBuiltInEnvironmentVariableOverrides(
        "TRIGGER_OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT",
        runtimeEnvironment,
        String(env.TRIGGER_OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT)
      ),
    },
    {
      key: "TRIGGER_OTEL_LOG_ATTRIBUTE_VALUE_LENGTH_LIMIT",
      value: resolveBuiltInEnvironmentVariableOverrides(
        "TRIGGER_OTEL_LOG_ATTRIBUTE_VALUE_LENGTH_LIMIT",
        runtimeEnvironment,
        String(env.TRIGGER_OTEL_LOG_ATTRIBUTE_VALUE_LENGTH_LIMIT)
      ),
    },
    {
      key: "TRIGGER_OTEL_SPAN_EVENT_COUNT_LIMIT",
      value: resolveBuiltInEnvironmentVariableOverrides(
        "TRIGGER_OTEL_SPAN_EVENT_COUNT_LIMIT",
        runtimeEnvironment,
        String(env.TRIGGER_OTEL_SPAN_EVENT_COUNT_LIMIT)
      ),
    },
    {
      key: "TRIGGER_OTEL_LINK_COUNT_LIMIT",
      value: resolveBuiltInEnvironmentVariableOverrides(
        "TRIGGER_OTEL_LINK_COUNT_LIMIT",
        runtimeEnvironment,
        String(env.TRIGGER_OTEL_LINK_COUNT_LIMIT)
      ),
    },
    {
      key: "TRIGGER_OTEL_ATTRIBUTE_PER_LINK_COUNT_LIMIT",
      value: resolveBuiltInEnvironmentVariableOverrides(
        "TRIGGER_OTEL_ATTRIBUTE_PER_LINK_COUNT_LIMIT",
        runtimeEnvironment,
        String(env.TRIGGER_OTEL_ATTRIBUTE_PER_LINK_COUNT_LIMIT)
      ),
    },
    {
      key: "TRIGGER_OTEL_ATTRIBUTE_PER_EVENT_COUNT_LIMIT",
      value: resolveBuiltInEnvironmentVariableOverrides(
        "TRIGGER_OTEL_ATTRIBUTE_PER_EVENT_COUNT_LIMIT",
        runtimeEnvironment,
        String(env.TRIGGER_OTEL_ATTRIBUTE_PER_EVENT_COUNT_LIMIT)
      ),
    },
    {
      key: "TRIGGER_WAIT_UNTIL_TIMEOUT_MS",
      value: resolveBuiltInEnvironmentVariableOverrides(
        "TRIGGER_WAIT_UNTIL_TIMEOUT_MS",
        runtimeEnvironment,
        String(env.WAIT_UNTIL_TIMEOUT_MS)
      ),
    },
  ];
}

function resolveBuiltInEnvironmentVariableOverrides(
  key: string,
  runtimeEnvironment: RuntimeEnvironmentForEnvRepo,
  defaultValue: string
) {
  const overrides = runtimeEnvironment.builtInEnvironmentVariableOverrides;

  if (!overrides) {
    return defaultValue;
  }

  if (
    !Array.isArray(overrides) &&
    typeof overrides === "object" &&
    overrides !== null &&
    key in overrides
  ) {
    const value = (overrides as Record<string, unknown>)[key];
    if (typeof value === "string") {
      return value;
    }
  }

  return defaultValue;
}
