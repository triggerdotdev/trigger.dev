import {
  type RunEngine,
  RunDuplicateIdempotencyKeyError,
  RunOneTimeUseTokenError,
} from "@internal/run-engine";
import type { Tracer } from "@opentelemetry/api";
import { tryCatch } from "@trigger.dev/core/utils";
import {
  type RunExecutionPolicy,
  type TriggerTaskRequestBody,
  formatDurationMilliseconds,
  RunAnnotations,
  TaskRunError,
  taskRunErrorEnhancer,
  taskRunErrorToString,
  TriggerTraceContext,
} from "@trigger.dev/core/v3";
import {
  parseNaturalLanguageDurationInMs,
  parseTraceparent,
  resolveShard,
  RunId,
  serializeTraceparent,
  normalizeTtl,
} from "@trigger.dev/core/v3/isomorphic";
import {
  type PrismaClientOrTransaction,
  hasReservedPrismaJsonKey,
  reservedPrismaJsonKeyMessage,
} from "@trigger.dev/database";
import type { AuthenticatedEnvironment } from "~/services/apiAuth.server";
import { logger } from "~/services/logger.server";
import { isDelayTooFarInFuture, parseDelay } from "~/utils/delays";
import { removeNullBytesFromKey } from "~/utils/nullBytes";
import { handleMetadataPacket } from "~/utils/packets";
import { startSpan } from "~/v3/tracing.server";
import { mintFriendlyIdForKind } from "~/v3/runOpsMigration/mintAnchoredRunFriendlyId.server";
import { resolveRunMintTarget } from "~/v3/runOpsMigration/resolveRunMintTarget.server";
import { refuseMemoryDbParentNotFound } from "~/v3/runOpsMigration/memoryDbParent.server";
import {
  idempotencyStoreEnabled,
  rootResidency,
} from "~/v3/runOpsMigration/resolveRootResidency.server";
import { refuseUnsupportedMemoryDbChild } from "~/v3/runOpsMigration/memoryDbRejection.server";
import { MEMORYDB_SHARD_KEY, organizationContext } from "@internal/run-store";
import type {
  TriggerTaskServiceOptions,
  TriggerTaskServiceResult,
} from "../../v3/services/triggerTask.server";
import { clampMaxDuration } from "../../v3/utils/maxDuration";
import { clampPriorityMs } from "../../v3/utils/priority";
import {
  type IdempotencyKeyConcern,
  type ClaimedIdempotency,
} from "../concerns/idempotencyKeys.server";
import {
  environmentWorkerQueueOverride,
  workerQueueForBirth,
} from "../concerns/workerQueueAssignment.server";
import { allowsAnyCompat, resolveComputeMigration } from "../concerns/computeMigration.server";
import {
  enqueueFastPathAfterMigration,
  type EnqueueFastPathDecision,
  resolveEnqueueFastPath,
} from "../concerns/enqueueFastPath.server";
import {
  workerRegionRegistry,
  backingForQueue,
  regionForQueue,
  selfBackingWorkerGroups,
} from "~/v3/workerRegions.server";
import { globalFlagsRegistry } from "~/v3/globalFlagsRegistry.server";
import { sandboxTasksEnabled } from "~/v3/sandboxTasksFlag.server";
import { computeOnlyEnabled } from "~/v3/computeOnlyFlag.server";
import {
  publishClaim as publishMollifierClaim,
  releaseClaim as releaseMollifierClaim,
} from "~/v3/mollifier/idempotencyClaim.server";
import type {
  PayloadProcessor,
  QueueManager,
  TraceEventConcern,
  TriggerRacepoints,
  TriggerRacepointSystem,
  TriggerTaskRequest,
  TriggerTaskValidator,
} from "../types";
import { TASK_TTL_OPT_OUT } from "../types";
import { env } from "~/env.server";
import {
  evaluateGate as defaultEvaluateGate,
  type GateOutcome,
  type MollifierEvaluateGate,
} from "~/v3/mollifier/mollifierGate.server";
import {
  getMollifierBuffer as defaultGetMollifierBuffer,
  type MollifierGetBuffer,
} from "~/v3/mollifier/mollifierBuffer.server";
import { mollifyTrigger } from "~/v3/mollifier/mollifierMollify.server";
import { QueueSizeLimitExceededError, ServiceValidationError } from "~/v3/services/common.server";
import {
  checkTriggerContextDepth,
  contextCreateError,
  unstorableTextCreateError,
} from "../concerns/triggerContextDepth.server";
import { childRegionFor, inheritedRegionFor } from "../concerns/childRegion";
import { runStore } from "~/v3/runStore.server";
import type { ExternalDeploymentCache } from "~/services/externalDeploymentCache.server";
import { externalDeploymentCacheInstance } from "~/services/externalDeploymentCacheInstance.server";
import { resolveExternalDeployment } from "~/v3/services/resolveExternalDeployment.server";
import { orgFlags } from "~/v3/featureFlags.server";

class NoopTriggerRacepointSystem implements TriggerRacepointSystem {
  async waitForRacepoint(options: { racepoint: TriggerRacepoints; id: string }): Promise<void> {
    return;
  }
}

export class RunEngineTriggerTaskService {
  private readonly queueConcern: QueueManager;
  private readonly validator: TriggerTaskValidator;
  private readonly payloadProcessor: PayloadProcessor;
  private readonly idempotencyKeyConcern: IdempotencyKeyConcern;
  private readonly prisma: PrismaClientOrTransaction;
  private readonly engine: RunEngine;
  private readonly tracer: Tracer;
  private readonly traceEventConcern: TraceEventConcern;
  private readonly triggerRacepointSystem: TriggerRacepointSystem;
  private readonly metadataMaximumSize: number;
  private readonly maximumDebounceDurationMs: number | undefined;
  // Mollifier hooks are DI'd so tests can drive the call-site's mollify branch
  // deterministically (stub the gate to return mollify, inject a real or fake
  // buffer, force the global-enabled predicate to true so the call site
  // doesn't short-circuit on an unset env). In production all three default
  // to the live module-level singletons + env read.
  private readonly evaluateGate: MollifierEvaluateGate;
  private readonly getMollifierBuffer: MollifierGetBuffer;
  private readonly isMollifierGloballyEnabled: () => boolean;
  private readonly externalDeploymentCache: ExternalDeploymentCache;

  constructor(opts: {
    prisma: PrismaClientOrTransaction;
    engine: RunEngine;
    queueConcern: QueueManager;
    validator: TriggerTaskValidator;
    payloadProcessor: PayloadProcessor;
    idempotencyKeyConcern: IdempotencyKeyConcern;
    traceEventConcern: TraceEventConcern;
    tracer: Tracer;
    metadataMaximumSize: number;
    maximumDebounceDurationMs?: number;
    triggerRacepointSystem?: TriggerRacepointSystem;
    evaluateGate?: MollifierEvaluateGate;
    getMollifierBuffer?: MollifierGetBuffer;
    isMollifierGloballyEnabled?: () => boolean;
    externalDeploymentCache?: ExternalDeploymentCache;
  }) {
    this.prisma = opts.prisma;
    this.engine = opts.engine;
    this.queueConcern = opts.queueConcern;
    this.validator = opts.validator;
    this.payloadProcessor = opts.payloadProcessor;
    this.idempotencyKeyConcern = opts.idempotencyKeyConcern;
    this.tracer = opts.tracer;
    this.traceEventConcern = opts.traceEventConcern;
    this.metadataMaximumSize = opts.metadataMaximumSize;
    this.maximumDebounceDurationMs =
      opts.maximumDebounceDurationMs ?? env.RUN_ENGINE_MAXIMUM_DEBOUNCE_DURATION_MS;
    this.triggerRacepointSystem = opts.triggerRacepointSystem ?? new NoopTriggerRacepointSystem();
    this.evaluateGate = opts.evaluateGate ?? defaultEvaluateGate;
    this.getMollifierBuffer = opts.getMollifierBuffer ?? defaultGetMollifierBuffer;
    this.isMollifierGloballyEnabled =
      opts.isMollifierGloballyEnabled ?? (() => env.TRIGGER_MOLLIFIER_ENABLED === "1");
    this.externalDeploymentCache = opts.externalDeploymentCache ?? externalDeploymentCacheInstance;
  }

  /**
   * A debounced run is only pushed back while its new execution time stays inside the effective
   * ceiling, which is the trigger's own `maxDelay` or, failing that, whatever ceiling the server
   * is configured with. The room available to push is that ceiling minus `delay`, so a `delay`
   * at or above it leaves none: the debounce key does nothing and every trigger creates its own
   * run. Rejecting is better than accepting a trigger we know cannot debounce.
   *
   * With no `maxDelay` and no server ceiling there is nothing to conflict with, which is the
   * default.
   */
  #validateDebounceWindow(
    debounce: NonNullable<NonNullable<TriggerTaskRequestBody["options"]>["debounce"]>
  ) {
    const delayMs = parseNaturalLanguageDurationInMs(debounce.delay);

    if (delayMs === undefined) {
      throw new ServiceValidationError(
        `Invalid debounce delay: ${debounce.delay}. debounce.delay must be a duration, not a ` +
          `date, because it is re-applied every time the run is pushed back. Supported formats: ` +
          `{number}s, {number}m, {number}h or {number}hr, {number}d, {number}w, optionally ` +
          `combined (for example "2h30m").`
      );
    }

    if (debounce.maxDelay !== undefined) {
      const maxDelayMs = parseNaturalLanguageDurationInMs(debounce.maxDelay);

      if (maxDelayMs === undefined) {
        throw new ServiceValidationError(
          `Invalid debounce maxDelay: ${debounce.maxDelay}. ` +
            `Supported formats: {number}s, {number}m, {number}h or {number}hr, {number}d, ` +
            `{number}w, optionally combined (for example "2h30m").`
        );
      }

      if (maxDelayMs <= delayMs) {
        throw new ServiceValidationError(
          `debounce.maxDelay (${debounce.maxDelay}) must be longer than debounce.delay ` +
            `(${debounce.delay}). A debounced run is only pushed back while it stays inside ` +
            `maxDelay, so with these values every trigger would create its own run.`
        );
      }

      return;
    }

    const serverCeilingMs = this.maximumDebounceDurationMs;

    if (serverCeilingMs !== undefined && delayMs >= serverCeilingMs) {
      throw new ServiceValidationError(
        `debounce.delay (${debounce.delay}) is at or above this server's maximum debounce ` +
          `duration of ${formatDurationMilliseconds(serverCeilingMs, { style: "short" })}. A ` +
          `debounced run is only pushed back while it stays inside that window, so with this ` +
          `delay every trigger would create its own run. Either shorten the delay, or set ` +
          `debounce.maxDelay above ${debounce.delay}.`
      );
    }
  }

  // Mint a new run's friendlyId. The id-kind decides which store the run is born
  // in (cuid → legacy store, run-ops id → new store), so the whole subgraph of a run
  // must agree. Two cases:
  //
  //  - ROOT run (no parent): mint by the environment's cutover setting.
  //  - CHILD run (has a parent): inherit the parent's residency by id-shape, so a
  //    parent and child never split across stores (run-ops parent → run-ops child,
  //    cuid parent → cuid child).
  // `region` is the caller-requested region (body.options.region). The id is
  // minted before the worker queue is resolved (the idempotency concern needs
  // the friendlyId first), so the stamped region char reflects the requested
  // region — or the default char when the run targets the default region.
  private async mintRunFriendlyId(
    environment: AuthenticatedEnvironment,
    parentRunFriendlyId: string | undefined,
    region: string | undefined,
    kind: { keyed: boolean; token: boolean; delayed: boolean; debounced: boolean }
  ): Promise<string> {
    if (
      !parentRunFriendlyId &&
      (await rootResidency.allowsRootRun(orgFlags(environment.organization), kind))
    ) {
      return mintFriendlyIdForKind({ kind: "runOpsId", shardChar: MEMORYDB_SHARD_KEY });
    }
    return mintFriendlyIdForKind(
      await resolveRunMintTarget({
        environment: {
          organizationId: environment.organizationId,
          id: environment.id,
          orgFeatureFlags: orgFlags(environment.organization),
        },
        parentRunFriendlyId,
        region,
      })
    );
  }

  public async call({
    taskId,
    environment,
    body,
    options = {},
    attempt = 0,
  }: {
    taskId: string;
    environment: AuthenticatedEnvironment;
    body: TriggerTaskRequestBody;
    options?: TriggerTaskServiceOptions;
    attempt?: number;
  }): Promise<TriggerTaskServiceResult | undefined> {
    // Pre-gate idempotency-claim ownership. Set inside the span when
    // `IdempotencyKeyConcern.handleTriggerRequest` returns `claim:
    // {...}`. The try/catch below resolves it once the span finishes.
    let idempotencyClaim: ClaimedIdempotency | undefined;
    try {
      const result = await startSpan(
        this.tracer,
        "RunEngineTriggerTaskService.call()",
        async (span) => {
          span.setAttribute("taskId", taskId);
          span.setAttribute("attempt", attempt);

          // Mint the run id. A caller-supplied id (idempotent retry) wins;
          // otherwise mint by residency — inheriting the parent's store when a
          // parent is present, else the environment's setting.
          const runFriendlyId =
            options?.runFriendlyId ??
            (await this.mintRunFriendlyId(
              environment,
              body.options?.parentRunId,
              body.options?.region,
              {
                keyed: Boolean(options.idempotencyKey ?? body.options?.idempotencyKey),
                token: Boolean(options.oneTimeUseToken),
                delayed: Boolean(body.options?.delay),
                debounced: Boolean(body.options?.debounce),
              }
            ));
          if (resolveShard(runFriendlyId) === MEMORYDB_SHARD_KEY) {
            organizationContext.markBornHere();
          }
          const triggerRequest = {
            taskId,
            friendlyId: runFriendlyId,
            environment,
            body,
            options,
          } satisfies TriggerTaskRequest;

          const maxAttemptsValidation = this.validator.validateMaxAttempts({
            taskId,
            attempt,
          });

          if (!maxAttemptsValidation.ok) {
            throw maxAttemptsValidation.error;
          }

          const tagValidation = this.validator.validateTags({
            tags: body.options?.tags,
          });

          if (!tagValidation.ok) {
            throw tagValidation.error;
          }

          let planType: string | undefined;

          if (!options.skipChecks) {
            const entitlementValidation = await this.validator.validateEntitlement({
              environment,
            });

            if (!entitlementValidation.ok) {
              throw entitlementValidation.error;
            }

            planType = entitlementValidation.plan?.type;
          } else {
            // When skipChecks is enabled, planType should be passed via options
            planType = options.planType;

            if (!planType) {
              logger.warn("Plan type not set but skipChecks is enabled", {
                taskId,
                environment: {
                  id: environment.id,
                  type: environment.type,
                  projectId: environment.projectId,
                  organizationId: environment.organizationId,
                },
              });
            }
          }

          // Parse delay from either explicit delay option or debounce.delay
          const delaySource = body.options?.delay ?? body.options?.debounce?.delay;
          const [parseDelayError, delayUntil] = await tryCatch(parseDelay(delaySource));

          if (parseDelayError) {
            throw new ServiceValidationError(`Invalid delay ${delaySource}`);
          }

          if (isDelayTooFarInFuture(body.options?.delay, delayUntil)) {
            throw new ServiceValidationError("Delay is too far in the future", 400);
          }

          // Validate debounce options
          if (body.options?.debounce) {
            if (!delayUntil) {
              throw new ServiceValidationError(
                `Debounce requires a valid delay duration. Provided: ${body.options.debounce.delay}`
              );
            }

            // Always validate debounce.delay separately since it's used for rescheduling
            // This catches the case where options.delay is valid but debounce.delay is invalid
            const [debounceDelayError, debounceDelayUntil] = await tryCatch(
              parseDelay(body.options.debounce.delay)
            );

            if (debounceDelayError || !debounceDelayUntil) {
              throw new ServiceValidationError(
                `Invalid debounce delay: ${body.options.debounce.delay}. ` +
                  `Supported formats: {number}s, {number}m, {number}h or {number}hr, {number}d, ` +
                  `{number}w, optionally combined (for example "2h30m").`
              );
            }

            this.#validateDebounceWindow(body.options.debounce);
          }

          const parentRun = body.options?.parentRunId
            ? await runStore.findRun(
                {
                  id: RunId.fromFriendlyId(body.options.parentRunId),
                  runtimeEnvironmentId: environment.id,
                },
                this.prisma
              )
            : undefined;

          if (body.options?.parentRunId && !parentRun) {
            refuseMemoryDbParentNotFound(body.options.parentRunId);
          }

          const parentRunValidation = this.validator.validateParentRun({
            taskId,
            parentRun: parentRun ?? undefined,
            resumeParentOnCompletion: body.options?.resumeParentOnCompletion,
          });

          if (!parentRunValidation.ok) {
            throw parentRunValidation.error;
          }

          if (parentRun) {
            refuseUnsupportedMemoryDbChild({
              parentRun,
              keyed: Boolean(options.idempotencyKey ?? body.options?.idempotencyKey),
              token: Boolean(options.oneTimeUseToken),
              delayed: Boolean(body.options?.delay),
              debounced: Boolean(body.options?.debounce),
              isIdempotencyFlagOn: () =>
                idempotencyStoreEnabled(orgFlags(environment.organization)),
            });
          }

          const idempotencyKeyConcernResult = await this.idempotencyKeyConcern.handleTriggerRequest(
            triggerRequest,
            parentRun?.taskEventStore
          );

          if (idempotencyKeyConcernResult.isCached) {
            return idempotencyKeyConcernResult;
          }

          const {
            idempotencyKey,
            idempotencyKeyExpiresAt,
            claim: claimResult,
          } = idempotencyKeyConcernResult;

          // If we own an idempotency claim, the trigger pipeline below MUST
          // resolve it — publish on success so waiters see our runId,
          // release on error so the next claimant can retry. Stored in an
          // outer scope so the try/catch at the bottom of `callV2` can act
          // on whichever return path or throw the pipeline takes.
          idempotencyClaim = claimResult;

          // After the idempotency lookup, so a cached run is still returned. Batch items were checked
          // by the batch service before the batch was created. A debounced trigger can resolve to a
          // pending run, which succeeds today; it is never buffered, so the database check below
          // still answers 400 when its context is too deep to save.
          if (!options.batchId && !body.options?.debounce) {
            checkTriggerContextDepth(body.context, {
              environmentId: environment.id,
              organizationId: environment.organizationId,
              taskId,
            });
          }

          // A debounced trigger can resolve to an existing run, so the engine checks it on create.
          if (!body.options?.debounce && hasReservedPrismaJsonKey(body.context)) {
            throw new ServiceValidationError(reservedPrismaJsonKeyMessage("context"), 400);
          }

          if (idempotencyKey) {
            await this.triggerRacepointSystem.waitForRacepoint({
              racepoint: "idempotencyKey",
              id: idempotencyKey,
            });
          }

          const explicitlyLockedToBackgroundWorker = body.options?.lockToVersion
            ? await this.prisma.backgroundWorker.findFirst({
                where: {
                  projectId: environment.projectId,
                  runtimeEnvironmentId: environment.id,
                  version: body.options?.lockToVersion,
                },
                select: {
                  id: true,
                  version: true,
                  sdkVersion: true,
                  cliVersion: true,
                },
              })
            : undefined;

          const externalDeploymentId = body.options?.lockToVersion
            ? undefined
            : body.options?.externalDeploymentId;

          const externalDeploymentResolution =
            externalDeploymentId && environment.type !== "DEVELOPMENT"
              ? await resolveExternalDeployment({
                  prisma: this.prisma,
                  environmentId: environment.id,
                  externalDeploymentId,
                  cache: this.externalDeploymentCache,
                })
              : undefined;

          const lockedToBackgroundWorker =
            explicitlyLockedToBackgroundWorker ??
            (externalDeploymentResolution?.outcome === "deployed"
              ? {
                  id: externalDeploymentResolution.worker.workerId,
                  version: externalDeploymentResolution.worker.version,
                  sdkVersion: externalDeploymentResolution.worker.sdkVersion,
                  cliVersion: externalDeploymentResolution.worker.cliVersion,
                }
              : undefined);

          const parkedOnExternalDeploymentId =
            externalDeploymentResolution?.outcome === "park" ? externalDeploymentId : undefined;

          const {
            queueName,
            lockedQueueId,
            taskTtl,
            taskKind,
            gates,
            templateKey,
            executionPolicy,
          } = await this.queueConcern.resolveQueueProperties(
            triggerRequest,
            lockedToBackgroundWorker ?? undefined
          );

          // Resolve TTL with precedence: per-trigger > task-level > dev default
          let ttl: string | undefined;
          // `ttl: 0` opts this trigger out of the task and config TTL, and so does a zero
          // duration string such as `"0s"`. The engine then skips its default TTL too, so
          // only the maximum applies.
          let skipDefaultTtl = false;

          if (body.options?.ttl !== undefined) {
            ttl = normalizeTtl(body.options.ttl);
            skipDefaultTtl = ttl === undefined;
          } else if (taskTtl === TASK_TTL_OPT_OUT) {
            // The task set `ttl: 0` (only stored outside dev), so only the maximum applies.
            skipDefaultTtl = true;
          } else if (taskTtl && normalizeTtl(taskTtl) === undefined) {
            // A zero duration string such as `"0s"` stored by older versions. Outside dev it
            // opts out like `ttl: 0`; in dev, zero TTLs use the 10m dev default (matching
            // newly registered dev tasks, which store null), so route it there.
            if (environment.type === "DEVELOPMENT") {
              ttl = "10m";
            } else {
              skipDefaultTtl = true;
            }
          } else {
            ttl = taskTtl ?? (environment.type === "DEVELOPMENT" ? "10m" : undefined);
          }

          if (!options.skipChecks) {
            const queueSizeGuard = await this.queueConcern.validateQueueLimits(
              environment,
              queueName
            );

            if (!queueSizeGuard.ok) {
              throw new QueueSizeLimitExceededError(
                `Cannot trigger ${taskId} as the queue size limit for this environment has been reached. The maximum size is ${queueSizeGuard.maximumSize}`,
                queueSizeGuard.maximumSize ?? 0,
                undefined,
                "warn"
              );
            }
          }

          const metadataPacket = body.options?.metadata
            ? handleMetadataPacket(
                body.options?.metadata,
                body.options?.metadataType ?? "application/json",
                this.metadataMaximumSize
              )
            : undefined;

          const tags = (
            body.options?.tags
              ? typeof body.options.tags === "string"
                ? [body.options.tags]
                : body.options.tags
              : []
          ).filter((tag) => tag.trim().length > 0);

          const depth = parentRun ? parentRun.depth + 1 : 0;

          // A child that names no region inherits its parent's hidden microVM region (when its
          // deployment has a compute template), through the same access check as an explicit one.
          // If that check now fails, the child runs in the default region rather than failing the
          // trigger.
          const parentAnnotations = RunAnnotations.safeParse(parentRun?.annotations).data;
          let requestedRegion =
            body.options?.region ?? inheritedRegionFor(parentAnnotations?.childRegion, templateKey);
          let workerQueueResult: Awaited<ReturnType<QueueManager["getWorkerQueue"]>>;
          try {
            workerQueueResult = await this.queueConcern.getWorkerQueue(
              environment,
              requestedRegion
            );
          } catch (error) {
            if (
              body.options?.region ||
              !requestedRegion ||
              !(error instanceof ServiceValidationError)
            ) {
              throw error;
            }
            logger.warn("Inherited region refused, using the default region", {
              environmentId: environment.id,
              parentRunId: body.options?.parentRunId,
              region: requestedRegion,
              reason: error.message,
            });
            requestedRegion = undefined;
            workerQueueResult = await this.queueConcern.getWorkerQueue(environment, undefined);
          }
          const baseWorkerQueue = workerQueueResult?.masterQueue;

          // Rewrite the region to its compute backing for migration-enrolled orgs,
          // from the in-memory snapshots (no DB query). A cold read (registry not yet
          // loaded) returns undefined/[] and the resolver falls back to not-migrated.
          const workerGroups = workerRegionRegistry.current() ?? [];
          const region = baseWorkerQueue
            ? regionForQueue(baseWorkerQueue, workerGroups)
            : undefined;
          const backing = baseWorkerQueue
            ? backingForQueue(
                baseWorkerQueue,
                workerGroups,
                selfBackingWorkerGroups(
                  env.RUN_ENGINE_MIXED_RUNTIME_WORKER_GROUPS,
                  env.TRIGGER_WORKER_QUEUE_V2_ENABLED === "1"
                )
              )
            : undefined;
          const orgFeatureFlags = orgFlags(environment.organization) as Record<
            string,
            unknown
          > | null;
          const workerGroupEnableFastPath = workerQueueResult?.enableFastPath ?? false;
          const globalFlags = globalFlagsRegistry.current();
          const fastPathDecision: EnqueueFastPathDecision =
            environment.type === "DEVELOPMENT"
              ? { enabled: workerGroupEnableFastPath, source: "workerGroup" }
              : resolveEnqueueFastPath({
                  workerGroupEnabled: workerGroupEnableFastPath,
                  masterQueue: baseWorkerQueue,
                  runId: runFriendlyId,
                  orgFeatureFlags,
                  flags: globalFlags,
                });
          const environmentOverride = environmentWorkerQueueOverride({
            orgFeatureFlags,
            environmentId: environment.id,
            environmentType: environment.type,
          });
          // Deployed runs of a compute-only org or a secret proxy project run only on microVMs, like
          // sandboxes, whatever the env or org worker queue overrides say. Only microVM cells
          // provide the secret proxy.
          const computeOnly =
            environment.type !== "DEVELOPMENT" && computeOnlyEnabled(orgFeatureFlags);
          const secretProxyRequired =
            environment.type !== "DEVELOPMENT" && environment.project.secretProxyEnabled;
          const pinnedToCompute = !!executionPolicy || computeOnly || secretProxyRequired;
          const migrated = resolveComputeMigration({
            baseWorkerQueue,
            baseEnableFastPath: fastPathDecision.enabled,
            region,
            backing,
            planType,
            orgId: environment.organization.id,
            orgFeatureFlags,
            flags: globalFlagsRegistry.current(),
            envType: environment.type,
            // Sandboxes only run on microVMs, whatever the org's migration state.
            environmentCompat: pinnedToCompute ? "compute" : environmentOverride.compat,
            templateKey,
          });

          const fastPath =
            environment.type === "DEVELOPMENT"
              ? fastPathDecision
              : enqueueFastPathAfterMigration(fastPathDecision, migrated, {
                  runId: runFriendlyId,
                  flags: globalFlags,
                });
          span.setAttribute("enqueueFastPath.eligible", fastPath.enabled);
          span.setAttribute("enqueueFastPath.source", fastPath.source);
          // The master queue whose policy decided: the backing group's for a run moved to compute.
          const fastPathMasterQueue =
            fastPath.source === "computeBacking" ? migrated.workerQueue : baseWorkerQueue;
          if (fastPathMasterQueue) {
            span.setAttribute("enqueueFastPath.masterQueue", fastPathMasterQueue);
          }

          if (executionPolicy && !sandboxTasksEnabled(orgFeatureFlags)) {
            throw new ServiceValidationError(
              `Task "${taskId}" is a sandbox, but sandbox tasks are not enabled for this organization.`
            );
          }

          const onMicrovmGroup =
            baseWorkerQueue !== undefined &&
            workerGroups.find((group) => group.masterQueue === baseWorkerQueue)?.workloadType ===
              "MICROVM";
          if (
            pinnedToCompute &&
            environment.type !== "DEVELOPMENT" &&
            !migrated.compute &&
            !(onMicrovmGroup && templateKey)
          ) {
            if (executionPolicy) {
              throw new ServiceValidationError(
                `Task "${taskId}" is a sandbox and needs microVM compute, which is not available ${
                  templateKey ? "in this region" : "for this deployment (no compute template)"
                }.`
              );
            }
            // The reason stays in the log: the caller only learns what to do next.
            logger.warn("Trigger refused: compute-only run has nowhere to start", {
              organizationId: environment.organizationId,
              environmentId: environment.id,
              taskId,
              reason: templateKey ? "no_compute_in_region" : "no_template",
            });
            throw new ServiceValidationError(
              "This task can't run on its current version. Deploy again and trigger the new version, or contact support if it keeps failing."
            );
          }

          const triggerSource = options.triggerSource ?? "api";
          const triggerAction = options.triggerAction ?? "trigger";
          const childRegion = childRegionFor(requestedRegion, baseWorkerQueue, workerGroups);
          const annotations = {
            triggerSource,
            triggerAction,
            rootTriggerSource: parentAnnotations?.rootTriggerSource ?? triggerSource,
            rootScheduleId: parentAnnotations?.rootScheduleId || options.scheduleId || undefined,
            ...(childRegion && { childRegion }),
            taskKind: taskKind ?? "STANDARD",
            externalDeploymentId,
            webhookDeliveryId: options.webhookDeliveryId,
            webhookEndpointId: options.webhookEndpointId,
            ...(options.sessionInSeq !== undefined ? { sessionInSeq: options.sessionInSeq } : {}),
            ...(options.sessionInFirstSeq !== undefined
              ? { sessionInFirstSeq: options.sessionInFirstSeq }
              : {}),
            ...(secretProxyRequired && { secretProxyRequired: true as const }),
            ...(executionPolicy
              ? { executionMode: "SANDBOX" as const, executionPolicy, sessionId: options.sessionId }
              : {}),
            ...(computeOnly && { computeOnly: true as const }),
            ...(options.bufferAnnotation ? { buffer: options.bufferAnnotation } : {}),
          };

          const workerQueue =
            migrated.workerQueue !== undefined
              ? workerQueueForBirth({
                  workerQueue: migrated.workerQueue,
                  region: migrated.region,
                  envType: environment.type,
                  orgFeatureFlags,
                  v2Enabled: env.TRIGGER_WORKER_QUEUE_V2_ENABLED === "1",
                  splitEnabled: env.TRIGGER_WORKER_QUEUE_SCHEDULED_SPLIT_ENABLED === "1",
                  environmentOverride: pinnedToCompute
                    ? { ...environmentOverride, compat: "compute" }
                    : environmentOverride,
                  workerGroups,
                  rootTriggerSource: annotations.rootTriggerSource,
                  templateFallback: migrated.templateFallback,
                  compute: migrated.compute,
                  anyCompatAllowed: allowsAnyCompat({
                    planType,
                    orgId: environment.organization.id,
                    orgFeatureFlags,
                    flags: globalFlagsRegistry.current(),
                    templateKey,
                  }),
                })
              : migrated.workerQueue;

          try {
            return await this.traceEventConcern.traceRun(
              triggerRequest,
              parentRun?.taskEventStore,
              async (event, store) => {
                event.setAttribute("queueName", queueName);
                span.setAttribute("queueName", queueName);
                event.setAttribute("runId", runFriendlyId);
                span.setAttribute("runId", runFriendlyId);

                // Short-circuit when mollifier is globally off (the default
                // for every deployment that hasn't opted in). Avoids the
                // GateInputs allocation, the deps spread inside `evaluateGate`,
                // and the `mollifier.decisions{outcome=pass_through}` OTel
                // increment on every trigger — `triggerTask` is the
                // highest-throughput code path in the system. The check goes
                // through a DI'd predicate so unit tests that inject a custom
                // `evaluateGate` can also override the gate-on check (the
                // default reads `env.TRIGGER_MOLLIFIER_ENABLED`, which is "0"
                // in CI where no .env file is present).
                //
                // Batch items bypass the mollifier gate entirely.
                //
                // The mollify path returns a stripped run-shape `{ id,
                // friendlyId, spanId }` with no PG row written. Batch
                // tracking relies on `BatchTaskRunItem`, a join row whose
                // `taskRunId` column has a NOT NULL FK to `TaskRun.id` —
                // creating that join at trigger-time (in
                // `batchTriggerV3.server.ts:871`) fails with FK violation
                // for any mollified item, and skipping it at trigger-time
                // would silently drop the batch↔run link forever because
                // the drainer's materialise path doesn't (yet) create
                // `BatchTaskRunItem`. Either side alone is wrong:
                //   - skip at trigger-time only → batch progress
                //     under-reports forever, `batchTriggerAndWait` parent
                //     stays parked
                //   - mollify at trigger-time only → FK violation, 500
                //
                // The proper end state is a drainer-side
                // `BatchTaskRunItem` create-on-materialise (the snapshot
                // already carries `batch: { id, index }` so the drainer
                // has the info). That belongs in the drainer / replay PR,
                // not here. Until that lands, batch triggers pass-through
                // — they lose the burst-protection benefit, but the path
                // works end-to-end.
                const skipMollifierForBatch = !!options.batchId;
                const mollifierOutcome: GateOutcome | null =
                  this.isMollifierGloballyEnabled() && !skipMollifierForBatch
                    ? await this.evaluateGate({
                        envId: environment.id,
                        orgId: environment.organizationId,
                        taskId,
                        orgFeatureFlags:
                          (orgFlags(environment.organization) as Record<string, unknown> | null) ??
                          null,
                        options: {
                          debounce: body.options?.debounce,
                          oneTimeUseToken: options.oneTimeUseToken,
                          parentTaskRunId: body.options?.parentRunId,
                          resumeParentOnCompletion: body.options?.resumeParentOnCompletion,
                        },
                      })
                    : null;

                // When the gate says mollify, write the engine.trigger input
                // snapshot into the Redis buffer and return a synthesised
                // TriggerTaskServiceResult. The customer never waits on
                // Postgres; the drainer materialises the run later by replaying
                // engine.trigger against the snapshot. The run span has already
                // been opened by traceRun above (PARTIAL event in ClickHouse),
                // so its traceId/spanId live in the snapshot and the drainer's
                // `mollifier.drained` span parents on the same trace — buffered
                // runs become visible in the dashboard's trace view immediately,
                // not only after the drainer fires.
                if (mollifierOutcome?.action === "mollify") {
                  const mollifierBuffer = this.getMollifierBuffer();
                  if (mollifierBuffer && !body.options?.debounce) {
                    event.setAttribute("mollifier.reason", mollifierOutcome.decision.reason);
                    event.setAttribute("mollifier.count", String(mollifierOutcome.decision.count));
                    event.setAttribute(
                      "mollifier.threshold",
                      String(mollifierOutcome.decision.threshold)
                    );
                    event.setAttribute("taskRunId", runFriendlyId);

                    const payloadPacket = await this.payloadProcessor.process(triggerRequest);

                    const engineTriggerInput = this.#buildEngineTriggerInput({
                      runFriendlyId,
                      environment,
                      idempotencyKey,
                      idempotencyKeyExpiresAt,
                      body,
                      options,
                      queueName,
                      lockedQueueId,
                      gates,
                      workerQueue,
                      region: migrated.region,
                      enableFastPath: fastPath.enabled,
                      lockedToBackgroundWorker: lockedToBackgroundWorker ?? undefined,
                      delayUntil,
                      ttl,
                      skipDefaultTtl,
                      metadataPacket,
                      tags,
                      depth,
                      parentRun: parentRun ?? undefined,
                      annotations,
                      parkedOnExternalDeploymentId,
                      planType,
                      taskId,
                      payloadPacket,
                      traceContext: this.#propagateExternalTraceContext(
                        event.traceContext,
                        parentRun?.traceContext,
                        event.traceparent?.spanId
                      ),
                      traceId: event.traceId,
                      spanId: event.spanId,
                      parentSpanId:
                        options.parentAsLinkType === "replay"
                          ? undefined
                          : event.traceparent?.spanId,
                      taskEventStore: store,
                    });

                    const result = await mollifyTrigger({
                      runFriendlyId,
                      environmentId: environment.id,
                      organizationId: environment.organizationId,
                      engineTriggerInput,
                      decision: mollifierOutcome.decision,
                      buffer: mollifierBuffer,
                      // Idempotency-key triple wires the buffer's SETNX into
                      // the trigger-time dedup symmetric with PG.
                      idempotencyKey,
                      taskIdentifier: taskId,
                    });

                    logger.debug("mollifier.buffered", {
                      runId: runFriendlyId,
                      envId: environment.id,
                      orgId: environment.organizationId,
                      taskId,
                      reason: mollifierOutcome.decision.reason,
                    });

                    // Synthetic result is structurally narrower than the full
                    // TaskRun; the route handler only reads
                    // `result.run.friendlyId`. traceRun flushes the PARTIAL
                    // run-span event to ClickHouse on callback return.
                    // `isMollified` flags the route to skip the request-
                    // idempotency cache write — see the field's contract on
                    // `TriggerTaskServiceResult`.
                    return {
                      ...(result as unknown as TriggerTaskServiceResult),
                      isMollified: true,
                    };
                  }
                  if (!mollifierBuffer) {
                    logger.warn(
                      "mollifier gate said mollify but buffer is null — falling through to pass-through"
                    );
                  }
                }

                const payloadPacket = await this.payloadProcessor.process(triggerRequest);

                const baseEngineInput = this.#buildEngineTriggerInput({
                  runFriendlyId,
                  environment,
                  idempotencyKey,
                  idempotencyKeyExpiresAt,
                  body,
                  options,
                  queueName,
                  lockedQueueId,
                  gates,
                  workerQueue,
                  region: migrated.region,
                  enableFastPath: fastPath.enabled,
                  lockedToBackgroundWorker: lockedToBackgroundWorker ?? undefined,
                  delayUntil,
                  ttl,
                  skipDefaultTtl,
                  metadataPacket,
                  tags,
                  depth,
                  parentRun: parentRun ?? undefined,
                  annotations,
                  parkedOnExternalDeploymentId,
                  planType,
                  taskId,
                  payloadPacket,
                  traceContext: this.#propagateExternalTraceContext(
                    event.traceContext,
                    parentRun?.traceContext,
                    event.traceparent?.spanId
                  ),
                  traceId: event.traceId,
                  spanId: event.spanId,
                  parentSpanId:
                    options.parentAsLinkType === "replay" ? undefined : event.traceparent?.spanId,
                  taskEventStore: store,
                });

                const taskRun = await this.engine
                  .trigger(
                    {
                      ...baseEngineInput,
                      // onDebounced is a closure over webapp state (triggerRequest +
                      // traceEventConcern) and can't be serialised into the mollifier
                      // snapshot. The pass-through path attaches it here; the drainer
                      // path replays without it. The debounce and triggerAndWait gate
                      // bypasses ensure neither reaches the mollify branch.
                      onDebounced:
                        body.options?.debounce && body.options?.resumeParentOnCompletion
                          ? async ({ existingRun, waitpoint, debounceKey, blockRun }) => {
                              return await this.traceEventConcern.traceDebouncedRun(
                                triggerRequest,
                                parentRun?.taskEventStore,
                                {
                                  existingRun,
                                  debounceKey,
                                  incomplete: waitpoint.status === "PENDING",
                                  isError: waitpoint.outputIsError,
                                },
                                async (spanEvent) => {
                                  const spanId =
                                    options?.parentAsLinkType === "replay"
                                      ? spanEvent.spanId
                                      : spanEvent.traceparent?.spanId
                                        ? `${spanEvent.traceparent.spanId}:${spanEvent.spanId}`
                                        : spanEvent.spanId;
                                  if (blockRun) await blockRun(spanId);
                                  return spanId;
                                }
                              );
                            }
                          : undefined,
                    },
                    this.prisma
                  )
                  .catch((error) => {
                    // `context` is the only caller JSON the engine writes to a Json column as is.
                    // Only blame it when it can be the cause.
                    throw (
                      contextCreateError(error, body.context) ??
                      unstorableTextCreateError(error, body.context) ??
                      error
                    );
                  });

                // If the returned run has a different friendlyId, it was debounced.
                // For triggerAndWait: stop the outer span since a replacement debounced span was created via onDebounced.
                // For regular trigger: let the span complete normally - no replacement span needed since the
                // original run already has its span from when it was first created.
                if (
                  taskRun.friendlyId !== runFriendlyId &&
                  body.options?.debounce &&
                  body.options?.resumeParentOnCompletion
                ) {
                  event.stop();
                }

                const error = taskRun.error ? TaskRunError.parse(taskRun.error) : undefined;

                if (error) {
                  event.failWithError(error);
                }

                const result = { run: taskRun, error, isCached: false };

                if (result?.error) {
                  throw new ServiceValidationError(
                    taskRunErrorToString(taskRunErrorEnhancer(result.error))
                  );
                }

                return result;
              }
            );
          } catch (error) {
            if (error instanceof RunDuplicateIdempotencyKeyError) {
              //retry calling this function, because this time it will return the idempotent run
              return await this.call({
                taskId,
                environment,
                body,
                options: { ...options, runFriendlyId },
                attempt: attempt + 1,
              });
            }

            if (error instanceof RunOneTimeUseTokenError) {
              throw new ServiceValidationError(
                `Cannot trigger ${taskId} with a one-time use token as it has already been used.`
              );
            }

            throw error;
          }
        }
      );
      // Pipeline returned successfully — publish the claim if we held
      // one. Waiters polling for our key resolve to this runId.
      if (idempotencyClaim && result?.run?.friendlyId) {
        const published = await publishMollifierClaim({
          envId: idempotencyClaim.envId,
          taskIdentifier: idempotencyClaim.taskIdentifier,
          idempotencyKey: idempotencyClaim.idempotencyKey,
          token: idempotencyClaim.token,
          runId: result.run.friendlyId,
          ttlSeconds: env.TRIGGER_MOLLIFIER_CLAIM_TTL_SECONDS,
        });
        if (!published) {
          // Our claim expired mid-pipeline and another claimant took it, so this publish no-op'd: a
          // different run is now canonical for this key while we return ours (a cross-DB dup under the
          // split). Rare now the claim TTL is floored (C1); surfaced for monitoring pending auto-
          // convergence (re-resolve the current winner + cancel this orphan).
          logger.warn("mollifier claim publish no-op'd; winner lost the claim mid-pipeline", {
            envId: idempotencyClaim.envId,
            taskIdentifier: idempotencyClaim.taskIdentifier,
            runId: result.run.friendlyId,
          });
        }
      }
      return result;
    } catch (err) {
      // Pipeline threw — release the claim so the next claimant can
      // retry. Re-throw so the caller sees the original error.
      if (idempotencyClaim) {
        await releaseMollifierClaim(idempotencyClaim);
      }
      throw err;
    }
  }

  // Build the engine.trigger() input object from the values gathered during
  // this.call(). Extracted so the mollify path can construct the
  // same input shape without re-entering the trace-run span. The pass-through
  // path spreads this result and attaches `onDebounced` inline; the mollify
  // path serialises it into the buffer for drainer replay.
  #buildEngineTriggerInput(args: {
    runFriendlyId: string;
    environment: AuthenticatedEnvironment;
    idempotencyKey?: string;
    idempotencyKeyExpiresAt?: Date;
    body: TriggerTaskRequest["body"];
    options: TriggerTaskServiceOptions;
    queueName: string;
    lockedQueueId?: string;
    gates?: Array<{ queue: string; concurrencyKey?: string }>;
    workerQueue?: string;
    region?: string;
    enableFastPath: boolean;
    lockedToBackgroundWorker?: {
      id: string;
      version: string;
      sdkVersion: string;
      cliVersion: string;
    };
    delayUntil?: Date;
    ttl?: string;
    skipDefaultTtl?: boolean;
    metadataPacket?: { data?: string; dataType: string };
    tags: string[];
    depth: number;
    parentRun?: {
      id: string;
      rootTaskRunId?: string | null;
      queueTimestamp?: Date | null;
      taskEventStore?: string;
    };
    annotations: {
      triggerSource: string;
      triggerAction: string;
      rootTriggerSource: string;
      rootScheduleId?: string | undefined;
      externalDeploymentId?: string | undefined;
      executionMode?: "SANDBOX";
      computeOnly?: true;
      secretProxyRequired?: true;
      executionPolicy?: RunExecutionPolicy;
      sessionId?: string;
      sessionInSeq?: number;
      sessionInFirstSeq?: number;
    };
    parkedOnExternalDeploymentId?: string;
    planType?: string;
    taskId: string;
    payloadPacket: { data?: string; dataType: string };
    traceContext: TriggerTraceContext;
    traceId: string;
    spanId: string;
    parentSpanId: string | undefined;
    taskEventStore: string;
  }) {
    return {
      friendlyId: args.runFriendlyId,
      environment: args.environment,
      idempotencyKey: args.idempotencyKey,
      idempotencyKeyExpiresAt: args.idempotencyKey ? args.idempotencyKeyExpiresAt : undefined,
      idempotencyKeyOptions: removeNullBytesFromKey(args.body.options?.idempotencyKeyOptions),
      taskIdentifier: args.taskId,
      payload: args.payloadPacket.data ?? "",
      payloadType: args.payloadPacket.dataType,
      context: args.body.context,
      traceContext: args.traceContext,
      traceId: args.traceId,
      spanId: args.spanId,
      parentSpanId: args.parentSpanId,
      replayedFromTaskRunFriendlyId: args.options.replayedFromTaskRunFriendlyId,
      lockedToVersionId: args.lockedToBackgroundWorker?.id,
      taskVersion: args.lockedToBackgroundWorker?.version,
      sdkVersion: args.lockedToBackgroundWorker?.sdkVersion,
      cliVersion: args.lockedToBackgroundWorker?.cliVersion,
      // Schema-level coercion now lands `body.options.concurrencyKey` as
      // `string` on the API path, but the BatchQueue worker rebuilds
      // body.options from Redis-stored items (Record<string, unknown>),
      // which can still carry the pre-fix shape from in-flight batches.
      concurrencyKey: runConcurrencyKey(args.body.options?.concurrencyKey),
      queue: args.queueName,
      lockedQueueId: args.lockedQueueId,
      gates: args.gates,
      workerQueue: args.workerQueue,
      region: args.region,
      enableFastPath: args.enableFastPath,
      isTest: args.body.options?.test ?? false,
      delayUntil: args.delayUntil,
      queuedAt: args.delayUntil ? undefined : new Date(),
      maxAttempts: args.body.options?.maxAttempts,
      taskEventStore: args.taskEventStore,
      ttl: args.ttl,
      skipDefaultTtl: args.skipDefaultTtl,
      tags: args.tags,
      oneTimeUseToken: args.options.oneTimeUseToken,
      parentTaskRunId: args.parentRun?.id,
      rootTaskRunId: args.parentRun?.rootTaskRunId ?? args.parentRun?.id,
      batch: args.options?.batchId
        ? { id: args.options.batchId, index: args.options.batchIndex ?? 0 }
        : undefined,
      resumeParentOnCompletion: args.body.options?.resumeParentOnCompletion,
      depth: args.depth,
      metadata: args.metadataPacket?.data,
      metadataType: args.metadataPacket?.dataType,
      seedMetadata: args.metadataPacket?.data,
      seedMetadataType: args.metadataPacket?.dataType,
      maxDurationInSeconds: args.body.options?.maxDuration
        ? clampMaxDuration(args.body.options.maxDuration)
        : undefined,
      machine: args.body.options?.machine,
      priorityMs: args.body.options?.priority
        ? clampPriorityMs(args.body.options.priority)
        : undefined,
      queueTimestamp:
        args.options.queueTimestamp ??
        (args.parentRun && args.body.options?.resumeParentOnCompletion
          ? (args.parentRun.queueTimestamp ?? undefined)
          : undefined),
      scheduleId: args.options.scheduleId,
      scheduleInstanceId: args.options.scheduleInstanceId,
      createdAt: args.options.overrideCreatedAt,
      bulkActionId: args.body.options?.bulkActionId,
      planType: args.planType,
      realtimeStreamsVersion: args.options.realtimeStreamsVersion,
      streamBasinName: args.environment.organization.streamBasinName,
      debounce: removeNullBytesFromKey(args.body.options?.debounce),
      annotations: args.annotations,
      parkedOnExternalDeploymentId: args.parkedOnExternalDeploymentId,
    };
  }

  #propagateExternalTraceContext(
    traceContext: Record<string, unknown>,
    parentRunTraceContext: unknown,
    parentSpanId: string | undefined
  ): TriggerTraceContext {
    if (!parentRunTraceContext) {
      return traceContext;
    }

    const parsedParentRunTraceContext = TriggerTraceContext.safeParse(parentRunTraceContext);

    if (!parsedParentRunTraceContext.success) {
      return traceContext;
    }

    const { external } = parsedParentRunTraceContext.data;

    if (!external) {
      return traceContext;
    }

    if (!external.traceparent) {
      return traceContext;
    }

    const parsedTraceparent = parseTraceparent(external.traceparent);

    if (!parsedTraceparent) {
      return traceContext;
    }

    const newExternalTraceparent = serializeTraceparent(
      parsedTraceparent.traceId,
      parentSpanId ?? parsedTraceparent.spanId,
      parsedTraceparent.traceFlags
    );

    return {
      ...traceContext,
      external: {
        ...external,
        traceparent: newExternalTraceparent,
      },
    };
  }
}

/**
 * The run's own key: the `default` of an object concurrencyKey, else the value as a
 * string (batch items rebuilt from stored options can still carry a number).
 */
function runConcurrencyKey(
  concurrencyKey: string | number | Record<string, string> | undefined
): string | undefined {
  if (typeof concurrencyKey === "object" && concurrencyKey !== null) {
    return concurrencyKey.default;
  }
  return typeof concurrencyKey === "number" ? String(concurrencyKey) : concurrencyKey;
}
