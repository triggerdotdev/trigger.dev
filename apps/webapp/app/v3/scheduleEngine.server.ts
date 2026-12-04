import { ScheduleEngine } from "@internal/schedule-engine";
import type { TriggerScheduledTaskErrorType } from "@internal/schedule-engine";
import { stringifyIO } from "@trigger.dev/core/v3";
import { prisma } from "~/db.server";
import { env } from "~/env.server";
import { devPresence } from "~/presenters/v3/DevPresence.server";
import { logger } from "~/services/logger.server";
import { safeEnvironmentLogFields } from "~/services/safeEnvironmentLog";
import { singleton } from "~/utils/singleton";
import { OutOfEntitlementError, TriggerTaskService } from "./services/triggerTask.server";
import { meter, tracer } from "./tracer.server";
import { ServiceValidationError } from "./services/common.server";
import { controlPlaneResolver } from "./runOpsMigration/controlPlaneResolver.server";

export const scheduleEngine = singleton("ScheduleEngine", createScheduleEngine);

async function isDevEnvironmentConnectedHandler(environmentId: string) {
  const environment = await prisma.runtimeEnvironment.findFirst({
    where: {
      id: environmentId,
    },
    select: {
      currentSession: {
        select: {
          disconnectedAt: true,
        },
      },
      project: {
        select: {
          engine: true,
        },
      },
    },
  });

  if (!environment) {
    return false;
  }

  if (environment.project.engine === "V1") {
    const v3Disconnected = !environment.currentSession || environment.currentSession.disconnectedAt;

    return !v3Disconnected;
  }

  const v4Connected = await devPresence.isConnected(environmentId);

  return v4Connected;
}

// Both lookups are replica reads cached per process (when the run-ops split is on), so a fire
// doesn't re-read the env, project, org and member rows from the writer.
async function resolveScheduleEnvironment(environmentId: string) {
  const [environment, tombstones] = await Promise.all([
    controlPlaneResolver.resolveAuthenticatedEnv(environmentId),
    controlPlaneResolver.resolveEnv(environmentId),
  ]);

  if (!environment || !tombstones) {
    return null;
  }

  return {
    ...environment,
    organization: { ...environment.organization, deletedAt: tombstones.organizationDeletedAt },
  };
}

function createScheduleEngine() {
  const engine = new ScheduleEngine({
    prisma,
    logLevel: env.SCHEDULE_ENGINE_LOG_LEVEL,
    redis: {
      host: env.SCHEDULE_WORKER_REDIS_HOST ?? "localhost",
      port: env.SCHEDULE_WORKER_REDIS_PORT ?? 6379,
      username: env.SCHEDULE_WORKER_REDIS_USERNAME,
      password: env.SCHEDULE_WORKER_REDIS_PASSWORD,
      keyPrefix: "schedule:",
      enableAutoPipelining: true,
      ...(env.SCHEDULE_WORKER_REDIS_TLS_DISABLED === "true" ? {} : { tls: {} }),
    },
    worker: {
      concurrency: env.SCHEDULE_WORKER_CONCURRENCY_LIMIT,
      workers: env.SCHEDULE_WORKER_CONCURRENCY_WORKERS,
      tasksPerWorker: env.SCHEDULE_WORKER_CONCURRENCY_TASKS_PER_WORKER,
      pollIntervalMs: env.SCHEDULE_WORKER_POLL_INTERVAL,
      shutdownTimeoutMs: env.SCHEDULE_WORKER_SHUTDOWN_TIMEOUT_MS,
      disabled: env.SCHEDULE_WORKER_ENABLED === "0",
    },
    distributionWindow: {
      seconds: env.SCHEDULE_WORKER_DISTRIBUTION_WINDOW_SECONDS,
    },
    schedulePhaseSecret: env.SCHEDULE_PHASE_SEED,
    tracer,
    meter,
    onTriggerScheduledTask: async ({
      taskIdentifier,
      environment,
      payload,
      scheduleInstanceId,
      scheduleId,
      exactScheduleTime,
      effectiveScheduleTime,
    }) => {
      try {
        // v3 (engine V1) is retired: skip firing V1 schedules instead of triggering into a guaranteed rejection every tick.
        if (environment.project.engine === "V1") {
          logger.debug("[ScheduleEngine] Skipping scheduled fire for shut-down v3 project", {
            taskIdentifier,
            scheduleId,
          });
          return { success: true };
        }

        // This will trigger either v1 or v2 depending on the engine of the project
        const triggerService = new TriggerTaskService();

        const payloadPacket = await stringifyIO(payload);

        logger.debug("Triggering scheduled task", {
          taskIdentifier,
          environment: safeEnvironmentLogFields(environment),
          payload,
          scheduleInstanceId,
          scheduleId,
          exactScheduleTime,
          effectiveScheduleTime,
        });

        const result = await triggerService.call(
          taskIdentifier,
          environment,
          { payload: payloadPacket.data, options: { payloadType: payloadPacket.dataType } },
          {
            customIcon: "scheduled",
            scheduleId,
            scheduleInstanceId,
            queueTimestamp: effectiveScheduleTime,
            overrideCreatedAt: exactScheduleTime,
            triggerSource: "schedule",
            triggerAction: "trigger",
          }
        );

        return { success: !!result };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        let errorType: TriggerScheduledTaskErrorType = "SYSTEM_ERROR";

        if (
          error instanceof ServiceValidationError &&
          errorMessage.includes("queue size limit for this environment has been reached")
        ) {
          errorType = "QUEUE_LIMIT";
        } else if (error instanceof OutOfEntitlementError) {
          // The org is out of entitlements. This is an expected outcome, not a
          // system error, so the engine logs it as a warning rather than
          // reporting it as an error.
          errorType = "OUT_OF_ENTITLEMENTS";
        }

        return {
          success: false,
          error: errorMessage,
          errorType,
        };
      }
    },
    isDevEnvironmentConnectedHandler: isDevEnvironmentConnectedHandler,
    resolveEnvironment: resolveScheduleEnvironment,
  });

  return engine;
}
