import type { UnkeyCache } from "@internal/cache";
import {
  createCache,
  createLRUMemoryStore,
  DefaultStatefulContext,
  Namespace,
  RedisCacheStore,
} from "@internal/cache";
import type { RedisOptions } from "@internal/redis";
import { startSpan, type Counter } from "@internal/tracing";
import { tryCatch } from "@trigger.dev/core/utils";
import { regionForDisplay } from "@trigger.dev/core/v3/workers";
import { computeOnlyReason, sanitizeError } from "@trigger.dev/core/v3";
import { assertNever } from "assert-never";
import type {
  CompleteRunAttemptResult,
  ExecutionResult,
  MachinePreset,
  MachinePresetName,
  TaskRunContext,
  TaskRunExecution,
  TaskRunExecutionDeployment,
  TaskRunExecutionOrganization,
  TaskRunExecutionProject,
  TaskRunExecutionQueue,
  TaskRunExecutionResult,
  TaskRunFailedExecutionResult,
  TaskRunInternalError,
  TaskRunSuccessfulExecutionResult,
} from "@trigger.dev/core/v3/schemas";
import { FlushedRunMetadata, GitMeta, TaskRunError } from "@trigger.dev/core/v3/schemas";
import {
  extractIdempotencyKeyScope,
  getUserProvidedIdempotencyKey,
} from "@trigger.dev/core/v3/serverOnly";
import { parsePacket } from "@trigger.dev/core/v3/utils/ioSerialization";
import type {
  Prisma,
  PrismaClientOrTransaction,
  RuntimeEnvironmentType,
} from "@trigger.dev/database";
import {
  COMPUTE_FALLBACKS_REFUSED_COUNTER,
  CONTINUED_WHILST_EXECUTING_DESCRIPTION,
  MAX_TASK_RUN_ATTEMPTS,
  RETRY_IMMEDIATELY_SNAPSHOT_DESCRIPTION,
} from "../consts.js";
import { runStatusFromError, ServiceValidationError } from "../errors.js";
import { sendNotificationToWorker } from "../eventBus.js";
import { getMachinePreset, machinePresetFromName } from "../machinePresets.js";
import { retryOutcomeFromCompletion, retrySettingsFromLockedConfig } from "../retrying.js";
import {
  RETURNED_WHILE_RESUMING_ERROR,
  type StaleCompletionNotes,
  type StaleCompletionRule,
} from "../staleCompletions.js";
import { workerQueueForPublish } from "../workerQueueRouting.js";
import {
  isExecuting,
  isFinalRunStatus,
  isFinishedOrPendingFinished,
  isInitialState,
  isPendingExecuting,
} from "../statuses.js";
import type {
  EngineStartRunAttemptResult,
  ReleaseRunResult,
  RestoreOutcome,
  RestoreOutcomeResult,
  RunEngineOptions,
} from "../types.js";
import type { BatchSystem } from "./batchSystem.js";
import { CONTINUED_AFTER_SUSPENDED_DESCRIPTION } from "./checkpointSystem.js";
import type { DelayedRunSystem } from "./delayedRunSystem.js";
import type {
  EnhancedExecutionSnapshot,
  ExecutionSnapshotSystem,
  PreviousSnapshot,
} from "./executionSnapshotSystem.js";
import {
  executionResultFromSnapshot,
  getLatestExecutionSnapshot,
  getLatestExecutionSnapshotOrFinishedRun,
} from "./executionSnapshotSystem.js";
import type { SystemResources } from "./systems.js";
import { snapshotRouteFromSnapshot, type SnapshotRouteWire } from "@internal/run-store";
import type { WaitpointSystem } from "./waitpointSystem.js";
import { BatchId, RunId, SnapshotId } from "@trigger.dev/core/v3/isomorphic";
import { classifyWaitpointCoordinator } from "../waitpointCoordinator/routing.js";

/** A run whose snapshot state has expired has no snapshot to report, only its final run row. */
export type CancelRunResult =
  | (ExecutionResult & { alreadyFinished: boolean })
  | { alreadyFinished: true; run: ExecutionResult["run"]; snapshot: null };

export type RunAttemptSystemOptions = {
  resources: SystemResources;
  executionSnapshotSystem: ExecutionSnapshotSystem;
  batchSystem: BatchSystem;
  waitpointSystem: WaitpointSystem;
  delayedRunSystem: DelayedRunSystem;
  retryWarmStartThresholdMs?: number;
  finalizationGuardDelayMs?: number;
  duplicateAttemptStartCheck?: RunEngineOptions["duplicateAttemptStartCheck"];
  machines: RunEngineOptions["machines"];
  redisOptions: RedisOptions;
  staleCompletionNotes: StaleCompletionNotes;
  staleCompletionMode?: RunEngineOptions["staleCompletionMode"];
};

type BackwardsCompatibleTaskRunExecution = Omit<TaskRunExecution, "task" | "attempt" | "run"> & {
  task: TaskRunExecution["task"] & {
    exportName: string | undefined;
  };
  attempt: TaskRunExecution["attempt"] & {
    id: string;
    backgroundWorkerId: string;
    backgroundWorkerTaskId: string;
    status: string;
  };
  run: TaskRunExecution["run"] & {
    context: undefined;
    durationMs: number;
    costInCents: number;
    baseCostInCents: number;
  };
};

const ORG_FRESH_TTL = 60000 * 60 * 24; // 1 day
const ORG_STALE_TTL = 60000 * 60 * 24 * 2; // 2 days
const PROJECT_FRESH_TTL = 60000 * 60 * 24; // 1 day
const PROJECT_STALE_TTL = 60000 * 60 * 24 * 2; // 2 days
const TASK_FRESH_TTL = 60000 * 60 * 24; // 1 day
const TASK_STALE_TTL = 60000 * 60 * 24 * 2; // 2 days
const MACHINE_PRESET_FRESH_TTL = 60000 * 60 * 24; // 1 day
const MACHINE_PRESET_STALE_TTL = 60000 * 60 * 24 * 2; // 2 days
const DEPLOYMENT_CONTEXT_SHAPE = "v2";
const DEPLOYMENT_FRESH_TTL = 60000 * 60 * 24; // 1 day
const DEPLOYMENT_STALE_TTL = 60000 * 60 * 24 * 2; // 2 days
const QUEUE_FRESH_TTL = 60000 * 60; // 1 hour
const QUEUE_STALE_TTL = 60000 * 60 * 2; // 2 hours

/**
 * How many times the finalization guard defers to an in-flight cancellation before
 * delivering anyway. The worker-owned states normally exit within a heartbeat cycle
 * or two, so exhausting this budget means the heartbeat itself was lost; resuming the
 * parent with the identical cancel error then beats watching forever.
 */
const MAX_FINALIZATION_GUARD_DEFERRALS = 10;

export class RunAttemptSystem {
  private readonly $: SystemResources;
  private readonly executionSnapshotSystem: ExecutionSnapshotSystem;
  private readonly batchSystem: BatchSystem;
  private readonly waitpointSystem: WaitpointSystem;
  private readonly delayedRunSystem: DelayedRunSystem;
  private readonly finalizationGuardDelayMs: number;
  private readonly rederivationsCounter: Counter;
  private readonly releasesCounter: Counter;
  private readonly restoreOutcomesCounter: Counter;
  private readonly computeFallbacksRefusedCounter: Counter;
  private readonly duplicateAttemptStartsCounter: Counter;
  private readonly staleCompletionsCounter: Counter;
  private readonly cache: UnkeyCache<{
    tasks: BackwardsCompatibleTaskRunExecution["task"];
    machinePresets: MachinePreset;
    deployments: TaskRunExecutionDeployment;
    queues: TaskRunExecutionQueue;
    projects: TaskRunExecutionProject;
    orgs: TaskRunExecutionOrganization;
  }>;

  constructor(private readonly options: RunAttemptSystemOptions) {
    this.$ = options.resources;
    this.executionSnapshotSystem = options.executionSnapshotSystem;
    this.batchSystem = options.batchSystem;
    this.waitpointSystem = options.waitpointSystem;
    this.delayedRunSystem = options.delayedRunSystem;
    this.finalizationGuardDelayMs = options.finalizationGuardDelayMs ?? 60_000;
    this.rederivationsCounter = this.$.meter.createCounter(
      "run_attempt_system.finalization_rederivations",
      {
        description:
          "Lost run-finalization side effects re-delivered by the ensureRunFinalized guard",
        unit: "runs",
      }
    );
    this.releasesCounter = this.$.meter.createCounter("run_engine.run_releases", {
      description:
        "Dequeued runs a worker released before they started, by reason and result: requeued, dropped when the run could not be requeued (as when its dequeue budget is used up) and failed, or conflict",
      unit: "releases",
    });
    this.restoreOutcomesCounter = this.$.meter.createCounter("run_engine.restore_outcomes", {
      description: "Failed restores reported by a supervisor, by outcome, reason and result",
      unit: "reports",
    });
    this.computeFallbacksRefusedCounter = this.$.meter.createCounter(
      COMPUTE_FALLBACKS_REFUSED_COUNTER.name,
      { description: COMPUTE_FALLBACKS_REFUSED_COUNTER.description, unit: "runs" }
    );
    this.duplicateAttemptStartsCounter = this.$.meter.createCounter(
      "run_engine.duplicate_attempt_starts",
      {
        description: "Attempt starts for a run that already has an attempt executing, by outcome",
        unit: "requests",
      }
    );
    this.staleCompletionsCounter = this.$.meter.createCounter("run_engine.stale_completions", {
      description:
        "Attempt completions naming a snapshot that is no longer the latest, by mode, rule, whether the completion was ok, and result (settled, refused, or would_settle when the mode refuses what enforce would settle)",
      unit: "requests",
    });

    const ctx = new DefaultStatefulContext();
    const memory = createLRUMemoryStore(5000);
    const redisCacheStore = new RedisCacheStore({
      name: "run-attempt-system",
      connection: {
        ...options.redisOptions,
        keyPrefix: "engine:run-attempt-system:cache:",
      },
      useModernCacheKeyBuilder: true,
    });

    this.cache = createCache({
      orgs: new Namespace<TaskRunExecutionOrganization>(ctx, {
        stores: [memory, redisCacheStore],
        fresh: ORG_FRESH_TTL,
        stale: ORG_STALE_TTL,
      }),
      projects: new Namespace<TaskRunExecutionProject>(ctx, {
        stores: [memory, redisCacheStore],
        fresh: PROJECT_FRESH_TTL,
        stale: PROJECT_STALE_TTL,
      }),
      tasks: new Namespace<BackwardsCompatibleTaskRunExecution["task"]>(ctx, {
        stores: [memory, redisCacheStore],
        fresh: TASK_FRESH_TTL,
        stale: TASK_STALE_TTL,
      }),
      machinePresets: new Namespace<MachinePreset>(ctx, {
        stores: [memory, redisCacheStore],
        fresh: MACHINE_PRESET_FRESH_TTL,
        stale: MACHINE_PRESET_STALE_TTL,
      }),
      deployments: new Namespace<TaskRunExecutionDeployment>(ctx, {
        stores: [memory, redisCacheStore],
        fresh: DEPLOYMENT_FRESH_TTL,
        stale: DEPLOYMENT_STALE_TTL,
      }),
      queues: new Namespace<TaskRunExecutionQueue>(ctx, {
        stores: [memory, redisCacheStore],
        fresh: QUEUE_FRESH_TTL,
        stale: QUEUE_STALE_TTL,
      }),
    });
  }

  public async resolveTaskRunContext(runId: string): Promise<TaskRunContext> {
    // read-your-writes: a just-created/locked run may not be on a replica yet; read the owning primary
    // so a live run's execution context resolves instead of throwing a spurious 404.
    const run = await this.$.runStore.findRunOnPrimary(
      {
        id: runId,
      },
      {
        select: {
          id: true,
          createdAt: true,
          updatedAt: true,
          executedAt: true,
          baseCostInCents: true,
          projectId: true,
          organizationId: true,
          friendlyId: true,
          lockedById: true,
          lockedQueueId: true,
          queue: true,
          attemptNumber: true,
          status: true,
          ttl: true,
          machinePreset: true,
          runTags: true,
          isTest: true,
          replayedFromTaskRunFriendlyId: true,
          idempotencyKey: true,
          idempotencyKeyOptions: true,
          startedAt: true,
          maxAttempts: true,
          taskVersion: true,
          maxDurationInSeconds: true,
          usageDurationMs: true,
          costInCents: true,
          traceContext: true,
          priorityMs: true,
          taskIdentifier: true,
          runtimeEnvironmentId: true,
          parentTaskRunId: true,
          rootTaskRunId: true,
          batchId: true,
          workerQueue: true,
          region: true,
        },
      }
    );

    if (!run) {
      throw new ServiceValidationError("Task run not found", 404);
    }

    const env = await this.$.controlPlaneResolver.resolveAuthenticatedEnv(run.runtimeEnvironmentId);

    if (!env) {
      throw new ServiceValidationError("Task run environment not found", 404);
    }

    const [task, queue, organization, project, machinePreset, deployment] = await Promise.all([
      run.lockedById
        ? this.#resolveTaskRunExecutionTask(run.lockedById)
        : Promise.resolve({
            id: run.taskIdentifier,
            filePath: "unknown",
          }),
      this.#resolveTaskRunExecutionQueue({
        lockedQueueId: run.lockedQueueId ?? undefined,
        queueName: run.queue,
        runtimeEnvironmentId: env.id,
      }),
      this.#resolveTaskRunExecutionOrganization(env.organizationId),
      this.#resolveTaskRunExecutionProjectByRuntimeEnvironmentId(env.id),
      run.lockedById
        ? this.#resolveTaskRunExecutionMachinePreset(run.lockedById, run.machinePreset)
        : Promise.resolve(
            getMachinePreset({
              defaultMachine: this.options.machines.defaultMachine,
              machines: this.options.machines.machines,
              config: undefined,
              run,
            })
          ),
      run.lockedById
        ? this.#resolveTaskRunExecutionDeployment(run.lockedById)
        : Promise.resolve(undefined),
    ]);

    return {
      run: {
        id: run.friendlyId,
        tags: run.runTags,
        isTest: run.isTest,
        isReplay: !!run.replayedFromTaskRunFriendlyId,
        createdAt: run.createdAt,
        startedAt: run.startedAt ?? run.createdAt,
        idempotencyKey: getUserProvidedIdempotencyKey(run) ?? undefined,
        idempotencyKeyScope: extractIdempotencyKeyScope(run),
        maxAttempts: run.maxAttempts ?? undefined,
        version: run.taskVersion ?? "unknown",
        maxDuration: run.maxDurationInSeconds ?? undefined,
        priority: run.priorityMs === 0 ? undefined : run.priorityMs / 1_000,
        parentTaskRunId: run.parentTaskRunId ? RunId.toFriendlyId(run.parentTaskRunId) : undefined,
        rootTaskRunId: run.rootTaskRunId ? RunId.toFriendlyId(run.rootTaskRunId) : undefined,
        region:
          env.type !== "DEVELOPMENT" ? regionForDisplay(run.region, run.workerQueue) : undefined,
      },
      attempt: {
        number: run.attemptNumber ?? 1,
        startedAt: run.startedAt ?? new Date(),
      },
      task,
      queue,
      organization,
      project,
      machine: machinePreset,
      deployment,
      environment: {
        id: env.id,
        slug: env.slug,
        type: env.type,
        branchName: env.branchName ?? undefined,
        git: safeParseGitMeta(env.git),
      },
      batch: run.batchId ? { id: BatchId.toFriendlyId(run.batchId) } : undefined,
    };
  }

  public async startRunAttempt({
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
    enforceDuplicateAttemptStart?: boolean;
    requiresRunToken?: boolean;
    tx?: PrismaClientOrTransaction;
  }): Promise<EngineStartRunAttemptResult> {
    const prisma = tx ?? this.$.prisma;

    return startSpan(
      this.$.tracer,
      "startRunAttempt",
      async (span) => {
        return this.$.runLock.lock("startRunAttempt", [runId], async () => {
          const latestSnapshot = await getLatestExecutionSnapshot(
            prisma,
            runId,
            this.$.runStore,
            environmentId
          );

          if (latestSnapshot.id !== snapshotId) {
            //if there is a big delay between the snapshot and the attempt, the snapshot might have changed
            //we just want to log because elsewhere it should have been put back into a state where it can be attempted
            this.$.logger.warn(
              "RunEngine.createRunAttempt(): snapshot has changed since the attempt was created, ignoring.",
              {
                snapshotId,
                latestSnapshotId: latestSnapshot.id,
              }
            );
            throw new ServiceValidationError("Snapshot changed inside startRunAttempt", 409, {
              snapshotId,
              latestSnapshotId: latestSnapshot.id,
            });
          }

          this.#checkDuplicateAttemptStart(latestSnapshot, runnerId, enforceDuplicateAttemptStart);

          const taskRun = await this.$.runStore.findRun(
            {
              id: runId,
            },
            {
              select: {
                id: true,
                friendlyId: true,
                attemptNumber: true,
                projectId: true,
                runtimeEnvironmentId: true,
                status: true,
                lockedById: true,
                ttl: true,
                annotations: true,
              },
            },
            // read-your-writes on the owning primary (dequeue just wrote lockedById; a replica lags).
            prisma
          );

          this.$.logger.debug("Creating a task run attempt", { taskRun });

          if (!taskRun) {
            throw new ServiceValidationError("Task run not found", 404);
          }

          span.setAttribute("projectId", taskRun.projectId);
          span.setAttribute("environmentId", taskRun.runtimeEnvironmentId);
          span.setAttribute("taskRunId", taskRun.id);
          span.setAttribute("taskRunFriendlyId", taskRun.friendlyId);

          if (isFinishedOrPendingFinished(latestSnapshot.executionStatus)) {
            throw new ServiceValidationError("Task run is already finished", 400);
          }

          if (!taskRun.lockedById) {
            throw new ServiceValidationError("Task run is not locked", 400);
          }

          //increment the attempt number (start at 1)
          const nextAttemptNumber = (taskRun.attemptNumber ?? 0) + 1;

          if (nextAttemptNumber > MAX_TASK_RUN_ATTEMPTS) {
            await this.attemptFailed({
              runId: taskRun.id,
              snapshotId,
              completion: {
                ok: false,
                id: taskRun.id,
                error: {
                  type: "INTERNAL_ERROR",
                  code: "TASK_RUN_CRASHED",
                  message: "Max attempts reached.",
                },
              },
              tx: prisma,
            });
            throw new ServiceValidationError("Max attempts reached", 400);
          }

          // An earlier snapshot unit still pending would make the snapshot's prepare busy and fail the
          // start after the callback has acked the TTL job, which a rollback does not undo. Settle it
          // first; only a run with MemoryDB residency can have one.
          const previousRoute = snapshotRouteFromSnapshot(latestSnapshot);
          if (
            previousRoute.residency === "mirrored" ||
            previousRoute.residency === "redis-primary"
          ) {
            await this.$.runStore.settlePendingUnit(taskRun.id);
          }

          // Atomic unit: the attempt bump (startAttempt) and the EXECUTING snapshot must
          // commit together or a crash between them leaves the run EXECUTING with no snapshot. Under
          // the run-ops split these route to the SAME owning DB but, as two router calls, would each
          // auto-commit. `runStore.runInTransaction(runId, ...)` wraps both in ONE transaction on the
          // run's owning store; the inner writes go through the tx-bound `store` (not the router).
          const [transactionError, result] = await tryCatch(
            this.$.runStore.runInTransaction(taskRun.id, async (store, tx) => {
              const run = await store.startAttempt(
                taskRun.id,
                {
                  attemptNumber: nextAttemptNumber,
                  executedAt: taskRun.attemptNumber === null ? new Date() : undefined,
                  isWarmStart: isWarmStart ?? false,
                  annotations: stampWorkerAnnotations(taskRun.annotations, {
                    workerCell,
                    workerLane,
                    requiresRunToken,
                  }),
                },
                {
                  select: {
                    id: true,
                    createdAt: true,
                    updatedAt: true,
                    executedAt: true,
                    baseCostInCents: true,
                    projectId: true,
                    organizationId: true,
                    friendlyId: true,
                    lockedById: true,
                    lockedQueueId: true,
                    queue: true,
                    attemptNumber: true,
                    status: true,
                    ttl: true,
                    metadata: true,
                    metadataType: true,
                    machinePreset: true,
                    payload: true,
                    payloadType: true,
                    runTags: true,
                    isTest: true,
                    replayedFromTaskRunFriendlyId: true,
                    idempotencyKey: true,
                    idempotencyKeyOptions: true,
                    startedAt: true,
                    maxAttempts: true,
                    taskVersion: true,
                    maxDurationInSeconds: true,
                    usageDurationMs: true,
                    costInCents: true,
                    traceContext: true,
                    priorityMs: true,
                    batchId: true,
                    realtimeStreamsVersion: true,
                    runtimeEnvironmentId: true,
                    parentTaskRunId: true,
                    rootTaskRunId: true,
                    workerQueue: true,
                    region: true,
                    taskEventStore: true,
                  },
                },
                tx
              );

              const newSnapshot = await this.executionSnapshotSystem.createExecutionSnapshot(
                tx,
                {
                  run,
                  snapshot: {
                    executionStatus: "EXECUTING",
                    description: `Attempt created, starting execution${
                      isWarmStart ? " (warm start)" : ""
                    }`,
                  },
                  previousSnapshotId: latestSnapshot.id,
                  previousSnapshot: latestSnapshot,
                  snapshotRoute: previousRoute,
                  environmentId: latestSnapshot.environmentId,
                  environmentType: latestSnapshot.environmentType,
                  projectId: latestSnapshot.projectId,
                  organizationId: latestSnapshot.organizationId,
                  batchId: latestSnapshot.batchId ?? undefined,
                  completedWaitpoints: latestSnapshot.completedWaitpoints,
                  workerId,
                  runnerId,
                },
                store
              );

              if (taskRun.ttl) {
                //don't expire the run, it's going to execute
                await this.$.worker.ack(`expireRun:${taskRun.id}`);
              }

              return { updatedRun: run, snapshot: newSnapshot };
            })
          );

          if (transactionError) {
            this.$.logger.error("RunEngine.createRunAttempt(): prisma.$transaction error", {
              error: transactionError,
            });
            throw new ServiceValidationError(
              "Failed to update task run and execution snapshot",
              500
            );
          }

          if (!result) {
            this.$.logger.error("RunEngine.createRunAttempt(): failed to create task run attempt", {
              runId: taskRun.id,
              nextAttemptNumber,
            });
            throw new ServiceValidationError("Failed to create task run attempt", 500);
          }

          const { updatedRun, snapshot } = result;

          const env = await this.$.controlPlaneResolver.resolveAuthenticatedEnv(
            updatedRun.runtimeEnvironmentId
          );

          if (!env) {
            throw new ServiceValidationError("Task run environment not found", 404);
          }

          const machinePreset = await this.#resolveTaskRunExecutionMachinePreset(
            taskRun.lockedById,
            updatedRun.machinePreset
          );

          this.$.eventBus.emit("runAttemptStarted", {
            time: new Date(),
            run: {
              id: updatedRun.id,
              status: updatedRun.status,
              createdAt: updatedRun.createdAt,
              updatedAt: updatedRun.updatedAt,
              attemptNumber: nextAttemptNumber,
              baseCostInCents: updatedRun.baseCostInCents,
              executedAt: updatedRun.executedAt ?? undefined,
              runTags: updatedRun.runTags,
              batchId: updatedRun.batchId,
              region: updatedRun.region,
              workerQueue: updatedRun.workerQueue,
              machinePreset: machinePreset.name,
            },
            organization: {
              id: env.organizationId,
            },
            project: {
              id: updatedRun.projectId,
            },
            environment: {
              id: env.id,
              type: env.type,
            },
          });

          const environmentGit = safeParseGitMeta(env.git);

          const [metadata, task, queue, organization, project, deployment] = await Promise.all([
            parsePacket({
              data: updatedRun.metadata ?? undefined,
              dataType: updatedRun.metadataType,
            }),
            this.#resolveTaskRunExecutionTask(taskRun.lockedById),
            this.#resolveTaskRunExecutionQueue({
              lockedQueueId: updatedRun.lockedQueueId ?? undefined,
              queueName: updatedRun.queue,
              runtimeEnvironmentId: env.id,
            }),
            this.#resolveTaskRunExecutionOrganization(env.organizationId),
            this.#resolveTaskRunExecutionProjectByRuntimeEnvironmentId(env.id),
            this.#resolveTaskRunExecutionDeployment(taskRun.lockedById),
          ]);

          const execution: BackwardsCompatibleTaskRunExecution = {
            attempt: {
              number: nextAttemptNumber,
              startedAt: latestSnapshot.updatedAt,
              /** @deprecated */
              id: "deprecated",
              /** @deprecated */
              backgroundWorkerId: "deprecated",
              /** @deprecated */
              backgroundWorkerTaskId: "deprecated",
              /** @deprecated */
              status: "deprecated",
            },
            run: {
              id: updatedRun.friendlyId,
              payload: updatedRun.payload,
              payloadType: updatedRun.payloadType,
              createdAt: updatedRun.createdAt,
              tags: updatedRun.runTags,
              isTest: updatedRun.isTest,
              isReplay: !!updatedRun.replayedFromTaskRunFriendlyId,
              idempotencyKey: getUserProvidedIdempotencyKey(updatedRun) ?? undefined,
              idempotencyKeyScope: extractIdempotencyKeyScope(updatedRun),
              startedAt: updatedRun.startedAt ?? updatedRun.createdAt,
              maxAttempts: updatedRun.maxAttempts ?? undefined,
              version: updatedRun.taskVersion ?? "unknown",
              metadata,
              maxDuration: updatedRun.maxDurationInSeconds ?? undefined,
              /** @deprecated */
              context: undefined,
              /** @deprecated */
              durationMs: updatedRun.usageDurationMs,
              /** @deprecated */
              costInCents: updatedRun.costInCents,
              /** @deprecated */
              baseCostInCents: updatedRun.baseCostInCents,
              traceContext: updatedRun.traceContext as Record<string, string | undefined>,
              priority: updatedRun.priorityMs === 0 ? undefined : updatedRun.priorityMs / 1_000,
              parentTaskRunId: updatedRun.parentTaskRunId
                ? RunId.toFriendlyId(updatedRun.parentTaskRunId)
                : undefined,
              rootTaskRunId: updatedRun.rootTaskRunId
                ? RunId.toFriendlyId(updatedRun.rootTaskRunId)
                : undefined,
              region:
                env.type !== "DEVELOPMENT"
                  ? regionForDisplay(updatedRun.region, updatedRun.workerQueue)
                  : undefined,
              realtimeStreamsVersion: updatedRun.realtimeStreamsVersion ?? undefined,
            },
            task,
            queue,
            environment: {
              id: env.id,
              slug: env.slug,
              type: env.type,
              branchName: env.branchName ?? undefined,
              git: environmentGit,
            },
            organization,
            project,
            machine: machinePreset,
            deployment,
            batch: updatedRun.batchId
              ? {
                  id: BatchId.toFriendlyId(updatedRun.batchId),
                }
              : undefined,
          };

          return { run: updatedRun, snapshot, execution };
        });
      },
      {
        attributes: { runId, snapshotId },
      }
    );
  }

  public async completeRunAttempt({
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
    forceRequeue?: boolean;
    workerId?: string;
    runnerId?: string;
    environmentId?: string;
  }): Promise<CompleteRunAttemptResult> {
    switch (completion.ok) {
      case true: {
        return this.attemptSucceeded({
          runId,
          snapshotId,
          completion,
          attemptNumber,
          tx: this.$.prisma,
          workerId,
          runnerId,
          environmentId,
        });
      }
      case false: {
        return this.attemptFailed({
          runId,
          snapshotId,
          completion,
          attemptNumber,
          forceRequeue,
          tx: this.$.prisma,
          workerId,
          runnerId,
          environmentId,
        });
      }
    }
  }

  public async attemptSucceeded({
    runId,
    snapshotId,
    completion,
    attemptNumber,
    tx,
    workerId,
    runnerId,
    environmentId,
  }: {
    runId: string;
    snapshotId: string;
    completion: TaskRunSuccessfulExecutionResult;
    attemptNumber?: number;
    tx: PrismaClientOrTransaction;
    workerId?: string;
    runnerId?: string;
    environmentId?: string;
  }): Promise<CompleteRunAttemptResult> {
    const prisma = tx ?? this.$.prisma;

    return startSpan(
      this.$.tracer,
      "#completeRunAttemptSuccess",
      async (span) => {
        // Set from this completion's primary run read: a run this read proves unmarked skips the
        // separate marker reads of its cleanup, association lookup and terminal release.
        let releaseMarkerObservation: (() => void) | undefined;
        try {
          return await this.$.runLock.lock("attemptSucceeded", [runId], async () => {
            const latestSnapshot = await getLatestExecutionSnapshot(
              prisma,
              runId,
              this.$.runStore,
              environmentId,
              undefined,
              { skipCompletedWaitpoints: true }
            );

            if (attemptNumber !== undefined && attemptNumber !== latestSnapshot.attemptNumber) {
              throw new ServiceValidationError("Completion attempt does not match snapshot", 400);
            }

            if (latestSnapshot.id !== snapshotId) {
              return this.#settleOrRefuseStaleCompletion({
                runId,
                snapshotId,
                latestSnapshot,
                completion,
                workerId,
                runnerId,
                environmentId,
                tx: prisma,
              });
            }

            if (latestSnapshot.executionStatus === "FINISHED") {
              throw new ServiceValidationError("Run is already finished", 400);
            }

            await this.#notifyMetadataUpdated(runId, completion);

            span.setAttribute("completionStatus", completion.ok);
            span.setAttribute("runId", runId);

            const completedAt = new Date();

            // Read current usage totals on the owning primary (read-your-writes; a replica lags)
            const currentRun = await this.$.runStore.findRunOnPrimary(
              { id: runId },
              {
                select: {
                  usageDurationMs: true,
                  costInCents: true,
                  machinePreset: true,
                  annotations: true,
                },
              }
            );

            if (!currentRun) {
              throw new ServiceValidationError("Run not found", 404);
            }
            // This primary read already carries the waitpoint store marker. A marked run is remembered;
            // an unmarked one is held as unmarked until the lock is released, since only a marker write
            // under this run's lock can change it.
            releaseMarkerObservation = this.waitpointSystem.observeRunAnnotationsUnderLock(
              runId,
              currentRun.annotations
            );

            // Calculate new usage totals
            const updatedUsage = this.#calculateUpdatedUsage({
              runId,
              currentUsageDurationMs: currentRun.usageDurationMs,
              currentCostInCents: currentRun.costInCents,
              attemptDurationMs: completion.usage?.durationMs ?? 0,
              machinePresetName: currentRun.machinePreset,
              environmentType: latestSnapshot.environmentType,
            });

            await this.#scheduleFinalizationGuard(runId);

            // A run can reach successful completion while a store block and its watchers are still installed
            // (a completion racing an in-flight block). FINISHED is terminal for that block, but store
            // watcher keys have no TTL, so without an explicit release the block leaks forever. Arm a
            // write-ahead cleanup obligation for the EXACT observed block BEFORE the terminal transition, so a
            // crash after FINISHED commits but before the inline release still converges. Dark by
            // construction: a never-enabled org resolves no block and a run with no store block arms nothing,
            // adding no MemoryDB read or new Postgres cleanup while disabled. Enabled successful completions
            // may release legacy edges as part of the terminal cleanup.
            const waitpointStoreEnabledAtSuccess =
              await this.waitpointSystem.isWaitpointStoreEnabled(latestSnapshot.organizationId);
            const successCleanupObligation = waitpointStoreEnabledAtSuccess
              ? await this.waitpointSystem.armBlockerCleanupObligation({
                  runId,
                  organizationId: latestSnapshot.organizationId,
                  transitionId: SnapshotId.generate().id,
                })
              : undefined;

            // A run has one RUN waitpoint, in Postgres or in the store, and its association can't change
            // while this run's lock is held. When the store holds it, the Postgres association read on the
            // terminal write would always miss, so it is left out of the select. The lookup is the same gated
            // store discovery the completion would otherwise make after the write.
            // A failed lookup isn't fatal here: the run keeps the Postgres association in the select and
            // the store is asked after the terminal write, where the finalization guard can replay it.
            let storeAssociationLookedUp = false;
            let storeAssociatedWaitpointId: string | undefined;
            try {
              if (
                this.waitpointSystem.isStoreRoutingWired &&
                waitpointStoreEnabledAtSuccess &&
                (await this.waitpointSystem.isStoreRoutingEnabled(latestSnapshot.organizationId))
              ) {
                storeAssociatedWaitpointId =
                  await this.waitpointSystem.resolveAssociatedRunWaitpointId({
                    runId,
                    organizationId: latestSnapshot.organizationId,
                  });
                storeAssociationLookedUp = true;
              }
            } catch (error) {
              storeAssociatedWaitpointId = undefined;
              this.$.logger.warn(
                "attemptSucceeded: store association lookup failed before the write",
                {
                  runId,
                  error,
                }
              );
            }

            const run = await this.$.runStore.completeAttemptSuccess(
              runId,
              {
                completedAt,
                output: completion.output,
                outputType: completion.outputType,
                usageDurationMs: updatedUsage.usageDurationMs,
                costInCents: updatedUsage.costInCents,
                snapshot: {
                  ...this.executionSnapshotSystem.nextSnapshotIdentity(latestSnapshot, runId),
                  executionStatus: "FINISHED",
                  description: "Task completed successfully",
                  snapshotRoute: snapshotRouteFromSnapshot(latestSnapshot),
                  runStatus: "COMPLETED_SUCCESSFULLY",
                  attemptNumber: latestSnapshot.attemptNumber,
                  environmentId: latestSnapshot.environmentId,
                  environmentType: latestSnapshot.environmentType,
                  projectId: latestSnapshot.projectId,
                  organizationId: latestSnapshot.organizationId,
                  workerId,
                  runnerId,
                },
              },
              {
                select: {
                  id: true,
                  friendlyId: true,
                  status: true,
                  attemptNumber: true,
                  spanId: true,
                  updatedAt: true,
                  associatedWaitpoint: storeAssociatedWaitpointId
                    ? false
                    : {
                        select: {
                          id: true,
                        },
                      },
                  batchId: true,
                  createdAt: true,
                  completedAt: true,
                  taskEventStore: true,
                  parentTaskRunId: true,
                  usageDurationMs: true,
                  costInCents: true,
                  runtimeEnvironmentId: true,
                  projectId: true,
                },
              },
              prisma
            );

            const env = await this.$.controlPlaneResolver.resolveEnv(run.runtimeEnvironmentId);

            if (!env) {
              throw new ServiceValidationError("Task run environment not found", 404);
            }

            const newSnapshot = await getLatestExecutionSnapshot(
              prisma,
              runId,
              this.$.runStore,
              undefined,
              latestSnapshot.organizationId
            );

            await this.$.runQueue.acknowledgeMessage({
              orgId: env.organizationId,
              environmentId: env.id,
              messageId: runId,
            });

            // We need to manually emit this as we created the final snapshot as part of the task run update
            this.$.eventBus.emit("executionSnapshotCreated", {
              time: newSnapshot.createdAt,
              run: {
                id: newSnapshot.runId,
              },
              snapshot: {
                ...newSnapshot,
                completedWaitpointIds: newSnapshot.completedWaitpoints.map((wp) => wp.id),
              },
            });

            // Complete the waitpoint if it exists (runs without waiting parents have no waitpoint). A store
            // RUN waitpoint has no Postgres row, so resolve the id from the run anchor via the shared
            // association-discovery helper; the completion then routes to the owning store by id shape.
            let associatedWaitpointId = run.associatedWaitpoint?.id;
            if (!associatedWaitpointId && storeAssociationLookedUp) {
              // Found before the write; routing is still rechecked after it.
              associatedWaitpointId =
                storeAssociatedWaitpointId &&
                (await this.waitpointSystem.isStoreRoutingEnabled(env.organizationId))
                  ? storeAssociatedWaitpointId
                  : undefined;
            } else if (
              !associatedWaitpointId &&
              this.waitpointSystem.isStoreRoutingWired &&
              // Reuse only the disabled decision; enabled work must recheck after the terminal write.
              waitpointStoreEnabledAtSuccess &&
              (await this.waitpointSystem.isStoreRoutingEnabled(env.organizationId))
            ) {
              associatedWaitpointId = await this.waitpointSystem.resolveAssociatedRunWaitpointId({
                runId,
                organizationId: env.organizationId,
              });
            }
            if (associatedWaitpointId) {
              await this.waitpointSystem.completeWaitpoint({
                id: associatedWaitpointId,
                // Store replay fingerprints the output, so an empty string must match the durable run.
                // Keep the existing truthiness behavior for legacy waitpoints.
                output: (
                  classifyWaitpointCoordinator(associatedWaitpointId) === "store" &&
                  this.waitpointSystem.isStoreRoutingWired &&
                  (await this.waitpointSystem.isStoreRoutingEnabled(env.organizationId))
                    ? completion.output != null
                    : completion.output
                )
                  ? { value: completion.output!, type: completion.outputType, isError: false }
                  : undefined,
                organizationId: env.organizationId,
              });
            }

            this.$.eventBus.emit("runSucceeded", {
              time: completedAt,
              run: {
                id: runId,
                status: run.status,
                spanId: run.spanId,
                output: completion.output,
                outputType: completion.outputType,
                createdAt: run.createdAt,
                completedAt: run.completedAt,
                taskEventStore: run.taskEventStore,
                usageDurationMs: run.usageDurationMs,
                costInCents: run.costInCents,
                updatedAt: run.updatedAt,
                attemptNumber: run.attemptNumber ?? 1,
              },
              organization: {
                id: env.organizationId,
              },
              project: {
                id: run.projectId,
              },
              environment: {
                id: run.runtimeEnvironmentId,
              },
            });

            await this.#finalizeRun(
              run,
              latestSnapshot.organizationId,
              waitpointStoreEnabledAtSuccess,
              true
            );

            // Release the store block terminal-first AFTER the durable FINISHED transition and every success
            // side effect, and only if the pre-commit arm observed a block. Gated on the obligation so a
            // legacy/never-enabled/no-block run makes no store call and gains no cleanup. A throw here leaves
            // the run finalized and the armed obligation to re-drive the release (idempotent, fenced).
            if (successCleanupObligation) {
              await this.waitpointSystem.settleBlockerCleanupAfterAttemptFailure({
                obligation: successCleanupObligation,
                runId,
                organizationId: latestSnapshot.organizationId,
                outcome: "terminal",
                succeeded: true,
              });
            }

            return {
              attemptStatus: "RUN_FINISHED",
              snapshot: newSnapshot,
              run,
            };
          });
        } finally {
          // The unmarked observation is only valid while this completion holds the run lock.
          releaseMarkerObservation?.();
        }
      },
      {
        attributes: { runId, snapshotId },
      }
    );
  }

  public async attemptFailed({
    runId,
    snapshotId,
    workerId,
    runnerId,
    completion,
    attemptNumber,
    forceRequeue,
    resetQueueAttempts,
    environmentId,
    suppressAlerts,
    tx,
  }: {
    runId: string;
    snapshotId: string;
    workerId?: string;
    runnerId?: string;
    completion: TaskRunFailedExecutionResult;
    attemptNumber?: number;
    suppressAlerts?: boolean;
    forceRequeue?: boolean;
    // Defaults to !forceRequeue, so a forced requeue keeps spending the queue's redelivery budget.
    resetQueueAttempts?: boolean;
    environmentId?: string;
    tx: PrismaClientOrTransaction;
  }): Promise<CompleteRunAttemptResult> {
    const prisma = this.$.prisma;

    return startSpan(
      this.$.tracer,
      "completeRunAttemptFailure",
      async (span) => {
        return this.$.runLock.lock("attemptFailed", [runId], async () => {
          const latestSnapshot = await getLatestExecutionSnapshot(
            prisma,
            runId,
            this.$.runStore,
            environmentId,
            undefined,
            { skipCompletedWaitpoints: true }
          );

          if (attemptNumber !== undefined && attemptNumber !== latestSnapshot.attemptNumber) {
            throw new ServiceValidationError("Completion attempt does not match snapshot", 400);
          }

          if (latestSnapshot.id !== snapshotId) {
            return this.#settleOrRefuseStaleCompletion({
              runId,
              snapshotId,
              latestSnapshot,
              completion,
              forceRequeue,
              resetQueueAttempts,
              workerId,
              runnerId,
              environmentId,
              tx,
            });
          }

          if (latestSnapshot.executionStatus === "FINISHED") {
            throw new ServiceValidationError("Run is already finished", 400);
          }

          await this.#notifyMetadataUpdated(runId, completion);

          span.setAttribute("completionStatus", completion.ok);

          const waitpointStoreEnabled = await this.waitpointSystem.isWaitpointStoreEnabled(
            latestSnapshot.organizationId
          );
          if (!waitpointStoreEnabled) {
            // Preserve the legacy failure boundary: blockers are cleared in the caller's client BEFORE
            // retry settings are read or a forced-requeue failure event is emitted. The ordinary caller
            // passes a real client here, so a later lookup failure must not leave its edges behind.
            await this.$.runStore.deleteManyTaskRunWaitpoints({ where: { taskRunId: runId } }, tx);
          }

          const failedAt = new Date();

          const retryResult = await retryOutcomeFromCompletion(
            // read-your-writes: lock-time maxAttempts/lockedRetryConfig may not be on a replica yet
            this.$.prisma,
            this.$.runStore,
            {
              runId,
              error: completion.error,
              retryUsingQueue: forceRequeue ?? false,
              retrySettings: completion.retry,
              attemptNumber: latestSnapshot.attemptNumber,
            }
          );

          // Force requeue means it was crashed so the attempt span needs to be closed
          if (forceRequeue) {
            // read-your-writes: the run was just written in this flow; read the owning primary so the
            // requeue event re-read cannot false-miss on a lagging replica (mirrors the :906 read).
            const minimalRun = await this.$.runStore.findRunOnPrimary(
              {
                id: runId,
              },
              {
                select: {
                  status: true,
                  spanId: true,
                  maxAttempts: true,
                  taskEventStore: true,
                  createdAt: true,
                  completedAt: true,
                  updatedAt: true,
                },
              }
            );

            if (!minimalRun) {
              throw new ServiceValidationError("Run not found", 404);
            }

            this.$.eventBus.emit("runAttemptFailed", {
              time: failedAt,
              run: {
                id: runId,
                status: minimalRun.status,
                spanId: minimalRun.spanId,
                error: completion.error,
                attemptNumber: latestSnapshot.attemptNumber ?? 0,
                createdAt: minimalRun.createdAt,
                completedAt: minimalRun.completedAt,
                taskEventStore: minimalRun.taskEventStore,
                updatedAt: minimalRun.updatedAt,
              },
            });
          }

          // Enabled store/mixed runs retain their write-ahead fence and exact transition identity.
          // Legacy-only enabled runs still clear before the transition through the existing helper.
          // OFF already cleared above and must neither delete twice nor mint a cleanup transition id.
          const cleanupTransitionId = waitpointStoreEnabled ? SnapshotId.generate().id : undefined;
          const cleanupObligation = cleanupTransitionId
            ? await this.waitpointSystem.prepareFailedAttemptCleanup({
                runId,
                organizationId: latestSnapshot.organizationId,
                transitionId: cleanupTransitionId,
                tx,
              })
            : undefined;

          switch (retryResult.outcome) {
            case "cancel_run": {
              const result = await this.cancelRun({
                runId,
                organizationId: latestSnapshot.organizationId,
                completedAt: failedAt,
                reason: retryResult.reason,
                finalizeRun: true,
                attemptDurationMs: completion.usage?.durationMs,
                // attemptFailed already armed and settles the cleanup obligation for this cancellation.
                delegateStoreCleanup: true,
                tx: prisma,
              });
              // Terminal-first cleanup, AFTER the durable cancel transition and outside the tx.
              if (cleanupObligation) {
                await this.waitpointSystem.settleBlockerCleanupAfterAttemptFailure({
                  obligation: cleanupObligation,
                  runId,
                  organizationId: latestSnapshot.organizationId,
                  outcome: "cancelled",
                });
              }
              if (result.snapshot === null) {
                // Not reachable for a run with a live attempt.
                throw new Error(
                  `cancelRun returned no snapshot for run ${runId} with a live attempt`
                );
              }
              return {
                attemptStatus:
                  result.snapshot.executionStatus === "PENDING_CANCEL"
                    ? "RUN_PENDING_CANCEL"
                    : "RUN_FINISHED",
                ...result,
              };
            }
            case "fail_run": {
              const result = await this.#permanentlyFailRun({
                runId,
                latestSnapshot,
                failedAt,
                error: retryResult.sanitizedError,
                workerId,
                runnerId,
                attemptDurationMs: completion.usage?.durationMs,
                waitpointStoreEnabled,
                suppressAlerts,
              });
              // Terminal-first cleanup, AFTER the durable terminal transition and outside the tx.
              if (cleanupObligation) {
                await this.waitpointSystem.settleBlockerCleanupAfterAttemptFailure({
                  obligation: cleanupObligation,
                  runId,
                  organizationId: latestSnapshot.organizationId,
                  outcome: "terminal",
                });
              }
              return result;
            }
            case "retry": {
              const retryAt = new Date(retryResult.settings.timestamp);

              // Calculate new usage totals using the current machine's rate
              // (retryResult includes current usage values from the read in retryOutcomeFromCompletion)
              const updatedUsage = this.#calculateUpdatedUsage({
                runId,
                currentUsageDurationMs: retryResult.usageDurationMs,
                currentCostInCents: retryResult.costInCents,
                attemptDurationMs: completion.usage?.durationMs ?? 0,
                machinePresetName: retryResult.machinePreset,
                environmentType: latestSnapshot.environmentType,
              });

              const run = await this.$.runStore.recordRetryOutcome(
                runId,
                {
                  machinePreset: retryResult.machine,
                  usageDurationMs: updatedUsage.usageDurationMs,
                  costInCents: updatedUsage.costInCents,
                },
                {
                  select: {
                    id: true,
                    friendlyId: true,
                    status: true,
                    attemptNumber: true,
                    spanId: true,
                    queue: true,
                    workerQueue: true,
                    taskIdentifier: true,
                    traceContext: true,
                    baseCostInCents: true,
                    runTags: true,
                    batchId: true,
                    createdAt: true,
                    completedAt: true,
                    updatedAt: true,
                    taskEventStore: true,
                    runtimeEnvironmentId: true,
                  },
                },
                this.$.prisma
              );

              const env = await this.$.controlPlaneResolver.resolveAuthenticatedEnv(
                run.runtimeEnvironmentId
              );

              if (!env) {
                throw new ServiceValidationError("Task run environment not found", 404);
              }

              const nextAttemptNumber =
                latestSnapshot.attemptNumber === null ? 1 : latestSnapshot.attemptNumber + 1;

              if (retryResult.wasOOMError) {
                this.$.eventBus.emit("runAttemptFailed", {
                  time: failedAt,
                  run: {
                    id: runId,
                    status: run.status,
                    spanId: run.spanId,
                    error: completion.error,
                    attemptNumber: latestSnapshot.attemptNumber ?? 0,
                    createdAt: run.createdAt,
                    completedAt: run.completedAt,
                    taskEventStore: run.taskEventStore,
                    updatedAt: run.updatedAt,
                  },
                });
              }

              this.$.eventBus.emit("runRetryScheduled", {
                time: failedAt,
                run: {
                  id: run.id,
                  status: run.status,
                  friendlyId: run.friendlyId,
                  attemptNumber: nextAttemptNumber,
                  queue: run.queue,
                  taskIdentifier: run.taskIdentifier,
                  traceContext: run.traceContext as Record<string, string | undefined>,
                  baseCostInCents: run.baseCostInCents,
                  spanId: run.spanId,
                  nextMachineAfterOOM: retryResult.machine,
                  updatedAt: run.updatedAt,
                  error: completion.error,
                  createdAt: run.createdAt,
                  taskEventStore: run.taskEventStore,
                  runTags: run.runTags,
                  batchId: run.batchId,
                },
                organization: {
                  id: env.organizationId,
                },
                environment: env,
                retryAt,
              });

              //if it's a long delay and we support checkpointing, put it back in the queue
              if (
                forceRequeue ||
                retryResult.method === "queue" ||
                (this.options.retryWarmStartThresholdMs !== undefined &&
                  retryResult.settings.delay >= this.options.retryWarmStartThresholdMs)
              ) {
                //we nack the message, requeuing it for later
                const nackResult = await this.tryNackAndRequeue({
                  run,
                  snapshotRoute: snapshotRouteFromSnapshot(latestSnapshot),
                  previousSnapshot: latestSnapshot,
                  environment: env,
                  orgId: env.organizationId,
                  projectId: env.project.id,
                  timestamp: retryAt.getTime(),
                  resetQueueAttempts: resetQueueAttempts ?? !forceRequeue,
                  workerQueue: workerQueueForPublish(
                    run,
                    env,
                    undefined,
                    this.$.legacyToV2WorkerQueues
                  ),
                  error: {
                    type: "INTERNAL_ERROR",
                    code: "TASK_RUN_DEQUEUED_MAX_RETRIES",
                    message: `We tried to dequeue the run the maximum number of times but it wouldn't start executing`,
                  },
                  // Stamp the requeue transition so a replayed cleanup obligation can prove it committed.
                  transitionSnapshotId: cleanupTransitionId,
                  tx: prisma,
                });

                // AFTER the durable nack/requeue transition, outside the tx: a run that could not requeue
                // is terminal (terminal-first); a requeued run is retryable, so its old block is abandoned
                // and fenced WITHOUT terminalizing it, leaving the next attempt free to block again.
                if (cleanupObligation) {
                  await this.waitpointSystem.settleBlockerCleanupAfterAttemptFailure({
                    obligation: cleanupObligation,
                    runId,
                    organizationId: latestSnapshot.organizationId,
                    outcome: nackResult.wasRequeued ? "retry" : "terminal",
                  });
                }

                if (!nackResult.wasRequeued) {
                  return {
                    attemptStatus: "RUN_FINISHED",
                    ...nackResult,
                  };
                } else {
                  return { attemptStatus: "RETRY_QUEUED", ...nackResult };
                }
              }

              //it will continue running because the retry delay is short
              const newSnapshot = await this.executionSnapshotSystem.createExecutionSnapshot(
                prisma,
                {
                  // Stamp the cleanup transition id so a replayed obligation can prove THIS retry committed.
                  snapshotId: cleanupTransitionId,
                  run,
                  snapshot: {
                    executionStatus: "EXECUTING",
                    description: RETRY_IMMEDIATELY_SNAPSHOT_DESCRIPTION,
                  },
                  previousSnapshotId: latestSnapshot.id,
                  previousSnapshot: latestSnapshot,
                  snapshotRoute: snapshotRouteFromSnapshot(latestSnapshot),
                  environmentId: latestSnapshot.environmentId,
                  environmentType: latestSnapshot.environmentType,
                  projectId: latestSnapshot.projectId,
                  organizationId: latestSnapshot.organizationId,
                  workerId,
                  runnerId,
                }
              );

              //the worker can fetch the latest snapshot and should create a new attempt
              await sendNotificationToWorker({
                runId,
                snapshot: newSnapshot,
                eventBus: this.$.eventBus,
              });

              // AFTER the durable retry transition, outside the tx: abandon and fence the old attempt's
              // block WITHOUT terminalizing the run, so the next attempt can open a fresh block cycle.
              if (cleanupObligation) {
                await this.waitpointSystem.settleBlockerCleanupAfterAttemptFailure({
                  obligation: cleanupObligation,
                  runId,
                  organizationId: latestSnapshot.organizationId,
                  outcome: "retry",
                });
              }

              return {
                attemptStatus: "RETRY_IMMEDIATELY",
                ...executionResultFromSnapshot(newSnapshot),
              };
            }
          }
        });
      },
      {
        attributes: { runId, snapshotId },
      }
    );
  }

  /**
   * A completion that names a snapshot that is no longer the latest. Called with the run lock held.
   *
   * When the latest snapshot is the engine's own continue of the named one, no checkpoint sits
   * between them, so the sender is the process that owns the latest snapshot and it has just said
   * its task is over: nothing else will ever complete that snapshot. The attempt is settled now. A
   * failure is applied as if it had named the latest snapshot. A success is not: the run was
   * resuming from a wait the task did not await, so the attempt fails with an error that says so.
   *
   * Anything else is refused as before. A refusal sent by the runner that owns the latest snapshot
   * is noted, so a later stall of that snapshot can say why.
   *
   * All of that is the "enforce" mode. In "count" and "classify" every stale completion is refused
   * as before and nothing is noted: the counter and the logs say what "enforce" would have done.
   */
  async #settleOrRefuseStaleCompletion({
    runId,
    snapshotId,
    latestSnapshot,
    completion,
    forceRequeue,
    resetQueueAttempts,
    workerId,
    runnerId,
    environmentId,
    tx,
  }: {
    runId: string;
    snapshotId: string;
    latestSnapshot: EnhancedExecutionSnapshot;
    completion: TaskRunExecutionResult;
    forceRequeue?: boolean;
    resetQueueAttempts?: boolean;
    workerId?: string;
    runnerId?: string;
    environmentId?: string;
    tx: PrismaClientOrTransaction;
  }): Promise<CompleteRunAttemptResult> {
    const conflict = new ServiceValidationError(
      "Snapshot ID doesn't match the latest snapshot",
      400,
      {
        code: "SNAPSHOT_CONFLICT",
        latestSnapshotId: latestSnapshot.id,
      }
    );

    const mode = this.options.staleCompletionMode ?? "count";

    const fields = {
      mode,
      runId,
      postedSnapshotId: snapshotId,
      latestSnapshotId: latestSnapshot.id,
      latestExecutionStatus: latestSnapshot.executionStatus,
      attemptNumber: latestSnapshot.attemptNumber,
      completionOk: completion.ok,
      runnerId,
    };
    const count = (
      rule: StaleCompletionRule,
      result: "settled" | "would_settle" | "refused" | "settle_failed"
    ) =>
      this.staleCompletionsCounter.add(1, {
        mode,
        rule,
        result,
        completion: completion.ok ? "ok" : "failed",
        environment_type: latestSnapshot.environmentType,
      });

    // Any error while classifying or settling falls back to the refusal.
    const [ruleError, classified] = await tryCatch(
      this.#staleCompletionRule({
        runId,
        snapshotId,
        latestSnapshot,
        runnerId,
        // "count" adds nothing to the request, so it does not read the named snapshot.
        readNamedSnapshot: mode !== "count",
      })
    );
    const rule = classified ?? "other";
    if (ruleError) {
      this.$.logger.error("Stale completion: failed to classify, refusing", {
        ...fields,
        error: ruleError,
      });
    }

    const settles =
      rule === "waitpoint_continue" ||
      rule === "waitpoint_continue_unverified" ||
      rule === "restore_continue";

    if (settles && mode !== "enforce") {
      count(rule, "would_settle");
      this.$.logger.info("Stale completion refused, enforce mode would settle it", {
        ...fields,
        rule,
      });
      throw conflict;
    }

    if (settles) {
      const [settleError, settled] = await tryCatch(
        this.attemptFailed({
          runId,
          snapshotId: latestSnapshot.id,
          workerId,
          runnerId,
          environmentId,
          forceRequeue,
          resetQueueAttempts,
          completion: completion.ok
            ? {
                ok: false,
                id: completion.id,
                error: RETURNED_WHILE_RESUMING_ERROR,
                usage: completion.usage,
                taskIdentifier: completion.taskIdentifier,
                metadata: completion.metadata,
                flushedMetadata: completion.flushedMetadata,
              }
            : completion,
          tx,
        })
      );

      if (!settleError) {
        count(rule, "settled");
        this.$.logger.info("Stale completion settled on the latest snapshot", {
          ...fields,
          rule,
          attemptStatus: settled.attemptStatus,
        });
        return settled;
      }

      count(rule, "settle_failed");
      this.$.logger.error("Stale completion: failed to settle, refusing", {
        ...fields,
        rule,
        error: settleError,
      });
      throw conflict;
    }

    count(rule, "refused");

    if (rule === "finished") {
      // A replay after the run finished: routine, and there is no stall to explain.
      this.$.logger.debug("Stale completion refused", { ...fields, rule });
      throw conflict;
    }

    // Only the runner that owns the latest snapshot can explain a later stall of it. The process
    // a checkpoint was taken of says nothing about its restored copy.
    const ownsLatestSnapshot = !!runnerId && latestSnapshot.runnerId === runnerId;

    this.$.logger.info("Stale completion refused", { ...fields, rule, ownsLatestSnapshot });

    if (mode === "enforce" && ownsLatestSnapshot) {
      await this.options.staleCompletionNotes.write(runId, {
        postedSnapshotId: snapshotId,
        latestSnapshotId: latestSnapshot.id,
        attemptNumber: latestSnapshot.attemptNumber,
        ok: completion.ok,
        at: Date.now(),
      });
    }
    throw conflict;
  }

  /** A whitelist: a snapshot made by a retry, a cancel, a requeue or a suspend never matches. */
  async #staleCompletionRule({
    runId,
    snapshotId,
    latestSnapshot,
    runnerId,
    readNamedSnapshot,
  }: {
    runId: string;
    snapshotId: string;
    latestSnapshot: EnhancedExecutionSnapshot;
    runnerId?: string;
    readNamedSnapshot: boolean;
  }): Promise<StaleCompletionRule> {
    if (latestSnapshot.executionStatus === "FINISHED") {
      return "finished";
    }

    if (
      latestSnapshot.executionStatus !== "EXECUTING" ||
      latestSnapshot.previousSnapshotId !== snapshotId
    ) {
      return "other";
    }

    // The same test continueRunExecution uses to answer a retried continue.
    if (latestSnapshot.description === CONTINUED_AFTER_SUSPENDED_DESCRIPTION) {
      return (latestSnapshot.runnerId ?? undefined) === runnerId ? "restore_continue" : "other";
    }

    if (latestSnapshot.description === CONTINUED_WHILST_EXECUTING_DESCRIPTION) {
      if (!readNamedSnapshot) {
        return "waitpoint_continue_unverified";
      }

      // This continue carries no runner id, so compare with the snapshot the sender named.
      const posted = await this.$.runStore.findExecutionSnapshot(
        { where: { id: snapshotId, runId }, select: { runnerId: true } },
        this.$.prisma,
        latestSnapshot.organizationId
      );
      if (!posted) {
        return "other";
      }

      return !posted.runnerId || !runnerId || posted.runnerId === runnerId
        ? "waitpoint_continue"
        : "other";
    }

    return "other";
  }

  public async systemFailure({
    runId,
    organizationId,
    error,
    suppressAlerts,
    tx,
  }: {
    runId: string;
    organizationId?: string;
    error: TaskRunInternalError;
    suppressAlerts?: boolean;
    tx?: PrismaClientOrTransaction;
  }): Promise<CompleteRunAttemptResult> {
    const prisma = tx ?? this.$.prisma;

    return startSpan(
      this.$.tracer,
      "systemFailure",
      async (span) => {
        const latestSnapshot = await getLatestExecutionSnapshot(
          prisma,
          runId,
          this.$.runStore,
          undefined,
          organizationId,
          { skipCompletedWaitpoints: true }
        );

        //already finished
        if (latestSnapshot.executionStatus === "FINISHED") {
          //todo check run is in the correct state
          return {
            attemptStatus: "RUN_FINISHED",
            snapshot: latestSnapshot,
            run: {
              id: runId,
              friendlyId: latestSnapshot.runFriendlyId,
              status: latestSnapshot.runStatus,
              attemptNumber: latestSnapshot.attemptNumber,
            },
          };
        }

        const result = await this.attemptFailed({
          runId,
          snapshotId: latestSnapshot.id,
          completion: {
            ok: false,
            id: runId,
            error,
          },
          suppressAlerts,
          tx: prisma,
        });

        return result;
      },
      {
        attributes: {
          runId,
        },
      }
    );
  }

  public async tryNackAndRequeue({
    run,
    snapshotRoute,
    previousSnapshot,
    environment,
    orgId,
    projectId,
    timestamp,
    error,
    workerId,
    runnerId,
    checkpointId,
    checkpointStore,
    completedWaitpoints,
    batchId,
    resetQueueAttempts = false,
    workerQueue,
    transitionSnapshotId,
    moveToWorkerQueue,
    description,
    previousSnapshotId,
    tx,
  }: {
    run: { id: string };
    snapshotRoute?: SnapshotRouteWire;
    previousSnapshot?: PreviousSnapshot;
    environment: {
      id: string;
      type: RuntimeEnvironmentType;
    };
    orgId: string;
    projectId: string;
    timestamp?: number;
    error: TaskRunInternalError;
    workerId?: string;
    runnerId?: string;
    checkpointId?: string;
    checkpointStore?: "state";
    tx?: PrismaClientOrTransaction;
    completedWaitpoints?: {
      id: string;
      index?: number;
    }[];
    batchId?: string;
    /**
     * Pass when the worker reported the attempt's failure itself (an ordinary task retry), so the
     * queue's redelivery budget is reset rather than consumed. Engine-detected stalls and dequeue
     * failures leave it unset so a run that never comes back healthy is still bounded.
     */
    resetQueueAttempts?: boolean;
    // A caller-minted transition id stamped on the requeue's QUEUED snapshot, so a write-ahead cleanup
    // obligation can prove this requeue committed. Omitted by callers with no such obligation.
    transitionSnapshotId?: string;
    workerQueue?: string;
    /** Also moves the run to this worker queue, so later deliveries and retries use it. */
    moveToWorkerQueue?: string;
    description?: string;
    previousSnapshotId?: string;
  }): Promise<{ wasRequeued: boolean } & ExecutionResult> {
    const prisma = tx ?? this.$.prisma;

    return await this.$.runLock.lock("tryNackAndRequeue", [run.id], async () => {
      //we nack the message, this allows another worker to pick up the run
      const gotRequeued = await this.$.runQueue.nackMessage({
        orgId,
        environmentId: environment.id,
        messageId: run.id,
        retryAt: timestamp,
        resetAttemptCount: resetQueueAttempts,
        workerQueue: moveToWorkerQueue ?? workerQueue,
      });

      if (!gotRequeued) {
        const result = await this.systemFailure({
          runId: run.id,
          organizationId: orgId,
          error,
          tx: prisma,
        });
        return { wasRequeued: false, ...result };
      }

      const requeuedRun = await this.$.runStore.requeueRun(
        run.id,
        {
          select: {
            id: true,
            status: true,
            attemptNumber: true,
          },
          workerQueue: moveToWorkerQueue,
        },
        prisma
      );

      const newSnapshot = await this.executionSnapshotSystem.createExecutionSnapshot(prisma, {
        snapshotId: transitionSnapshotId,
        run: requeuedRun,
        snapshotRoute,
        previousSnapshot,
        snapshot: {
          executionStatus: "QUEUED",
          description: description ?? "Requeued the run after a failure",
        },
        environmentId: environment.id,
        environmentType: environment.type,
        projectId: projectId,
        organizationId: orgId,
        workerId,
        runnerId,
        checkpointId,
        checkpointStore,
        completedWaitpoints,
        batchId,
        previousSnapshotId,
      });

      return {
        wasRequeued: true,
        snapshot: {
          id: newSnapshot.id,
          friendlyId: newSnapshot.friendlyId,
          executionStatus: newSnapshot.executionStatus,
          description: newSnapshot.description,
          createdAt: newSnapshot.createdAt,
        },
        run: {
          id: newSnapshot.runId,
          friendlyId: newSnapshot.runFriendlyId,
          status: newSnapshot.runStatus,
          attemptNumber: newSnapshot.attemptNumber,
        },
      };
    });
  }

  public async reportRestoreOutcome({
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
    const prisma = this.$.prisma;

    return await this.$.runLock.lock("reportRestoreOutcome", [runId], async () => {
      const latestSnapshot = await getLatestExecutionSnapshot(
        prisma,
        runId,
        this.$.runStore,
        environmentId
      );
      // read-your-writes: the attempt's lock-time retry config may not be on a replica yet
      const run = await this.$.runStore.findRunOnPrimary(
        { id: runId },
        { select: { workerQueue: true, lockedRetryConfig: true, annotations: true } }
      );

      // A cold start has no checkpoint to lose, so it cannot fail; a restore cannot change lanes.
      if (
        latestSnapshot.id !== snapshotId ||
        latestSnapshot.executionStatus !== "PENDING_EXECUTING" ||
        (outcome === "fail" && !latestSnapshot.checkpointId) ||
        (outcome === "fallback" && latestSnapshot.checkpointId) ||
        (servesWorkerQueue &&
          !servesRun(run, latestSnapshot, servesWorkerQueue, this.$.legacyToV2WorkerQueues))
      ) {
        this.restoreOutcomesCounter.add(1, {
          outcome,
          reason: metricReason(reason),
          result: "conflict",
        });
        this.$.logger.debug(
          "reportRestoreOutcome: snapshot is no longer the restore to report on",
          {
            runId,
            snapshotId,
            outcome,
            reason,
            latestSnapshotId: latestSnapshot.id,
            latestExecutionStatus: latestSnapshot.executionStatus,
            latestCheckpointId: latestSnapshot.checkpointId,
            workerQueue: run?.workerQueue,
            workerId,
          }
        );

        return {
          ok: false,
          code: "SNAPSHOT_CONFLICT",
          latestSnapshotId: latestSnapshot.id,
          latestExecutionStatus: latestSnapshot.executionStatus,
        };
      }

      const detail = `${reason}${message ? `: ${message}` : ""}`;
      let willRetry: boolean;

      switch (outcome) {
        case "requeue":
        case "fallback": {
          let moveToWorkerQueue: string | undefined;
          if (outcome === "fallback") {
            // A run that must stay on compute (a sandbox, or a compute-only org's run) is
            // requeued in place.
            const why = run !== null ? computeOnlyReason(run.annotations) : undefined;
            if (run && why) {
              this.computeFallbacksRefusedCounter.add(1, { site: "cold_start", why });
              this.$.logger.info("reportRestoreOutcome: cold start kept on compute", {
                runId,
                workerQueue: run.workerQueue,
                why,
              });
            }
            const target = run && !why ? fallbackWorkerQueue?.(run.workerQueue) : undefined;
            // Without a worker queue to move to, it is requeued where it is.
            moveToWorkerQueue = target !== run?.workerQueue ? target : undefined;
            this.$.logger.info("reportRestoreOutcome: moving a cold start", {
              runId,
              workerQueue: run?.workerQueue,
              moveToWorkerQueue,
            });
          }
          const requeued = await this.tryNackAndRequeue({
            run: { id: runId },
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
            workerId,
            runnerId,
            error: dequeuedMaxRetriesError(latestSnapshot.checkpointId),
            snapshotRoute: snapshotRouteFromSnapshot(latestSnapshot),
            moveToWorkerQueue,
            tx: prisma,
          });
          willRetry = requeued.wasRequeued;
          break;
        }
        case "fail": {
          const failed = await this.attemptFailed({
            runId,
            snapshotId: latestSnapshot.id,
            workerId,
            runnerId,
            environmentId,
            completion: {
              ok: false,
              id: runId,
              error: {
                type: "INTERNAL_ERROR",
                code: "TASK_RUN_CRASHED",
                message: `The run could not be restored: ${reason}`,
              },
              retry: retrySettingsFromLockedConfig(
                run?.lockedRetryConfig,
                latestSnapshot.attemptNumber
              ),
            },
            forceRequeue: true,
            // The retry starts from scratch, so earlier restore requeues must not count against it.
            resetQueueAttempts: true,
            tx: prisma,
          });
          willRetry =
            failed.attemptStatus === "RETRY_QUEUED" || failed.attemptStatus === "RETRY_IMMEDIATELY";
          break;
        }
        default: {
          assertNever(outcome);
        }
      }

      this.restoreOutcomesCounter.add(1, {
        outcome,
        reason: metricReason(reason),
        result: "applied",
      });
      const fields = { runId, snapshotId, outcome, reason, detail, willRetry };
      if (willRetry) {
        this.$.logger.info("reportRestoreOutcome: applied", fields);
      } else {
        this.$.logger.warn("reportRestoreOutcome: applied, the run will not retry", fields);
      }

      return { ok: true, outcome };
    });
  }

  public async releaseRun({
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
    const prisma = this.$.prisma;

    return await this.$.runLock.lock("releaseRun", [runId], async () => {
      const latestSnapshot = await getLatestExecutionSnapshot(
        prisma,
        runId,
        this.$.runStore,
        environmentId
      );

      let refused =
        latestSnapshot.id !== snapshotId || latestSnapshot.executionStatus !== "PENDING_EXECUTING";
      if (!refused && servesWorkerQueue) {
        const run = await this.$.runStore.findRunOnPrimary(
          { id: runId },
          { select: { workerQueue: true } }
        );
        refused = !servesRun(run, latestSnapshot, servesWorkerQueue, this.$.legacyToV2WorkerQueues);
      }

      if (refused) {
        this.releasesCounter.add(1, { reason: metricReason(reason), result: "conflict" });
        this.$.logger.debug(
          "releaseRun: refused, the snapshot moved on or the worker does not serve the run",
          {
            runId,
            snapshotId,
            reason,
            latestSnapshotId: latestSnapshot.id,
            latestExecutionStatus: latestSnapshot.executionStatus,
            workerId,
          }
        );

        return {
          ok: false,
          code: "SNAPSHOT_CONFLICT",
          latestSnapshotId: latestSnapshot.id,
          latestExecutionStatus: latestSnapshot.executionStatus,
        };
      }

      const { wasRequeued } = await this.tryNackAndRequeue({
        run: { id: runId },
        snapshotRoute: snapshotRouteFromSnapshot(latestSnapshot),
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
        workerId,
        runnerId,
        error: dequeuedMaxRetriesError(latestSnapshot.checkpointId),
        description: `Released before the run started: ${reason}`,
        previousSnapshotId: latestSnapshot.id,
        previousSnapshot: latestSnapshot,
        tx: prisma,
      });

      this.releasesCounter.add(1, {
        reason: metricReason(reason),
        result: wasRequeued ? "requeued" : "dropped",
      });
      const fields = { runId, snapshotId, reason, workerId, runnerId };
      if (wasRequeued) {
        this.$.logger.info("releaseRun: requeued", fields);
      } else {
        this.$.logger.warn("releaseRun: the run could not be requeued and failed", fields);
      }

      return { ok: true, requeued: wasRequeued };
    });
  }

  /**
  Call this to cancel a run.
  If the run is in-progress it will change it's state to PENDING_CANCEL and notify the worker.
  If the run is not in-progress it will finish it.
  You can pass `finalizeRun` in if you know it's no longer running, e.g. the worker has messaged to say it's done.
  You can optionally pass `attemptDurationMs` if you have completion data with usage info.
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
    attemptDurationMs,
    delegateStoreCleanup,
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
    attemptDurationMs?: number;
    // When the caller already owns the store-blocker cleanup for this cancellation (attemptFailed arms
    // and settles its own obligation), cancelRun does not arm or release a second one. Every direct
    // caller leaves it unset, so a direct cancellation of a store-blocked run releases its block itself.
    delegateStoreCleanup?: boolean;
    tx?: PrismaClientOrTransaction;
  }): Promise<CancelRunResult> {
    const prisma = tx ?? this.$.prisma;

    return startSpan(this.$.tracer, "cancelRun", async (span) => {
      return this.$.runLock.lock("cancelRun", [runId], async (): Promise<CancelRunResult> => {
        const { snapshot: latestSnapshot, finishedRun } =
          await getLatestExecutionSnapshotOrFinishedRun(
            prisma,
            runId,
            this.$.runStore,
            organizationId,
            { id: true, friendlyId: true, attemptNumber: true, taskEventStore: true },
            { skipCompletedWaitpoints: true }
          );
        if (finishedRun) {
          if (bulkActionId) {
            await this.$.runStore.recordBulkActionMembership(runId, bulkActionId, prisma);
          }
          this.$.logger.warn("cancelRun: snapshot state expired or absent, run already finished", {
            runId,
            status: finishedRun.status,
          });
          return { alreadyFinished: true, run: finishedRun, snapshot: null };
        }

        //already finished, do nothing
        if (latestSnapshot.executionStatus === "FINISHED") {
          if (bulkActionId) {
            await this.$.runStore.recordBulkActionMembership(runId, bulkActionId, prisma);
          }
          return {
            alreadyFinished: true,
            ...executionResultFromSnapshot(latestSnapshot),
          };
        }

        //is pending cancellation and we're not finalizing, alert the worker again
        if (latestSnapshot.executionStatus === "PENDING_CANCEL" && !finalizeRun) {
          await sendNotificationToWorker({
            runId,
            snapshot: latestSnapshot,
            eventBus: this.$.eventBus,
          });
          return {
            alreadyFinished: false,
            ...executionResultFromSnapshot(latestSnapshot),
          };
        }

        // Arm the store-blocker cleanup obligation BEFORE the terminal transition (only when this run
        // holds an observed store block, so legacy/never-enabled cancellations arm nothing and stay on
        // their current path), unless the caller owns cleanup. A crash after the transition but before the
        // inline release is then re-driven; the handler releases on durable terminal status.
        // One flag decision per direct cancellation; #finalizeRun below reuses only a disabled one.
        const waitpointStoreEnabledAtCancellation = delegateStoreCleanup
          ? undefined
          : await this.waitpointSystem.isWaitpointStoreEnabled(latestSnapshot.organizationId);
        const cancelCleanupObligation = !waitpointStoreEnabledAtCancellation
          ? undefined
          : await this.waitpointSystem.armBlockerCleanupObligation({
              runId,
              organizationId: latestSnapshot.organizationId,
              transitionId: SnapshotId.generate().id,
            });

        const reuseStoredReason =
          reason === undefined && latestSnapshot.executionStatus === "PENDING_CANCEL";

        // Calculate updated usage if we have attempt duration data
        let usageUpdate: { usageDurationMs: number; costInCents: number } | undefined;
        if (attemptDurationMs !== undefined || reuseStoredReason) {
          const currentRun = await this.$.runStore.findRunOnPrimary(
            { id: runId },
            {
              select: {
                usageDurationMs: true,
                costInCents: true,
                machinePreset: true,
                error: true,
              },
            }
          );

          if (!currentRun) {
            throw new ServiceValidationError("Run not found", 404);
          }

          if (reuseStoredReason) {
            const storedError = TaskRunError.safeParse(currentRun.error);
            if (storedError.success && storedError.data.type === "STRING_ERROR") {
              reason = storedError.data.raw;
            }
          }

          if (attemptDurationMs !== undefined) {
            usageUpdate = this.#calculateUpdatedUsage({
              runId,
              currentUsageDurationMs: currentRun.usageDurationMs,
              currentCostInCents: currentRun.costInCents,
              attemptDurationMs,
              machinePresetName: currentRun.machinePreset,
              environmentType: latestSnapshot.environmentType,
            });
          }
        }

        reason ??= "Canceled by user";
        const error = sanitizeError({ type: "STRING_ERROR", raw: reason });

        await this.#scheduleFinalizationGuard(runId);

        const run = await this.$.runStore.cancelRun(
          runId,
          {
            completedAt: finalizeRun ? (completedAt ?? new Date()) : completedAt,
            error,
            ...(bulkActionId && { bulkActionId }),
            ...(usageUpdate && {
              usageDurationMs: usageUpdate.usageDurationMs,
              costInCents: usageUpdate.costInCents,
            }),
          },
          {
            select: {
              id: true,
              friendlyId: true,
              status: true,
              attemptNumber: true,
              spanId: true,
              batchId: true,
              createdAt: true,
              completedAt: true,
              taskEventStore: true,
              parentTaskRunId: true,
              delayUntil: true,
              updatedAt: true,
              runtimeEnvironmentId: true,
              associatedWaitpoint: {
                select: {
                  id: true,
                },
              },
              childRuns: {
                select: {
                  id: true,
                },
              },
            },
          },
          prisma
        );

        const env = await this.$.controlPlaneResolver.resolveEnv(run.runtimeEnvironmentId);

        if (!env) {
          throw new ServiceValidationError("Task run environment not found", 404);
        }

        //if the run is delayed and hasn't started yet, we need to prevent it being added to the queue in future
        if (isInitialState(latestSnapshot.executionStatus) && run.delayUntil) {
          await this.delayedRunSystem.preventDelayedRunFromBeingEnqueued({ runId });
        }

        //remove it from the queue and release concurrency
        await this.$.runQueue.acknowledgeMessage(
          { orgId: env.organizationId, environmentId: env.id, messageId: runId },
          {
            removeFromWorkerQueue: true,
          }
        );

        //if executing, we need to message the worker to cancel the run and put it into `PENDING_CANCEL` status
        //unless finalizeRun is true (worker is known to be dead), in which case skip straight to FINISHED
        if (
          isExecuting(latestSnapshot.executionStatus) ||
          isPendingExecuting(latestSnapshot.executionStatus)
        ) {
          if (!finalizeRun) {
            const newSnapshot = await this.executionSnapshotSystem.createExecutionSnapshot(prisma, {
              run,
              snapshot: {
                executionStatus: "PENDING_CANCEL",
                description: "Run was cancelled",
              },
              previousSnapshotId: latestSnapshot.id,
              previousSnapshot: latestSnapshot,
              snapshotRoute: snapshotRouteFromSnapshot(latestSnapshot),
              environmentId: latestSnapshot.environmentId,
              environmentType: latestSnapshot.environmentType,
              projectId: latestSnapshot.projectId,
              organizationId: latestSnapshot.organizationId,
              workerId,
              runnerId,
            });

            //the worker needs to be notified so it can kill the run and complete the attempt
            await sendNotificationToWorker({
              runId,
              snapshot: newSnapshot,
              eventBus: this.$.eventBus,
            });
            // PENDING_CANCEL is terminal for the store block: release it terminal-first (fenced) after the
            // durable transition, and ack the obligation. Only when this run held a store block.
            if (cancelCleanupObligation) {
              await this.waitpointSystem.settleBlockerCleanupAfterAttemptFailure({
                obligation: cancelCleanupObligation,
                runId,
                organizationId: latestSnapshot.organizationId,
                outcome: "cancelled",
              });
            }
            return {
              alreadyFinished: false,
              ...executionResultFromSnapshot(newSnapshot),
            };
          }
          // finalizeRun is true — fall through to finish the run immediately
        }

        //not executing, so we will actually finish the run
        const newSnapshot = await this.executionSnapshotSystem.createExecutionSnapshot(prisma, {
          run,
          snapshot: {
            executionStatus: "FINISHED",
            description: "Run was cancelled, not finished",
          },
          previousSnapshotId: latestSnapshot.id,
          previousSnapshot: latestSnapshot,
          snapshotRoute: snapshotRouteFromSnapshot(latestSnapshot),
          environmentId: latestSnapshot.environmentId,
          environmentType: latestSnapshot.environmentType,
          projectId: latestSnapshot.projectId,
          organizationId: latestSnapshot.organizationId,
          workerId,
          runnerId,
        });

        // Complete the associated RUN waitpoint (legacy row or store-derived) if the run has one.
        const cancelledWaitpointId =
          run.associatedWaitpoint?.id ??
          (this.waitpointSystem.isStoreRoutingWired &&
          // Delegated cleanup has no earlier decision; otherwise only a known false skips discovery.
          waitpointStoreEnabledAtCancellation !== false &&
          (await this.waitpointSystem.isStoreRoutingEnabled(latestSnapshot.organizationId))
            ? await this.waitpointSystem.resolveAssociatedRunWaitpointId({
                runId,
                organizationId: latestSnapshot.organizationId,
              })
            : undefined);
        if (cancelledWaitpointId) {
          await this.waitpointSystem.completeWaitpoint({
            id: cancelledWaitpointId,
            output: {
              value:
                classifyWaitpointCoordinator(cancelledWaitpointId) === "store" &&
                this.waitpointSystem.isStoreRoutingWired &&
                (await this.waitpointSystem.isStoreRoutingEnabled(latestSnapshot.organizationId))
                  ? this.waitpointSystem.serializeRunError(cancelledWaitpointId, error)
                  : JSON.stringify(error),
              isError: true,
            },
            organizationId: latestSnapshot.organizationId,
          });
        }

        await this.#finalizeRun(
          run,
          latestSnapshot.organizationId,
          waitpointStoreEnabledAtCancellation
        );

        // FINISHED is terminal for the store block: release it terminal-first (fenced) after the durable
        // transition, and ack the obligation. Only when this run held a store block.
        if (cancelCleanupObligation) {
          await this.waitpointSystem.settleBlockerCleanupAfterAttemptFailure({
            obligation: cancelCleanupObligation,
            runId,
            organizationId: latestSnapshot.organizationId,
            outcome: "cancelled",
          });
        }

        this.$.eventBus.emit("runCancelled", {
          time: new Date(),
          run: {
            id: run.id,
            status: run.status,
            friendlyId: run.friendlyId,
            spanId: run.spanId,
            taskEventStore: run.taskEventStore,
            createdAt: run.createdAt,
            completedAt: run.completedAt,
            error,
            updatedAt: run.updatedAt,
            attemptNumber: run.attemptNumber ?? 1,
          },
          organization: {
            id: latestSnapshot.organizationId,
          },
          project: {
            id: latestSnapshot.projectId,
          },
          environment: {
            id: latestSnapshot.environmentId,
          },
        });

        //schedule the cancellation of all the child runs
        //it will call this function for each child,
        //which will recursively cancel all children if they need to be
        if (run.childRuns.length > 0) {
          for (const childRun of run.childRuns) {
            await this.$.worker.enqueue({
              id: `cancelRun:${childRun.id}`,
              job: "cancelRun",
              payload: { runId: childRun.id, completedAt: run.completedAt ?? new Date(), reason },
            });
          }
        }

        return {
          alreadyFinished: false,
          ...executionResultFromSnapshot(newSnapshot),
        };
      });
    });
  }

  /**
   * A runner starts an attempt from the PENDING_EXECUTING snapshot a dequeue wrote, or from the
   * EXECUTING snapshot written when a failed attempt is retried in the same process. Any other
   * executing snapshot means an attempt is already running.
   */
  #checkDuplicateAttemptStart(
    latestSnapshot: Pick<
      EnhancedExecutionSnapshot,
      "id" | "runId" | "executionStatus" | "description" | "attemptNumber" | "runnerId"
    >,
    runnerId: string | undefined,
    enforce = false
  ) {
    const mode = enforce ? "enforce" : (this.options.duplicateAttemptStartCheck ?? "log");
    if (
      mode === "off" ||
      !isExecuting(latestSnapshot.executionStatus) ||
      latestSnapshot.description === RETRY_IMMEDIATELY_SNAPSHOT_DESCRIPTION
    ) {
      return;
    }

    const enforced = mode === "enforce";
    this.duplicateAttemptStartsCounter.add(1, { outcome: enforced ? "refused" : "logged" });
    this.$.logger.warn("startRunAttempt: the run already has an attempt executing", {
      runId: latestSnapshot.runId,
      snapshotId: latestSnapshot.id,
      executionStatus: latestSnapshot.executionStatus,
      attemptNumber: latestSnapshot.attemptNumber,
      executingRunnerId: latestSnapshot.runnerId,
      runnerId,
      enforced,
    });

    if (enforced) {
      throw new ServiceValidationError("The run already has an attempt executing", 409, {
        code: "ATTEMPT_ALREADY_EXECUTING",
      });
    }
  }

  async #permanentlyFailRun({
    runId,
    latestSnapshot,
    failedAt,
    error,
    workerId,
    runnerId,
    attemptDurationMs,
    waitpointStoreEnabled,
    suppressAlerts,
  }: {
    runId: string;
    latestSnapshot: EnhancedExecutionSnapshot;
    failedAt: Date;
    error: TaskRunError;
    workerId?: string;
    runnerId?: string;
    attemptDurationMs?: number;
    suppressAlerts?: boolean;
    // attemptFailed's flag decision, made under the same run lock; #finalizeRun reuses only `false`.
    waitpointStoreEnabled: boolean;
  }): Promise<CompleteRunAttemptResult> {
    const prisma = this.$.prisma;

    return startSpan(this.$.tracer, "permanentlyFailRun", async (span) => {
      const status = runStatusFromError(error, latestSnapshot.environmentType);

      const truncatedError = this.#truncateTaskRunError(error);

      // Read current usage totals on the owning primary (read-your-writes; a replica lags)
      const currentRun = await this.$.runStore.findRunOnPrimary(
        { id: runId },
        {
          select: {
            usageDurationMs: true,
            costInCents: true,
            machinePreset: true,
          },
        }
      );

      if (!currentRun) {
        throw new ServiceValidationError("Run not found", 404);
      }

      // Calculate new usage totals
      const updatedUsage = this.#calculateUpdatedUsage({
        runId,
        currentUsageDurationMs: currentRun.usageDurationMs,
        currentCostInCents: currentRun.costInCents,
        attemptDurationMs: attemptDurationMs ?? 0,
        machinePresetName: currentRun.machinePreset,
        environmentType: latestSnapshot.environmentType,
      });

      await this.#scheduleFinalizationGuard(runId);

      //run permanently failed
      const run = await this.$.runStore.failRunPermanently(
        runId,
        {
          status,
          completedAt: failedAt,
          error: truncatedError,
          usageDurationMs: updatedUsage.usageDurationMs,
          costInCents: updatedUsage.costInCents,
        },
        {
          select: {
            id: true,
            friendlyId: true,
            status: true,
            attemptNumber: true,
            spanId: true,
            batchId: true,
            parentTaskRunId: true,
            updatedAt: true,
            usageDurationMs: true,
            costInCents: true,
            runtimeEnvironmentId: true,
            associatedWaitpoint: {
              select: {
                id: true,
              },
            },
            taskEventStore: true,
            createdAt: true,
            completedAt: true,
          },
        },
        this.$.prisma
      );

      const env = await this.$.controlPlaneResolver.resolveEnv(run.runtimeEnvironmentId);

      if (!env) {
        throw new ServiceValidationError("Task run environment not found", 404);
      }

      const newSnapshot = await this.executionSnapshotSystem.createExecutionSnapshot(prisma, {
        run,
        snapshot: {
          executionStatus: "FINISHED",
          description: "Run failed",
        },
        previousSnapshotId: latestSnapshot.id,
        previousSnapshot: latestSnapshot,
        snapshotRoute: snapshotRouteFromSnapshot(latestSnapshot),
        environmentId: env.id,
        environmentType: env.type,
        projectId: env.projectId,
        organizationId: env.organizationId,
        workerId,
        runnerId,
      });

      await this.$.runQueue.acknowledgeMessage(
        { orgId: env.organizationId, environmentId: env.id, messageId: runId },
        {
          removeFromWorkerQueue: true,
        }
      );

      // Complete the associated RUN waitpoint (legacy row or store-derived) if the run has one.
      const failedWaitpointId =
        run.associatedWaitpoint?.id ??
        (this.waitpointSystem.isStoreRoutingWired &&
        (await this.waitpointSystem.isStoreRoutingEnabled(env.organizationId))
          ? await this.waitpointSystem.resolveAssociatedRunWaitpointId({
              runId,
              organizationId: env.organizationId,
            })
          : undefined);
      if (failedWaitpointId) {
        await this.waitpointSystem.completeWaitpoint({
          id: failedWaitpointId,
          output: {
            value:
              classifyWaitpointCoordinator(failedWaitpointId) === "store" &&
              this.waitpointSystem.isStoreRoutingWired &&
              (await this.waitpointSystem.isStoreRoutingEnabled(env.organizationId))
                ? this.waitpointSystem.serializeRunError(failedWaitpointId, truncatedError)
                : JSON.stringify(truncatedError),
            isError: true,
          },
          organizationId: env.organizationId,
        });
      }

      this.$.eventBus.emit("runFailed", {
        time: failedAt,
        run: {
          id: runId,
          status: run.status,
          spanId: run.spanId,
          error,
          taskEventStore: run.taskEventStore,
          createdAt: run.createdAt,
          completedAt: run.completedAt,
          updatedAt: run.updatedAt,
          attemptNumber: run.attemptNumber ?? 1,
          usageDurationMs: run.usageDurationMs,
          costInCents: run.costInCents,
        },
        organization: {
          id: env.organizationId,
        },
        project: {
          id: env.projectId,
        },
        environment: {
          id: env.id,
        },
        ...(suppressAlerts ? { suppressAlerts } : {}),
      });

      await this.#finalizeRun(run, env.organizationId, waitpointStoreEnabled);

      return {
        attemptStatus: "RUN_FINISHED",
        snapshot: newSnapshot,
        run,
      };
    });
  }

  /*
   * Whether the run succeeds, fails, is cancelled… we need to run these operations
   */
  async #finalizeRun(
    {
      id,
      batchId,
      organizationId,
    }: {
      id: string;
      batchId: string | null;
      organizationId?: string | null;
    },
    trustedOrganizationId: string,
    // The caller's flag decision, made earlier under this run's lock. Only a disabled decision is
    // reused: the run is already terminal and no store blocker can attach under that lock. An enabled
    // decision is rechecked after the terminal write.
    waitpointStoreEnabled?: boolean,
    // The run completed successfully: its Postgres edges stay, as with the store off.
    succeeded = false
  ) {
    // Finish mutations return a narrow projection; use the tenant context already loaded by the caller.
    organizationId = trustedOrganizationId;
    if (batchId) {
      await this.batchSystem.scheduleCompleteBatch({
        batchId,
        organizationId: organizationId ?? undefined,
      });
    }

    //cancel the heartbeats
    await this.$.worker.ack(`heartbeatSnapshot.${id}`);

    if (
      waitpointStoreEnabled !== false &&
      (await this.waitpointSystem.isWaitpointStoreEnabled(organizationId))
    ) {
      await this.#cleanupTerminalWaitpointResults({ id, organizationId, succeeded });
    }
    await this.$.worker.ack(`ensureRunFinalized:${id}`);
  }

  // Callers gate before allocating cleanup input. The existing finalization guard owns replay if
  // terminal result cleanup fails after FINISHED, including older PG parents with shared store children.
  async #cleanupTerminalWaitpointResults(run: {
    id: string;
    organizationId?: string | null;
    succeeded?: boolean;
  }) {
    await this.waitpointSystem.cleanupBlockersAfterAttemptFailure({
      runId: run.id,
      organizationId: run.organizationId ?? undefined,
      outcome: "terminal",
      succeeded: run.succeeded,
    });
  }

  /**
   * Write-ahead guard for run finalization. Enqueued BEFORE the finish commit (so no
   * finish write can exist without a durable watcher) and acked at the end of
   * {@link #finalizeRun} once every inline side effect succeeded. It only ever
   * executes when the inline path died in between.
   */
  async #scheduleFinalizationGuard(runId: string, deferCount?: number): Promise<void> {
    await this.$.worker.enqueue({
      id: `ensureRunFinalized:${runId}`,
      job: "ensureRunFinalized",
      payload: { runId, deferCount },
      availableAt: new Date(Date.now() + this.finalizationGuardDelayMs),
    });
  }

  /**
   * Re-delivers a finished run's finalization side effects: the queue ack, the
   * associated waitpoint's completion, the parent unblock fan-out, and the batch
   * completion nudge. Safe to run at-least-once and to race the inline path — every leg
   * is idempotent, and completing an already-completed waitpoint still re-runs the
   * blocked-run fan-out (which covers a lost `continueRunIfUnblocked` enqueue). A
   * non-final run means the finish commit itself never landed; the caller's retry
   * re-runs the whole completion, so there is nothing to re-deliver. A canceled run
   * whose worker is still winding down re-arms the guard and waits: the cancellation
   * finalize path owns that window, and completing early would resume the parent while
   * the child is still running.
   */
  public async ensureRunFinalized({
    runId,
    deferCount,
  }: {
    runId: string;
    deferCount?: number;
  }): Promise<void> {
    return startSpan(this.$.tracer, "ensureRunFinalized", async (span) => {
      span.setAttribute("runId", runId);

      const run = await this.$.runStore.findRun(
        { id: runId },
        {
          select: {
            id: true,
            status: true,
            output: true,
            outputType: true,
            error: true,
            batchId: true,
            runtimeEnvironmentId: true,
            organizationId: true,
            associatedWaitpoint: {
              select: {
                id: true,
                status: true,
              },
            },
          },
        },
        this.$.prisma
      );

      if (!run) {
        this.$.logger.error("ensureRunFinalized: run not found", { runId });
        return;
      }

      if (!isFinalRunStatus(run.status)) {
        this.$.logger.debug("ensureRunFinalized: run is not final, nothing to re-deliver", {
          runId,
          status: run.status,
        });
        return;
      }

      if (run.status === "CANCELED") {
        // No snapshot state (expired, or never written) means no worker owns the execution, so this
        // is the same as a FINISHED snapshot: nothing to wait for, deliver below.
        const { snapshot: latestSnapshot, finishedRun } =
          await getLatestExecutionSnapshotOrFinishedRun(
            this.$.prisma,
            runId,
            this.$.runStore,
            undefined,
            { id: true },
            { skipCompletedWaitpoints: true }
          );
        if (finishedRun) {
          this.$.logger.warn(
            "ensureRunFinalized: snapshot state expired or absent, run already finished",
            { runId, status: finishedRun.status }
          );
        }

        /**
         * Defer only while a worker still owns the execution: those states carry
         * heartbeats that force the cancellation finalize path, which completes the
         * waitpoint with the run's actual wind-down and acks this guard, so the watch
         * always terminates. In any other snapshot state (queued, delayed, suspended,
         * created) nobody is left to produce a FINISHED snapshot for a canceled run,
         * so the guard must deliver or the parent is stranded.
         */
        const workerOwnsExecution =
          latestSnapshot !== null &&
          (isExecuting(latestSnapshot.executionStatus) ||
            isPendingExecuting(latestSnapshot.executionStatus) ||
            latestSnapshot.executionStatus === "PENDING_CANCEL");

        if (
          latestSnapshot !== null &&
          latestSnapshot.executionStatus !== "FINISHED" &&
          workerOwnsExecution
        ) {
          const currentDeferCount = deferCount ?? 0;

          if (currentDeferCount < MAX_FINALIZATION_GUARD_DEFERRALS) {
            this.$.logger.info(
              "ensureRunFinalized: run is canceled but the worker is still winding down, keeping watch until the cancellation finalize path completes it",
              {
                runId,
                executionStatus: latestSnapshot.executionStatus,
                deferCount: currentDeferCount,
              }
            );
            await this.#scheduleFinalizationGuard(runId, currentDeferCount + 1);
            return;
          }

          this.rederivationsCounter.add(1, { leg: "cancel_deferral_budget" });
          this.$.logger.warn(
            "ensureRunFinalized: canceled run never reached a finished execution within the deferral budget, delivering anyway",
            {
              runId,
              executionStatus: latestSnapshot.executionStatus,
              deferCount: currentDeferCount,
            }
          );
        }
      }

      span.setAttribute("runStatus", run.status);

      const env = await this.$.controlPlaneResolver.resolveEnv(run.runtimeEnvironmentId);

      if (env) {
        await this.$.runQueue.acknowledgeMessage(
          { orgId: env.organizationId, environmentId: env.id, messageId: runId },
          {
            removeFromWorkerQueue: true,
          }
        );
      } else {
        this.$.logger.error("ensureRunFinalized: environment not found, skipping queue ack", {
          runId,
          runtimeEnvironmentId: run.runtimeEnvironmentId,
        });
      }

      // Carry the owning org from this same run read for gated association discovery and completion.
      const finalizeWaitpointId =
        run.associatedWaitpoint?.id ??
        (this.waitpointSystem.isStoreRoutingWired &&
        (await this.waitpointSystem.isStoreRoutingEnabled(run.organizationId ?? undefined))
          ? await this.waitpointSystem.resolveAssociatedRunWaitpointId({
              runId,
              organizationId: run.organizationId ?? undefined,
            })
          : undefined);
      if (finalizeWaitpointId) {
        // The re-derivation metric reads the legacy row's status; a store waitpoint's status is not loaded
        // here (completion is idempotent regardless), so the metric stays scoped to the legacy path.
        if (run.associatedWaitpoint?.status === "PENDING") {
          this.rederivationsCounter.add(1, { leg: "waitpoint" });
          this.$.logger.warn("ensureRunFinalized: re-deriving lost waitpoint completion", {
            runId,
            runStatus: run.status,
            waitpointId: finalizeWaitpointId,
          });
        }

        await this.waitpointSystem.completeWaitpoint({
          id: finalizeWaitpointId,
          output: this.waitpointSystem.buildWaitpointOutputFromRun(
            run,
            classifyWaitpointCoordinator(finalizeWaitpointId) === "store" &&
              this.waitpointSystem.isStoreRoutingWired &&
              (await this.waitpointSystem.isStoreRoutingEnabled(run.organizationId ?? undefined))
              ? finalizeWaitpointId
              : undefined
          ),
          organizationId: run.organizationId ?? undefined,
        });
      }

      if (await this.waitpointSystem.isWaitpointStoreEnabled(env?.organizationId)) {
        await this.#cleanupTerminalWaitpointResults({
          id: run.id,
          organizationId: env?.organizationId,
          succeeded: run.status === "COMPLETED_SUCCESSFULLY",
        });
      }

      if (run.batchId) {
        await this.batchSystem.scheduleCompleteBatch({
          batchId: run.batchId,
          organizationId: run.organizationId ?? undefined,
        });
      }
    });
  }

  async #resolveTaskRunExecutionTask(
    backgroundWorkerTaskId: string
  ): Promise<BackwardsCompatibleTaskRunExecution["task"]> {
    const result = await this.cache.tasks.swr(backgroundWorkerTaskId, async () => {
      const task = await this.$.readOnlyPrisma.backgroundWorkerTask.findFirstOrThrow({
        where: {
          id: backgroundWorkerTaskId,
        },
        select: {
          id: true,
          slug: true,
          filePath: true,
          exportName: true,
        },
      });

      return {
        id: task.slug,
        filePath: task.filePath,
        exportName: task.exportName ?? undefined,
      };
    });

    if (result.err) {
      throw result.err;
    }

    if (!result.val) {
      throw new ServiceValidationError(
        `Could not resolve task execution data for task ${backgroundWorkerTaskId}`
      );
    }

    return result.val;
  }

  async #resolveTaskRunExecutionOrganization(
    organizationId: string
  ): Promise<TaskRunExecutionOrganization> {
    const result = await this.cache.orgs.swr(organizationId, async () => {
      const organization = await this.$.readOnlyPrisma.organization.findFirstOrThrow({
        where: { id: organizationId },
        select: {
          id: true,
          title: true,
          slug: true,
        },
      });

      return {
        id: organization.id,
        name: organization.title,
        slug: organization.slug,
      };
    });

    if (result.err) {
      throw result.err;
    }

    if (!result.val) {
      throw new ServiceValidationError(
        `Could not resolve organization data for organization ${organizationId}`
      );
    }

    return result.val;
  }

  async #resolveTaskRunExecutionProjectByRuntimeEnvironmentId(
    runtimeEnvironmentId: string
  ): Promise<TaskRunExecutionProject> {
    const result = await this.cache.projects.swr(runtimeEnvironmentId, async () => {
      const { project } = await this.$.readOnlyPrisma.runtimeEnvironment.findFirstOrThrow({
        where: { id: runtimeEnvironmentId },
        select: {
          id: true,
          project: {
            select: {
              id: true,
              name: true,
              slug: true,
              externalRef: true,
            },
          },
        },
      });

      return {
        id: project.id,
        name: project.name,
        slug: project.slug,
        ref: project.externalRef,
      };
    });

    if (result.err) {
      throw result.err;
    }

    if (!result.val) {
      throw new ServiceValidationError(
        `Could not resolve project data for project ${runtimeEnvironmentId}`
      );
    }

    return result.val;
  }

  async #resolveTaskRunExecutionMachinePreset(
    backgroundWorkerTaskId: string,
    runMachinePreset: string | null
  ): Promise<MachinePreset> {
    if (runMachinePreset) {
      return machinePresetFromName(
        this.options.machines.machines,
        runMachinePreset as MachinePresetName
      );
    }

    const result = await this.cache.machinePresets.swr(backgroundWorkerTaskId, async () => {
      const { machineConfig } = await this.$.readOnlyPrisma.backgroundWorkerTask.findFirstOrThrow({
        where: {
          id: backgroundWorkerTaskId,
        },
        select: {
          machineConfig: true,
        },
      });

      return getMachinePreset({
        machines: this.options.machines.machines,
        defaultMachine: this.options.machines.defaultMachine,
        config: machineConfig,
        run: { machinePreset: null },
      });
    });

    if (result.err) {
      throw result.err;
    }

    if (!result.val) {
      throw new ServiceValidationError(
        `Could not resolve machine preset for task ${backgroundWorkerTaskId}`
      );
    }

    return result.val;
  }

  async #resolveTaskRunExecutionQueue(params: {
    lockedQueueId?: string;
    queueName: string;
    runtimeEnvironmentId: string;
  }): Promise<TaskRunExecutionQueue> {
    // Cache key should be based on queue identity, not run ID
    // Using lockedQueueId if available, otherwise environment + queue name
    const cacheKey = params.lockedQueueId ?? `${params.runtimeEnvironmentId}:${params.queueName}`;
    const result = await this.cache.queues.swr(cacheKey, async () => {
      const queue = params.lockedQueueId
        ? await this.$.readOnlyPrisma.taskQueue.findFirst({
            where: {
              id: params.lockedQueueId,
            },
            select: {
              id: true,
              friendlyId: true,
              name: true,
            },
          })
        : await this.$.readOnlyPrisma.taskQueue.findFirst({
            where: {
              runtimeEnvironmentId: params.runtimeEnvironmentId,
              name: params.queueName,
            },
            select: {
              id: true,
              friendlyId: true,
              name: true,
            },
          });

      if (!queue) {
        // Return synthetic queue so run/span view still loads (e.g. createFailedTaskRun with fallback queue)
        return {
          id: params.queueName,
          name: params.queueName,
        };
      }

      return {
        id: queue.friendlyId,
        name: queue.name,
      };
    });

    if (result.err) {
      throw result.err;
    }

    if (!result.val) {
      throw new ServiceValidationError(
        `Could not resolve queue data for queue ${params.queueName}`,
        404
      );
    }

    return result.val;
  }

  async #resolveTaskRunExecutionDeployment(
    backgroundWorkerTaskId: string
  ): Promise<TaskRunExecutionDeployment | undefined> {
    const result = await this.cache.deployments.swr(
      `${DEPLOYMENT_CONTEXT_SHAPE}:${backgroundWorkerTaskId}`,
      async () => {
        const { worker } = await this.$.readOnlyPrisma.backgroundWorkerTask.findFirstOrThrow({
          where: { id: backgroundWorkerTaskId },
          select: {
            worker: {
              select: {
                deployment: true,
              },
            },
          },
        });

        if (!worker.deployment) {
          return undefined;
        }

        return {
          id: worker.deployment.friendlyId,
          shortCode: worker.deployment.shortCode,
          version: worker.deployment.version,
          runtime: worker.deployment.runtime ?? "unknown",
          runtimeVersion: worker.deployment.runtimeVersion ?? "unknown",
          git: safeParseGitMeta(worker.deployment.git),
          externalId: worker.deployment.externalId ?? undefined,
        };
      }
    );

    if (result.err) {
      throw result.err;
    }

    return result.val;
  }

  async #notifyMetadataUpdated(runId: string, completion: TaskRunExecutionResult) {
    if (completion.metadata) {
      this.$.eventBus.emit("runMetadataUpdated", {
        time: new Date(),
        run: {
          id: runId,
          metadata: completion.metadata,
        },
      });

      return;
    }

    if (completion.flushedMetadata) {
      const [, packet] = await tryCatch(parsePacket(completion.flushedMetadata));

      if (!packet) {
        return;
      }

      const metadata = FlushedRunMetadata.safeParse(packet);

      if (!metadata.success) {
        // Customer's metadata operations don't match the schema (typically
        // non-JSON values in `operations[].value`). System ignores it.
        this.$.logger.warn("RunEngine.completeRunAttempt(): failed to validate flushed metadata", {
          runId,
          // The metadata is customer data, and so are its keys: log what kind of issue and how
          // big it is, never a path or a value.
          issueCodes: [...new Set(metadata.error.issues.map((issue) => issue.code))],
          issueCount: metadata.error.issues.length,
          flushedMetadataBytes: Buffer.byteLength(completion.flushedMetadata.data ?? ""),
        });

        return;
      }

      this.$.eventBus.emit("runMetadataUpdated", {
        time: new Date(),
        run: {
          id: runId,
          metadata: metadata.data,
        },
      });
    }
  }

  #truncateTaskRunError(error: TaskRunError): TaskRunError {
    if (error.type !== "BUILT_IN_ERROR") {
      return error;
    }

    return {
      type: "BUILT_IN_ERROR",
      name: truncateString(error.name, 1024),
      message: truncateString(error.message, 1024 * 16), // 16kb
      stackTrace: truncateString(error.stackTrace, 1024 * 16), // 16kb
      /** Causes are supplementary and there can be several, so they share a much
       *  smaller budget than the error that was actually thrown. */
      ...(error.causes?.length
        ? {
            causes: error.causes.slice(0, 5).map((cause) => ({
              name: cause.name ? truncateString(cause.name, 1024) : undefined,
              message: truncateString(cause.message, 1024 * 2), // 2kb
              stackTrace: cause.stackTrace
                ? truncateString(cause.stackTrace, 1024 * 4) // 4kb
                : undefined,
            })),
          }
        : {}),
    };
  }

  // PostgreSQL int4 max value (~24.85 days in milliseconds)
  static readonly MAX_INT4 = 2_147_483_647;

  /**
   * Calculates the updated usage values for a run by adding the attempt's usage to the current totals.
   * This should be called under the runLock to ensure safe read-modify-write.
   * Cost is only calculated for non-dev environments.
   */
  #calculateUpdatedUsage({
    runId,
    currentUsageDurationMs,
    currentCostInCents,
    attemptDurationMs,
    machinePresetName,
    environmentType,
  }: {
    runId: string;
    currentUsageDurationMs: number;
    currentCostInCents: number;
    attemptDurationMs: number;
    machinePresetName: string | null;
    environmentType: RuntimeEnvironmentType;
  }): { usageDurationMs: number; costInCents: number } {
    let usageDurationMs = currentUsageDurationMs + attemptDurationMs;

    // Overflow protection: cap at PostgreSQL int4 max value
    if (usageDurationMs > RunAttemptSystem.MAX_INT4) {
      this.$.logger.error("usageDurationMs overflow detected, capping at max int4 value", {
        runId,
        currentUsageDurationMs,
        attemptDurationMs,
        calculatedTotal: usageDurationMs,
        cappedAt: RunAttemptSystem.MAX_INT4,
      });
      usageDurationMs = RunAttemptSystem.MAX_INT4;
    }

    // Only calculate cost for non-dev environments
    let costInCents = currentCostInCents;
    if (environmentType !== "DEVELOPMENT") {
      const machinePreset = machinePresetName
        ? machinePresetFromName(
            this.options.machines.machines,
            machinePresetName as MachinePresetName
          )
        : machinePresetFromName(
            this.options.machines.machines,
            this.options.machines.defaultMachine
          );

      costInCents = currentCostInCents + attemptDurationMs * machinePreset.centsPerMs;
    }

    return {
      usageDurationMs,
      costInCents,
    };
  }
}

function safeParseGitMeta(git: unknown): GitMeta | undefined {
  const parsed = GitMeta.safeParse(git);
  if (parsed.success) {
    return parsed.data;
  }
  return undefined;
}

function truncateString(str: string | undefined, maxLength: number): string {
  if (!str) {
    return "";
  }

  return str.slice(0, maxLength);
}

// The reason is a string the supervisor sends, so the metric only carries the
// reasons the operator and supervisor are known to report; the rest is logged.
const METRIC_REASONS = new Set([
  "ContainerFailed",
  "CreateFailed",
  "CreateContainerConfigError",
  "PodCannotStart",
  "PodCreateFailed",
  "PodDeleted",
  "PodFailed",
  "PodNameTaken",
  "PodNotBuilt",
  "PodRejected",
  "PodStartTimeout",
  "PodStopped",
  "RestoreNotSupported",
  "RunnerGone",
  "SnapshotNodeGone",
  "SnapshotNodeMemoryPressureTimeout",
  "SnapshotNodeUnschedulable",
  "SnapshotNotFound",
  "SnapshotRefused",
  "StartError",
  "TemplateKeyMalformed",
  "TemplateKeyMissing",
  "TemplateNotFound",
  "Timeout",
  "Unknown",
]);

/** Whether a worker group serves the run's worker queue or, for a restore, its restore queue. */
function servesRun(
  run: { workerQueue: string } | null,
  snapshot: Pick<EnhancedExecutionSnapshot, "environmentId" | "environmentType" | "checkpoint">,
  serves: (workerQueue: string) => boolean,
  legacyToV2: ReadonlyMap<string, string> | undefined
): boolean {
  if (!run) {
    return false;
  }
  return (
    serves(run.workerQueue) ||
    serves(
      workerQueueForPublish(
        run,
        { id: snapshot.environmentId, type: snapshot.environmentType },
        snapshot.checkpoint ?? undefined,
        legacyToV2
      )
    )
  );
}

function dequeuedMaxRetriesError(checkpointId: string | null | undefined): TaskRunInternalError {
  return {
    type: "INTERNAL_ERROR",
    code: "TASK_RUN_DEQUEUED_MAX_RETRIES",
    message: checkpointId
      ? "Restoring the run failed more times than we retry."
      : "Starting the run failed more times than we retry.",
  };
}

function metricReason(reason: string): string {
  return METRIC_REASONS.has(reason) ? reason : "other";
}

/**
 * Replaces the worker stamp in a run's existing annotations. The stamp is one unit: a previous
 * attempt's cell must not survive next to this attempt's lane, and an unstamped attempt clears
 * the previous stamp rather than keeping it. Returns undefined when the write would change nothing.
 */
export function stampWorkerAnnotations(
  existing: Prisma.JsonValue | null | undefined,
  stamp: { workerCell?: string; workerLane?: string; requiresRunToken?: boolean }
): Prisma.InputJsonObject | undefined {
  const current =
    typeof existing === "object" && existing !== null && !Array.isArray(existing)
      ? (existing as Prisma.InputJsonObject)
      : {};
  const { workerCell: previousCell, workerLane: previousLane, requiresRunToken, ...base } = current;

  if (
    stamp.workerCell === undefined &&
    stamp.workerLane === undefined &&
    !stamp.requiresRunToken &&
    previousCell === undefined &&
    previousLane === undefined &&
    requiresRunToken === undefined
  ) {
    return undefined;
  }

  return {
    ...base,
    ...(stamp.workerCell !== undefined ? { workerCell: stamp.workerCell } : {}),
    ...(stamp.workerLane !== undefined ? { workerLane: stamp.workerLane } : {}),
    ...(stamp.requiresRunToken ? { requiresRunToken: true } : {}),
  };
}
