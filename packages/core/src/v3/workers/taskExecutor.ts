import type { Context } from "@opentelemetry/api";
import { context, SpanKind } from "@opentelemetry/api";
import { promiseWithResolvers } from "../../utils.js";
import type { ApiError, RateLimitError } from "../apiClient/errors.js";
import type { ConsoleInterceptor } from "../consoleInterceptor.js";
import {
  isCompleteTaskWithOutput,
  isInternalError,
  parseError,
  sanitizeError,
  TaskPayloadParsedError,
} from "../errors.js";
import {
  accessoryAttributes,
  attemptKey,
  flattenAttributes,
  inputStreams,
  lifecycleHooks,
  OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT,
  runMetadata,
  sessionStreams,
  traceContext,
  waitUntil,
} from "../index.js";
import type {
  AnyOnMiddlewareHookFunction,
  RegisteredHookFunction,
  TaskCompleteResult,
  TaskInitOutput,
  TaskWait,
} from "../lifecycleHooks/types.js";
import type { TracingSDK } from "../otel/index.js";
import { recordSpanException } from "../otel/index.js";
import { runTimelineMetrics } from "../run-timeline-metrics-api.js";
import type {
  RetryOptions,
  TaskRunContext,
  TaskRunExecution,
  TaskRunExecutionResult,
  TaskRunExecutionRetry,
} from "../schemas/index.js";
import {
  BUFFER_ENVELOPE_PACKET_TYPE,
  BufferEnvelope,
  COLD_VARIANT,
  TaskRunErrorCodes,
  WARM_VARIANT,
} from "../schemas/index.js";
import { SemanticInternalAttributes } from "../semanticInternalAttributes.js";
import type { TriggerTracer } from "../tracer.js";
import { tryCatch } from "../tryCatch.js";
import type { HandleErrorModificationOptions, TaskMetadataWithFunctions } from "../types/index.js";
import {
  conditionallyExportPacket,
  conditionallyImportPacket,
  createPacketAttributes,
  type IOPacket,
  parsePacket,
  stringifyIO,
} from "../utils/ioSerialization.js";
import { calculateNextRetryDelay } from "../utils/retries.js";

export type TaskExecutorOptions = {
  tracingSDK: TracingSDK;
  tracer: TriggerTracer;
  consoleInterceptor: ConsoleInterceptor;
  retries?: {
    enabledInDev?: boolean;
    default?: RetryOptions;
  };
  isWarmStart?: boolean;
  executionCount?: number;
};

export class TaskExecutor {
  private _tracingSDK: TracingSDK;
  private _tracer: TriggerTracer;
  private _consoleInterceptor: ConsoleInterceptor;
  private _retries:
    | {
        enabledInDev?: boolean;
        default?: RetryOptions;
      }
    | undefined;
  private _isWarmStart: boolean | undefined;
  private _executionCount: number | undefined;

  constructor(
    public task: TaskMetadataWithFunctions,
    options: TaskExecutorOptions
  ) {
    this._tracingSDK = options.tracingSDK;
    this._tracer = options.tracer;
    this._consoleInterceptor = options.consoleInterceptor;
    this._retries = options.retries;
    this._isWarmStart = options.isWarmStart;
    this._executionCount = options.executionCount;
  }

  async execute(
    execution: TaskRunExecution,
    ctx: TaskRunContext,
    signal: AbortSignal
  ): Promise<{ result: TaskRunExecutionResult }> {
    const attemptMessage = `Attempt ${execution.attempt.number}`;

    const originalPacket = {
      data: execution.run.payload,
      dataType: execution.run.payloadType,
    };

    if (execution.run.metadata) {
      runMetadata.enterWithMetadata(execution.run.metadata);
    }

    const result = await this._tracer.startActiveSpan(
      attemptMessage,
      async (span) => {
        const attemptContext = context.active();

        return await this._consoleInterceptor.intercept(console, async () => {
          let parsedPayload: any;
          let initOutput: any;

          const [inputError, payloadResult] = await tryCatch(
            runTimelineMetrics.measureMetric("trigger.dev/execution", "payload", async () => {
              const payloadPacket = await conditionallyImportPacket(
                originalPacket,
                this._tracer,
                undefined,
                { runId: execution.run.id, field: "payload" }
              );
              if (this.task.triggerSource === "buffer") {
                return await this.#importBufferedItems(payloadPacket);
              }
              return await parsePacket(payloadPacket);
            })
          );

          if (inputError) {
            recordSpanException(span, inputError);
            return this.#internalErrorResult(
              execution,
              TaskRunErrorCodes.TASK_INPUT_ERROR,
              inputError
            );
          }

          const [parsePayloadError, parsedPayloadResult] = await tryCatch(
            this.#parsePayload(payloadResult)
          );

          if (parsePayloadError) {
            recordSpanException(span, parsePayloadError);
            return this.#internalErrorResult(
              execution,
              TaskRunErrorCodes.TASK_INPUT_ERROR,
              parsePayloadError,
              true
            );
          }

          parsedPayload = parsedPayloadResult;

          lifecycleHooks.registerOnWaitHookListener(async (wait) => {
            await this.#callOnWaitFunctions(wait, parsedPayload, ctx, initOutput, signal);
          });

          lifecycleHooks.registerOnResumeHookListener(async (wait) => {
            await this.#callOnResumeFunctions(wait, parsedPayload, ctx, initOutput, signal);
          });

          const {
            promise: runPromise,
            resolve: runResolve,
            reject: runReject,
          } = promiseWithResolvers<void>();

          // Make sure the run promise does not cause unhandled promise rejections
          runPromise.catch(() => {});

          lifecycleHooks.registerOnCancelHookListener(async () => {
            await this.#callOnCancelFunctions(
              runPromise,
              parsedPayload,
              ctx,
              initOutput,
              signal,
              attemptContext
            );
          });

          const executeTask = async (payload: any) => {
            const [runError, output] = await tryCatch(
              (async () => {
                initOutput = await this.#callInitFunctions(payload, ctx, signal);

                if (execution.attempt.number === 1) {
                  await this.#callOnStartFunctions(payload, ctx, initOutput, signal);
                }

                await this.#callOnStartAttemptFunctions(payload, ctx, signal);

                try {
                  return await this.#callRun(payload, ctx, initOutput, signal);
                } catch (error) {
                  if (isCompleteTaskWithOutput(error)) {
                    return error.output;
                  }

                  throw error;
                }
              })()
            );

            if (runError) {
              runReject(runError);

              const [handleErrorError, handleErrorResult] = await tryCatch(
                this.#handleError(execution, runError, payload, ctx, initOutput, signal)
              );

              if (handleErrorError) {
                recordSpanException(span, handleErrorError);
                return this.#internalErrorResult(
                  execution,
                  TaskRunErrorCodes.HANDLE_ERROR_ERROR,
                  handleErrorError
                );
              }

              recordSpanException(span, handleErrorResult.error ?? runError);

              if (handleErrorResult.status !== "retry") {
                await this.#callOnFailureFunctions(
                  payload,
                  handleErrorResult.error ?? runError,
                  ctx,
                  initOutput,
                  signal
                );

                await this.#callOnCompleteFunctions(
                  payload,
                  { ok: false, error: handleErrorResult.error ?? runError },
                  ctx,
                  initOutput,
                  signal
                );
              }

              await this.#cleanupAndWaitUntil(payload, ctx, initOutput, signal);

              return {
                id: execution.run.id,
                ok: false,
                error: sanitizeError(
                  handleErrorResult.error
                    ? parseError(handleErrorResult.error)
                    : parseError(runError)
                ),
                retry: handleErrorResult.status === "retry" ? handleErrorResult.retry : undefined,
                skippedRetrying: handleErrorResult.status === "skipped",
              } satisfies TaskRunExecutionResult;
            }

            runResolve(output);

            const [outputError, stringifiedOutput] = await tryCatch(stringifyIO(output));

            if (outputError) {
              recordSpanException(span, outputError);
              await this.#cleanupAndWaitUntil(payload, ctx, initOutput, signal);

              return this.#internalErrorResult(
                execution,
                TaskRunErrorCodes.TASK_OUTPUT_ERROR,
                outputError
              );
            }

            const [exportError, finalOutput] = await tryCatch(
              conditionallyExportPacket(
                stringifiedOutput,
                `${attemptKey(ctx)}/output`,
                this._tracer
              )
            );

            if (exportError) {
              recordSpanException(span, exportError);
              await this.#cleanupAndWaitUntil(payload, ctx, initOutput, signal);

              return this.#internalErrorResult(
                execution,
                TaskRunErrorCodes.TASK_OUTPUT_ERROR,
                exportError
              );
            }

            const [attrError, attributes] = await tryCatch(
              createPacketAttributes(
                finalOutput,
                SemanticInternalAttributes.OUTPUT,
                SemanticInternalAttributes.OUTPUT_TYPE
              )
            );

            if (!attrError && attributes) {
              span.setAttributes(attributes);
            }

            await this.#callOnSuccessFunctions(payload, output, ctx, initOutput, signal);
            await this.#callOnCompleteFunctions(
              payload,
              { ok: true, data: output },
              ctx,
              initOutput,
              signal
            );

            await this.#cleanupAndWaitUntil(payload, ctx, initOutput, signal);

            return {
              ok: true,
              id: execution.run.id,
              output: finalOutput.data,
              outputType: finalOutput.dataType,
            } satisfies TaskRunExecutionResult;
          };

          const globalMiddlewareHooks = lifecycleHooks.getGlobalMiddlewareHooks();
          const taskMiddlewareHook = lifecycleHooks.getTaskMiddlewareHook(this.task.id);

          const middlewareHooks = [
            ...globalMiddlewareHooks,
            taskMiddlewareHook ? { id: this.task.id, fn: taskMiddlewareHook } : undefined,
          ].filter(Boolean) as RegisteredHookFunction<AnyOnMiddlewareHookFunction>[];

          return await this.#executeTaskWithMiddlewareHooks(
            parsedPayload,
            ctx,
            execution,
            middlewareHooks,
            executeTask,
            signal
          );
        });
      },
      {
        kind: SpanKind.CONSUMER,
        attributes: {
          [SemanticInternalAttributes.STYLE_ICON]: "attempt",
          [SemanticInternalAttributes.ENTITY_TYPE]: "attempt",
          [SemanticInternalAttributes.SPAN_ATTEMPT]: true,
          ...(execution.attempt.number === 1
            ? runTimelineMetrics.convertMetricsToSpanAttributes()
            : {}),
          [SemanticInternalAttributes.STYLE_VARIANT]: this._isWarmStart
            ? WARM_VARIANT
            : COLD_VARIANT,
          ...(typeof this._executionCount === "number"
            ? {
                [SemanticInternalAttributes.ATTEMPT_EXECUTION_COUNT]: this._executionCount,
              }
            : {}),
        },
        events:
          execution.attempt.number === 1
            ? runTimelineMetrics.convertMetricsToSpanEvents()
            : undefined,
      },
      traceContext.extractContext()
    );

    return { result };
  }

  async #executeTaskWithMiddlewareHooks(
    payload: unknown,
    ctx: TaskRunContext,
    execution: TaskRunExecution,
    hooks: RegisteredHookFunction<AnyOnMiddlewareHookFunction>[],
    executeTask: (payload: unknown) => Promise<TaskRunExecutionResult>,
    signal: AbortSignal
  ) {
    let output: any;
    let executeError: unknown;

    const runner = hooks.reduceRight(
      (next, hook) => {
        return async () => {
          await this._tracer.startActiveSpan(
            "middleware()",
            async (span) => {
              await hook.fn({ payload, ctx, signal, task: this.task.id, next });
            },
            {
              attributes: {
                [SemanticInternalAttributes.STYLE_ICON]: "task-middleware",
                ...this.#lifecycleHookAccessoryAttributes(hook.name),
              },
            }
          );
        };
      },
      async () => {
        const [error, result] = await tryCatch(executeTask(payload));
        if (error) {
          executeError = error;
        } else {
          output = result;
        }
      }
    );

    const [runnerError] = await tryCatch(runner());
    if (runnerError) {
      return this.#internalErrorResult(
        execution,
        TaskRunErrorCodes.TASK_MIDDLEWARE_ERROR,
        runnerError
      );
    }

    if (executeError) {
      throw executeError;
    }

    return output;
  }

  async #callRun(payload: unknown, ctx: TaskRunContext, init: unknown, signal: AbortSignal) {
    const runFn = this.task.fns.run;

    if (!runFn) {
      throw new Error("Task does not have a run function");
    }

    return runTimelineMetrics.measureMetric("trigger.dev/execution", "run", async () => {
      return await this._tracer.startActiveSpan(
        "run()",
        async (span) => {
          // maxDuration is now enforced by killing the process, not by Promise.race
          // The signal is still passed to runFn for cancellation and other abort conditions
          return await runFn(payload, { ctx, init, signal });
        },
        {
          attributes: { [SemanticInternalAttributes.STYLE_ICON]: "task-fn-run" },
        }
      );
    });
  }

  async #callOnWaitFunctions(
    wait: TaskWait,
    payload: unknown,
    ctx: TaskRunContext,
    initOutput: TaskInitOutput,
    signal: AbortSignal
  ) {
    const globalWaitHooks = lifecycleHooks.getGlobalWaitHooks();
    const taskWaitHook = lifecycleHooks.getTaskWaitHook(this.task.id);

    if (globalWaitHooks.length === 0 && !taskWaitHook) {
      return;
    }

    const _result = await runTimelineMetrics.measureMetric(
      "trigger.dev/execution",
      "onWait",
      async () => {
        for (const hook of globalWaitHooks) {
          const [hookError] = await tryCatch(
            this._tracer.startActiveSpan(
              "onWait()",
              async (span) => {
                await hook.fn({ payload, ctx, signal, task: this.task.id, wait, init: initOutput });
              },
              {
                attributes: {
                  [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onWait",
                  [SemanticInternalAttributes.COLLAPSED]: true,
                  ...this.#lifecycleHookAccessoryAttributes(hook.name),
                },
              }
            )
          );

          if (hookError) {
            throw hookError;
          }
        }

        if (taskWaitHook) {
          const [hookError] = await tryCatch(
            this._tracer.startActiveSpan(
              "onWait()",
              async (span) => {
                await taskWaitHook({
                  payload,
                  ctx,
                  signal,
                  task: this.task.id,
                  wait,
                  init: initOutput,
                });
              },
              {
                attributes: {
                  [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onWait",
                  [SemanticInternalAttributes.COLLAPSED]: true,
                  ...this.#lifecycleHookAccessoryAttributes("task"),
                },
              }
            )
          );

          if (hookError) {
            throw hookError;
          }
        }
      }
    );
  }

  async #callOnCancelFunctions(
    runPromise: Promise<any>,
    payload: unknown,
    ctx: TaskRunContext,
    initOutput: TaskInitOutput,
    signal: AbortSignal,
    attemptContext: Context
  ) {
    const globalCancelHooks = lifecycleHooks.getGlobalCancelHooks();
    const taskCancelHook = lifecycleHooks.getTaskCancelHook(this.task.id);

    if (globalCancelHooks.length === 0 && !taskCancelHook) {
      return;
    }

    const _result = await runTimelineMetrics.measureMetric(
      "trigger.dev/execution",
      "onCancel",
      async () => {
        for (const hook of globalCancelHooks) {
          const [hookError] = await tryCatch(
            this._tracer.startActiveSpan(
              "onCancel()",
              async (span) => {
                await hook.fn({
                  payload,
                  ctx,
                  signal,
                  task: this.task.id,
                  init: initOutput,
                  runPromise,
                });
              },
              {
                attributes: {
                  [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onCancel",
                  [SemanticInternalAttributes.COLLAPSED]: true,
                  ...this.#lifecycleHookAccessoryAttributes(hook.name),
                },
              },
              attemptContext
            )
          );

          if (hookError) {
            throw hookError;
          }
        }

        if (taskCancelHook) {
          const [hookError] = await tryCatch(
            this._tracer.startActiveSpan(
              "onCancel()",
              async (span) => {
                await taskCancelHook({
                  payload,
                  ctx,
                  signal,
                  task: this.task.id,
                  init: initOutput,
                  runPromise,
                });
              },
              {
                attributes: {
                  [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onCancel",
                  [SemanticInternalAttributes.COLLAPSED]: true,
                  ...this.#lifecycleHookAccessoryAttributes("task"),
                },
              },
              attemptContext
            )
          );

          if (hookError) {
            throw hookError;
          }
        }
      }
    );
  }

  async #callOnResumeFunctions(
    wait: TaskWait,
    payload: unknown,
    ctx: TaskRunContext,
    initOutput: TaskInitOutput,
    signal: AbortSignal
  ) {
    const globalResumeHooks = lifecycleHooks.getGlobalResumeHooks();
    const taskResumeHook = lifecycleHooks.getTaskResumeHook(this.task.id);

    if (globalResumeHooks.length === 0 && !taskResumeHook) {
      return;
    }

    const _result = await runTimelineMetrics.measureMetric(
      "trigger.dev/execution",
      "onResume",
      async () => {
        for (const hook of globalResumeHooks) {
          const [hookError] = await tryCatch(
            this._tracer.startActiveSpan(
              "onResume()",
              async (span) => {
                await hook.fn({ payload, ctx, signal, task: this.task.id, wait, init: initOutput });
              },
              {
                attributes: {
                  [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onResume",
                  [SemanticInternalAttributes.COLLAPSED]: true,
                  ...this.#lifecycleHookAccessoryAttributes(hook.name),
                },
              }
            )
          );

          if (hookError) {
            throw hookError;
          }
        }

        if (taskResumeHook) {
          const [hookError] = await tryCatch(
            this._tracer.startActiveSpan(
              "onResume()",
              async (span) => {
                await taskResumeHook({
                  payload,
                  ctx,
                  signal,
                  task: this.task.id,
                  wait,
                  init: initOutput,
                });
              },
              {
                attributes: {
                  [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onResume",
                  [SemanticInternalAttributes.COLLAPSED]: true,
                  ...this.#lifecycleHookAccessoryAttributes("task"),
                },
              }
            )
          );

          if (hookError) {
            throw hookError;
          }
        }
      }
    );
  }

  async #callInitFunctions(payload: unknown, ctx: TaskRunContext, signal: AbortSignal) {
    const globalInitHooks = lifecycleHooks.getGlobalInitHooks();
    const taskInitHook = lifecycleHooks.getTaskInitHook(this.task.id);

    if (globalInitHooks.length === 0 && !taskInitHook) {
      return {};
    }

    const result = await runTimelineMetrics.measureMetric(
      "trigger.dev/execution",
      "init",
      async () => {
        // Store global hook results in an array
        const globalResults = [];
        for (const hook of globalInitHooks) {
          const [hookError, result] = await tryCatch(
            this._tracer.startActiveSpan(
              "init()",
              async (span) => {
                const result = await hook.fn({ payload, ctx, signal, task: this.task.id });

                if (result && typeof result === "object" && !Array.isArray(result)) {
                  span.setAttributes(
                    flattenAttributes(result, undefined, OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT)
                  );
                  return result;
                }

                return {};
              },
              {
                attributes: {
                  [SemanticInternalAttributes.STYLE_ICON]: "task-hook-init",
                  [SemanticInternalAttributes.COLLAPSED]: true,
                  ...this.#lifecycleHookAccessoryAttributes(hook.name),
                },
              }
            )
          );

          if (hookError) {
            throw hookError;
          }

          if (result && typeof result === "object" && !Array.isArray(result)) {
            globalResults.push(result);
          }
        }

        // Merge all global results into a single object
        const mergedGlobalResults = Object.assign({}, ...globalResults);

        if (taskInitHook) {
          const [hookError, taskResult] = await tryCatch(
            this._tracer.startActiveSpan(
              "init()",
              async (span) => {
                const result = await taskInitHook({ payload, ctx, signal, task: this.task.id });

                if (result && typeof result === "object" && !Array.isArray(result)) {
                  span.setAttributes(
                    flattenAttributes(result, undefined, OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT)
                  );
                  return result;
                }

                return {};
              },
              {
                attributes: {
                  [SemanticInternalAttributes.STYLE_ICON]: "task-hook-init",
                  [SemanticInternalAttributes.COLLAPSED]: true,
                  ...this.#lifecycleHookAccessoryAttributes("task"),
                },
              }
            )
          );

          if (hookError) {
            throw hookError;
          }

          // Only merge if taskResult is an object
          if (taskResult && typeof taskResult === "object" && !Array.isArray(taskResult)) {
            return { ...mergedGlobalResults, ...taskResult };
          }

          // If taskResult isn't an object, return global results
          return mergedGlobalResults;
        }

        return mergedGlobalResults;
      }
    );

    if (result && typeof result === "object" && !Array.isArray(result)) {
      return result;
    }

    return;
  }

  async #callOnSuccessFunctions(
    payload: unknown,
    output: any,
    ctx: TaskRunContext,
    initOutput: any,
    signal: AbortSignal
  ) {
    const globalSuccessHooks = lifecycleHooks.getGlobalSuccessHooks();
    const taskSuccessHook = lifecycleHooks.getTaskSuccessHook(this.task.id);

    if (globalSuccessHooks.length === 0 && !taskSuccessHook) {
      return;
    }

    return await runTimelineMetrics.measureMetric("trigger.dev/execution", "success", async () => {
      for (const hook of globalSuccessHooks) {
        await tryCatch(
          this._tracer.startActiveSpan(
            "onSuccess()",
            async (span) => {
              await hook.fn({
                payload,
                output,
                ctx,
                signal,
                task: this.task.id,
                init: initOutput,
              });
            },
            {
              attributes: {
                [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onSuccess",
                [SemanticInternalAttributes.COLLAPSED]: true,
                ...this.#lifecycleHookAccessoryAttributes(hook.name),
              },
            }
          )
        );
      }

      if (taskSuccessHook) {
        await tryCatch(
          this._tracer.startActiveSpan(
            "onSuccess()",
            async (span) => {
              await taskSuccessHook({
                payload,
                output,
                ctx,
                signal,
                task: this.task.id,
                init: initOutput,
              });
            },
            {
              attributes: {
                [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onSuccess",
                [SemanticInternalAttributes.COLLAPSED]: true,
                ...this.#lifecycleHookAccessoryAttributes("task"),
              },
            }
          )
        );
      }
    });
  }

  async #callOnFailureFunctions(
    payload: unknown,
    error: unknown,
    ctx: TaskRunContext,
    initOutput: any,
    signal: AbortSignal
  ) {
    const globalFailureHooks = lifecycleHooks.getGlobalFailureHooks();
    const taskFailureHook = lifecycleHooks.getTaskFailureHook(this.task.id);

    if (globalFailureHooks.length === 0 && !taskFailureHook) {
      return;
    }

    return await runTimelineMetrics.measureMetric("trigger.dev/execution", "failure", async () => {
      for (const hook of globalFailureHooks) {
        await tryCatch(
          this._tracer.startActiveSpan(
            "onFailure()",
            async (span) => {
              await hook.fn({
                payload,
                error,
                ctx,
                signal,
                task: this.task.id,
                init: initOutput,
              });
            },
            {
              attributes: {
                [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onFailure",
                [SemanticInternalAttributes.COLLAPSED]: true,
                ...this.#lifecycleHookAccessoryAttributes(hook.name),
              },
            }
          )
        );
      }

      if (taskFailureHook) {
        await tryCatch(
          this._tracer.startActiveSpan(
            "onFailure()",
            async (span) => {
              await taskFailureHook({
                payload,
                error,
                ctx,
                signal,
                task: this.task.id,
                init: initOutput,
              });
            },
            {
              attributes: {
                [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onFailure",
                [SemanticInternalAttributes.COLLAPSED]: true,
                ...this.#lifecycleHookAccessoryAttributes("task"),
              },
            }
          )
        );
      }
    });
  }

  /**
   * A buffered task's payload is an envelope of item packets. Each item is imported (offloaded
   * items are downloaded) and parsed on its own, in append order. A run started with
   * `tasks.trigger()` has a plain payload: it runs at once with an array of that one item.
   */
  async #importBufferedItems(packet: IOPacket): Promise<unknown[]> {
    if (packet.dataType !== BUFFER_ENVELOPE_PACKET_TYPE) {
      return [await parsePacket(packet)];
    }
    if (!packet.data) {
      return [];
    }

    // Items are always inline: the server refuses any item over 128KB.
    const envelope = BufferEnvelope.parse(JSON.parse(packet.data));
    return await Promise.all(
      // parsePacket reads empty data as no payload, but an item is never absent: it's "".
      envelope.items.map((item) =>
        item.data === "" && item.dataType === "text/plain" ? "" : parsePacket(item)
      )
    );
  }

  async #parsePayload(payload: unknown) {
    if (!this.task.fns.parsePayload) {
      return payload;
    }

    if (this.task.triggerSource === "buffer") {
      const parse = this.task.fns.parsePayload;
      const items = Array.isArray(payload) ? payload : [];
      const parsed: unknown[] = [];
      for (const [index, item] of items.entries()) {
        // Async so a schema that throws synchronously still gets the item index.
        const [parseError, result] = await tryCatch((async () => parse(item))());
        if (parseError) {
          throw new TaskPayloadParsedError(
            new Error(
              `Item ${index} of the buffered window failed to parse: ${
                parseError instanceof Error ? parseError.message : String(parseError)
              }`
            )
          );
        }
        parsed.push(result);
      }
      return parsed;
    }

    const [parseError, result] = await tryCatch(this.task.fns.parsePayload(payload));
    if (parseError) {
      throw new TaskPayloadParsedError(parseError);
    }
    return result;
  }

  async #callOnStartFunctions(
    payload: unknown,
    ctx: TaskRunContext,
    initOutput: any,
    signal: AbortSignal
  ) {
    const globalStartHooks = lifecycleHooks.getGlobalStartHooks();
    const taskStartHook = lifecycleHooks.getTaskStartHook(this.task.id);

    if (globalStartHooks.length === 0 && !taskStartHook) {
      return;
    }

    return await runTimelineMetrics.measureMetric("trigger.dev/execution", "start", async () => {
      for (const hook of globalStartHooks) {
        const [hookError] = await tryCatch(
          this._tracer.startActiveSpan(
            "onStart()",
            async (span) => {
              await hook.fn({ payload, ctx, signal, task: this.task.id, init: initOutput });
            },
            {
              attributes: {
                [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                [SemanticInternalAttributes.COLLAPSED]: true,
                ...this.#lifecycleHookAccessoryAttributes(hook.name),
              },
            }
          )
        );

        if (hookError) {
          throw hookError;
        }
      }

      if (taskStartHook) {
        const [hookError] = await tryCatch(
          this._tracer.startActiveSpan(
            "onStart()",
            async (span) => {
              await taskStartHook({
                payload,
                ctx,
                signal,
                task: this.task.id,
                init: initOutput,
              });
            },
            {
              attributes: {
                [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStart",
                [SemanticInternalAttributes.COLLAPSED]: true,
                ...this.#lifecycleHookAccessoryAttributes("task"),
              },
            }
          )
        );

        if (hookError) {
          throw hookError;
        }
      }
    });
  }

  async #callOnStartAttemptFunctions(payload: unknown, ctx: TaskRunContext, signal: AbortSignal) {
    const globalStartHooks = lifecycleHooks.getGlobalStartAttemptHooks();
    const taskStartHook = lifecycleHooks.getTaskStartAttemptHook(this.task.id);

    if (globalStartHooks.length === 0 && !taskStartHook) {
      return;
    }

    return await runTimelineMetrics.measureMetric(
      "trigger.dev/execution",
      "startAttempt",
      async () => {
        for (const hook of globalStartHooks) {
          const [hookError] = await tryCatch(
            this._tracer.startActiveSpan(
              "onStartAttempt()",
              async (span) => {
                await hook.fn({ payload, ctx, signal, task: this.task.id });
              },
              {
                attributes: {
                  [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStartAttempt",
                  [SemanticInternalAttributes.COLLAPSED]: true,
                  ...this.#lifecycleHookAccessoryAttributes(hook.name),
                },
              }
            )
          );

          if (hookError) {
            throw hookError;
          }
        }

        if (taskStartHook) {
          const [hookError] = await tryCatch(
            this._tracer.startActiveSpan(
              "onStartAttempt()",
              async (span) => {
                await taskStartHook({
                  payload,
                  ctx,
                  signal,
                  task: this.task.id,
                });
              },
              {
                attributes: {
                  [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onStartAttempt",
                  [SemanticInternalAttributes.COLLAPSED]: true,
                  ...this.#lifecycleHookAccessoryAttributes("task"),
                },
              }
            )
          );

          if (hookError) {
            throw hookError;
          }
        }
      }
    );
  }

  async #cleanupAndWaitUntil(
    payload: unknown,
    ctx: TaskRunContext,
    initOutput: any,
    signal: AbortSignal
  ) {
    await this.#callCleanupFunctions(payload, ctx, initOutput, signal);
    inputStreams.clearHandlers();
    sessionStreams.clearHandlers();
    await this.#blockForWaitUntil();
  }

  async #callCleanupFunctions(
    payload: unknown,
    ctx: TaskRunContext,
    initOutput: any,
    signal: AbortSignal
  ) {
    const globalCleanupHooks = lifecycleHooks.getGlobalCleanupHooks();
    const taskCleanupHook = lifecycleHooks.getTaskCleanupHook(this.task.id);

    if (globalCleanupHooks.length === 0 && !taskCleanupHook) {
      return;
    }

    return await runTimelineMetrics.measureMetric("trigger.dev/execution", "cleanup", async () => {
      for (const hook of globalCleanupHooks) {
        const [hookError] = await tryCatch(
          this._tracer.startActiveSpan(
            "cleanup()",
            async (span) => {
              await hook.fn({
                payload,
                ctx,
                signal,
                task: this.task.id,
                init: initOutput,
              });
            },
            {
              attributes: {
                [SemanticInternalAttributes.STYLE_ICON]: "task-hook-cleanup",
                [SemanticInternalAttributes.COLLAPSED]: true,
                ...this.#lifecycleHookAccessoryAttributes(hook.name),
              },
            }
          )
        );

        if (hookError) {
          throw hookError;
        }
      }

      if (taskCleanupHook) {
        const [hookError] = await tryCatch(
          this._tracer.startActiveSpan(
            "cleanup()",
            async (span) => {
              await taskCleanupHook({
                payload,
                ctx,
                signal,
                task: this.task.id,
                init: initOutput,
              });
            },
            {
              attributes: {
                [SemanticInternalAttributes.STYLE_ICON]: "task-hook-cleanup",
                [SemanticInternalAttributes.COLLAPSED]: true,
                ...this.#lifecycleHookAccessoryAttributes("task"),
              },
            }
          )
        );

        if (hookError) {
          throw hookError;
        }
      }
    });
  }

  async #blockForWaitUntil() {
    if (!waitUntil.requiresResolving()) {
      return;
    }

    return this._tracer.startActiveSpan(
      "waitUntil",
      async (span) => {
        return await waitUntil.blockUntilSettled();
      },
      {
        attributes: {
          [SemanticInternalAttributes.STYLE_ICON]: "tabler-clock",
          [SemanticInternalAttributes.COLLAPSED]: true,
        },
      }
    );
  }

  async #handleError(
    execution: TaskRunExecution,
    error: unknown,
    payload: any,
    ctx: TaskRunContext,
    init: TaskInitOutput,
    signal: AbortSignal
  ): Promise<
    | { status: "retry"; retry: TaskRunExecutionRetry; error?: unknown }
    | { status: "skipped"; error?: unknown }
    | { status: "noop"; error?: unknown }
  > {
    const retriesConfig = this._retries;
    const retry = this.task.retry ?? retriesConfig?.default;

    // Early exit conditions that prevent retrying
    if (isInternalError(error) && error.skipRetrying) {
      return { status: "skipped", error };
    }

    if (
      error instanceof Error &&
      (error.name === "AbortTaskRunError" || error.name === "TaskPayloadParsedError")
    ) {
      return { status: "skipped" };
    }

    // Check for unretryable API errors (client errors except 408 and 429)
    if (
      error instanceof Error &&
      error.name === "TriggerApiError" &&
      "status" in error &&
      typeof error.status === "number"
    ) {
      const status = error.status;
      if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        return { status: "skipped", error };
      }
    }

    // Calculate default retry delay if retry config exists
    let defaultDelay: number | undefined;
    if (retry) {
      if (execution.run.maxAttempts) {
        retry.maxAttempts = Math.max(execution.run.maxAttempts, 1);
      }

      defaultDelay = calculateNextRetryDelay(retry, execution.attempt.number);

      // Handle rate limit errors
      if (
        defaultDelay &&
        error instanceof Error &&
        error.name === "TriggerApiError" &&
        (error as ApiError).status === 429
      ) {
        const rateLimitError = error as RateLimitError;
        const rateLimitDelay = rateLimitError.millisecondsUntilReset;
        if (rateLimitDelay) {
          defaultDelay = rateLimitDelay;
        }
      }
    }

    const defaultRetryResult =
      typeof defaultDelay === "undefined"
        ? { status: "noop" as const }
        : {
            status: "retry" as const,
            retry: { timestamp: Date.now() + defaultDelay, delay: defaultDelay },
          };

    // Check if retries are enabled in dev environment
    if (
      execution.environment.type === "DEVELOPMENT" &&
      typeof retriesConfig?.enabledInDev === "boolean" &&
      !retriesConfig.enabledInDev
    ) {
      return { status: "skipped" };
    }

    const taskCatchErrorHook = lifecycleHooks.getTaskCatchErrorHook(this.task.id);
    const globalCatchErrorHooks = lifecycleHooks.getGlobalCatchErrorHooks();

    if (globalCatchErrorHooks.length === 0 && !taskCatchErrorHook) {
      return defaultRetryResult;
    }

    return this._tracer.startActiveSpan(
      "catchError",
      async (span) => {
        // Try task-specific catch error hook first
        if (taskCatchErrorHook) {
          const result = await taskCatchErrorHook({
            payload,
            error,
            ctx,
            init,
            retry,
            retryDelayInMs: defaultDelay,
            retryAt: defaultDelay ? new Date(Date.now() + defaultDelay) : undefined,
            signal,
            task: this.task.id,
          });

          if (result) {
            return this.#processHandleErrorResult(result, execution.attempt.number, defaultDelay);
          }
        }

        // Try global catch error hooks in order
        for (const hook of globalCatchErrorHooks) {
          const result = await hook.fn({
            payload,
            error,
            ctx,
            init,
            retry,
            retryDelayInMs: defaultDelay,
            retryAt: defaultDelay ? new Date(Date.now() + defaultDelay) : undefined,
            signal,
            task: this.task.id,
          });

          if (result) {
            return this.#processHandleErrorResult(result, execution.attempt.number, defaultDelay);
          }
        }

        // If no hooks handled the error, use default retry behavior
        return defaultRetryResult;
      },
      {
        attributes: {
          [SemanticInternalAttributes.STYLE_ICON]: "task-hook-catchError",
          [SemanticInternalAttributes.COLLAPSED]: true,
        },
      }
    );
  }

  // Helper method to process handle error results
  #processHandleErrorResult(
    result: HandleErrorModificationOptions,
    attemptNumber: number,
    defaultDelay?: number
  ):
    | { status: "retry"; retry: TaskRunExecutionRetry; error?: unknown }
    | { status: "skipped"; error?: unknown }
    | { status: "noop"; error?: unknown } {
    if (result.skipRetrying) {
      return { status: "skipped", error: result.error };
    }

    if (typeof result.retryAt !== "undefined") {
      return {
        status: "retry",
        retry: {
          timestamp: result.retryAt.getTime(),
          delay: Math.max(0, result.retryAt.getTime() - Date.now()),
        },
        error: result.error,
      };
    }

    if (typeof result.retryDelayInMs === "number") {
      return {
        status: "retry",
        retry: {
          timestamp: Date.now() + result.retryDelayInMs,
          delay: result.retryDelayInMs,
        },
        error: result.error,
      };
    }

    if (result.retry && typeof result.retry === "object") {
      const delay = calculateNextRetryDelay(result.retry, attemptNumber);

      return typeof delay === "undefined"
        ? { status: "noop", error: result.error }
        : {
            status: "retry",
            retry: { timestamp: Date.now() + delay, delay },
            error: result.error,
          };
    }

    return { status: "noop", error: result.error };
  }

  async #callOnCompleteFunctions(
    payload: unknown,
    result: TaskCompleteResult<unknown>,
    ctx: TaskRunContext,
    initOutput: any,
    signal: AbortSignal
  ) {
    const globalCompleteHooks = lifecycleHooks.getGlobalCompleteHooks();
    const taskCompleteHook = lifecycleHooks.getTaskCompleteHook(this.task.id);

    if (globalCompleteHooks.length === 0 && !taskCompleteHook) {
      return;
    }

    return await runTimelineMetrics.measureMetric("trigger.dev/execution", "complete", async () => {
      for (const hook of globalCompleteHooks) {
        await tryCatch(
          this._tracer.startActiveSpan(
            "onComplete()",
            async (span) => {
              await hook.fn({
                payload,
                result,
                ctx,
                signal,
                task: this.task.id,
                init: initOutput,
              });
            },
            {
              attributes: {
                [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onComplete",
                [SemanticInternalAttributes.COLLAPSED]: true,
                ...this.#lifecycleHookAccessoryAttributes(hook.name),
              },
            }
          )
        );
      }

      if (taskCompleteHook) {
        await tryCatch(
          this._tracer.startActiveSpan(
            "onComplete()",
            async (span) => {
              await taskCompleteHook({
                payload,
                result,
                ctx,
                signal,
                task: this.task.id,
                init: initOutput,
              });
            },
            {
              attributes: {
                [SemanticInternalAttributes.STYLE_ICON]: "task-hook-onComplete",
                [SemanticInternalAttributes.COLLAPSED]: true,
                ...this.#lifecycleHookAccessoryAttributes("task"),
              },
            }
          )
        );
      }
    });
  }

  #internalErrorResult(
    execution: TaskRunExecution,
    code: TaskRunErrorCodes,
    error: unknown,
    skippedRetrying?: boolean
  ) {
    return {
      ok: false,
      id: execution.run.id,
      error: {
        type: "INTERNAL_ERROR",
        code,
        message:
          error instanceof Error
            ? `${error.name}: ${error.message}`
            : typeof error === "string"
              ? error
              : undefined,
        stackTrace: error instanceof Error ? error.stack : undefined,
      },
      skippedRetrying,
    } satisfies TaskRunExecutionResult;
  }

  #lifecycleHookAccessoryAttributes(name?: string) {
    return accessoryAttributes({
      items: [
        {
          text: name ?? "global",
          variant: "normal",
        },
      ],
      style: "codepath",
    });
  }
}
