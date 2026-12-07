import {
  createCache,
  createLRUMemoryStore,
  DefaultStatefulContext,
  Namespace,
} from "@internal/cache";
import type {
  CheckpointInput,
  CompleteRunAttemptResult,
  ExecutionResult,
  DequeuedMessage,
  MachinePreset,
  StartRunAttemptResult,
  TaskRunExecutionResult,
} from "@trigger.dev/core/v3";
import { getMeter } from "@internal/tracing";
import {
  hasRestrictedNetwork,
  requiresSecretProxy,
  SemanticInternalAttributes,
} from "@trigger.dev/core/v3";
import { runNetworkAllow } from "./runNetworkPolicy.server";
import { fromFriendlyId } from "@trigger.dev/core/v3/isomorphic";
import {
  WORKER_HEADERS,
  type RunTokenHeartbeatReport,
  type WorkerApiRunHeartbeatRequestBody,
  type WeightedWorkerQueueSubscription,
  type WorkerQueueClass,
} from "@trigger.dev/core/v3/workers";
import {
  Prisma,
  type RuntimeEnvironment,
  type WorkerInstanceGroup,
  type WorkerInstanceGroupType,
} from "@trigger.dev/database";
import { acceptsWorkerStamp } from "./workerGroupAccess";
import { ServiceValidationError } from "~/v3/services/common.server";
import { matchesAnyManagedWorkerSecret } from "./managedWorkerSecret.server";
import { sanitizeWorkerHeaders } from "./sanitizeWorkerHeaders";
import { json } from "@remix-run/server-runtime";
import { createHash } from "crypto";
import { decodeJwt } from "jose";
import { customAlphabet } from "nanoid";
import { z } from "zod";
import { env } from "~/env.server";
import { evaluateCreatedAtGate, runAgeBucket } from "./workloadTokenAuthorization.server";
import {
  assertWorkerActionTokenStartVersion,
  type WorkerActionTokenStartVersion,
} from "./workerActionToken.server";
import { dequeueWorkerQueues } from "~/runEngine/concerns/workerQueueDequeue.server";
import {
  createWorkerQueueConsumer,
  refusedSubscriptions,
  workerServesQueue,
  type WorkerQueueConsumer,
  type WorkerQueueConsumerOptions,
} from "~/runEngine/concerns/workerQueueSubscriptions.server";
import { generateJWTTokenForEnvironment } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import { mintRunToken, runTokenInjectionEnabled } from "~/services/oidc/runToken.server";
import { defaultMachine } from "~/services/platform.v3.server";
import { singleton } from "~/utils/singleton";
import { resolveAttemptVariables } from "~/services/environmentEncryption/attemptVariables.server";
import { secretProxy } from "~/services/secretProxy/instance.server";
import type { SecretProxyExecutionMetadata } from "~/services/secretProxy/service.server";
import { failAttemptForRunTokenSigning } from "~/services/secretProxy/attemptFailure.server";
import { rootKeyInjectionDisabled } from "./rootKeyInjectionPolicy.server";
import {
  pinnedRunPolicy,
  runTokenScopes,
  withoutRootKey,
  type PinnedRunPolicy,
} from "./runExecutionPolicy.server";
import type { EnvironmentVariable } from "~/v3/environmentVariables/repository";
import { machinePresetFromName } from "~/v3/machinePresets.server";
import { meteringClaims } from "~/v3/utils/meteringClaims.server";
import { issueContinueRunToken, refreshRunTokenOnHeartbeat } from "./runTokenRefresh.server";
import {
  countInitialUsageAuth,
  initialUsageAuth,
  refreshUsageJwtOnHeartbeat,
} from "./usageJwtRefresh.server";
import type { WithRunEngineOptions } from "../baseService.server";
import { WithRunEngine } from "../baseService.server";

const authenticatedWorkerInstanceCache = singleton(
  "authenticatedWorkerInstanceCache",
  createAuthenticatedWorkerInstanceCache
);

// Retryable: the run requeues for a worker whose interceptor and CNI policy enforce it.
function networkPolicyUnsupported() {
  return json(
    { error: "This run's network policy needs a worker that enforces it" },
    { status: 409 }
  );
}

function secretProxyPlacementRequired() {
  return json({ error: "Run requires secret proxy placement" }, { status: 409 });
}

// Opt-in suppression of untokened worker actions on runs created after the cutoff. Only the
// no-header path ever reads a run row, and only when this is on - default off means feature-off is
// byte-for-byte today's behavior (no extra reads). Tenant scoping itself is header-driven (folded
// into the engine snapshot read) and needs no platform flag.
const workloadCreatedAtGateEnabled = env.WORKLOAD_CREATED_AT_GATE_ENABLED === "1";
const workloadTokenCutoff = env.WORKLOAD_TOKEN_CUTOFF
  ? new Date(env.WORKLOAD_TOKEN_CUTOFF)
  : undefined;

if (workloadCreatedAtGateEnabled && !workloadTokenCutoff) {
  logger.warn(
    "WORKLOAD_CREATED_AT_GATE_ENABLED is set but WORKLOAD_TOKEN_CUTOFF is missing; the created-at gate stays off until a cutoff is configured"
  );
}

type WorkloadGateAction =
  | "start"
  | "complete"
  | "continue"
  | "snapshots_since"
  | "restore_outcome"
  | "release"
  | "suspend";

const meter = getMeter("workload-auth-gate");

const workloadAuthGateCounter = meter.createCounter("workload_auth_gate_total", {
  description: "Deployment token authorization outcomes on worker actions",
});

function createAuthenticatedWorkerInstanceCache() {
  return createCache({
    authenticatedWorkerInstance: new Namespace<AuthenticatedWorkerInstance>(
      new DefaultStatefulContext(),
      {
        stores: [createLRUMemoryStore(1000)],
        fresh: 60_000 * 10, // 10 minutes
        stale: 60_000 * 11, // 11 minutes
      }
    ),
  });
}

export class WorkerGroupTokenService extends WithRunEngine {
  private readonly tokenPrefix = "tr_wgt_";
  private readonly tokenLength = 40;
  private readonly tokenChars = "1234567890abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  private readonly tokenGenerator = customAlphabet(this.tokenChars, this.tokenLength);

  async createToken() {
    const rawToken = await this.generateToken();

    const workerGroupToken = await this._prisma.workerGroupToken.create({
      data: {
        tokenHash: rawToken.hash,
      },
    });

    return {
      id: workerGroupToken.id,
      tokenHash: workerGroupToken.tokenHash,
      plaintext: rawToken.plaintext,
    };
  }

  async findWorkerGroup({ token }: { token: string }) {
    const tokenHash = await this.hashToken(token);

    const matchedToken = await this._prisma.workerGroupToken.findFirst({
      where: {
        OR: [
          { tokenHash },
          { previousTokenHash: tokenHash, previousTokenValidUntil: { gt: new Date() } },
        ],
      },
      include: { workerGroup: true, childOf: true },
    });

    const group = matchedToken?.workerGroup ?? matchedToken?.childOf;

    if (!matchedToken || !group) {
      logger.warn("[WorkerGroupTokenService] No matching worker group found");
      return null;
    }

    const tokenValidUntil =
      matchedToken.tokenHash === tokenHash
        ? undefined
        : (matchedToken.previousTokenValidUntil ?? undefined);

    const tokenKind: WorkerTokenKind = !matchedToken.workerGroup
      ? "child"
      : tokenValidUntil
        ? "previous-global"
        : "global";

    return { ...group, tokenValidUntil, tokenKind, matchedTokenId: matchedToken.id };
  }

  async createChildToken({ workerGroupId }: { workerGroupId: string }) {
    const workerGroup = await this._prisma.workerInstanceGroup.findFirst({
      where: { id: workerGroupId },
      select: { id: true },
    });

    if (!workerGroup) return;

    const rawToken = await this.generateToken();

    const workerGroupToken = await this._prisma.workerGroupToken.create({
      data: { tokenHash: rawToken.hash, workerGroupId },
    });

    return { id: workerGroupToken.id, plaintext: rawToken.plaintext };
  }

  async deleteChildToken({ workerGroupId, tokenId }: { workerGroupId: string; tokenId: string }) {
    const deleted = await this._prisma.workerGroupToken.deleteMany({
      where: { id: tokenId, workerGroupId, workerGroup: { is: null } },
    });

    return deleted.count > 0;
  }

  async rotateToken({ workerGroupId, graceMs }: { workerGroupId: string; graceMs: number }) {
    const workerGroup = await this._prisma.workerInstanceGroup.findFirst({
      where: {
        id: workerGroupId,
      },
      include: {
        token: true,
      },
    });

    if (!workerGroup) {
      logger.error("[WorkerGroupTokenService] WorkerGroup not found", { workerGroupId });
      return { outcome: "not_found" as const };
    }

    const activeGraceUntil = workerGroup.token.previousTokenValidUntil;
    if (activeGraceUntil && activeGraceUntil.getTime() > Date.now()) {
      logger.error("[WorkerGroupTokenService] Previous token still within grace", {
        workerGroupId,
        previousTokenValidUntil: activeGraceUntil,
      });
      return { outcome: "grace_active" as const, previousTokenValidUntil: activeGraceUntil };
    }

    const rawToken = await this.generateToken();
    const previousTokenValidUntil = new Date(Date.now() + graceMs);

    const updated = await this._prisma.workerGroupToken.updateMany({
      where: {
        id: workerGroup.tokenId,
        tokenHash: workerGroup.token.tokenHash,
      },
      data: {
        tokenHash: rawToken.hash,
        previousTokenHash: workerGroup.token.tokenHash,
        previousTokenValidUntil,
      },
    });

    if (updated.count === 0) {
      logger.error("[WorkerGroupTokenService] Concurrent token rotation detected", {
        workerGroupId,
      });
      return { outcome: "conflict" as const };
    }

    return {
      outcome: "rotated" as const,
      plaintext: rawToken.plaintext,
      previousTokenValidUntil,
    };
  }

  async revokePreviousToken({ workerGroupId }: { workerGroupId: string }) {
    const workerGroup = await this._prisma.workerInstanceGroup.findFirst({
      where: {
        id: workerGroupId,
      },
    });

    if (!workerGroup) {
      logger.error("[WorkerGroupTokenService] WorkerGroup not found", { workerGroupId });
      return;
    }

    const workerGroupToken = await this._prisma.workerGroupToken.update({
      where: {
        id: workerGroup.tokenId,
      },
      data: {
        previousTokenHash: null,
        previousTokenValidUntil: null,
      },
    });

    return {
      id: workerGroupToken.id,
    };
  }

  private async hashToken(token: string) {
    return createHash("sha256").update(token).digest("hex");
  }

  private async generateToken() {
    const plaintext = `${this.tokenPrefix}${this.tokenGenerator()}`;
    const hash = await this.hashToken(plaintext);

    return {
      plaintext,
      hash,
    };
  }

  async authenticate(request: Request): Promise<AuthenticatedWorkerInstance | undefined> {
    const token = request.headers.get("Authorization")?.replace("Bearer ", "").trim();

    if (!token) {
      logger.error("[WorkerGroupTokenService] Token not found in request", {
        headers: this.sanitizeHeaders(request),
      });
      return;
    }

    if (!token.startsWith(this.tokenPrefix)) {
      logger.error("[WorkerGroupTokenService] Token does not start with expected prefix", {
        prefix: this.tokenPrefix,
      });
      return;
    }

    const instanceName = request.headers.get(WORKER_HEADERS.INSTANCE_NAME);

    if (!instanceName) {
      logger.error("[WorkerGroupTokenService] Instance name not found in request", {
        headers: this.sanitizeHeaders(request),
      });
      return;
    }

    const managedWorkerSecret = request.headers.get(WORKER_HEADERS.MANAGED_SECRET);

    if (!managedWorkerSecret) {
      logger.error("[WorkerGroupTokenService] Managed secret not found in request", {
        headers: this.sanitizeHeaders(request),
      });
      return;
    }

    if (
      !matchesAnyManagedWorkerSecret(managedWorkerSecret, [
        env.MANAGED_WORKER_SECRET,
        env.MANAGED_WORKER_SECRET_PREVIOUS,
      ])
    ) {
      logger.error("[WorkerGroupTokenService] Managed secret mismatch", {
        headers: this.sanitizeHeaders(request),
      });
      return;
    }

    const cacheKey = ["worker-group-token", token, instanceName];

    const result = await authenticatedWorkerInstanceCache.authenticatedWorkerInstance.swr(
      cacheKey.join("-"),
      async () => {
        const workerGroup = await this.findWorkerGroup({ token });

        if (!workerGroup) {
          logger.warn("[WorkerGroupTokenService] Worker group not found", { instanceName });
          return;
        }

        const workerInstance = await this.getOrCreateWorkerInstance({
          workerGroup,
          instanceName,
        });

        if (!workerInstance) {
          logger.error("[WorkerGroupTokenService] Unable to get or create worker instance", {
            workerGroup,
            instanceName,
          });
          return;
        }

        logger.info("[WorkerGroupTokenService] Worker authenticated", {
          instanceName,
          workerGroupId: workerGroup.id,
          tokenKind: workerGroup.tokenKind,
          tokenId: workerGroup.matchedTokenId,
        });

        return new AuthenticatedWorkerInstance({
          prisma: this._prisma,
          engine: this._engine,
          type: workerGroup.type,
          projectId: workerGroup.projectId,
          name: workerGroup.name,
          workerGroupId: workerGroup.id,
          workerInstanceId: workerInstance.id,
          masterQueue: workerGroup.masterQueue,
          region: workerGroup.region,
          workloadType: workerGroup.workloadType,
          allowedSubscriptions: env.RUN_ENGINE_WORKER_QUEUE_SUBSCRIPTIONS[workerGroup.id] ?? [],
          mixedRuntime: env.RUN_ENGINE_MIXED_RUNTIME_WORKER_GROUPS.includes(workerGroup.id),
          tokenValidUntil: workerGroup.tokenValidUntil,
          tokenKind: workerGroup.tokenKind,
        });
      }
    );

    if (result.err) {
      logger.error("[WorkerGroupTokenService] Failed to authenticate worker instance", {
        error: result.err,
      });
      return;
    }

    if (result.val?.tokenValidUntil && result.val.tokenValidUntil.getTime() <= Date.now()) {
      await authenticatedWorkerInstanceCache.authenticatedWorkerInstance.remove(cacheKey.join("-"));
      logger.warn("[WorkerGroupTokenService] Previous worker group token has expired", {
        instanceName,
        workerGroupId: result.val.workerGroupId,
      });
      return;
    }

    return result.val;
  }

  private async getOrCreateWorkerInstance({
    workerGroup,
    instanceName,
  }: {
    workerGroup: WorkerInstanceGroup;
    instanceName: string;
  }) {
    const resourceIdentifier = instanceName;

    const workerInstance = await this._prisma.workerInstance.findFirst({
      where: {
        workerGroupId: workerGroup.id,
        resourceIdentifier,
      },
      include: {
        deployment: true,
        environment: true,
      },
    });

    if (workerInstance) {
      return workerInstance;
    }

    try {
      const newWorkerInstance = await this._prisma.workerInstance.create({
        data: {
          workerGroupId: workerGroup.id,
          name: instanceName,
          resourceIdentifier,
        },
        include: {
          // This will always be empty for shared worker instances, but required for types
          deployment: true,
          environment: true,
        },
      });

      return newWorkerInstance;
    } catch (error) {
      // Gracefully handle race conditions when connecting for the first time
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        // Unique constraint violation
        if (error.code === "P2002") {
          try {
            const existingWorkerInstance = await this._prisma.workerInstance.findFirst({
              where: {
                workerGroupId: workerGroup.id,
                resourceIdentifier,
              },
              include: {
                deployment: true,
                environment: true,
              },
            });

            return existingWorkerInstance;
          } catch (_error) {
            logger.error("[WorkerGroupTokenService] Failed to find worker instance", {
              workerGroup,
              workerInstance,
            });
            return;
          }
        }
      }
    }
  }

  private sanitizeHeaders(request: Request) {
    return sanitizeWorkerHeaders(request.headers);
  }
}

// Each process warns once per group, as an instance is built on every worker request.
const warnedRefusedGroups = new Set<string>();

const WorkerInstanceEnv = z.enum(["dev", "staging", "prod"]).default("prod");
type WorkerInstanceEnv = z.infer<typeof WorkerInstanceEnv>;

export type AuthenticatedWorkerInstanceOptions = WithRunEngineOptions<
  WorkerQueueConsumerOptions & {
    type: WorkerInstanceGroupType;
    projectId?: string | null;
    name: string;
    tokenValidUntil?: Date;
    tokenKind?: WorkerTokenKind;
  }
>;

export type WorkerTokenKind = "global" | "previous-global" | "child";

export class AuthenticatedWorkerInstance extends WithRunEngine {
  readonly type: WorkerInstanceGroupType;
  readonly projectId: string | null;
  readonly name: string;
  readonly workerGroupId: string;
  readonly workerInstanceId: string;
  readonly masterQueue: string;
  readonly tokenValidUntil?: Date;
  readonly tokenKind: WorkerTokenKind;
  private readonly queueConsumer: WorkerQueueConsumer;

  // FIXME: Required for unmanaged workers
  readonly isLatestDeployment = true;

  constructor(opts: AuthenticatedWorkerInstanceOptions) {
    super({ prisma: opts.prisma, engine: opts.engine });

    this.type = opts.type;
    this.projectId = opts.projectId ?? null;
    if (this.type === "UNMANAGED" && !this.projectId)
      throw new Error("Unmanaged worker group must belong to a project");
    this.name = opts.name;
    this.workerGroupId = opts.workerGroupId;
    this.workerInstanceId = opts.workerInstanceId;
    this.masterQueue = opts.masterQueue;
    this.tokenValidUntil = opts.tokenValidUntil;
    this.tokenKind = opts.tokenKind ?? "global";
    this.queueConsumer = createWorkerQueueConsumer(opts);

    if (refusedSubscriptions(opts).length > 0 && !warnedRefusedGroups.has(opts.workerGroupId)) {
      warnedRefusedGroups.add(opts.workerGroupId);
      logger.warn(
        "[WorkerGroupTokenService] Refusing container lanes for a MICROVM worker group that is not mixed",
        { workerGroupId: opts.workerGroupId }
      );
    }
  }

  async connect(metadata: Record<string, any>): Promise<void> {
    await this._prisma.workerInstance.update({
      where: {
        id: this.workerInstanceId,
      },
      data: {
        metadata,
      },
    });
  }

  async dequeue({
    runnerId,
    queueClass,
    subscriptions,
  }: {
    runnerId?: string;
    queueClass?: WorkerQueueClass;
    subscriptions?: WeightedWorkerQueueSubscription[];
  }): Promise<DequeuedMessage[]> {
    return await dequeueWorkerQueues({
      engine: this._engine,
      worker: this.queueConsumer,
      runnerId,
      queueClass,
      subscriptions,
    });
  }

  async heartbeatWorkerInstance() {
    await this._prisma.workerInstance.update({
      where: {
        id: this.workerInstanceId,
      },
      data: {
        lastHeartbeatAt: new Date(),
      },
    });
  }

  /**
   * The no-header fallback. When the env header is present the engine scopes the snapshot read by it
   * (nothing to do here). When it's absent, this optionally suppresses runs created after the cutoff -
   * a run that new enough should have carried a token, so a missing one is treated as out-of-scope.
   * Only runs when the gate is enabled AND a cutoff is set; that's the ONLY path that reads a run row.
   */
  private async assertCreatedAtGate({
    runId,
    environmentId,
    action,
  }: {
    runId: string;
    environmentId?: string;
    action: WorkloadGateAction;
  }): Promise<void> {
    if (environmentId) {
      // Scoping is delegated to the engine snapshot read; no run-row read here. Recorded so the
      // platform can see how much traffic is env-scoped as enforcement rolls out.
      workloadAuthGateCounter.add(1, { outcome: "env_scoped", action });
      return;
    }

    if (!workloadCreatedAtGateEnabled || !workloadTokenCutoff) {
      return;
    }

    const run = await this._engine.runStore.findRun(
      { id: runId },
      { select: { createdAt: true, environmentType: true } }
    );

    if (!run) {
      // Let the engine method surface the canonical not-found error.
      return;
    }

    const { allow, outcome } = evaluateCreatedAtGate({
      runCreatedAt: run.createdAt,
      cutoff: workloadTokenCutoff,
    });

    workloadAuthGateCounter.add(1, {
      outcome,
      action,
      env_type: run.environmentType ?? "unknown",
      run_age_bucket: runAgeBucket(run.createdAt, new Date()),
    });

    if (!allow) {
      logger.warn("[workload-auth] rejecting untokened worker action created after cutoff", {
        action,
        runId,
      });
      throw json({ error: "Run does not belong to this worker" }, { status: 403 });
    }
  }

  async findRunCreatedAt(runFriendlyId: string): Promise<Date | undefined> {
    const run = await this._engine.runStore.findRun(
      { id: fromFriendlyId(runFriendlyId) },
      { select: { createdAt: true } }
    );
    return run?.createdAt;
  }

  async heartbeatRun({
    runFriendlyId,
    snapshotFriendlyId,
    runnerId,
    environmentId,
    sandboxRunId,
    tokenEnvironmentId,
    runTokenReport,
    usageJwtReport,
  }: {
    runFriendlyId: string;
    snapshotFriendlyId: string;
    runnerId?: string;
    environmentId?: string;
    sandboxRunId?: string;
    tokenEnvironmentId?: string;
    runTokenReport?: RunTokenHeartbeatReport;
    usageJwtReport?: WorkerApiRunHeartbeatRequestBody["usageJwt"];
  }): Promise<{ runToken?: string; usageJwt?: string; usageJwtError?: "refresh_failed" }> {
    const heartbeat = await this._engine.heartbeatRun({
      runId: fromFriendlyId(runFriendlyId),
      snapshotId: fromFriendlyId(snapshotFriendlyId),
      workerId: this.workerInstanceId,
      runnerId,
      ...(tokenEnvironmentId ? { environmentId: tokenEnvironmentId } : {}),
    });

    const runToken = await refreshRunTokenOnHeartbeat({
      report: runTokenReport,
      heartbeat,
      snapshotFriendlyId,
      environmentId,
      sandboxRunId,
      findRun: (runId) =>
        this._engine.runStore.findRun(
          { id: runId },
          {
            select: {
              taskIdentifier: true,
              runtimeEnvironmentId: true,
              lockedById: true,
              annotations: true,
            },
          }
        ),
      replica: this._replica,
    });

    let usageJwt: string | undefined;
    let usageJwtError: "refresh_failed" | undefined;
    try {
      usageJwt = await refreshUsageJwtOnHeartbeat({
        report: usageJwtReport,
        runId: fromFriendlyId(runFriendlyId),
        snapshotId: fromFriendlyId(snapshotFriendlyId),
        workerId: this.workerInstanceId,
        runnerId,
        environmentId,
        projectId: this.type === "UNMANAGED" ? (this.projectId ?? undefined) : undefined,
        store: this._engine.runStore,
        resolveContext: (runId) => this._engine.resolveTaskRunContext(runId),
        sign: generateJWTTokenForEnvironment,
      });
    } catch (error) {
      usageJwtError = "refresh_failed";
      logger.warn("Billing JWT refresh rejected or failed", {
        runId: runFriendlyId,
        snapshotId: snapshotFriendlyId,
        workerId: this.workerInstanceId,
        runnerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    return { runToken, usageJwt, usageJwtError };
  }

  async startRunAttempt({
    runFriendlyId,
    snapshotFriendlyId,
    isWarmStart,
    workerCell,
    workerLane,
    runnerId,
    environmentId,
    sandboxRunId,
    supportsRunTokenRefresh,
    supportsUsageJwtRefresh,
    supportsRootKeyFreeExecution,
    supportsSecretProxy,
    startVersion,
    supportsNetworkPolicy,
  }: {
    runFriendlyId: string;
    snapshotFriendlyId: string;
    isWarmStart?: boolean;
    workerCell?: string;
    workerLane?: string;
    runnerId?: string;
    environmentId?: string;
    sandboxRunId?: string;
    supportsRunTokenRefresh?: boolean;
    supportsUsageJwtRefresh?: boolean;
    supportsRootKeyFreeExecution?: boolean;
    supportsSecretProxy?: boolean;
    startVersion?: WorkerActionTokenStartVersion;
    supportsNetworkPolicy?: boolean;
  }): Promise<
    StartRunAttemptResult & {
      envVars: Record<string, string>;
      requiresRunToken?: boolean;
      secretProxy?: SecretProxyExecutionMetadata;
    }
  > {
    const runId = fromFriendlyId(runFriendlyId);

    await this.assertCreatedAtGate({ runId, environmentId, action: "start" });

    // Resolved before the attempt exists, so an unavailable key leaves the run startable.
    const { environment, pinned, secretProxyRequired, taskVersion } =
      await this.findAttemptEnvironment(runId, environmentId, startVersion !== undefined);
    if (startVersion) {
      const lockedVersion =
        startVersion.mode === "enforce" && taskVersion === null
          ? await this.findTaskVersionOnPrimary(runId)
          : taskVersion;
      assertWorkerActionTokenStartVersion({
        startVersion,
        lockedVersion,
        worker: this,
        runFriendlyId,
      });
    }
    if (secretProxyRequired && !supportsSecretProxy) throw secretProxyPlacementRequired();
    const networkAllow = runNetworkAllow(pinned);
    if (networkAllow && (!supportsNetworkPolicy || !supportsSecretProxy))
      throw networkPolicyUnsupported();
    const requiresRunToken = rootKeyInjectionDisabled(environment);

    const runTokenSupported = supportsRunTokenRefresh === true && environmentId === environment.id;
    if (
      requiresRunToken &&
      (!runTokenSupported ||
        !supportsUsageJwtRefresh ||
        !supportsRootKeyFreeExecution ||
        !env.RUN_TOKEN_ISSUER_URL)
    ) {
      throw json(
        {
          error:
            "This deployment requires run tokens, but the runner or platform does not support root-key-free execution.",
        },
        { status: 503 }
      );
    }
    const resolved = await resolveAttemptVariables(
      environment,
      environment.parentEnvironment ?? undefined,
      { grant: pinned?.policy.envVars }
    );
    const prepared = {
      ...resolved,
      variables: requiresRunToken
        ? resolved.variables.filter(({ key }) => key !== "TRIGGER_SECRET_KEY")
        : withoutRootKey(pinned, resolved.variables),
    };
    if (pinned && !runTokenSupported) {
      throw json(
        { error: "This run's execution policy needs a worker that supports run tokens" },
        { status: 409, headers: { "x-should-retry": "false" } }
      );
    }
    // The supervisor forwards the run claim only from a verified sandbox token, so a policy run
    // starts only in the runner created for it, never in a warm or standard one.
    if (pinned && sandboxRunId !== runFriendlyId) {
      throw json(
        { error: "Runs with an execution policy start only in their own sandbox runner" },
        { status: 409, headers: { "x-should-retry": "false" } }
      );
    }
    // Policy runs have no root key to fall back to, so they always get a run token.
    const runTokenAvailable =
      runTokenSupported &&
      (requiresRunToken ||
        pinned !== undefined ||
        runTokenInjectionEnabled(environment.organization?.featureFlags));
    const proxy = prepared.proxyValues.length
      ? secretProxy(
          env.CONTROL_PLANE_DEQUEUE_READS_FROM_REPLICA === "1" ? this._replica : this._prisma
        )
      : undefined;
    const proxyHosts =
      (await proxy?.preflightRuntime(
        environment.projectId,
        environment.id,
        prepared.proxyValues,
        runTokenAvailable,
        supportsSecretProxy === true
      )) ?? [];
    const delivery = proxy ?? (networkAllow ? secretProxy(this._replica) : undefined);

    const stamped = acceptsWorkerStamp(this.type);

    const engineResult = await this._engine.startRunAttempt({
      runId,
      snapshotId: fromFriendlyId(snapshotFriendlyId),
      isWarmStart,
      workerCell: stamped ? workerCell : undefined,
      workerLane: stamped ? workerLane : undefined,
      enforceDuplicateAttemptStart:
        requiresRunToken || supportsSecretProxy === true || proxy !== undefined,
      requiresRunToken,
      workerId: this.workerInstanceId,
      runnerId,
      environmentId,
    });

    const defaultMachinePreset = machinePresetFromName(defaultMachine);

    const runToken = runTokenAvailable
      ? await this.mintRunTokenOrSkip(
          environment,
          engineResult,
          pinned,
          requiresRunToken || !!proxy || !!pinned
        )
      : undefined;

    let secretProxyMetadata: SecretProxyExecutionMetadata | undefined;
    let variables = prepared.variables;
    if (!runToken && (requiresRunToken || proxy || pinned)) {
      return failAttemptForRunTokenSigning({
        secretProxy: !!proxy || !!pinned,
        engine: this._engine,
        run: engineResult.run,
        snapshotId: engineResult.snapshot.id,
        environmentId: environment.id,
        workerId: this.workerInstanceId,
        runnerId,
      });
    }
    if (delivery && runToken) {
      const finalized = delivery.finalizeRuntime(
        prepared.proxyValues,
        proxyHosts,
        {
          runId: engineResult.execution.run.id,
          attempt: engineResult.execution.attempt.number,
          expiresAtMs: decodeJwt(runToken).exp! * 1000,
        },
        networkAllow
      );
      secretProxyMetadata = finalized.secretProxy;
      variables = [...variables, ...finalized.placeholders];
    }

    const usageAuth = this.initialUsageAuthFor({
      runId: engineResult.run.id,
      supportsUsageJwtRefresh,
      verifiedEnvironmentId: environmentId,
      environmentId: environment.id,
      hasRootKey: variables.some((variable) => variable.key === "TRIGGER_SECRET_KEY"),
    });

    const envVars = await this.getEnvVars(
      variables,
      environment,
      engineResult.run.id,
      engineResult.execution.machine ?? defaultMachinePreset,
      {
        ...meteringClaims({
          environmentType: environment.type,
          region: engineResult.run.region,
          workerQueue: engineResult.run.workerQueue,
        }),
        ...(usageAuth === "control_plane"
          ? {
              usage_auth: "control-plane-v1",
              usage_attempt: String(engineResult.execution.attempt.number),
            }
          : {}),
      },
      engineResult.run.taskEventStore ?? undefined,
      runToken
    );

    return {
      ...engineResult,
      envVars,
      ...(requiresRunToken ? { requiresRunToken } : {}),
      ...(secretProxyMetadata ? { secretProxy: secretProxyMetadata } : {}),
    };
  }

  private initialUsageAuthFor(opts: {
    runId: string;
    supportsUsageJwtRefresh?: boolean;
    verifiedEnvironmentId?: string;
    environmentId: string;
    hasRootKey: boolean;
  }) {
    const kind = initialUsageAuth(opts);
    countInitialUsageAuth(kind);

    // A run without the root key whose environment the supervisor did not verify: its credential
    // cannot be renewed by either path. This is the alert signal.
    if (kind === "legacy_unverified") {
      logger.warn("Billing JWT issued without any renewal path: unverified environment", {
        runId: opts.runId,
        environmentId: opts.environmentId,
        verifiedEnvironmentId: opts.verifiedEnvironmentId,
        workerId: this.workerInstanceId,
      });
    }

    return kind;
  }

  private async findTaskVersionOnPrimary(runId: string): Promise<string | null> {
    const run = await this._engine.runStore.findRunOnPrimary(
      { id: runId },
      { select: { taskVersion: true } }
    );
    return run?.taskVersion ?? null;
  }

  // The engine validates the header's scope before any resolved variables are returned.
  private async findAttemptEnvironment(
    runId: string,
    environmentId?: string,
    includeTaskVersion = false
  ) {
    const where = { id: runId };
    const select = {
      select: {
        runtimeEnvironmentId: true,
        annotations: true,
        ...(includeTaskVersion ? { taskVersion: true } : {}),
      },
    };
    // With a verified environment, a replica miss is lag on a just-triggered run. Legacy callers
    // without one keep the retryable 503 below.
    const run =
      (await this._engine.runStore.findRun(where, select)) ??
      (environmentId ? await this._engine.runStore.findRunOnPrimary(where, select) : null);
    if (!run) throw json({ error: "Run environment unavailable" }, { status: 503 });
    const environmentReader =
      env.CONTROL_PLANE_DEQUEUE_READS_FROM_REPLICA === "1" ? this._replica : this._prisma;

    const environment = await environmentReader.runtimeEnvironment.findFirst({
      where: {
        id: run.runtimeEnvironmentId,
        ...(this.type === "UNMANAGED" ? { projectId: this.projectId! } : {}),
      },
      include: {
        parentEnvironment: true,
        // Feeds resolveProdApiOrigin and the run-token flag; only loaded when either can apply.
        ...(env.INTERNAL_API_ORIGIN || env.RUN_TOKEN_ISSUER_URL
          ? { organization: { select: { featureFlags: true } } }
          : {}),
      },
    });
    if (!environment) throw json({ error: "Runtime environment unavailable" }, { status: 503 });
    // Check project scope first so foreign workers cannot probe run ownership via header mismatches.
    if (environmentId && run.runtimeEnvironmentId !== environmentId) {
      throw new ServiceValidationError("Task run environment not found", 404);
    }
    return {
      environment,
      pinned: pinnedRunPolicy(run.annotations),
      secretProxyRequired: requiresSecretProxy(run.annotations),
      taskVersion: "taskVersion" in run ? (run.taskVersion as string | null) : undefined,
    };
  }

  // Normal runs retain TRIGGER_SECRET_KEY; proxy and policy runs fail closed if signing fails.
  private async mintRunTokenOrSkip(
    environment: RuntimeEnvironment,
    engineResult: StartRunAttemptResult,
    pinned: PinnedRunPolicy | undefined,
    required: boolean
  ): Promise<string | undefined> {
    const { execution } = engineResult;
    try {
      return await mintRunToken({
        organizationId: environment.organizationId,
        projectId: environment.projectId,
        environmentId: environment.id,
        environmentType: environment.type,
        runFriendlyId: execution.run.id,
        attemptNumber: execution.attempt.number,
        taskIdentifier: execution.task.id,
        deploymentFriendlyId: execution.deployment?.id,
        scopes: runTokenScopes(pinned, execution.run.id),
      });
    } catch (error) {
      logger.warn(
        required
          ? "Required run token mint failed"
          : "Failed to mint run token, continuing without it",
        {
          runId: execution.run.id,
          error: error instanceof Error ? error.message : String(error),
        }
      );
      return undefined;
    }
  }

  async completeRunAttempt({
    runFriendlyId,
    snapshotFriendlyId,
    completion,
    attemptNumber,
    forceRequeue,
    runnerId,
    environmentId,
  }: {
    runFriendlyId: string;
    snapshotFriendlyId: string;
    completion: TaskRunExecutionResult;
    attemptNumber?: number;
    forceRequeue?: boolean;
    runnerId?: string;
    environmentId?: string;
  }): Promise<CompleteRunAttemptResult> {
    await this.assertCreatedAtGate({
      runId: fromFriendlyId(runFriendlyId),
      environmentId,
      action: "complete",
    });

    return await this._engine.completeRunAttempt({
      runId: fromFriendlyId(runFriendlyId),
      snapshotId: fromFriendlyId(snapshotFriendlyId),
      completion,
      attemptNumber,
      forceRequeue,
      workerId: this.workerInstanceId,
      runnerId,
      environmentId,
    });
  }

  async getLatestSnapshot({
    runFriendlyId,
    environmentId,
  }: {
    runFriendlyId: string;
    environmentId?: string;
  }) {
    // No created-at gate: the only untokened caller is an internal warm-start poll that legitimately
    // has no token, so an absent header must not reject. When a header is present the engine scopes.
    return await this._engine.getRunExecutionData({
      runId: fromFriendlyId(runFriendlyId),
      environmentId,
    });
  }

  async authorizeSuspend(runFriendlyId: string, environmentId?: string) {
    await this.assertCreatedAtGate({
      runId: fromFriendlyId(runFriendlyId),
      environmentId,
      action: "suspend",
    });
    const snapshot = await this._engine.runStore.findLatestExecutionSnapshot(
      fromFriendlyId(runFriendlyId),
      this._prisma,
      environmentId,
      undefined,
      { skipCompletedWaitpoints: true }
    );
    if (!snapshot) throw json({ error: "Run does not belong to this worker" }, { status: 403 });
    return snapshot.environmentId;
  }

  async createCheckpoint({
    runFriendlyId,
    snapshotFriendlyId,
    checkpoint,
    runnerId,
    tokenEnvironmentId,
  }: {
    runFriendlyId: string;
    snapshotFriendlyId: string;
    checkpoint: CheckpointInput;
    runnerId?: string;
    environmentId?: string;
    tokenEnvironmentId?: string;
  }) {
    return await this._engine.createCheckpoint({
      runId: fromFriendlyId(runFriendlyId),
      snapshotId: fromFriendlyId(snapshotFriendlyId),
      checkpoint,
      workerId: this.workerInstanceId,
      runnerId,
      ...(tokenEnvironmentId ? { environmentId: tokenEnvironmentId } : {}),
    });
  }

  async continueRunExecution({
    runFriendlyId,
    snapshotFriendlyId,
    runnerId,
    environmentId,
    supportsSecretProxy,
    supportsNetworkPolicy,
    sandboxRunId,
  }: {
    runFriendlyId: string;
    snapshotFriendlyId: string;
    runnerId?: string;
    environmentId?: string;
    supportsSecretProxy?: boolean;
    supportsNetworkPolicy?: boolean;
    sandboxRunId?: string;
  }) {
    const runId = fromFriendlyId(runFriendlyId);
    await this.assertCreatedAtGate({ runId, environmentId, action: "continue" });
    // A restore can land on a worker that cannot enforce the network, so check before continuing.
    // Only sandbox runs can be restricted, and start already requires their verified run claim.
    if (sandboxRunId === runFriendlyId && (!supportsNetworkPolicy || !supportsSecretProxy)) {
      const where = { id: runId };
      const select = { select: { annotations: true } };
      const run =
        (await this._engine.runStore.findRun(where, select)) ??
        (await this._engine.runStore.findRunOnPrimary(where, select));
      if (run && hasRestrictedNetwork(run.annotations)) throw networkPolicyUnsupported();
    }

    const result = await this._engine.continueRunExecution({
      runId,
      snapshotId: fromFriendlyId(snapshotFriendlyId),
      workerId: this.workerInstanceId,
      runnerId,
      environmentId,
    });
    if (!supportsSecretProxy || !environmentId) return result;
    // The run already continued, so a proxy failure must not fail the continue. Without
    // metadata the guest stays unbound and its protected requests fail closed.
    try {
      return {
        ...result,
        ...(await this.secretProxyContinuation(result, environmentId, sandboxRunId)),
      };
    } catch (error) {
      logger.warn("Secret proxy continuation unavailable", {
        runId: result.run.friendlyId,
        error: error instanceof Error ? error.message : String(error),
      });
      return result;
    }
  }

  private async secretProxyContinuation(
    result: ExecutionResult,
    environmentId: string,
    sandboxRunId?: string
  ): Promise<{ runToken?: string; secretProxy?: SecretProxyExecutionMetadata }> {
    const { environment, pinned } = await this.findAttemptEnvironment(result.run.id, environmentId);
    const networkAllow = runNetworkAllow(pinned);
    const resolved = await resolveAttemptVariables(
      environment,
      environment.parentEnvironment ?? undefined,
      { grant: pinned?.policy.envVars }
    );
    if ((!resolved.proxyValues.length && !networkAllow) || !result.run.attemptNumber) return {};
    const proxy = secretProxy(
      env.CONTROL_PLANE_DEQUEUE_READS_FROM_REPLICA === "1" ? this._replica : this._prisma
    );
    const runToken = await issueContinueRunToken({
      heartbeat: result,
      snapshotFriendlyId: result.snapshot.friendlyId,
      environmentId,
      sandboxRunId,
      findRun: (runId) =>
        this._engine.runStore.findRun(
          { id: runId },
          {
            select: {
              taskIdentifier: true,
              runtimeEnvironmentId: true,
              lockedById: true,
              annotations: true,
            },
          }
        ),
      replica: this._replica,
    });
    if (!runToken) return {};
    const hosts = await proxy.preflightRuntime(
      environment.projectId,
      environment.id,
      resolved.proxyValues,
      true,
      true
    );
    const { secretProxy: metadata } = proxy.finalizeRuntime(
      resolved.proxyValues,
      hosts,
      {
        runId: result.run.friendlyId,
        attempt: result.run.attemptNumber,
        expiresAtMs: decodeJwt(runToken).exp! * 1000,
      },
      networkAllow
    );
    return { runToken, secretProxy: metadata };
  }

  async reportRestoreOutcome({
    runFriendlyId,
    snapshotFriendlyId,
    outcome,
    reason,
    message,
    runnerId,
    environmentId,
    fallbackWorkerQueue,
  }: {
    runFriendlyId: string;
    snapshotFriendlyId: string;
    outcome: "requeue" | "fail" | "fallback";
    reason: string;
    message?: string;
    runnerId?: string;
    environmentId?: string;
    fallbackWorkerQueue?: (workerQueue: string) => string | undefined;
  }) {
    await this.assertCreatedAtGate({
      runId: fromFriendlyId(runFriendlyId),
      environmentId,
      action: "restore_outcome",
    });

    return await this._engine.reportRestoreOutcome({
      runId: fromFriendlyId(runFriendlyId),
      snapshotId: fromFriendlyId(snapshotFriendlyId),
      outcome,
      reason,
      message,
      workerId: this.workerInstanceId,
      runnerId,
      environmentId,
      fallbackWorkerQueue,
      servesWorkerQueue: (workerQueue) => workerServesQueue(this.queueConsumer, workerQueue),
    });
  }

  async releaseRun({
    runFriendlyId,
    snapshotFriendlyId,
    reason,
    runnerId,
    environmentId,
  }: {
    runFriendlyId: string;
    snapshotFriendlyId: string;
    reason: string;
    runnerId?: string;
    environmentId?: string;
  }) {
    await this.assertCreatedAtGate({
      runId: fromFriendlyId(runFriendlyId),
      environmentId,
      action: "release",
    });

    return await this._engine.releaseRun({
      runId: fromFriendlyId(runFriendlyId),
      snapshotId: fromFriendlyId(snapshotFriendlyId),
      reason,
      workerId: this.workerInstanceId,
      runnerId,
      environmentId,
      servesWorkerQueue: (workerQueue) => workerServesQueue(this.queueConsumer, workerQueue),
    });
  }

  async getSnapshotsSince({
    runFriendlyId,
    snapshotId,
    environmentId,
  }: {
    runFriendlyId: string;
    snapshotId: string;
    environmentId?: string;
  }) {
    await this.assertCreatedAtGate({
      runId: fromFriendlyId(runFriendlyId),
      environmentId,
      action: "snapshots_since",
    });

    return await this._engine.getSnapshotsSince({
      runId: fromFriendlyId(runFriendlyId),
      snapshotId: fromFriendlyId(snapshotId),
      environmentId,
    });
  }

  toJSON(): WorkerGroupTokenAuthenticationResponse {
    return {
      type: this.type,
      name: this.name,
      workerGroupId: this.workerGroupId,
      workerInstanceId: this.workerInstanceId,
      masterQueue: this.masterQueue,
    };
  }

  private async getEnvVars(
    variables: EnvironmentVariable[],
    environment: RuntimeEnvironment,
    runId: string,
    machinePreset: MachinePreset,
    metering: Record<string, string>,
    taskEventStore?: string,
    runToken?: string
  ): Promise<Record<string, string>> {
    const jwt = await generateJWTTokenForEnvironment(environment, {
      ...metering,
      run_id: runId,
      machine_preset: machinePreset.name,
    });

    variables.push(
      ...[
        { key: "TRIGGER_JWT", value: jwt },
        { key: "TRIGGER_RUN_ID", value: runId },
        { key: "TRIGGER_MACHINE_PRESET", value: machinePreset.name },
      ]
    );

    if (runToken) {
      variables.push({ key: "TRIGGER_RUN_TOKEN", value: runToken });
    }

    if (taskEventStore) {
      const resourceAttributes = JSON.stringify({
        [SemanticInternalAttributes.TASK_EVENT_STORE]: taskEventStore,
      });

      variables.push(
        ...[
          { key: "OTEL_RESOURCE_ATTRIBUTES", value: resourceAttributes },
          { key: "TRIGGER_OTEL_RESOURCE_ATTRIBUTES", value: resourceAttributes },
        ]
      );
    }

    return variables.reduce((acc: Record<string, string>, curr) => {
      acc[curr.key] = curr.value;
      return acc;
    }, {});
  }
}

export type WorkerGroupTokenAuthenticationResponse = {
  type: WorkerInstanceGroupType;
  name: string;
  workerGroupId: string;
  workerInstanceId: string;
  masterQueue: string;
};
