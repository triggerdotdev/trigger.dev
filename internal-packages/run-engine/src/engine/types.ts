import { type RedisOptions } from "@internal/redis";
import type { Meter, Tracer } from "@internal/tracing";
import type { Logger, LogLevel } from "@trigger.dev/core/logger";
import type { WorkerQueueSubscription } from "@trigger.dev/core/v3/workers";
import type {
  MachinePreset,
  MachinePresetName,
  RetryOptions,
  RunExecutionPolicy,
  StartRunAttemptResult,
  TriggerTraceContext,
} from "@trigger.dev/core/v3";
import type {
  PrismaClient,
  PrismaClientOrTransaction,
  PrismaReplicaClient,
  TaskRun,
  TaskRunExecutionStatus,
  Waitpoint,
} from "@trigger.dev/database";
import type { RunStore } from "@internal/run-store";
import {
  type Worker,
  type WorkerConcurrencyOptions,
  type GlobalRateLimiter,
} from "@trigger.dev/redis-worker";
import type { ControlPlaneResolver, OrgFlags } from "./controlPlaneResolver.js";
import type { WaitpointStoreCoordinator } from "./waitpointCoordinator/storeCoordinator.js";
import type { WaitpointSystemOptions } from "./systems/waitpointSystem.js";
import type { FairQueueSelectionStrategyOptions } from "../run-queue/fairQueueSelectionStrategy.js";
import type { MasterQueueCooloffRead, RunQueueMetricsEmitter } from "../run-queue/index.js";
import type { MinimalAuthenticatedEnvironment } from "../shared/index.js";
import type { LockRetryConfig } from "./locking.js";
import type { workerCatalog } from "./workerCatalog.js";
import { type BillingPlan } from "./billingCache.js";
import type { DRRConfig } from "../batch-queue/types.js";
import type { PendingVersionRunIdLookup } from "./services/pendingVersionLookup.js";
import type { QueueGate, WorkerQueuePopOptions } from "../run-queue/types.js";

export type WorkerQueueDequeueOptions = WorkerQueuePopOptions & {
  consumerId: string;
  backgroundWorkerId?: string;
  workerId?: string;
  runnerId?: string;
  tx?: PrismaClientOrTransaction;
  skipObserving?: boolean;
  /**
   * Set when this consumer can only start runs whose deployment has a `templateKey`. A fresh
   * attempt of a deployment without one moves to the worker queue this returns. Restores keep
   * their worker queue.
   */
  templateFallbackWorkerQueue?: (workerQueue: string) => string | undefined;
};

/**
 * Structural mirror of the webapp's CrossSeamGuardDecision
 * (apps/webapp/app/v3/runOpsMigration/crossSeamGuard.server.ts).
 * Re-declared here because @internal/run-engine must not depend on the webapp.
 * Keep field names identical so the injected value is assignable.
 */
type CrossSeamGuardDecision = {
  store: "new" | "legacy";
  residency: "NEW" | "LEGACY";
  routeKind: string;
  pinnedReason?: string;
};

/**
 * Optional cross-seam residency store-selection guard for waitpoint completion.
 * Injected by the webapp as `pickRunOpsStoreForCompletion`.
 * A no-op (returns store="legacy", the single store) when the split is OFF — the
 * webapp wrapper short-circuits without classifying.
 * When omitted entirely (self-host, tests), completeWaitpoint behaves exactly
 * as today.
 */
export type CrossSeamGuardHook = (input: {
  waitpointId: string;
  routeKind: "MANUAL" | "DATETIME" | "RESUME_TOKEN" | "IDEMPOTENCY_REUSE" | "RUN";
}) => Promise<CrossSeamGuardDecision>;

/**
 * How dequeue treats a run whose deployment hasn't finished deploying.
 * - `off`: start it, as before the check existed (no extra reads).
 * - `shadow`: start it, but record what enforce would have done (log + metric).
 * - `enforce`: fail it if the deployment failed, timed out, was canceled or is stuck; hold it
 *   while the deployment is still in progress.
 */
export type DeploymentStatusMode = "off" | "shadow" | "enforce";

export type RunEngineOptions = {
  /**
   * Gates admission only: new store mints and marking an unmarked run. Existing store state is routed
   * by waitpoint id or the run's marker, so turning this off never strands waiting runs. Independent
   * of snapshot residency. Omitted means the existing Postgres waitpoint behavior.
   */
  waitpointStoreEnabled?: (
    organizationId: string,
    organizationFlags?: unknown
  ) => boolean | Promise<boolean>;
  /**
   * False only for an org that can hold no store-marked run, so its run-keyed work reads no marker
   * while the flag is off. Omitted means every org may.
   */
  waitpointStoreMayHaveMarkedRuns?: (organizationId: string) => boolean | Promise<boolean>;
  /**
   * An organization's flags as readers should see them, given its stored `featureFlags`. Omitted
   * means the stored value as it is. The engine reads org flags only through this.
   */
  orgFlags?: OrgFlags;
  /** Read once per suspend of a MemoryDB-only run. Omitted means every checkpoint is written to Postgres. */
  checkpointStoreEnabled?: (organizationId: string) => boolean | Promise<boolean>;
  prisma: PrismaClient;
  readOnlyPrisma?: PrismaReplicaClient;
  /** Optional RunStore implementation to inject. Defaults to a PostgresRunStore
   *  built from `prisma`/`readOnlyPrisma`, so single-DB / self-host behavior is unchanged. */
  store?: RunStore;
  /** Optional ControlPlaneResolver to inject. Defaults to a PassthroughControlPlaneResolver
   *  built from `prisma`/`readOnlyPrisma` (in-DB joins), so single-DB / self-host behavior is
   *  unchanged. The webapp injects an adapter over its cross-DB cached resolver. */
  controlPlaneResolver?: ControlPlaneResolver;
  /** Optional cross-seam store-selection guard. Omit for single-DB / tests. */
  crossSeamGuard?: CrossSeamGuardHook;
  worker: {
    disabled?: boolean;
    redis: RedisOptions;
    pollIntervalMs?: number;
    immediatePollIntervalMs?: number;
    shutdownTimeoutMs?: number;
  } & WorkerConcurrencyOptions;
  machines: {
    defaultMachine: MachinePresetName;
    machines: Record<string, MachinePreset>;
    baseCostInCents: number;
  };
  billing?: {
    getCurrentPlan: (orgId: string) => Promise<BillingPlan>;
  };
  queue: {
    redis: RedisOptions;
    shardCount?: number;
    masterQueueConsumersDisabled?: boolean;
    processWorkerQueueDebounceMs?: number;
    /** Per-script run queue metrics, tagged by caller path. Off by default. */
    scriptMetricsEnabled?: boolean;
    /**
     * A function is read before every sweep, so the interval can change at runtime: a number
     * overrides it, undefined uses masterQueueConsumersIntervalFallbackMs.
     */
    masterQueueConsumersIntervalMs?: number | (() => number | undefined);
    /** The configured interval: used when the function returns undefined or fails before a good read. */
    masterQueueConsumersIntervalFallbackMs?: number;
    masterQueueCooloffPeriodMs?: number;
    masterQueueCooloffCountThreshold?: number;
    /**
     * Read once per sweep, so the cooloff can change at runtime: a number overrides the threshold
     * or period above, undefined uses the configured value.
     */
    masterQueueCooloffOverrides?: MasterQueueCooloffRead;
    /** Most runs one concurrency key may take per dequeue call. See RunQueueOptions.ckMaxRunsPerKey. */
    ckMaxRunsPerKey?: () => number | undefined;
    masterQueueSkipRefusedEnabled?: () => boolean | undefined;
    slotWakeupsEnabled?: () => boolean | undefined;
    masterQueueConsumerDequeueCount?: number;
    workerOptions?: WorkerConcurrencyOptions;
    retryOptions?: RetryOptions;
    /** How long a run waits before re-checking a deployment that is still deploying. Defaults to 30s. */
    deploymentWaitRetryMs?: number;
    /**
     * How long after a deployment started deploying a run keeps waiting for it. Past this the
     * deployment is treated as dead and the run fails. Set it above the deploy timeout. Defaults
     * to 16 minutes.
     */
    deploymentWaitMaxMs?: number;
    /** Read on every dequeue that resolves a deployment, so it can change without a restart. Defaults to `shadow`. */
    deploymentStatusMode?: () => DeploymentStatusMode;
    defaultEnvConcurrency?: number;
    defaultEnvConcurrencyBurstFactor?: number;
    logLevel?: LogLevel;
    /** Enforce per-queue total concurrency limits across concurrency-key variants. See RunQueueOptions.totalConcurrencyEnabled. */
    totalConcurrencyEnabled?: boolean;
    /** Enforce the gates carried in message payloads. See RunQueueOptions.gatesEnabled. */
    gatesEnabled?: boolean;
    /** Enforce per-key overrides set through the override API. See RunQueueOptions.concurrencyKeyLimitsEnabled. */
    concurrencyKeyLimitsEnabled?: boolean;
    /** Bounds for the saturated-set reconcile. See RunQueueOptions.reconcile. */
    reconcile?: {
      enabled?: boolean;
      scanCount?: number;
      lockTtlSeconds?: number;
      maxPassesPerDequeue?: number;
    };
    /** Read past gate-blocked sub-queues at dequeue. See RunQueueOptions.gateSkipAhead. */
    gateSkipAhead?: {
      enabled?: boolean;
      readMultiplier?: number;
      /** Gate parking; see RunQueueOptions.gateSkipAhead.park. */
      park?: {
        /** Read per call, so parking can be switched without a restart. Off when unset. */
        active?: () => boolean;
        rechecksPerSecond?: number;
        /** The longest park, read per parking dequeue. Defaults to 60,000 ms. */
        maxMs?: () => number | undefined;
      };
    };
    /** Optional queue-metrics emitter; enables gauge + counter emission from the RunQueue. */
    queueMetrics?: RunQueueMetricsEmitter;
    queueSelectionStrategyOptions?: Pick<
      FairQueueSelectionStrategyOptions,
      "parentQueueLimit" | "tracer" | "biases" | "reuseSnapshotCount" | "maximumEnvCount"
    >;
    dequeueBlockingTimeoutSeconds?: number;
    /** See RunQueueOptions.blockingPopPoolEnabled. */
    blockingPopPoolEnabled?: () => boolean;
    /** See RunQueueOptions.blockingPopPoolMaxIdle. */
    blockingPopPoolMaxIdle?: () => number | undefined;
    /** See RunQueueOptions.blockingPopDeadlineEnabled. */
    blockingPopDeadlineEnabled?: () => boolean;
    concurrencySweeper?: {
      scanSchedule?: string;
      processMarkedSchedule?: string;
      scanJitterInMs?: number;
      processMarkedJitterInMs?: number;
      scanCount?: number;
      /**
       * Read on every sweep. When it returns true, the sweeper also requeues stranded runs: QUEUED
       * runs holding a slot on no queue. Off when omitted or false; the sweeper then only releases
       * the slots of finished runs.
       */
      strandedRunReclaimEnabled?: () => boolean;
      /** A QUEUED run holding a slot on no queue is requeued once its snapshot is this old. Default 10 min. */
      strandedRunMinAgeMs?: number;
      /** ...and only after it is still stranded this long after the sweeper first saw it. Default 2 min. */
      strandedRunConfirmMs?: number;
      /**
       * A stranded run whose QUEUED snapshot is older than this is failed instead of requeued, so a
       * long-forgotten run doesn't start with an old payload. A run past its TTL is expired first,
       * whatever its age. Default 30 days.
       */
      strandedRunMaxAgeMs?: number;
      /**
       * Most stranded-run checks per sweep (each is a snapshot read plus a worker-queue scan). When a
       * sweep has more candidates, each is checked with probability budget / candidates, so the
       * rest wait for a later sweep and none is skipped every time. Default 1,000.
       */
      strandedRunMaxChecksPerSweep?: number;
      /**
       * @internal Source of randomness for sampling stranded-run candidates, in [0, 1). Defaults to
       * Math.random; tests pass a seeded generator.
       */
      strandedRunSampleRandom?: () => number;
    };
    /** TTL system options for automatic run expiration */
    ttlSystem?: {
      /** Number of shards for TTL sorted sets (default: same as queue shards) */
      shardCount?: number;
      /** How often to poll each shard for expired runs (ms, default: 1000) */
      pollIntervalMs?: number;
      /** Max number of runs to expire per poll per shard (default: 100) */
      batchSize?: number;
      /** Whether the entire TTL system is disabled (default: false) */
      disabled?: boolean;
      /** Whether TTL consumers + worker are disabled on this instance (default: false).
       *  When true, ZADD on enqueue still happens but polling loops and the TTL worker don't run. */
      consumersDisabled?: boolean;
      /** Visibility timeout for TTL worker jobs (ms, default: 120000) */
      visibilityTimeoutMs?: number;
      /** Concurrency limit for the TTL redis-worker (default: 1) */
      workerConcurrency?: number;
      /** Max items to accumulate before flushing a batch (default: 500) */
      batchMaxSize?: number;
      /** Max time (ms) to wait for more items before flushing a batch (default: 5000) */
      batchMaxWaitMs?: number;
    };
  };
  runLock: {
    redis: RedisOptions;
    duration?: number;
    automaticExtensionThreshold?: number;
    retryConfig?: LockRetryConfig;
  };
  cache?: {
    redis: RedisOptions;
  };
  batchQueue?: {
    redis: RedisOptions;
    drr?: Partial<DRRConfig>;
    /** Number of master queue shards (default: 1) */
    shardCount?: number;
    /** Worker queue blocking timeout in seconds (enables two-stage processing) */
    workerQueueBlockingTimeoutSeconds?: number;
    consumerEnabled?: boolean;
    consumerCount?: number;
    consumerIntervalMs?: number;
    /** Default processing concurrency per environment when no specific limit is set */
    defaultConcurrency?: number;
    /** Optional global rate limiter to limit processing across all consumers */
    globalRateLimiter?: GlobalRateLimiter;
    /** Maximum worker queue depth before claiming pauses (protects visibility timeouts) */
    workerQueueMaxDepth?: number;
    /** Retry configuration for failed batch items */
    retry?: {
      /** Maximum number of attempts (including the first). Default: 1 (no retries) */
      maxAttempts: number;
      /** Base delay in milliseconds. Default: 1000 */
      minTimeoutInMs?: number;
      /** Maximum delay in milliseconds. Default: 30000 */
      maxTimeoutInMs?: number;
      /** Exponential backoff factor. Default: 2 */
      factor?: number;
      /** Whether to add jitter to retry delays. Default: true */
      randomize?: boolean;
      /** Attempt ceiling for infrastructure-class failures. Default: maxAttempts */
      infrastructureMaxAttempts?: number;
    };
  };
  debounce?: {
    redis?: RedisOptions;
    /**
     * Optional ceiling on how long a debounced run can be pushed back, measured from the run's
     * `createdAt`. A trigger's own `debounce.maxDelay` overrides this. Once a trigger would push
     * `delayUntil` past the ceiling, the existing run is released to execute and the trigger
     * starts a new one.
     *
     * Unset by default, which means a continuously triggered key is pushed back for as long as
     * the triggers keep coming. Set it to bound that; note that any `delay` at or above the
     * ceiling stops the run from ever being pushed, so every trigger creates its own run.
     */
    maxDebounceDurationMs?: number;
    /**
     * Bucket size in milliseconds used to quantize the newly computed `delayUntil`.
     * Quantization collapses many concurrent triggers on the same hot debounce key
     * into the same target time, so that the unlocked fast-path skip becomes
     * effective and the redlock on `handleDebounce` is not contended.
     *
     * A run might fire up to `quantizeNewDelayUntilMs` earlier than the strict
     * `now + delay` spec.
     *
     * Set to 0 to disable quantization.
     *
     * Default: 1000 (1s).
     */
    quantizeNewDelayUntilMs?: number;
    /**
     * Whether to read the existing run's `delayUntil` outside of the redlock and
     * short-circuit when the new (quantized) `delayUntil` is not later than the
     * current one. Trailing-mode triggers carrying `updateData` always bypass
     * this fast path and take the lock so payload/metadata/tag updates still
     * land on the run.
     *
     * Default: true.
     */
    fastPathSkipEnabled?: boolean;
    /**
     * Whether to route the unlocked fast-path reads (probe + full-run fetch)
     * through `readOnlyPrisma` (e.g. an Aurora reader) instead of the writer.
     * Safe because debounce is best-effort: a stale `delayUntil` falls
     * through to the locked path (the locked path re-checks under the lock),
     * and a stale `status` at worst returns the existing run, which is the
     * same outcome the caller would see if their trigger had landed a few
     * hundred ms earlier.
     *
     * Default: false.
     */
    useReplicaForFastPathRead?: boolean;
  };
  /** If not set then checkpoints won't ever be used */
  retryWarmStartThresholdMs?: number;
  /**
   * Delay before the `ensureRunFinalized` write-ahead guard fires after a run-finish
   * commit whose inline side effects never acked it. Long enough that the guard
   * stays a pure failure path in steady state. Default: 60s.
   */
  finalizationGuardDelayMs?: number;
  /**
   * What `startRunAttempt` does when the run already has an attempt executing: "log" records it
   * and starts another attempt as before, "enforce" refuses with a 409. Default: "log".
   */
  duplicateAttemptStartCheck?: "off" | "log" | "enforce";
  /**
   * What happens to an attempt completion that names a snapshot that is no longer the latest.
   * "count" refuses it as before and counts what "enforce" would do, with no database read and no
   * Redis call. "classify" also reads the named snapshot where the rule needs it, so the count is
   * exact. "enforce" settles a completion one step behind the engine's own continue, and notes a
   * refusal so that a later stall can say why. Default: "count".
   */
  staleCompletionMode?: "count" | "classify" | "enforce";
  /**
   * Delay before the `ensureWaitpointCompleted` write-ahead guard fires after a manual/API waitpoint
   * completion whose inline side effects never acked it. Default: 30s.
   */
  completionGuardDelayMs?: number;
  /**
   * Dark MemoryDB waitpoint routing/mint wiring, forwarded verbatim to {@link WaitpointSystem}. Omitted
   * in production today: with no `store` the routing coordinator is a 1:1 legacy passthrough and every
   * mint stays legacy. A later activation ticket supplies a store coordinator and a real mint policy.
   */
  waitpointRouting?: WaitpointSystemOptions["waitpointRouting"];
  /**
   * The MemoryDB completed-record reader, for resolving store-format completed waitpoints in a
   * Redis-primary resume cycle. Dark by default (undefined leaves the resolver Postgres-only).
   */
  waitpointStore?: WaitpointSystemOptions["waitpointStore"];
  waitpointFanoutStore?: WaitpointStoreCoordinator;
  heartbeatTimeoutsMs?: Partial<HeartbeatTimeouts>;
  repairSnapshotTimeoutMs?: number;
  treatProductionExecutionStallsAsOOM?: boolean;
  /** Keeps microVM-lane runs out of `treatProductionExecutionStallsAsOOM`. */
  microVmExecutionStallsAsOOMDisabled?: boolean;
  suspendedHeartbeatRetriesConfig?: {
    maxCount?: number;
    maxDelayMs?: number;
    initialDelayMs?: number;
    factor?: number;
  };
  queueRunsWaitingForWorkerBatchSize?: number;
  /**
   * Lookup used by {@link PendingVersionSystem} to discover candidate
   * `PENDING_VERSION` run ids without scanning the Postgres status index.
   * Defaults to a noop lookup that returns an empty result, which causes
   * the pending-version resolver to short-circuit. Production callers
   * should inject a ClickHouse-backed implementation.
   */
  pendingVersionRunIdLookup?: PendingVersionRunIdLookup;
  /** Legacy worker queues whose runs publish to their v2 container stable queues instead. */
  legacyWorkerQueuesOnV2?: readonly string[];
  /**
   * When the pending-version lookup returns zero candidates, schedule
   * one more attempt after this delay to cover ClickHouse replication
   * lag. Defaults to 5_000ms.
   */
  pendingVersionLagRetryDelayMs?: number;
  /**
   * Maximum number of lag-aware retries. Each call beyond the first
   * counts against this cap. Defaults to 1 — so a deploy will fire at
   * most two queries spaced by `pendingVersionLagRetryDelayMs`. Set to 0
   * to disable lag-aware retries entirely.
   */
  pendingVersionLagMaxRetries?: number;
  externalDeploymentParkDeadlineMs?: number;
  /** Optional TTL for runs that don't set one (e.g. "7d"). Falls back to `defaultMaxTtl`
   *  when unset, and is itself clamped to `defaultMaxTtl`. */
  defaultTtl?: string;
  /** Optional maximum TTL for all runs (e.g. "14d"). Runs with a larger TTL are clamped.
   *  Runs without a TTL use `defaultTtl`, or this value when `defaultTtl` is unset. */
  defaultMaxTtl?: string;
  /** When true, `getSnapshotsSince` reads through the read-only replica client instead
   *  of the primary. Defaults to false. Callers passing an explicit `tx` always use
   *  that client regardless of this flag. */
  readReplicaSnapshotsSinceEnabled?: boolean;
  /** Jittered delay bounds for the single replica retry `getSnapshotsSince` performs when
   * the since snapshot is not yet on the replica, before falling back to the primary.
   * Set maxMs to 0 (or any value <= 0) to skip the replica retry and go straight to the primary. */
  readReplicaSnapshotsSinceRetryDelay?: { minMs: number; maxMs: number };
  /**
   * Periodically refreshes the set of worker queues observed by the
   * `runqueue.workerQueue.length` gauge from the WorkerInstanceGroup records, so the
   * gauge reports every active worker queue's length even when this instance is not
   * dequeuing from them (a dequeue is otherwise the only thing that registers a worker
   * queue for observation). When enabled the observer is the source of truth for the
   * observed set, so the per-dequeue registration is skipped. Disabled by default; the
   * server enables it.
   */
  workerQueueObserver?: {
    enabled?: boolean;
    /** How often to refresh the observed worker queue set from the database (ms). Default: 30_000. */
    intervalMs?: number;
    /**
     * Extra suffix variants to also observe for each worker queue, e.g. the scheduled
     * split queue suffix. The suffix value lives with the caller that owns the naming
     * convention rather than in the engine. Default: [].
     */
    additionalQueueSuffixes?: string[];
    /** Configured v2 lanes to observe, keyed by worker-group ID. */
    subscriptionsByWorkerGroup?: Record<string, WorkerQueueSubscription[]>;
    /**
     * Worker groups whose `cloudProvider` is in this list are not observed. Groups with
     * no `cloudProvider` are always observed. Matched case-insensitively. Default: [].
     */
    excludedCloudProviders?: string[];
  };
  tracer: Tracer;
  meter?: Meter;
  logger?: Logger;
  logLevel?: LogLevel;
};

export type EngineStartRunAttemptResult = StartRunAttemptResult & {
  run: { region: string | null; workerQueue: string };
};

export type RestoreOutcome = "requeue" | "fail" | "fallback";

type SnapshotConflict = {
  ok: false;
  code: "SNAPSHOT_CONFLICT";
  latestSnapshotId: string;
  latestExecutionStatus: TaskRunExecutionStatus;
};

export type RestoreOutcomeResult = { ok: true; outcome: RestoreOutcome } | SnapshotConflict;

export type ReleaseRunResult = { ok: true; requeued: boolean } | SnapshotConflict;

export type HeartbeatTimeouts = {
  PENDING_EXECUTING: number;
  PENDING_CANCEL: number;
  EXECUTING: number;
  EXECUTING_WITH_WAITPOINTS: number;
  SUSPENDED: number;
};

export type TriggerParams = {
  number?: number;
  friendlyId: string;
  environment: MinimalAuthenticatedEnvironment;
  idempotencyKey?: string;
  idempotencyKeyExpiresAt?: Date;
  /** The original user-provided idempotency key and scope */
  idempotencyKeyOptions?: { key: string; scope: "run" | "attempt" | "global" };
  taskIdentifier: string;
  payload: string;
  payloadType: string;
  context: any;
  traceContext: TriggerTraceContext;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  lockedToVersionId?: string;
  taskVersion?: string;
  sdkVersion?: string;
  cliVersion?: string;
  concurrencyKey?: string;
  /** Other queues this run must also hold a concurrency slot in while executing. At
   * most four: three requested gates plus the task's anonymous inline-limit gate. */
  gates?: QueueGate[];
  workerQueue?: string;
  region?: string;
  /** When true, the run queue may push directly to the worker queue if concurrency is available.
   *  Gated per WorkerInstanceGroup (production) or always true (development). */
  enableFastPath?: boolean;
  queue: string;
  lockedQueueId?: string;
  isTest: boolean;
  delayUntil?: Date;
  queuedAt?: Date;
  maxAttempts?: number;
  taskEventStore?: string;
  priorityMs?: number;
  queueTimestamp?: Date;
  ttl?: string;
  /** Set when the trigger opted out with `ttl: 0`: `defaultTtl` is skipped, `defaultMaxTtl` still applies. */
  skipDefaultTtl?: boolean;
  tags: string[];
  parentTaskRunId?: string;
  rootTaskRunId?: string;
  replayedFromTaskRunFriendlyId?: string;
  batch?: {
    id: string;
    index: number;
  };
  resumeParentOnCompletion?: boolean;
  depth?: number;
  metadata?: string;
  metadataType?: string;
  seedMetadata?: string;
  seedMetadataType?: string;
  oneTimeUseToken?: string;
  maxDurationInSeconds?: number;
  machine?: MachinePresetName;
  workerId?: string;
  runnerId?: string;
  scheduleId?: string;
  scheduleInstanceId?: string;
  createdAt?: Date;
  bulkActionId?: string;
  planType?: string;
  realtimeStreamsVersion?: string;
  streamBasinName?: string | null;
  debounce?: {
    key: string;
    delay: string;
    mode?: "leading" | "trailing";
    maxDelay?: string;
  };
  annotations?: {
    triggerSource: string;
    triggerAction: string;
    rootTriggerSource: string;
    rootScheduleId?: string;
    externalDeploymentId?: string;
    executionMode?: "STANDARD" | "SANDBOX";
    executionPolicy?: RunExecutionPolicy;
    sessionId?: string;
  };
  parkedOnExternalDeploymentId?: string;
  /**
   * Called when a run is debounced (existing delayed run found with triggerAndWait).
   * Return spanIdToComplete to enable span closing when the run completes.
   * This allows the webapp to create a trace span for the debounced trigger.
   */
  onDebounced?: (params: {
    existingRun: TaskRun;
    waitpoint: Waitpoint;
    debounceKey: string;
    /** Native waitpoints only: await inside the trace callback before persisting its partial span. */
    blockRun?: (spanIdToComplete?: string) => Promise<void>;
  }) => Promise<string | undefined>;
};

export type EngineWorker = Worker<typeof workerCatalog>;

export type ReportableQueue = {
  name: string;
  concurrencyLimit: number | null;
  type: string;
  paused: boolean;
  friendlyId: string;
};
