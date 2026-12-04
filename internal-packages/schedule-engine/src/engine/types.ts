import type { Logger } from "@trigger.dev/core/logger";
import type { Meter, Tracer } from "@internal/tracing";
import type { PrismaClient } from "@trigger.dev/database";
import type { RedisOptions } from "@internal/redis";
import type { AuthenticatedEnvironment } from "@trigger.dev/core/v3/auth/environment";

/** The environment a schedule fires into: the trigger path's env shape plus the org tombstone. */
export type SchedulingEnvironment = AuthenticatedEnvironment & {
  organization: AuthenticatedEnvironment["organization"] & { deletedAt: Date | null };
};

export type ResolveSchedulingEnvironment = (
  environmentId: string
) => Promise<SchedulingEnvironment | null>;

export type TriggerScheduledTaskParams = {
  taskIdentifier: string;
  environment: SchedulingEnvironment;
  payload: {
    scheduleId: string;
    type: "DECLARATIVE" | "IMPERATIVE";
    timestamp: Date;
    lastTimestamp?: Date;
    externalId?: string;
    timezone: string;
    upcoming: Date[];
  };
  scheduleInstanceId: string;
  scheduleId: string;
  exactScheduleTime: Date;
  effectiveScheduleTime: Date;
};

export type TriggerScheduledTaskErrorType = "QUEUE_LIMIT" | "OUT_OF_ENTITLEMENTS" | "SYSTEM_ERROR";

export type TriggerScheduledTaskCallback = (params: TriggerScheduledTaskParams) => Promise<{
  success: boolean;
  error?: string;
  errorType?: TriggerScheduledTaskErrorType;
}>;

export interface ScheduleEngineOptions {
  logger?: Logger;
  logLevel?: string;
  prisma: PrismaClient;
  redis: RedisOptions;
  worker: {
    concurrency: number;
    workers?: number;
    tasksPerWorker?: number;
    pollIntervalMs?: number;
    shutdownTimeoutMs?: number;
    disabled?: boolean;
  };
  distributionWindow?: {
    seconds: number;
  };
  schedulePhaseSecret: string | Buffer;
  tracer?: Tracer;
  meter?: Meter;
  onTriggerScheduledTask: TriggerScheduledTaskCallback;
  isDevEnvironmentConnectedHandler: (environmentId: string) => Promise<boolean>;
  /**
   * Loads the environment a schedule fires into. Defaults to a read through `prisma`; hosts can
   * pass a cached resolver so a fire doesn't re-read the env, project, org and member rows.
   */
  resolveEnvironment?: ResolveSchedulingEnvironment;
  onRegisterScheduleInstance?: (instanceId: string) => Promise<void>;
}

export interface TriggerScheduleParams {
  instanceId: string;
  finalAttempt: boolean;
  exactScheduleTime?: Date;
  effectiveScheduleTime?: Date;
  lastScheduleTime?: Date;
}

export interface RegisterScheduleInstanceParams {
  instanceId: string;
  /**
   * Nominal anchor for selecting the next non-expired cron occurrence. Defaults
   * to now() when omitted. The engine advances from this timestamp when the
   * next occurrence is still eligible and skips expired intermediate ticks.
   */
  fromTimestamp?: Date;
  /**
   * The actual previous fire time to embed in the next worker job's payload,
   * which becomes that job's `payload.lastTimestamp` on dequeue. Distinct
   * from `fromTimestamp` so that skipped ticks (inactive schedule, dev env
   * disconnected, etc.) do NOT advance this — only real fires do.
   */
  lastScheduleTime?: Date;
  /**
   * Keep an existing stable-ID Redis job unchanged, while still creating it
   * when missing. Intended for no-op reconciliation of unchanged schedules.
   */
  preserveExistingJob?: boolean;
}
