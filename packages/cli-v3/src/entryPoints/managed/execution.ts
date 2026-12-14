import {
  type TaskRunExecutionRetry,
  type TaskRunExecutionStatus,
  type WorkerManifest,
  type CompleteRunAttemptResult,
  type RunExecutionData,
  CancelledProcessError,
  SuspendedProcessError,
  type TaskRunExecutionMetrics,
  type TaskRunExecutionResult,
  type TaskRunFailedExecutionResult,
} from "@trigger.dev/core/v3";
import {
  type RunTokenRefreshTrigger,
  type WorkloadRunAttemptStartResponseBody,
  type WorkloadHttpClient,
} from "@trigger.dev/core/v3/workers";
import { TaskRunProcess } from "../../executions/taskRunProcess.js";
import type { RunLogger, SendDebugLogOptions } from "./logger.js";
import type { RunnerEnv } from "./env.js";
import { setTimeout as sleep } from "timers/promises";
import { RunExecutionSnapshotPoller } from "./poller.js";
import { assertExhaustive, tryCatch } from "@trigger.dev/core/utils";
import { type Metadata, MetadataClient } from "./overrides.js";
import { randomBytes } from "node:crypto";
import { type SnapshotState, SnapshotManager, snapshotStatusForAttemptStatus } from "./snapshot.js";
import { measureExecutionMetrics } from "./executionMetrics.js";
import type { SupervisorSocket } from "./controller.js";
import { RunNotifier } from "./notifier.js";
import {
  forkEnvFromRunEnv,
  preloadEnvFromAttemptEnv,
  type TaskPreload,
  type TaskRunProcessProvider,
} from "./taskRunProcessProvider.js";
import {
  hasUsableRunToken,
  RunTokenRefresher,
  telemetryTokenReportFields,
  type RunTokenUpdate,
} from "./runTokenRefresh.js";
import { withoutTelemetryTokenHeader, withTelemetryTokenVariable } from "../telemetryTokenEnv.js";
import { oneAtATime } from "./oneAtATime.js";
import { heartbeatBeforeContinue } from "./restoreHeartbeat.js";
import { SecretEnv } from "./secretEnv.js";
import { UsageJwtRefresher } from "./usageJwtRefresh.js";

const CREDENTIAL_RESUME_RETRY_DELAYS_MS = [0, 1_000, 3_000];

// Only for a platform whose continue response doesn't carry the new snapshot. Gaps before each
// fetch of it: snapshots/since can be served from a read replica that hasn't got it yet. Replica
// lag is usually well under 100ms, so the first fetch nearly always finds it; the second, 600ms
// after continue, covers a slow replica. Then the poll or a notification takes over.
const CONTINUED_SNAPSHOT_FETCH_DELAYS_MS = [100, 500];

class ExecutionAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExecutionAbortError";
  }
}

type RunExecutionOptions = {
  workerManifest: WorkerManifest;
  env: RunnerEnv;
  httpClient: WorkloadHttpClient;
  logger: RunLogger;
  supervisorSocket: SupervisorSocket;
  taskRunProcessProvider: TaskRunProcessProvider;
};

type RunExecutionPrepareOptions = {
  taskRunEnv: Record<string, string>;
  preload?: TaskPreload;
};

type RunExecutionRunOptions = {
  runFriendlyId: string;
  snapshotFriendlyId: string;
  dequeuedAt?: Date;
  podScheduledAt?: Date;
  supervisorWait?: { startedAt: Date; durationMs: number };
  isWarmStart?: boolean;
};

export class RunExecution {
  private id: string;
  private executionAbortController: AbortController;

  private _runFriendlyId?: string;
  private currentAttemptNumber?: number;
  public requiresRunnerExit = false;
  // Only the non-secret part of the run env, used to fork the task process.
  private currentTaskRunEnv?: Record<string, string>;
  private attemptEnv?: SecretEnv;
  // The last attempt's env without credentials, for the process that replaces this one's.
  private preload?: TaskPreload;
  private snapshotManager?: SnapshotManager;

  private dequeuedAt?: Date;
  private podScheduledAt?: Date;
  private supervisorWait?: { startedAt: Date; durationMs: number };
  private readonly workerManifest: WorkerManifest;
  private readonly env: RunnerEnv;
  private readonly httpClient: WorkloadHttpClient;
  private readonly logger: RunLogger;
  private restoreCount: number;

  private taskRunProcess?: TaskRunProcess;
  private runToken?: RunTokenRefresher;
  private telemetryToken?: RunTokenRefresher;
  private requiresRunToken = false;
  private usageJwt?: UsageJwtRefresher;
  private heartbeatInFlight?: ReturnType<RunExecution["performHeartbeat"]>;
  private snapshotPoller?: RunExecutionSnapshotPoller;

  private lastHeartbeat?: Date;
  // The task process's heartbeat messages become one request at a time, and a restore's own
  // report waits its turn behind one that names the restored snapshot.
  private readonly heartbeatOnce = oneAtATime(
    async (heartbeat: { trigger: RunTokenRefreshTrigger; snapshotId: string | undefined }) => {
      if (heartbeat.trigger === "restore") {
        await this.sendHeartbeat("restore", { reportUsageJwt: false });
      } else {
        await this.onHeartbeat();
      }
    }
  );
  private isShuttingDown = false;
  private shutdownReason?: string;
  private cancelRequested = false;
  private exitRequested = false;

  private isCompletingRun = false;
  private ignoreSnapshotChanges = false;

  private supervisorSocket: SupervisorSocket;
  private notifier?: RunNotifier;
  private metadataClient?: MetadataClient;
  private taskRunProcessProvider: TaskRunProcessProvider;

  constructor(opts: RunExecutionOptions) {
    this.id = randomBytes(4).toString("hex");
    this.workerManifest = opts.workerManifest;
    this.env = opts.env;
    this.httpClient = opts.httpClient;
    this.logger = opts.logger;
    this.supervisorSocket = opts.supervisorSocket;
    this.taskRunProcessProvider = opts.taskRunProcessProvider;

    this.restoreCount = 0;
    this.executionAbortController = new AbortController();

    if (this.env.TRIGGER_METADATA_URL) {
      this.metadataClient = new MetadataClient(this.env.TRIGGER_METADATA_URL);
    }
  }

  /**
   * Cancels the current execution.
   */
  public async cancel(): Promise<void> {
    if (this.isShuttingDown) {
      throw new Error("cancel called after execution shut down");
    }

    this.sendDebugLog("cancelling attempt", { runId: this.runFriendlyId });

    await this.taskRunProcess?.cancel();
  }

  /**
   * Kills the current execution.
   */
  public async kill({ exitExecution = true }: { exitExecution?: boolean } = {}) {
    this.takePreload()?.env.zero();

    if (this.taskRunProcess) {
      await this.taskRunProcessProvider.handleProcessAbort(this.taskRunProcess);
    }

    if (exitExecution) {
      this.shutdownExecution("kill");
    }
  }

  public async shutdown() {
    this.takePreload()?.env.zero();

    if (this.taskRunProcess) {
      await this.taskRunProcessProvider.handleProcessAbort(this.taskRunProcess);
    }

    this.shutdownExecution("shutdown");
  }

  /**
   * Prepares the execution with task run environment variables.
   * This should be called before executing, typically after a successful run to prepare for the next one.
   */
  public async prepareForExecution(opts: RunExecutionPrepareOptions) {
    try {
      if (this.isShuttingDown) {
        throw new Error("prepareForExecution called after execution shut down");
      }

      if (this.taskRunProcess) {
        throw new Error("prepareForExecution called after process was already created");
      }

      // Set the task run environment so canExecute returns true
      this.currentTaskRunEnv = opts.taskRunEnv;

      this.taskRunProcess = await this.taskRunProcessProvider.getProcess({
        taskRunEnv: opts.taskRunEnv,
        isWarmStart: true,
        preload: opts.preload,
      });
    } finally {
      opts.preload?.env.zero();
    }
  }

  /**
   * Hands over what the next process should preload. It outlives this execution's shutdown, since
   * a suspend shuts the execution down before the controller prepares the next process.
   */
  public takePreload(): TaskPreload | undefined {
    const preload = this.preload;
    this.preload = undefined;
    return preload;
  }

  private attachTaskRunProcessHandlers(taskRunProcess: TaskRunProcess): void {
    taskRunProcess.unsafeDetachEvtHandlers();

    taskRunProcess.onTaskRunHeartbeat.attach(async (runId) => {
      if (!this.runFriendlyId) {
        this.sendDebugLog("onTaskRunHeartbeat: missing run ID", { heartbeatRunId: runId });
        return;
      }

      if (runId !== this.runFriendlyId) {
        this.sendDebugLog("onTaskRunHeartbeat: mismatched run ID", {
          heartbeatRunId: runId,
          expectedRunId: this.runFriendlyId,
        });
        return;
      }

      // A message that arrives while a heartbeat is in flight is dropped: the one in flight
      // carries the same report, and the task process sends another within its interval.
      const [error] = await tryCatch(
        this.heartbeatOnce({ trigger: "heartbeat", snapshotId: this.snapshotManager?.snapshotId })
      );

      if (error) {
        this.sendDebugLog("onTaskRunHeartbeat: failed", { error: error.message });
      }
    });

    taskRunProcess.onSendDebugLog.attach(async (debugLog) => {
      this.sendRuntimeDebugLog(debugLog.message, debugLog.properties);
    });

    taskRunProcess.onSetSuspendable.attach(async ({ suspendable }) => {
      this.suspendable = suspendable;
    });
  }

  /**
   * Returns true if no run has been started yet and we're prepared for the next run.
   */
  get canExecute(): boolean {
    if (this.taskRunProcessProvider.hasPersistentProcess) {
      return true;
    }

    // If we've ever had a run ID, this execution can't be reused
    if (this._runFriendlyId) {
      return false;
    }

    // We can execute if we have the task run environment ready
    return !!this.currentTaskRunEnv;
  }

  /**
   * Called by the RunController when it receives a websocket notification
   * or when the snapshot poller detects a change.
   *
   * This is the main entry point for snapshot changes, but processing is deferred to the snapshot manager.
   */
  private async enqueueSnapshotChangesAndWait(snapshots: RunExecutionData[]): Promise<void> {
    if (this.isShuttingDown) {
      this.sendDebugLog("enqueueSnapshotChangeAndWait: shutting down, skipping");
      return;
    }

    if (!this.snapshotManager) {
      this.sendDebugLog("enqueueSnapshotChangeAndWait: missing snapshot manager");
      return;
    }

    await this.snapshotManager.handleSnapshotChanges(snapshots);
  }

  private async processSnapshotChange(
    runData: RunExecutionData,
    deprecated: boolean
  ): Promise<void> {
    const { run, snapshot, completedWaitpoints } = runData;

    const snapshotMetadata = {
      incomingSnapshotId: snapshot.friendlyId,
      completedWaitpoints: completedWaitpoints.length,
    };

    if (this.ignoreSnapshotChanges) {
      this.sendDebugLog("processSnapshotChange: ignoring snapshot change", {
        incomingSnapshotId: snapshot.friendlyId,
        completedWaitpoints: completedWaitpoints.length,
        currentAttemptNumber: this.currentAttemptNumber,
        newAttemptNumber: run.attemptNumber,
      });
      return;
    }

    if (!this.snapshotManager) {
      this.sendDebugLog("handleSnapshotChange: missing snapshot manager", snapshotMetadata);
      return;
    }

    if (this.currentAttemptNumber && this.currentAttemptNumber !== run.attemptNumber) {
      this.sendDebugLog("error: attempt number mismatch", snapshotMetadata);
      // This is a rogue execution, a new one will already have been created elsewhere
      await this.exitTaskRunProcessWithoutFailingRun({
        flush: false,
        reason: "attempt number mismatch",
      });
      return;
    }

    // DO NOT REMOVE (very noisy, but helpful for debugging)
    // this.sendDebugLog(`processing snapshot change: ${snapshot.executionStatus}`, snapshotMetadata);

    // Reset the snapshot poll interval so we don't do unnecessary work
    this.snapshotPoller?.updateSnapshotId(snapshot.friendlyId);
    this.snapshotPoller?.resetCurrentInterval();

    if (deprecated) {
      this.sendDebugLog("run execution is deprecated", { incomingSnapshot: snapshot });

      await this.exitTaskRunProcessWithoutFailingRun({
        flush: false,
        reason: "deprecated execution",
      });
      return;
    }

    switch (snapshot.executionStatus) {
      case "PENDING_CANCEL": {
        this.sendDebugLog("run was cancelled", snapshotMetadata);

        // Set before awaiting the cancel: a process still importing a preload can't ack it until
        // the import ends, and executeRun must not send the run in the meantime.
        this.cancelRequested = true;
        const [error] = await tryCatch(this.cancel());

        if (error) {
          this.sendDebugLog("snapshot change: failed to cancel attempt", {
            ...snapshotMetadata,
            error: error.message,
          });
        }

        this.abortExecution();
        return;
      }
      case "QUEUED": {
        this.sendDebugLog("run was re-queued", snapshotMetadata);

        await this.exitTaskRunProcessWithoutFailingRun({ flush: true, reason: "re-queued" });
        return;
      }
      case "FINISHED": {
        this.sendDebugLog("run is finished", snapshotMetadata);

        // We are finishing the run in handleCompletionResult, so we don't need to do anything here
        if (this.isCompletingRun) {
          this.sendDebugLog("run is finished but we're completing it, skipping", snapshotMetadata);
          return;
        }

        await this.exitTaskRunProcessWithoutFailingRun({ flush: true, reason: "already-finished" });
        return;
      }
      case "QUEUED_EXECUTING":
      case "EXECUTING_WITH_WAITPOINTS": {
        this.sendDebugLog("run is executing with waitpoints", snapshotMetadata);

        // Wait for next status change - suspension is handled by the snapshot manager
        return;
      }
      case "SUSPENDED": {
        this.sendDebugLog("run was suspended", snapshotMetadata);

        // This will kill the process and fail the execution with a SuspendedProcessError
        // We don't flush because we already did before suspending
        await this.exitTaskRunProcessWithoutFailingRun({ flush: false, reason: "suspended" });
        return;
      }
      case "PENDING_EXECUTING": {
        this.sendDebugLog("run is pending execution", snapshotMetadata);

        if (completedWaitpoints.length === 0) {
          this.sendDebugLog("no waitpoints to complete, nothing to do", snapshotMetadata);
          return;
        }

        const [error] = await tryCatch(this.restore());

        if (error) {
          this.sendDebugLog("failed to restore execution", {
            ...snapshotMetadata,
            error: error.message,
          });

          this.abortExecution();
          return;
        }

        return;
      }
      case "EXECUTING": {
        if (completedWaitpoints.length === 0) {
          this.sendDebugLog("run is executing without completed waitpoints", snapshotMetadata);
          return;
        }

        this.sendDebugLog("run is executing with completed waitpoints", snapshotMetadata);

        if (!this.taskRunProcess) {
          this.sendDebugLog("no task run process, ignoring completed waitpoints", snapshotMetadata);

          this.abortExecution();
          return;
        }

        await this.refreshBeforeResume();
        if (!(await this.ensureRunTokenBeforeResume())) {
          this.sendDebugLog("Cannot resume: no usable run token installed");
          this.abortExecution();
          return;
        }
        for (const waitpoint of completedWaitpoints) {
          this.taskRunProcess.waitpointCompleted(waitpoint);
        }

        return;
      }
      case "RUN_CREATED":
      case "DELAYED": {
        this.sendDebugLog(
          "aborting execution: invalid status change: RUN_CREATED or DELAYED",
          snapshotMetadata
        );

        this.abortExecution();
        return;
      }
      default: {
        assertExhaustive(snapshot.executionStatus);
      }
    }
  }

  private async startAttempt({
    isWarmStart,
  }: {
    isWarmStart?: boolean;
  }): Promise<WorkloadRunAttemptStartResponseBody & { metrics: TaskRunExecutionMetrics }> {
    if (!this.runFriendlyId || !this.snapshotManager) {
      throw new Error("Cannot start attempt: missing run or snapshot manager");
    }

    // Reset this for the new attempt
    this.isCompletingRun = false;

    this.sendDebugLog("starting attempt", { isWarmStart: String(isWarmStart) });

    const attemptStartedAt = Date.now();

    // Check for abort before each major async operation
    if (this.executionAbortController.signal.aborted) {
      throw new ExecutionAbortError("Execution aborted before start");
    }

    const start = await this.httpClient.startRunAttempt(
      this.runFriendlyId,
      this.snapshotManager.snapshotId,
      {
        isWarmStart,
        supportsRunTokenRefresh: true,
        supportsTelemetryTokenRefresh: true,
        supportsUsageJwtRefresh: true,
        supportsRootKeyFreeExecution: true,
      }
    );

    if (!start.success && start.shouldRetry === false) this.requiresRunnerExit = true;

    if (this.executionAbortController.signal.aborted) {
      throw new ExecutionAbortError("Execution aborted after start");
    }

    if (!start.success) {
      throw new Error(`Start API call failed: ${start.error}`);
    }

    // A snapshot was just created, so update the snapshot ID
    this.snapshotManager.updateSnapshot(
      start.data.snapshot.friendlyId,
      start.data.snapshot.executionStatus
    );

    // The token the task process sends with its telemetry, in the one variable its exporters
    // read: the attempt's telemetry token, or else the environment's long-lived token.
    const envVars =
      this.workerManifest.telemetry?.tokenInOtlpHeaders === false
        ? withoutTelemetryTokenHeader(start.data.envVars)
        : withTelemetryTokenVariable(start.data.envVars);

    // Also set or update the attempt number - we do this to detect illegal attempt number changes, e.g. from stalled runners coming back online
    const attemptNumber = start.data.run.attemptNumber;
    this.requiresRunToken = start.data.requiresRunToken === true;
    if (attemptNumber && attemptNumber > 0) {
      this.currentAttemptNumber = attemptNumber;
      // Replaced per attempt, so late refreshes for an earlier attempt can't reach this one.
      this.usageJwt = new UsageJwtRefresher({
        runId: this.runFriendlyId,
        attemptNumber,
        usageOptions: {
          jwt: start.data.envVars.TRIGGER_JWT,
          url: start.data.envVars.USAGE_EVENT_URL,
          heartbeatIntervalMs: Number.parseInt(
            start.data.envVars.USAGE_HEARTBEAT_INTERVAL_MS ?? "",
            10
          ),
        },
        install: (update) => this.taskRunProcess?.installUsageJwt(update) ?? Promise.resolve(false),
      });
      if (this.usageJwt.fallbackReason) {
        this.sendDebugLog("billing JWT fallback", { reason: this.usageJwt.fallbackReason });
      }
      this.runToken = new RunTokenRefresher({
        runId: this.runFriendlyId,
        attemptNumber,
        initialToken: start.data.envVars.TRIGGER_RUN_TOKEN,
        install: (update) => this.installRunToken(update),
      });
      this.telemetryToken = new RunTokenRefresher({
        runId: this.runFriendlyId,
        attemptNumber,
        initialToken: envVars.TRIGGER_TELEMETRY_TOKEN,
        install: (update) => this.installTelemetryToken(update),
      });
    } else {
      this.sendDebugLog("error: invalid attempt number returned from start attempt", {
        attemptNumber: String(attemptNumber),
      });
    }

    const metrics = measureExecutionMetrics({
      attemptCreatedAt: attemptStartedAt,
      dequeuedAt: this.dequeuedAt?.getTime(),
      podScheduledAt: this.podScheduledAt?.getTime(),
      supervisorWait: this.supervisorWait && {
        startedAt: this.supervisorWait.startedAt.getTime(),
        durationMs: this.supervisorWait.durationMs,
      },
    });

    this.sendDebugLog("started attempt", {
      attemptNumber: start.data.run.attemptNumber,
      taskId: start.data.execution.task.id,
      envVarCount: Object.keys(start.data.envVars).length,
    });

    this.currentTaskRunEnv = forkEnvFromRunEnv(envVars);
    this.attemptEnv?.zero();
    this.attemptEnv = SecretEnv.takeFrom(envVars);
    // Placing the telemetry token can copy the variables, and the response's own are not kept.
    if (start.data.envVars !== envVars) SecretEnv.takeFrom(start.data.envVars).zero();
    // A new attempt supersedes the last one's preload, even if this attempt never gets a process.
    this.preload?.env.zero();
    this.preload = undefined;

    return { ...start.data, metrics };
  }

  /**
   * Executes the run. This will return when the execution is complete and we should warm start.
   * When this returns, the child process will have been cleaned up.
   */
  public async execute(runOpts: RunExecutionRunOptions): Promise<void> {
    if (this.isShuttingDown) {
      throw new Error("execute called after execution shut down");
    }

    // Setup initial state
    this.runFriendlyId = runOpts.runFriendlyId;

    // Create snapshot manager
    this.snapshotManager = new SnapshotManager({
      runFriendlyId: runOpts.runFriendlyId,
      runnerId: this.env.TRIGGER_RUNNER_ID,
      initialSnapshotId: runOpts.snapshotFriendlyId,
      // We're just guessing here, but "PENDING_EXECUTING" is probably fine
      initialStatus: "PENDING_EXECUTING",
      logger: this.logger,
      metadataClient: this.metadataClient,
      onSnapshotChange: this.processSnapshotChange.bind(this),
      onSuspendable: this.handleSuspendable.bind(this),
    });

    this.dequeuedAt = runOpts.dequeuedAt;
    this.podScheduledAt = runOpts.podScheduledAt;
    this.supervisorWait = runOpts.supervisorWait;

    // Create and start services
    this.snapshotPoller = new RunExecutionSnapshotPoller({
      runFriendlyId: this.runFriendlyId,
      snapshotFriendlyId: this.snapshotManager.snapshotId,
      logger: this.logger,
      snapshotPollIntervalSeconds: this.env.TRIGGER_SNAPSHOT_POLL_INTERVAL_SECONDS,
      onPoll: this.fetchAndProcessSnapshotChanges.bind(this),
    }).start();

    this.notifier = new RunNotifier({
      runFriendlyId: this.runFriendlyId,
      supervisorSocket: this.supervisorSocket,
      onNotify: this.fetchAndProcessSnapshotChanges.bind(this),
      logger: this.logger,
    }).start();

    const [startError, start] = await tryCatch(
      this.startAttempt({ isWarmStart: runOpts.isWarmStart })
    );

    if (startError) {
      this.sendDebugLog("failed to start attempt", { error: startError.message });

      this.shutdownExecution("failed to start attempt");
      return;
    }

    const [executeError] = await tryCatch(
      this.executeRunWrapper({ ...start, isWarmStart: runOpts.isWarmStart })
    );

    if (executeError) {
      this.sendDebugLog("failed to execute run", { error: executeError.message });

      this.shutdownExecution("failed to execute run");
      return;
    }

    // This is here for safety, but it
    this.shutdownExecution("execute call finished");
  }

  private async executeRunWrapper({
    run,
    snapshot,
    envVars,
    execution,
    metrics,
    isWarmStart,
    isImmediateRetry,
  }: WorkloadRunAttemptStartResponseBody & {
    metrics: TaskRunExecutionMetrics;
    isWarmStart?: boolean;
    isImmediateRetry?: boolean;
  }) {
    const [executeError] = await tryCatch(
      this.executeRun({
        run,
        snapshot,
        envVars,
        execution,
        metrics,
        isWarmStart,
        isImmediateRetry,
      })
    );

    if (!executeError || this.requiresRunnerExit) {
      return;
    }

    if (executeError instanceof SuspendedProcessError) {
      this.sendDebugLog("execution was suspended", {
        run: run.friendlyId,
        snapshot: snapshot.friendlyId,
        error: executeError.message,
      });

      return;
    }

    if (executeError instanceof ExecutionAbortError) {
      this.sendDebugLog("execution was aborted", {
        run: run.friendlyId,
        snapshot: snapshot.friendlyId,
        error: executeError.message,
      });

      return;
    }

    this.sendDebugLog("error while executing attempt", {
      error: executeError.message,
      runId: run.friendlyId,
      snapshotId: snapshot.friendlyId,
    });

    const completion = {
      id: execution.run.id,
      ok: false,
      retry: undefined,
      error: TaskRunProcess.parseExecuteError(executeError),
    } satisfies TaskRunFailedExecutionResult;

    const [completeError] = await tryCatch(this.complete({ completion }));

    if (completeError) {
      this.sendDebugLog("failed to complete run", { error: completeError.message });
    }
  }

  private async executeRun({
    run,
    snapshot,
    execution,
    metrics,
    isWarmStart,
    isImmediateRetry,
  }: WorkloadRunAttemptStartResponseBody & {
    metrics: TaskRunExecutionMetrics;
    isWarmStart?: boolean;
    isImmediateRetry?: boolean;
  }) {
    if (!this.currentTaskRunEnv || !this.attemptEnv) {
      throw new Error("Cannot execute run: missing attempt env");
    }

    if (isImmediateRetry) {
      await this.taskRunProcessProvider.handleImmediateRetry();
    }

    const taskRunEnv = this.currentTaskRunEnv;

    if (this.requiresRunToken && this.taskRunProcess?.hasReceivedRootKey) {
      await this.taskRunProcess.kill("SIGKILL");
      this.taskRunProcess = undefined;
    }
    if (
      this.taskRunProcess &&
      !(await this.taskRunProcessProvider.awaitPreload(this.taskRunProcess))
    ) {
      this.taskRunProcess = undefined;
    }
    // A kept-alive process can exit while idle, and an exited one never answers EXECUTE.
    if (!this.taskRunProcess || !this.taskRunProcess.isHealthy) {
      this.sendDebugLog("getting new task run process", { runId: execution.run.id });
      this.taskRunProcess = await this.taskRunProcessProvider.getProcess({
        taskRunEnv: { ...taskRunEnv, TRIGGER_PROJECT_REF: execution.project.ref },
        isWarmStart,
        requiresRunToken: this.requiresRunToken,
      });
    } else {
      this.sendDebugLog("using prepared task run process", { runId: execution.run.id });
    }

    // A cancel or requeue can land while we waited for a preload or a process; the abort handler
    // below isn't attached yet, so never send EXECUTE for a run this execution gave up.
    if (this.cancelRequested || this.exitRequested || this.isShuttingDown) {
      await this.taskRunProcessProvider.handleProcessAbort(this.taskRunProcess);
      if (this.cancelRequested) {
        throw new CancelledProcessError();
      }
      throw new ExecutionAbortError("execution shut down before the run was sent");
    }

    this.attachTaskRunProcessHandlers(this.taskRunProcess);

    this.sendDebugLog("executing task run process", { runId: execution.run.id });

    const abortHandler = async () => {
      this.sendDebugLog("execution aborted during task run, cleaning up process", {
        runId: execution.run.id,
      });

      if (this.taskRunProcess) {
        await this.taskRunProcessProvider.handleProcessAbort(this.taskRunProcess);
      }
    };

    // Set up an abort handler that will cleanup the task run process
    this.executionAbortController.signal.addEventListener("abort", abortHandler);

    const env = this.attemptEnv.toRecord();
    this.attemptEnv.zero();

    if (this.taskRunProcessProvider.preloadEnabled) {
      const preloadEnv = preloadEnvFromAttemptEnv(env, execution);
      if (preloadEnv) {
        this.preload = { taskId: execution.task.id, env: SecretEnv.takeFrom(preloadEnv) };
      } else {
        this.sendDebugLog("preload turned off by the environment");
      }
    }

    if (
      this.requiresRunToken &&
      (Object.hasOwn(env, "TRIGGER_SECRET_KEY") ||
        !hasUsableRunToken(env.TRIGGER_RUN_TOKEN, execution.run.id, execution.attempt.number))
    ) {
      throw new Error("Cannot start execution: required run token is missing or invalid");
    }

    const completion = await this.taskRunProcess.execute(
      {
        payload: {
          execution,
          traceContext: execution.run.traceContext ?? {},
          metrics,
        },
        messageId: run.friendlyId,
        env,
        requiresRunToken: this.requiresRunToken,
      },
      isWarmStart
    );

    this.executionAbortController.signal.removeEventListener("abort", abortHandler);

    // If we get here, the task completed normally
    this.sendDebugLog("completed run attempt", { attemptSuccess: completion.ok });

    // Return the process to the provider - this handles all cleanup logic
    const [returnError] = await tryCatch(
      this.taskRunProcessProvider.returnProcess(this.taskRunProcess)
    );

    if (returnError) {
      this.sendDebugLog("failed to return task run process, submitting completion anyway", {
        error: returnError.message,
      });
    }

    const [completionError] = await tryCatch(this.complete({ completion }));

    if (completionError) {
      this.sendDebugLog("failed to complete run", { error: completionError.message });
    }
  }

  private async complete({ completion }: { completion: TaskRunExecutionResult }): Promise<void> {
    if (!this.runFriendlyId || !this.snapshotManager) {
      throw new Error("cannot complete run: missing run or snapshot manager");
    }

    this.isCompletingRun = true;

    const completionResult = await this.httpClient.completeRunAttempt(
      this.runFriendlyId,
      this.snapshotManager.snapshotId,
      { completion, attemptNumber: this.currentAttemptNumber }
    );

    if (!completionResult.success) {
      throw new Error(`failed to submit completion: ${completionResult.error}`);
    }

    await this.handleCompletionResult({
      completion,
      result: completionResult.data.result,
    });
  }

  private async handleCompletionResult({
    completion,
    result,
  }: {
    completion: TaskRunExecutionResult;
    result: CompleteRunAttemptResult;
  }) {
    this.sendDebugLog(`completion result: ${result.attemptStatus}`, {
      attemptSuccess: completion.ok,
      attemptStatus: result.attemptStatus,
      snapshotId: result.snapshot.friendlyId,
      runId: result.run.friendlyId,
    });

    const snapshotStatus = snapshotStatusForAttemptStatus(result.attemptStatus);

    // Update our snapshot ID to match the completion result to ensure any subsequent API calls use the correct snapshot
    this.updateSnapshotAfterCompletion(result.snapshot.friendlyId, snapshotStatus);

    const { attemptStatus } = result;

    switch (attemptStatus) {
      case "RUN_FINISHED":
      case "RUN_PENDING_CANCEL":
      case "RETRY_QUEUED": {
        return;
      }
      case "RETRY_IMMEDIATELY": {
        if (attemptStatus !== "RETRY_IMMEDIATELY") {
          return;
        }

        if (completion.ok) {
          throw new Error("Should retry but completion OK.");
        }

        if (!completion.retry) {
          throw new Error("Should retry but missing retry params.");
        }

        await this.retryImmediately({ retryOpts: completion.retry });
        return;
      }
      default: {
        assertExhaustive(attemptStatus);
      }
    }
  }

  private updateSnapshotAfterCompletion(snapshotId: string, status: TaskRunExecutionStatus) {
    this.snapshotManager?.updateSnapshot(snapshotId, status);
    this.snapshotPoller?.updateSnapshotId(snapshotId);
  }

  private async retryImmediately({ retryOpts }: { retryOpts: TaskRunExecutionRetry }) {
    this.sendDebugLog("retrying run immediately", {
      timestamp: retryOpts.timestamp,
      delay: retryOpts.delay,
    });

    const delay = retryOpts.timestamp - Date.now();

    if (delay > 0) {
      // Wait for retry delay to pass
      await sleep(delay);
    }

    // Start and execute next attempt
    const [startError, start] = await tryCatch(
      this.enableIgnoreSnapshotChanges(() => this.startAttempt({ isWarmStart: true }))
    );

    if (startError) {
      this.sendDebugLog("failed to start attempt for retry", { error: startError.message });

      this.shutdownExecution("retryImmediately: failed to start attempt");
      return;
    }

    const [executeError] = await tryCatch(
      this.executeRunWrapper({ ...start, isWarmStart: true, isImmediateRetry: true })
    );

    if (executeError) {
      this.sendDebugLog("failed to execute run for retry", { error: executeError.message });

      this.shutdownExecution("retryImmediately: failed to execute run");
      return;
    }
  }

  private async enableIgnoreSnapshotChanges<T>(fn: () => Promise<T>): Promise<T> {
    this.ignoreSnapshotChanges = true;
    try {
      return await fn();
    } finally {
      this.ignoreSnapshotChanges = false;
    }
  }

  /**
   * Restores a suspended execution from PENDING_EXECUTING
   */
  private async restore(): Promise<void> {
    this.sendDebugLog("restoring execution");

    if (!this.runFriendlyId || !this.snapshotManager) {
      throw new Error("Cannot restore: missing run or snapshot manager");
    }

    const continuedFromSnapshotId = this.snapshotManager.snapshotId;

    // Short delay to give websocket time to reconnect
    await sleep(100);

    // Process any env overrides
    await this.processEnvOverrides("restore");

    // Install a fresh token before continuing, which releases waitpoints to the task. On failure
    // the run continues and later heartbeats retry. No billing report here: the restored runner
    // does not own the suspended snapshot yet, and continue assigns it a new EXECUTING snapshot.
    // The telemetry token is always reported after a restore: the server decides whether it is
    // due, so a restored clock that is still catching up can't hold an expired token back.
    if (this.runToken?.isDue || this.telemetryToken?.hasToken) {
      await this.reportTokensBeforeContinue(this.snapshotManager.snapshotId);
    }

    let continuationResult = await this.httpClient.continueRunExecution(
      this.runFriendlyId,
      this.snapshotManager.snapshotId
    );

    if (!continuationResult.success) {
      // Check if we need to refresh metadata due to connection error
      if (continuationResult.isConnectionError) {
        this.sendDebugLog("restore: connection error detected, refreshing metadata");
        await this.processEnvOverrides("restore connection error");

        // Retry the continuation after refreshing metadata
        const retryResult = await this.httpClient.continueRunExecution(
          this.runFriendlyId,
          this.snapshotManager.snapshotId
        );

        if (!retryResult.success) {
          throw new Error(retryResult.error);
        }

        continuationResult = retryResult;
      } else {
        throw new Error(continuationResult.error);
      }
    }

    // Track restore count
    this.restoreCount++;

    // Continuing created the EXECUTING snapshot that carries the completed waitpoints. Take it in
    // now instead of leaving it to the next poll, which can be seconds away, or to a notification
    // a restored runner may not be subscribed to yet. Not awaited: we are inside the snapshot
    // queue, which processes it once this change is done.
    const { executionData } = continuationResult.data;

    if (executionData) {
      this.enqueueSnapshotChangesAndWait([executionData]).catch((error) => {
        this.sendDebugLog("restore: failed to process the continued snapshot", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return;
    }

    // An older platform doesn't return it, so fetch it.
    this.fetchContinuedSnapshot(continuedFromSnapshotId).catch(() => {});
  }

  /**
   * Fetches snapshot changes until the snapshot manager moves past the snapshot the run was
   * continued from. snapshots/since can be served from a read replica that doesn't have the
   * snapshot continue created yet, and then returns an empty list. After the last try the poll or
   * a notification takes over, as for any other snapshot change.
   */
  private async fetchContinuedSnapshot(continuedFromSnapshotId: string) {
    for (const delayMs of CONTINUED_SNAPSHOT_FETCH_DELAYS_MS) {
      await sleep(delayMs);

      if (this.isShuttingDown || this.currentSnapshotFriendlyId !== continuedFromSnapshotId) {
        return;
      }

      await this.fetchAndProcessSnapshotChanges("continue");
    }
  }

  /**
   * Reports the runner's tokens for the restored snapshot and installs what comes back. A
   * heartbeat the task process asked for can already be in flight for that snapshot, and the
   * platform answers only one of the two with a replacement telemetry token, so that one is
   * waited for first: see `heartbeatBeforeContinue`.
   */
  private async reportTokensBeforeContinue(snapshotId: string) {
    const telemetryToken = this.telemetryToken;
    const replacementsAtRestore = telemetryToken?.replacements;
    const inFlight = this.heartbeatOnce.inFlight();

    const outcome = await heartbeatBeforeContinue({
      // A heartbeat that names an earlier snapshot was sent before the run was suspended.
      inFlight: inFlight?.label.snapshotId === snapshotId ? inFlight.finished : undefined,
      stillNeeded: () =>
        Boolean(this.runToken?.isDue) ||
        (telemetryToken?.hasToken === true &&
          telemetryToken.replacements === replacementsAtRestore),
      send: () => this.heartbeatOnce({ trigger: "restore", snapshotId }),
      // Its own request, not a share of the one in flight: that one may not be answered.
      sendAlongside: async () => {
        await this.performHeartbeat("restore", { reportUsageJwt: false });
      },
    });

    if (outcome.waited !== "nothing_in_flight" || telemetryToken?.isExpired) {
      this.sendDebugLog("restore: tokens reported before continuing", {
        waitedForHeartbeatInFlight: outcome.waited,
        sentOwnReport: outcome.sent,
        telemetryTokenExpired: telemetryToken?.isExpired ?? false,
      });
    }
  }

  private async exitTaskRunProcessWithoutFailingRun({
    flush,
    reason,
  }: {
    flush: boolean;
    reason: string;
  }) {
    // Set before awaiting the flush: shutdownExecution only runs after it, and executeRun must not
    // send the run to a fresh process in the meantime.
    this.exitRequested = true;
    await this.taskRunProcessProvider.suspendProcess(flush, this.taskRunProcess);

    // No services should be left running after this line - let's make sure of it
    this.shutdownExecution(`exitTaskRunProcessWithoutFailingRun: ${reason}`);
  }

  /**
   * Called by the RunController when it replaces its socket after a restore under a different
   * supervisor, so run notifications are received on the new socket.
   */
  public updateSupervisorSocket(supervisorSocket: SupervisorSocket) {
    this.supervisorSocket = supervisorSocket;
    this.notifier?.updateSocket(supervisorSocket);
  }

  /**
   * Processes env overrides from the metadata service. Generally called when we're resuming from a suspended state.
   */
  public async processEnvOverrides(
    reason?: string,
    shouldPollForSnapshotChanges?: boolean
  ): Promise<{
    overrides: Metadata;
    runnerIdChanged?: boolean;
    supervisorChanged?: boolean;
  } | null> {
    if (!this.metadataClient) {
      return null;
    }

    const previousRunnerId = this.env.TRIGGER_RUNNER_ID;
    const previousSupervisorUrl = this.env.TRIGGER_SUPERVISOR_API_URL;

    const [error, overrides] = await this.metadataClient.getEnvOverrides();

    if (error) {
      this.sendDebugLog("[override] failed to fetch", {
        reason,
        error: error.message,
      });
      return null;
    }

    if (overrides.TRIGGER_RUN_ID && overrides.TRIGGER_RUN_ID !== this.runFriendlyId) {
      this.sendDebugLog("[override] run ID mismatch, ignoring overrides", {
        reason,
        currentRunId: this.runFriendlyId,
        incomingRunId: overrides.TRIGGER_RUN_ID,
      });
      return null;
    }

    this.sendDebugLog(`[override] processing: ${reason}`, {
      overrideKeys: Object.keys(overrides),
      currentEnv: this.env.rawForLogging,
    });

    // Override the env with the new values
    this.env.override(overrides);

    // Check if runner ID changed
    const newRunnerId = this.env.TRIGGER_RUNNER_ID;
    const runnerIdChanged = previousRunnerId !== newRunnerId;

    // Check if supervisor URL changed
    const newSupervisorUrl = this.env.TRIGGER_SUPERVISOR_API_URL;
    const supervisorChanged = previousSupervisorUrl !== newSupervisorUrl;

    // Update services with new values
    if (overrides.TRIGGER_SNAPSHOT_POLL_INTERVAL_SECONDS) {
      this.snapshotPoller?.updateInterval(this.env.TRIGGER_SNAPSHOT_POLL_INTERVAL_SECONDS * 1000);
    }
    if (
      overrides.TRIGGER_SUPERVISOR_API_PROTOCOL ||
      overrides.TRIGGER_SUPERVISOR_API_DOMAIN ||
      overrides.TRIGGER_SUPERVISOR_API_PORT
    ) {
      this.httpClient.updateApiUrl(this.env.TRIGGER_SUPERVISOR_API_URL);
    }
    if (overrides.TRIGGER_RUNNER_ID) {
      this.httpClient.updateRunnerId(this.env.TRIGGER_RUNNER_ID);
    }

    // Poll for snapshot changes immediately
    if (shouldPollForSnapshotChanges) {
      this.sendDebugLog("[override] polling for snapshot changes", { reason });
      this.fetchAndProcessSnapshotChanges("restore").catch(() => {});
    }

    return {
      overrides,
      runnerIdChanged,
      supervisorChanged,
    };
  }

  private async onHeartbeat() {
    if (!this.runFriendlyId) {
      this.sendDebugLog("heartbeat: missing run ID");
      return;
    }

    if (!this.snapshotManager) {
      this.sendDebugLog("heartbeat: missing snapshot manager");
      return;
    }

    this.sendDebugLog("heartbeat");

    const response = await this.sendHeartbeat("heartbeat");

    if (!response.success) {
      this.sendDebugLog("heartbeat: failed", { error: response.error });

      // Check if we need to refresh metadata due to connection error
      if (response.isConnectionError) {
        this.sendDebugLog("heartbeat: connection error detected, refreshing metadata");
        await this.processEnvOverrides("heartbeat connection error");
      }
    }

    this.lastHeartbeat = new Date();
  }

  private async ensureRunTokenBeforeResume() {
    if (!this.requiresRunToken || (this.runToken?.hasUsableToken && !this.runToken.isDue))
      return true;
    for (const delayMs of CREDENTIAL_RESUME_RETRY_DELAYS_MS) {
      if (delayMs) await sleep(delayMs);
      await this.sendHeartbeat("restore");
      if (this.runToken?.hasUsableToken && !this.runToken.isDue) return true;
    }
    return this.runToken?.hasUsableToken === true;
  }

  private async refreshBeforeResume() {
    if (!this.usageJwt?.isDue) return;
    for (const delayMs of CREDENTIAL_RESUME_RETRY_DELAYS_MS) {
      if (delayMs) await sleep(delayMs);
      await this.sendHeartbeat("restore");
      if (!this.usageJwt.isDue) return;
    }
    // Rejected usage is retained and sent once a later heartbeat installs a credential, so a
    // billing outage must not fail the customer's run.
    this.sendDebugLog("resuming with a due billing JWT; heartbeats will keep retrying the refresh");
  }

  private sendHeartbeat(trigger: RunTokenRefreshTrigger, opts?: { reportUsageJwt?: boolean }) {
    if (this.heartbeatInFlight) return this.heartbeatInFlight;
    this.heartbeatInFlight = this.performHeartbeat(trigger, opts).finally(() => {
      this.heartbeatInFlight = undefined;
    });
    return this.heartbeatInFlight;
  }

  private async performHeartbeat(
    trigger: RunTokenRefreshTrigger,
    { reportUsageJwt = true }: { reportUsageJwt?: boolean } = {}
  ) {
    const runId = this.runFriendlyId;
    const snapshotId = this.snapshotManager?.snapshotId;
    if (!runId || !snapshotId) {
      return { success: false as const, error: "missing run or snapshot" };
    }

    const runToken = this.runToken;
    const telemetryToken = this.telemetryToken;
    const report = runToken?.report(trigger);
    // In `telemetryToken` for a telemetry token, in `environmentToken` for an environment's.
    const telemetryReports = telemetryTokenReportFields(telemetryToken, trigger);
    const telemetryReport = telemetryReports.telemetryToken ?? telemetryReports.environmentToken;
    const usageJwt = this.usageJwt;
    const usageReport = reportUsageJwt ? usageJwt?.report() : undefined;
    const response = await this.httpClient.heartbeatRun(runId, snapshotId, {
      runToken: report,
      ...telemetryReports,
      usageJwt: usageReport,
    });

    if (usageReport && usageJwt) {
      const installed =
        response.success && response.data.usageJwt
          ? await usageJwt.installReplacement(response.data.usageJwt)
          : false;
      if (!installed) {
        this.sendDebugLog("billing JWT refresh/install failed; will retry on next heartbeat", {
          trigger,
        });
        console.error("Billing JWT refresh/install failed; usage rejections retained for retry");
      }
    }

    if (response.success && runToken) {
      const outcome = await runToken.handleHeartbeatResponse(report, response.data.runToken);
      if (outcome) {
        this.sendDebugLog("run token refresh", { trigger, ...outcome });
      }
    }

    if (response.success && telemetryToken) {
      const outcome = await telemetryToken.handleHeartbeatResponse(
        telemetryReport,
        response.data.telemetryToken
      );
      if (outcome) {
        this.sendDebugLog("telemetry token refresh", { trigger, ...outcome });
      }
    }

    return response;
  }

  private installTelemetryToken(update: RunTokenUpdate) {
    if (!this.taskRunProcess) {
      return Promise.resolve({ result: "failure" as const, reason: "no_child" as const });
    }
    return this.taskRunProcess.installTelemetryToken(update);
  }

  private installRunToken(update: RunTokenUpdate) {
    if (!this.taskRunProcess) {
      return Promise.resolve({ result: "failure" as const, reason: "no_child" as const });
    }
    return this.taskRunProcess.installRunToken(update);
  }

  private sendDebugLog(
    message: string,
    properties?: SendDebugLogOptions["properties"],
    runIdOverride?: string
  ) {
    this.logger.sendDebugLog({
      runId: runIdOverride ?? this.runFriendlyId,
      message: `[execution] ${message}`,
      properties: {
        ...properties,
        runId: this.runFriendlyId,
        snapshotId: this.currentSnapshotFriendlyId,
        executionId: this.id,
        executionRestoreCount: this.restoreCount,
        lastHeartbeat: this.lastHeartbeat?.toISOString(),
      },
    });
  }

  private sendRuntimeDebugLog(
    message: string,
    properties?: SendDebugLogOptions["properties"],
    runIdOverride?: string
  ) {
    this.logger.sendDebugLog({
      runId: runIdOverride ?? this.runFriendlyId,
      message: `[runtime] ${message}`,
      print: false,
      properties: {
        ...properties,
        runId: this.runFriendlyId,
        snapshotId: this.currentSnapshotFriendlyId,
        executionId: this.id,
        executionRestoreCount: this.restoreCount,
        lastHeartbeat: this.lastHeartbeat?.toISOString(),
      },
    });
  }

  private set suspendable(suspendable: boolean) {
    this.snapshotManager?.setSuspendable(suspendable).catch((error) => {
      this.sendDebugLog("failed to set suspendable", { error: error.message });
    });
  }

  // Ensure we can only set this once
  private set runFriendlyId(id: string) {
    if (this._runFriendlyId) {
      throw new Error("Run ID already set");
    }

    this._runFriendlyId = id;
  }

  public get runFriendlyId(): string | undefined {
    return this._runFriendlyId;
  }

  public get currentSnapshotFriendlyId(): string | undefined {
    return this.snapshotManager?.snapshotId;
  }

  public get taskRunEnv(): Record<string, string> | undefined {
    return this.currentTaskRunEnv;
  }

  public get metrics() {
    return {
      execution: {
        restoreCount: this.restoreCount,
        lastHeartbeat: this.lastHeartbeat,
      },
      poller: this.snapshotPoller?.metrics,
      notifier: this.notifier?.metrics,
    };
  }

  get isAborted() {
    return this.executionAbortController.signal.aborted;
  }

  private abortExecution() {
    if (this.isAborted) {
      this.sendDebugLog("execution already aborted");
      return;
    }

    this.executionAbortController.abort();
    this.shutdownExecution("abortExecution");
  }

  private shutdownExecution(reason: string) {
    if (this.isShuttingDown) {
      this.sendDebugLog(`[shutdown] ${reason} (already shutting down)`, {
        firstShutdownReason: this.shutdownReason,
      });
      return;
    }

    this.sendDebugLog(`[shutdown] ${reason}`);

    this.isShuttingDown = true;
    this.shutdownReason = reason;

    this.snapshotPoller?.stop();
    this.snapshotManager?.stop();
    this.notifier?.stop();
    this.attemptEnv?.zero();

    this.taskRunProcess?.unsafeDetachEvtHandlers();
  }

  private async handleSuspendable(suspendableSnapshot: SnapshotState) {
    this.sendDebugLog("handleSuspendable", { suspendableSnapshot });

    if (!this.snapshotManager) {
      this.sendDebugLog("handleSuspendable: missing snapshot manager", { suspendableSnapshot });
      return;
    }

    // Ensure this is the current snapshot
    if (suspendableSnapshot.id !== this.currentSnapshotFriendlyId) {
      this.sendDebugLog("snapshot changed before cleanup, abort", {
        suspendableSnapshot,
        currentSnapshotId: this.currentSnapshotFriendlyId,
      });
      this.abortExecution();
      return;
    }

    // First cleanup the task run process
    const [error] = await tryCatch(this.taskRunProcess?.cleanup(false));

    if (error) {
      this.sendDebugLog("failed to cleanup task run process, carrying on", {
        suspendableSnapshot,
        error: error.message,
      });
    }

    // Double check snapshot hasn't changed after cleanup
    if (suspendableSnapshot.id !== this.currentSnapshotFriendlyId) {
      this.sendDebugLog("snapshot changed after cleanup, abort", {
        suspendableSnapshot,
        currentSnapshotId: this.currentSnapshotFriendlyId,
      });
      this.abortExecution();
      return;
    }

    if (!this.runFriendlyId) {
      this.sendDebugLog("missing run ID for suspension, abort", { suspendableSnapshot });
      this.abortExecution();
      return;
    }

    this.attemptEnv?.zero();

    // Call the suspend API with the current snapshot ID
    const suspendResult = await this.httpClient.suspendRun(
      this.runFriendlyId,
      suspendableSnapshot.id
    );

    if (!suspendResult.success) {
      this.sendDebugLog("suspension request failed, staying alive 🎶", {
        suspendableSnapshot,
        error: suspendResult.error,
      });

      // This is fine, we'll wait for the next status change
      return;
    }

    if (!suspendResult.data.ok) {
      this.sendDebugLog("suspension request returned error, staying alive 🎶", {
        suspendableSnapshot,
        error: suspendResult.data.error,
      });

      // This is fine, we'll wait for the next status change
      return;
    }

    this.sendDebugLog("suspending, any day now 🚬", { suspendableSnapshot });
  }

  /**
   * Fetches the latest execution data and enqueues snapshot changes. Used by both poller and notification handlers.
   * @param source string - where this call originated (e.g. 'poller', 'notification')
   */
  public async fetchAndProcessSnapshotChanges(source: string): Promise<void> {
    if (!this.runFriendlyId) {
      this.sendDebugLog(`fetchAndProcessSnapshotChanges: missing runFriendlyId`, { source });
      return;
    }

    // Use the last processed snapshot as the since parameter
    const sinceSnapshotId = this.currentSnapshotFriendlyId;

    if (!sinceSnapshotId) {
      this.sendDebugLog(`fetchAndProcessSnapshotChanges: missing sinceSnapshotId`, { source });
      return;
    }

    const response = await this.httpClient.getSnapshotsSince(this.runFriendlyId, sinceSnapshotId);

    if (!response.success) {
      this.sendDebugLog(`fetchAndProcessSnapshotChanges: failed to get snapshots since`, {
        source,
        error: response.error,
      });

      if (response.isConnectionError) {
        // Log this separately to make it more visible
        this.sendDebugLog(
          "fetchAndProcessSnapshotChanges: connection error detected, refreshing metadata"
        );
      }

      // Always trigger metadata refresh on snapshot fetch errors
      await this.processEnvOverrides("snapshots since error");
      return;
    }

    const { snapshots } = response.data;

    if (!snapshots.length) {
      return;
    }

    const [error] = await tryCatch(this.enqueueSnapshotChangesAndWait(snapshots));

    if (error) {
      this.sendDebugLog(
        `fetchAndProcessSnapshotChanges: failed to enqueue and process snapshot change`,
        {
          source,
          error: error.message,
        }
      );
      return;
    }
  }
}
