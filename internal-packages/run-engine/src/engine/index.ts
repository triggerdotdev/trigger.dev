import type { ManualWaitpointCatalogListInput } from "./waitpointCoordinator/manualWaitpointCatalog.js";
import { classifyWaitpointCoordinator } from "./waitpointCoordinator/routing.js";
import { batchPositionOwner } from "./waitpointCoordinator/storeWaitpointCoordinator.js";
import { createWaitpointResultRunStore } from "./systems/waitpointResultRunStore.js";
import { type Redis, createRedisClient } from "@internal/redis";
import {
  type Meter,
  type Tracer,
  type Counter,
  getMeter,
  startSpan,
  trace,
} from "@internal/tracing";
import { Logger } from "@trigger.dev/core/logger";
import { tryCatch } from "@trigger.dev/core/utils";
import {
  type CheckpointInput,
  type CompleteRunAttemptResult,
  type ContinueRunExecutionResult,
  type CreateCheckpointResult,
  type DequeuedMessage,
  type ExecutionResult,
  type RunExecutionData,
  type TaskRunContext,
  type TaskRunExecutionResult,
  type TaskRunInternalError,
  formatDurationMilliseconds,
  WorkerStampAnnotations,
} from "@trigger.dev/core/v3";
import type { TaskRunError } from "@trigger.dev/core/v3/schemas";
import { formatWorkerQueue, WORKER_QUEUE_VERSION } from "@trigger.dev/core/v3/workers";
import {
  generateInternalId,
  parseNaturalLanguageDurationInMs,
  parseWaitpointId,
  RunId,
  mintWaitpointIdFor,
  resolveShard,
  type ShardKey,
} from "@trigger.dev/core/v3/isomorphic";
import {
  type PrismaClient,
  type PrismaClientOrTransaction,
  type PrismaReplicaClient,
  type RuntimeEnvironmentType,
  type TaskRun,
  type TaskRunExecutionSnapshot,
  type Waitpoint,
  Prisma,
  boundedIn,
  hasReservedPrismaJsonKey,
  reservedPrismaJsonKeyMessage,
} from "@trigger.dev/database";
import { Worker } from "@trigger.dev/redis-worker";
import { assertNever } from "assert-never";
import { EventEmitter } from "node:events";
import { setInterval, setTimeout } from "node:timers/promises";
import { BatchQueue } from "../batch-queue/index.js";
import type {
  BatchItem,
  InitializeBatchOptions,
  ProcessBatchItemCallback,
  BatchCompletionCallback,
} from "../batch-queue/types.js";
import { FairQueueSelectionStrategy } from "../run-queue/fairQueueSelectionStrategy.js";
import { type ConcurrencySweep, RunQueue } from "../run-queue/index.js";
import { RunQueueFullKeyProducer } from "../run-queue/keyProducer.js";
import type { OutputPayload, WorkerQueueSelection } from "../run-queue/types.js";
import type { AuthenticatedEnvironment, MinimalAuthenticatedEnvironment } from "../shared/index.js";
import { BillingCache } from "./billingCache.js";
import { QUEUED_SNAPSHOT_DESCRIPTION, QUEUED_SNAPSHOT_STATUS } from "./consts.js";
import {
  ExecutionSnapshotNotFoundError,
  NotImplementedError,
  refusePostgresWaitpointOnMemoryDbAnchor,
  RunDuplicateIdempotencyKeyError,
  RunOneTimeUseTokenError,
  ServiceValidationError,
  WaitpointCompletionNotCommittedError,
} from "./errors.js";
import type { EventBus, EventBusEvents } from "./eventBus.js";
import { RunLocker } from "./locking.js";
import {
  refusalExplainsStall,
  RETURNED_WHILE_RESUMING_ERROR,
  StaleCompletionNotes,
} from "./staleCompletions.js";
import { getFinalRunStatuses, isFinalRunStatus } from "./statuses.js";
import { legacyToV2WorkerQueues } from "./workerQueueRouting.js";
import { BatchSystem } from "./systems/batchSystem.js";
import { CheckpointSystem } from "./systems/checkpointSystem.js";
import { DebounceSystem } from "./systems/debounceSystem.js";
import { DelayedRunSystem } from "./systems/delayedRunSystem.js";
import { DequeueSystem } from "./systems/dequeueSystem.js";
import { EnqueueSystem } from "./systems/enqueueSystem.js";
import {
  executionDataFromFinishedRun,
  executionDataFromSnapshot,
  ExecutionSnapshotSystem,
  getExecutionSnapshotsSince,
  getLatestExecutionSnapshot,
  getLatestExecutionSnapshotOrFinishedRun,
  isExpiredSnapshotOfFinishedRun,
  isLatestSnapshotNotFound,
} from "./systems/executionSnapshotSystem.js";
import {
  PARKED_ON_EXTERNAL_DEPLOYMENT_STATUS_REASON,
  PendingVersionSystem,
} from "./systems/pendingVersionSystem.js";
import { RaceSimulationSystem } from "./systems/raceSimulationSystem.js";
import { type CancelRunResult, RunAttemptSystem } from "./systems/runAttemptSystem.js";
import { NoopPendingVersionRunIdLookup } from "./services/pendingVersionLookup.js";
import type { SystemResources } from "./systems/systems.js";
import {
  type RunStore,
  type SnapshotRoute,
  MEMORYDB_SHARD_KEY,
  PENDING_UNIT_IN_PROGRESS_REASON,
  hasRedisPrimaryBirth,
  isPendingUnitInProgress,
  PostgresRunStore,
  SnapshotReadUnavailableError,
  SnapshotStateExpiredError,
  snapshotRouteFromSnapshot,
  toWireRoute,
} from "@internal/run-store";
import {
  type ControlPlaneResolver,
  type OrgFlags,
  PassthroughControlPlaneResolver,
  storedOrgFlags,
} from "./controlPlaneResolver.js";
import { TtlSystem } from "./systems/ttlSystem.js";
import { WaitpointSystem } from "./systems/waitpointSystem.js";
import type { AssociatedWaitpointPlan } from "./waitpointCoordinator/types.js";
import type {
  EngineStartRunAttemptResult,
  EngineWorker,
  HeartbeatTimeouts,
  ReleaseRunResult,
  ReportableQueue,
  RestoreOutcome,
  RestoreOutcomeResult,
  RunEngineOptions,
  TriggerParams,
  WorkerQueueDequeueOptions,
} from "./types.js";
import { createTtlWorkerCatalog } from "./ttlWorkerCatalog.js";
import { WaitpointFanoutWorker } from "./waitpointCoordinator/fanoutWorker.js";
import { workerCatalog } from "./workerCatalog.js";
import pMap from "p-map";
import {
  createShutdownGate,
  engineShutdownPhases,
  executeShutdownPhases,
  type RunEngineShutdownFailure,
} from "./shutdown.js";

/** The fanout delivery attempt that reports a still-uncommitted completion as an error, once. */
export const WAITPOINT_FANOUT_REPORT_ATTEMPT = 5;

export class RunEngine {
  private runLockRedis: Redis;
  private runLock: RunLocker;
  private worker: EngineWorker;
  private ttlWorker: Worker<ReturnType<typeof createTtlWorkerCatalog>>;
  private logger: Logger;
  private tracer: Tracer;
  private meter: Meter;
  private snapshotsSinceReplicaMissCounter: Counter;
  private pendingExecutingStallsCounter: Counter;
  private strandedCheckDeferredCounter: Counter;
  private strandedRunsReclaimedCounter: Counter;
  /** The stranded-check budget of the latest concurrency sweep. */
  #strandedCheckSweep: { sequence: number; budget: Promise<StrandedCheckBudget> } = {
    sequence: 0,
    budget: Promise.resolve(newStrandedCheckBudget(0, new Map())),
  };
  private snapshotsSinceReplicaRetryDelay: { minMs: number; maxMs: number };
  private heartbeatTimeouts: HeartbeatTimeouts;
  private staleCompletionNotes: StaleCompletionNotes;
  private repairSnapshotTimeoutMs: number;
  private batchQueue: BatchQueue;
  private batchQueueConsumersEnabled: boolean;
  private workerQueueObserverAbortController?: AbortController;
  // One shutdown, shared by every `quit()` caller.
  private quitGate?: (options?: { rejectOnFailure?: boolean }) => Promise<void>;

  prisma: PrismaClient;
  readOnlyPrisma: PrismaReplicaClient;
  runStore: RunStore;
  // Every system reads `runStore` from this object live, so `setRunStore` reaches all of them.
  #resources!: SystemResources;
  controlPlaneResolver: ControlPlaneResolver;
  runQueue: RunQueue;
  eventBus: EventBus = new EventEmitter<EventBusEvents>();
  executionSnapshotSystem: ExecutionSnapshotSystem;
  runAttemptSystem: RunAttemptSystem;
  dequeueSystem: DequeueSystem;
  waitpointSystem: WaitpointSystem;
  batchSystem: BatchSystem;
  enqueueSystem: EnqueueSystem;
  checkpointSystem: CheckpointSystem;
  delayedRunSystem: DelayedRunSystem;
  debounceSystem: DebounceSystem;
  ttlSystem: TtlSystem;
  pendingVersionSystem: PendingVersionSystem;
  raceSimulationSystem: RaceSimulationSystem = new RaceSimulationSystem();

  private readonly billingCache: BillingCache;
  private readonly orgFlags: OrgFlags;

  constructor(private readonly options: RunEngineOptions) {
    this.logger = options.logger ?? new Logger("RunEngine", this.options.logLevel ?? "info");
    this.orgFlags = options.orgFlags ?? storedOrgFlags;
    this.prisma = options.prisma;
    this.readOnlyPrisma = options.readOnlyPrisma ?? this.prisma;
    this.runStore =
      options.store ??
      new PostgresRunStore({
        prisma: this.prisma,
        readOnlyPrisma: this.readOnlyPrisma,
      });
    if (options.waitpointStore && options.waitpointStoreEnabled) {
      this.runStore = createWaitpointResultRunStore(this.runStore, {
        store: options.waitpointStore,
        primaryReadClient: this.prisma,
        isEnabled: options.waitpointStoreEnabled,
      });
    }
    this.controlPlaneResolver =
      options.controlPlaneResolver ??
      new PassthroughControlPlaneResolver({
        prisma: this.prisma,
        orgFlags: this.orgFlags,
      });
    this.runLockRedis = createRedisClient(
      {
        ...options.runLock.redis,
        keyPrefix: `${options.runLock.redis.keyPrefix}runlock:`,
      },
      {
        onError: (error) => {
          this.logger.error(`RunLock redis client error:`, {
            error,
            keyPrefix: options.runLock.redis.keyPrefix,
          });
        },
      }
    );
    this.runLock = new RunLocker({
      redis: this.runLockRedis,
      logger: this.logger,
      tracer: trace.getTracer("RunLocker"),
      meter: options.meter,
      duration: options.runLock.duration ?? 5000,
      automaticExtensionThreshold: options.runLock.automaticExtensionThreshold ?? 1000,
      retryConfig: {
        maxAttempts: 10,
        baseDelay: 100,
        maxDelay: 3000,
        backoffMultiplier: 1.8,
        jitterFactor: 0.15,
        maxTotalWaitTime: 15000,
        ...options.runLock.retryConfig,
      },
    });

    const keys = new RunQueueFullKeyProducer();

    const queueSelectionStrategyOptions = {
      keys,
      redis: { ...options.queue.redis, keyPrefix: `${options.queue.redis.keyPrefix}runqueue:` },
      defaultEnvConcurrencyLimit: options.queue?.defaultEnvConcurrency ?? 10,
      ...options.queue?.queueSelectionStrategyOptions,
    };

    this.logger.log("RunEngine FairQueueSelectionStrategy queueSelectionStrategyOptions", {
      options: queueSelectionStrategyOptions,
    });

    this.runQueue = new RunQueue({
      name: "rq",
      tracer: trace.getTracer("rq"),
      keys,
      queueSelectionStrategy: new FairQueueSelectionStrategy(queueSelectionStrategyOptions),
      defaultEnvConcurrency: options.queue?.defaultEnvConcurrency ?? 10,
      defaultEnvConcurrencyBurstFactor: options.queue?.defaultEnvConcurrencyBurstFactor,
      totalConcurrencyEnabled: options.queue?.totalConcurrencyEnabled,
      gatesEnabled: options.queue?.gatesEnabled,
      concurrencyKeyLimitsEnabled: options.queue?.concurrencyKeyLimitsEnabled,
      reconcile: options.queue?.reconcile,
      gateSkipAhead: options.queue?.gateSkipAhead,
      logger: new Logger("RunQueue", options.queue?.logLevel ?? "info"),
      redis: { ...options.queue.redis, keyPrefix: `${options.queue.redis.keyPrefix}runqueue:` },
      retryOptions: options.queue?.retryOptions,
      workerOptions: {
        disabled: options.worker.disabled,
        concurrency: options.worker,
        pollIntervalMs: options.worker.pollIntervalMs,
        immediatePollIntervalMs: options.worker.immediatePollIntervalMs,
        shutdownTimeoutMs: options.worker.shutdownTimeoutMs,
      },
      concurrencySweeper: {
        scanSchedule: options.queue?.concurrencySweeper?.scanSchedule,
        processMarkedSchedule: options.queue?.concurrencySweeper?.processMarkedSchedule,
        scanJitterInMs: options.queue?.concurrencySweeper?.scanJitterInMs,
        processMarkedJitterInMs: options.queue?.concurrencySweeper?.processMarkedJitterInMs,
        scanCount: options.queue?.concurrencySweeper?.scanCount,
        callback: this.#concurrencySweeperCallback.bind(this),
        onSweepComplete: this.#onConcurrencySweepComplete.bind(this),
      },
      shardCount: options.queue?.shardCount,
      queueMetrics: options.queue?.queueMetrics,
      masterQueueConsumersDisabled: options.queue?.masterQueueConsumersDisabled,
      masterQueueConsumersIntervalMs: options.queue?.masterQueueConsumersIntervalMs,
      masterQueueConsumersIntervalFallbackMs: options.queue?.masterQueueConsumersIntervalFallbackMs,
      masterQueueCooloffPeriodMs: options.queue?.masterQueueCooloffPeriodMs,
      masterQueueCooloffCountThreshold: options.queue?.masterQueueCooloffCountThreshold,
      masterQueueCooloffOverrides: options.queue?.masterQueueCooloffOverrides,
      ckMaxRunsPerKey: options.queue?.ckMaxRunsPerKey,
      masterQueueConsumerDequeueCount: options.queue?.masterQueueConsumerDequeueCount,
      processWorkerQueueDebounceMs: options.queue?.processWorkerQueueDebounceMs,
      scriptMetricsEnabled: options.queue?.scriptMetricsEnabled,
      dequeueBlockingTimeoutSeconds: options.queue?.dequeueBlockingTimeoutSeconds,
      blockingPopPoolEnabled: options.queue?.blockingPopPoolEnabled,
      blockingPopPoolMaxIdle: options.queue?.blockingPopPoolMaxIdle,
      blockingPopDeadlineEnabled: options.queue?.blockingPopDeadlineEnabled,
      meter: options.meter,
      ttlSystem: options.queue?.ttlSystem?.disabled
        ? undefined
        : {
            shardCount: options.queue?.ttlSystem?.shardCount,
            pollIntervalMs: options.queue?.ttlSystem?.pollIntervalMs,
            batchSize: options.queue?.ttlSystem?.batchSize,
            consumersDisabled: options.queue?.ttlSystem?.consumersDisabled,
            workerQueueSuffix: "ttl-worker:{queue:ttl-expiration:}queue",
            workerItemsSuffix: "ttl-worker:{queue:ttl-expiration:}items",
            visibilityTimeoutMs: options.queue?.ttlSystem?.visibilityTimeoutMs ?? 30_000,
          },
    });

    this.worker = new Worker({
      name: "run-engine-worker",
      redisOptions: {
        ...options.worker.redis,
        keyPrefix: `${options.worker.redis.keyPrefix}worker:`,
      },
      catalog: {
        ...workerCatalog,
      },
      concurrency: options.worker,
      pollIntervalMs: options.worker.pollIntervalMs,
      immediatePollIntervalMs: options.worker.immediatePollIntervalMs,
      shutdownTimeoutMs: options.worker.shutdownTimeoutMs,
      logger: new Logger("RunEngineWorker", options.logLevel ?? "info"),
      jobs: {
        retireManualWaitpointCatalog: async ({ id, payload, deduplicationKey }) => {
          if (!(await this.waitpointSystem.isWaitpointStoreEnabled(payload.organizationId))) return;
          return this.waitpointSystem.withWaitpointCompletionLock(payload.waitpointId, async () => {
            if (!(await this.waitpointSystem.isWaitpointStoreEnabled(payload.organizationId)))
              return;
            const next = await this.waitpointSystem.retireManualCatalog(payload);
            if (next !== undefined)
              await this.worker.enqueue({
                id: `retireManualWaitpointCatalog:${payload.waitpointId}`,
                job: "retireManualWaitpointCatalog",
                payload,
                availableAt: new Date(next),
              });
            else if (id) await this.worker.queue.ack(id, deduplicationKey);
          });
        },
        deliverWaitpointFanout: async ({ id, payload, deduplicationKey, attempt }) => {
          if (!(await this.waitpointSystem.isWaitpointStoreEnabled(payload.organizationId))) return;
          const parsed = parseWaitpointId(payload.waitpointId);
          const completionLockedSource =
            parsed.format === "b32hexW" &&
            (parsed.type === "DATETIME" || parsed.type === "MANUAL" || parsed.type === "BATCH");
          const deliver = async () => {
            if (!options.waitpointFanoutStore)
              throw new Error("Waitpoint fanout store is not wired");
            const completion = await options.waitpointFanoutStore.describeWaitpoint(
              payload.waitpointId
            );
            // Published DATETIME identities are never recreated after expiry: new mints allocate a
            // fresh id. Missing RUN identities can still be waiting for publication and must retry.
            const expiredSource = completion.outcome === "missing" && completionLockedSource;
            if (
              !expiredSource &&
              (completion.outcome !== "exists" || completion.status !== "COMPLETED")
            ) {
              // Delivery often runs before its completion commits, so retries log at warn. See the
              // report below for the one attempt logged as an error.
              throw new WaitpointCompletionNotCommittedError(true);
            }
            this.waitpointFanout ??= new WaitpointFanoutWorker({
              coordinator: options.waitpointFanoutStore,
              meter: this.meter,
              // Durable delivery jobs use the existing engine-worker backlog/age/DLQ gauges.
              // Reader collection must never scan waitpoint Redis after org rollback.
              observeBacklog: false,
              enabled: false,
              maxPagesPerVisit: 1,
              onResumable: async ({ runId, organizationId }) => {
                if (
                  !organizationId ||
                  !(await this.waitpointSystem.isWaitpointStoreEnabled(organizationId))
                )
                  return;
                await this.worker.enqueue({
                  id: `continueRunIfUnblocked:${runId}`,
                  job: "continueRunIfUnblocked",
                  payload: { runId, organizationId },
                  availableAt: new Date(),
                });
              },
              onCachedSpanComplete: async (ctx) => {
                this.eventBus.emit("cachedRunCompleted", {
                  time: new Date(),
                  span: { id: ctx.spanId, createdAt: new Date(ctx.spanCreatedAt) },
                  blockedRunId: ctx.blockedRunId,
                  hasError: ctx.hasError,
                  cachedRunId: ctx.cachedRunId,
                });
              },
            });
            if (parsed.format === "b32hexW" && parsed.type === "MANUAL")
              await this.waitpointSystem.prearmManualCatalogRetirement(
                payload.waitpointId,
                payload.organizationId
              );
            const result = await this.waitpointFanout.visit(
              payload.waitpointId,
              payload.organizationId
            );
            if (result.outcome === "more") {
              // Enqueue replaces the job with a new deduplication identity. The current
              // worker's fenced ack cannot delete this durable next page; no failure attempt
              // or backoff is consumed for successful bounded progress.
              await this.worker.enqueue({
                id: `deliverWaitpointFanout:${payload.waitpointId}`,
                job: "deliverWaitpointFanout",
                payload,
                availableAt: new Date(),
              });
              return;
            }
            if (!["drained", "absent", "done"].includes(result.outcome)) {
              throw new Error(`Waitpoint fanout not converged: ${result.outcome}`);
            }
            // Ack while the producer lock is still held. Otherwise a queued completion could
            // reuse this enqueueOnce job after cleanup but before the worker's outer ack.
            // The outer fenced ack cannot remove a replacement published after lock release.
            if (completionLockedSource && id) await this.worker.queue.ack(id, deduplicationKey);
          };
          try {
            return await (completionLockedSource
              ? this.waitpointSystem.withWaitpointCompletionLock(payload.waitpointId, async () => {
                  // Admission may have waited behind a producer while the org was disabled.
                  if (!(await this.waitpointSystem.isWaitpointStoreEnabled(payload.organizationId)))
                    return;
                  return deliver();
                })
              : deliver());
          } catch (error) {
            // Attempt WAITPOINT_FANOUT_REPORT_ATTEMPT (about 30-60 seconds of backoff) reports a stuck
            // delivery as an error once. Unmark it only after the completion lock is released, so the
            // worker logs it and RunLocker does not log it a second time.
            if (
              error instanceof WaitpointCompletionNotCommittedError &&
              (attempt ?? 0) === WAITPOINT_FANOUT_REPORT_ATTEMPT
            )
              throw new WaitpointCompletionNotCommittedError(false);
            throw error;
          }
        },
        recoverRunWaitpoint: async ({ payload }) => {
          if (!(await this.waitpointSystem.isWaitpointStoreEnabled(payload.organizationId))) return;
          // A child committing after retirement stays unpublished, so stop before child publication.
          if ((await this.waitpointSystem.recoverRunWaitpoint(payload)) === "retired") return;
          await this.runLock.lock("recoverChildPublish", [payload.runId], async () => {
            const run = await this.runStore.findRunOnPrimary({ id: payload.runId });
            if (!run) return;
            // Publish a child born for this parent only if something waits on it. Contribution
            // evidence is gone after finalization, so read the exact edge (or a shared child's
            // watchers). A lazily associated run was published by its own trigger: left alone.
            if (
              run.parentTaskRunId === payload.parentRunId &&
              run.resumeParentOnCompletion &&
              (run.status === "PENDING" ||
                run.status === "DELAYED" ||
                run.status === "PENDING_VERSION") &&
              !(await this.waitpointSystem.isChildAwaited(
                payload.parentRunId,
                payload.waitpointId,
                payload.batch?.index
              ))
            ) {
              // A failed retirement must retry: an unqueued PENDING child blocks batch completion.
              if (
                !(await this.#retireUnblockedChild(
                  run,
                  payload.organizationId,
                  "no parent edge",
                  true
                ))
              )
                throw new Error(`Failed to retire unawaited child ${run.id}`);
              return;
            }
            if (run.status === "PENDING_VERSION" && payload.parkedOnExternalDeploymentId) {
              await this.pendingVersionSystem.scheduleExternalDeploymentParkDeadline({
                runId: run.id,
                externalDeploymentId: payload.parkedOnExternalDeploymentId,
                ttl: run.ttl,
                delayUntil: run.delayUntil,
              });
              return;
            }
            if (run.status !== "PENDING" && run.status !== "DELAYED") return;
            const snapshot = await getLatestExecutionSnapshot(
              this.prisma,
              run.id,
              this.runStore,
              undefined,
              payload.organizationId,
              { skipCompletedWaitpoints: true }
            );
            if (run.delayUntil && run.status === "DELAYED") {
              await this.delayedRunSystem.scheduleDelayedRunEnqueuing({
                runId: run.id,
                delayUntil: run.delayUntil,
              });
              return;
            }
            if (snapshot.executionStatus !== "QUEUED") return;
            if (
              await this.runQueue.messageExists({
                orgId: payload.organizationId,
                environmentId: run.runtimeEnvironmentId,
                messageId: run.id,
              })
            )
              return;
            const env = await this.controlPlaneResolver.resolveAuthenticatedEnv(
              run.runtimeEnvironmentId
            );
            if (!env) throw new Error(`Child environment unavailable: ${run.runtimeEnvironmentId}`);
            if (run.ttl && env.type === "DEVELOPMENT") {
              await this.ttlSystem.scheduleExpireRun({ runId: run.id, ttl: run.ttl });
            }
            await this.enqueueSystem.publishRun({
              run,
              env,
              snapshotRoute: snapshotRouteFromSnapshot(snapshot),
              includeTtl: true,
              anchorEligibilityAtQueuePosition: true,
            });
          });
        },
        recoverWaitpointBlock: async ({ payload }) => {
          await this.waitpointSystem.recoverWaitpointBlock(payload);
        },
        recoverBatchWaitpoint: async ({ payload }) => {
          await this.waitpointSystem.recoverBatchWaitpoint(payload);
        },
        recoverDateTimeWaitpoint: async ({ payload }) => {
          await this.waitpointSystem.recoverDateTimeWaitpoint(payload);
        },
        finishWaitpoint: async ({ payload }) => {
          if (
            this.waitpointSystem.isStoreRoutingWired &&
            (await this.waitpointSystem.isStoreRoutingEnabled(payload.organizationId))
          ) {
            const parsed = parseWaitpointId(payload.waitpointId);
            await this.waitpointSystem.completeWaitpoint({
              id: payload.waitpointId,
              organizationId: payload.organizationId,
              ...(parsed.format !== "legacy" && parsed.type === "DATETIME"
                ? { onlyIfPending: true }
                : {}),
              output: payload.error ? { value: payload.error, isError: true } : undefined,
            });
            return;
          }
          await this.waitpointSystem.completeWaitpoint({
            id: payload.waitpointId,
            organizationId: payload.organizationId,
            output: payload.error
              ? {
                  value: payload.error,
                  isError: true,
                }
              : undefined,
          });
        },
        heartbeatSnapshot: async ({ payload }) => {
          await this.#handleStalledSnapshot(payload);
        },
        repairSnapshot: async ({ payload }) => {
          await this.#handleRepairSnapshot(payload);
        },
        expireRun: async ({ payload }) => {
          await this.ttlSystem.expireRun({ runId: payload.runId });
        },
        cancelRun: async ({ payload }) => {
          await this.runAttemptSystem.cancelRun({
            runId: payload.runId,
            completedAt: payload.completedAt,
            reason: payload.reason,
          });
        },
        queueRunsPendingVersion: async ({ payload }) => {
          await this.pendingVersionSystem.enqueueRunsForBackgroundWorker(
            payload.backgroundWorkerId,
            payload.attempt,
            undefined,
            payload
          );
        },
        expireParkedExternalDeploymentRun: async ({ payload }) => {
          await this.pendingVersionSystem.expireParkedExternalDeploymentRun({
            runId: payload.runId,
            externalDeploymentId: payload.externalDeploymentId,
          });
        },
        tryCompleteBatch: async ({ payload }) => {
          await this.batchSystem.performCompleteBatch(payload);
        },
        expireBatch: async ({ payload }) => {
          await this.batchSystem.expireBatch(payload);
        },
        continueRunIfUnblocked: async ({ payload }) => {
          await this.waitpointSystem.continueRunIfUnblocked({
            runId: payload.runId,
            organizationId: payload.organizationId,
          });
        },
        ensureRunFinalized: async ({ payload }) => {
          await this.runAttemptSystem.ensureRunFinalized({
            runId: payload.runId,
            deferCount: payload.deferCount,
          });
        },
        ensureWaitpointCompleted: async ({ payload }) => {
          await this.waitpointSystem.ensureWaitpointCompleted({
            waitpointId: payload.waitpointId,
            output: payload.output,
            organizationId: payload.organizationId,
          });
        },
        ensureBlockersCleanedUp: async ({ payload }) => {
          await this.waitpointSystem.ensureBlockersCleanedUp({
            runId: payload.runId,
            organizationId: payload.organizationId,
            blockId: payload.blockId,
            transitionId: payload.transitionId,
          });
        },
        ensureAbsorptionCompensated: async ({ payload }) => {
          await this.waitpointSystem.ensureAbsorptionCompensated({
            runId: payload.runId,
            blockId: payload.blockId,
            absorptionId: payload.absorptionId,
            organizationId: payload.organizationId,
          });
        },
        enqueueDelayedRun: async ({ payload }) => {
          await this.delayedRunSystem.enqueueDelayedRun({ runId: payload.runId });
        },
      },
    });

    if (!options.worker.disabled) {
      console.log("✅ Starting run engine worker");

      this.worker.start();
    }

    this.tracer = options.tracer;
    this.meter = options.meter ?? getMeter("run-engine");

    this.snapshotsSinceReplicaMissCounter = this.meter.createCounter(
      "run_engine.snapshots_since.replica_miss",
      {
        description:
          "getSnapshotsSince reads where the since snapshot was not yet on the read replica, recovered via a replica retry or served from the primary",
      }
    );

    this.pendingExecutingStallsCounter = this.meter.createCounter(
      "run_engine.pending_executing.stalls",
      {
        description:
          "PENDING_EXECUTING snapshots whose heartbeat deadline passed before the run started, by whether the run was requeued or dropped",
        unit: "runs",
      }
    );

    this.strandedCheckDeferredCounter = this.meter.createCounter(
      "run_engine.stranded_check.deferred",
      {
        description:
          "Stranded-run candidates left for a later sweep because the sweep's check budget was spent",
        unit: "runs",
      }
    );

    this.strandedRunsReclaimedCounter = this.meter.createCounter(
      "run_engine.stranded_runs.reclaimed",
      {
        description:
          "Runs the concurrency sweeper found stranded off their queues while holding a slot, by result: requeued, failed because the dequeue budget was spent, expired when past the run's TTL, too_old when stranded longer than the maximum age, or message_missing when the message was gone before the requeue",
        unit: "runs",
      }
    );

    // maxMs <= 0 means "skip the replica retry".
    const retryDelay = options.readReplicaSnapshotsSinceRetryDelay ?? { minMs: 50, maxMs: 200 };
    const retryMinMs = Math.max(0, retryDelay.minMs);
    this.snapshotsSinceReplicaRetryDelay = {
      minMs: retryDelay.maxMs > 0 ? Math.min(retryMinMs, retryDelay.maxMs) : retryMinMs,
      maxMs: retryDelay.maxMs,
    };

    const defaultHeartbeatTimeouts: HeartbeatTimeouts = {
      PENDING_EXECUTING: 60_000,
      PENDING_CANCEL: 60_000,
      EXECUTING: 60_000,
      EXECUTING_WITH_WAITPOINTS: 60_000,
      SUSPENDED: 60_000 * 10,
    };
    this.heartbeatTimeouts = {
      ...defaultHeartbeatTimeouts,
      ...(options.heartbeatTimeoutsMs ?? {}),
    };

    // Shares the lock client: one small key per refused completion, read only when a run stalls.
    this.staleCompletionNotes = new StaleCompletionNotes({
      redis: this.runLockRedis,
      ttlMs: 2 * Math.max(...Object.values(this.heartbeatTimeouts)),
      logger: this.logger,
    });

    this.repairSnapshotTimeoutMs = options.repairSnapshotTimeoutMs ?? 60_000;

    const resources: SystemResources = {
      prisma: this.prisma,
      readOnlyPrisma: this.readOnlyPrisma,
      runStore: this.runStore,
      controlPlaneResolver: this.controlPlaneResolver,
      worker: this.worker,
      eventBus: this.eventBus,
      logger: this.logger,
      tracer: this.tracer,
      meter: this.meter,
      runLock: this.runLock,
      runQueue: this.runQueue,
      raceSimulationSystem: this.raceSimulationSystem,
      pendingVersionRunIdLookup:
        options.pendingVersionRunIdLookup ?? new NoopPendingVersionRunIdLookup(),
      legacyToV2WorkerQueues: legacyToV2WorkerQueues(options.legacyWorkerQueuesOnV2 ?? []),
    };
    this.#resources = resources;

    this.executionSnapshotSystem = new ExecutionSnapshotSystem({
      resources,
      heartbeatTimeouts: this.heartbeatTimeouts,
    });

    this.enqueueSystem = new EnqueueSystem({
      resources,
      executionSnapshotSystem: this.executionSnapshotSystem,
    });

    this.checkpointSystem = new CheckpointSystem({
      resources,
      waitpointStoreEnabled: (organizationId) =>
        this.waitpointSystem.isStoreRoutingEnabled(organizationId),
      checkpointStoreEnabled: options.checkpointStoreEnabled,
      executionSnapshotSystem: this.executionSnapshotSystem,
      enqueueSystem: this.enqueueSystem,
    });

    this.delayedRunSystem = new DelayedRunSystem({
      resources,
      enqueueSystem: this.enqueueSystem,
      executionSnapshotSystem: this.executionSnapshotSystem,
    });

    this.debounceSystem = new DebounceSystem({
      resources,
      redis: options.debounce?.redis ?? options.runLock.redis,
      executionSnapshotSystem: this.executionSnapshotSystem,
      delayedRunSystem: this.delayedRunSystem,
      maxDebounceDurationMs: options.debounce?.maxDebounceDurationMs,
      quantizeNewDelayUntilMs: options.debounce?.quantizeNewDelayUntilMs ?? 1000,
      fastPathSkipEnabled: options.debounce?.fastPathSkipEnabled ?? true,
      useReplicaForFastPathRead: options.debounce?.useReplicaForFastPathRead ?? false,
    });

    this.pendingVersionSystem = new PendingVersionSystem({
      resources,
      enqueueSystem: this.enqueueSystem,
      executionSnapshotSystem: this.executionSnapshotSystem,
      queueRunsPendingVersionBatchSize: options.queueRunsWaitingForWorkerBatchSize,
      lagRetryDelayMs: options.pendingVersionLagRetryDelayMs,
      lagMaxRetries: options.pendingVersionLagMaxRetries,
      externalDeploymentParkDeadlineMs: options.externalDeploymentParkDeadlineMs,
      finalizationGuardDelayMs: options.finalizationGuardDelayMs,
      // Lazy: WaitpointSystem is constructed just below, so these closures resolve it at park-expiry time.
      waitpointStoreEnabled: options.waitpointRouting?.store
        ? (organizationId) => this.waitpointSystem.isStoreRoutingEnabled(organizationId)
        : undefined,
      resolveAssociatedRunWaitpointId: (params) =>
        this.waitpointSystem.resolveAssociatedRunWaitpointId(params),
      serializeRunError: (waitpointId, error) =>
        this.waitpointSystem.serializeRunError(waitpointId, error),
    });

    this.waitpointSystem = new WaitpointSystem({
      waitpointStoreEnabled: options.waitpointStoreEnabled,
      resources,
      executionSnapshotSystem: this.executionSnapshotSystem,
      enqueueSystem: this.enqueueSystem,
      completionGuardDelayMs: options.completionGuardDelayMs,
      // Dark by default (undefined): the routing coordinator stays a 1:1 legacy passthrough.
      waitpointRouting: options.waitpointRouting,
      waitpointStore: options.waitpointStore,
    });

    this.ttlSystem = new TtlSystem({
      resources,
      waitpointSystem: this.waitpointSystem,
      executionSnapshotSystem: this.executionSnapshotSystem,
      finalizationGuardDelayMs: this.options.finalizationGuardDelayMs,
    });

    const ttlWorkerCatalog = createTtlWorkerCatalog({
      visibilityTimeoutMs: options.queue?.ttlSystem?.visibilityTimeoutMs,
      batchMaxSize: options.queue?.ttlSystem?.batchMaxSize,
      batchMaxWaitMs: options.queue?.ttlSystem?.batchMaxWaitMs,
    });

    this.ttlWorker = new Worker({
      name: "ttl-expiration",
      redisOptions: {
        ...options.queue.redis,
        keyPrefix: `${options.queue.redis.keyPrefix}runqueue:ttl-worker:`,
      },
      catalog: ttlWorkerCatalog,
      concurrency: { limit: options.queue?.ttlSystem?.workerConcurrency ?? 1 },
      pollIntervalMs: options.worker.pollIntervalMs ?? 1000,
      immediatePollIntervalMs: options.worker.immediatePollIntervalMs ?? 100,
      shutdownTimeoutMs: options.worker.shutdownTimeoutMs ?? 10_000,
      logger: new Logger("RunEngineTtlWorker", options.logLevel ?? "info"),
      jobs: {
        expireTtlRun: async (items) => {
          await this.ttlSystem.expireRunsBatch(
            items.map((i) => ({ runId: i.payload.runId, snapshotRoute: i.payload.snapshotRoute }))
          );
        },
      },
    });

    // Independent of the main worker, so TTL expiries still run when that worker is disabled.
    if (
      options.queue?.ttlSystem &&
      !options.queue.ttlSystem.disabled &&
      !options.queue.ttlSystem.consumersDisabled
    ) {
      this.ttlWorker.start();
    }

    this.batchSystem = new BatchSystem({
      resources,
      waitpointSystem: this.waitpointSystem,
    });

    // Consumers start when the process-item callback is registered, not here.
    this.batchQueueConsumersEnabled = options.batchQueue?.consumerEnabled ?? true;
    const batchQueueRedis = options.batchQueue?.redis ?? options.queue.redis;

    this.batchQueue = new BatchQueue({
      // Preserve the configured namespace so existing batch state remains addressable.
      redis: batchQueueRedis,
      drr: {
        quantum: options.batchQueue?.drr?.quantum ?? 5,
        maxDeficit: options.batchQueue?.drr?.maxDeficit ?? 50,
        masterQueueLimit: options.batchQueue?.drr?.masterQueueLimit,
      },
      shardCount: options.batchQueue?.shardCount,
      workerQueueBlockingTimeoutSeconds: options.batchQueue?.workerQueueBlockingTimeoutSeconds,
      consumerCount: options.batchQueue?.consumerCount ?? 2,
      consumerIntervalMs: options.batchQueue?.consumerIntervalMs ?? 100,
      defaultConcurrency: options.batchQueue?.defaultConcurrency ?? 10,
      globalRateLimiter: options.batchQueue?.globalRateLimiter,
      workerQueueMaxDepth: options.batchQueue?.workerQueueMaxDepth,
      startConsumers: false,
      retry: options.batchQueue?.retry,
      tracer: options.tracer,
      meter: options.meter,
    });

    this.logger.info("BatchQueue initialized", {
      consumerCount: options.batchQueue?.consumerCount ?? 2,
      drrQuantum: options.batchQueue?.drr?.quantum ?? 5,
      defaultConcurrency: options.batchQueue?.defaultConcurrency ?? 10,
      consumersEnabled: this.batchQueueConsumersEnabled,
    });

    this.runAttemptSystem = new RunAttemptSystem({
      resources,
      executionSnapshotSystem: this.executionSnapshotSystem,
      batchSystem: this.batchSystem,
      waitpointSystem: this.waitpointSystem,
      delayedRunSystem: this.delayedRunSystem,
      machines: this.options.machines,
      retryWarmStartThresholdMs: this.options.retryWarmStartThresholdMs,
      finalizationGuardDelayMs: this.options.finalizationGuardDelayMs,
      duplicateAttemptStartCheck: this.options.duplicateAttemptStartCheck,
      redisOptions: this.options.cache?.redis ?? this.options.runLock.redis,
      staleCompletionNotes: this.staleCompletionNotes,
      staleCompletionMode: this.options.staleCompletionMode,
    });

    this.billingCache = new BillingCache({
      billingOptions: this.options.billing,
      redisOptions: this.options.cache?.redis ?? this.options.runLock.redis,
      logger: this.logger,
    });

    this.dequeueSystem = new DequeueSystem({
      resources,
      executionSnapshotSystem: this.executionSnapshotSystem,
      runAttemptSystem: this.runAttemptSystem,
      machines: this.options.machines,
      billingCache: this.billingCache,
      deploymentWaitRetryMs: this.options.queue.deploymentWaitRetryMs,
      deploymentWaitMaxMs: this.options.queue.deploymentWaitMaxMs,
      deploymentStatusMode: this.options.queue.deploymentStatusMode,
      pendingVersionSystem: this.pendingVersionSystem,
    });

    this.#startWorkerQueueObserver();
  }

  /**
   * Swaps the run store of the engine and every system in place. A test seam: production passes the
   * already-decorated store at construction. Not for use on a request path.
   */
  setRunStore(store: RunStore): void {
    this.runStore = store;
    this.#resources.runStore = store;
  }

  /**
   * Refreshes the worker queues the `runqueue.workerQueue.length` gauge observes, so it reports a
   * queue even when nothing dequeues from it. Only MANAGED groups count: UNMANAGED groups exist per
   * project, so they would grow the set and the per-tick Redis fanout with project count.
   */
  async refreshWorkerQueueObservation() {
    const suffixes = this.options.workerQueueObserver?.additionalQueueSuffixes ?? [];
    const subscriptions = this.options.workerQueueObserver?.subscriptionsByWorkerGroup ?? {};
    const excludedCloudProviders = new Set(
      (this.options.workerQueueObserver?.excludedCloudProviders ?? []).map((p) => p.toLowerCase())
    );

    // Replica: a metrics-only read of rarely-changed rows can tolerate lag.
    const workerGroups = await this.readOnlyPrisma.workerInstanceGroup.findMany({
      where: { type: "MANAGED" },
      select: { id: true, masterQueue: true, region: true, cloudProvider: true },
    });

    const workerQueues: string[] = [];

    for (const { id, masterQueue, region, cloudProvider } of workerGroups) {
      if (cloudProvider && excludedCloudProviders.has(cloudProvider.toLowerCase())) {
        continue;
      }

      workerQueues.push(masterQueue);

      for (const suffix of suffixes) {
        workerQueues.push(`${masterQueue}${suffix}`);
      }
      for (const subscription of subscriptions[id] ?? []) {
        workerQueues.push(
          formatWorkerQueue({
            region: region ?? masterQueue.split(":")[0]!,
            version: WORKER_QUEUE_VERSION,
            ...subscription,
          })
        );
      }
    }

    this.runQueue.setObservableWorkerQueues(workerQueues);
  }

  #startWorkerQueueObserver() {
    if (!this.options.workerQueueObserver?.enabled) {
      return;
    }

    const intervalMs = this.options.workerQueueObserver.intervalMs ?? 30_000;
    this.workerQueueObserverAbortController = new AbortController();

    this.#runWorkerQueueObserver(intervalMs, this.workerQueueObserverAbortController.signal).catch(
      (error) => {
        this.logger.error("Worker queue observer loop crashed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    );
  }

  async #runWorkerQueueObserver(intervalMs: number, signal: AbortSignal) {
    const refresh = async () => {
      try {
        await this.refreshWorkerQueueObservation();
      } catch (error) {
        this.logger.error("Failed to refresh worker queue observation", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };

    // Refresh at once so a new instance does not wait one interval to report.
    await refresh();

    try {
      for await (const _ of setInterval(intervalMs, null, { signal })) {
        await refresh();
      }
    } catch (error) {
      if (error instanceof Error && error.name !== "AbortError") {
        throw error;
      }

      this.logger.debug("Worker queue observer stopped");
    }
  }

  //MARK: - Run functions

  /**
   * Writes a CANCELED TaskRun row directly, for a mollifier-buffered run cancelled before it
   * materialises. No queue entry, waitpoint or concurrency: the mollifier never buffers
   * triggerAndWait children, so there is no waiting parent.
   *
   * Idempotent: a repeated drain returns the existing CANCELED row without a second
   * `runCancelled`. An existing row in any other status throws a conflict.
   */
  async createCancelledRun(
    {
      snapshot,
      cancelledAt,
      cancelReason,
      emitRunCancelledEvent = true,
    }: {
      snapshot: TriggerParams;
      cancelledAt: Date;
      cancelReason: string;
      /**
       * Set `false` for a buffered-only run with no primary trace event: the `runCancelled`
       * handler cannot find its span and logs an error. The row is still written.
       */
      emitRunCancelledEvent?: boolean;
    },
    tx?: PrismaClientOrTransaction
  ): Promise<TaskRun> {
    const prisma = tx ?? this.prisma;
    return startSpan(this.tracer, "createCancelledRun", async (span) => {
      span.setAttribute("friendlyId", snapshot.friendlyId);
      span.setAttribute("taskIdentifier", snapshot.taskIdentifier);
      const id = RunId.fromFriendlyId(snapshot.friendlyId);
      const error: TaskRunError = { type: "STRING_ERROR", raw: cancelReason };

      // Stands in for the dropped TaskRun env/project FKs.
      await this.controlPlaneResolver.assertEnvExists(snapshot.environment.id);

      try {
        // Forward the bare caller tx so the routing store picks the owning DB by id.
        const taskRun = await this.runStore.createCancelledRun(
          {
            organizationFlags: this.orgFlags(snapshot.environment.organization),
            data: {
              id,
              engine: "V2",
              status: "CANCELED",
              friendlyId: snapshot.friendlyId,
              runtimeEnvironmentId: snapshot.environment.id,
              environmentType: snapshot.environment.type,
              organizationId: snapshot.environment.organization.id,
              projectId: snapshot.environment.project.id,
              idempotencyKey: snapshot.idempotencyKey,
              idempotencyKeyExpiresAt: snapshot.idempotencyKeyExpiresAt,
              idempotencyKeyOptions: snapshot.idempotencyKeyOptions,
              taskIdentifier: snapshot.taskIdentifier,
              payload: snapshot.payload,
              payloadType: snapshot.payloadType,
              context: snapshot.context,
              traceContext: snapshot.traceContext,
              traceId: snapshot.traceId,
              spanId: snapshot.spanId,
              parentSpanId: snapshot.parentSpanId,
              lockedToVersionId: snapshot.lockedToVersionId,
              taskVersion: snapshot.taskVersion,
              sdkVersion: snapshot.sdkVersion,
              cliVersion: snapshot.cliVersion,
              concurrencyKey: snapshot.concurrencyKey,
              queue: snapshot.queue,
              lockedQueueId: snapshot.lockedQueueId,
              workerQueue: snapshot.workerQueue,
              isTest: snapshot.isTest,
              taskEventStore: snapshot.taskEventStore,
              // cjson encodes an empty Lua table as `{}`, which Prisma misreads as a relation op.
              runTags:
                Array.isArray(snapshot.tags) && snapshot.tags.length > 0
                  ? snapshot.tags
                  : undefined,
              oneTimeUseToken: snapshot.oneTimeUseToken,
              parentTaskRunId: snapshot.parentTaskRunId,
              rootTaskRunId: snapshot.rootTaskRunId,
              replayedFromTaskRunFriendlyId: snapshot.replayedFromTaskRunFriendlyId,
              batchId: snapshot.batch?.id,
              resumeParentOnCompletion: snapshot.resumeParentOnCompletion,
              depth: snapshot.depth,
              seedMetadata: snapshot.seedMetadata,
              seedMetadataType: snapshot.seedMetadataType,
              metadata: snapshot.metadata,
              metadataType: snapshot.metadataType,
              machinePreset: snapshot.machine,
              scheduleId: snapshot.scheduleId,
              scheduleInstanceId: snapshot.scheduleInstanceId,
              createdAt: snapshot.createdAt,
              bulkActionGroupIds: snapshot.bulkActionId ? [snapshot.bulkActionId] : undefined,
              planType: snapshot.planType,
              realtimeStreamsVersion: snapshot.realtimeStreamsVersion,
              streamBasinName: snapshot.streamBasinName,
              annotations: snapshot.annotations,
              completedAt: cancelledAt,
              updatedAt: cancelledAt,
              error: error as unknown as Prisma.InputJsonValue,
              attemptNumber: 0,
            },
            snapshot: {
              engine: "V2",
              executionStatus: "FINISHED",
              description: "Run cancelled before materialisation",
              runStatus: "CANCELED",
              environmentId: snapshot.environment.id,
              environmentType: snapshot.environment.type,
              projectId: snapshot.environment.project.id,
              organizationId: snapshot.environment.organization.id,
            },
          },
          tx
        );

        if (emitRunCancelledEvent) {
          this.eventBus.emit("runCancelled", {
            time: cancelledAt,
            run: {
              id: taskRun.id,
              status: taskRun.status,
              friendlyId: taskRun.friendlyId,
              spanId: taskRun.spanId,
              taskEventStore: taskRun.taskEventStore,
              createdAt: taskRun.createdAt,
              completedAt: taskRun.completedAt,
              error,
              updatedAt: taskRun.updatedAt,
              attemptNumber: taskRun.attemptNumber ?? 0,
            },
            organization: { id: snapshot.environment.organization.id },
            project: { id: snapshot.environment.project.id },
            environment: { id: snapshot.environment.id },
          });
        }

        return taskRun;
      } catch (err) {
        // P2002: a drainer double-pop after a requeue.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
          this.logger.info(
            "createCancelledRun: row already exists, returning existing (idempotent)",
            { friendlyId: snapshot.friendlyId }
          );
          const existing = await this.runStore.findRun({ id }, prisma);
          if (existing) {
            // A non-canceled row means the trigger replay won the race. The run is live, so the
            // caller must choose between engine.cancelRun() and skipping.
            if (existing.status === "CANCELED") {
              return existing;
            }
            throw new Error(
              `createCancelledRun conflict: existing run ${snapshot.friendlyId} has status ${existing.status}`
            );
          }
        }
        throw err;
      }
    });
  }

  /** Retire only rejected births, never a shared job for an already-committed child. */
  async #retireRejectedRunWaitpointRecovery(
    runId: string,
    organizationId: string,
    error: unknown
  ): Promise<void> {
    const rejected =
      error instanceof Prisma.PrismaClientValidationError ||
      (error instanceof Prisma.PrismaClientKnownRequestError &&
        ["P2000", "P2002", "P2003", "P2011"].includes(error.code));
    if (!rejected) return;

    try {
      // A rollback during child creation leaves cleanup to the explicit manual recovery path.
      if (!(await this.waitpointSystem.isStoreRoutingEnabled(organizationId))) return;
      // A decorator may fail after creating the child, and a same-ID retry shares its recovery job.
      // Use the owning primary, never a replica. Unknown write outcomes keep the recovery evidence.
      const existing = await this.runStore.findRunOnPrimary(
        { id: runId },
        { select: { id: true } }
      );
      if (!existing) await this.worker.ack(`recoverRunWaitpoint:${runId}`);
    } catch (cleanupError) {
      // Failure to prove absence or retire the job must not replace the original trigger error.
      this.logger.error("Failed to retire rejected RUN waitpoint recovery", {
        runId,
        cleanupError,
      });
    }
  }

  /** "Triggers" one run. */
  async trigger(
    {
      friendlyId,
      environment,
      idempotencyKey,
      idempotencyKeyExpiresAt,
      idempotencyKeyOptions,
      taskIdentifier,
      payload,
      payloadType,
      context,
      traceContext,
      traceId,
      spanId,
      parentSpanId,
      lockedToVersionId,
      taskVersion,
      sdkVersion,
      cliVersion,
      concurrencyKey,
      gates,
      workerQueue,
      region,
      enableFastPath,
      queue,
      lockedQueueId,
      isTest,
      delayUntil,
      queuedAt,
      maxAttempts,
      taskEventStore,
      priorityMs,
      queueTimestamp,
      ttl,
      tags,
      parentTaskRunId,
      rootTaskRunId,
      replayedFromTaskRunFriendlyId,
      batch,
      resumeParentOnCompletion,
      depth,
      metadata,
      metadataType,
      seedMetadata,
      seedMetadataType,
      oneTimeUseToken,
      maxDurationInSeconds,
      machine,
      workerId,
      runnerId,
      scheduleId,
      scheduleInstanceId,
      createdAt,
      bulkActionId,
      planType,
      realtimeStreamsVersion,
      streamBasinName,
      debounce,
      annotations,
      parkedOnExternalDeploymentId,
      onDebounced,
    }: TriggerParams,
    tx?: PrismaClientOrTransaction
  ): Promise<TaskRun> {
    const prisma = tx ?? this.prisma;

    return startSpan(
      this.tracer,
      "trigger",
      async (span) => {
        let debounceClaimId: string | undefined;

        if (debounce) {
          const debounceResult = await this.debounceSystem.handleDebounce({
            environmentId: environment.id,
            taskIdentifier,
            debounce:
              debounce.mode === "trailing"
                ? {
                    ...debounce,
                    updateData: {
                      payload,
                      payloadType,
                      metadata,
                      metadataType,
                      tags,
                      maxAttempts,
                      maxDurationInSeconds,
                      machine,
                    },
                  }
                : debounce,
            tx: prisma,
          });

          if (debounceResult.status === "existing") {
            span.setAttribute("debounced", true);
            span.setAttribute("existingRunId", debounceResult.run.id);

            if (resumeParentOnCompletion && parentTaskRunId) {
              // Get or create waitpoint lazily (existing run may not have one if it was standalone). The
              // blocking parent decides a NEW mint's residency; an existing store/legacy association is
              // reused unchanged.
              let waitpoint = debounceResult.waitpoint;
              if (!waitpoint) {
                waitpoint = await this.waitpointSystem.getOrCreateRunWaitpoint({
                  runId: debounceResult.run.id,
                  projectId: environment.project.id,
                  environmentId: environment.id,
                  blockingParentRunId: parentTaskRunId,
                  organizationId: environment.organization.id,
                  blockingViaBatch: !!batch,
                  blockingBatchId: batch?.id,
                });
              }

              if (await this.waitpointSystem.isWaitpointStoreEnabled(environment.organization.id)) {
                // Native traces must not persist a partial span before registration can reject an
                // advanced cycle. Let the trace callback await registration before it publishes. The
                // promise also keeps the return-span fallback from registering a second time.
                const waitpointId = waitpoint.id;
                const nativeWaitpoint = parseWaitpointId(waitpointId).format !== "legacy";
                let blocking: Promise<void> | undefined;
                const blockRun = (spanIdToComplete?: string) =>
                  (blocking ??= (async () => {
                    const debounceBlockOperation =
                      await this.waitpointSystem.buildStoreBlockOperation({
                        runId: parentTaskRunId,
                        waitpointId,
                        organizationId: environment.organization.id,
                      });
                    const block = () =>
                      this.waitpointSystem.blockRunWithWaitpoint({
                        runId: parentTaskRunId,
                        waitpoints: waitpointId,
                        spanIdToComplete,
                        projectId: environment.project.id,
                        organizationId: environment.organization.id,
                        batch,
                        workerId,
                        runnerId,
                        blockOperation: debounceBlockOperation,
                        // No tx: the block edge is routed to the run's owning store.
                      });
                    await (nativeWaitpoint
                      ? this.#admitStoreChild(debounceResult.run.id, block)
                      : block());
                  })());

                const traceAndBlockRun = async () => {
                  let spanIdToComplete: string | undefined;
                  if (onDebounced) {
                    spanIdToComplete = await onDebounced({
                      existingRun: debounceResult.run,
                      waitpoint,
                      debounceKey: debounce.key,
                      ...(nativeWaitpoint ? { blockRun } : {}),
                    });
                  }
                  await blockRun(spanIdToComplete);
                };
                try {
                  if (!nativeWaitpoint) {
                    // Refuse an already-owed parent cleanup before trace persistence. The edge write
                    // re-checks the fence under the parent lock, after the trace callback has run.
                    await this.waitpointSystem.admitLegacyRegistration(
                      parentTaskRunId,
                      environment.organization.id,
                      traceAndBlockRun
                    );
                  } else {
                    await traceAndBlockRun();
                  }
                } catch (error) {
                  // Another run holds this batch position; the shared debounced run stays as is.
                  return await this.#batchPositionOwnerRun(error, parentTaskRunId);
                }
              } else {
                let spanIdToComplete: string | undefined;
                if (onDebounced) {
                  spanIdToComplete = await onDebounced({
                    existingRun: debounceResult.run,
                    waitpoint,
                    debounceKey: debounce.key,
                  });
                }
                await this.waitpointSystem.blockRunWithWaitpoint({
                  runId: parentTaskRunId,
                  waitpoints: waitpoint.id,
                  spanIdToComplete,
                  projectId: environment.project.id,
                  organizationId: environment.organization.id,
                  batch,
                  workerId,
                  runnerId,
                });
              }
            }

            return debounceResult.run;
          }

          if (debounceResult.status === "max_duration_exceeded") {
            span.setAttribute("debounceMaxDurationExceeded", true);
          }

          if (debounceResult.status === "new" && debounceResult.claimId) {
            debounceClaimId = debounceResult.claimId;
            span.setAttribute("debounceClaimId", debounceClaimId);
          }
        }

        if (hasReservedPrismaJsonKey(context)) {
          throw new ServiceValidationError(reservedPrismaJsonKeyMessage("context"), 400);
        }

        const status = parkedOnExternalDeploymentId
          ? "PENDING_VERSION"
          : delayUntil
            ? "DELAYED"
            : "PENDING";

        const resolvedTtl = this.#resolveMaxTtl(ttl);

        let taskRun: TaskRun & { associatedWaitpoint: Waitpoint | null };
        const taskRunId = RunId.fromFriendlyId(friendlyId);
        const initialSnapshotId = generateInternalId();
        let birthRoute: SnapshotRoute | undefined;

        // Stands in for the dropped TaskRun env/project FKs.
        await this.controlPlaneResolver.assertEnvExists(environment.id);

        // Decide residency before creating the child: a store RUN waitpoint has no Postgres row
        // to inline. The organization's waitpoint rollout determines a new mint, including idempotent
        // and debounced children; later parents can reuse either home through mixed-store blocking.
        // A batch header fixes new child residency. Standalone triggers mint lazily.
        let nativeBatchWaitpointId: string | undefined;
        let runWaitpointPlan: { plan: AssociatedWaitpointPlan } | undefined;
        const waitpointData =
          resumeParentOnCompletion && parentTaskRunId
            ? this.waitpointSystem.isStoreRoutingWired &&
              (await this.waitpointSystem.isStoreRoutingEnabled(
                environment.organization.id,
                this.orgFlags(environment.organization)
              )) &&
              (!batch ||
                (nativeBatchWaitpointId = await this.waitpointSystem.nativeBatchWaitpointId(
                  batch.id
                )))
              ? (runWaitpointPlan = await this.waitpointSystem.planRunAssociatedWaitpoint({
                  projectId: environment.project.id,
                  environmentId: environment.id,
                  anchorRunId: taskRunId,
                  parentRunId: parentTaskRunId,
                  organizationId: environment.organization.id,
                  organizationFlags: this.orgFlags(environment.organization),
                })).plan.data
              : this.waitpointSystem.buildRunAssociatedWaitpoint({
                  projectId: environment.project.id,
                  environmentId: environment.id,
                  anchorRunId: taskRunId,
                })
            : undefined;

        const runWaitpointBlockOperation =
          runWaitpointPlan?.plan.residency === "store"
            ? await this.waitpointSystem.buildStoreBlockOperation({
                runId: parentTaskRunId!,
                waitpointId: runWaitpointPlan.plan.data.id,
                organizationId: environment.organization.id,
              })
            : undefined;
        if (runWaitpointBlockOperation && runWaitpointPlan) {
          await this.waitpointSystem.armRunWaitpointRecovery({
            parkedOnExternalDeploymentId,
            runId: taskRunId,
            parentRunId: parentTaskRunId!,
            organizationId: environment.organization.id,
            waitpointId: runWaitpointPlan.plan.data.id,
            batch,
            blockOperation: runWaitpointBlockOperation,
          });
        }

        // A legacy eager child has no store recovery job. Refuse owed parent cleanup before
        // committing its run/idempotency key; the edge write re-checks the fence under the parent lock.
        const createRunInput: Parameters<RunStore["createRun"]>[0] = {
          organizationFlags: this.orgFlags(environment.organization),
          data: {
            id: taskRunId,
            engine: "V2",
            status,
            statusReason: parkedOnExternalDeploymentId
              ? PARKED_ON_EXTERNAL_DEPLOYMENT_STATUS_REASON
              : undefined,
            friendlyId,
            runtimeEnvironmentId: environment.id,
            environmentType: environment.type,
            organizationId: environment.organization.id,
            projectId: environment.project.id,
            idempotencyKey,
            idempotencyKeyExpiresAt,
            idempotencyKeyOptions,
            taskIdentifier,
            payload,
            payloadType,
            context,
            traceContext,
            traceId,
            spanId,
            parentSpanId,
            lockedToVersionId,
            taskVersion,
            sdkVersion,
            cliVersion,
            concurrencyKey,
            gates,
            queue,
            lockedQueueId,
            workerQueue,
            region,
            isTest,
            delayUntil,
            queuedAt,
            maxAttempts,
            taskEventStore,
            priorityMs,
            queueTimestamp: queueTimestamp ?? delayUntil ?? new Date(),
            ttl: resolvedTtl,
            // A mollifier replay can carry tags as `{}`. See createCancelledRun.
            runTags: Array.isArray(tags) && tags.length > 0 ? tags : undefined,
            oneTimeUseToken,
            parentTaskRunId,
            rootTaskRunId,
            replayedFromTaskRunFriendlyId,
            batchId: batch?.id,
            resumeParentOnCompletion,
            depth,
            metadata,
            metadataType,
            seedMetadata,
            seedMetadataType,
            maxDurationInSeconds,
            machinePreset: machine,
            scheduleId,
            scheduleInstanceId,
            createdAt,
            bulkActionGroupIds: bulkActionId ? [bulkActionId] : undefined,
            planType,
            realtimeStreamsVersion,
            streamBasinName,
            debounce: debounce
              ? {
                  key: debounce.key,
                  delay: debounce.delay,
                  createdAt: new Date(),
                }
              : undefined,
            // A store RUN waitpoint is decided before this create, so the child's sticky
            // waitpoint-store marker is written in the INSERT rather than by a later UPDATE.
            annotations:
              runWaitpointPlan?.plan.residency === "store"
                ? { ...annotations, waitpointsOnStore: true }
                : annotations,
          },
          snapshot: {
            id: initialSnapshotId,
            engine: "V2",
            executionStatus: parkedOnExternalDeploymentId
              ? "RUN_CREATED"
              : delayUntil
                ? "DELAYED"
                : QUEUED_SNAPSHOT_STATUS,
            description: parkedOnExternalDeploymentId
              ? `Run is waiting for a deployment of '${parkedOnExternalDeploymentId}'`
              : delayUntil
                ? "Run is delayed"
                : QUEUED_SNAPSHOT_DESCRIPTION,
            runStatus: status,
            environmentId: environment.id,
            environmentType: environment.type,
            projectId: environment.project.id,
            organizationId: environment.organization.id,
            workerId,
            runnerId,
          },
          // Inline the RUN waitpoint row ONLY for a legacy mint; a store mint has no Postgres row and
          // is created after this commit. Standalone triggers create one lazily later if needed.
          associatedWaitpoint:
            runWaitpointPlan?.plan.residency === "store" ? undefined : waitpointData,
          onBirthResidency: (route) => {
            birthRoute = route;
          },
        };
        if (
          waitpointData &&
          runWaitpointPlan?.plan.residency !== "store" &&
          parentTaskRunId &&
          this.waitpointSystem.isStoreRoutingWired &&
          (await this.waitpointSystem.isStoreRoutingEnabled(environment.organization.id))
        ) {
          const createAndBlockRun = async () => {
            if (!queueTimestamp && !delayUntil) createRunInput.data.queueTimestamp = new Date();
            if (debounce)
              (createRunInput.data.debounce as { createdAt: Date }).createdAt = new Date();

            try {
              // Forward the bare caller tx so the routing store picks the owning DB by id.
              taskRun = await this.runStore.createRun(createRunInput, tx);
            } catch (error) {
              if (error instanceof Prisma.PrismaClientKnownRequestError) {
                this.logger.debug("engine.trigger(): Prisma transaction error", {
                  code: error.code,
                  message: error.message,
                  meta: error.meta,
                  idempotencyKey,
                  environmentId: environment.id,
                });

                if (error.code === "P2002") {
                  const target = (error.meta as Record<string, unknown>)?.target;
                  const targetFields = Array.isArray(target) ? target : [];

                  this.logger.debug("engine.trigger(): P2002 unique constraint violation", {
                    code: error.code,
                    message: error.message,
                    meta: error.meta,
                    target: targetFields,
                    idempotencyKey,
                    environmentId: environment.id,
                  });

                  if (targetFields.includes("oneTimeUseToken")) {
                    throw new RunOneTimeUseTokenError(`One-time use token has already been used`);
                  }

                  // Only idempotency key collisions should be retried
                  throw new RunDuplicateIdempotencyKeyError(
                    `Run with idempotency key ${idempotencyKey} already exists`
                  );
                }
              }

              throw error;
            }

            span.setAttribute("runId", taskRun.id);

            //triggerAndWait or batchTriggerAndWait
            if (resumeParentOnCompletion && parentTaskRunId && waitpointData) {
              const waitpointId = waitpointData.id;
              const waitpointProjectId = waitpointData.projectId;

              // Publish the native source after the child commits, then replay any terminal result that
              // won before publication. Parent registration must not accept a pending source for a child
              // whose cancellation already finished without finding an association.
              if (runWaitpointPlan?.plan.residency === "store") {
                // The child committed with its marker; association skips the marker UPDATE.
                this.waitpointSystem.rememberStoreMarkedRun(taskRunId);
                await this.waitpointSystem.createAssociatedWaitpointRecord({
                  runId: taskRunId,
                  data: runWaitpointPlan.plan.data,
                  organizationId: environment.organization.id,
                });
              }

              let admitted = true;
              try {
                if (batch) {
                  // The batch header fixes child storage; native headers guard each additive admission.
                  // Disabled registration is lockless; enabled registration takes the parent lock
                  // around the edge write to protect the cleanup fence.
                  // A legacy-format child under a native header must own its position too.
                  if (
                    classifyWaitpointCoordinator(waitpointId) === "store" ||
                    nativeBatchWaitpointId
                  ) {
                    admitted = await this.waitpointSystem.blockBatchChild({
                      runId: parentTaskRunId,
                      waitpointId,
                      projectId: waitpointProjectId,
                      organizationId: environment.organization.id,
                      batch,
                      workerId,
                      runnerId,
                      ownerWaitpointId: nativeBatchWaitpointId,
                    });
                  } else {
                    await this.waitpointSystem.blockRunWithWaitpointLockless({
                      runId: parentTaskRunId,
                      waitpoints: waitpointId,
                      projectId: waitpointProjectId,
                      organizationId: environment.organization.id,
                      batch,
                    });
                  }
                } else {
                  // Single triggerAndWait: acquire the parent run lock to safely transition the snapshot and
                  // register the block. For a store waitpoint, supply the caller-owned block-operation identity
                  // and the resolved parent route so the three-phase protocol runs; both are undefined for a
                  // legacy blocker, which ignores them.
                  const blockOperation = runWaitpointBlockOperation;
                  await this.waitpointSystem.blockRunWithWaitpoint({
                    runId: parentTaskRunId,
                    waitpoints: waitpointId,
                    projectId: waitpointProjectId,
                    organizationId: environment.organization.id,
                    batch,
                    workerId,
                    runnerId,
                    blockOperation,
                  });
                }
              } catch (blockError) {
                // Committed but never enqueued: retire it so a keyed re-trigger cannot resolve to it
                // and block the parent on a waitpoint nothing will complete.
                const owned = !!batchPositionOwner(blockError);
                if (owned)
                  positionOwner = await this.#batchPositionOwnerRun(blockError, parentTaskRunId);
                await this.#retireUnblockedChild(
                  taskRun,
                  environment.organization.id,
                  blockError,
                  owned
                );
                if (!owned) throw blockError;
              }
              // The batch finished before this item: retire the unpublished child, as the store path does.
              if (!admitted) {
                await this.#retireUnblockedChild(
                  taskRun,
                  environment.organization.id,
                  "batch no longer pending",
                  true
                );
                positionOwner = taskRun;
              }
            }
            return taskRun;
          };
          let positionOwner: TaskRun | undefined;
          taskRun = await this.waitpointSystem.admitLegacyRegistration(
            parentTaskRunId,
            environment.organization.id,
            createAndBlockRun
          );
          if (positionOwner) return positionOwner;
        } else {
          try {
            // Forward the bare caller tx so the routing store picks the owning DB by id.
            taskRun = await this.runStore.createRun(createRunInput, tx);
          } catch (error) {
            if (runWaitpointBlockOperation) {
              await this.#retireRejectedRunWaitpointRecovery(
                taskRunId,
                environment.organization.id,
                error
              );
            }
            if (error instanceof Prisma.PrismaClientKnownRequestError) {
              this.logger.debug("engine.trigger(): Prisma transaction error", {
                code: error.code,
                message: error.message,
                meta: error.meta,
                idempotencyKey,
                environmentId: environment.id,
              });

              if (error.code === "P2002") {
                const target = (error.meta as Record<string, unknown>)?.target;
                const targetFields = Array.isArray(target) ? target : [];

                this.logger.debug("engine.trigger(): P2002 unique constraint violation", {
                  code: error.code,
                  message: error.message,
                  meta: error.meta,
                  target: targetFields,
                  idempotencyKey,
                  environmentId: environment.id,
                });

                if (targetFields.includes("oneTimeUseToken")) {
                  throw new RunOneTimeUseTokenError(`One-time use token has already been used`);
                }

                // Only idempotency key collisions should be retried
                throw new RunDuplicateIdempotencyKeyError(
                  `Run with idempotency key ${idempotencyKey} already exists`
                );
              }
            }

            throw error;
          }

          span.setAttribute("runId", taskRun.id);

          //triggerAndWait or batchTriggerAndWait
          if (resumeParentOnCompletion && parentTaskRunId && waitpointData) {
            const waitpointId = waitpointData.id;
            const waitpointProjectId = waitpointData.projectId;

            // Publish the native source after the child commits, then replay any terminal result that
            // won before publication. Parent registration must not accept a pending source for a child
            // whose cancellation already finished without finding an association.
            if (runWaitpointPlan?.plan.residency === "store") {
              // The child committed with its marker; association skips the marker UPDATE.
              this.waitpointSystem.rememberStoreMarkedRun(taskRunId);
              await this.waitpointSystem.createAssociatedWaitpointRecord({
                runId: taskRunId,
                data: runWaitpointPlan.plan.data,
                organizationId: environment.organization.id,
              });
            }

            if (batch) {
              // The batch header fixes child storage; native headers guard each additive admission.
              // Disabled registration is lockless; enabled registration takes the parent lock
              // around the edge write to protect the cleanup fence.
              if (classifyWaitpointCoordinator(waitpointId) === "store") {
                let admitted: boolean;
                try {
                  admitted = await this.#admitStoreChild(taskRunId, () =>
                    this.waitpointSystem.blockBatchChild({
                      runId: parentTaskRunId,
                      waitpointId,
                      projectId: waitpointProjectId,
                      organizationId: environment.organization.id,
                      batch,
                      workerId,
                      runnerId,
                      ownerWaitpointId: nativeBatchWaitpointId,
                    })
                  );
                } catch (error) {
                  // An earlier attempt of this item holds the position: retire this unpublished
                  // child and resolve the item to the position's run.
                  const owner = await this.#batchPositionOwnerRun(error, parentTaskRunId);
                  await this.#retireUnadmittedStoreChild(taskRun, error, {
                    organizationId: environment.organization.id,
                    parentRunId: parentTaskRunId,
                    waitpointId,
                    batchIndex: batch.index,
                  });
                  return owner;
                }
                // The batch finished before this item: retire the unpublished child. No position
                // owner is left, so the item resolves to the retired child.
                if (!admitted) {
                  await this.#retireUnadmittedStoreChild(taskRun, "batch no longer pending", {
                    organizationId: environment.organization.id,
                    parentRunId: parentTaskRunId,
                    waitpointId,
                    batchIndex: batch.index,
                  });
                  return taskRun;
                }
              } else {
                await this.waitpointSystem.blockRunWithWaitpointLockless({
                  runId: parentTaskRunId,
                  waitpoints: waitpointId,
                  projectId: waitpointProjectId,
                  organizationId: environment.organization.id,
                  batch,
                });
              }
            } else {
              // Single triggerAndWait: acquire the parent run lock to safely transition the snapshot and
              // register the block. For a store waitpoint, supply the caller-owned block-operation identity
              // and the resolved parent route so the three-phase protocol runs; both are undefined for a
              // legacy blocker, which ignores them.
              const blockOperation = runWaitpointBlockOperation;
              const block = () =>
                this.waitpointSystem.blockRunWithWaitpoint({
                  runId: parentTaskRunId,
                  waitpoints: waitpointId,
                  projectId: waitpointProjectId,
                  organizationId: environment.organization.id,
                  batch,
                  workerId,
                  runnerId,
                  blockOperation,
                });
              if (!blockOperation) await block();
              else
                await this.#admitStoreChild(taskRunId, block).catch(async (error) => {
                  // The parent accepted this child's edge: publish it, and recoverWaitpointBlock
                  // finishes registration. Throwing would make the SDK retry and run a second child.
                  // Only this parent's exact edge counts: another parent's watcher or an in-flight
                  // registration does not block this parent. An unreadable store keeps the error.
                  const accepted = await this.waitpointSystem
                    .isChildAwaited(parentTaskRunId, waitpointId, undefined, false)
                    .catch(() => false);
                  if (!accepted) throw error;
                  this.logger.warn("engine.trigger(): accepted store wait failed registration", {
                    runId: taskRunId,
                    parentTaskRunId,
                    error,
                  });
                });
            }
          }
        }

        if (parkedOnExternalDeploymentId) {
          await this.pendingVersionSystem.scheduleExternalDeploymentParkDeadline({
            runId: taskRun.id,
            externalDeploymentId: parkedOnExternalDeploymentId,
            ttl: taskRun.ttl,
            delayUntil: taskRun.delayUntil,
          });

          this.eventBus.emit("executionSnapshotCreated", {
            time: new Date(),
            run: {
              id: taskRun.id,
            },
            snapshot: {
              id: initialSnapshotId,
              executionStatus: "RUN_CREATED",
              description: `Run is waiting for a deployment of '${parkedOnExternalDeploymentId}'`,
              runStatus: taskRun.status,
              attemptNumber: taskRun.attemptNumber ?? null,
              checkpointId: null,
              workerId: workerId ?? null,
              runnerId: runnerId ?? null,
              isValid: true,
              error: null,
              completedWaitpointIds: [],
            },
          });

          if (debounce) {
            await this.#registerDebouncedRun({
              taskRun,
              environmentId: environment.id,
              taskIdentifier,
              debounce,
              debounceClaimId,
            });
          }
        } else if (taskRun.delayUntil) {
          await this.delayedRunSystem.scheduleDelayedRunEnqueuing({
            runId: taskRun.id,
            delayUntil: taskRun.delayUntil,
          });

          if (debounce) {
            await this.#registerDebouncedRun({
              taskRun,
              environmentId: environment.id,
              taskIdentifier,
              debounce,
              debounceClaimId,
            });
          }
        } else {
          try {
            // The batch TTL path expires only runs still in the queue sorted set. A DEV run can sit
            // on the worker queue while the CLI is down, so DEV also keeps a per-run expireRun job.
            if (taskRun.ttl && environment.type === "DEVELOPMENT") {
              await this.ttlSystem.scheduleExpireRun({ runId: taskRun.id, ttl: taskRun.ttl });
            }

            this.eventBus.emit("executionSnapshotCreated", {
              time: new Date(),
              run: {
                id: taskRun.id,
              },
              snapshot: {
                id: initialSnapshotId,
                executionStatus: QUEUED_SNAPSHOT_STATUS,
                description: QUEUED_SNAPSHOT_DESCRIPTION,
                runStatus: taskRun.status,
                attemptNumber: taskRun.attemptNumber ?? null,
                checkpointId: null,
                workerId: workerId ?? null,
                runnerId: runnerId ?? null,
                isValid: true,
                error: null,
                completedWaitpointIds: [],
              },
            });

            if (runWaitpointBlockOperation) {
              // Serialize the original producer with its write-ahead replay. A recovered child may
              // already be queued or executing by the time the interrupted producer returns here.
              await this.runLock.lock("publishStoreWaitpointChild", [taskRun.id], async () => {
                const current = await getLatestExecutionSnapshot(
                  this.prisma,
                  taskRun.id,
                  this.runStore,
                  undefined,
                  environment.organization.id,
                  { skipCompletedWaitpoints: true }
                );
                if (current.executionStatus !== "QUEUED") return;
                if (
                  await this.runQueue.messageExists({
                    orgId: environment.organization.id,
                    environmentId: taskRun.runtimeEnvironmentId,
                    messageId: taskRun.id,
                  })
                )
                  return;
                await this.enqueueSystem.publishRun({
                  run: taskRun,
                  env: environment,
                  snapshotRoute: birthRoute ? toWireRoute(birthRoute) : undefined,
                  includeTtl: true,
                  anchorEligibilityAtQueuePosition: true,
                  enableFastPath,
                });
              });
            } else {
              await this.enqueueSystem.publishRun({
                run: taskRun,
                env: environment,
                snapshotRoute: birthRoute ? toWireRoute(birthRoute) : undefined,
                includeTtl: true,
                anchorEligibilityAtQueuePosition: true,
                enableFastPath,
              });
            }
          } catch (enqueueError) {
            this.logger.error("engine.trigger(): failed to enqueue run", {
              runId: taskRun.id,
              friendlyId: taskRun.friendlyId,
              taskIdentifier: taskRun.taskIdentifier,
              environmentId: environment.id,
              ttl: taskRun.ttl,
              error: enqueueError,
            });

            throw enqueueError;
          }
        }

        this.eventBus.emit("runCreated", {
          time: new Date(),
          run: {
            id: taskRun.id,
            runTags: taskRun.runTags,
            batchId: taskRun.batchId,
          },
          environment: {
            id: environment.id,
          },
        });

        if (runWaitpointBlockOperation) {
          await this.worker.ack(`recoverRunWaitpoint:${taskRunId}`);
        }
        return taskRun;
      },
      {
        attributes: {
          friendlyId,
          environmentId: environment.id,
          projectId: environment.project.id,
          taskIdentifier,
        },
      }
    );
  }

  /**
   * Creates a SYSTEM_FAILURE run for an item that failed to trigger, so batch completion can count
   * it. A waiting parent gets a RUN waitpoint that is completed with the error at once.
   */
  async createFailedTaskRun({
    friendlyId,
    environment,
    taskIdentifier,
    payload,
    payloadType,
    error,
    parentTaskRunId,
    rootTaskRunId,
    depth,
    resumeParentOnCompletion,
    batch,
    traceId,
    spanId,
    traceContext,
    taskEventStore,
    queue: queueOverride,
    lockedQueueId: lockedQueueIdOverride,
    tags,
    emitRunFailedEvent = true,
  }: {
    friendlyId: string;
    environment: {
      id: string;
      type: RuntimeEnvironmentType;
      project: { id: string };
      organization: { id: string; featureFlags?: unknown };
    };
    taskIdentifier: string;
    payload?: string;
    payloadType?: string;
    error: TaskRunError;
    parentTaskRunId?: string;
    rootTaskRunId?: string;
    depth?: number;
    resumeParentOnCompletion?: boolean;
    batch?: { id: string; index: number };
    traceId?: string;
    spanId?: string;
    traceContext?: Record<string, unknown>;
    taskEventStore?: string;
    /** Overrides `task/${taskIdentifier}`. */
    queue?: string;
    lockedQueueId?: string;
    tags?: string[];
    /**
     * Set `false` when the caller already completes the span through `repository.traceEvent`:
     * the `runFailed` handler would write a second, racing completion row. That caller must
     * then trigger the alerts itself.
     */
    emitRunFailedEvent?: boolean;
  }): Promise<TaskRun> {
    return startSpan(
      this.tracer,
      "createFailedTaskRun",
      async (span) => {
        const taskRunId = RunId.fromFriendlyId(friendlyId);

        // Stands in for the dropped TaskRun env/project FKs.
        await this.controlPlaneResolver.assertEnvExists(environment.id);

        // Decide the associated RUN waitpoint's residency from the organization's waitpoint rollout, the
        // same as the normal trigger path. A store mint has no Postgres row to inline and is created after
        // the child commits. A native batch header permits native children; older headers retain
        // their legacy registration path — exactly as the trigger path.
        let runWaitpointPlan: { plan: AssociatedWaitpointPlan } | undefined;
        const waitpointData =
          resumeParentOnCompletion && parentTaskRunId
            ? this.waitpointSystem.isStoreRoutingWired &&
              (await this.waitpointSystem.isStoreRoutingEnabled(
                environment.organization.id,
                this.orgFlags(environment.organization)
              )) &&
              (!batch || (await this.waitpointSystem.nativeBatchWaitpointId(batch.id)))
              ? (runWaitpointPlan = await this.waitpointSystem.planRunAssociatedWaitpoint({
                  projectId: environment.project.id,
                  environmentId: environment.id,
                  anchorRunId: taskRunId,
                  parentRunId: parentTaskRunId,
                  organizationId: environment.organization.id,
                  organizationFlags: this.orgFlags(environment.organization),
                })).plan.data
              : this.waitpointSystem.buildRunAssociatedWaitpoint({
                  projectId: environment.project.id,
                  environmentId: environment.id,
                  anchorRunId: taskRunId,
                })
            : undefined;

        const runWaitpointBlockOperation =
          runWaitpointPlan?.plan.residency === "store"
            ? await this.waitpointSystem.buildStoreBlockOperation({
                runId: parentTaskRunId!,
                waitpointId: runWaitpointPlan.plan.data.id,
                organizationId: environment.organization.id,
              })
            : undefined;
        if (runWaitpointBlockOperation && runWaitpointPlan) {
          await this.waitpointSystem.armRunWaitpointRecovery({
            runId: taskRunId,
            parentRunId: parentTaskRunId!,
            organizationId: environment.organization.id,
            waitpointId: runWaitpointPlan.plan.data.id,
            batch,
            blockOperation: runWaitpointBlockOperation,
          });
        }

        // Pre-failed legacy children also have no recovery job. Keep the parent cleanup fence
        // ahead of the terminal run/associated-waitpoint commit and the matching edge write.
        const createFailedRunInput: Parameters<RunStore["createFailedRun"]>[0] = {
          data: {
            id: taskRunId,
            engine: "V2",
            status: "SYSTEM_FAILURE",
            friendlyId,
            runtimeEnvironmentId: environment.id,
            environmentType: environment.type,
            organizationId: environment.organization.id,
            projectId: environment.project.id,
            taskIdentifier,
            payload: payload ?? "",
            payloadType: payloadType ?? "application/json",
            context: {},
            traceContext: (traceContext ?? {}) as Record<string, string | undefined>,
            traceId: traceId ?? "",
            spanId: spanId ?? "",
            queue: queueOverride ?? `task/${taskIdentifier}`,
            lockedQueueId: lockedQueueIdOverride,
            isTest: false,
            completedAt: new Date(),
            error: error as unknown as Prisma.InputJsonObject,
            parentTaskRunId,
            rootTaskRunId,
            depth: depth ?? 0,
            batchId: batch?.id,
            resumeParentOnCompletion,
            taskEventStore,
            runTags: tags && tags.length > 0 ? tags : undefined,
            // Mint-time marker, as in trigger(): no post-create UPDATE for a store RUN waitpoint.
            ...(runWaitpointPlan?.plan.residency === "store"
              ? { annotations: { waitpointsOnStore: true } }
              : {}),
          },
          associatedWaitpoint:
            runWaitpointPlan?.plan.residency === "store" ? undefined : waitpointData,
        };
        let taskRun: Awaited<ReturnType<RunStore["createFailedRun"]>>;
        // Another attempt of this item already holds its batch position.
        let positionOwner: TaskRun | undefined;
        if (
          waitpointData &&
          runWaitpointPlan?.plan.residency !== "store" &&
          parentTaskRunId &&
          this.waitpointSystem.isStoreRoutingWired &&
          (await this.waitpointSystem.isStoreRoutingEnabled(environment.organization.id))
        ) {
          const createAndBlockFailedRun = async () => {
            createFailedRunInput.data.completedAt = new Date();

            // No execution snapshot is needed: this run never gets dequeued, executed,
            // or heartbeated, so nothing will call getLatestExecutionSnapshot on it.
            const taskRun = await this.runStore.createFailedRun(createFailedRunInput, undefined);

            span.setAttribute("runId", taskRun.id);

            // If parent is waiting, block it with the waitpoint then immediately complete it with the error
            // output so the parent can resume. A store waitpoint is created after this commit and carries the
            // caller-owned block-operation identity; a legacy waitpoint was inlined above and ignores it.
            if (resumeParentOnCompletion && parentTaskRunId && waitpointData) {
              const waitpointId = waitpointData.id;
              if (runWaitpointPlan?.plan.residency === "store") {
                // The child committed with its marker; association skips the marker UPDATE.
                this.waitpointSystem.rememberStoreMarkedRun(taskRunId);
                await this.waitpointSystem.createAssociatedWaitpointRecord({
                  runId: taskRunId,
                  data: runWaitpointPlan.plan.data,
                  organizationId: environment.organization.id,
                });
              }
              const blockOperation = runWaitpointBlockOperation;
              try {
                await this.waitpointSystem.blockRunAndCompleteWaitpoint({
                  runId: parentTaskRunId,
                  waitpointId,
                  output: {
                    value:
                      runWaitpointPlan?.plan.residency === "store"
                        ? this.waitpointSystem.serializeRunError(waitpointId, error)
                        : JSON.stringify(error),
                    isError: true,
                  },
                  projectId: environment.project.id,
                  organizationId: environment.organization.id,
                  batch,
                  blockOperation,
                });
              } catch (blockError) {
                positionOwner = await this.#batchPositionOwnerRun(blockError, parentTaskRunId);
              }
            }
            return taskRun;
          };
          taskRun = await this.waitpointSystem.admitLegacyRegistration(
            parentTaskRunId,
            environment.organization.id,
            createAndBlockFailedRun
          );
        } else {
          // No execution snapshot is needed: this run never gets dequeued, executed,
          // or heartbeated, so nothing will call getLatestExecutionSnapshot on it.
          try {
            taskRun = await this.runStore.createFailedRun(createFailedRunInput, undefined);
          } catch (error) {
            if (runWaitpointBlockOperation) {
              await this.#retireRejectedRunWaitpointRecovery(
                taskRunId,
                environment.organization.id,
                error
              );
            }
            throw error;
          }

          span.setAttribute("runId", taskRun.id);

          // If parent is waiting, block it with the waitpoint then immediately complete it with the error
          // output so the parent can resume. A store waitpoint is created after this commit and carries the
          // caller-owned block-operation identity; a legacy waitpoint was inlined above and ignores it.
          if (resumeParentOnCompletion && parentTaskRunId && waitpointData) {
            const waitpointId = waitpointData.id;
            if (runWaitpointPlan?.plan.residency === "store") {
              // The child committed with its marker; association skips the marker UPDATE.
              this.waitpointSystem.rememberStoreMarkedRun(taskRunId);
              await this.waitpointSystem.createAssociatedWaitpointRecord({
                runId: taskRunId,
                data: runWaitpointPlan.plan.data,
                organizationId: environment.organization.id,
              });
            }
            const blockOperation = runWaitpointBlockOperation;
            try {
              await this.waitpointSystem.blockRunAndCompleteWaitpoint({
                runId: parentTaskRunId,
                waitpointId,
                output: {
                  value:
                    runWaitpointPlan?.plan.residency === "store"
                      ? this.waitpointSystem.serializeRunError(waitpointId, error)
                      : JSON.stringify(error),
                  isError: true,
                },
                projectId: environment.project.id,
                organizationId: environment.organization.id,
                batch,
                blockOperation,
              });
            } catch (blockError) {
              positionOwner = await this.#batchPositionOwnerRun(blockError, parentTaskRunId);
            }
          }
        }

        if (runWaitpointBlockOperation) {
          await this.worker.ack(`recoverRunWaitpoint:${taskRunId}`);
        }
        // Emit `runFailed` so the alert pipeline picks up the
        // SYSTEM_FAILURE row and the event-store handler writes the
        // completion event into the trace. Without this the mollifier
        // drainer's terminal failures (and batch-trigger's
        // exceed-limit failures) land in PG silently — visible in the
        // dashboard list but never reaching customers' configured
        // ERROR alert channels.
        //
        // Gated by `emitRunFailedEvent` so call sites that already wrap
        // this inside `repository.traceEvent({ incomplete: false,
        // isError: true })` can opt out — the outer trace event writes
        // the completion row itself, and a second write via
        // `completeFailedRunEvent` would race against it. Callers that
        // disable the emit are responsible for triggering the alerts
        // side themselves (e.g. by calling
        // `PerformTaskRunAlertsService.enqueue` directly after the
        // trace event closes).
        if (!emitRunFailedEvent) {
          return positionOwner ?? taskRun;
        }
        this.eventBus.emit("runFailed", {
          time: taskRun.completedAt ?? new Date(),
          run: {
            id: taskRun.id,
            status: taskRun.status,
            spanId: taskRun.spanId,
            error,
            taskEventStore: taskRun.taskEventStore,
            createdAt: taskRun.createdAt,
            completedAt: taskRun.completedAt,
            updatedAt: taskRun.updatedAt,
            // 0 tells consumers the run never ran, as opposed to exhausting its retries.
            attemptNumber: 0,
            usageDurationMs: 0,
            costInCents: 0,
          },
          organization: {
            id: environment.organization.id,
          },
          project: {
            id: environment.project.id,
          },
          environment: {
            id: environment.id,
          },
          // The item resolves to the position's run; this unused failed run raises no alert.
          ...(positionOwner ? { suppressAlerts: true } : {}),
        });

        return positionOwner ?? taskRun;
      },
      {
        attributes: {
          friendlyId,
          environmentId: environment.id,
          projectId: environment.project.id,
          taskIdentifier,
        },
      }
    );
  }

  /** Dequeues a fairly selected run from one worker queue (an environment id for dev). */
  async dequeueFromWorkerQueue({
    workerQueue,
    ...options
  }: WorkerQueueDequeueOptions & { workerQueue: string }): Promise<DequeuedMessage[]> {
    return this.dequeueFromWorkerQueues({
      ...options,
      workerQueues: [{ queue: workerQueue, weight: 1 }],
    });
  }

  async dequeueFromWorkerQueues({
    consumerId,
    workerQueues,
    backgroundWorkerId,
    workerId,
    runnerId,
    tx,
    skipObserving,
    blockingPop,
    blockingPopTimeoutSeconds,
    templateFallbackWorkerQueue,
  }: WorkerQueueDequeueOptions & {
    workerQueues: WorkerQueueSelection[];
  }): Promise<DequeuedMessage[]> {
    // Dev (environment) worker queues are not observed. When enabled, the worker queue observer
    // owns the observed set, so per-dequeue registration is skipped.
    if (!skipObserving && !this.options.workerQueueObserver?.enabled) {
      for (const { queue } of workerQueues) {
        this.runQueue.registerObservableWorkerQueue(queue);
      }
    }

    const dequeuedMessage = await this.dequeueSystem.dequeueFromWorkerQueues({
      consumerId,
      workerQueues,
      backgroundWorkerId,
      workerId,
      runnerId,
      tx,
      blockingPop,
      blockingPopTimeoutSeconds,
      templateFallbackWorkerQueue,
    });

    if (!dequeuedMessage) {
      return [];
    }

    return [dequeuedMessage];
  }

  async dequeueFromEnvironmentWorkerQueue({
    consumerId,
    environmentId,
    backgroundWorkerId,
    workerId,
    runnerId,
    tx,
  }: {
    consumerId: string;
    environmentId: string;
    backgroundWorkerId?: string;
    workerId?: string;
    runnerId?: string;
    tx?: PrismaClientOrTransaction;
  }): Promise<DequeuedMessage[]> {
    return this.dequeueFromWorkerQueue({
      consumerId,
      workerQueue: environmentId,
      backgroundWorkerId,
      workerId,
      runnerId,
      tx,
      skipObserving: true,
      blockingPop: true,
      blockingPopTimeoutSeconds: 10,
    });
  }

  async startRunAttempt({
    runId,
    snapshotId,
    workerId,
    runnerId,
    isWarmStart,
    workerCell,
    workerLane,
    environmentId,
    enforceDuplicateAttemptStart,
    requiresRunToken,
    tx,
  }: {
    runId: string;
    snapshotId: string;
    workerId?: string;
    runnerId?: string;
    isWarmStart?: boolean;
    workerCell?: string;
    workerLane?: string;
    environmentId?: string;
    /** Force refusal of active attempts even when the global guard is log-only or off. */
    enforceDuplicateAttemptStart?: boolean;
    requiresRunToken?: boolean;
    tx?: PrismaClientOrTransaction;
  }): Promise<EngineStartRunAttemptResult> {
    return this.runAttemptSystem.startRunAttempt({
      runId,
      snapshotId,
      workerId,
      runnerId,
      isWarmStart,
      workerCell,
      workerLane,
      environmentId,
      enforceDuplicateAttemptStart,
      requiresRunToken,
      tx,
    });
  }

  async completeRunAttempt({
    runId,
    snapshotId,
    completion,
    attemptNumber,
    forceRequeue,
    workerId,
    runnerId,
    environmentId,
  }: {
    runId: string;
    snapshotId: string;
    completion: TaskRunExecutionResult;
    attemptNumber?: number;
    /** Queue any retry instead of retrying immediately on the same runner. */
    forceRequeue?: boolean;
    workerId?: string;
    runnerId?: string;
    environmentId?: string;
  }): Promise<CompleteRunAttemptResult> {
    return this.runAttemptSystem.completeRunAttempt({
      runId,
      snapshotId,
      completion,
      attemptNumber,
      forceRequeue,
      workerId,
      runnerId,
      environmentId,
    });
  }

  /**
  Cancels a run. An executing run moves to PENDING_CANCEL and the worker is told; any other run
  finishes. Pass `finalizeRun` when you know the run no longer executes.
  */
  async cancelRun({
    runId,
    organizationId,
    workerId,
    runnerId,
    completedAt,
    reason,
    finalizeRun,
    bulkActionId,
    tx,
  }: {
    runId: string;
    organizationId?: string;
    workerId?: string;
    runnerId?: string;
    completedAt?: Date;
    reason?: string;
    finalizeRun?: boolean;
    bulkActionId?: string;
    tx?: PrismaClientOrTransaction;
  }): Promise<CancelRunResult> {
    return this.runAttemptSystem.cancelRun({
      runId,
      organizationId,
      workerId,
      runnerId,
      completedAt,
      reason,
      finalizeRun,
      bulkActionId,
      tx,
    });
  }

  async scheduleEnqueueRunsForBackgroundWorker(backgroundWorkerId: string): Promise<void> {
    return this.pendingVersionSystem.scheduleResolvePendingVersionRuns(backgroundWorkerId);
  }

  /** Reschedules a delayed run that is not queued yet. */
  async rescheduleDelayedRun({
    runId,
    organizationId,
    delayUntil,
    tx,
  }: {
    runId: string;
    organizationId?: string;
    delayUntil: Date;
    tx?: PrismaClientOrTransaction;
  }): Promise<TaskRun> {
    return this.delayedRunSystem.rescheduleDelayedRun({
      runId,
      organizationId,
      delayUntil,
      tx,
    });
  }

  async lengthOfEnvQueue(environment: MinimalAuthenticatedEnvironment): Promise<number> {
    return this.runQueue.lengthOfEnvQueue(environment);
  }

  async lengthOfQueue(
    environment: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKey?: string
  ): Promise<number> {
    return this.runQueue.lengthOfQueue(environment, queue, concurrencyKey);
  }

  async currentConcurrencyOfQueue(
    environment: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKey?: string
  ): Promise<number> {
    return this.runQueue.currentConcurrencyOfQueue(environment, queue, concurrencyKey);
  }

  async oldestMessageInQueue(
    environment: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKey?: string
  ): Promise<number | undefined> {
    return this.runQueue.oldestMessageInQueue(environment, queue, concurrencyKey);
  }

  async concurrencyOfEnvQueue(environment: MinimalAuthenticatedEnvironment): Promise<number> {
    return this.runQueue.currentConcurrencyOfEnvironment(environment);
  }

  async operationalCurrentConcurrencyOfEnvironment(
    environment: MinimalAuthenticatedEnvironment
  ): Promise<number> {
    return this.runQueue.operationalCurrentConcurrencyOfEnvironment(environment);
  }

  async getEnvConcurrencyLimit(environment: MinimalAuthenticatedEnvironment): Promise<number> {
    return this.runQueue.getEnvConcurrencyLimit(environment);
  }

  async getEnvConcurrencyLimitWithBurstFactor(
    environment: MinimalAuthenticatedEnvironment
  ): Promise<number> {
    return this.runQueue.getEnvConcurrencyLimitWithBurstFactor(environment);
  }

  async getQueueConcurrencyLimit(
    environment: MinimalAuthenticatedEnvironment,
    queue: string
  ): Promise<number | undefined> {
    return this.runQueue.getQueueConcurrencyLimit(environment, queue);
  }

  async updateQueueConcurrencyKeyLimit(
    environment: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKey: string,
    concurrency: number,
    ttlSeconds: number
  ) {
    return this.runQueue.updateQueueConcurrencyKeyLimit(
      environment,
      queue,
      concurrencyKey,
      concurrency,
      ttlSeconds
    );
  }

  async removeQueueConcurrencyKeyLimit(
    environment: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKey: string
  ) {
    return this.runQueue.removeQueueConcurrencyKeyLimit(environment, queue, concurrencyKey);
  }

  async getQueueConcurrencyKeyLimit(
    environment: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKey: string
  ) {
    return this.runQueue.getQueueConcurrencyKeyLimit(environment, queue, concurrencyKey);
  }

  async lengthOfQueues(
    environment: MinimalAuthenticatedEnvironment,
    queues: string[]
  ): Promise<Record<string, number>> {
    return this.runQueue.lengthOfQueues(environment, queues);
  }

  async currentConcurrencyOfQueues(
    environment: MinimalAuthenticatedEnvironment,
    queues: string[]
  ): Promise<Record<string, number>> {
    return this.runQueue.currentConcurrencyOfQueues(environment, queues);
  }

  async totalConcurrencyOfQueues(
    environment: MinimalAuthenticatedEnvironment,
    queues: string[]
  ): Promise<Record<string, number>> {
    return this.runQueue.totalConcurrencyOfQueues(environment, queues);
  }

  async inFlightCountOfQueues(
    environment: MinimalAuthenticatedEnvironment,
    queues: string[]
  ): Promise<Record<string, number>> {
    return this.runQueue.inFlightCountOfQueues(environment, queues);
  }

  async totalConcurrencyLimitsOfQueues(
    environment: MinimalAuthenticatedEnvironment,
    queues: string[]
  ): Promise<Record<string, number | undefined>> {
    return this.runQueue.totalConcurrencyLimitsOfQueues(environment, queues);
  }

  async gateQueuedCountOfQueues(
    environment: MinimalAuthenticatedEnvironment,
    queues: string[]
  ): Promise<Record<string, number>> {
    return this.runQueue.gateQueuedCountOfQueues(environment, queues);
  }

  async concurrencyKeyBreakdown(
    environment: MinimalAuthenticatedEnvironment,
    queue: string,
    options?: { limit?: number }
  ) {
    return this.runQueue.concurrencyKeyBreakdown(environment, queue, options);
  }

  async concurrencyKeyLiveStats(
    environment: MinimalAuthenticatedEnvironment,
    queue: string,
    concurrencyKeys: string[]
  ) {
    return this.runQueue.concurrencyKeyLiveStats(environment, queue, concurrencyKeys);
  }

  async removeEnvironmentQueuesFromMasterQueue({
    runtimeEnvironmentId,
    organizationId,
    projectId,
  }: {
    runtimeEnvironmentId: string;
    organizationId: string;
    projectId: string;
  }) {
    return this.runQueue.removeEnvironmentQueuesFromMasterQueue(
      runtimeEnvironmentId,
      organizationId,
      projectId
    );
  }

  /** Creates a DATETIME waitpoint that completes at `completedAfter`. Idempotent on the key. */
  async createDateTimeWaitpoint({
    runId,
    projectId,
    environmentId,
    organizationId,
    completedAfter,
    idempotencyKey,
    idempotencyKeyExpiresAt,
  }: {
    /** The run that blocks on this waitpoint. The waitpoint goes on that run's database. */
    runId?: string;
    projectId: string;
    environmentId: string;
    /** The blocking run's org, so a store DATETIME mint can be considered. Absent ⇒ legacy (dark). */
    organizationId?: string;
    completedAfter: Date;
    idempotencyKey?: string;
    idempotencyKeyExpiresAt?: Date;
  }) {
    return this.waitpointSystem.createDateTimeWaitpoint({
      runId,
      projectId,
      environmentId,
      organizationId,
      completedAfter,
      idempotencyKey,
      idempotencyKeyExpiresAt,
    });
  }

  canReadStoreManualWaitpoints(organizationId: string): boolean | Promise<boolean> {
    return this.waitpointSystem.canReadStoreManualWaitpoints(organizationId);
  }

  async listStoreManualWaitpoints(params: ManualWaitpointCatalogListInput) {
    return this.waitpointSystem.listStoreManualWaitpoints(params);
  }

  /** Creates a MANUAL waitpoint, or returns the existing one for `idempotencyKey`. */
  async createManualWaitpoint({
    runId,
    environmentId,
    projectId,
    organizationId,
    idempotencyKey,
    idempotencyKeyExpiresAt,
    timeout,
    tags,
    standaloneResidency,
    standaloneShardKey,
    standaloneStoreEligible,
  }: {
    /** The run that blocks on this waitpoint. The waitpoint goes on that run's database. */
    runId?: string;
    environmentId: string;
    projectId: string;
    organizationId?: string;
    idempotencyKey?: string;
    idempotencyKeyExpiresAt?: Date;
    timeout?: Date;
    tags?: string[];
    /** Database for a token with no owning run. Ignored when `runId` is set. */
    standaloneResidency?: "NEW" | "LEGACY";
    standaloneShardKey?: ShardKey;
    /** Standalone token only (no `runId`): eligible for the waitpoint store when the flag is on. Ignored when `runId` is set. The caller sets it from the organization's standalone tokens flag. */
    standaloneStoreEligible?: boolean;
  }): Promise<{ waitpoint: Waitpoint; isCached: boolean }> {
    return this.waitpointSystem.createManualWaitpoint({
      runId,
      environmentId,
      projectId,
      organizationId,
      idempotencyKey,
      idempotencyKeyExpiresAt,
      timeout,
      tags,
      standaloneResidency,
      standaloneShardKey,
      standaloneStoreEligible,
    });
  }

  /** Creates a BATCH waitpoint and blocks the parent on it. Returns null if it already exists. */
  async blockRunWithCreatedBatch({
    runId,
    batchId,
    environmentId,
    projectId,
    organizationId,
    tx,
  }: {
    runId: string;
    batchId: string;
    environmentId: string;
    projectId: string;
    organizationId: string;
    tx?: PrismaClientOrTransaction;
  }): Promise<Waitpoint | null> {
    if (
      this.waitpointSystem.isStoreRoutingWired &&
      (await this.waitpointSystem.isStoreRoutingEnabled(organizationId))
    ) {
      const native = await this.waitpointSystem.blockRunWithNativeBatch({
        runId,
        batchId,
        environmentId,
        projectId,
        organizationId,
      });
      if (native !== undefined) return native;
    }
    refusePostgresWaitpointOnMemoryDbAnchor(batchId);
    const createWaitpointInput: Parameters<RunStore["createWaitpoint"]>[0] = {
      data: {
        // From the batch, not the blocked run: the create passes only completedByBatchId,
        // which is the owner the router validates against.
        ...mintWaitpointIdFor(batchId),
        type: "BATCH",
        idempotencyKey: batchId,
        userProvidedIdempotencyKey: false,
        completedByBatchId: batchId,
        environmentId,
        projectId,
      },
    };
    if (await this.waitpointSystem.isWaitpointStoreEnabled(organizationId)) {
      return this.waitpointSystem.withLegacyRegistrationLock(runId, organizationId, async () => {
        try {
          const waitpoint = await this.runStore.createWaitpoint(createWaitpointInput, tx);

          await this.blockRunWithWaitpoint({
            runId,
            waitpoints: waitpoint.id,
            projectId,
            organizationId,
            batch: { id: batchId },
            // No tx: the block edge routes to the run's owning DB, not the control-plane tx.
          });

          return waitpoint;
        } catch (error) {
          if (error instanceof Prisma.PrismaClientKnownRequestError) {
            // duplicate idempotency key
            if (error.code === "P2002") {
              return null;
            } else {
              throw error;
            }
          }
          throw error;
        }
      });
    }

    try {
      const waitpoint = await this.runStore.createWaitpoint(createWaitpointInput, tx);

      await this.blockRunWithWaitpoint({
        runId,
        waitpoints: waitpoint.id,
        projectId,
        organizationId,
        batch: { id: batchId },
        // No tx: the block edge routes to the run's owning DB, not the control-plane tx.
      });

      return waitpoint;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === "P2002") {
          return null;
        } else {
          throw error;
        }
      }
      throw error;
    }
  }

  async tryCompleteBatch({
    batchId,
    organizationId,
  }: {
    batchId: string;
    organizationId?: string;
  }): Promise<void> {
    return this.batchSystem.scheduleCompleteBatch({ batchId, organizationId });
  }

  /** Fails a batch that phase 2 never sealed, and resumes its waiting parent with an error. */
  async expireBatch({
    batchId,
    organizationId,
  }: {
    batchId: string;
    organizationId?: string;
  }): Promise<void> {
    return this.batchSystem.expireBatch({ batchId, organizationId });
  }

  /** Schedules the seal-timeout reaper. Only a batch that blocks a parent needs it. */
  async scheduleExpireBatch({
    batchId,
    availableAt,
    organizationId,
  }: {
    batchId: string;
    organizationId?: string;
    availableAt: Date;
  }): Promise<void> {
    return this.batchSystem.scheduleExpireBatch({ batchId, availableAt, organizationId });
  }

  //MARK: - BatchQueue

  setBatchProcessItemCallback(callback: ProcessBatchItemCallback): void {
    this.batchQueue.onProcessItem(callback);
    if (this.batchQueueConsumersEnabled) {
      this.batchQueue.start();
    }
  }

  setBatchCompletionCallback(callback: BatchCompletionCallback): void {
    this.batchQueue.onBatchComplete(callback);
  }

  async getBatchQueueRemainingCount(batchId: string): Promise<number> {
    return this.batchQueue.getBatchRemainingCount(batchId);
  }

  /** Live batch progress from Redis, so the UI does not query the database. */
  async getBatchQueueProgress(batchId: string): Promise<{
    successCount: number;
    failureCount: number;
    processedCount: number;
  } | null> {
    return this.batchQueue.getBatchProgress(batchId);
  }

  //MARK: - Two-phase batch API

  /** Phase 1: stores batch metadata with no items. Items follow through `enqueueBatchItem`. */
  async initializeBatch(options: InitializeBatchOptions): Promise<void> {
    return this.batchQueue.initializeBatch(options);
  }

  /** Phase 2: adds one item. `enqueued` is false when the item was a duplicate. */
  async enqueueBatchItem(
    batchId: string,
    envId: string,
    itemIndex: number,
    item: BatchItem
  ): Promise<{ enqueued: boolean }> {
    return this.batchQueue.enqueueBatchItem(batchId, envId, itemIndex, item);
  }

  async getBatchEnqueuedCount(batchId: string): Promise<number> {
    return this.batchQueue.getEnqueuedCount(batchId);
  }

  /** Native DATETIME read for callers that already selected that storage identity. */
  async getStoreDateTimeWaitpoint(params: {
    environmentId: string;
    projectId: string;
    waitpointId: string;
    organizationId?: string;
  }): Promise<Waitpoint | null> {
    return this.waitpointSystem.readExistingStoreDateTimeWaitpoint(params);
  }

  /** Scoped native token subscription history, in fixed-size ID pages. */
  async getStoreWaitpointRelatedRunIds(params: {
    waitpointId: string;
    environmentId: string;
    projectId: string;
    organizationId?: string;
    cursor?: string;
  }): Promise<{ runIds: string[]; nextCursor?: string }> {
    return this.waitpointSystem.readStoreWaitpointRelatedRunIds(params);
  }

  /** Up to `limit` of a native token's history run ids from one store read, for approval checks. */
  async getStoreWaitpointRelatedRunIdsSnapshot(params: {
    waitpointId: string;
    environmentId: string;
    projectId: string;
    organizationId?: string;
    limit: number;
  }): Promise<string[]> {
    return this.waitpointSystem.readStoreWaitpointRelatedRunIdsSnapshot(params);
  }

  /**
   * Ids of the waitpoints the run is blocked on now (not yet completed), from both stores.
   * An organization without the waitpoint store gets [] after the flag check and nothing else.
   */
  async getStoreRunBlockingWaitpointIds({
    runId,
    organizationId,
  }: {
    runId: string;
    organizationId: string;
  }): Promise<string[]> {
    if (!(await this.waitpointSystem.isStoreRoutingEnabled(organizationId))) return [];
    const edges = await this.waitpointSystem.readRunBlockState(runId, organizationId);
    return edges.flatMap((edge) =>
      edge.waitpoint.status === "PENDING" ? [edge.waitpoint.id] : []
    );
  }

  async readExistingStoreDateTimeWaitpointByKey(params: {
    runId?: string;
    environmentId: string;
    projectId: string;
    organizationId?: string;
    idempotencyKey: string;
    standaloneResidency?: "NEW" | "LEGACY";
    standaloneShardKey?: ShardKey;
    standaloneStoreEligible?: boolean;
  }): Promise<Waitpoint | null> {
    return this.waitpointSystem.readExistingStoreDateTimeWaitpointByKey(params);
  }

  /**
   * Prevents a run from continuing until the waitpoint is completed.
   */
  async blockRunWithWaitpoint({
    runId,
    waitpoints,
    projectId,
    organizationId,
    timeout,
    spanIdToComplete,
    batch,
    workerId,
    runnerId,
    expectedEnvironmentId,
    blockOperation,
    tx,
  }: {
    runId: string;
    waitpoints: string | string[];
    projectId: string;
    organizationId: string;
    timeout?: Date;
    spanIdToComplete?: string;
    batch?: { id: string; index?: number };
    workerId?: string;
    runnerId?: string;
    // An environment the blocked run MUST belong to. A public route passes its authenticated env so a
    // caller cannot block a run from another org/project/env: the run's snapshot read is scoped to this
    // id and yields nothing (404) for a foreign run, before any edge is registered. Omitted by trusted
    // internal callers.
    expectedEnvironmentId?: string;
    // Use the block ID and cycle anchor captured by the caller.
    // Required for MemoryDB waits; ignored for Postgres waits.
    blockOperation?: {
      id: string;
      absorptionId: string;
      cycleAnchor: string;
      expectedPreviousBlockId?: string;
    };
    tx?: PrismaClientOrTransaction;
  }): Promise<TaskRunExecutionSnapshot> {
    return this.waitpointSystem.blockRunWithWaitpoint({
      runId,
      waitpoints,
      projectId,
      organizationId,
      timeout,
      spanIdToComplete,
      batch,
      workerId,
      runnerId,
      expectedEnvironmentId,
      blockOperation,
      tx,
    });
  }

  /**
   * Blocks a parent on an idempotency-cached run's waitpoint. Returns the run the request resolves
   * to: the cached run, or the run that already holds the native batch position it targets.
   */
  async blockRunWithCachedRun({
    cachedRun,
    ...params
  }: Parameters<RunEngine["blockRunWithWaitpoint"]>[0] & { cachedRun: TaskRun }): Promise<TaskRun> {
    const block = () => this.waitpointSystem.blockRunWithWaitpoint(params);
    try {
      const waitpointId = [params.waitpoints].flat()[0]!;
      if (
        classifyWaitpointCoordinator(waitpointId) === "store" &&
        (await this.waitpointSystem.isStoreRoutingEnabled(params.organizationId))
      ) {
        await this.#admitStoreChild(cachedRun.id, block);
      } else {
        await block();
      }
      return cachedRun;
    } catch (error) {
      return this.#batchPositionOwnerRun(error, params.runId);
    }
  }

  /** Completes a waitpoint and unblocks every run it no longer blocks. Safe against races. */
  async completeWaitpoint({
    id,
    output,
    armGuard,
    organizationId,
    onlyIfPending,
  }: {
    id: string;
    output?: {
      value: string;
      type?: string;
      isError: boolean;
    };
    /**
     * Arms the durable write-ahead completion guard. Defaults to false. The webapp's
     * completionGuard sets it only for an organisation whose waiter reads ask the in-memory run store.
     */
    armGuard?: boolean;
    /**
     * The waitpoint's organization, from the completing caller's context. Threaded onto each blocked
     * run's `continueRunIfUnblocked` so the delayed continuation routes MemoryDB by the run's org
     * without a per-completion lookup. Optional: a caller without it stays conservative.
     */
    organizationId?: string;
    /** Internal DATETIME token/deadline compatibility; preserves the first completion. */
    onlyIfPending?: boolean;
  }): Promise<Waitpoint> {
    // Guard first, so an unclassifiable id fails here instead of applying locally. Do not branch
    // on decision.store: waitpointSystem.completeWaitpoint does the store routing.
    const guard = this.options.crossSeamGuard;
    if (guard) {
      await guard({ waitpointId: id, routeKind: "RESUME_TOKEN" });
    }
    return this.waitpointSystem.completeWaitpoint({
      id,
      output,
      armGuard: armGuard ?? false,
      organizationId,
      onlyIfPending,
    });
  }

  /**
   * Gets or creates the run's waitpoint, for a late triggerAndWait caller on a debounced or
   * idempotent run. For a completed run, the new waitpoint completes at once with its output.
   */
  async getOrCreateRunWaitpoint({
    runId,
    projectId,
    environmentId,
    blockingParentRunId,
    organizationId,
    blockingViaBatch,
    blockingBatchId,
  }: {
    runId: string;
    projectId: string;
    environmentId: string;
    /** The late-waiting parent whose residency decides a new mint. Absent ⇒ a new mint stays legacy. */
    blockingParentRunId?: string;
    organizationId?: string;
    /** The parent waits through a batch, whose header fixes new child storage. */
    blockingViaBatch?: boolean;
    blockingBatchId?: string;
  }): Promise<Waitpoint> {
    return this.waitpointSystem.getOrCreateRunWaitpoint({
      runId,
      projectId,
      environmentId,
      blockingParentRunId,
      organizationId,
      blockingViaBatch,
      blockingBatchId,
    });
  }

  /** Called after the CPU/memory checkpoint already exists in checkpoint storage. */
  async createCheckpoint({
    runId,
    snapshotId,
    checkpoint,
    workerId,
    runnerId,
    environmentId,
    tx,
  }: {
    runId: string;
    snapshotId: string;
    checkpoint: CheckpointInput;
    workerId?: string;
    runnerId?: string;
    environmentId?: string;
    tx?: PrismaClientOrTransaction;
  }): Promise<CreateCheckpointResult> {
    return this.checkpointSystem.createCheckpoint({
      runId,
      snapshotId,
      checkpoint,
      workerId,
      runnerId,
      environmentId,
      tx,
    });
  }

  /** Called when a run restored from a checkpoint is ready to execute again. */
  async continueRunExecution({
    runId,
    snapshotId,
    workerId,
    runnerId,
    environmentId,
    tx,
  }: {
    runId: string;
    snapshotId: string;
    workerId?: string;
    runnerId?: string;
    environmentId?: string;
    tx?: PrismaClientOrTransaction;
  }): Promise<ContinueRunExecutionResult> {
    return this.checkpointSystem.continueRunExecution({
      runId,
      snapshotId,
      workerId,
      runnerId,
      environmentId,
      tx,
    });
  }

  /**
   * Called by the dequeuing worker when a restore or cold start did not start.
   * - `requeue`: gives the run back, with the same checkpoint for a restore.
   * - `fail`: fails the attempt as a lost checkpoint. Restores only.
   * - `fallback`: requeues a cold start onto `fallbackWorkerQueue(current)`, or in place if that
   *   returns none.
   * Returns a conflict if `snapshotId` is no longer the current one, or if `servesWorkerQueue`
   * rejects both the run's worker queue and, for a restore, the queue it was published on.
   */
  async reportRestoreOutcome({
    runId,
    snapshotId,
    outcome,
    reason,
    message,
    workerId,
    runnerId,
    environmentId,
    fallbackWorkerQueue,
    servesWorkerQueue,
  }: {
    runId: string;
    snapshotId: string;
    outcome: RestoreOutcome;
    reason: string;
    message?: string;
    workerId?: string;
    runnerId?: string;
    environmentId?: string;
    fallbackWorkerQueue?: (workerQueue: string) => string | undefined;
    servesWorkerQueue?: (workerQueue: string) => boolean;
  }): Promise<RestoreOutcomeResult> {
    return this.runAttemptSystem.reportRestoreOutcome({
      runId,
      snapshotId,
      outcome,
      reason,
      message,
      workerId,
      runnerId,
      environmentId,
      fallbackWorkerQueue,
      servesWorkerQueue,
    });
  }

  /**
   * Requeues a run whose worker never started it, while `snapshotId` is still its dequeued
   * PENDING_EXECUTING snapshot. Each release counts against the queue's dequeue budget and delays
   * the run by the queue's backoff, as the pending execution timeout does.
   */
  async releaseRun({
    runId,
    snapshotId,
    reason,
    workerId,
    runnerId,
    environmentId,
    servesWorkerQueue,
  }: {
    runId: string;
    snapshotId: string;
    reason: string;
    workerId?: string;
    runnerId?: string;
    environmentId?: string;
    servesWorkerQueue?: (workerQueue: string) => boolean;
  }): Promise<ReleaseRunResult> {
    return this.runAttemptSystem.releaseRun({
      runId,
      snapshotId,
      reason,
      workerId,
      runnerId,
      environmentId,
      servesWorkerQueue,
    });
  }

  /**
  Signals that the run still executes. Without heartbeats the run stalls and recovery starts.
  @returns The ExecutionResult, which can name a different snapshot.
  */
  async heartbeatRun({
    runId,
    snapshotId,
    organizationId,
    environmentId,
    workerId,
    runnerId,
    tx,
  }: {
    runId: string;
    snapshotId: string;
    organizationId?: string;
    environmentId?: string;
    workerId?: string;
    runnerId?: string;
    tx?: PrismaClientOrTransaction;
  }): Promise<ExecutionResult> {
    return this.executionSnapshotSystem.heartbeatRun({
      runId,
      snapshotId,
      organizationId,
      environmentId,
      workerId,
      runnerId,
      tx,
    });
  }

  async getRunExecutionData({
    runId,
    environmentId,
    organizationId,
    tx,
  }: {
    runId: string;
    environmentId?: string;
    organizationId?: string;
    tx?: PrismaClientOrTransaction;
  }): Promise<RunExecutionData | null> {
    const prisma = tx ?? this.prisma;
    try {
      const snapshot = await getLatestExecutionSnapshot(
        prisma,
        runId,
        this.runStore,
        environmentId,
        organizationId
      );
      return executionDataFromSnapshot(snapshot);
    } catch (e) {
      // Rethrown, not null, so the route can answer a retriable 503.
      if (isPendingUnitInProgress(e)) {
        this.logger.warn("getRunExecutionData: pending unit transaction in progress, retriable", {
          runId,
        });
        throw e;
      }
      if (e instanceof SnapshotStateExpiredError || isLatestSnapshotNotFound(e)) {
        // Read the replica: lag can only leave the row non-final, which keeps the failure.
        const where = {
          id: runId,
          ...(environmentId ? { runtimeEnvironmentId: environmentId } : {}),
        };
        const select = {
          id: true,
          status: true,
          annotations: true,
          attemptNumber: true,
          completedAt: true,
          updatedAt: true,
        } satisfies Prisma.TaskRunSelect;
        const run = tx
          ? await this.runStore.findRun(where, { select }, tx)
          : await this.#findRunPreferReplica(where, select);
        if (run && isExpiredSnapshotOfFinishedRun(e, run)) {
          return executionDataFromFinishedRun(run);
        }
      }
      this.logger.error("Failed to getRunExecutionData", {
        message: e instanceof Error ? e.message : e,
      });
      return null;
    }
  }

  async resolveTaskRunContext(runId: string): Promise<TaskRunContext> {
    return this.runAttemptSystem.resolveTaskRunContext(runId);
  }

  /** Throws `ExecutionSnapshotNotFoundError` when the since snapshot does not exist for this run. */
  async getSnapshotsSince({
    runId,
    snapshotId,
    environmentId,
    organizationId,
    tx,
  }: {
    runId: string;
    snapshotId: string;
    environmentId?: string;
    organizationId?: string;
    tx?: PrismaClientOrTransaction;
  }): Promise<RunExecutionData[] | null> {
    const useReplica =
      !tx &&
      this.options.readReplicaSnapshotsSinceEnabled === true &&
      this.readOnlyPrisma !== this.prisma;
    const prisma = tx ?? (useReplica ? this.readOnlyPrisma : this.prisma);

    const query = async (
      client: PrismaClientOrTransaction,
      repairClient?: PrismaClientOrTransaction
    ) => {
      const snapshots = await getExecutionSnapshotsSince(
        client,
        runId,
        snapshotId,
        this.runStore,
        repairClient,
        environmentId,
        organizationId,
        this.options.waitpointStoreEnabled
      );
      return snapshots.map(executionDataFromSnapshot);
    };

    try {
      // The primary repairs join rows the replica lacks, so a resume keeps its waitpoints.
      return await query(prisma, useReplica ? this.prisma : undefined);
    } catch (e) {
      if (useReplica && e instanceof ExecutionSnapshotNotFoundError) {
        // Replica lag: retry the replica once with jitter, then the writer. Only not-found gets
        // this, so other replica failures do not shift load to the writer.
        const { minMs, maxMs } = this.snapshotsSinceReplicaRetryDelay;
        if (maxMs > 0) {
          await setTimeout(minMs + Math.random() * Math.max(0, maxMs - minMs));
          try {
            const result = await query(this.readOnlyPrisma, this.prisma);
            this.snapshotsSinceReplicaMissCounter.add(1, { outcome: "replica_retry" });
            return result;
          } catch (replicaRetryError) {
            if (!(replicaRetryError instanceof ExecutionSnapshotNotFoundError)) {
              this.#rethrowIfSnapshotReadRetriable(replicaRetryError, runId, snapshotId);
              this.logger.error("Failed to getSnapshotsSince", {
                message:
                  replicaRetryError instanceof Error
                    ? replicaRetryError.message
                    : replicaRetryError,
                runId,
                snapshotId,
                failedDuring: "replica_retry",
              });
              return null;
            }
          }
        }

        try {
          const result = await query(this.prisma);
          this.snapshotsSinceReplicaMissCounter.add(1, { outcome: "primary" });
          this.logger.warn("getSnapshotsSince: snapshot not yet on replica, served from primary", {
            runId,
            snapshotId,
          });
          return result;
        } catch (retryError) {
          if (
            retryError instanceof ExecutionSnapshotNotFoundError &&
            !(await this.#isAgedOutRedisPrimaryRun(runId, environmentId, organizationId))
          ) {
            this.logger.error("getSnapshotsSince: since snapshot not found", {
              runId,
              snapshotId,
              failedDuring: "primary_fallback",
            });
            throw retryError;
          }
          this.#rethrowIfSnapshotReadRetriable(retryError, runId, snapshotId);
          this.logger.error("Failed to getSnapshotsSince", {
            message: retryError instanceof Error ? retryError.message : retryError,
            runId,
            snapshotId,
            failedDuring: "primary_fallback",
          });
          return null;
        }
      }

      // Logged apart from failed reads so it alerts on its own: runners only send snapshot IDs the
      // engine gave them, so a miss means a forged or corrupted request. Alerting matches this exact message.
      // An aged-out redis-primary run falls through to the expired-state handling below.
      if (
        e instanceof ExecutionSnapshotNotFoundError &&
        !(await this.#isAgedOutRedisPrimaryRun(runId, environmentId, organizationId))
      ) {
        this.logger.error("getSnapshotsSince: since snapshot not found", { runId, snapshotId });
        throw e;
      }
      this.#rethrowIfSnapshotReadRetriable(e, runId, snapshotId);
      this.logger.error("Failed to getSnapshotsSince", {
        message: e instanceof Error ? e.message : e,
        runId,
        snapshotId,
      });
      return null;
    }
  }

  // A finished run, flagged as born redis-primary, whose latest-snapshot read finds nothing: its
  // state and residency marker aged out. Before the marker could age out, its reads threw
  // SnapshotStateExpiredError. Only reached on a not-found; any failure here keeps the not-found.
  // Scoped like the caller's read, so another environment's request still gets a not-found.
  // Reads the replica: lag can only leave the row non-final or unflagged, which keeps the not-found.
  async #isAgedOutRedisPrimaryRun(
    runId: string,
    environmentId?: string,
    organizationId?: string
  ): Promise<boolean> {
    try {
      const run = await this.#findRunPreferReplica(
        { id: runId, ...(environmentId ? { runtimeEnvironmentId: environmentId } : {}) },
        { status: true, annotations: true }
      );
      if (!run || !isFinalRunStatus(run.status) || !hasRedisPrimaryBirth(run.annotations)) {
        return false;
      }
      await getLatestExecutionSnapshot(
        this.readOnlyPrisma,
        runId,
        this.runStore,
        environmentId,
        organizationId
      );
      return false;
    } catch (error) {
      return isLatestSnapshotNotFound(error);
    }
  }

  // Reads a run row from the replica. A replica error (not a miss) retries the writer, so a replica
  // outage cannot turn a finished run into an error. A miss stays a miss: no writer read for it.
  async #findRunPreferReplica<S extends Prisma.TaskRunSelect>(
    where: Prisma.TaskRunWhereInput,
    select: S
  ): Promise<Prisma.TaskRunGetPayload<{ select: S }> | null> {
    try {
      return await this.runStore.findRun(where, { select }, this.readOnlyPrisma);
    } catch (error) {
      if (this.readOnlyPrisma === this.prisma) throw error;
      this.logger.warn("Run row read failed on the replica, retrying on the writer", {
        message: error instanceof Error ? error.message : String(error),
      });
      return this.runStore.findRun(where, { select }, this.prisma);
    }
  }

  // Retriable reads are rethrown so the route answers 503. Only the pending-unit commit race leaves
  // "Failed to getSnapshotsSince" (which alerting matches): other retriable reasons, such as a
  // quarantine or a dangling cycle, may not clear on retry and must stay alertable.
  #rethrowIfSnapshotReadRetriable(error: unknown, runId: string, snapshotId: string) {
    if (!(error instanceof SnapshotReadUnavailableError && error.retriable)) return;
    if (error.reason === PENDING_UNIT_IN_PROGRESS_REASON) {
      this.logger.warn("getSnapshotsSince: pending unit transaction in progress, retriable", {
        runId,
        snapshotId,
      });
    } else {
      this.logger.error("Failed to getSnapshotsSince", {
        message: error.message,
        runId,
        snapshotId,
        retriable: true,
      });
    }
    throw error;
  }

  async registerRacepointForRun({ runId, waitInterval }: { runId: string; waitInterval: number }) {
    return this.raceSimulationSystem.registerRacepointForRun({ runId, waitInterval });
  }

  async migrateLegacyMasterQueues() {
    const workerGroups = await this.prisma.workerInstanceGroup.findMany({
      where: {
        type: "MANAGED",
      },
      select: {
        id: true,
        name: true,
        masterQueue: true,
      },
    });

    this.logger.info("Migrating legacy master queues", {
      workerGroups,
    });

    for (const workerGroup of workerGroups) {
      this.logger.info("Migrating legacy master queue", {
        workerGroupId: workerGroup.id,
        workerGroupName: workerGroup.name,
        workerGroupMasterQueue: workerGroup.masterQueue,
      });

      await this.runQueue.migrateLegacyMasterQueue(workerGroup.masterQueue);

      this.logger.info("Migrated legacy master queue", {
        workerGroupId: workerGroup.id,
        workerGroupName: workerGroup.name,
        workerGroupMasterQueue: workerGroup.masterQueue,
      });
    }
  }

  /**
   * Shuts the engine down once and attempts every operation. Resolves even if some fail, unless
   * `rejectOnFailure` is set: then it rejects with an `AggregateError`, so a caller that owns a
   * resource the engine writes to can keep it open while a component may still use it.
   */
  quit(options?: { rejectOnFailure?: boolean }): Promise<void> {
    this.quitGate ??= createShutdownGate(() => this.#quit());
    return this.quitGate(options);
  }

  private waitpointFanout?: WaitpointFanoutWorker;

  async #quit(): Promise<RunEngineShutdownFailure[]> {
    this.workerQueueObserverAbortController?.abort();

    const failures = await executeShutdownPhases(
      engineShutdownPhases({
        runQueueQuit: () => this.runQueue.quit(),
        workerStop: async () => {
          try {
            await this.worker.stop();
          } finally {
            await this.waitpointFanout?.dispose();
          }
        },
        ttlWorkerStop: () => this.ttlWorker.stop(),
        batchQueueClose: () => this.batchQueue.close(),
        runLockQuit: () => this.runLock.quit(),
        debounceSystemQuit: () => this.debounceSystem.quit(),
        // Redlock owns and closes this client. Do not QUIT twice. Disconnect only if still open.
        runLockRedisDisconnect: async () => {
          if (this.runLockRedis.status === "end") return;
          this.runLockRedis.disconnect();
        },
      }),
      ({ operation, error }) => {
        this.logger.error("RunEngine shutdown operation failed", { operation, error });
      }
    );

    return failures;
  }

  async repairEnvironment(environment: AuthenticatedEnvironment, dryRun: boolean) {
    const runIds = await this.runQueue.getCurrentConcurrencyOfEnvironment(environment);

    return this.#repairRuns(runIds, dryRun, environment.organizationId);
  }

  async repairQueue(
    environment: AuthenticatedEnvironment,
    queue: string,
    dryRun: boolean,
    ignoreRunIds: string[]
  ) {
    const runIds = await this.runQueue.getCurrentConcurrencyOfQueue(environment, queue);

    const runIdsToRepair = runIds.filter((runId) => !ignoreRunIds.includes(runId));

    return this.#repairRuns(runIdsToRepair, dryRun, environment.organizationId);
  }

  /** Free the key and fail the run without retry; a retirement failure must not mask the cause. */
  async #retireUnblockedChild(
    run: TaskRun,
    organizationId: string,
    cause: unknown,
    // Store retirements of a never-run duplicate child raise no alert.
    silent = false
  ): Promise<boolean> {
    const [error] = await tryCatch(
      (async () => {
        if (run.idempotencyKey) {
          await this.runStore.clearIdempotencyKey({
            byId: { runId: run.id, idempotencyKey: run.idempotencyKey },
          });
        }
        await this.runAttemptSystem.systemFailure({
          runId: run.id,
          organizationId,
          error: {
            type: "INTERNAL_ERROR",
            code: "UNSPECIFIED_ERROR",
            message: "Parent registration failed after the child run was created",
          },
          ...(silent ? { suppressAlerts: true } : {}),
        });
      })()
    );
    if (error) {
      this.logger.error("Failed to retire a child run whose parent registration failed", {
        runId: run.id,
        error,
        cause,
      });
    }
    return !error;
  }

  /**
   * Retire a store batch child its parent refused, under the child's run lock that a cached attach
   * also takes. A child another run waits on, or may be registering on, is left to its recovery,
   * which publishes it. A retired child must never be admitted later by its own recovery.
   */
  async #retireUnadmittedStoreChild(
    run: TaskRun,
    cause: unknown,
    c: { organizationId: string; parentRunId: string; waitpointId: string; batchIndex?: number }
  ): Promise<void> {
    const [error] = await tryCatch(
      this.runLock.lock("retireStoreWaitpointChild", [run.id], async () => {
        const awaited = await this.waitpointSystem
          .isChildAwaited(c.parentRunId, c.waitpointId, c.batchIndex)
          .catch(() => true);
        if (awaited) return;
        if (await this.#retireUnblockedChild(run, c.organizationId, cause, true))
          await this.worker.ack(`recoverRunWaitpoint:${run.id}`);
      })
    );
    if (error)
      this.logger.warn("Left an unadmitted store child to its recovery", { runId: run.id, error });
  }

  /**
   * Admit a store child under its own run lock, which its recovery also holds while it decides to
   * retire a never-published child. A retired child is never admitted: the caller retries.
   */
  async #admitStoreChild<T>(childRunId: string, admit: () => Promise<T>): Promise<T> {
    return this.runLock.lock("admitStoreWaitpointChild", [childRunId], async () => {
      const child = await this.runStore.findRunOnPrimary(
        { id: childRunId },
        { select: { status: true } }
      );
      if (child?.status === "SYSTEM_FAILURE") {
        throw new ServiceValidationError(
          "The child run was retired before its parent could wait on it. Retry the trigger.",
          503
        );
      }
      return admit();
    });
  }

  /** The run holding the batch position `error` was refused for; rethrows any other error. */
  async #batchPositionOwnerRun(error: unknown, parentRunId: string): Promise<TaskRun> {
    const ownerWaitpointId = batchPositionOwner(error);
    if (!ownerWaitpointId) throw error;
    const runId = await this.waitpointSystem.batchPositionOwnerRunId(ownerWaitpointId, parentRunId);
    const run = runId ? await this.runStore.findRunOnPrimary({ id: runId }) : null;
    if (!run) throw error;
    return run;
  }

  async #repairRuns(runIds: string[], dryRun: boolean, organizationId: string) {
    if (runIds.length === 0) {
      return {
        runIds,
        repairs: [],
        dryRun,
      };
    }

    const repairs = await pMap(
      runIds,
      async (runId) => {
        return this.#repairRun(runId, dryRun, organizationId);
      },
      { concurrency: 5 }
    );

    return {
      runIds,
      repairs,
      dryRun,
    };
  }

  /**
   * Enqueues the `repairSnapshot` job. It shares the job id and availableAt of `#repairRun`, so
   * one run never gets two repairs and neither enqueue changes the delay.
   */
  async enqueueSnapshotRepair(payload: {
    runId: string;
    snapshotId: string;
    executionStatus: string;
  }): Promise<boolean> {
    return this.worker.enqueueOnce({
      id: `repair-in-progress-run:${payload.runId}`,
      job: "repairSnapshot",
      payload,
      availableAt: new Date(Date.now() + this.repairSnapshotTimeoutMs),
    });
  }

  async #repairRun(runId: string, dryRun: boolean, organizationId: string) {
    const { snapshot, finishedRun } = await getLatestExecutionSnapshotOrFinishedRun(
      this.prisma,
      runId,
      this.runStore,
      organizationId,
      { id: true },
      { skipCompletedWaitpoints: true }
    );
    if (finishedRun) {
      // Finished with expired snapshot state: any concurrency slot it holds has leaked.
      this.logger.warn("RunEngine.repairRun: snapshot state expired, run already finished", {
        runId,
      });

      if (!dryRun) {
        await this.worker.enqueueOnce({
          id: `repair-in-progress-run:${runId}`,
          job: "repairSnapshot",
          payload: { runId, snapshotId: null, executionStatus: "FINISHED" },
          availableAt: new Date(Date.now() + this.repairSnapshotTimeoutMs),
        });
      }

      return {
        action: "repairSnapshot",
        runId,
        snapshotStatus: "FINISHED",
        snapshotId: null,
      };
    }

    if (
      snapshot.executionStatus === "QUEUED" ||
      snapshot.executionStatus === "SUSPENDED" ||
      snapshot.executionStatus === "FINISHED"
    ) {
      if (!dryRun) {
        await this.worker.enqueueOnce({
          id: `repair-in-progress-run:${runId}`,
          job: "repairSnapshot",
          payload: { runId, snapshotId: snapshot.id, executionStatus: snapshot.executionStatus },
          availableAt: new Date(Date.now() + this.repairSnapshotTimeoutMs),
        });
      }

      return {
        action: "repairSnapshot",
        runId,
        snapshotStatus: snapshot.executionStatus,
        snapshotId: snapshot.id,
      };
    }

    return {
      action: "ignore",
      runId,
      snapshotStatus: snapshot.executionStatus,
      snapshotId: snapshot.id,
    };
  }

  async generateEnvironmentReport(
    environment: AuthenticatedEnvironment,
    queues: ReportableQueue[],
    verbose: boolean
  ) {
    const [
      concurrencyLimit,
      concurrencyLimitWithBurstFactor,
      currentDequeued,
      currentConcurrency,
      burstFactor,
    ] = await Promise.all([
      this.runQueue.getEnvConcurrencyLimit(environment),
      this.runQueue.getEnvConcurrencyLimitWithBurstFactor(environment),
      this.runQueue.currentConcurrencyOfEnvironment(environment),
      this.runQueue.operationalCurrentConcurrencyOfEnvironment(environment),
      this.runQueue.getEnvConcurrencyBurstFactor(environment),
    ]);

    const envMetrics = {
      envCurrent: currentConcurrency,
      envLimit: concurrencyLimit,
      envLimitWithBurst: concurrencyLimitWithBurstFactor,
      burstFactor,
    };

    const envAnalysis = analyzeEnvironment(envMetrics);

    const queueReports = await pMap(
      queues,
      async (queue) => {
        return this.#generateReportForQueue(environment, queue, envMetrics, verbose);
      },
      { concurrency: 5 }
    );

    return {
      concurrencyLimit: {
        value: concurrencyLimit,
        key: verbose ? this.runQueue.keys.envConcurrencyLimitKey(environment) : undefined,
      },
      concurrencyLimitWithBurstFactor: {
        value: concurrencyLimitWithBurstFactor,
        key: verbose
          ? this.runQueue.keys.envConcurrencyLimitBurstFactorKey(environment)
          : undefined,
      },
      currentDequeued: {
        value: currentDequeued,
        key: verbose ? this.runQueue.keys.envCurrentDequeuedKey(environment) : undefined,
        label: "Env current dequeued, this is what is displayed to the user",
      },
      currentConcurrency: {
        value: currentConcurrency,
        key: verbose ? this.runQueue.keys.envCurrentConcurrencyKey(environment) : undefined,
        label:
          "Env current concurrency, this is what is used to determine if the environment can be dequeued from",
      },
      analysis: envAnalysis,
      queues: queueReports,
    };
  }

  async #generateReportForQueue(
    environment: AuthenticatedEnvironment,
    queue: ReportableQueue,
    envMetrics: EnvInputs,
    verbose: boolean
  ) {
    const currentConcurrency = await this.runQueue.currentConcurrencyOfQueue(
      environment,
      queue.name
    );
    const currentDequeued = await this.runQueue.currentDequeuedOfQueue(environment, queue.name);
    const concurrencyLimit = await this.runQueue.getQueueConcurrencyLimit(environment, queue.name);
    const messagesDueCount = await this.runQueue.lengthOfQueueAvailableMessages(
      environment,
      queue.name
    );

    const queueAnalysis = analyzeQueue({
      paused: queue.paused === true,
      envLimit: envMetrics.envLimit,
      envLimitWithBurst: envMetrics.envLimitWithBurst,
      queueLimit: typeof concurrencyLimit === "number" ? concurrencyLimit : undefined,
      queueCurrent: currentConcurrency,
      envCurrent: envMetrics.envCurrent,
      dueCount: messagesDueCount,
    });

    return {
      name: queue.name,
      friendlyId: queue.friendlyId,
      type: queue.type,
      paused: queue.paused,
      dbConcurrencyLimit: queue.concurrencyLimit,
      key: this.runQueue.keys.queueKey(environment, queue.name),
      analysis: queueAnalysis,
      concurrencyLimit: {
        value: typeof concurrencyLimit === "number" ? concurrencyLimit : null,
        key: verbose
          ? this.runQueue.keys.queueConcurrencyLimitKey(environment, queue.name)
          : undefined,
      },
      currentConcurrency: {
        value: currentConcurrency,
        key: verbose
          ? this.runQueue.keys.queueCurrentConcurrencyKey(environment, queue.name)
          : undefined,
      },
      currentDequeued: {
        value: currentDequeued,
        key: verbose
          ? this.runQueue.keys.queueCurrentDequeuedKey(environment, queue.name)
          : undefined,
      },
    };
  }

  /**
   * A production stall is guessed to be an OOM when the runtime cannot report one. The microVM
   * lane reports its kills, so its stalls can be excluded from the guess.
   */
  async #treatStallAsOOM(runId: string, prisma: PrismaClientOrTransaction): Promise<boolean> {
    if (!this.options.treatProductionExecutionStallsAsOOM) {
      return false;
    }
    if (!this.options.microVmExecutionStallsAsOOMDisabled) {
      return true;
    }
    const run = await this.runStore.findRun(
      { id: runId },
      { select: { annotations: true } },
      prisma
    );
    return WorkerStampAnnotations.safeParse(run?.annotations).data?.workerLane !== "microvm";
  }

  async #handleStalledSnapshot({
    runId,
    snapshotId,
    restartAttempt,
    tx,
  }: {
    runId: string;
    snapshotId: string;
    restartAttempt?: number;
    tx?: PrismaClientOrTransaction;
  }) {
    const prisma = tx ?? this.prisma;
    return await this.runLock.lock("handleStalledSnapshot", [runId], async () => {
      const latest =
        resolveShard(runId) === MEMORYDB_SHARD_KEY
          ? await getLatestExecutionSnapshotOrFinishedRun(prisma, runId, this.runStore, undefined, {
              id: true,
            })
          : {
              snapshot: await getLatestExecutionSnapshot(prisma, runId, this.runStore),
              finishedRun: null,
            };
      if (latest.finishedRun) {
        this.logger.log(
          "RunEngine.#handleStalledSnapshot() run finished and its snapshot state expired, stopping the heartbeat.",
          { runId, snapshotId }
        );
        return;
      }
      const latestSnapshot = latest.snapshot;
      if (latestSnapshot.id !== snapshotId) {
        this.logger.log(
          "RunEngine.#handleStalledSnapshot() no longer the latest snapshot, stopping the heartbeat.",
          {
            runId,
            snapshotId,
            latestSnapshotId: latestSnapshot.id,
            latestSnapshotExecutionStatus: latestSnapshot.executionStatus,
          }
        );

        return;
      }

      this.logger.log("RunEngine.#handleStalledSnapshot() handling stalled snapshot", {
        runId,
        snapshotId: latestSnapshot.id,
        executionStatus: latestSnapshot.executionStatus,
        environmentType: latestSnapshot.environmentType,
        organizationId: latestSnapshot.organizationId,
        projectId: latestSnapshot.projectId,
        environmentId: latestSnapshot.environmentId,
      });

      switch (latestSnapshot.executionStatus) {
        case "RUN_CREATED": {
          throw new NotImplementedError("There shouldn't be a heartbeat for RUN_CREATED");
        }
        case "QUEUED": {
          throw new NotImplementedError("There shouldn't be a heartbeat for QUEUED");
        }
        case "QUEUED_EXECUTING": {
          throw new NotImplementedError("There shouldn't be a heartbeat for QUEUED_EXECUTING");
        }
        case "PENDING_EXECUTING": {
          const run = await this.runStore.findRun({ id: runId }, prisma);

          if (!run) {
            this.logger.error(
              "RunEngine.#handleStalledSnapshot() PENDING_EXECUTING run not found",
              {
                runId,
                snapshotId: latestSnapshot.id,
                executionStatus: latestSnapshot.executionStatus,
              }
            );

            throw new Error(`Run ${runId} not found`);
          }

          const { wasRequeued } = await this.runAttemptSystem.tryNackAndRequeue({
            run,
            snapshotRoute: snapshotRouteFromSnapshot(latestSnapshot),
            previousSnapshot: latestSnapshot,
            environment: {
              id: latestSnapshot.environmentId,
              type: latestSnapshot.environmentType,
            },
            orgId: latestSnapshot.organizationId,
            projectId: latestSnapshot.projectId,
            checkpointId: latestSnapshot.checkpointId ?? undefined,
            checkpointStore: latestSnapshot.checkpointStore,
            completedWaitpoints: latestSnapshot.completedWaitpoints,
            batchId: latestSnapshot.batchId ?? undefined,
            error: {
              type: "INTERNAL_ERROR",
              code: "TASK_RUN_DEQUEUED_MAX_RETRIES",
              message: `Trying to create an attempt failed multiple times, exceeding how many times we retry.`,
            },
            tx: prisma,
          });

          // Not billingCache: it reports paid when billing is unreachable.
          this.pendingExecutingStallsCounter.add(1, {
            outcome: wasRequeued ? "requeued" : "dropped",
            environment_type: latestSnapshot.environmentType,
            plan_type: run.planType ?? "unknown",
          });
          break;
        }
        case "EXECUTING":
        case "EXECUTING_WITH_WAITPOINTS": {
          // The task already returned and its completion was refused: the process is not dead or
          // blocked, so say what happened. No retry, the task's code ran to its end once. Notes
          // are only written in "enforce" mode, so the other modes skip the read.
          const refusal =
            this.options.staleCompletionMode === "enforce"
              ? await this.staleCompletionNotes.read(runId)
              : undefined;
          if (
            refusal &&
            refusalExplainsStall({
              note: refusal,
              snapshot: latestSnapshot,
              timeoutMs: this.heartbeatTimeouts[latestSnapshot.executionStatus],
            })
          ) {
            this.logger.info(
              "RunEngine.#handleStalledSnapshot() stalled after a refused completion",
              {
                runId,
                snapshotId: latestSnapshot.id,
                postedSnapshotId: refusal.postedSnapshotId,
                refusedAtSnapshotId: refusal.latestSnapshotId,
              }
            );

            await this.runAttemptSystem.attemptFailed({
              runId,
              snapshotId: latestSnapshot.id,
              completion: { ok: false, id: runId, error: RETURNED_WHILE_RESUMING_ERROR },
              tx: prisma,
            });
            break;
          }

          // TODO: derive the retry delay from the run's retry settings.
          const retryDelay = 250;

          const timeoutDuration =
            latestSnapshot.executionStatus === "EXECUTING"
              ? formatDurationMilliseconds(this.heartbeatTimeouts.EXECUTING)
              : formatDurationMilliseconds(this.heartbeatTimeouts.EXECUTING_WITH_WAITPOINTS);

          // Dev runs do not retry: a dev stall almost always means the CLI quit.
          const shouldRetry = latestSnapshot.environmentType !== "DEVELOPMENT";
          const errorMessage =
            latestSnapshot.environmentType === "DEVELOPMENT"
              ? `Run timed out after ${timeoutDuration} due to missing heartbeats (sent every 30s). Check if your \`trigger.dev dev\` CLI is still running, or if CPU-heavy work is blocking the main thread.`
              : `Run timed out after ${timeoutDuration} due to missing heartbeats (sent every 30s). This typically happens when CPU-heavy work blocks the main thread.`;

          const taskStalledErrorCode =
            latestSnapshot.executionStatus === "EXECUTING"
              ? "TASK_RUN_STALLED_EXECUTING"
              : "TASK_RUN_STALLED_EXECUTING_WITH_WAITPOINTS";

          const error =
            latestSnapshot.environmentType === "DEVELOPMENT"
              ? ({
                  type: "INTERNAL_ERROR",
                  code: taskStalledErrorCode,
                  message: errorMessage,
                } satisfies TaskRunInternalError)
              : (await this.#treatStallAsOOM(runId, prisma))
                ? ({
                    type: "INTERNAL_ERROR",
                    code: "TASK_PROCESS_OOM_KILLED",
                    message: "Run was terminated due to running out of memory",
                  } satisfies TaskRunInternalError)
                : ({
                    type: "INTERNAL_ERROR",
                    code: taskStalledErrorCode,
                    message: errorMessage,
                  } satisfies TaskRunInternalError);

          await this.runAttemptSystem.attemptFailed({
            runId,
            snapshotId: latestSnapshot.id,
            completion: {
              ok: false,
              id: runId,
              error,
              retry: shouldRetry
                ? {
                    timestamp: Date.now() + retryDelay,
                    delay: retryDelay,
                  }
                : undefined,
            },
            forceRequeue: true,
            tx: prisma,
          });
          break;
        }
        case "SUSPENDED": {
          const result = await this.waitpointSystem.continueRunIfUnblocked({ runId });

          this.logger.info("handleStalledSnapshot SUSPENDED continueRunIfUnblocked", {
            runId,
            continuationStatus: result.status,
            reason: result.status === "skipped" ? result.reason : undefined,
            waitpointCount: "waitpoints" in result ? result.waitpoints.length : undefined,
            snapshotId: latestSnapshot.id,
          });

          switch (result.status) {
            case "blocked": {
              if (!this.options.suspendedHeartbeatRetriesConfig) {
                break;
              }

              if (result.waitpoints.length === 0) {
                this.logger.info("handleStalledSnapshot SUSPENDED blocked but no waitpoints", {
                  runId,
                  continuationStatus: result.status,
                  waitpointCount: result.waitpoints.length,
                  snapshotId: latestSnapshot.id,
                });
                break;
              }

              const hasRunOrBatchWaitpoints = result.waitpoints.some(
                (w) => w.type === "RUN" || w.type === "BATCH"
              );

              if (!hasRunOrBatchWaitpoints) {
                this.logger.info(
                  "handleStalledSnapshot SUSPENDED blocked but no run or batch waitpoints",
                  {
                    runId,
                    continuationStatus: result.status,
                    waitpointCount: result.waitpoints.length,
                    snapshotId: latestSnapshot.id,
                  }
                );
                break;
              }

              const initialDelayMs =
                this.options.suspendedHeartbeatRetriesConfig.initialDelayMs ?? 60_000;
              const $restartAttempt = (restartAttempt ?? 0) + 1;
              const maxDelayMs =
                this.options.suspendedHeartbeatRetriesConfig.maxDelayMs ?? 60_000 * 60 * 6;
              const factor = this.options.suspendedHeartbeatRetriesConfig.factor ?? 2;
              const maxCount = this.options.suspendedHeartbeatRetriesConfig.maxCount ?? 12;

              if ($restartAttempt >= maxCount) {
                this.logger.info(
                  "handleStalledSnapshot SUSPENDED blocked with waitpoints, max retries reached",
                  {
                    runId,
                    continuationStatus: result.status,
                    waitpointCount: result.waitpoints.length,
                    snapshotId: latestSnapshot.id,
                    restartAttempt: $restartAttempt,
                    maxCount,
                    config: this.options.suspendedHeartbeatRetriesConfig,
                  }
                );

                break;
              }

              const delayMs = Math.min(
                initialDelayMs * Math.pow(factor, $restartAttempt - 1),
                maxDelayMs
              );

              this.logger.info(
                "handleStalledSnapshot SUSPENDED blocked with waitpoints, restarting heartbeat",
                {
                  runId,
                  continuationStatus: result.status,
                  waitpointCount: result.waitpoints.length,
                  snapshotId: latestSnapshot.id,
                  delayMs,
                  restartAttempt: $restartAttempt,
                }
              );

              await this.executionSnapshotSystem.restartHeartbeatForRun({
                runId,
                organizationId: latestSnapshot.organizationId,
                delayMs,
                restartAttempt: $restartAttempt,
                tx,
              });
              break;
            }
            case "unblocked":
            case "skipped": {
              break;
            }
          }

          break;
        }
        case "PENDING_CANCEL": {
          // The worker never confirmed the cancel, so force it.
          await this.cancelRun({
            runId: latestSnapshot.runId,
            organizationId: latestSnapshot.organizationId,
            finalizeRun: true,
            tx,
          });
          break;
        }
        case "FINISHED": {
          throw new NotImplementedError("There shouldn't be a heartbeat for FINISHED");
        }
        case "DELAYED": {
          throw new NotImplementedError("There shouldn't be a heartbeat for DELAYED");
        }
        default: {
          assertNever(latestSnapshot.executionStatus);
        }
      }
    });
  }

  async #handleRepairSnapshot({
    runId,
    snapshotId,
    executionStatus,
  }: {
    runId: string;
    /** null for a finished run whose snapshot state had already expired. */
    snapshotId: string | null;
    executionStatus: string;
  }) {
    return await this.runLock.lock("handleRepairSnapshot", [runId], async () => {
      // This job repairs only the queue. The snapshot store and its pending recovery worker
      // repair snapshot state.
      const { snapshot: latestSnapshot, finishedRun } =
        await getLatestExecutionSnapshotOrFinishedRun(
          this.prisma,
          runId,
          this.runStore,
          undefined,
          {
            id: true,
            queue: true,
            concurrencyKey: true,
            runtimeEnvironmentId: true,
          },
          { skipCompletedWaitpoints: true }
        );
      if (finishedRun) {
        // Finished, whichever snapshot the job was queued from, so its slot has leaked.
        this.logger.warn("RunEngine.handleRepairSnapshot: snapshot state expired, run finished", {
          runId,
          snapshotId,
          repairExecutionStatus: executionStatus,
        });

        const env = await this.controlPlaneResolver.resolveEnv(finishedRun.runtimeEnvironmentId);
        if (!env) {
          this.logger.error("RunEngine.handleRepairSnapshot FINISHED environment not found", {
            runId,
          });
          return;
        }

        await this.#clearRunFromConcurrencySets({
          runId,
          orgId: env.organizationId,
          queue: finishedRun.queue,
          concurrencyKey: finishedRun.concurrencyKey ?? undefined,
          env: {
            id: env.id,
            type: env.type,
            project: { id: env.projectId },
            organization: { id: env.organizationId },
          },
        });
        return;
      }

      if (latestSnapshot.id !== snapshotId) {
        this.logger.log(
          "RunEngine.handleRepairSnapshot no longer the latest snapshot, stopping the repair.",
          {
            runId,
            snapshotId,
            latestSnapshotExecutionStatus: latestSnapshot.executionStatus,
            repairExecutionStatus: executionStatus,
          }
        );

        return;
      }

      switch (latestSnapshot.executionStatus) {
        case "EXECUTING":
        case "EXECUTING_WITH_WAITPOINTS":
        case "PENDING_CANCEL":
        case "PENDING_EXECUTING":
        case "QUEUED_EXECUTING":
        case "RUN_CREATED":
        case "DELAYED": {
          // The run is live, so the queue needs no repair.
          return;
        }
        case "QUEUED": {
          this.logger.log("RunEngine.handleRepairSnapshot QUEUED", {
            runId,
            snapshotId,
          });

          const gotRequeued = await this.runQueue.nackMessage({
            orgId: latestSnapshot.organizationId,
            environmentId: latestSnapshot.environmentId,
            messageId: runId,
          });

          if (!gotRequeued) {
            this.logger.error("RunEngine.handleRepairSnapshot QUEUED repair failed", {
              runId,
              snapshotId: latestSnapshot.id,
              executionStatus: latestSnapshot.executionStatus,
            });
          } else {
            this.logger.log("RunEngine.handleRepairSnapshot QUEUED repair successful", {
              runId,
              snapshotId: latestSnapshot.id,
              executionStatus: latestSnapshot.executionStatus,
            });
          }

          break;
        }
        case "FINISHED":
        case "SUSPENDED": {
          this.logger.log("RunEngine.handleRepairSnapshot SUSPENDED/FINISHED", {
            runId,
            snapshotId,
          });

          const taskRun = await this.runStore.findRun(
            { id: runId },
            {
              select: {
                queue: true,
                concurrencyKey: true,
              },
            },
            this.prisma
          );

          if (!taskRun) {
            this.logger.error(
              "RunEngine.handleRepairSnapshot SUSPENDED/FINISHED task run not found",
              {
                runId,
                snapshotId,
              }
            );
            return;
          }

          await this.#clearRunFromConcurrencySets({
            runId,
            orgId: latestSnapshot.organizationId,
            queue: taskRun.queue,
            concurrencyKey: taskRun.concurrencyKey ?? undefined,
            env: {
              id: latestSnapshot.environmentId,
              type: latestSnapshot.environmentType,
              project: {
                id: latestSnapshot.projectId,
              },
              organization: {
                id: latestSnapshot.organizationId,
              },
            },
          });

          break;
        }
        default: {
          assertNever(latestSnapshot.executionStatus);
        }
      }
    });
  }

  async #clearRunFromConcurrencySets(
    params: Parameters<RunQueue["clearMessageFromConcurrencySets"]>[0]
  ) {
    await this.runQueue.clearMessageFromConcurrencySets(params);
  }

  async #registerDebouncedRun({
    taskRun,
    environmentId,
    taskIdentifier,
    debounce,
    debounceClaimId,
  }: {
    taskRun: { id: string; delayUntil: Date | null };
    environmentId: string;
    taskIdentifier: string;
    debounce: { key: string };
    debounceClaimId: string | undefined;
  }) {
    if (!taskRun.delayUntil) {
      return;
    }

    const registered = await this.debounceSystem.registerDebouncedRun({
      runId: taskRun.id,
      environmentId,
      taskIdentifier,
      debounceKey: debounce.key,
      delayUntil: taskRun.delayUntil,
      claimId: debounceClaimId,
    });

    if (!registered) {
      this.logger.warn("trigger: lost debounce claim after creating run", {
        runId: taskRun.id,
        debounceKey: debounce.key,
        claimId: debounceClaimId,
      });
    }
  }

  #resolveMaxTtl(ttl: string | undefined): string | undefined {
    const maxTtl = this.options.defaultMaxTtl;

    if (!maxTtl) {
      return ttl;
    }

    if (!ttl) {
      return maxTtl;
    }

    const ttlMs = parseNaturalLanguageDurationInMs(ttl);
    const maxTtlMs = parseNaturalLanguageDurationInMs(maxTtl);

    if (maxTtlMs === undefined) {
      return ttl;
    }

    if (ttlMs === undefined) {
      return maxTtl;
    }

    return ttlMs <= maxTtlMs ? ttl : maxTtl;
  }

  async #concurrencySweeperCallback(
    runIds: string[],
    sweep?: ConcurrencySweep,
    completedAtOffsetMs: number = 1000 * 60 * 10
  ): Promise<Array<{ id: string; orgId: string; environmentId: string }>> {
    if (this.#strandedRunReclaimEnabled()) {
      const [reclaimError] = await tryCatch(this.#reclaimStrandedRuns(runIds, sweep));
      if (reclaimError) {
        if (sweep) sweep.incomplete = true;
        this.logger.error("Concurrency sweeper failed to reclaim stranded runs", {
          error: reclaimError,
        });
      }
    }

    const runs = await this.runStore.findRuns({
      where: {
        id: { in: boundedIn(runIds) },
        completedAt: {
          lte: new Date(Date.now() - completedAtOffsetMs),
        },
        organizationId: {
          not: null,
        },
        status: {
          in: boundedIn(getFinalRunStatuses()),
        },
      },
      select: {
        id: true,
        status: true,
        organizationId: true,
        runtimeEnvironmentId: true,
      },
    });

    for (const run of runs) {
      this.logger.info("Concurrency sweeper callback found finished run", {
        runId: run.id,
        orgId: run.organizationId,
        status: run.status,
      });
    }

    return runs
      .filter((run) => !!run.organizationId)
      .map((run) => ({
        id: run.id,
        orgId: run.organizationId!,
        environmentId: run.runtimeEnvironmentId,
      }));
  }

  #strandedRunReclaimEnabled(): boolean {
    return this.options.queue?.concurrencySweeper?.strandedRunReclaimEnabled?.() === true;
  }

  /**
   * A dequeue that fails after popping a run from its worker queue (the process dies, Redis refuses a
   * write) leaves the run QUEUED and holding its concurrency slot, on no queue. Nothing else picks it
   * up, so the sweeper requeues it.
   */
  async #reclaimStrandedRuns(runIds: string[], sweep?: ConcurrencySweep) {
    const sweeper = this.options.queue?.concurrencySweeper;
    const minAgeMs = sweeper?.strandedRunMinAgeMs ?? 10 * 60_000;
    const confirmAfterMs = sweeper?.strandedRunConfirmMs ?? 2 * 60_000;
    const maxAgeMs = sweeper?.strandedRunMaxAgeMs ?? 30 * 24 * 60 * 60_000;
    const maxChecks = Math.max(1, sweeper?.strandedRunMaxChecksPerSweep ?? 1_000);
    const random = sweeper?.strandedRunSampleRandom ?? Math.random;
    const queuedBefore = new Date(Date.now() - minAgeMs);

    const candidates = await this.runStore.findRuns({
      where: {
        id: { in: boundedIn(runIds) },
        status: "PENDING",
        updatedAt: { lte: queuedBefore },
        organizationId: { not: null },
      },
      select: { id: true, organizationId: true, runtimeEnvironmentId: true, lockedAt: true },
    });

    // Without a sweep (a direct call), the budget covers this call only.
    const budget = sweep
      ? await this.#strandedCheckBudget(sweep, maxChecks)
      : newStrandedCheckBudget(maxChecks, new Map());

    let deferred = 0;
    for (const run of candidates) {
      if (!budget) {
        deferred++;
        continue;
      }
      budget.candidates++;
      // A suspect is checked once per sweep whatever the sampling; its share was reserved up front.
      if (!budget.suspects.delete(run.id)) {
        if (budget.sampled >= budget.sampleBudget || random() >= budget.sampleRate) {
          deferred++;
          continue;
        }
        budget.sampled++;
      }

      const [error] = await tryCatch(
        this.#reclaimStrandedRun(run, run.organizationId!, queuedBefore, confirmAfterMs, maxAgeMs)
      );
      if (error) {
        this.logger.error("Failed to reclaim a stranded run", { runId: run.id, error });
      }
    }

    if (deferred > 0) {
      this.strandedCheckDeferredCounter.add(deferred);
    }
  }

  /**
   * The stranded-check budget of `sweep`. In a backlog nearly every admitted run is a candidate, and
   * each check costs a snapshot read plus a worker-queue scan, so a sweep checks at most `maxChecks`.
   *
   * Suspects (runs seen stranded once, awaiting confirmation) are checked first. They are read once
   * per sweep from the run queue's suspect set, so they carry over between processes and restarts;
   * at most half the budget, oldest first, is reserved for them. Every other candidate is checked with
   * probability `remaining budget / candidates of the previous sweep`, not first come first served,
   * because candidates arrive in the same order every sweep. The previous sweep's count is read from
   * the run queue, so a process that has not swept recently samples from the latest count too. A
   * deferred run is only delayed, never requeued. Returns undefined for a sweep older than the latest
   * one: its candidates are deferred.
   */
  async #strandedCheckBudget(sweep: ConcurrencySweep, maxChecks: number) {
    const latest = this.#strandedCheckSweep;
    if (sweep.sequence === latest.sequence) return latest.budget;
    if (sweep.sequence < latest.sequence) return undefined;

    const budget = (async () => {
      const previous = await latest.budget;
      const [error, state] = await tryCatch(
        this.runQueue.readStrandedSweepState(Math.ceil(maxChecks / 2))
      );
      if (error) {
        this.logger.error("Failed to read stranded-run suspects; sampling only", { error });
      }
      return newStrandedCheckBudget(
        maxChecks,
        state?.suspects ?? new Map(),
        state?.lastSweepCandidates ?? previous.candidates
      );
    })();
    this.#strandedCheckSweep = { sequence: sweep.sequence, budget };
    return budget;
  }

  /**
   * Stores the finished sweep's candidate count, so the next sweep samples at the right rate. Drops
   * the suspects it reserved checks for but never met as candidates: their runs started or finished,
   * and left in place they would keep taking the reserved checks. After a partial sweep it keeps
   * them, since an unmet suspect may be a stranded run on a page that failed.
   */
  async #onConcurrencySweepComplete(sweep: ConcurrencySweep) {
    if (!this.#strandedRunReclaimEnabled()) return;
    const latest = this.#strandedCheckSweep;
    // A newer sweep already started here; its own completion will record.
    if (latest.sequence > sweep.sequence) return;
    // No page reached the callback, so the sweep had no candidates.
    if (latest.sequence !== sweep.sequence) {
      await this.runQueue.recordStrandedSweepCandidates(0);
      return;
    }
    const budget = await latest.budget;
    await this.runQueue.recordStrandedSweepCandidates(budget.candidates);
    if (sweep.incomplete) return;
    await this.runQueue.clearStrandedSuspectMembers([...budget.suspects.values()]);
  }

  async #reclaimStrandedRun(
    run: { id: string; runtimeEnvironmentId: string; lockedAt: Date | null },
    orgId: string,
    queuedBefore: Date,
    confirmAfterMs: number,
    maxAgeMs: number
  ) {
    const runId = run.id;
    const check = async () => {
      const snapshot = await getLatestExecutionSnapshot(
        this.prisma,
        runId,
        this.runStore,
        undefined,
        orgId
      );
      if (snapshot.executionStatus !== "QUEUED" || snapshot.createdAt > queuedBefore) {
        return { stranded: false as const };
      }
      const state = await this.runQueue.checkStrandedMessage({
        orgId,
        environmentId: run.runtimeEnvironmentId,
        messageId: runId,
        snapshotId: snapshot.id,
        confirmAfterMs,
      });
      return {
        stranded: state === "stranded",
        snapshot,
        snapshotId: snapshot.id,
        queuedAt: snapshot.createdAt,
      };
    };

    // Check without the lock first: nearly every candidate is a healthy run waiting on a queue.
    if (!(await check()).stranded) {
      return;
    }

    await this.runLock.lock("reclaimStrandedRun", [runId], async () => {
      const recheck = await check();
      if (!recheck.stranded) {
        return;
      }

      // A run past its TTL would have expired had it stayed in its queue: expire it, as the TTL
      // system does. The deadline is the one the queue armed when it published the run, which a
      // promoted, debounced or child run counts from that publish, not from its queue position.
      // A run that never locked to a version is the only kind the TTL system expires.
      const message = await this.runQueue.readMessage({
        orgId,
        environmentId: run.runtimeEnvironmentId,
        messageId: runId,
      });
      const ttlExpiresAt = message?.ttlExpiresAt;
      if (ttlExpiresAt !== undefined && ttlExpiresAt <= Date.now() && !run.lockedAt) {
        this.logger.warn("Expiring a run stranded off its queues past its TTL", {
          runId,
          orgId,
          snapshotId: recheck.snapshotId,
          ttlExpiresAt: new Date(ttlExpiresAt).toISOString(),
        });
        await this.ttlSystem.expireRun({ runId, organizationId: orgId });
        await this.runQueue.clearStrandedSuspect(runId, recheck.snapshotId);
        this.strandedRunsReclaimedCounter.add(1, { result: "expired" });
        return;
      }

      // Stranded this long, the run is fixed in place: starting it now would run an old payload.
      // Fail it instead, which releases the slot.
      const strandedForMs = Date.now() - recheck.queuedAt.getTime();
      if (strandedForMs > maxAgeMs) {
        this.logger.warn("Failing a run stranded off its queues for longer than the maximum age", {
          runId,
          orgId,
          snapshotId: recheck.snapshotId,
          strandedForMs,
          maxAgeMs,
        });
        await this.runAttemptSystem.systemFailure({
          runId,
          organizationId: orgId,
          error: {
            type: "INTERNAL_ERROR",
            code: "TASK_RUN_DEQUEUED_MAX_RETRIES",
            message: `This run was stuck in the queue for too long, so it was failed instead of being started`,
          },
        });
        await this.runQueue.clearStrandedSuspect(runId, recheck.snapshotId);
        this.strandedRunsReclaimedCounter.add(1, { result: "too_old" });
        return;
      }

      this.logger.warn(
        "Requeueing a run stranded off its queues while holding a concurrency slot",
        {
          runId,
          orgId,
          snapshotId: recheck.snapshotId,
        }
      );

      const failRun = () =>
        this.runAttemptSystem.systemFailure({
          runId,
          organizationId: orgId,
          error: {
            type: "INTERNAL_ERROR",
            code: "TASK_RUN_DEQUEUED_MAX_RETRIES",
            message: `We tried to dequeue the run the maximum number of times but it wouldn't start executing`,
          },
        });

      if (message && this.runQueue.isLastDequeueAttempt(message)) {
        // Fail the run before its slot is released, not after a nack dead-letters it. If this
        // process dies in between, the run is already final and the sweep releases a final run's
        // slot; a dead-lettered run that is still PENDING is on no queue and no sweep finds it.
        await failRun();
        this.runQueue.recordDequeueAttemptsExhausted(message);
        await this.runQueue.clearStrandedSuspect(runId, recheck.snapshotId);
        this.strandedRunsReclaimedCounter.add(1, { result: "failed" });
        return;
      }

      // Requeue onto the run's current worker queue: a run born before the v2 worker-queue cutover
      // still names a legacy queue, which nothing may consume.
      const requeued = await this.runQueue.nackMessage({
        orgId,
        environmentId: run.runtimeEnvironmentId,
        messageId: runId,
        workerQueue: message ? this.#strandedRunWorkerQueue(message) : undefined,
        restartWait: true,
      });
      await this.runQueue.clearStrandedSuspect(runId, recheck.snapshotId);
      if (requeued === undefined) {
        // The message was gone by the time of the nack: nothing was requeued.
        this.strandedRunsReclaimedCounter.add(1, { result: "message_missing" });
        return;
      }
      if (requeued) {
        // The nack drops the message's TTL (its TTL-set entry went at the pop), so nothing would
        // expire the run if it waits again. Schedule the expiry itself, before the snapshot write so
        // a failed write can't leave the requeued run without one; the job skips a run that has
        // started or locked to a version by then.
        if (ttlExpiresAt !== undefined && !run.lockedAt) {
          await this.worker.enqueue({
            id: `expireRun:${runId}`,
            job: "expireRun",
            payload: { runId },
            availableAt: new Date(ttlExpiresAt),
          });
        }
        // Record the requeue, as the retry path does: the run's age then counts from now, so a run
        // stranded again is judged on its new wait, and the requeue shows in the run's history. A
        // run resuming from a checkpoint keeps it and its completed waitpoints, so it still restores.
        const { snapshot } = recheck;
        await this.executionSnapshotSystem.createExecutionSnapshot(this.prisma, {
          run: { id: runId, status: snapshot.runStatus, attemptNumber: snapshot.attemptNumber },
          snapshot: {
            executionStatus: "QUEUED",
            description: "Requeued a run stranded after a failed dequeue",
            metadata: snapshot.metadata,
          },
          previousSnapshotId: snapshot.id,
          previousSnapshot: snapshot,
          snapshotRoute: snapshotRouteFromSnapshot(snapshot),
          batchId: snapshot.batchId ?? undefined,
          environmentId: snapshot.environmentId,
          environmentType: snapshot.environmentType,
          projectId: snapshot.projectId,
          organizationId: snapshot.organizationId,
          checkpointId: snapshot.checkpointId ?? undefined,
          checkpointStore: snapshot.checkpointStore,
          completedWaitpoints: snapshot.completedWaitpoints.map(({ id, index }) => ({ id, index })),
          workerId: snapshot.workerId ?? undefined,
          runnerId: snapshot.runnerId ?? undefined,
        });
        this.strandedRunsReclaimedCounter.add(1, { result: "requeued" });
        return;
      }
      // Only if the attempts changed since the read above: the nack dead-lettered the run.
      await failRun();
      this.strandedRunsReclaimedCounter.add(1, { result: "failed" });
    });
  }

  /** The v2 worker queue for a stranded run still on a legacy one, or undefined to keep its own. */
  #strandedRunWorkerQueue(message: OutputPayload): string | undefined {
    const legacyToV2 = this.#resources.legacyToV2WorkerQueues;
    if (!legacyToV2 || legacyToV2.size === 0) return undefined;
    if (message.version !== "2" || message.environmentType === "DEVELOPMENT") {
      return undefined;
    }
    return legacyToV2.get(message.workerQueue);
  }

  /** Call when an org's plan changes. Never throws. */
  invalidateBillingCache(orgId: string): void {
    this.billingCache.invalidate(orgId);
  }
}

type StrandedCheckBudget = ReturnType<typeof newStrandedCheckBudget>;

/** `suspects` are checked regardless; the rest of `maxChecks` is sampled from the other candidates. */
function newStrandedCheckBudget(
  maxChecks: number,
  suspects: Map<string, string>,
  previousCandidates = 0
) {
  const sampleBudget = Math.max(0, maxChecks - suspects.size);
  return {
    candidates: 0,
    sampled: 0,
    sampleBudget,
    sampleRate: previousCandidates > sampleBudget ? sampleBudget / previousCandidates : 1,
    suspects,
  };
}

type EnvInputs = {
  envCurrent: number;
  envLimit: number;
  envLimitWithBurst: number;
  burstFactor?: number;
};

function analyzeEnvironment(inputs: EnvInputs) {
  const { envCurrent, envLimit: _envLimit, envLimitWithBurst, burstFactor: _burstFactor } = inputs;

  const reasons: string[] = [];
  const envAvailableCapacity = Math.max(0, envLimitWithBurst - envCurrent);
  const canDequeue = envAvailableCapacity > 0;

  if (!canDequeue) {
    reasons.push(
      `Environment concurrency (${envCurrent}) has reached the limit with burst (${envLimitWithBurst}).`
    );
  }

  return {
    canDequeue,
    reasons,
    metrics: {
      envAvailableCapacity,
    },
  };
}

type QueueInputs = {
  paused?: boolean;
  envLimit: number;
  envLimitWithBurst: number;
  queueLimit?: number;
  queueCurrent: number;
  envCurrent: number;
  dueCount?: number;
};

function analyzeQueue(inputs: QueueInputs) {
  const { paused, envLimit, envLimitWithBurst, queueLimit, queueCurrent, envCurrent, dueCount } =
    inputs;

  const reasons: string[] = [];

  // Mirrors the dequeue Lua: min(queueLimit || 1_000_000, envLimit).
  const queueLimitCapped = typeof queueLimit === "number" ? queueLimit : 1_000_000;
  const effectiveQueueLimit = Math.min(queueLimitCapped, envLimit);

  const envAvailable = Math.max(0, envLimitWithBurst - envCurrent);
  const queueAvailable = Math.max(0, effectiveQueueLimit - queueCurrent);

  const hasCapacity = envAvailable > 0 && queueAvailable > 0;

  if (paused) {
    reasons.push("Queue is paused.");
  }

  if (envAvailable <= 0) {
    reasons.push(
      `Environment concurrency (${envCurrent}) has reached the limit with burst (${envLimitWithBurst}).`
    );
  }

  if (queueAvailable <= 0) {
    reasons.push(
      `Queue concurrency (${queueCurrent}) has reached the effective queue limit (${effectiveQueueLimit}).`
    );
  }

  if (typeof dueCount === "number" && dueCount <= 0) {
    reasons.push("No due messages in the queue (nothing scored ≤ now).");
  }

  const canDequeue = !paused && hasCapacity && (typeof dueCount === "number" ? dueCount > 0 : true);

  return {
    canDequeue,
    reasons: canDequeue ? [] : reasons,
    metrics: {
      effectiveQueueLimit,
      queueAvailableCapacity: queueAvailable,
      messagesDueCount: typeof dueCount === "number" ? dueCount : null,
    },
  };
}
