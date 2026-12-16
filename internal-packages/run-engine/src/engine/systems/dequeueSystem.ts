import { type Counter, startSpan } from "@internal/tracing";
import { assertExhaustive, tryCatch } from "@trigger.dev/core";
import type { DequeuedMessage, TaskRunInternalError } from "@trigger.dev/core/v3";
import {
  computeOnlyReason,
  isSandboxRun,
  machineNameOf,
  resolveTaskImage,
  RetryOptions,
  RunAnnotations,
} from "@trigger.dev/core/v3";
import {
  getMaxDuration,
  RunId,
  runnerIdForAttempt,
  runnerIdForRestore,
  SnapshotId,
} from "@trigger.dev/core/v3/isomorphic";
import { placementTag } from "@trigger.dev/core/v3/serverOnly";
import type {
  BackgroundWorker,
  Prisma,
  PrismaClientOrTransaction,
  RuntimeEnvironmentType,
  WorkerDeploymentStatus,
} from "@trigger.dev/database";
import { boundedIn } from "@trigger.dev/database";
import { z } from "zod";
import type { BillingCache } from "../billingCache.js";
import type {
  ResolvedTaskQueue,
  ResolvedWorkerDeployment,
  ResolvedWorkerTask,
} from "../controlPlaneResolver.js";
import {
  COMPUTE_FALLBACKS_REFUSED_COUNTER,
  CONTINUED_WHILST_EXECUTING_DESCRIPTION,
} from "../consts.js";
import { deletedEnvironmentReason, MISSING_ENVIRONMENT_REASON } from "../controlPlaneResolver.js";

import { sendNotificationToWorker } from "../eventBus.js";
import { getMachinePreset } from "../machinePresets.js";
import { isDequeueableExecutionStatus, isExecuting } from "../statuses.js";
import type { WorkerQueueSelection } from "../../run-queue/types.js";
import type {
  DeploymentStatusMode,
  RunEngineOptions,
  WorkerQueueDequeueOptions,
} from "../types.js";
import {
  enhanceExecutionSnapshotWithWaitpoints,
  getLatestExecutionSnapshotOrFinishedRun,
  type EnhancedExecutionSnapshot,
  type ExecutionSnapshotSystem,
  type PreviousSnapshot,
} from "./executionSnapshotSystem.js";
import type { RunAttemptSystem } from "./runAttemptSystem.js";
import type { PendingVersionSystem } from "./pendingVersionSystem.js";
import type { SystemResources } from "./systems.js";
import {
  CompletedWaitpointHydratingRunStore,
  hasStoreWaitpoints,
  parseSnapshotRoute,
  snapshotRouteFromSnapshot,
  type SnapshotReadContext,
  type SnapshotRouteWire,
} from "@internal/run-store";
import { dequeueCheckpointFromRow } from "../checkpointMetadata.js";

const NullableRetryOptions = z.compile(RetryOptions.nullable());

/** How long a run with no template and no fallback worker queue waits before the next try. */
const TEMPLATE_WAIT_RETRY_MS = 30_000;
const DEPLOYMENT_WAIT_RETRY_MS = 30_000;
const DEPLOYMENT_WAIT_MAX_MS = 16 * 60_000;

export type DequeueSystemOptions = {
  resources: SystemResources;
  machines: RunEngineOptions["machines"];
  executionSnapshotSystem: ExecutionSnapshotSystem;
  runAttemptSystem: RunAttemptSystem;
  billingCache: BillingCache;
  deploymentWaitRetryMs?: number;
  deploymentWaitMaxMs?: number;
  deploymentStatusMode?: () => DeploymentStatusMode;
  pendingVersionSystem: PendingVersionSystem;
};

// Run-ops scalars the dequeue path reads off the run row. The environment half (type,
// archivedAt) is resolved separately via the controlPlaneResolver so the run-ops DB can
// split without a cross-provider join.
const dequeueRunSelect = {
  id: true,
  taskIdentifier: true,
  lockedToVersionId: true,
  lockedQueueId: true,
  queue: true,
  projectId: true,
  runtimeEnvironmentId: true,
  maxAttempts: true,
  startedAt: true,
  maxDurationInSeconds: true,
  lockedRetryConfig: true,
  attemptNumber: true,
  machinePreset: true,
  annotations: true,
} satisfies Prisma.TaskRunSelect;

type RunWithDequeueScalars = Prisma.TaskRunGetPayload<{ select: typeof dequeueRunSelect }>;

type RunWithBackgroundWorkerTasksResult =
  | {
      success: false;
      code: "NO_RUN";
      message: string;
    }
  | {
      success: false;
      code:
        | "NO_WORKER"
        | "TASK_NOT_IN_LATEST"
        | "TASK_NEVER_REGISTERED"
        | "BACKGROUND_WORKER_MISMATCH"
        | "QUEUE_NOT_FOUND"
        | "RUN_ENVIRONMENT_ARCHIVED"
        | "RUN_PROJECT_DELETED";
      message: string;
      run: RunWithDequeueScalars;
      environmentType: RuntimeEnvironmentType;
    }
  | {
      success: false;
      code: "BACKGROUND_WORKER_MISMATCH";
      message: string;
      backgroundWorker: {
        expected: string;
        received: string;
      };
      run: RunWithDequeueScalars;
      environmentType: RuntimeEnvironmentType;
    }
  | {
      success: true;
      run: RunWithDequeueScalars;
      environmentType: RuntimeEnvironmentType;
      worker: BackgroundWorker;
      task: ResolvedWorkerTask;
      queue: ResolvedTaskQueue;
      deployment: ResolvedWorkerDeployment | null;
    };

/** Results that park a run as PENDING_VERSION. */
const PENDING_VERSION_CODES: ReadonlySet<string> = new Set([
  "NO_WORKER",
  "TASK_NEVER_REGISTERED",
  "QUEUE_NOT_FOUND",
  "TASK_NOT_IN_LATEST",
]);

const UNDEPLOYABLE_DEPLOYMENT_STATUSES: ReadonlySet<WorkerDeploymentStatus> = new Set([
  "FAILED",
  "TIMED_OUT",
  "CANCELED",
]);

type WorkerDeploymentWithWorkerTasks = {
  worker: BackgroundWorker;
  tasks: ResolvedWorkerTask[];
  queues: ResolvedTaskQueue[];
  deployment: ResolvedWorkerDeployment | null;
};

export class DequeueSystem {
  private readonly $: SystemResources;
  private readonly executionSnapshotSystem: ExecutionSnapshotSystem;
  private readonly runAttemptSystem: RunAttemptSystem;
  private readonly pendingVersionSystem: PendingVersionSystem;
  private readonly deploymentWaitRetryMs: number;
  private readonly deploymentWaitMaxMs: number;
  private readonly deploymentStatusMode: () => DeploymentStatusMode;
  private readonly deploymentNotDeployedCounter: Counter;
  private readonly duplicateDeliveriesDroppedCounter: Counter;
  private readonly computeFallbacksRefusedCounter: Counter;

  constructor(private readonly options: DequeueSystemOptions) {
    this.$ = options.resources;
    this.executionSnapshotSystem = options.executionSnapshotSystem;
    this.runAttemptSystem = options.runAttemptSystem;
    this.pendingVersionSystem = options.pendingVersionSystem;
    this.deploymentWaitRetryMs = options.deploymentWaitRetryMs ?? DEPLOYMENT_WAIT_RETRY_MS;
    this.deploymentWaitMaxMs = options.deploymentWaitMaxMs ?? DEPLOYMENT_WAIT_MAX_MS;
    this.deploymentStatusMode = options.deploymentStatusMode ?? (() => "shadow");
    this.deploymentNotDeployedCounter = this.$.meter.createCounter(
      "run_engine.dequeue.deployment_not_deployed",
      {
        description:
          "Dequeues of a run whose deployment hasn't finished deploying, by what enforce mode does (or would do in shadow mode): fail, fail_stalled or wait",
        unit: "runs",
      }
    );
    this.computeFallbacksRefusedCounter = this.$.meter.createCounter(
      COMPUTE_FALLBACKS_REFUSED_COUNTER.name,
      { description: COMPUTE_FALLBACKS_REFUSED_COUNTER.description, unit: "runs" }
    );
    this.duplicateDeliveriesDroppedCounter = this.$.meter.createCounter(
      "run_engine.dequeue.duplicate_dropped",
      {
        description:
          "Deliveries dropped because an attempt already owns the run, by the run's execution status",
        unit: "deliveries",
      }
    );
  }

  /**
   * Gets a fairly selected run from the specified worker queue, returning the information required to run it.
   * @param consumerId: The consumer that is pulling, allows multiple consumers to pull from the same queue
   * @param workerQueue: The worker queue to pull from, can be an individual environment (for dev)
   * @returns
   */
  async dequeueFromWorkerQueues({
    consumerId,
    workerQueues,
    backgroundWorkerId,
    workerId,
    runnerId,
    tx,
    blockingPop,
    blockingPopTimeoutSeconds,
    templateFallbackWorkerQueue,
  }: WorkerQueueDequeueOptions & {
    workerQueues: WorkerQueueSelection[];
  }): Promise<DequeuedMessage | undefined> {
    const prisma = tx ?? this.$.prisma;

    return startSpan(
      this.$.tracer,
      "dequeueFromWorkerQueue",
      async (span) => {
        const message = await this.$.runQueue.dequeueMessageFromWorkerQueues(
          consumerId,
          workerQueues,
          {
            blockingPop,
            blockingPopTimeoutSeconds,
          }
        );
        if (!message) {
          return;
        }

        const workerQueue = message.workerQueue;
        const orgId = message.message.orgId;
        const environmentId = message.message.environmentId;
        const runId = message.messageId;
        // The message's birth route lets the snapshot store read a redis-primary run without a Postgres
        // residency probe. A missing, malformed or other-org route falls back to the org id.
        const carriedRoute = parseSnapshotRoute(message.message.snapshotRoute);
        const snapshotReadContext: SnapshotReadContext =
          carriedRoute && carriedRoute.organizationId === orgId ? carriedRoute : orgId;
        // The snapshot this dequeue's preparation started from; the recovery path below only requeues a
        // PENDING_EXECUTING snapshot that this preparation wrote.
        let preparedFromSnapshotId: string | undefined;
        const queueWaitMs =
          typeof message.message.eligibleAtMs === "number"
            ? Math.max(0, Date.now() - message.message.eligibleAtMs)
            : undefined;

        this.$.logger.debug("DequeueSystem.dequeueFromWorkerQueue dequeued message", {
          runId,
          orgId,
          environmentId: message.message.environmentId,
          environmentType: message.message.environmentType,
          workerQueueLength: message.selectedWorkerQueueLength,
          subscribedWorkerQueueLength: message.workerQueueLength ?? 0,
          workerQueue,
        });

        span.setAttribute("run_id", runId);
        span.setAttribute("org_id", orgId);
        span.setAttribute("environment_id", message.message.environmentId);
        span.setAttribute("environment_type", message.message.environmentType);
        span.setAttribute("worker_queue_length", message.selectedWorkerQueueLength);
        span.setAttribute("subscribed_worker_queue_length", message.workerQueueLength ?? 0);
        span.setAttribute("workerQueue", workerQueue);
        span.setAttribute("consumer_id", consumerId);
        span.setAttribute("worker_queue", workerQueue);
        span.setAttribute("blocking_pop", blockingPop ?? true);
        if (queueWaitMs !== undefined) {
          span.setAttribute("queue_wait_ms", queueWaitMs);
        }

        //lock the run so nothing else can modify it
        try {
          const dequeuedRun = await this.$.runLock.lock(
            "dequeueFromWorkerQueue",
            [runId],
            async () => {
              const { snapshot, finishedRun } = await getLatestExecutionSnapshotOrFinishedRun(
                prisma,
                runId,
                this.$.runStore,
                snapshotReadContext,
                { id: true }
              );
              if (finishedRun) {
                // A stale message for a finished run: remove it instead of starting the run.
                await this.#acknowledgeExpiredFinishedRun(orgId, environmentId, runId);
                return;
              }
              preparedFromSnapshotId = snapshot.id;

              if (!isDequeueableExecutionStatus(snapshot.executionStatus)) {
                // A duplicate delivery of a run an attempt already owns. Dropping the popped delivery
                // is enough: acking would release the concurrency slot the attempt still holds. The
                // heartbeat and completion paths own the run from here.
                if (
                  snapshot.executionStatus === "PENDING_EXECUTING" ||
                  isExecuting(snapshot.executionStatus)
                ) {
                  this.$.logger.error(
                    "RunEngine.dequeueFromWorkerQueue(): Run is already starting or executing, dropping the duplicate delivery",
                    {
                      runId,
                      orgId,
                      executionStatus: snapshot.executionStatus,
                    }
                  );
                  this.duplicateDeliveriesDroppedCounter.add(1, {
                    execution_status: snapshot.executionStatus,
                  });
                  return;
                }

                //create a failed snapshot
                await this.executionSnapshotSystem.createExecutionSnapshot(prisma, {
                  run: {
                    id: snapshot.runId,
                    status: snapshot.runStatus,
                  },
                  snapshot: {
                    executionStatus: snapshot.executionStatus,
                    description:
                      "Tried to dequeue a run that is not in a valid state to be dequeued.",
                  },
                  previousSnapshotId: snapshot.id,
                  previousSnapshot: snapshot,
                  snapshotRoute: snapshotRouteFromSnapshot(snapshot),
                  environmentId: snapshot.environmentId,
                  environmentType: snapshot.environmentType,
                  projectId: snapshot.projectId,
                  organizationId: snapshot.organizationId,
                  checkpointId: snapshot.checkpointId ?? undefined,
                  checkpointStore: snapshot.checkpointStore,
                  completedWaitpoints: snapshot.completedWaitpoints,
                  error: `Tried to dequeue a run that is not in a valid state to be dequeued.`,
                  workerId,
                  runnerId,
                });

                //todo is there a way to recover this, so the run can be retried?
                //for example should we update the status to a dequeuable status and nack it?
                //then at least it has a chance of succeeding and we have the error log above
                await this.runAttemptSystem.systemFailure({
                  runId,
                  organizationId: orgId,
                  error: {
                    type: "INTERNAL_ERROR",
                    code: "TASK_DEQUEUED_INVALID_STATE",
                    message: `Task was in the ${snapshot.executionStatus} state when it was dequeued for execution.`,
                  },
                  tx: prisma,
                });

                this.$.logger.warn(
                  `RunEngine.dequeueFromWorkerQueue(): Run is in an expected not valid state to be dequeued`,
                  {
                    runId,
                    snapshotId: snapshot.id,
                    executionStatus: snapshot.executionStatus,
                  }
                );

                return;
              }

              if (snapshot.executionStatus === "QUEUED_EXECUTING") {
                const resumeEnv = await this.$.controlPlaneResolver.resolveEnv(
                  snapshot.environmentId
                );

                let resumeDeletedReason: string | null;

                if (resumeEnv) {
                  resumeDeletedReason = deletedEnvironmentReason(resumeEnv);
                } else {
                  const resumeDeletionState =
                    await this.$.controlPlaneResolver.resolveEnvDeletionState(
                      snapshot.environmentId
                    );
                  resumeDeletedReason = resumeDeletionState
                    ? deletedEnvironmentReason(resumeDeletionState)
                    : MISSING_ENVIRONMENT_REASON;
                }

                if (resumeDeletedReason) {
                  span.setAttribute("result", "RUN_PROJECT_DELETED");
                  this.$.logger.warn(
                    "RunEngine.dequeueFromWorkerQueue(): Not resuming a run on an environment that is no longer runnable",
                    {
                      runId,
                      latestSnapshot: snapshot.id,
                      reason: resumeDeletedReason,
                      envResolved: resumeEnv !== null,
                    }
                  );

                  await this.$.worker.enqueue({
                    id: `cancelRun:${runId}`,
                    job: "cancelRun",
                    payload: {
                      runId,
                      completedAt: new Date(),
                      reason: resumeDeletedReason,
                    },
                  });
                  await this.$.runQueue.acknowledgeMessage({
                    orgId,
                    environmentId,
                    messageId: runId,
                  });

                  return;
                }

                const newSnapshot = await this.executionSnapshotSystem.createExecutionSnapshot(
                  prisma,
                  {
                    run: {
                      id: runId,
                      status: snapshot.runStatus,
                      attemptNumber: snapshot.attemptNumber,
                    },
                    snapshot: {
                      executionStatus: "EXECUTING",
                      description: CONTINUED_WHILST_EXECUTING_DESCRIPTION,
                    },
                    previousSnapshotId: snapshot.id,
                    previousSnapshot: snapshot,
                    snapshotRoute: snapshotRouteFromSnapshot(snapshot),
                    environmentId: snapshot.environmentId,
                    environmentType: snapshot.environmentType,
                    projectId: snapshot.projectId,
                    organizationId: snapshot.organizationId,
                    batchId: snapshot.batchId ?? undefined,
                    workerId: snapshot.workerId ?? undefined,
                    runnerId: snapshot.runnerId ?? undefined,
                    completedWaitpoints: snapshot.completedWaitpoints.map((waitpoint) => ({
                      id: waitpoint.id,
                      index: waitpoint.index,
                    })),
                  }
                );

                await sendNotificationToWorker({
                  runId,
                  snapshot: newSnapshot,
                  eventBus: this.$.eventBus,
                });

                return;
              }

              let result = await this.#getRunWithBackgroundWorkerTasks(
                prisma,
                runId,
                backgroundWorkerId
              );

              // The worker version may come from a replica that lags a just-promoted deployment.
              // Parking is only undone by a later deploy, so confirm the miss on the primary first.
              if (!result.success && PENDING_VERSION_CODES.has(result.code)) {
                result = await this.#getRunWithBackgroundWorkerTasks(
                  prisma,
                  runId,
                  backgroundWorkerId,
                  { fromPrimary: true }
                );
              }

              if (!result.success) {
                switch (result.code) {
                  case "NO_RUN": {
                    //this should not happen, the run is unrecoverable so we'll ack it
                    this.$.logger.error("RunEngine.dequeueFromWorkerQueue(): No run found", {
                      runId,
                      latestSnapshot: snapshot.id,
                    });
                    await this.$.runQueue.acknowledgeMessage({
                      orgId,
                      environmentId,
                      messageId: runId,
                    });
                    return;
                  }
                  case "RUN_ENVIRONMENT_ARCHIVED": {
                    //this happens if the preview branch was archived
                    this.$.logger.warn(
                      "RunEngine.dequeueFromWorkerQueue(): Run environment archived",
                      {
                        runId,
                        latestSnapshot: snapshot.id,
                        result,
                      }
                    );
                    // Acking alone removes the run from the queue and from TTL tracking, so it
                    // would stay PENDING forever. Cancel it, as for a deleted project.
                    await this.$.worker.enqueue({
                      id: `cancelRun:${runId}`,
                      job: "cancelRun",
                      payload: {
                        runId,
                        completedAt: new Date(),
                        reason: result.message,
                      },
                    });
                    await this.$.runQueue.acknowledgeMessage({
                      orgId,
                      environmentId,
                      messageId: runId,
                    });
                    return;
                  }
                  case "RUN_PROJECT_DELETED": {
                    this.$.logger.warn(
                      "RunEngine.dequeueFromWorkerQueue(): Run project or organization deleted",
                      {
                        runId,
                        latestSnapshot: snapshot.id,
                        result,
                      }
                    );
                    await this.$.worker.enqueue({
                      id: `cancelRun:${runId}`,
                      job: "cancelRun",
                      payload: {
                        runId,
                        completedAt: new Date(),
                        reason: result.message,
                      },
                    });
                    await this.$.runQueue.acknowledgeMessage({
                      orgId,
                      environmentId,
                      messageId: runId,
                    });
                    return;
                  }
                  case "NO_WORKER":
                  case "TASK_NEVER_REGISTERED":
                  case "QUEUE_NOT_FOUND":
                  case "TASK_NOT_IN_LATEST": {
                    this.$.logger.warn(`RunEngine.dequeueFromWorkerQueue(): ${result.code}`, {
                      runId,
                      latestSnapshot: snapshot.id,
                      result,
                    });

                    //not deployed yet, so we'll wait for the deploy
                    await this.#pendingVersion({
                      orgId,
                      environmentId,
                      runId,
                      snapshotRoute: snapshotRouteFromSnapshot(snapshot),
                      previousSnapshot: snapshot,
                      reason: result.message,
                      statusReason: result.code,
                      tx: prisma,
                    });
                    return;
                  }
                  case "BACKGROUND_WORKER_MISMATCH": {
                    this.$.logger.warn(
                      "RunEngine.dequeueFromWorkerQueue(): Background worker mismatch",
                      {
                        runId,
                        latestSnapshot: snapshot.id,
                        result,
                      }
                    );

                    //worker mismatch so put it back in the queue
                    await this.$.runQueue.nackMessage({ orgId, environmentId, messageId: runId });

                    return;
                  }
                  default: {
                    assertExhaustive(result);
                  }
                }
              }

              // A checkpoint resume from a pre-stamp snapshot of a run with store waitpoints still
              // needs its results. Plain retries carry none, so they skip the lookup.
              if (
                snapshot.checkpointId &&
                this.$.runStore instanceof CompletedWaitpointHydratingRunStore &&
                hasStoreWaitpoints(result.run.annotations)
              ) {
                const recovered =
                  await this.$.runStore.storeResultsMissingFromUnstampedSnapshot(snapshot);
                if (recovered.length > 0) {
                  snapshot.completedWaitpoints = [
                    ...snapshot.completedWaitpoints,
                    ...enhanceExecutionSnapshotWithWaitpoints(
                      snapshot,
                      recovered,
                      snapshot.completedWaitpointOrder
                    ).completedWaitpoints,
                  ];
                }
              }

              // The policy is resolved at trigger from task metadata that can belong to another
              // version (unresolved external deployments, delayed or debounced runs). A sandbox
              // task must never start without its policy, so the mismatch fails the run.
              if (
                result.task.executionMode === "SANDBOX" &&
                !isSandboxRun(result.run.annotations)
              ) {
                span.setAttribute("result", "EXECUTION_POLICY_MISMATCH");
                await this.runAttemptSystem.systemFailure({
                  runId,
                  organizationId: orgId,
                  error: {
                    type: "INTERNAL_ERROR",
                    code: "CONFIGURED_INCORRECTLY",
                    message: `Task ${result.task.slug} is a sandbox in version ${result.worker.version}, but this run was triggered without its sandbox policy. Trigger it again.`,
                  },
                  tx: prisma,
                });
                return;
              }

              //check for a valid deployment if it's not a development environment
              if (result.environmentType !== "DEVELOPMENT") {
                // Only a deployment that finished deploying may start runs. A worker registers
                // before finalize, so a run locked to its version can reach here while the
                // deployment is still deploying, or after it failed (including when a deploy gate
                // refused it at finalize). The mode is read per dequeue so it can move between
                // off, shadow and enforce without a restart; off skips every extra read.
                const statusMode = this.deploymentStatusMode();
                let deploymentStatus = result.deployment?.status;
                let deployingSince: Date | undefined;

                // The resolved status can lag a just-finished deploy: it comes from the
                // control-plane replica in split mode, and from a 30s cache if fresh reads are
                // off. DEPLOYED is terminal, so only a not-DEPLOYED read can be stale. Confirm
                // it on the primary before deciding anything. Runs on DEPLOYED deployments,
                // which is nearly all of them, never pay for this read.
                if (statusMode !== "off" && result.deployment && deploymentStatus !== "DEPLOYED") {
                  const confirmed = await this.$.controlPlaneResolver.resolveDeploymentStatus(
                    result.deployment.id
                  );
                  if (confirmed) {
                    deploymentStatus = confirmed.status;
                    deployingSince = confirmed.deployingSince;
                  }
                }

                // A deployment still in progress long after its deploy timeout should have
                // fired will never finish: its timeout job was lost, or it predates timeouts
                // (prod has DEPLOYING rows from 2024). Without this, a run locked to it would
                // retry forever.
                const stalled =
                  deploymentStatus !== undefined &&
                  deploymentStatus !== "DEPLOYED" &&
                  !UNDEPLOYABLE_DEPLOYMENT_STATUSES.has(deploymentStatus) &&
                  deployingSince !== undefined &&
                  Date.now() - deployingSince.getTime() > this.deploymentWaitMaxMs;

                const blockAction =
                  statusMode === "off" ||
                  !result.deployment ||
                  !deploymentStatus ||
                  deploymentStatus === "DEPLOYED"
                    ? undefined
                    : UNDEPLOYABLE_DEPLOYMENT_STATUSES.has(deploymentStatus)
                      ? "fail"
                      : stalled
                        ? "fail_stalled"
                        : "wait";

                if (result.deployment && deploymentStatus && blockAction) {
                  this.deploymentNotDeployedCounter.add(1, {
                    mode: statusMode,
                    action: blockAction,
                    deployment_status: deploymentStatus,
                  });

                  // Shadow mode records what enforce would do and then carries on exactly as
                  // before the check existed, including the missing-image handling below.
                  if (statusMode === "shadow") {
                    this.$.logger.warn(
                      "RunEngine.dequeueFromWorkerQueue(): Deployment has not finished deploying, starting the run anyway (shadow mode)",
                      {
                        runId,
                        latestSnapshot: snapshot.id,
                        deploymentId: result.deployment.id,
                        deploymentStatus,
                        deployingSince,
                        wouldAction: blockAction,
                      }
                    );
                    span.setAttribute("deployment_status_shadow", blockAction);
                  }
                }

                // Checked before the missing-image case below, so a failed deployment with no
                // image fails its runs instead of parking them.
                if (
                  statusMode === "enforce" &&
                  result.deployment &&
                  (blockAction === "fail" || blockAction === "fail_stalled")
                ) {
                  this.$.logger.warn(
                    "RunEngine.dequeueFromWorkerQueue(): Deployment did not finish deploying",
                    {
                      runId,
                      latestSnapshot: snapshot.id,
                      deploymentId: result.deployment.id,
                      deploymentStatus,
                      deployingSince,
                      action: blockAction,
                    }
                  );
                  span.setAttribute("result", "DEPLOYMENT_NOT_DEPLOYED");

                  await this.runAttemptSystem.systemFailure({
                    runId,
                    organizationId: orgId,
                    error: {
                      type: "INTERNAL_ERROR",
                      code: "CONFIGURED_INCORRECTLY",
                      message:
                        blockAction === "fail_stalled"
                          ? `Version ${result.worker.version} started deploying at ${deployingSince?.toISOString()} and never finished, so this run can't start. Only versions that finished deploying can run.`
                          : `Version ${result.worker.version} did not finish deploying (${deploymentStatus}), so this run can't start. Only versions that finished deploying can run.`,
                    },
                    tx: prisma,
                  });

                  return;
                }

                if (!result.deployment || !result.deployment.imageReference) {
                  this.$.logger.warn("RunEngine.dequeueFromWorkerQueue(): No deployment found", {
                    runId,
                    latestSnapshot: snapshot.id,
                    result,
                  });
                  //not deployed yet, so we'll wait for the deploy
                  await this.#pendingVersion({
                    orgId,
                    environmentId,
                    runId,
                    snapshotRoute: snapshotRouteFromSnapshot(snapshot),
                    previousSnapshot: snapshot,
                    reason: "No deployment or deployment image reference found for deployed run",
                    statusReason: "NO_DEPLOYMENT",
                    tx: prisma,
                  });

                  return;
                }

                if (statusMode === "enforce" && blockAction === "wait") {
                  this.$.logger.warn(
                    "RunEngine.dequeueFromWorkerQueue(): Deployment is still deploying, retrying later",
                    {
                      runId,
                      latestSnapshot: snapshot.id,
                      deploymentId: result.deployment.id,
                      deploymentStatus,
                    }
                  );
                  span.setAttribute("result", "DEPLOYMENT_WAIT");

                  // Keep the run queued and re-check later, without parking it as
                  // pending-version: nothing wakes parked runs when a deployment fails or times
                  // out. The retry doesn't spend the redelivery budget; the wait ends when the
                  // deployment finishes, fails or times out, or passes deploymentWaitMaxMs.
                  await this.$.runQueue.nackMessage({
                    orgId,
                    environmentId,
                    messageId: runId,
                    retryAt: Date.now() + this.deploymentWaitRetryMs,
                    incrementAttemptCount: false,
                  });

                  return;
                }
              }

              // A task on a named machine runs on that machine's image and template. Only those
              // tasks read the machine's row.
              const machineName = machineNameOf(result.task.machineConfig);
              const taskImage = result.deployment
                ? resolveTaskImage(
                    result.deployment,
                    machineName,
                    machineName
                      ? await this.#resolveDeploymentMachine(result.deployment.id, machineName)
                      : undefined
                  )
                : undefined;

              // A deployment stores its machine images at finalize, after its worker indexes, so a
              // run pinned to a version that is still deploying waits for them.
              if (
                taskImage &&
                !taskImage.ok &&
                result.deployment &&
                result.deployment.status !== "DEPLOYED" &&
                !UNDEPLOYABLE_DEPLOYMENT_STATUSES.has(result.deployment.status)
              ) {
                span.setAttribute("result", "MACHINE_IMAGE_WAIT");
                await this.$.runQueue.nackMessage({
                  orgId,
                  environmentId,
                  messageId: runId,
                  retryAt: Date.now() + this.deploymentWaitRetryMs,
                  incrementAttemptCount: false,
                });
                return;
              }

              if (taskImage && !taskImage.ok) {
                span.setAttribute("result", "MACHINE_IMAGE_MISSING");
                await this.runAttemptSystem.systemFailure({
                  runId,
                  organizationId: orgId,
                  error: {
                    type: "INTERNAL_ERROR",
                    code: "CONFIGURED_INCORRECTLY",
                    message: `Task ${result.task.slug} runs on machine "${taskImage.machineName}", but version ${result.worker.version} has no image for it.`,
                  },
                  tx: prisma,
                });
                return;
              }

              if (
                templateFallbackWorkerQueue &&
                result.environmentType !== "DEVELOPMENT" &&
                !snapshot.checkpointId &&
                !taskImage?.templateKey
              ) {
                // A run that must stay on compute (a sandbox, or a compute-only org's run)
                // waits for a template instead of moving to a container lane.
                const why = computeOnlyReason(result.run.annotations);
                if (why) {
                  this.computeFallbacksRefusedCounter.add(1, { site: "dequeue", why });
                  this.$.logger.info(
                    "RunEngine.dequeueFromWorkerQueue(): No template, kept on compute",
                    { runId, workerQueue, why }
                  );
                }
                const outcome = await this.#moveToTemplateFallback({
                  orgId,
                  environmentId,
                  runId,
                  workerQueue,
                  fallbackWorkerQueue: why ? undefined : templateFallbackWorkerQueue(workerQueue),
                  pinnedToCompute: !!why,
                  tx: prisma,
                });
                span.setAttribute("result", outcome);
                return;
              }

              const machinePreset = getMachinePreset({
                machines: this.options.machines.machines,
                defaultMachine: this.options.machines.defaultMachine,
                config: result.task.machineConfig ?? {},
                run: result.run,
              });

              // Check max attempts that can optionally be set when triggering a run
              let maxAttempts: number | null | undefined = result.run.maxAttempts;

              // If it's not set, we'll grab it from the task's retry config
              if (!maxAttempts) {
                const retryConfig = result.task.retryConfig;

                this.$.logger.debug(
                  "RunEngine.dequeueFromWorkerQueue(): maxAttempts not set, using task's retry config",
                  {
                    runId,
                    task: result.task.id,
                    rawRetryConfig: retryConfig,
                  }
                );

                const parsedConfig = NullableRetryOptions.safeParse(retryConfig);

                if (!parsedConfig.success) {
                  this.$.logger.error("RunEngine.dequeueFromWorkerQueue(): Invalid retry config", {
                    runId,
                    task: result.task.id,
                    rawRetryConfig: retryConfig,
                  });
                }

                maxAttempts = parsedConfig.data?.maxAttempts;
              }
              //update the run
              const lockedAt = new Date();
              const startedAt = result.run.startedAt ?? lockedAt;
              const maxDurationInSeconds = getMaxDuration(
                result.run.maxDurationInSeconds,
                result.task.maxDurationInSeconds
              );
              const lockedRetryConfig = result.run.lockedRetryConfig
                ? undefined
                : result.task.retryConfig;

              const previousRunnerId = await this.#previousRunnerId(
                prisma,
                snapshot,
                result.run.attemptNumber
              );

              // Pre-generate snapshot ID so we can construct the result without an extra read
              const { id: snapshotId, createdAt: snapshotCreatedAt } =
                this.executionSnapshotSystem.nextSnapshotIdentity(snapshot, runId);

              const lockedTaskRun = await this.$.runStore.lockRunToWorker(
                runId,
                {
                  lockedAt,
                  lockedById: result.task.id,
                  lockedToVersionId: result.worker.id,
                  lockedQueueId: result.queue.id,
                  lockedRetryConfig: lockedRetryConfig ?? undefined,
                  startedAt,
                  baseCostInCents: this.options.machines.baseCostInCents,
                  machinePreset: machinePreset.name,
                  taskVersion: result.worker.version,
                  sdkVersion: result.worker.sdkVersion,
                  cliVersion: result.worker.cliVersion,
                  maxDurationInSeconds,
                  maxAttempts: maxAttempts ?? undefined,
                  snapshot: {
                    id: snapshotId,
                    createdAt: snapshotCreatedAt,
                    previousSnapshotId: snapshot.id,
                    snapshotRoute: snapshotRouteFromSnapshot(snapshot),
                    attemptNumber: result.run.attemptNumber ?? undefined,
                    environmentId: snapshot.environmentId,
                    environmentType: snapshot.environmentType,
                    projectId: snapshot.projectId,
                    organizationId: snapshot.organizationId,
                    checkpointId: snapshot.checkpointId ?? undefined,
                    checkpointStore: snapshot.checkpointStore,
                    batchId: snapshot.batchId ?? undefined,
                    completedWaitpointIds: snapshot.completedWaitpoints.map((w) => w.id),
                    completedWaitpointOrder: snapshot.completedWaitpoints
                      .filter((c) => c.index !== undefined)
                      .sort((a, b) => a.index! - b.index!)
                      .map((w) => w.id),
                    workerId,
                    runnerId,
                  },
                },
                prisma
              );

              this.$.eventBus.emit("runLocked", {
                time: new Date(),
                run: {
                  id: runId,
                  status: lockedTaskRun.status,
                  lockedAt,
                  lockedById: result.task.id,
                  lockedToVersionId: result.worker.id,
                  lockedQueueId: result.queue.id,
                  startedAt,
                  baseCostInCents: this.options.machines.baseCostInCents,
                  machinePreset: machinePreset.name,
                  taskVersion: result.worker.version,
                  sdkVersion: result.worker.sdkVersion,
                  cliVersion: result.worker.cliVersion,
                  maxDurationInSeconds: lockedTaskRun.maxDurationInSeconds ?? undefined,
                  maxAttempts: lockedTaskRun.maxAttempts ?? undefined,
                  updatedAt: lockedTaskRun.updatedAt,
                  createdAt: lockedTaskRun.createdAt,
                  runTags: lockedTaskRun.runTags,
                  batchId: lockedTaskRun.batchId,
                },
                organization: {
                  id: orgId,
                },
                project: {
                  id: lockedTaskRun.projectId,
                },
                environment: {
                  id: lockedTaskRun.runtimeEnvironmentId,
                },
              });

              if (!lockedTaskRun) {
                this.$.logger.error("RunEngine.dequeueFromWorkerQueue(): Failed to lock task run", {
                  taskRun: result.run.id,
                  taskIdentifier: result.run.taskIdentifier,
                  deployment: result.deployment?.id,
                  worker: result.worker.id,
                  task: result.task.id,
                  runId,
                });

                await this.$.runQueue.acknowledgeMessage({
                  orgId,
                  environmentId,
                  messageId: runId,
                });

                return;
              }

              const currentAttemptNumber = lockedTaskRun.attemptNumber ?? 0;
              const nextAttemptNumber = currentAttemptNumber + 1;

              // Get billing information if available, with fallback to TaskRun.planType
              const billingResult = await this.options.billingCache.getCurrentPlan(orgId);

              let isPaying: boolean;
              let hasPrivateLink: boolean | undefined;
              if (billingResult.err || !billingResult.val) {
                // Fallback to stored planType on TaskRun if billing cache fails or returns no value
                this.$.logger.warn(
                  "Billing cache failed or returned no value, falling back to TaskRun.planType",
                  {
                    orgId,
                    runId,
                    error:
                      billingResult.err instanceof Error
                        ? billingResult.err.message
                        : String(billingResult.err),
                    currentPlan: billingResult.val,
                  }
                );

                isPaying = (lockedTaskRun.planType ?? "free") !== "free";
              } else {
                isPaying = billingResult.val.isPaying;
                hasPrivateLink = billingResult.val.hasPrivateLink;
              }

              // Snapshot was created as part of the taskRun.update above (single transaction).
              // Construct the snapshot info from data we already have and handle side effects
              // (heartbeat + event) manually — no extra DB read needed.
              this.$.eventBus.emit("executionSnapshotCreated", {
                time: snapshotCreatedAt,
                run: {
                  id: runId,
                },
                snapshot: {
                  id: snapshotId,
                  executionStatus: "PENDING_EXECUTING",
                  description: "Run was dequeued for execution",
                  runStatus: "PENDING",
                  attemptNumber: result.run.attemptNumber ?? null,
                  checkpointId: snapshot.checkpointId ?? null,
                  workerId: workerId ?? null,
                  runnerId: runnerId ?? null,
                  isValid: true,
                  error: null,
                  completedWaitpointIds: snapshot.completedWaitpoints.map((wp) => wp.id),
                },
              });

              await this.executionSnapshotSystem.enqueueHeartbeatIfNeeded({
                id: snapshotId,
                runId,
                executionStatus: "PENDING_EXECUTING",
              });

              return {
                version: "1" as const,
                dequeuedAt: new Date(),
                workerQueueLength: message.workerQueueLength,
                snapshot: {
                  id: snapshotId,
                  friendlyId: SnapshotId.toFriendlyId(snapshotId),
                  executionStatus: "PENDING_EXECUTING" as const,
                  description: "Run was dequeued for execution",
                  createdAt: snapshotCreatedAt,
                },
                image: taskImage?.imageReference ?? undefined,
                templateKey: taskImage?.templateKey ?? undefined,
                machineName: taskImage?.machineName,
                checkpoint: dequeueCheckpointFromRow(snapshot.checkpoint),
                completedWaitpoints: snapshot.completedWaitpoints.map(
                  ({ output: _output, outputType: _outputType, ...waitpoint }) => waitpoint
                ),
                backgroundWorker: {
                  id: result.worker.id,
                  friendlyId: result.worker.friendlyId,
                  version: result.worker.version,
                  runtime: result.worker.runtime ?? undefined,
                },
                // TODO: use a discriminated union schema to differentiate between dequeued runs in dev and in deployed environments.
                // Would help make the typechecking stricter
                deployment: {
                  id: result.deployment?.id,
                  friendlyId: result.deployment?.friendlyId,
                  imagePlatform: result.deployment?.imagePlatform,
                },
                run: {
                  id: lockedTaskRun.id,
                  friendlyId: lockedTaskRun.friendlyId,
                  isTest: lockedTaskRun.isTest,
                  isReplay: !!lockedTaskRun.replayedFromTaskRunFriendlyId,
                  machine: machinePreset,
                  attemptNumber: nextAttemptNumber,
                  // Keeping this for backwards compatibility, but really this should be called workerQueue
                  masterQueue: lockedTaskRun.workerQueue,
                  traceContext: lockedTaskRun.traceContext as Record<string, unknown>,
                  annotations: RunAnnotations.safeParse(lockedTaskRun.annotations).data,
                },
                environment: {
                  id: lockedTaskRun.runtimeEnvironmentId,
                  type: result.environmentType,
                },
                organization: {
                  id: orgId,
                  hasPrivateLink,
                },
                project: {
                  id: lockedTaskRun.projectId,
                },
                placementTags: [placementTag("paid", isPaying ? "true" : "false")],
                ...(previousRunnerId ? { previousRunnerId } : {}),
              } satisfies DequeuedMessage;
            },
            {
              run_id: runId,
              org_id: orgId,
              environment_id: message.message.environmentId,
              environment_type: message.message.environmentType,
              worker_queue_length: message.selectedWorkerQueueLength,
              subscribed_worker_queue_length: message.workerQueueLength ?? 0,
              consumer_id: consumerId,
              worker_queue: workerQueue,
              blocking_pop: blockingPop ?? true,
            }
          );

          return dequeuedRun;
        } catch (error) {
          this.$.logger.error(
            "RunEngine.dequeueFromWorkerQueue(): Thrown error while preparing run to be run",
            {
              error,
              runId,
            }
          );

          const dequeueMaxRetriesError = {
            type: "INTERNAL_ERROR",
            code: "TASK_RUN_DEQUEUED_MAX_RETRIES",
            message: `We tried to dequeue the run the maximum number of times but it wouldn't start executing`,
          } satisfies TaskRunInternalError;

          // Reentrant: tryNackAndRequeue's own lock on this run nests inside this one.
          await this.$.runLock.lock("dequeueFromWorkerQueueRecovery", [runId], async () => {
            // Preparation may have committed a transition before throwing, so read current state.
            // A finished run's stale message is removed; any read error (including a failed row
            // read after expiry) falls through to the nack below.
            const [snapshotError, read] = await tryCatch(
              getLatestExecutionSnapshotOrFinishedRun(
                prisma,
                runId,
                this.$.runStore,
                snapshotReadContext,
                { id: true }
              )
            );
            if (snapshotError || !read) {
              // Do not replace execution state we could not read with a checkpoint-less snapshot.
              const requeued = await this.$.runQueue.nackMessage({
                orgId,
                environmentId,
                messageId: runId,
              });
              if (requeued === false) {
                await this.runAttemptSystem.systemFailure({
                  runId,
                  organizationId: orgId,
                  error: dequeueMaxRetriesError,
                  tx: prisma,
                });
              }
              return;
            }
            if (read.finishedRun) {
              await this.#acknowledgeExpiredFinishedRun(orgId, environmentId, runId);
              return;
            }
            const snapshot = read.snapshot;

            // A PENDING_EXECUTING snapshot written by this preparation was never handed to a worker,
            // so it is still ours to requeue. Any other non-dequeueable state is owned elsewhere.
            const lockedByThisDequeue =
              snapshot.executionStatus === "PENDING_EXECUTING" &&
              preparedFromSnapshotId !== undefined &&
              snapshot.id !== preparedFromSnapshotId;

            if (!isDequeueableExecutionStatus(snapshot.executionStatus) && !lockedByThisDequeue) {
              this.$.logger.error(
                "RunEngine.dequeueFromWorkerQueue(): Run is no longer dequeueable after a failed dequeue, removing from queue",
                { runId, orgId, executionStatus: snapshot.executionStatus }
              );
              await this.$.runQueue.acknowledgeMessage({ orgId, environmentId, messageId: runId });
              return;
            }

            const [findError, run] = await tryCatch(
              this.$.runStore.findRun(
                { id: runId },
                {
                  select: {
                    id: true,
                    runtimeEnvironmentId: true,
                    projectId: true,
                  },
                },
                prisma
              )
            );

            const [envError, env] = run
              ? await tryCatch(this.$.controlPlaneResolver.resolveEnv(run.runtimeEnvironmentId))
              : [null, null];

            if (findError || envError || !run || !env) {
              this.$.logger.error(
                "RunEngine.dequeueFromWorkerQueue(): Failed to find run, nacking directly via Redis",
                { runId, orgId, findError, envError }
              );
              const requeued = await this.$.runQueue.nackMessage({
                orgId,
                environmentId,
                messageId: runId,
              });
              if (requeued === false) {
                await this.runAttemptSystem.systemFailure({
                  runId,
                  organizationId: orgId,
                  error: dequeueMaxRetriesError,
                  tx: prisma,
                });
              }
              return;
            }

            await this.runAttemptSystem.tryNackAndRequeue({
              run,
              environment: { id: env.id, type: env.type },
              orgId,
              projectId: run.projectId,
              checkpointId: snapshot.checkpointId ?? undefined,
              checkpointStore: snapshot.checkpointStore,
              completedWaitpoints: snapshot.completedWaitpoints,
              batchId: snapshot.batchId ?? undefined,
              error: dequeueMaxRetriesError,
              snapshotRoute: snapshotRouteFromSnapshot(snapshot),
              previousSnapshot: snapshot,
              tx: prisma,
            });
          });
        }

        return;
      },
      {
        attributes: {
          consumerId,
          ...(workerQueues.length === 1
            ? { workerQueue: workerQueues[0]?.queue }
            : { workerQueues: workerQueues.map(({ queue }) => queue) }),
        },
      }
    );
  }

  /**
   * Gives back a run whose deployment this consumer cannot start. With a fallback worker queue the
   * run moves there without using its redelivery budget. Without one it is retried later, and the
   * budget bounds how long it waits for a template.
   */
  async #moveToTemplateFallback({
    orgId,
    environmentId,
    runId,
    workerQueue,
    fallbackWorkerQueue,
    pinnedToCompute = false,
    tx,
  }: {
    orgId: string;
    environmentId: string;
    runId: string;
    workerQueue: string;
    fallbackWorkerQueue: string | undefined;
    /** The run executes only on microVM compute, so it can never start without a template. */
    pinnedToCompute?: boolean;
    tx: PrismaClientOrTransaction;
  }): Promise<"TEMPLATE_FALLBACK" | "TEMPLATE_WAIT"> {
    if (fallbackWorkerQueue && fallbackWorkerQueue !== workerQueue) {
      this.$.logger.info("RunEngine.dequeueFromWorkerQueue(): No template, moving the run", {
        runId,
        workerQueue,
        fallbackWorkerQueue,
      });
      await this.$.runStore.requeueRun(
        runId,
        { select: { id: true }, workerQueue: fallbackWorkerQueue },
        tx
      );
      await this.$.runQueue.nackMessage({
        orgId,
        environmentId,
        messageId: runId,
        workerQueue: fallbackWorkerQueue,
        retryAt: Date.now(),
        incrementAttemptCount: false,
      });
      return "TEMPLATE_FALLBACK";
    }

    this.$.logger.warn("RunEngine.dequeueFromWorkerQueue(): No template and no fallback queue", {
      runId,
      workerQueue,
    });
    const requeued = await this.$.runQueue.nackMessage({
      orgId,
      environmentId,
      messageId: runId,
      retryAt: Date.now() + TEMPLATE_WAIT_RETRY_MS,
    });
    if (requeued === false) {
      await this.runAttemptSystem.systemFailure({
        runId,
        organizationId: orgId,
        error: {
          type: "INTERNAL_ERROR",
          code: "TASK_RUN_DEQUEUED_MAX_RETRIES",
          message: pinnedToCompute
            ? "This run couldn't start. Deploy again, then replay the run."
            : "The run's deployment is not ready to start on this worker queue.",
        },
        tx,
      });
    }
    return "TEMPLATE_WAIT";
  }

  /**
   * The runner that executed the run's previous attempt, for placing a retry. Only a new attempt
   * after the first gets one: a resume or a continuation keeps its attempt. The name is derived
   * from the dequeue that created that runner, never from a runner id the workload reported, which
   * it can set to anything.
   */
  async #previousRunnerId(
    prisma: PrismaClientOrTransaction,
    snapshot: EnhancedExecutionSnapshot,
    attemptNumber: number | null
  ): Promise<string | undefined> {
    if (!attemptNumber || snapshot.executionStatus !== "QUEUED" || snapshot.checkpointId) {
      return undefined;
    }
    const route = snapshotRouteFromSnapshot(snapshot);
    // shortcut: a Redis-only snapshot history has no indexed newest-first read, so those runs carry
    // none; add one to the snapshot store if retries of those runs need placing.
    if (route.residency === "redis-primary") return undefined;
    const runId = snapshot.runId;
    // shortcut: only the newest dequeues are considered; a run released this many times without
    // starting carries none.
    const dequeues = await this.$.runStore.findManyExecutionSnapshots(
      {
        where: { runId, isValid: true, executionStatus: "PENDING_EXECUTING" },
        select: { id: true, attemptNumber: true, checkpointId: true },
        orderBy: { createdAt: "desc" },
        take: 20,
      },
      prisma,
      route
    );
    if (dequeues.length === 0) return undefined;
    // The runner of the newest dequeue that execution started from. A dequeue that was released or
    // whose restore failed never ran, and a retry in place stays on the runner it started on.
    const [started] = await this.$.runStore.findManyExecutionSnapshots(
      {
        where: {
          runId,
          isValid: true,
          executionStatus: { in: ["EXECUTING", "EXECUTING_WITH_WAITPOINTS"] },
          previousSnapshotId: { in: boundedIn(dequeues.map((dequeue) => dequeue.id)) },
        },
        select: { previousSnapshotId: true },
        orderBy: { createdAt: "desc" },
        take: 1,
      },
      prisma,
      route
    );
    const dequeue = dequeues.find((candidate) => candidate.id === started?.previousSnapshotId);
    if (!dequeue) return undefined;
    const runFriendlyId = RunId.toFriendlyId(runId);
    // The supervisor names a cold start's runner for the attempt the dequeue started.
    return dequeue.checkpointId
      ? runnerIdForRestore(runFriendlyId, dequeue.checkpointId)
      : runnerIdForAttempt(runFriendlyId, (dequeue.attemptNumber ?? 0) + 1);
  }

  async #acknowledgeExpiredFinishedRun(
    orgId: string,
    environmentId: string,
    runId: string
  ): Promise<void> {
    this.$.logger.warn(
      "dequeueFromWorkerQueue: snapshot state expired for a finished run, removing from queue",
      { runId, orgId }
    );
    await this.$.runQueue.acknowledgeMessage({ orgId, environmentId, messageId: runId });
  }

  async #pendingVersion({
    orgId,
    environmentId,
    runId,
    snapshotRoute,
    previousSnapshot,
    workerId,
    runnerId,
    reason,
    statusReason,
    tx,
  }: {
    orgId: string;
    environmentId: string;
    runId: string;
    snapshotRoute?: SnapshotRouteWire;
    previousSnapshot?: PreviousSnapshot;
    statusReason: string;
    workerId?: string;
    runnerId?: string;
    reason?: string;
    tx?: PrismaClientOrTransaction;
  }) {
    const prisma = tx ?? this.$.prisma;

    this.$.logger.debug("RunEngine.dequeueFromWorkerQueue(): Pending version", {
      runId,
      reason,
      statusReason,
    });

    await this.$.runLock.lock("pendingVersion", [runId], async () => {
      this.$.logger.debug("RunEngine.dequeueFromWorkerQueue(): Pending version lock acquired", {
        runId,
        reason,
        statusReason,
      });

      //mark run as waiting for deploy
      const run = await this.$.runStore.parkPendingVersion(
        runId,
        {
          statusReason,
        },
        {
          select: {
            id: true,
            runtimeEnvironmentId: true,
            status: true,
            attemptNumber: true,
            updatedAt: true,
            createdAt: true,
            runTags: true,
            batchId: true,
          },
        },
        prisma
      );

      const env = await this.$.controlPlaneResolver.resolveEnv(run.runtimeEnvironmentId);

      if (!env) {
        this.$.logger.error("RunEngine.#pendingVersion(): environment not found", { runId });
        await this.$.runQueue.acknowledgeMessage({ orgId, environmentId, messageId: runId });
        return;
      }

      this.$.logger.debug("RunEngine.dequeueFromWorkerQueue(): Pending version", {
        runId,
        run,
      });

      await this.executionSnapshotSystem.createExecutionSnapshot(prisma, {
        run,
        snapshotRoute,
        previousSnapshot,
        snapshot: {
          executionStatus: "RUN_CREATED",
          description:
            reason ?? "The run doesn't have a background worker, so we're going to ack it for now.",
        },
        environmentId: env.id,
        environmentType: env.type,
        projectId: env.projectId,
        organizationId: env.organizationId,
        workerId,
        runnerId,
      });

      //we ack because when it's deployed it will be requeued
      await this.$.runQueue.acknowledgeMessage({ orgId, environmentId, messageId: runId });

      this.$.eventBus.emit("runStatusChanged", {
        time: new Date(),
        run: {
          id: runId,
          status: run.status,
          updatedAt: run.updatedAt,
          createdAt: run.createdAt,
          runTags: run.runTags,
          batchId: run.batchId,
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
      });
    });

    await this.#requeueIfWorkerNowCovers(prisma, runId);
  }

  /**
   * A deployment's pending-version sweep runs once, right after it is promoted. A run parked
   * after that sweep has finished would wait for the next deploy, so check the primary again
   * after parking and promote the run if a worker now covers it.
   */
  async #requeueIfWorkerNowCovers(prisma: PrismaClientOrTransaction, runId: string) {
    const [error, result] = await tryCatch(
      this.#getRunWithBackgroundWorkerTasks(prisma, runId, undefined, { fromPrimary: true })
    );

    if (error) {
      this.$.logger.error("RunEngine.#pendingVersion(): re-check after parking failed", {
        runId,
        error,
      });
      return;
    }

    if (!result.success) {
      return;
    }

    // Matches the dequeue check that parks a deployed run with NO_DEPLOYMENT, so a requeue can't
    // land straight back here.
    if (
      result.environmentType !== "DEVELOPMENT" &&
      (!result.deployment || !result.deployment.imageReference)
    ) {
      return;
    }

    this.$.logger.info("RunEngine.#pendingVersion(): a worker now covers the parked run", {
      runId,
      backgroundWorkerId: result.worker.id,
    });

    // Promoted here rather than through a job: a worker still on an older release would run that
    // job as an ordinary candidate lookup, which may not see this run yet.
    const [promoteError] = await tryCatch(
      this.pendingVersionSystem.enqueueRunsForBackgroundWorker(result.worker.id, 0, [runId])
    );

    if (promoteError) {
      this.$.logger.error("RunEngine.#pendingVersion(): requeue after parking failed", {
        runId,
        error: promoteError,
      });
    }
  }

  // A miss fails the run, and the replica can lag a worker version read from the primary, so
  // confirm it there.
  async #resolveDeploymentMachine(deploymentId: string, machineName: string) {
    return (
      (await this.$.controlPlaneResolver.resolveDeploymentMachine(deploymentId, machineName)) ??
      (await this.$.controlPlaneResolver.resolveDeploymentMachine(deploymentId, machineName, {
        fromPrimary: true,
      }))
    );
  }

  async #getRunWithBackgroundWorkerTasks(
    prisma: PrismaClientOrTransaction,
    runId: string,
    backgroundWorkerId?: string,
    options?: { fromPrimary?: boolean }
  ): Promise<RunWithBackgroundWorkerTasksResult> {
    return startSpan(this.$.tracer, "getRunWithBackgroundWorkerTasks", async (span) => {
      span.setAttribute("run_id", runId);

      // Read the run-ops scalars only; the control-plane env + worker version are resolved
      // separately so the run-ops DB can split without a cross-provider join.
      const run = await this.$.runStore.findRun(
        {
          id: runId,
        },
        {
          select: dequeueRunSelect,
        },
        prisma
      );

      if (!run) {
        span.setAttribute("result", "NO_RUN");
        return {
          success: false as const,
          code: "NO_RUN",
          message: `No run found with id: ${runId}`,
        };
      }

      const env = await this.$.controlPlaneResolver.resolveEnv(run.runtimeEnvironmentId);

      if (!env) {
        span.setAttribute("result", "NO_RUN");
        return {
          success: false as const,
          code: "NO_RUN",
          message: `No environment found for run: ${runId}`,
        };
      }

      span.setAttribute("environment_type", env.type);

      if (env.archivedAt) {
        span.setAttribute("result", "RUN_ENVIRONMENT_ARCHIVED");
        return {
          success: false as const,
          code: "RUN_ENVIRONMENT_ARCHIVED",
          message: `Run is on an archived environment: ${run.id}`,
          run,
          environmentType: env.type,
        };
      }

      const deletedReason = deletedEnvironmentReason(env);

      if (deletedReason) {
        span.setAttribute("result", "RUN_PROJECT_DELETED");
        return {
          success: false as const,
          code: "RUN_PROJECT_DELETED",
          message: deletedReason,
          run,
          environmentType: env.type,
        };
      }

      const workerId = run.lockedToVersionId ?? backgroundWorkerId;

      //get the relevant BackgroundWorker with tasks and deployment (if not DEV)
      const resolveArgs = {
        environmentId: run.runtimeEnvironmentId,
        type: env.type,
        workerId: workerId ?? undefined,
        taskIdentifier: run.taskIdentifier,
        queue: { lockedQueueId: run.lockedQueueId, name: run.queue },
      };
      const workerWithTasks: WorkerDeploymentWithWorkerTasks | null = options?.fromPrimary
        ? await this.$.controlPlaneResolver.resolveWorkerVersionFromPrimary(resolveArgs)
        : await this.$.controlPlaneResolver.resolveWorkerVersion(resolveArgs);

      if (!workerWithTasks) {
        span.setAttribute("result", "NO_WORKER");
        return {
          success: false as const,
          code: "NO_WORKER",
          message: `No worker found for run: ${run.id}`,
          run,
          environmentType: env.type,
        };
      }

      if (backgroundWorkerId) {
        if (backgroundWorkerId !== workerWithTasks.worker.id) {
          span.setAttribute("result", "BACKGROUND_WORKER_MISMATCH");
          return {
            success: false as const,
            code: "BACKGROUND_WORKER_MISMATCH",
            message: `Background worker mismatch for run: ${run.id}`,
            backgroundWorker: {
              expected: backgroundWorkerId,
              received: workerWithTasks.worker.id,
            },
            run,
            environmentType: env.type,
          };
        }
      }

      const backgroundTask = workerWithTasks.tasks.find((task) => task.slug === run.taskIdentifier);

      if (!backgroundTask) {
        // Diagnostic-only disambiguation (off the hot path); left on `prisma` as the resolver
        // interface exposes only env + worker-version resolution.
        const nonCurrentTask = await prisma.backgroundWorkerTask.findFirst({
          where: {
            slug: run.taskIdentifier,
            projectId: run.projectId,
            runtimeEnvironmentId: run.runtimeEnvironmentId,
          },
          include: {
            worker: true,
          },
          orderBy: {
            createdAt: "desc",
          },
        });

        if (nonCurrentTask) {
          span.setAttribute("result", "TASK_NOT_IN_LATEST");
          return {
            success: false as const,
            code: "TASK_NOT_IN_LATEST",
            message: `Task not found in latest version: ${run.taskIdentifier}. Found in ${nonCurrentTask.worker.version}`,
            run,
            environmentType: env.type,
          };
        } else {
          span.setAttribute("result", "TASK_NEVER_REGISTERED");
          return {
            success: false as const,
            code: "TASK_NEVER_REGISTERED",
            message: `Task has never been registered (in dev or deployed): ${run.taskIdentifier}`,
            run,
            environmentType: env.type,
          };
        }
      }

      const queue = workerWithTasks.queues.find((queue) =>
        run.lockedQueueId ? queue.id === run.lockedQueueId : queue.name === run.queue
      );

      if (!queue) {
        span.setAttribute("result", "QUEUE_NOT_FOUND");
        return {
          success: false as const,
          code: "QUEUE_NOT_FOUND",
          message: `Queue not found for run: ${run.id}`,
          run,
          environmentType: env.type,
        };
      }

      span.setAttribute("result", "SUCCESS");

      return {
        success: true as const,
        run,
        environmentType: env.type,
        worker: workerWithTasks.worker,
        task: backgroundTask,
        queue,
        deployment: workerWithTasks.deployment,
      };
    });
  }
}
