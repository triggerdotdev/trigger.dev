import { context, type Tracer } from "@opentelemetry/api";
import type { Logger } from "@opentelemetry/api-logs";
import { promiseWithResolvers } from "@trigger.dev/core/utils";
import {
  type AnyOnCatchErrorHookFunction,
  type AnyOnFailureHookFunction,
  type AnyOnInitHookFunction,
  type AnyOnStartHookFunction,
  type AnyOnSuccessHookFunction,
  type HandleErrorFunction,
  type LogLevel,
  type TaskRunExecution,
  type TriggerConfig,
  type UsageMeasurement,
  apiClientManager,
  clock,
  ExecutorToWorkerMessageCatalog,
  heartbeats,
  inputStreams,
  lifecycleHooks,
  localsAPI,
  logger,
  OTEL_LOG_ATTRIBUTE_COUNT_LIMIT,
  parsePacket,
  realtimeStreams,
  resetIdempotencyKeyCatalog,
  resourceCatalog,
  runMetadata,
  runtime,
  runTimelineMetrics,
  sessionStreams,
  signals,
  stringifyIO,
  taskContext,
  TaskRunContext,
  TaskRunErrorCodes,
  timeout,
  traceContext,
  waitUntil,
  WorkerManifest,
  WorkerToExecutorMessageCatalog,
} from "@trigger.dev/core/v3";
import { TriggerTracer } from "@trigger.dev/core/v3/tracer";
import {
  type TracingDiagnosticLogLevel,
  ConsoleInterceptor,
  DevUsageManager,
  DurableClock,
  getEnvVar,
  getNumberEnvVar,
  logLevels,
  NO_FILE_CONTEXT,
  OtelTaskLogger,
  populateEnv,
  ProdUsageManager,
  SharedRuntimeManager,
  StandardHeartbeatsManager,
  StandardInputStreamManager,
  StandardLifecycleHooksManager,
  StandardLocalsManager,
  StandardMetadataManager,
  StandardRealtimeStreamsManager,
  StandardResourceCatalog,
  StandardRunTimelineMetricsManager,
  StandardSessionStreamManager,
  StandardSignalsManager,
  StandardTraceContextManager,
  StandardWaitUntilManager,
  TaskExecutor,
  TracingSDK,
  usage,
  UsageTimeoutManager,
} from "@trigger.dev/core/v3/workers";
import { ZodIpcConnection } from "@trigger.dev/core/v3/zodIpc";
import { readFile } from "node:fs/promises";
import nodeModule from "node:module";
import { setTimeout } from "node:timers/promises";
import sourceMapSupport from "source-map-support";
import { env } from "std-env";
import { normalizeImportPath } from "../utilities/normalizeImportPath.js";
import { dropInheritedRunToken, installRunToken } from "./runTokenEnv.js";
import { dropInheritedTelemetryToken, installTelemetryToken } from "./telemetryTokenEnv.js";
import { hasUsableRunToken } from "./managed/runTokenRefresh.js";
import { installUsageJwt } from "./usageJwt.js";
import { WARMUP_FLAG } from "./warmupCommand.js";
import {
  pickStartupOnlyEnv,
  startupOnlyEnvNotApplied,
  startupOnlyEnvWarning,
} from "./startupEnv.js";
import { VERSION } from "../version.js";

sourceMapSupport.install({
  handleUncaughtExceptions: false,
  environment: "node",
  hookRequire: false,
});

function safeSend(message: unknown) {
  if (!process.connected || !process.send) {
    return;
  }
  try {
    process.send(message);
  } catch {
    // swallow: a throw here would re-enter this handler and busy-loop the worker
  }
}

process.on("uncaughtException", function (error, origin) {
  console.error("Uncaught exception", { error, origin });
  if (error instanceof Error) {
    safeSend({
      type: "EVENT",
      message: {
        type: "UNCAUGHT_EXCEPTION",
        payload: {
          error: { name: error.name, message: error.message, stack: error.stack },
          origin,
        },
        version: "v1",
      },
    });
  } else {
    safeSend({
      type: "EVENT",
      message: {
        type: "UNCAUGHT_EXCEPTION",
        payload: {
          error: {
            name: "Error",
            message: typeof error === "string" ? error : JSON.stringify(error),
          },
          origin,
        },
        version: "v1",
      },
    });
  }
});

const heartbeatIntervalMs = getEnvVar("HEARTBEAT_INTERVAL_MS");

const standardLocalsManager = new StandardLocalsManager();
localsAPI.setGlobalLocalsManager(standardLocalsManager);

const standardLifecycleHooksManager = new StandardLifecycleHooksManager();
lifecycleHooks.setGlobalLifecycleHooksManager(standardLifecycleHooksManager);

const standardRunTimelineMetricsManager = new StandardRunTimelineMetricsManager();
runTimelineMetrics.setGlobalManager(standardRunTimelineMetricsManager);

const standardResourceCatalog = new StandardResourceCatalog();
resourceCatalog.setGlobalResourceCatalog(standardResourceCatalog);

const durableClock = new DurableClock();
clock.setGlobalClock(durableClock);

const standardTraceContextManager = new StandardTraceContextManager();
traceContext.setGlobalManager(standardTraceContextManager);

let runMetadataManager!: StandardMetadataManager;
let standardRealtimeStreamsManager!: StandardRealtimeStreamsManager;
let standardInputStreamManager!: StandardInputStreamManager;
let standardSessionStreamManager!: StandardSessionStreamManager;
let standardSignalsManager!: StandardSignalsManager;

// The API URL and secret key these capture arrive with the first EXECUTE_TASK_RUN, not the fork env.
function initializeApiManagers() {
  if (runMetadataManager) {
    return;
  }

  runMetadataManager = new StandardMetadataManager(apiClientManager.clientOrThrow());
  runMetadata.setGlobalManager(runMetadataManager);

  standardRealtimeStreamsManager = new StandardRealtimeStreamsManager(
    apiClientManager.clientOrThrow(),
    getEnvVar("TRIGGER_STREAM_URL", getEnvVar("TRIGGER_API_URL")) ?? "https://api.trigger.dev",
    (getEnvVar("TRIGGER_STREAMS_DEBUG") === "1" || getEnvVar("TRIGGER_STREAMS_DEBUG") === "true") ??
      false
  );
  realtimeStreams.setGlobalManager(standardRealtimeStreamsManager);

  standardInputStreamManager = new StandardInputStreamManager(
    apiClientManager.clientOrThrow(),
    getEnvVar("TRIGGER_STREAM_URL", getEnvVar("TRIGGER_API_URL")) ?? "https://api.trigger.dev",
    (getEnvVar("TRIGGER_STREAMS_DEBUG") === "1" || getEnvVar("TRIGGER_STREAMS_DEBUG") === "true") ??
      false
  );
  inputStreams.setGlobalManager(standardInputStreamManager);

  standardSessionStreamManager = new StandardSessionStreamManager(
    apiClientManager.clientOrThrow(),
    getEnvVar("TRIGGER_STREAM_URL", getEnvVar("TRIGGER_API_URL")) ?? "https://api.trigger.dev",
    (getEnvVar("TRIGGER_STREAMS_DEBUG") === "1" || getEnvVar("TRIGGER_STREAMS_DEBUG") === "true") ??
      false
  );
  sessionStreams.setGlobalManager(standardSessionStreamManager);

  standardSignalsManager = new StandardSignalsManager(
    apiClientManager.clientOrThrow(),
    getEnvVar("TRIGGER_STREAM_URL", getEnvVar("TRIGGER_API_URL")) ?? "https://api.trigger.dev",
    () => taskContext.ctx?.task.id,
    getEnvVar("TRIGGER_STREAMS_DEBUG") === "1" || getEnvVar("TRIGGER_STREAMS_DEBUG") === "true"
  );
  signals.setGlobalManager(standardSignalsManager);
}

const waitUntilTimeoutInMs = getNumberEnvVar("TRIGGER_WAIT_UNTIL_TIMEOUT_MS", 60_000);
const waitUntilManager = new StandardWaitUntilManager(waitUntilTimeoutInMs);
waitUntil.setGlobalManager(waitUntilManager);

const standardHeartbeatsManager = new StandardHeartbeatsManager(
  parseInt(heartbeatIntervalMs ?? "30000", 10)
);
heartbeats.setGlobalManager(standardHeartbeatsManager);

const triggerLogLevel = getEnvVar("TRIGGER_LOG_LEVEL");

const WARMUP_TIMEOUT_MS = 20_000;

async function importConfig(
  configPath: string
): Promise<{ config: TriggerConfig; handleError?: HandleErrorFunction }> {
  const configModule = await import(configPath);

  const config = configModule?.default ?? configModule?.config;

  return {
    config,
    handleError: configModule?.handleError,
  };
}

// The compiled worker is built with --root=/app, so it embeds /app/<path> at /$bunfs/root/<path>.
// Importing the file from disk instead would load a second copy of the SDK.
function workerImportPath(workerManifest: WorkerManifest, path: string) {
  if (!workerManifest.compiledWorkerPath) {
    return normalizeImportPath(path);
  }

  if (!path.startsWith("/app/")) {
    throw new Error(`Cannot import ${path} in the compiled worker: it is outside /app`);
  }

  return `/$bunfs/root/${path.slice("/app/".length)}`;
}

async function loadWorkerManifest() {
  const manifestContents = await readFile("./index.json", "utf-8");
  const raw = JSON.parse(manifestContents);

  return WorkerManifest.parse(raw);
}

async function doBootstrap() {
  return await runTimelineMetrics.measureMetric("trigger.dev/start", "bootstrap", {}, async () => {
    const workerManifest = await loadWorkerManifest();

    resourceCatalog.registerWorkerManifest(workerManifest);

    const { config, handleError } = await importConfig(
      workerImportPath(workerManifest, workerManifest.configPath)
    );

    // A warmup runs with no network and its snapshot must hold no connection, so it exports
    // nothing: an export attempt would only open sockets.
    const warmingUp = process.argv.includes(WARMUP_FLAG);

    const tracingSDK = new TracingSDK({
      url: env.TRIGGER_OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://0.0.0.0:4318",
      metricsUrl: env.TRIGGER_OTEL_METRICS_ENDPOINT,
      noExport: warmingUp,
      instrumentations: config.telemetry?.instrumentations ?? config.instrumentations ?? [],
      diagLogLevel: (env.TRIGGER_OTEL_LOG_LEVEL as TracingDiagnosticLogLevel) ?? "none",
      forceFlushTimeoutMillis: 30_000,
      exporters: warmingUp ? [] : (config.telemetry?.exporters ?? []),
      spanProcessors: warmingUp ? [] : (config.telemetry?.spanProcessors ?? []),
      logExporters: warmingUp ? [] : (config.telemetry?.logExporters ?? []),
      logProcessors: warmingUp ? [] : (config.telemetry?.logProcessors ?? []),
      metricExporters: warmingUp ? [] : (config.telemetry?.metricExporters ?? []),
      metricReaders: warmingUp ? [] : (config.telemetry?.metricReaders ?? []),
      resource: config.telemetry?.resource,
      hostMetrics: true,
      hostMetricGroups:
        getEnvVar("TRIGGER_SYSTEM_METRICS_ENABLED") === "1"
          ? undefined
          : ["process.cpu", "process.memory"],
      nodejsRuntimeMetrics: true,
      filesystemMetrics: getEnvVar("TRIGGER_SYSTEM_METRICS_ENABLED") === "1",
      diskIoMetrics: getEnvVar("TRIGGER_SYSTEM_METRICS_ENABLED") === "1",
      // A restored run continues even when the heartbeat that would have replaced its token
      // failed. The export that finds the token expired waits for a replacement, and this
      // heartbeat is what asks for one without waiting for the next scheduled heartbeat.
      onTelemetryTokenExpired: () => {
        if (_execution) {
          zodIpc.send("TASK_HEARTBEAT", { id: _execution.run.id }).catch(() => {});
        }
      },
    });

    const otelTracer: Tracer = tracingSDK.getTracer("trigger-dev-worker", VERSION);
    const otelLogger: Logger = tracingSDK.getLogger("trigger-dev-worker", VERSION);

    const tracer = new TriggerTracer({ tracer: otelTracer, logger: otelLogger });
    const consoleInterceptor = new ConsoleInterceptor(
      otelLogger,
      typeof config.enableConsoleLogging === "boolean" ? config.enableConsoleLogging : true,
      typeof config.disableConsoleInterceptor === "boolean"
        ? config.disableConsoleInterceptor
        : false,
      OTEL_LOG_ATTRIBUTE_COUNT_LIMIT
    );

    const configLogLevel = triggerLogLevel ?? config.logLevel ?? "info";

    const otelTaskLogger = new OtelTaskLogger({
      logger: otelLogger,
      tracer: tracer,
      level: logLevels.includes(configLogLevel as any) ? (configLogLevel as LogLevel) : "info",
      maxAttributeCount: OTEL_LOG_ATTRIBUTE_COUNT_LIMIT,
    });

    logger.setGlobalTaskLogger(otelTaskLogger);

    if (config.init) {
      lifecycleHooks.registerGlobalInitHook({
        id: "config",
        fn: config.init as AnyOnInitHookFunction,
      });
    }

    if (config.onStart) {
      lifecycleHooks.registerGlobalStartHook({
        id: "config",
        fn: config.onStart as AnyOnStartHookFunction,
      });
    }

    if (config.onSuccess) {
      lifecycleHooks.registerGlobalSuccessHook({
        id: "config",
        fn: config.onSuccess as AnyOnSuccessHookFunction,
      });
    }

    if (config.onFailure) {
      lifecycleHooks.registerGlobalFailureHook({
        id: "config",
        fn: config.onFailure as AnyOnFailureHookFunction,
      });
    }

    if (handleError) {
      lifecycleHooks.registerGlobalCatchErrorHook({
        id: "config",
        fn: handleError as AnyOnCatchErrorHookFunction,
      });
    }

    return {
      tracer,
      tracingSDK,
      consoleInterceptor,
      config,
      workerManifest,
    };
  });
}

let bootstrapCache:
  | {
      tracer: TriggerTracer;
      tracingSDK: TracingSDK;
      consoleInterceptor: ConsoleInterceptor;
      config: TriggerConfig;
      workerManifest: WorkerManifest;
    }
  | undefined;

async function bootstrap() {
  if (!bootstrapCache) {
    bootstrapCache = await doBootstrap();
  }

  return bootstrapCache;
}

// Imports the init file, then the task's file. Imports are cached, so the init file runs once per process.
async function importTaskFiles(
  workerManifest: WorkerManifest,
  taskManifest: WorkerManifest["tasks"][number]
) {
  resourceCatalog.setCurrentFileContext(taskManifest.filePath, taskManifest.entryPoint);

  if (workerManifest.initEntryPoint) {
    try {
      await import(workerImportPath(workerManifest, workerManifest.initEntryPoint));
      console.log(`Loaded init file from ${workerManifest.initEntryPoint}`);
    } catch (err) {
      console.error(`Failed to load init file`, err);
      throw err;
    }
  }

  await import(workerImportPath(workerManifest, taskManifest.entryPoint));
  resourceCatalog.clearCurrentFileContext();
}

// Set when a preload imported a task, until the first run reports it on its timeline.
let _preloaded: { taskId: string; durationMs: number } | undefined;

let _execution: TaskRunExecution | undefined;
let _prodUsageManager: ProdUsageManager | undefined;
let _isRunning = false;
let _isCancelled = false;
let _tracingSDK: TracingSDK | undefined;
let _executionMeasurement: UsageMeasurement | undefined;
let _cancelController = new AbortController();
let _lastFlushPromise: Promise<void> | undefined;
let _sharedWorkerRuntime: SharedRuntimeManager | undefined;

function resetExecutionEnvironment() {
  _execution = undefined;
  _isRunning = false;
  _isCancelled = false;
  _executionMeasurement = undefined;
  _cancelController = new AbortController();

  standardLocalsManager.reset();
  standardLifecycleHooksManager.reset();
  standardRunTimelineMetricsManager.reset();
  usage.reset();
  timeout.reset();
  runMetadataManager.reset();
  waitUntilManager.reset();
  standardRealtimeStreamsManager.reset();
  standardInputStreamManager.reset();
  standardSessionStreamManager.reset();
  standardSignalsManager.reset();
  _sharedWorkerRuntime?.reset();
  durableClock.reset();
  taskContext.disable();
  standardTraceContextManager.reset();
  standardHeartbeatsManager.reset();
  resetIdempotencyKeyCatalog();

  // Wait for all streams to finish before completing the run
  waitUntil.register({
    requiresResolving: () => standardRealtimeStreamsManager.hasActiveStreams(),
    promise: (timeoutInMs) => standardRealtimeStreamsManager.waitForAllStreams(timeoutInMs),
  });

  console.log(`[${new Date().toISOString()}] Reset execution environment`);
}

let _lastEnv: Record<string, string> | undefined;
let _executionCount = 0;
const _startupEnv = pickStartupOnlyEnv(process.env);

const zodIpc = new ZodIpcConnection({
  listenSchema: WorkerToExecutorMessageCatalog,
  emitSchema: ExecutorToWorkerMessageCatalog,
  process,
  handlers: {
    EXECUTE_TASK_RUN: async (
      { execution, traceContext, metadata, metrics, env, isWarmStart, requiresRunToken },
      sender
    ) => {
      const startupEnvNotApplied = env ? startupOnlyEnvNotApplied(_startupEnv, env) : [];

      if (env) {
        dropInheritedRunToken(env);
        dropInheritedTelemetryToken(env);
        populateEnv(env, {
          override: true,
          previousEnv: _lastEnv,
        });

        _lastEnv = env;
      }

      if (
        requiresRunToken &&
        (Object.hasOwn(process.env, "TRIGGER_SECRET_KEY") ||
          !hasUsableRunToken(
            process.env.TRIGGER_RUN_TOKEN,
            execution.run.id,
            execution.attempt.number
          ))
      ) {
        await sender.send("TASK_RUN_COMPLETED", {
          execution,
          result: {
            ok: false,
            id: execution.run.id,
            error: { type: "STRING_ERROR", raw: "Cannot install the required run token" },
          },
        });
        return;
      }

      initializeApiManagers();

      console.log(`[${new Date().toISOString()}] Received EXECUTE_TASK_RUN`, {
        runId: execution.run.id,
        attemptNumber: execution.attempt.number,
        taskId: execution.task.id,
        isWarmStart,
      });

      if (_lastFlushPromise) {
        const now = performance.now();

        await _lastFlushPromise;

        const duration = performance.now() - now;

        console.log(`[${new Date().toISOString()}] Awaited last flush in ${duration}ms`);
      }

      resetExecutionEnvironment();
      standardInputStreamManager.setRunId(execution.run.id, execution.run.realtimeStreamsVersion);

      standardTraceContextManager.traceContext = traceContext;

      const prodManager = initializeUsageManager({
        usageIntervalMs: getEnvVar("USAGE_HEARTBEAT_INTERVAL_MS"),
        usageEventUrl: getEnvVar("USAGE_EVENT_URL"),
        triggerJWT: getEnvVar("TRIGGER_JWT"),
        retryAmbiguousReports: getEnvVar("USAGE_RETRY_AMBIGUOUS_REPORTS") === "1",
      });

      prodManager.setInitialState({
        cpuTime: execution.run.durationMs ?? 0,
        costInCents: execution.run.costInCents ?? 0,
      });

      standardRunTimelineMetricsManager.registerMetricsFromExecution(metrics, isWarmStart);

      if (_preloaded?.taskId === execution.task.id) {
        // No duration: the import ran before the run, so it takes no time on this run's timeline.
        standardRunTimelineMetricsManager.registerMetric({
          name: "trigger.dev/start",
          event: "preloaded",
          timestamp: Date.now(),
          attributes: {
            preloadedTaskId: _preloaded.taskId,
            preloadDurationMs: Math.round(_preloaded.durationMs),
          },
        });
      }
      _preloaded = undefined;

      if (_isRunning) {
        console.error("Worker is already running a task");

        await sender.send("TASK_RUN_COMPLETED", {
          execution,
          result: {
            ok: false,
            id: execution.run.id,
            error: {
              type: "INTERNAL_ERROR",
              code: TaskRunErrorCodes.TASK_ALREADY_RUNNING,
            },
            usage: {
              durationMs: 0,
            },
            flushedMetadata: await runMetadataManager.stopAndReturnLastFlush(),
          },
        });

        return;
      }

      const ctx = TaskRunContext.parse(execution);

      taskContext.setGlobalTaskContext({
        ctx,
        worker: metadata,
        isWarmStart: isWarmStart ?? false,
      });

      try {
        const { tracer, tracingSDK, consoleInterceptor, config, workerManifest } =
          await bootstrap();

        _tracingSDK = tracingSDK;

        const taskManifest = workerManifest.tasks.find((t) => t.id === execution.task.id);

        if (!taskManifest) {
          console.error(`Could not find task ${execution.task.id}`);

          await sender.send("TASK_RUN_COMPLETED", {
            execution,
            result: {
              ok: false,
              id: execution.run.id,
              error: {
                type: "INTERNAL_ERROR",
                code: TaskRunErrorCodes.COULD_NOT_FIND_TASK,
                message: `Could not find task ${execution.task.id}. Make sure the task is exported and the ID is correct.`,
              },
              usage: {
                durationMs: 0,
              },
              flushedMetadata: await runMetadataManager.stopAndReturnLastFlush(),
            },
          });

          return;
        }

        // Import the task module
        let task = resourceCatalog.getTask(execution.task.id);

        if (!task) {
          try {
            await runTimelineMetrics.measureMetric(
              "trigger.dev/start",
              "import",
              {
                entryPoint: taskManifest.entryPoint,
                file: taskManifest.filePath,
              },
              async () => {
                const beforeImport = performance.now();
                await importTaskFiles(workerManifest, taskManifest);
                const durationMs = performance.now() - beforeImport;

                console.log(
                  `Imported task ${execution.task.id} [${taskManifest.entryPoint}] in ${durationMs}ms`
                );
              }
            );
          } catch (err) {
            console.error(`Failed to import task ${execution.task.id}`, err);

            await sender.send("TASK_RUN_COMPLETED", {
              execution,
              result: {
                ok: false,
                id: execution.run.id,
                error: {
                  type: "INTERNAL_ERROR",
                  code: TaskRunErrorCodes.COULD_NOT_IMPORT_TASK,
                  message: err instanceof Error ? err.message : String(err),
                  stackTrace: err instanceof Error ? err.stack : undefined,
                },
                usage: {
                  durationMs: 0,
                },
                flushedMetadata: await runMetadataManager.stopAndReturnLastFlush(),
              },
            });

            return;
          }

          process.title = `trigger-dev-worker: ${execution.task.id} ${execution.run.id}`;

          // Now try and get the task again
          task = resourceCatalog.getTask(execution.task.id);
        }

        if (!task) {
          console.error(`Could not find task ${execution.task.id}`);

          await sender.send("TASK_RUN_COMPLETED", {
            execution,
            result: {
              ok: false,
              id: execution.run.id,
              error: {
                type: "INTERNAL_ERROR",
                code: TaskRunErrorCodes.COULD_NOT_FIND_EXECUTOR,
              },
              usage: {
                durationMs: 0,
              },
              flushedMetadata: await runMetadataManager.stopAndReturnLastFlush(),
            },
          });

          return;
        }

        runMetadataManager.runId = execution.run.id;
        runMetadataManager.runIdIsRoot = typeof execution.run.rootTaskRunId === "undefined";
        _executionCount++;

        const executor = new TaskExecutor(task, {
          tracer,
          tracingSDK,
          consoleInterceptor,
          retries: config.retries,
          isWarmStart,
          executionCount: _executionCount,
        });

        try {
          _execution = execution;
          _isRunning = true;

          standardHeartbeatsManager.startHeartbeat(_execution.run.id);

          runMetadataManager.startPeriodicFlush(
            getNumberEnvVar("TRIGGER_RUN_METADATA_FLUSH_INTERVAL", 1000)
          );

          _executionMeasurement = usage.start();

          const timeoutController = timeout.abortAfterTimeout(execution.run.maxDuration);

          const signal = AbortSignal.any([_cancelController.signal, timeoutController.signal]);

          // Sentinel context so `task()` calls firing during run / lifecycle
          // hooks (e.g. via `await import(...)` of a module containing a task
          // definition) register normally instead of being silently dropped.
          // Cleared in the surrounding finally below.
          resourceCatalog.setCurrentFileContext(NO_FILE_CONTEXT, NO_FILE_CONTEXT);

          if (startupEnvNotApplied.length > 0) {
            context.with(standardTraceContextManager.extractContext(), () =>
              logger.warn(startupOnlyEnvWarning(startupEnvNotApplied))
            );
          }

          const { result } = await executor.execute(execution, ctx, signal);

          if (_isRunning && !_isCancelled) {
            const usageSample = usage.stop(_executionMeasurement);

            return sender.send("TASK_RUN_COMPLETED", {
              execution,
              result: {
                ...result,
                usage: {
                  durationMs: usageSample.cpuTime,
                },
                flushedMetadata: await runMetadataManager.stopAndReturnLastFlush(),
              },
            });
          }
        } finally {
          standardHeartbeatsManager.stopHeartbeat();
          // A listener the task never stopped would keep its signal subscription open, and its
          // handler running, while a kept-alive process waits for the next run.
          standardSignalsManager.reset();
          resourceCatalog.clearCurrentFileContext();

          _execution = undefined;
          _isRunning = false;

          console.log(`[${new Date().toISOString()}] Task run completed`);
        }
      } catch (err) {
        console.error("Failed to execute task", err);

        await sender.send("TASK_RUN_COMPLETED", {
          execution,
          result: {
            ok: false,
            id: execution.run.id,
            error: {
              type: "INTERNAL_ERROR",
              code: TaskRunErrorCodes.CONFIGURED_INCORRECTLY,
              message: err instanceof Error ? err.message : String(err),
              stackTrace: err instanceof Error ? err.stack : undefined,
            },
            usage: {
              durationMs: 0,
            },
            flushedMetadata: await runMetadataManager.stopAndReturnLastFlush(),
          },
        });
      }
    },
    PRELOAD_TASK: async ({ taskId, env }) => {
      const startedAt = performance.now();

      try {
        populateEnv(env, { override: true, previousEnv: _lastEnv });
        _lastEnv = env;

        const { workerManifest } = await bootstrap();
        const taskManifest = workerManifest.tasks.find((t) => t.id === taskId);

        if (!taskManifest) {
          return { ok: false, durationMs: 0, error: "task not in the worker manifest" };
        }

        if (!resourceCatalog.getTask(taskId)) {
          await importTaskFiles(workerManifest, taskManifest);
          process.title = `trigger-dev-worker: ${taskId}`;
        }

        const durationMs = performance.now() - startedAt;
        _preloaded = { taskId, durationMs };
        console.log(`Preloaded task ${taskId} [${taskManifest.entryPoint}] in ${durationMs}ms`);

        return { ok: true, durationMs };
      } catch (err) {
        console.error(`Failed to preload task ${taskId}`, err);

        return {
          ok: false,
          durationMs: performance.now() - startedAt,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    CANCEL: async ({ timeoutInMs }) => {
      _isCancelled = true;
      _cancelController.abort("run cancelled");
      await callCancelHooks(timeoutInMs);
      if (_executionMeasurement) {
        usage.stop(_executionMeasurement);
      }
      await flushAll(timeoutInMs);
    },
    FLUSH: async ({ timeoutInMs, disableContext }) => {
      await flushAll(timeoutInMs);
      if (disableContext) {
        taskContext.disable();
      }
    },
    RESOLVE_WAITPOINT: async ({ waitpoint }) => {
      _sharedWorkerRuntime?.resolveWaitpoints([waitpoint]);
    },
    UPDATE_RUN_TOKEN: async (update) => ({ installed: installRunToken(_execution, update) }),
    UPDATE_TELEMETRY_TOKEN: async (update) => ({
      installed: installTelemetryToken(_execution, update),
    }),
    UPDATE_USAGE_JWT: async (update) => ({
      installed: installUsageJwt(_execution, _prodUsageManager, update),
    }),
  },
});

async function callCancelHooks(timeoutInMs: number = 10_000) {
  const now = performance.now();

  try {
    await Promise.race([lifecycleHooks.callOnCancelHookListeners(), setTimeout(timeoutInMs)]);
  } finally {
    const duration = performance.now() - now;

    console.log(`Called cancel hooks in ${duration}ms`);
  }
}

async function flushAll(timeoutInMs: number = 10_000) {
  const now = performance.now();

  const { promise, resolve } = promiseWithResolvers<void>();

  _lastFlushPromise = promise;

  const results = await Promise.allSettled([
    flushUsage(timeoutInMs),
    flushTracingSDK(timeoutInMs),
    flushMetadata(timeoutInMs),
  ]);

  const successfulFlushes = results
    .filter((result) => result.status === "fulfilled")
    .map((result) => result.value.flushed);
  const failedFlushes = ["usage", "tracingSDK", "runMetadata"].filter(
    (flushed) => !successfulFlushes.includes(flushed)
  );

  if (failedFlushes.length > 0) {
    console.error(`Failed to flush ${failedFlushes.join(", ")}`);
  }

  const errorMessages = results
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);

  if (errorMessages.length > 0) {
    console.error(errorMessages.join("\n"));
  }

  for (const flushed of successfulFlushes) {
    console.log(`Flushed ${flushed} successfully`);
  }

  const duration = performance.now() - now;

  console.log(`Flushed all in ${duration}ms`);

  // Resolve the last flush promise
  resolve();
}

async function flushUsage(timeoutInMs: number = 10_000) {
  const now = performance.now();

  await Promise.race([usage.flush(), setTimeout(timeoutInMs)]);

  const duration = performance.now() - now;

  console.log(`Flushed usage in ${duration}ms`);

  return {
    flushed: "usage",
    durationMs: duration,
  };
}

async function flushTracingSDK(timeoutInMs: number = 10_000) {
  const now = performance.now();

  await Promise.race([_tracingSDK?.flush(), setTimeout(timeoutInMs)]);

  const duration = performance.now() - now;

  console.log(`Flushed tracingSDK in ${duration}ms`);

  return {
    flushed: "tracingSDK",
    durationMs: duration,
  };
}

async function flushMetadata(timeoutInMs: number = 10_000) {
  const now = performance.now();

  await Promise.race([runMetadataManager?.flush(), setTimeout(timeoutInMs)]);

  const duration = performance.now() - now;

  console.log(`Flushed runMetadata in ${duration}ms`);

  return {
    flushed: "runMetadata",
    durationMs: duration,
  };
}

function initializeUsageManager({
  usageIntervalMs,
  usageEventUrl,
  triggerJWT,
  retryAmbiguousReports,
}: {
  usageIntervalMs?: string;
  usageEventUrl?: string;
  triggerJWT?: string;
  retryAmbiguousReports?: boolean;
}) {
  const devUsageManager = new DevUsageManager();
  const prodUsageManager = new ProdUsageManager(devUsageManager, {
    heartbeatIntervalMs: usageIntervalMs ? parseInt(usageIntervalMs, 10) : undefined,
    url: usageEventUrl,
    jwt: triggerJWT,
    retryAmbiguousReports,
  });

  _prodUsageManager = prodUsageManager;
  usage.setGlobalUsageManager(prodUsageManager);
  timeout.setGlobalManager(new UsageTimeoutManager(devUsageManager));

  // Register listener to send IPC message when max duration is exceeded
  timeout.registerListener(async (maxDurationInSeconds, elapsedTimeInSeconds) => {
    console.log(
      `[${new Date().toISOString()}] Max duration exceeded: ${maxDurationInSeconds}s, elapsed: ${elapsedTimeInSeconds}s`
    );
    await zodIpc.send("MAX_DURATION_EXCEEDED", {
      maxDurationInSeconds,
      elapsedTimeInSeconds,
    });
  });

  return prodUsageManager;
}

_sharedWorkerRuntime = new SharedRuntimeManager(zodIpc, true);
runtime.setGlobalRuntimeManager(_sharedWorkerRuntime);

process.title = "trigger-managed-worker";

standardHeartbeatsManager.registerListener(async (id) => {
  await zodIpc.send("TASK_HEARTBEAT", { id });
});

console.log(`[${new Date().toISOString()}] Executor started`);

// The image build starts the worker once in this mode, so Node writes its compile cache for the
// modules a run imports (the config and the task files, which indexing already imports), then exits
if (getEnvVar("TRIGGER_FILL_COMPILE_CACHE") === "1") {
  await fillCompileCache();
}

async function fillCompileCache() {
  try {
    const workerManifest = await loadWorkerManifest();

    resourceCatalog.registerWorkerManifest(workerManifest);

    await importConfig(normalizeImportPath(workerManifest.configPath));

    // The init file is left out: it runs user setup that belongs to a run, not to the build
    for (const task of workerManifest.tasks) {
      resourceCatalog.setCurrentFileContext(task.filePath, task.entryPoint);
      await import(normalizeImportPath(task.entryPoint));
      resourceCatalog.clearCurrentFileContext();
    }

    nodeModule.flushCompileCache?.();
    process.exit(0);
  } catch (error) {
    console.error("Failed to fill the compile cache", error);
    process.exit(1);
  }
}

// A host can start the worker this way, with no env and no network, to prime a snapshot of the
// image with what a run's cold start loads. It never runs a task or the init file.
const warmupFlagIndex = process.argv.indexOf(WARMUP_FLAG);
if (warmupFlagIndex !== -1) {
  await warmup(process.argv[warmupFlagIndex + 1]);
}

async function warmup(cwd: string | undefined) {
  const fail = (error: unknown) => {
    console.error("Warmup failed", error);
    process.exit(1);
  };

  // Fails closed: a hang, or an error a task file throws later, is a failed warmup
  globalThis.setTimeout(() => fail(new Error("Timed out")), WARMUP_TIMEOUT_MS);
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);

  try {
    if (!cwd) {
      throw new Error(`${WARMUP_FLAG} needs the directory that holds index.json`);
    }

    process.chdir(cwd);

    const { tracer, workerManifest } = await bootstrap();

    for (const task of workerManifest.tasks) {
      resourceCatalog.setCurrentFileContext(task.filePath, task.entryPoint);
      await import(workerImportPath(workerManifest, task.entryPoint));
      resourceCatalog.clearCurrentFileContext();
    }

    // A small run without user code: a span, and a payload and output through the IO helpers
    await tracer.startActiveSpan("warmup", async () => {
      await parsePacket(await stringifyIO({ warmup: true, at: new Date() }));
    });

    // A rejection a task file left queued only reaches the handler on a later turn
    await new Promise((resolve) => setImmediate(resolve));

    process.exit(0);
  } catch (error) {
    fail(error);
  }
}
