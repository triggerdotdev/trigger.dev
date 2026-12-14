import { Logger } from "@trigger.dev/core/logger";
import { CronSchema, Worker as RedisWorker } from "@trigger.dev/redis-worker";
import { DeliverEmailSchema } from "emails";
import { z } from "zod";
import { env } from "~/env.server";
import { RunEngineBatchTriggerService } from "~/runEngine/services/batchTrigger.server";
import { sendEmail } from "~/services/email.server";
import {
  AttioMemberSyncSchema,
  AttioUserSyncSchema,
  AttioWorkspaceMembersSyncSchema,
  AttioWorkspaceSyncSchema,
  runAttioMemberSync,
  runAttioUserSync,
  runAttioWorkspaceMembersSync,
  runAttioWorkspaceSync,
} from "~/services/attio.server";
import { purgeDashboardAgentChatsForOrganization } from "~/services/dashboardAgentChatRetention.server";
import { logger } from "~/services/logger.server";
import {
  MembershipDevEnvironmentsSchema,
  provisionDevEnvironmentsForMembership,
} from "~/services/memberDevEnvironments.server";
import { findEnvironmentById } from "~/models/runtimeEnvironment.server";
import {
  runSessionRunCompletionJob,
  SESSION_RUN_COMPLETION_MAX_ATTEMPTS,
  SESSION_RUN_COMPLETION_JOB,
  SessionRunCompletionPayloadSchema,
} from "~/services/realtime/sessionRunCompletion.server";
import { singleton } from "~/utils/singleton";
import {
  RUN_SNAPSHOT_TAG_JOB,
  RUN_SNAPSHOT_TAG_RETRY,
  RunSnapshotTagPayloadSchema,
} from "./services/runSnapshotTag.server";
import { runSnapshotTagJob } from "./services/runSnapshotTagInstance.server";
import {
  DELIVER_ALERT_MAX_ATTEMPTS,
  isLastDeliverAlertAttempt,
} from "./services/alerts/deliverAlertRetry";
import {
  TEMPLATE_BUILD_RETRY,
  TEMPLATE_BUILD_RETRY_JOB,
  TemplateBuildRetryPayloadSchema,
  TemplatePrebuildService,
} from "./services/templatePrebuild.server";
import { DeliverAlertService } from "./services/alerts/deliverAlert.server";
import { PerformDeploymentAlertsService } from "./services/alerts/performDeploymentAlerts.server";
import { PerformTaskRunAlertsService } from "./services/alerts/performTaskRunAlerts.server";
import { BatchTriggerV3Service } from "./services/batchTriggerV3.server";
import { TimeoutDeploymentService } from "./services/timeoutDeployment.server";
import { sweepExpiredBuildEnvVars } from "./services/sweepDeploymentBuildEnvVars.server";
import {
  personalAccessTokensUrl,
  sweepExpiredAuthorizationCodes,
} from "~/services/personalAccessToken.server";
import {
  personalAccessTokenExpiryEmailsSchedule,
  sendPersonalAccessTokenExpiryEmails,
} from "~/services/personalAccessTokenExpiryEmails.server";
import { BulkActionService } from "./services/bulk/BulkActionV2.server";
import { sweepOAuthClients } from "~/services/oauth/clientSweep.server";
import { sweepOAuthRefreshTokens } from "~/services/oauth/refreshTokenSweep.server";
import { prisma } from "~/db.server";
import { sweepPreviewAutoArchives } from "~/services/previewAutoArchive.server";
import { controlPlaneResolver } from "./runOpsMigration/controlPlaneResolver.server";
import { alertDeliveryRetryCap } from "./services/alerts/delivery/deliverAlertEvent.server";
import { runAlertsHousekeeping } from "./services/alerts/engine/alertsTick.server";
import { isAlertsConfigured } from "./services/alerts/alertsConfigured.server";
import { runAlertPartitionMaintenance } from "./services/alerts/engine/alertPartitionMaintenance.server";
import { alertPartitionDdlClient } from "./services/alerts/storage/alertPartitionClient.server";
import { tracer } from "./tracer.server";
import {
  ORG_PROVISIONING_VISIBILITY_TIMEOUT_MS,
  OrgProvisioningPayloadSchema,
  runOrgProvisioningJob,
} from "./services/orgProvisioningJobs.server";
import {
  FEATURE_FLAG_GROUPS_REFRESH_JITTER_MS,
  FEATURE_FLAG_GROUPS_REFRESH_SCHEDULE,
  featureFlagRulesEnabled,
  refreshFeatureFlagGroups,
} from "./featureFlagRules.server";
import { webhookEngine } from "./webhookEngine.server";
import { runSignupConversionJob, signupConversionJob } from "~/services/signupConversions.server";

function initializeWorker() {
  const redisOptions = {
    keyPrefix: "common:worker:",
    host: env.COMMON_WORKER_REDIS_HOST,
    port: env.COMMON_WORKER_REDIS_PORT,
    username: env.COMMON_WORKER_REDIS_USERNAME,
    password: env.COMMON_WORKER_REDIS_PASSWORD,
    enableAutoPipelining: true,
    ...(env.COMMON_WORKER_REDIS_TLS_DISABLED === "true" ? {} : { tls: {} }),
  };

  logger.debug(`👨‍🏭 Initializing common worker at host ${env.COMMON_WORKER_REDIS_HOST}`);

  // Alerts live in the dashboard-agent-db schema but are their own feature, unrelated
  // to whether the dashboard agent itself is enabled.
  const alertsConfigured = isAlertsConfigured({
    alertsEnabled: env.ALERTS_ENABLED,
  });

  // Undefined when the token expiry emails are off or no email transport is set.
  const personalAccessTokenExpiryEmailsCron = personalAccessTokenExpiryEmailsSchedule({
    enabled: env.PERSONAL_ACCESS_TOKEN_EXPIRY_EMAILS_ENABLED,
    emailTransport: env.EMAIL_TRANSPORT,
  });

  const worker = new RedisWorker({
    name: "common-worker",
    redisOptions,
    catalog: {
      "webhooks.ensurePartitions": {
        schema: CronSchema,
        visibilityTimeoutMs: 60_000 * 5,
        ...(env.WEBHOOK_ENABLED === "1"
          ? {
              cron: env.WEBHOOK_PARTITION_ENSURE_SCHEDULE ?? "17 3 * * *",
              jitterInMs: env.WEBHOOK_PARTITION_ENSURE_JITTER_MS ?? 5 * 60_000,
            }
          : {}),
        retry: { maxAttempts: 1 },
      },
      "previewBranches.autoArchiveSweep": {
        schema: CronSchema,
        cron: "* * * * *",
        jitterInMs: 10_000,
        visibilityTimeoutMs: 60_000,
        retry: { maxAttempts: 3 },
      },
      "deployments.buildEnvVarsSweep": {
        schema: CronSchema,
        visibilityTimeoutMs: 60_000 * 5,
        ...(env.DEPLOYMENTS_BUILD_ENV_VARS_SWEEP_ENABLED
          ? {
              cron: env.DEPLOYMENTS_BUILD_ENV_VARS_SWEEP_SCHEDULE,
              jitterInMs: env.DEPLOYMENTS_BUILD_ENV_VARS_SWEEP_JITTER_MS,
            }
          : {}),
        retry: { maxAttempts: 3 },
      },
      "authorizationCodes.sweepExpired": {
        schema: CronSchema,
        cron: "*/30 * * * *",
        jitterInMs: 60_000,
        visibilityTimeoutMs: 60_000 * 5,
        retry: { maxAttempts: 1 },
      },
      "oauthRefreshTokens.sweep": {
        schema: CronSchema,
        cron: "*/30 * * * *",
        jitterInMs: 60_000,
        visibilityTimeoutMs: 60_000 * 5,
        retry: { maxAttempts: 1 },
      },
      "oauthClients.sweep": {
        schema: CronSchema,
        cron: "17 * * * *",
        jitterInMs: 60_000,
        visibilityTimeoutMs: 60_000 * 5,
        retry: { maxAttempts: 1 },
      },
      // Scheduled only when the feature flag rules plugin can load; without it there is nothing to do.
      "featureFlags.refreshGroups": {
        schema: CronSchema,
        visibilityTimeoutMs: 60_000 * 5,
        ...(featureFlagRulesEnabled()
          ? {
              cron: FEATURE_FLAG_GROUPS_REFRESH_SCHEDULE,
              jitterInMs: FEATURE_FLAG_GROUPS_REFRESH_JITTER_MS,
            }
          : {}),
        // A failed refresh (data source down) leaves the groups as they were until the next run.
        retry: { maxAttempts: 1 },
      },
      "personalAccessTokens.sendExpiryEmails": {
        schema: CronSchema,
        visibilityTimeoutMs: 60_000 * 5,
        ...personalAccessTokenExpiryEmailsCron,
        // Each email is claimed before it's sent, so a retry can't send it twice.
        retry: { maxAttempts: 3 },
      },
      scheduleEmail: {
        schema: DeliverEmailSchema,
        visibilityTimeoutMs: 60_000,
        retry: {
          maxAttempts: 3,
        },
      },
      "attio.syncWorkspace": {
        schema: AttioWorkspaceSyncSchema,
        visibilityTimeoutMs: 30_000,
        retry: {
          // 2-4 min of backoff, so a short Attio outage or rate limit doesn't dead-letter the job.
          maxAttempts: 8,
        },
      },
      "attio.syncUser": {
        schema: AttioUserSyncSchema,
        visibilityTimeoutMs: 30_000,
        retry: {
          maxAttempts: 8,
        },
      },
      "attio.syncMember": {
        schema: AttioMemberSyncSchema,
        visibilityTimeoutMs: 30_000,
        retry: {
          maxAttempts: 8,
        },
      },
      "attio.syncWorkspaceMembers": {
        schema: AttioWorkspaceMembersSyncSchema,
        visibilityTimeoutMs: 60_000,
        retry: {
          maxAttempts: 8,
        },
      },
      "membership.provisionDevEnvironments": {
        schema: MembershipDevEnvironmentsSchema,
        visibilityTimeoutMs: 120_000,
        retry: {
          maxAttempts: 5,
        },
      },
      "v3.timeoutDeployment": {
        schema: z.object({
          deploymentId: z.string(),
          fromStatus: z.string(),
          errorMessage: z.string(),
        }),
        visibilityTimeoutMs: 60_000,
        retry: {
          maxAttempts: 5,
        },
      },
      // @deprecated, moved to batchTriggerWorker.server.ts
      "v3.processBatchTaskRun": {
        schema: z.object({
          batchId: z.string(),
          processingId: z.string(),
          range: z.object({ start: z.number().int(), count: z.number().int() }),
          attemptCount: z.number().int(),
          strategy: z.enum(["sequential", "parallel"]),
        }),
        visibilityTimeoutMs: 60_000,
        retry: {
          maxAttempts: 5,
        },
      },
      // @deprecated, moved to batchTriggerWorker.server.ts
      "runengine.processBatchTaskRun": {
        schema: z.object({
          batchId: z.string(),
          processingId: z.string(),
          range: z.object({ start: z.number().int(), count: z.number().int() }),
          attemptCount: z.number().int(),
          strategy: z.enum(["sequential", "parallel"]),
          parentRunId: z.string().optional(),
          resumeParentOnCompletion: z.boolean().optional(),
        }),
        visibilityTimeoutMs: 60_000,
        retry: {
          maxAttempts: 5,
        },
      },
      "v3.performTaskRunAlerts": {
        schema: z.object({
          runId: z.string(),
        }),
        visibilityTimeoutMs: 60_000,
        retry: {
          maxAttempts: 3,
        },
      },
      "v3.performDeploymentAlerts": {
        schema: z.object({
          deploymentId: z.string(),
        }),
        visibilityTimeoutMs: 60_000,
        retry: {
          maxAttempts: 3,
        },
      },
      "v3.deliverAlert": {
        schema: z.object({
          alertId: z.string(),
        }),
        visibilityTimeoutMs: 60_000,
        retry: {
          maxAttempts: DELIVER_ALERT_MAX_ATTEMPTS,
        },
      },
      processBulkAction: {
        schema: z.object({
          bulkActionId: z.string(),
        }),
        visibilityTimeoutMs: 180_000,
        retry: {
          maxAttempts: 5,
        },
      },
      // @deprecated, moved to the dashboard agent project; remove once the queue drains.
      "dashboardAgent.maintenance": {
        schema: CronSchema,
        visibilityTimeoutMs: 60_000,
        retry: {
          maxAttempts: 1,
        },
      },
      // @deprecated, the legacy agent watch is gone; remove once the queue drains.
      "dashboardAgent.watchMaintenance": {
        schema: CronSchema,
        visibilityTimeoutMs: 60_000,
        retry: {
          maxAttempts: 1,
        },
      },
      "alerts.evaluateTick": {
        schema: CronSchema,
        visibilityTimeoutMs: 60_000 * 2,
        retry: {
          maxAttempts: 1,
        },
      },
      "alerts.housekeeping": {
        schema: CronSchema,
        visibilityTimeoutMs: 60_000 * 2,
        ...(alertsConfigured ? { cron: "*/5 * * * *", jitterInMs: 30_000 } : {}),
        retry: {
          maxAttempts: 1,
        },
      },
      "alerts.partitionMaintenance": {
        schema: CronSchema,
        visibilityTimeoutMs: 300_000,
        ...(alertsConfigured ? { cron: "17 * * * *" } : {}),
        retry: {
          maxAttempts: 1,
        },
      },
      // Soft-deletes a deleted organization's chats; retention hard-deletes them later.
      "dashboardAgent.purgeOrganization": {
        schema: z.object({
          organizationId: z.string(),
        }),
        visibilityTimeoutMs: 60_000,
        retry: {
          maxAttempts: 5,
        },
      },
      // An agent run ended: if it left a message unread on its session's `.in`, start a
      // continuation. Retried, and safe to run twice.
      [SESSION_RUN_COMPLETION_JOB]: {
        schema: SessionRunCompletionPayloadSchema,
        visibilityTimeoutMs: 60_000,
        retry: {
          maxAttempts: SESSION_RUN_COMPLETION_MAX_ATTEMPTS,
        },
      },
      // A finished microVM run: tag its last suspend snapshot for the cleaner. Safe to repeat.
      [RUN_SNAPSHOT_TAG_JOB]: {
        schema: RunSnapshotTagPayloadSchema,
        visibilityTimeoutMs: 60_000,
        retry: RUN_SNAPSHOT_TAG_RETRY,
      },
      // A deploy's template build that ended without a key, built again. Safe to repeat: a
      // deployment that has its keys is skipped.
      [TEMPLATE_BUILD_RETRY_JOB]: {
        schema: TemplateBuildRetryPayloadSchema,
        // An attempt can wait on the builder for its whole timeout.
        visibilityTimeoutMs: env.TEMPLATE_BUILDER_TIMEOUT_MS + 60_000,
        retry: TEMPLATE_BUILD_RETRY,
      },
      "org.convergeRunsEnabled": {
        schema: OrgProvisioningPayloadSchema,
        visibilityTimeoutMs: ORG_PROVISIONING_VISIBILITY_TIMEOUT_MS,
        retry: {
          maxAttempts: 12,
        },
      },
      "org.pushConcurrencyLimits": {
        schema: OrgProvisioningPayloadSchema,
        visibilityTimeoutMs: ORG_PROVISIONING_VISIBILITY_TIMEOUT_MS,
        retry: {
          maxAttempts: 12,
        },
      },
      "signupConversions.send": signupConversionJob,
      "org.provisionStagingEnvironments": {
        schema: OrgProvisioningPayloadSchema,
        visibilityTimeoutMs: ORG_PROVISIONING_VISIBILITY_TIMEOUT_MS,
        retry: {
          maxAttempts: 12,
        },
      },
    },
    concurrency: {
      workers: env.COMMON_WORKER_CONCURRENCY_WORKERS,
      tasksPerWorker: env.COMMON_WORKER_CONCURRENCY_TASKS_PER_WORKER,
      limit: env.COMMON_WORKER_CONCURRENCY_LIMIT,
    },
    pollIntervalMs: env.COMMON_WORKER_POLL_INTERVAL,
    immediatePollIntervalMs: env.COMMON_WORKER_IMMEDIATE_POLL_INTERVAL,
    shutdownTimeoutMs: env.COMMON_WORKER_SHUTDOWN_TIMEOUT_MS,
    logger: new Logger("CommonWorker", env.COMMON_WORKER_LOG_LEVEL),
    jobs: {
      "webhooks.ensurePartitions": async () => {
        await webhookEngine.ensurePartitions();
      },
      "previewBranches.autoArchiveSweep": async () => {
        await sweepPreviewAutoArchives(prisma, (ids) => {
          for (const id of ids) controlPlaneResolver.invalidateEnvironment(id);
        });
      },
      "deployments.buildEnvVarsSweep": async () => {
        await sweepExpiredBuildEnvVars(prisma, {
          windowDays: env.DEPLOYMENTS_REDEPLOY_WINDOW_DAYS,
          batchSize: env.DEPLOYMENTS_BUILD_ENV_VARS_SWEEP_BATCH_SIZE,
        });
      },
      "authorizationCodes.sweepExpired": async () => {
        await sweepExpiredAuthorizationCodes(prisma);
      },
      "oauthRefreshTokens.sweep": async () => {
        const deleted = await sweepOAuthRefreshTokens(prisma);
        logger.info("Swept OAuth refresh tokens", { deleted });
      },
      "oauthClients.sweep": async () => {
        const result = await sweepOAuthClients(prisma);
        logger.info("Swept OAuth clients", result);
      },
      "featureFlags.refreshGroups": async () => {
        await refreshFeatureFlagGroups();
      },
      "personalAccessTokens.sendExpiryEmails": async () => {
        // A run queued before the job was turned off still arrives once. Skip it, or with no
        // transport it would mark emails sent that only went to the log.
        if (!personalAccessTokenExpiryEmailsCron) return;
        await sendPersonalAccessTokenExpiryEmails(prisma, sendEmail, {
          tokensUrl: personalAccessTokensUrl(),
        });
      },
      scheduleEmail: async ({ payload }) => {
        await sendEmail(payload);
      },
      "attio.syncWorkspace": async ({ payload }) => {
        await runAttioWorkspaceSync(payload);
      },
      "attio.syncUser": async ({ payload }) => {
        await runAttioUserSync(payload);
      },
      [SESSION_RUN_COMPLETION_JOB]: async ({ payload, attempt }) => {
        await runSessionRunCompletionJob(
          payload,
          { findEnvironment: findEnvironmentById },
          attempt
        );
      },
      [RUN_SNAPSHOT_TAG_JOB]: async ({ payload, attempt }) => {
        await runSnapshotTagJob(payload, attempt);
      },
      [TEMPLATE_BUILD_RETRY_JOB]: async ({ payload, attempt }) => {
        await new TemplatePrebuildService().retryBuild(payload, attempt);
      },
      "attio.syncMember": async ({ payload }) => {
        await runAttioMemberSync(payload);
      },
      "attio.syncWorkspaceMembers": async ({ payload }) => {
        await runAttioWorkspaceMembersSync(payload);
      },
      "membership.provisionDevEnvironments": async ({ payload }) => {
        await provisionDevEnvironmentsForMembership(payload);
      },
      "v3.timeoutDeployment": async ({ payload }) => {
        const service = new TimeoutDeploymentService();
        await service.call(payload.deploymentId, payload.fromStatus, payload.errorMessage);
      },
      // @deprecated, moved to batchTriggerWorker.server.ts
      "v3.processBatchTaskRun": async ({ payload }) => {
        const service = new BatchTriggerV3Service(payload.strategy);
        await service.processBatchTaskRun(payload);
      },
      // @deprecated, moved to batchTriggerWorker.server.ts
      "runengine.processBatchTaskRun": async ({ payload }) => {
        const service = new RunEngineBatchTriggerService(payload.strategy);
        await service.processBatchTaskRun(payload);
      },
      // @deprecated, moved to alertsWorker.server.ts
      "v3.deliverAlert": async ({ payload, attempt }) => {
        const service = new DeliverAlertService();

        await service.call(payload.alertId, {
          isLastAttempt: isLastDeliverAlertAttempt(attempt),
        });
      },
      // @deprecated, moved to alertsWorker.server.ts
      "v3.performDeploymentAlerts": async ({ payload }) => {
        const service = new PerformDeploymentAlertsService();

        await service.call(payload.deploymentId);
      },
      // @deprecated, moved to alertsWorker.server.ts
      "v3.performTaskRunAlerts": async ({ payload }) => {
        const service = new PerformTaskRunAlertsService();
        await service.call(payload.runId);
      },
      processBulkAction: async ({ payload }) => {
        const service = new BulkActionService();
        await service.process(payload.bulkActionId);
      },
      // @deprecated, moved to the dashboard agent project; remove once the queue drains.
      "dashboardAgent.maintenance": async () => {},
      "dashboardAgent.watchMaintenance": async () => {},
      "alerts.evaluateTick": async () => {},
      "alerts.housekeeping": async () => {
        await runAlertsHousekeeping(
          { now: new Date() },
          {
            db: prisma,
            retryCap: alertDeliveryRetryCap(),
            startSpan: (name, fn) => tracer.startActiveSpan(name, fn),
            logger,
          }
        );
      },
      "alerts.partitionMaintenance": async () => {
        await runAlertPartitionMaintenance(
          { now: new Date() },
          {
            prisma,
            ddlClient: alertPartitionDdlClient,
            logger,
          }
        );
      },
      "dashboardAgent.purgeOrganization": async ({ payload }) => {
        const soft = await purgeDashboardAgentChatsForOrganization({
          organizationId: payload.organizationId,
        });
        if (soft > 0) {
          logger.debug("Dashboard agent organization purge", {
            organizationId: payload.organizationId,
            softDeleted: soft,
          });
        }
      },
      "org.convergeRunsEnabled": async ({ payload }) => {
        await runOrgProvisioningJob("org.convergeRunsEnabled", payload.organizationId);
      },
      "org.pushConcurrencyLimits": async ({ payload }) => {
        await runOrgProvisioningJob("org.pushConcurrencyLimits", payload.organizationId);
      },
      "org.provisionStagingEnvironments": async ({ payload }) => {
        await runOrgProvisioningJob("org.provisionStagingEnvironments", payload.organizationId);
      },
      "signupConversions.send": async ({ payload }) => {
        await runSignupConversionJob(payload);
      },
    },
  });

  if (env.COMMON_WORKER_ENABLED === "true") {
    logger.debug(
      `👨‍🏭 Starting common worker at host ${env.COMMON_WORKER_REDIS_HOST}, pollInterval = ${env.COMMON_WORKER_POLL_INTERVAL}, immediatePollInterval = ${env.COMMON_WORKER_IMMEDIATE_POLL_INTERVAL}, workers = ${env.COMMON_WORKER_CONCURRENCY_WORKERS}, tasksPerWorker = ${env.COMMON_WORKER_CONCURRENCY_TASKS_PER_WORKER}, concurrencyLimit = ${env.COMMON_WORKER_CONCURRENCY_LIMIT}`
    );

    worker.start();
  }

  return worker;
}

export const commonWorker = singleton("commonWorker", initializeWorker);
