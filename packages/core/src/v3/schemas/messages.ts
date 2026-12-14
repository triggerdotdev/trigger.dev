import { z } from "zod/v4";
import { ImportTaskFileErrors, WorkerManifest } from "./build.js";
import { TaskRunExecution, TaskRunExecutionResult } from "./common.js";
import { RunEngineVersionSchema, TaskRunExecutionMetrics } from "./schemas.js";
import { CompletedWaitpoint } from "./runEngine.js";
import { DebugLogPropertiesInput } from "../runEngineWorker/supervisor/schemas.js";
import type { ZodIssueLike } from "../types/schemas.js";

export const ServerBackgroundWorker = z.object({
  id: z.string(),
  version: z.string(),
  contentHash: z.string(),
  engine: RunEngineVersionSchema.optional(),
});

export type ServerBackgroundWorker = z.infer<typeof ServerBackgroundWorker>;

export const UncaughtExceptionMessage = z.object({
  version: z.literal("v1").default("v1"),
  error: z.object({
    name: z.string(),
    message: z.string(),
    stack: z.string().optional(),
  }),
  origin: z.enum(["uncaughtException", "unhandledRejection"]),
});

export const TaskMetadataFailedToParseData = z.object({
  version: z.literal("v1").default("v1"),
  tasks: z.unknown(),
  zodIssues: z.custom<ReadonlyArray<ZodIssueLike>>((v) => {
    return Array.isArray(v) && v.every((issue) => typeof issue === "object" && "message" in issue);
  }),
});

export const indexerToWorkerMessages = {
  INDEX_COMPLETE: z.object({
    version: z.literal("v1").default("v1"),
    manifest: WorkerManifest,
    importErrors: ImportTaskFileErrors,
  }),
  TASKS_FAILED_TO_PARSE: TaskMetadataFailedToParseData,
  TASKS_FAILED_TO_INDEX: z.object({
    version: z.literal("v1").default("v1"),
    collisions: z.array(z.object({ id: z.string(), filePaths: z.array(z.string()) })),
  }),
  WEBHOOKS_FAILED_TO_INDEX: z.object({
    version: z.literal("v1").default("v1"),
    collisions: z.array(z.object({ id: z.string(), filePaths: z.array(z.string()) })),
    /** Subscribers that reference an undefined endpoint, or reuse a subscriber id on one endpoint. */
    problems: z.array(z.string()).default([]),
  }),
  UNCAUGHT_EXCEPTION: UncaughtExceptionMessage,
};

export const ExecutorToWorkerMessageCatalog = {
  TASK_RUN_COMPLETED: {
    message: z.object({
      version: z.literal("v1").default("v1"),
      execution: TaskRunExecution,
      result: TaskRunExecutionResult,
    }),
  },
  TASK_HEARTBEAT: {
    message: z.object({
      version: z.literal("v1").default("v1"),
      id: z.string(),
    }),
  },
  UNCAUGHT_EXCEPTION: {
    message: UncaughtExceptionMessage,
  },
  SEND_DEBUG_LOG: {
    message: z.object({
      version: z.literal("v1").default("v1"),
      message: z.string(),
      properties: DebugLogPropertiesInput.optional(),
    }),
  },
  SET_SUSPENDABLE: {
    message: z.object({
      version: z.literal("v1").default("v1"),
      suspendable: z.boolean(),
    }),
  },
  MAX_DURATION_EXCEEDED: {
    message: z.object({
      version: z.literal("v1").default("v1"),
      maxDurationInSeconds: z.number(),
      elapsedTimeInSeconds: z.number(),
    }),
  },
};

export const WorkerToExecutorMessageCatalog = {
  EXECUTE_TASK_RUN: {
    message: z.object({
      version: z.literal("v1").default("v1"),
      execution: TaskRunExecution,
      traceContext: z.record(z.string(), z.unknown()),
      metadata: ServerBackgroundWorker,
      metrics: TaskRunExecutionMetrics.optional(),
      env: z.record(z.string(), z.string()).optional(),
      requiresRunToken: z.boolean().optional(),
      isWarmStart: z.boolean().optional(),
    }),
  },
  /**
   * Imports the init file and one task's file before a run arrives, so that run skips the import.
   * `env` is the previous run's env without its run credentials.
   */
  PRELOAD_TASK: {
    message: z.object({
      version: z.literal("v1").default("v1"),
      taskId: z.string(),
      env: z.record(z.string(), z.string()),
    }),
    callback: z.object({
      ok: z.boolean(),
      durationMs: z.number(),
      error: z.string().optional(),
    }),
  },
  FLUSH: {
    message: z.object({
      timeoutInMs: z.number(),
      disableContext: z.boolean().optional(),
    }),
    callback: z.void(),
  },
  CANCEL: {
    message: z.object({
      timeoutInMs: z.number(),
    }),
    callback: z.void(),
  },
  RESOLVE_WAITPOINT: {
    message: z.object({
      version: z.literal("v1").default("v1"),
      waitpoint: CompletedWaitpoint,
    }),
  },
  UPDATE_USAGE_JWT: {
    message: z.object({
      runId: z.string(),
      attemptNumber: z.number().int(),
      token: z.string(),
    }),
    callback: z.object({ installed: z.boolean() }).optional(),
  },
  /** Replaces TRIGGER_RUN_TOKEN, but only while the process is still executing this run attempt. */
  UPDATE_RUN_TOKEN: {
    message: z.object({
      runId: z.string(),
      attemptNumber: z.number().int(),
      token: z.string(),
    }),
    // Children without a handler ack with no payload, which callers must treat as not installed.
    callback: z.object({ installed: z.boolean() }).optional(),
  },
  /** Replaces the telemetry token, under the same rule as UPDATE_RUN_TOKEN. */
  UPDATE_TELEMETRY_TOKEN: {
    message: z.object({
      runId: z.string(),
      attemptNumber: z.number().int(),
      token: z.string(),
    }),
    callback: z.object({ installed: z.boolean() }).optional(),
  },
};
