import type { TaskRunError, TaskRunExecutionRetry } from "@trigger.dev/core/v3";
import {
  calculateNextRetryDelay,
  hasPinnedExecutionPolicy,
  isOOMRunError,
  RetryOptions,
  sanitizeError,
  shouldLookupRetrySettings,
  shouldRetryError,
  taskRunErrorEnhancer,
} from "@trigger.dev/core/v3";
import type { PrismaClientOrTransaction } from "@trigger.dev/database";
import type { RunStore } from "@internal/run-store";
import { z } from "zod";
import { MAX_TASK_RUN_ATTEMPTS } from "./consts.js";
import { ServiceValidationError } from "./errors.js";

const NullishRetryOptions = z.compile(RetryOptions.nullish());

type Params = {
  runId: string;
  attemptNumber: number | null;
  error: TaskRunError;
  retryUsingQueue: boolean;
  retrySettings: TaskRunExecutionRetry | undefined;
};

export type RetryOutcome =
  | {
      outcome: "cancel_run";
      reason?: string;
    }
  | {
      outcome: "fail_run";
      sanitizedError: TaskRunError;
      wasOOMError?: boolean;
    }
  | {
      outcome: "retry";
      method: "queue" | "immediate";
      settings: TaskRunExecutionRetry;
      machine?: string;
      wasOOMError?: boolean;
      // Current usage values for calculating updated totals
      usageDurationMs: number;
      costInCents: number;
      machinePreset: string | null;
      // From the same primary read, so attemptFailed can correct a stale cached store marker.
      annotations: unknown;
    };

export async function retryOutcomeFromCompletion(
  prisma: PrismaClientOrTransaction,
  runStore: RunStore,
  { runId, attemptNumber, error, retryUsingQueue, retrySettings }: Params
): Promise<RetryOutcome> {
  // Canceled
  if (error.type === "INTERNAL_ERROR" && error.code === "TASK_RUN_CANCELLED") {
    return { outcome: "cancel_run", reason: error.message };
  }

  const sanitizedError = sanitizeError(error);

  // OOM error (retry on a larger machine or fail)
  if (isOOMRunError(error)) {
    const oomResult = await retryOOMOnMachine(prisma, runStore, runId);
    if (!oomResult) {
      return { outcome: "fail_run", sanitizedError, wasOOMError: true };
    }

    const delay = calculateNextRetryDelay(oomResult.retrySettings, attemptNumber ?? 1);

    if (!delay) {
      //no more retries left
      return { outcome: "fail_run", sanitizedError, wasOOMError: true };
    }

    return {
      outcome: "retry",
      method: "queue",
      machine: oomResult.machine,
      settings: { timestamp: Date.now() + delay, delay },
      wasOOMError: true,
      usageDurationMs: oomResult.usageDurationMs,
      costInCents: oomResult.costInCents,
      machinePreset: oomResult.machinePreset,
      annotations: oomResult.annotations,
    };
  }

  const enhancedError = taskRunErrorEnhancer(error);

  // Not a retriable error: fail
  const retriableError = shouldRetryError(enhancedError);

  if (!retriableError) {
    return { outcome: "fail_run", sanitizedError };
  }

  // Exceeded global max attempts
  if (attemptNumber !== null && attemptNumber > MAX_TASK_RUN_ATTEMPTS) {
    return { outcome: "fail_run", sanitizedError };
  }

  // Get the run settings and current usage values
  const run = await runStore.findRun(
    {
      id: runId,
    },
    {
      select: {
        maxAttempts: true,
        lockedRetryConfig: true,
        usageDurationMs: true,
        costInCents: true,
        machinePreset: true,
        annotations: true,
      },
    },
    prisma
  );

  if (!run) {
    throw new ServiceValidationError("Run not found", 404);
  }

  // No max attempts set
  if (!run.maxAttempts) {
    return { outcome: "fail_run", sanitizedError };
  }

  // No attempts left
  if (attemptNumber !== null && attemptNumber >= run.maxAttempts) {
    return { outcome: "fail_run", sanitizedError };
  }

  // No retry settings
  if (!retrySettings) {
    const shouldLookup = shouldLookupRetrySettings(enhancedError);

    if (!shouldLookup) {
      return { outcome: "fail_run", sanitizedError };
    }

    const retrySettings = retrySettingsFromLockedConfig(run.lockedRetryConfig, attemptNumber);

    if (!retrySettings) {
      return { outcome: "fail_run", sanitizedError };
    }

    return {
      outcome: "retry",
      method: "queue", // we'll always retry on the queue because usually having no settings means something bad happened
      settings: retrySettings,
      usageDurationMs: run.usageDurationMs,
      costInCents: run.costInCents,
      machinePreset: run.machinePreset,
      annotations: run.annotations,
    };
  }

  return {
    outcome: "retry",
    // A pinned run cannot warm start, so its retry needs a fresh worker even for a short delay.
    method: retryUsingQueue || hasPinnedExecutionPolicy(run.annotations) ? "queue" : "immediate",
    settings: retrySettings,
    usageDurationMs: run.usageDurationMs,
    costInCents: run.costInCents,
    machinePreset: run.machinePreset,
    annotations: run.annotations,
  };
}

/** The next retry the run's locked retry config allows after `attemptNumber`, if any. */
export function retrySettingsFromLockedConfig(
  lockedRetryConfig: unknown,
  attemptNumber: number | null
): TaskRunExecutionRetry | undefined {
  if (!lockedRetryConfig) {
    return;
  }

  const parsedRetryConfig = NullishRetryOptions.safeParse(lockedRetryConfig);

  if (!parsedRetryConfig.success || !parsedRetryConfig.data) {
    return;
  }

  const nextDelay = calculateNextRetryDelay(parsedRetryConfig.data, attemptNumber ?? 1);

  if (!nextDelay) {
    return;
  }

  return { timestamp: Date.now() + nextDelay, delay: nextDelay };
}

async function retryOOMOnMachine(
  prisma: PrismaClientOrTransaction,
  runStore: RunStore,
  runId: string
): Promise<
  | {
      machine: string;
      retrySettings: RetryOptions;
      usageDurationMs: number;
      costInCents: number;
      machinePreset: string | null;
      annotations: unknown;
    }
  | undefined
> {
  try {
    const run = await runStore.findRun(
      {
        id: runId,
      },
      {
        select: {
          machinePreset: true,
          lockedRetryConfig: true,
          usageDurationMs: true,
          costInCents: true,
          annotations: true,
        },
      },
      prisma
    );

    if (!run || !run.lockedRetryConfig || !run.machinePreset) {
      return;
    }

    const retryConfig = run.lockedRetryConfig;
    const parsedRetryConfig = NullishRetryOptions.safeParse(retryConfig);

    if (!parsedRetryConfig.success) {
      return;
    }

    if (!parsedRetryConfig.data) {
      return;
    }

    const retryMachine = parsedRetryConfig.data.outOfMemory?.machine;

    if (!retryMachine) {
      return;
    }

    if (run.machinePreset === retryMachine) {
      return;
    }

    return {
      machine: retryMachine,
      retrySettings: parsedRetryConfig.data,
      usageDurationMs: run.usageDurationMs,
      costInCents: run.costInCents,
      machinePreset: run.machinePreset,
      annotations: run.annotations,
    };
  } catch (error) {
    console.error("[FailedTaskRunRetryHelper] Failed to get execution retry", {
      runId,
      error,
    });

    return;
  }
}
