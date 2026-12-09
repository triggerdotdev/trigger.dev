import { tryCatch } from "@trigger.dev/core/utils";
import { TaskRunErrorCodes } from "@trigger.dev/core/v3";
import type {
  BuildManifest,
  CreateBackgroundWorkerRequestBody,
  DequeuedMessage,
  DevConfigResponseBody,
  WorkerManifest,
} from "@trigger.dev/core/v3";
import type { ResolvedConfig } from "@trigger.dev/core/v3/build";
import type {
  WorkerClientToServerEvents,
  WorkerServerToClientEvents,
} from "@trigger.dev/core/v3/workers";
import type { Metafile } from "esbuild";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as awaitTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import pLimit from "p-limit";
import type { Socket } from "socket.io-client";
import { io } from "socket.io-client";
import type { CliApiClient } from "../apiClient.js";
import { copySkillFolders } from "../build/bundleSkills.js";
import type { DevCommandOptions } from "../commands/dev.js";
import { DevRunController } from "../entryPoints/dev-run-controller.js";
import { cliLink, prettyError, prettyWarning } from "../utilities/cliOutput.js";
import { devBranchPathSegment } from "../utilities/devBranch.js";
import { eventBus } from "../utilities/eventBus.js";
import { resolveDevEnvVars } from "../utilities/localEnvVars.js";
import { DEV_ATTEMPT_START_CAPABILITIES, stripDevCredentials } from "./runToken.js";
import { logger } from "../utilities/logger.js";
import { resolveSourceFiles } from "../utilities/sourceFiles.js";
import { getTmpRoot } from "../utilities/tempDirectories.js";
import { BackgroundWorker } from "./backgroundWorker.js";
import { TaskRunProcessPool } from "./taskRunProcessPool.js";
import type { WorkerRuntime } from "./workerRuntime.js";
import { SchedulePlanLimitError } from "./errors.js";

const DEV_CREDENTIAL_REFRESH_MARGIN_MS = 2 * 60_000;
const DEV_CREDENTIAL_RETRY_DELAY_MS = 5_000;

export type DevWorkerCredential = {
  expiresAt: string;
  renew: () => ReturnType<CliApiClient["createDevWorkerSession"]>;
};

export type WorkerRuntimeOptions = {
  name: string | undefined;
  branch?: string;
  config: ResolvedConfig;
  args: DevCommandOptions;
  client: CliApiClient;
  dashboardUrl: string;
  credential?: DevWorkerCredential;
  onErr?: (error: Error) => void | Promise<void>;
};

export async function startWorkerRuntime(options: WorkerRuntimeOptions): Promise<WorkerRuntime> {
  const runtime = new DevSupervisor(options);
  await runtime.init();
  return runtime;
}

/**
 * The DevSupervisor is used when you run the `trigger.dev dev` command (with engine 2.0+)
 * It's responsible for:
 *   - Creating/registering BackgroundWorkers
 *   - Pulling runs from the queue
 *   - Delegating executing the runs to DevRunController
 *   - Receiving snapshot update pings (via socket)
 */
class DevSupervisor implements WorkerRuntime {
  private config?: DevConfigResponseBody;
  private taskApiKey?: string;
  private disconnectPresence: (() => void) | undefined;
  private lastManifest?: BuildManifest;
  private latestWorkerId?: string;
  private stopped = false;
  private credentialTimer?: ReturnType<typeof setTimeout>;

  /** Receive notifications when runs change state */
  private socket?: Socket<WorkerServerToClientEvents, WorkerClientToServerEvents>;
  private socketIsReconnecting = false;

  /** Workers are versions of the code */
  private workers: Map<string, BackgroundWorker> = new Map();

  /** Map of run friendly id to run controller. They process runs from start to finish.  */
  private runControllers: Map<string, DevRunController> = new Map();

  private socketConnections = new Set<string>();

  private runLimiter?: ReturnType<typeof pLimit>;
  private taskRunProcessPool?: TaskRunProcessPool;

  /** Detached watchdog process that cancels runs if the CLI is killed */
  private watchdogProcess?: ChildProcess;
  private activeRunsPath?: string;
  private watchdogPidPath?: string;

  constructor(public readonly options: WorkerRuntimeOptions) {}

  async init(): Promise<void> {
    logger.debug("[DevSupervisor] initialized worker runtime", {
      projectRef: this.options.config.project,
      branch: this.options.branch,
    });

    const { client, credential } = this.options;
    this.config = await this.#loadConfig(credential ? client.accessToken : undefined);
    if (!credential && this.config.useNamedKeyForTasks) {
      this.taskApiKey = client.accessToken;
    }

    logger.debug("[DevSupervisor] Got dev settings", { settings: this.config });

    this.options.client.dev.setEngineURL(this.config.engineUrl);

    const maxConcurrentRuns = Math.min(
      this.config.maxConcurrentRuns,
      this.options.args.maxConcurrentRuns ?? this.config.maxConcurrentRuns
    );

    logger.debug("[DevSupervisor] Using maxConcurrentRuns", { maxConcurrentRuns });

    this.runLimiter = pLimit(maxConcurrentRuns);

    // Initialize the task run process pool
    const { processEnv, envOverrides } = await this.#getEnvVars();

    const processKeepAlive =
      this.options.config.processKeepAlive ?? this.options.config.experimental_processKeepAlive;

    const enableProcessReuse =
      typeof processKeepAlive === "boolean"
        ? processKeepAlive
        : typeof processKeepAlive === "object"
          ? processKeepAlive.enabled
          : false;

    const maxPoolSize =
      typeof processKeepAlive === "object" ? (processKeepAlive.devMaxPoolSize ?? 25) : 25;

    const maxExecutionsPerProcess =
      typeof processKeepAlive === "object" ? (processKeepAlive.maxExecutionsPerProcess ?? 50) : 50;

    if (enableProcessReuse) {
      logger.debug("[DevSupervisor] Enabling process reuse", {
        enableProcessReuse,
        maxPoolSize,
        maxExecutionsPerProcess,
      });
    }

    this.taskRunProcessPool = new TaskRunProcessPool({
      // Project values are supplied fresh when each run obtains a process.
      env: { ...processEnv, ...envOverrides },
      cwd: this.options.config.workingDir,
      enableProcessReuse,
      maxPoolSize,
      maxExecutionsPerProcess,
    });

    this.socket = this.#createSocket();

    //start an SSE connection for presence
    this.disconnectPresence = this.#startPresenceConnection();

    // Handle SIGTERM/SIGINT to gracefully stop all run controllers
    process.on("SIGTERM", this.#handleSigterm);
    process.on("SIGINT", this.#handleSigterm);

    // Spawn detached watchdog to cancel runs if CLI is killed (e.g. pnpm SIGKILL)
    this.#spawnWatchdog();
    if (this.options.credential) {
      this.#scheduleCredentialRenewal(this.options.credential);
    }

    //start dequeuing
    await this.#dequeueRuns();
  }

  async #loadConfig(freshWorkerKey?: string) {
    const settings = await this.options.client.dev.config(freshWorkerKey);
    if (!settings.success) {
      throw new Error(
        `Failed to connect to ${this.options.client.apiURL}. Couldn't retrieve settings: ${settings.error}`
      );
    }
    if (!settings.data.projectRef) {
      throw new Error(
        "This Trigger.dev server cannot verify the dev project's API key. Upgrade the server or use the previous CLI version."
      );
    }
    if (settings.data.projectRef !== this.options.config.project) {
      throw new Error("The Development API key does not belong to the target project.");
    }
    return settings.data;
  }

  #handleSigterm = async () => {
    logger.debug("[DevSupervisor] Received SIGTERM/SIGINT, stopping all run controllers");

    await this.shutdown();

    // Must exit explicitly since registering a custom SIGINT handler
    // overrides Node's default process termination behavior.
    process.exit(0);
  };

  async shutdown(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.credentialTimer);
    process.off("SIGTERM", this.#handleSigterm);
    process.off("SIGINT", this.#handleSigterm);

    // Stop all local run controllers first so active-runs.json is up-to-date
    const stopPromises = Array.from(this.runControllers.values()).map((controller) =>
      controller.stop()
    );
    await Promise.allSettled(stopPromises);

    // Kill watchdog on clean shutdown — no disconnect needed since runs are stopped locally
    this.#killWatchdog();

    this.disconnectPresence?.();
    try {
      this.socket?.close();
    } catch (error) {
      logger.debug("[DevSupervisor] shutdown, socket failed to close", { error });
    }

    // Shutdown the task run process pool
    if (this.taskRunProcessPool) {
      const [shutdownError] = await tryCatch(this.taskRunProcessPool.shutdown());

      if (shutdownError) {
        logger.debug("[DevSupervisor] shutdown, task run process pool failed to shutdown", {
          error: shutdownError,
        });
      }
    }
  }

  #spawnWatchdog() {
    const triggerDir = join(this.options.config.workingDir, ".trigger");
    if (!existsSync(triggerDir)) {
      mkdirSync(triggerDir, { recursive: true });
    }

    // Namespace watchdog state per branch so concurrent dev sessions on
    // different branches don't share a single watchdog instance (the
    // single-instance guard would otherwise kill the other branch's watchdog).
    const safeBranch = devBranchPathSegment(this.options.branch);
    const suffix = safeBranch ? `-${safeBranch}` : "";

    this.activeRunsPath = join(triggerDir, `active-runs${suffix}.json`);
    this.watchdogPidPath = join(triggerDir, `watchdog${suffix}.pid`);
    const lockFilePath = join(triggerDir, safeBranch ? `dev.${safeBranch}.lock` : "dev.lock");

    // Write empty active-runs file
    this.#updateActiveRunsFile();

    // Resolve the compiled watchdog script path relative to this file
    const thisDir = fileURLToPath(new URL(".", import.meta.url));
    const watchdogScript = join(thisDir, "devWatchdog.js");

    if (!existsSync(watchdogScript)) {
      logger.debug("[DevSupervisor] Watchdog script not found, skipping", { watchdogScript });
      return;
    }

    try {
      this.watchdogProcess = spawn(process.execPath, [watchdogScript], {
        detached: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        env: {
          WATCHDOG_PARENT_PID: process.pid.toString(),
          WATCHDOG_API_URL: this.config?.engineUrl ?? this.options.client.apiURL,
          WATCHDOG_API_KEY: this.options.client.accessToken ?? "",
          WATCHDOG_BRANCH: this.options.client.branch ?? "",
          WATCHDOG_ACTIVE_RUNS: this.activeRunsPath,
          WATCHDOG_PID_FILE: this.watchdogPidPath,
          WATCHDOG_TMP_DIR: getTmpRoot(this.options.config.workingDir, this.options.branch),
          WATCHDOG_LOCK_FILE: lockFilePath,
        },
      });

      this.watchdogProcess.unref();
      this.watchdogProcess.channel?.unref();

      logger.debug("[DevSupervisor] Spawned watchdog", {
        watchdogPid: this.watchdogProcess.pid,
        parentPid: process.pid,
      });
    } catch (error) {
      logger.debug("[DevSupervisor] Failed to spawn watchdog", { error });
    }
  }

  #killWatchdog() {
    const knownPid = this.watchdogProcess?.pid;

    if (knownPid) {
      try {
        process.kill(knownPid, "SIGTERM");
      } catch {
        // Already dead
      }
      this.watchdogProcess = undefined;
    }

    // Fallback: try via PID file, but only if the PID matches our spawned watchdog
    // to avoid killing an unrelated process that reused a stale PID
    if (this.watchdogPidPath) {
      try {
        const content = readFileSync(this.watchdogPidPath, "utf8");
        const prefix = "trigger-watchdog:";
        if (content.startsWith(prefix)) {
          const pid = parseInt(content.slice(prefix.length), 10);
          if (pid && (!knownPid || pid === knownPid)) {
            process.kill(pid, "SIGTERM");
          }
        }
      } catch {
        // Already dead or no file
      }
    }

    // Clean up files
    try {
      if (this.activeRunsPath) unlinkSync(this.activeRunsPath);
    } catch {}
    try {
      if (this.watchdogPidPath) unlinkSync(this.watchdogPidPath);
    } catch {}
  }

  #updateActiveRunsFile() {
    if (!this.activeRunsPath) return;

    try {
      const data = {
        parentPid: process.pid,
        runFriendlyIds: Array.from(this.runControllers.keys()),
      };
      // Atomic write: write to temp file then rename to avoid corrupt reads
      const tmpPath = this.activeRunsPath + ".tmp";
      writeFileSync(tmpPath, JSON.stringify(data));
      renameSync(tmpPath, this.activeRunsPath);
    } catch (error) {
      logger.debug("[DevSupervisor] Failed to update active-runs file", { error });
    }
  }

  async initializeWorker(
    manifest: BuildManifest,
    metafile: Metafile,
    stop: () => void
  ): Promise<void> {
    if (this.lastManifest && this.lastManifest.contentHash === manifest.contentHash) {
      logger.debug("worker skipped", { lastManifestContentHash: this.lastManifest?.contentHash });
      eventBus.emit("workerSkipped");
      stop();
      return;
    }

    const envVars = await this.#getEnvVars();

    const backgroundWorker = new BackgroundWorker(manifest, metafile, {
      ...envVars,
      cwd: this.options.config.workingDir,
      stop,
    });

    logger.debug("initializing background worker", { manifest });

    await backgroundWorker.initialize(this.taskApiKey);

    if (!backgroundWorker.manifest) {
      stop();
      throw new Error("Could not initialize worker");
    }

    // Copy registered skill folders into `${workingDir}/.trigger/skills/{id}/`
    // so `skill.local()` can read them at runtime. The main indexer already
    // discovered skills; we just do the file IO here.
    const discoveredSkills = backgroundWorker.manifest.skills ?? [];
    if (discoveredSkills.length > 0) {
      try {
        await copySkillFolders({
          skills: discoveredSkills,
          destinationRoot: join(this.options.config.workingDir, ".trigger", "skills"),
          workingDir: this.options.config.workingDir,
          logger,
        });
      } catch (err) {
        prettyError("Skill bundling failed", (err as Error).message);
        stop();
        return;
      }
    }

    const validationIssue = validateWorkerManifest(backgroundWorker.manifest);

    if (validationIssue) {
      prettyError(
        generationValidationIssueHeader(validationIssue),
        generateValidationIssueMessage(validationIssue, backgroundWorker.manifest!, manifest),
        generateValidationIssueFooter(validationIssue)
      );
      stop();
      return;
    }

    // Non-blocking nudge: a chat.event that no agent lists routes nothing. Common (and fine)
    // mid-development while you wire up the chat.agent, so warn rather than fail.
    const unclaimedSessionWebhooks = backgroundWorker.manifest.unclaimedSessionWebhooks ?? [];
    if (unclaimedSessionWebhooks.length > 0) {
      prettyWarning(
        `Unclaimed chat.event: ${unclaimedSessionWebhooks.join(", ")}`,
        "Not listed on any agent's `events: [...]`, so deliveries won't be routed anywhere. Add each to a chat.agent once you wire it up."
      );
    }

    const sourceFiles = resolveSourceFiles(manifest.sources, backgroundWorker.manifest.tasks);

    const backgroundWorkerBody: CreateBackgroundWorkerRequestBody = {
      localOnly: true,
      metadata: {
        packageVersion: manifest.packageVersion,
        cliPackageVersion: manifest.cliPackageVersion,
        tasks: backgroundWorker.manifest.tasks,
        prompts: backgroundWorker.manifest.prompts,
        webhookEndpoints: backgroundWorker.manifest.webhookEndpoints,
        webhookSubscribers: backgroundWorker.manifest.webhookSubscribers,
        queues: backgroundWorker.manifest.queues,
        concurrencyLimits: backgroundWorker.manifest.concurrencyLimits,
        contentHash: manifest.contentHash,
        sourceFiles,
        runtime: backgroundWorker.manifest.runtime,
        runtimeVersion: backgroundWorker.manifest.runtimeVersion,
      },
      engine: "V2",
      supportsLazyAttempts: true,
    };

    const backgroundWorkerRecord = await this.options.client.createBackgroundWorker(
      this.options.config.project,
      backgroundWorkerBody
    );

    if (!backgroundWorkerRecord.success) {
      stop();
      if (backgroundWorkerRecord.errorCode === "schedule_plan_limit") {
        throw new SchedulePlanLimitError(backgroundWorkerRecord.error);
      }
      throw new Error(backgroundWorkerRecord.error);
    }

    backgroundWorker.serverWorker = backgroundWorkerRecord.data;
    backgroundWorker.warnings = backgroundWorkerRecord.data.warnings ?? [];
    this.#registerWorker(backgroundWorker);
    this.lastManifest = manifest;
    this.latestWorkerId = backgroundWorker.serverWorker.id;

    eventBus.emit("backgroundWorkerInitialized", backgroundWorker);
  }

  /**
   * Tries to dequeue runs for all the active versions running.
   * For the latest version we will pull from the main queue, so we don't specify that.
   */
  async #dequeueRuns() {
    if (this.stopped) return;
    if (!this.config) {
      throw new Error("No config, can't dequeue runs");
    }

    if (!this.latestWorkerId) {
      //try again later
      logger.debug(`[DevSupervisor] dequeueRuns. No latest worker ID, trying again later`);
      setTimeout(() => this.#dequeueRuns(), this.config.dequeueIntervalWithoutRun);
      return;
    }

    if (
      this.runLimiter &&
      this.runLimiter.activeCount + this.runLimiter.pendingCount > this.runLimiter.concurrency
    ) {
      logger.debug(`[DevSupervisor] dequeueRuns. Run limit reached, trying again later`);
      setTimeout(() => this.#dequeueRuns(), this.config.dequeueIntervalWithoutRun);
      return;
    }

    try {
      //todo later we should track available resources and machines used, and pass them in here (it supports it)
      const result = await this.options.client.dev.dequeue({
        currentWorker: this.latestWorkerId,
        oldWorkers: [], // This isn't even used on the server side, so we can just pass an empty array
      });
      if (this.stopped) return;

      if (!result.success) {
        logger.debug(`[DevSupervisor] dequeueRuns. Failed to dequeue runs`, {
          error: result.error,
        });
        setTimeout(() => this.#dequeueRuns(), this.config.dequeueIntervalWithoutRun);
        return;
      }

      //no runs, try again later
      if (result.data.dequeuedMessages.length === 0) {
        setTimeout(() => this.#dequeueRuns(), this.config.dequeueIntervalWithoutRun);
        return;
      }

      logger.debug(`[DevSupervisor] dequeueRuns. Results`, {
        dequeuedMessages: JSON.stringify(result.data.dequeuedMessages),
      });

      //start runs
      for (const message of result.data.dequeuedMessages) {
        const worker = this.workers.get(message.backgroundWorker.friendlyId);

        if (!worker) {
          logger.debug(
            `[DevSupervisor] dequeueRuns. Dequeued a run but there's no BackgroundWorker so we can't execute it`,
            {
              run: message.run.friendlyId,
              workerId: message.backgroundWorker.friendlyId,
            }
          );

          this.#failRunWithMissingWorker(message).catch((error) => {
            logger.debug("[DevSupervisor] Failed to fail run with missing worker", { error });
          });
          continue;
        }

        let runController = this.runControllers.get(message.run.friendlyId);
        if (runController) {
          logger.debug(
            `[DevSupervisor] dequeueRuns. Dequeuing a run that already has a runController`,
            {
              runController: message.run.friendlyId,
            }
          );

          //todo, what do we do here?
          //todo I think the run shouldn't exist and we should kill the process but TBC
          continue;
        }

        if (!worker.serverWorker) {
          logger.debug(`[DevSupervisor] dequeueRuns. Worker doesn't have a serverWorker`, {
            run: message.run.friendlyId,
            worker,
          });
          continue;
        }

        if (!worker.manifest) {
          logger.debug(`[DevSupervisor] dequeueRuns. Worker doesn't have a manifest`, {
            run: message.run.friendlyId,
            worker,
          });
          continue;
        }

        if (!this.taskRunProcessPool) {
          logger.debug(`[DevSupervisor] dequeueRuns. No task run process pool`, {
            run: message.run.friendlyId,
            worker,
          });
          continue;
        }

        logger.debug("[DevSupervisor] dequeueRuns. Creating run controller", {
          run: message.run.friendlyId,
          worker,
          config: this.options.config,
        });

        const legacyDevProcessCwdBehaviour =
          typeof this.options.config.legacyDevProcessCwdBehaviour === "boolean"
            ? this.options.config.legacyDevProcessCwdBehaviour
            : true;

        const cwd = legacyDevProcessCwdBehaviour === true ? undefined : worker.build.outputPath;

        //new run
        runController = new DevRunController({
          runFriendlyId: message.run.friendlyId,
          worker: worker,
          httpClient: this.options.client,
          logLevel: this.options.args.logLevel,
          taskRunProcessPool: this.taskRunProcessPool,
          taskApiKey: this.taskApiKey,
          cwd,
          onFinished: () => {
            logger.debug("[DevSupervisor] Run finished", { runId: message.run.friendlyId });

            //stop the run controller, and remove it
            runController?.stop();
            this.runControllers.delete(message.run.friendlyId);
            this.#updateActiveRunsFile();
            this.#unsubscribeFromRunNotifications(message.run.friendlyId);

            //stop the worker if it is deprecated and there are no more runs
            if (worker.deprecated) {
              this.#tryDeleteWorker(message.backgroundWorker.friendlyId).catch((err) => {
                logger.debug("[DevSupervisor] Failed to delete worker", { error: err });
              });
            }
          },
          onSubscribeToRunNotifications: async (run, snapshot) => {
            this.#subscribeToRunNotifications();
          },
          onUnsubscribeFromRunNotifications: async (run, snapshot) => {
            this.#unsubscribeFromRunNotifications(run.friendlyId);
          },
        });

        this.runControllers.set(message.run.friendlyId, runController);
        this.#updateActiveRunsFile();

        if (this.runLimiter) {
          this.runLimiter(() => runController.start(message)).then(() => {
            logger.debug("[DevSupervisor] Run started", { runId: message.run.friendlyId });
          });
        } else {
          //don't await for run completion, we want to dequeue more runs
          runController.start(message).then(() => {
            logger.debug("[DevSupervisor] Run started", { runId: message.run.friendlyId });
          });
        }
      }

      setTimeout(() => this.#dequeueRuns(), this.config.dequeueIntervalWithRun);
    } catch (error) {
      logger.debug(`[DevSupervisor] dequeueRuns. Error thrown`, { error });
      //dequeue again
      setTimeout(() => this.#dequeueRuns(), this.config.dequeueIntervalWithoutRun);
    }
  }

  async #failRunWithMissingWorker(message: DequeuedMessage) {
    const start = await this.options.client.dev.startRunAttempt(
      message.run.friendlyId,
      message.snapshot.friendlyId,
      DEV_ATTEMPT_START_CAPABILITIES
    );

    if (!start.success) {
      return;
    }

    const { run, snapshot, execution } = start.data;

    await this.options.client.dev.completeRunAttempt(run.friendlyId, snapshot.friendlyId, {
      completion: {
        id: execution.run.id,
        ok: false,
        retry: undefined,
        error: {
          type: "INTERNAL_ERROR",
          code: TaskRunErrorCodes.COULD_NOT_FIND_EXECUTOR,
          message:
            "This run was assigned to a background worker version that is no longer available in the dev session because it was superseded by a rebuild. Trigger the run again to use the current version.",
        },
      },
    });
  }

  #startPresenceConnection() {
    const eventSource = this.options.client.dev.presenceConnection();
    return () => eventSource.close();
  }

  #scheduleCredentialRenewal(credential: DevWorkerCredential, delay?: number) {
    const expiresAt = Date.parse(credential.expiresAt);
    const refreshInMs = Math.max(0, expiresAt - Date.now() - DEV_CREDENTIAL_REFRESH_MARGIN_MS);
    this.credentialTimer = setTimeout(async () => {
      if (this.stopped) return;
      const result = await credential.renew();
      if (this.stopped) return;

      if (!result.success) {
        const remaining = expiresAt - Date.now();
        if (
          remaining > 0 &&
          [401, 403, 404].every((statusCode) => result.statusCode !== statusCode)
        ) {
          this.#scheduleCredentialRenewal(
            credential,
            Math.min(remaining, DEV_CREDENTIAL_RETRY_DELAY_MS)
          );
          return;
        }

        await this.shutdown();
        await this.options.onErr?.(
          new Error(
            `Could not renew the dev session: ${result.error}. Run \`trigger login\` and restart dev.`
          )
        );
        return;
      }

      const { apiKey, expiresAt: renewedExpiry } = result.data;
      // Keep using the current key until the engine accepts its replacement.
      try {
        const settings = await this.#loadConfig(apiKey);
        if (settings.environmentId !== this.config?.environmentId) {
          throw new Error("The renewed credential does not belong to the current dev environment.");
        }
      } catch (error) {
        if (this.stopped) return;
        await this.shutdown();
        await this.options.onErr?.(
          new Error(
            `Could not activate the renewed dev session: ${error instanceof Error ? error.message : String(error)}`
          )
        );
        return;
      }
      if (this.stopped) return;

      this.options.client.setAccessToken(apiKey);
      if (this.socket) {
        this.socket.io.opts.extraHeaders = this.#workerHeaders();
        this.socket.disconnect().connect();
      }
      this.disconnectPresence?.();
      this.disconnectPresence = this.#startPresenceConnection();
      if (this.watchdogProcess?.connected) {
        this.watchdogProcess.send(apiKey, (error) => {
          if (error) logger.debug("[DevSupervisor] Failed to renew watchdog credential", { error });
        });
      }
      this.#scheduleCredentialRenewal(
        { ...credential, expiresAt: renewedExpiry },
        renewedExpiry === credential.expiresAt ? Math.max(0, expiresAt - Date.now()) : undefined
      );
    }, delay ?? refreshInMs);
  }

  async #getEnvVars() {
    const environmentVariablesResponse = await this.options.client.getEnvironmentVariables(
      this.options.config.project
    );

    const OTEL_IMPORT_HOOK_INCLUDES = (this.options.config.instrumentedPackageNames ?? []).join(
      ","
    );

    const resolved = resolveDevEnvVars({
      envFile: this.options.args.envFile,
      projectEnv: environmentVariablesResponse.success
        ? environmentVariablesResponse.data.variables
        : {},
      projectRef: this.options.config.project,
      overrides: {
        NODE_ENV: "development",
        TRIGGER_API_URL: this.options.client.apiURL,
        OTEL_EXPORTER_OTLP_COMPRESSION: "none",
        OTEL_IMPORT_HOOK_INCLUDES,
      },
    });

    for (const env of [resolved.processEnv, resolved.envOverrides, resolved.env]) {
      stripDevCredentials(env);
    }

    return resolved;
  }

  async #registerWorker(worker: BackgroundWorker) {
    if (!worker.serverWorker) {
      return;
    }

    //deprecate other workers
    for (const [workerId, existingWorker] of this.workers.entries()) {
      if (workerId === worker.serverWorker.id) {
        continue;
      }

      existingWorker.deprecate();
      this.#tryDeleteWorker(workerId).catch((err) => {
        logger.debug("[DevSupervisor] Failed to delete worker", { error: err });
      });
    }

    this.workers.set(worker.serverWorker.id, worker);
  }

  #workerHeaders() {
    return {
      Authorization: `Bearer ${this.options.client.accessToken}`,
      ...this.options.client.getBranchHeader(),
    };
  }

  #createSocket() {
    const wsUrl = new URL(this.options.client.apiURL);
    wsUrl.pathname = "/dev-worker";

    const socket = io(wsUrl.href, {
      transports: ["websocket"],
      extraHeaders: this.#workerHeaders(),
    });

    socket.on("run:notify", async ({ version, run }) => {
      logger.debug("[DevSupervisor] Received run notification", { version, run });

      this.options.client.dev.sendDebugLog(run.friendlyId, {
        time: new Date(),
        message: "run:notify received by runner",
      });

      const controller = this.runControllers.get(run.friendlyId);

      if (!controller) {
        logger.debug("[DevSupervisor] Ignoring notification, no local run ID", {
          runId: run.friendlyId,
        });
        return;
      }

      await controller.getLatestSnapshot();
    });

    socket.on("connect", () => {
      logger.debug("[DevSupervisor] Connected to supervisor");

      if (socket.recovered || this.socketIsReconnecting) {
        logger.debug("[DevSupervisor] Socket recovered");
        eventBus.emit("socketConnectionReconnected", `Connection was recovered`);
      }

      this.socketIsReconnecting = false;

      for (const controller of this.runControllers.values()) {
        controller.resubscribeToRunNotifications();
      }
    });

    socket.on("connect_error", (error) => {
      logger.debug("[DevSupervisor] Connection error", { error });
    });

    socket.on("disconnect", (reason, description) => {
      logger.debug("[DevSupervisor] socket was disconnected", {
        reason,
        description,
        active: socket.active,
      });

      if (reason === "io server disconnect") {
        // the disconnection was initiated by the server, you need to manually reconnect
        socket.connect();
      } else {
        this.socketIsReconnecting = true;
        eventBus.emit("socketConnectionDisconnected", reason);
      }
    });

    return socket;
  }

  #subscribeToRunNotifications() {
    const runFriendlyIds = Array.from(this.runControllers.keys());

    if (!this.socket) {
      logger.debug("[DevSupervisor] Socket not connected");
      return;
    }

    for (const id of runFriendlyIds) {
      this.socketConnections.add(id);
    }

    logger.debug("[DevSupervisor] Subscribing to run notifications", {
      runFriendlyIds,
      connections: Array.from(this.socketConnections),
    });

    this.socket.emit("run:subscribe", { version: "1", runFriendlyIds });
  }

  #unsubscribeFromRunNotifications(friendlyId: string) {
    if (!this.socket) {
      logger.debug("[DevSupervisor] Socket not connected");
      return;
    }

    this.socketConnections.delete(friendlyId);

    logger.debug("[DevSupervisor] Unsubscribing from run notifications", {
      runFriendlyId: friendlyId,
      connections: Array.from(this.socketConnections),
    });

    this.socket.emit("run:unsubscribe", { version: "1", runFriendlyIds: [friendlyId] });
  }

  /** Deletes the worker if there are no active runs, after a delay */
  /**
   * Maximum number of deprecated workers to keep around.
   * We retain a small buffer of old workers because the server may still
   * dequeue runs locked to a recently-deprecated worker version.
   * When the limit is exceeded, the oldest deprecated workers are cleaned up.
   */
  static readonly MAX_DEPRECATED_WORKERS = 2;

  async #tryDeleteWorker(friendlyId: string) {
    await awaitTimeout(5_000);
    this.#cleanupWorker(friendlyId);
  }

  #hasActiveRunsForWorker(friendlyId: string): boolean {
    for (const controller of this.runControllers.values()) {
      try {
        if (controller.workerFriendlyId === friendlyId) return true;
      } catch {
        // workerFriendlyId may throw if the controller is in an unexpected state
      }
    }
    return false;
  }

  #cleanupWorker(friendlyId: string) {
    const worker = this.workers.get(friendlyId);
    if (!worker) {
      return;
    }

    if (this.#hasActiveRunsForWorker(friendlyId)) {
      logger.debug("[DevSupervisor] Worker still has active runs, skipping cleanup", {
        workerId: friendlyId,
      });
      return;
    }

    if (worker.serverWorker?.version) {
      this.taskRunProcessPool?.deprecateVersion(worker.serverWorker?.version);
    }

    // Enforce limit on deprecated workers to bound disk usage.
    // We keep a few around because the server may still dequeue runs for them.
    this.#pruneDeprecatedWorkers();
  }

  #pruneDeprecatedWorkers() {
    const deprecatedWorkers: Array<{ id: string; worker: BackgroundWorker }> = [];

    for (const [id, worker] of this.workers.entries()) {
      if (!worker.deprecated) continue;

      if (!this.#hasActiveRunsForWorker(id)) {
        deprecatedWorkers.push({ id, worker });
      }
    }

    // Keep the most recent deprecated workers, remove the rest
    if (deprecatedWorkers.length <= DevSupervisor.MAX_DEPRECATED_WORKERS) {
      return;
    }

    // Remove oldest first (they appear first in insertion order of the Map)
    const toRemove = deprecatedWorkers.slice(
      0,
      deprecatedWorkers.length - DevSupervisor.MAX_DEPRECATED_WORKERS
    );

    for (const { id, worker } of toRemove) {
      logger.debug("[DevSupervisor] Pruning old deprecated worker and cleaning up build dir", {
        workerId: id,
        version: worker.serverWorker?.version,
      });

      if (worker.serverWorker?.version) {
        this.taskRunProcessPool?.deprecateVersion(worker.serverWorker.version);
      }

      worker.stop();
      this.workers.delete(id);
    }
  }
}

type ValidationIssue = {
  type: "noTasksDefined";
};

// Duplicate task ids (including across task types, e.g. a schedule and a
// regular task sharing an id) are enforced server-side when the background
// worker is registered, so both `dev` and `deploy` surface a single,
// authoritative error from the backend rather than a separate client check.
function validateWorkerManifest(manifest: WorkerManifest): ValidationIssue | undefined {
  if (!manifest.tasks || manifest.tasks.length === 0) {
    return { type: "noTasksDefined" };
  }

  return undefined;
}

function generationValidationIssueHeader(issue: ValidationIssue) {
  switch (issue.type) {
    case "noTasksDefined": {
      return `No tasks exported from your trigger files`;
    }
  }
}

function generateValidationIssueFooter(issue: ValidationIssue) {
  switch (issue.type) {
    case "noTasksDefined": {
      return cliLink("View the task docs", "https://trigger.dev/docs/tasks/overview");
    }
  }
}

function generateValidationIssueMessage(
  issue: ValidationIssue,
  manifest: WorkerManifest,
  buildManifest: BuildManifest
) {
  switch (issue.type) {
    case "noTasksDefined": {
      return `
        Files:
        ${buildManifest.files.map((file) => file.entry).join("\n")}
        Make sure you have at least one task exported from your trigger files.
        You may have defined a task and forgot to add the export statement:
        \`\`\`ts
        import { task } from "@trigger.dev/sdk/v3";
        👇 Don't forget this
        export const myTask = task({
          id: "myTask",
          async run() {
            // Your task logic here
          }
        });
        \`\`\`
      `.replace(/^ {8}/gm, "");
    }
    default: {
      return `Unknown validation issue: ${issue}`;
    }
  }
}
