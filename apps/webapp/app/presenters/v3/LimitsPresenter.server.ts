import { Ratelimit } from "@upstash/ratelimit";
import type { RuntimeEnvironmentType } from "@trigger.dev/database";
import type { PrismaClientOrTransaction } from "~/db.server";
import { env } from "~/env.server";
import type { BranchPricing } from "~/components/branches/PurchaseBranchesModal";
import { type SchedulePricing } from "~/components/schedules/PurchaseSchedulesModal";
import { getCachedPlans, getCurrentPlan } from "~/services/platform.v3.server";
import {
  RateLimiterConfig,
  createLimiterFromConfig,
  type RateLimitTokenBucketConfig,
} from "~/services/authorizationRateLimitMiddleware.server";
import { createRedisRateLimitClient, type Duration } from "~/services/rateLimiter.server";
import { BasePresenter } from "./basePresenter.server";
import { singleton } from "~/utils/singleton";
import { logger } from "~/services/logger.server";
import { CheckScheduleService } from "~/v3/services/checkSchedule.server";
import { engine } from "~/v3/runEngine.server";
import { getQueueSizeLimit, getQueueSizeLimitSource } from "~/v3/utils/queueLimits.server";
import { webhookEngine } from "~/v3/webhookEngine.server";
import { webhookLimitsFromConfig } from "~/v3/webhookLimits.server";
import { bufferedTasksEnabled } from "~/v3/buffer/bufferedTasksFlag.server";
import {
  BUFFER_INGEST_RATE_LIMIT_KEY_PREFIX,
  resolveBufferRateLimitConfig,
} from "~/v3/buffer/bufferRateLimit.server";
import { orgFlags } from "~/v3/featureFlags.server";

// Create a singleton Redis client for rate limit queries
const rateLimitRedisClient = singleton("rateLimitQueryRedisClient", () =>
  createRedisRateLimitClient({
    port: env.RATE_LIMIT_REDIS_PORT,
    host: env.RATE_LIMIT_REDIS_HOST,
    username: env.RATE_LIMIT_REDIS_USERNAME,
    password: env.RATE_LIMIT_REDIS_PASSWORD,
    tlsDisabled: env.RATE_LIMIT_REDIS_TLS_DISABLED === "true",
    clusterMode: env.RATE_LIMIT_REDIS_CLUSTER_MODE_ENABLED === "1",
  })
);

// Types for rate limit display
export type RateLimitInfo = {
  name: string;
  description: string;
  config: RateLimiterConfig;
  currentTokens: number | null;
};

// Types for quota display
export type QuotaInfo = {
  name: string;
  description: string;
  limit: number | null;
  currentUsage: number;
  source: "default" | "plan" | "override";
  canExceed?: boolean;
  isUpgradable?: boolean;
  /** Shown after the limit, e.g. "per 10s" for a rate. */
  unit?: string;
};

// Types for feature flags
export type FeatureInfo = {
  name: string;
  description: string;
  enabled: boolean;
  value?: string | number;
};

export function dayQuotas(input: {
  logRetentionDays: number | null;
  queryPeriodDays: number | null;
  webhookDeliveryRetention: QuotaInfo | null;
}) {
  const days = (name: string, description: string, limit: number | null): QuotaInfo | null =>
    limit === null
      ? null
      : {
          name,
          description,
          limit,
          currentUsage: 0, // Not applicable - this is a duration, not a count
          source: "plan",
          unit: "days",
        };
  return {
    logRetentionDays: days(
      "Log retention",
      "Number of days logs are retained",
      input.logRetentionDays
    ),
    queryPeriodDays: days(
      "Query period",
      "Maximum number of days a query can look back",
      input.queryPeriodDays
    ),
    webhookDeliveryRetentionDays: input.webhookDeliveryRetention
      ? { ...input.webhookDeliveryRetention, unit: "days" }
      : null,
  };
}

export type LimitsResult = {
  rateLimits: {
    api: RateLimitInfo;
    batch: RateLimitInfo;
    /** Null when buffered tasks are off for the org. */
    buffer: RateLimitInfo | null;
  };
  quotas: {
    projects: QuotaInfo;
    schedules: QuotaInfo | null;
    teamMembers: QuotaInfo | null;
    alerts: QuotaInfo | null;
    branches: QuotaInfo | null;
    logRetentionDays: QuotaInfo | null;
    realtimeConnections: QuotaInfo | null;
    batchProcessingConcurrency: QuotaInfo;
    queueSize: QuotaInfo;
    metricDashboards: QuotaInfo | null;
    metricWidgetsPerDashboard: QuotaInfo | null;
    queryPeriodDays: QuotaInfo | null;
    webhookWaitersPerEnvironment: QuotaInfo | null;
    webhookWaitersPerEndpoint: QuotaInfo | null;
    webhookConcurrency: QuotaInfo | null;
    webhookDeliveryRetentionDays: QuotaInfo | null;
    webhookEndpointRateLimit: QuotaInfo | null;
    webhookEnvironmentRateLimit: QuotaInfo | null;
  };
  features: {
    hasStagingEnvironment: FeatureInfo;
    support: FeatureInfo;
    includedUsage: FeatureInfo;
  };
  planName: string | null;
  organizationId: string;
  isOnTopPlan: boolean;
  /** Set when the plan allows self-serve schedule add-on purchases. */
  schedulePurchase: {
    schedulePricing: SchedulePricing;
    extraSchedules: number;
    maxScheduleQuota: number;
    planScheduleLimit: number;
  } | null;
  /** Set when the plan allows self-serve preview branch add-on purchases. */
  branchPurchase: {
    branchPricing: BranchPricing;
    extraBranches: number;
    maxBranchQuota: number;
    planBranchLimit: number;
    /** Extras are org-wide but the limit is per project, so reductions check the busiest project. */
    busiestProjectActiveBranches: number;
  } | null;
};

export class LimitsPresenter extends BasePresenter {
  public async call({
    organizationId,
    projectId,
    environmentId,
    environmentType,
    hasWebhooks = false,
  }: {
    organizationId: string;
    projectId: string;
    environmentId: string;
    environmentType: RuntimeEnvironmentType;
    hasWebhooks?: boolean;
  }): Promise<LimitsResult> {
    // Get organization with all limit-related fields
    const organization = await this._replica.organization.findFirstOrThrow({
      where: { id: organizationId },
      select: {
        id: true,
        maximumConcurrencyLimit: true,
        maximumProjectCount: true,
        maximumDevQueueSize: true,
        maximumDeployedQueueSize: true,
        apiRateLimiterConfig: true,
        batchRateLimitConfig: true,
        batchQueueConcurrencyConfig: true,
        bufferRateLimitConfig: true,
        featureFlags: true,
        webhookLimitsConfig: true,
        _count: {
          select: {
            projects: {
              where: { deletedAt: null },
            },
            members: true,
          },
        },
      },
    });

    // Get current plan from billing service
    const currentPlan = await getCurrentPlan(organizationId);
    const limits = currentPlan?.v3Subscription?.plan?.limits;
    // A custom plan that can't change plan has nothing to upgrade to.
    const isOnTopPlan =
      currentPlan?.v3Subscription?.plan?.code === "v3_pro_1" ||
      currentPlan?.v3Subscription?.canChangePlan === false;
    // Same gate as the scheduled task page's purchase button (ScheduleListPresenter).
    // Cached because this page polls. Started now and awaited at the end so it overlaps
    // with the queries below.
    const plansPromise =
      limits?.schedules?.canExceed === true || limits?.branches?.canExceed === true
        ? getCachedPlans()
        : undefined;

    // Resolve rate limit configs (org override or default)
    const apiRateLimitConfig = resolveApiRateLimitConfig(organization.apiRateLimiterConfig);
    const batchRateLimitConfig = resolveBatchRateLimitConfig(organization.batchRateLimitConfig);
    const bufferRateLimitConfig = bufferedTasksEnabled(orgFlags(organization))
      ? resolveBufferRateLimitConfig(organization.bufferRateLimitConfig)
      : null;

    // Resolve batch concurrency config
    const batchConcurrencyConfig = resolveBatchConcurrencyConfig(
      organization.batchQueueConcurrencyConfig
    );
    const batchConcurrencySource = organization.batchQueueConcurrencyConfig
      ? "override"
      : "default";

    const webhookLimits = webhookLimitsFromConfig(organization.webhookLimitsConfig);
    const liveWaiters = hasWebhooks
      ? await webhookEngine.countLiveWaiters(environmentId).catch(() => 0)
      : 0;
    const webhookQuota = (
      key: Exclude<
        keyof typeof webhookLimits.limits,
        "deliveryRetentionStrict" | "deliveryStorageDays"
      >,
      name: string,
      description: string,
      currentUsage: number
    ): QuotaInfo | null =>
      hasWebhooks
        ? {
            name,
            description,
            limit: webhookLimits.limits[key],
            currentUsage,
            source: webhookLimits.overrides[key] !== undefined ? "override" : "default",
            canExceed: false,
            isUpgradable: true,
          }
        : null;

    // Get schedule count for this org
    const scheduleCount = await CheckScheduleService.getUsedSchedulesCount({
      prisma: this._replica,
      projectId,
    });

    // Get alert channel count for this org
    const alertChannelCount = await this._replica.projectAlertChannel.count({
      where: {
        projectId,
      },
    });

    // Get active branches count for this org (uses @@index([organizationId]))
    const activeBranchCount = await this._replica.runtimeEnvironment.count({
      where: {
        projectId,
        type: "PREVIEW",
        parentEnvironmentId: {
          not: null,
        },
        archivedAt: null,
      },
    });

    // Get metric dashboard count for this org
    const metricDashboardCount = await this._replica.metricsDashboard.count({
      where: { organizationId },
    });

    const runtimeEnv = await this._replica.runtimeEnvironment.findFirst({
      where: { id: environmentId },
      select: {
        id: true,
        parentEnvironmentId: true,
        maximumConcurrencyLimit: true,
        concurrencyLimitBurstFactor: true,
      },
    });
    const apiRateLimitEnvironmentId = runtimeEnv?.parentEnvironmentId ?? environmentId;

    // Get current rate limit tokens for this environment's API bucket
    const apiRateLimitTokens = await getRateLimitRemainingTokens(
      "api",
      apiRateLimitEnvironmentId,
      apiRateLimitConfig
    );
    // Batch rate limiter uses environment ID directly (not hashed) with a different key prefix
    const batchRateLimitTokens = await getBatchRateLimitRemainingTokens(
      environmentId,
      batchRateLimitConfig
    );
    // The buffer ingest limiter keys its bucket by environment ID, under its own prefix.
    const bufferRateLimitTokens = bufferRateLimitConfig
      ? await getRateLimitRemainingTokens(
          BUFFER_INGEST_RATE_LIMIT_KEY_PREFIX,
          environmentId,
          bufferRateLimitConfig
        )
      : null;

    // Get current queue size for this environment

    let currentQueueSize = 0;
    if (runtimeEnv) {
      const engineEnv = {
        id: runtimeEnv.id,
        type: environmentType,
        maximumConcurrencyLimit: runtimeEnv.maximumConcurrencyLimit,
        concurrencyLimitBurstFactor: runtimeEnv.concurrencyLimitBurstFactor,
        organization: { id: organizationId },
        project: { id: projectId },
      };
      currentQueueSize = (await engine.lengthOfEnvQueue(engineEnv)) ?? 0;
    }

    // Get plan-level limits
    const schedulesLimit = limits?.schedules?.number ?? null;
    const teamMembersLimit = limits?.teamMembers?.number ?? null;
    const alertsLimit = limits?.alerts?.number ?? null;
    const branchesLimit = limits?.branches?.number ?? null;
    const logRetentionDaysLimit = limits?.logRetentionDays?.number ?? null;
    const realtimeConnectionsLimit = limits?.realtimeConcurrentConnections?.number ?? null;
    const metricDashboardsLimit = limits?.metricDashboards?.number ?? null;
    const metricWidgetsPerDashboardLimit = limits?.metricWidgetsPerDashboard?.number ?? null;
    const queryPeriodDaysLimit = limits?.queryPeriodDays?.number ?? null;
    const includedUsage = limits?.includedUsage ?? null;
    const dayQuotaSet = dayQuotas({
      logRetentionDays: logRetentionDaysLimit,
      queryPeriodDays: queryPeriodDaysLimit,
      webhookDeliveryRetention: webhookQuota(
        "deliveryRetentionDays",
        "Webhook delivery retention",
        "Number of days of webhook deliveries you can see, including their bodies and headers.",
        0
      ),
    });
    const hasStagingEnvironment = limits?.hasStagingEnvironment ?? false;
    const supportLevel = limits?.support ?? "community";

    const plans = await plansPromise;
    const schedulePricing =
      limits?.schedules?.canExceed === true ? (plans?.addOnPricing.schedules ?? null) : null;
    const extraSchedules = currentPlan?.v3Subscription?.addOns?.schedules?.purchased ?? 0;
    // Same gate as the Preview branches page (BranchesPresenter).
    const branchPricing =
      limits?.branches?.canExceed === true ? (plans?.addOnPricing.branches ?? null) : null;
    const extraBranches = currentPlan?.v3Subscription?.addOns?.branches?.purchased ?? 0;
    const busiestProjectBranches =
      // Only a reduction needs it, and there's nothing to reduce without extras.
      branchPricing && branchesLimit !== null && extraBranches > 0
        ? await busiestProjectActiveBranches(this._replica, organizationId)
        : 0;

    return {
      isOnTopPlan,
      schedulePurchase:
        schedulePricing && schedulesLimit !== null
          ? {
              schedulePricing,
              extraSchedules,
              maxScheduleQuota: currentPlan?.v3Subscription?.addOns?.schedules?.quota ?? 0,
              planScheduleLimit: schedulesLimit - extraSchedules,
            }
          : null,
      branchPurchase:
        branchPricing && branchesLimit !== null
          ? {
              branchPricing,
              extraBranches,
              maxBranchQuota: currentPlan?.v3Subscription?.addOns?.branches?.quota ?? 0,
              planBranchLimit: branchesLimit,
              busiestProjectActiveBranches: busiestProjectBranches,
            }
          : null,
      rateLimits: {
        api: {
          name: "API rate limit",
          description: "Rate limit for API requests (trigger, batch, etc.)",
          config: apiRateLimitConfig,
          currentTokens: apiRateLimitTokens,
        },
        batch: {
          name: "Batch rate limit",
          description: "Rate limit for batch trigger operations",
          config: batchRateLimitConfig,
          currentTokens: batchRateLimitTokens,
        },
        buffer: bufferRateLimitConfig
          ? {
              name: "Buffered tasks ingest rate limit",
              description:
                "Items added to buffered tasks, one token per item. Separate from the API rate limit.",
              config: bufferRateLimitConfig,
              currentTokens: bufferRateLimitTokens,
            }
          : null,
      },
      quotas: {
        projects: {
          name: "Projects",
          description: "Maximum number of projects in this organization",
          limit: organization.maximumProjectCount,
          currentUsage: organization._count.projects,
          source: "default",
          isUpgradable: true,
        },
        schedules:
          schedulesLimit !== null
            ? {
                name: "Schedules",
                description: "Maximum number of schedules per project",
                limit: schedulesLimit,
                currentUsage: scheduleCount,
                source: "plan",
                canExceed: limits?.schedules?.canExceed,
                isUpgradable: true,
              }
            : null,
        teamMembers:
          teamMembersLimit !== null
            ? {
                name: "Team members",
                description: "Maximum number of team members in this organization",
                limit: teamMembersLimit,
                currentUsage: organization._count.members,
                source: "plan",
                canExceed: limits?.teamMembers?.canExceed,
                isUpgradable: true,
              }
            : null,
        alerts:
          alertsLimit !== null
            ? {
                name: "Alert channels",
                description: "Maximum number of alert channels per project",
                limit: alertsLimit,
                currentUsage: alertChannelCount,
                source: "plan",
                canExceed: limits?.alerts?.canExceed,
                isUpgradable: true,
              }
            : null,
        branches:
          branchesLimit !== null
            ? {
                name: "Preview branches",
                description: "Maximum number of active preview branches per project",
                // Purchased branches aren't in the plan number; enforcement adds them.
                limit: branchesLimit + extraBranches,
                currentUsage: activeBranchCount,
                source: "plan",
                canExceed: limits?.branches?.canExceed,
                isUpgradable: true,
              }
            : null,
        logRetentionDays: dayQuotaSet.logRetentionDays,
        realtimeConnections:
          realtimeConnectionsLimit !== null
            ? {
                name: "Realtime connections",
                description: "Maximum concurrent Realtime connections",
                limit: realtimeConnectionsLimit,
                currentUsage: 0, // Would need to query realtime service for this
                source: "plan",
                canExceed: limits?.realtimeConcurrentConnections?.canExceed,
                isUpgradable: true,
              }
            : null,
        batchProcessingConcurrency: {
          name: "Batch trigger processing concurrency",
          description:
            "When you send a batch trigger, we convert it into individual runs in parallel. This is the maximum number of batches being converted into runs at once. It does not limit how many batch runs can be executing.",
          limit: batchConcurrencyConfig.processingConcurrency,
          currentUsage: 0,
          source: batchConcurrencySource,
          canExceed: true,
          isUpgradable: true,
        },
        queueSize: {
          name: "Max queued runs",
          description: "Maximum pending runs per individual queue in this environment",
          limit: getQueueSizeLimit(environmentType, organization),
          currentUsage: currentQueueSize,
          source: getQueueSizeLimitSource(environmentType, organization),
          isUpgradable: true,
        },
        metricDashboards:
          metricDashboardsLimit !== null
            ? {
                name: "Metric dashboards",
                description: "Maximum number of custom metric dashboards per organization",
                limit: metricDashboardsLimit,
                currentUsage: metricDashboardCount,
                source: "plan",
                canExceed: limits?.metricDashboards?.canExceed,
                isUpgradable: true,
              }
            : null,
        metricWidgetsPerDashboard:
          metricWidgetsPerDashboardLimit !== null
            ? {
                name: "Charts per dashboard",
                description: "Maximum number of charts per metrics dashboard",
                limit: metricWidgetsPerDashboardLimit,
                currentUsage: 0, // Varies per dashboard
                source: "plan",
                canExceed: limits?.metricWidgetsPerDashboard?.canExceed,
                isUpgradable: true,
              }
            : null,
        queryPeriodDays: dayQuotaSet.queryPeriodDays,
        webhookWaitersPerEnvironment: webhookQuota(
          "maxWaitersPerEnvironment",
          "Webhook waiters",
          "Maximum runs waiting on webhook deliveries at once in this environment, across all its endpoints",
          liveWaiters
        ),
        webhookWaitersPerEndpoint: webhookQuota(
          "maxWaitersPerEndpoint",
          "Webhook waiters per endpoint",
          "Maximum runs waiting on one webhook endpoint at once, which is also the most one delivery can resume",
          0
        ),
        webhookConcurrency: webhookQuota(
          "concurrency",
          "Webhook processing concurrency",
          "Maximum webhook deliveries and waiter resumes being processed at once in this environment. More wait their turn.",
          0
        ),
        webhookDeliveryRetentionDays: dayQuotaSet.webhookDeliveryRetentionDays,
        webhookEndpointRateLimit: (() => {
          const quota = webhookQuota(
            "endpointRateLimitTokens",
            "Webhook endpoint rate limit",
            `Requests one webhook endpoint accepts every ${webhookLimits.limits.endpointRateLimitWindowSeconds.toLocaleString()} seconds. More get a 429 with Retry-After.`,
            0
          );
          return quota
            ? { ...quota, unit: `per ${webhookLimits.limits.endpointRateLimitWindowSeconds}s` }
            : null;
        })(),
        webhookEnvironmentRateLimit: (() => {
          const quota = webhookQuota(
            "environmentRateLimitTokens",
            "Webhook environment rate limit",
            `Tokens all of an environment's webhook endpoints accept every ${webhookLimits.limits.environmentRateLimitWindowSeconds.toLocaleString()} seconds. A request costs one token per started 64 KiB of body. More get a 429 with Retry-After.`,
            0
          );
          return quota
            ? { ...quota, unit: `per ${webhookLimits.limits.environmentRateLimitWindowSeconds}s` }
            : null;
        })(),
      },
      features: {
        hasStagingEnvironment: {
          name: "Staging/Preview environments",
          description: "Access to staging/preview environments for testing before production",
          enabled: hasStagingEnvironment,
        },
        support: {
          name: "Support level",
          description: "Type of support available for your plan",
          enabled: true,
          value: supportLevel === "slack" ? "Priority" : "Community",
        },
        includedUsage: {
          name: "Included usage credits",
          description: "Usage credits included with your plan each month",
          enabled: includedUsage !== null && includedUsage > 0,
          value: includedUsage ?? 0,
        },
      },
      planName: currentPlan?.v3Subscription?.plan?.title ?? null,
      organizationId,
    };
  }
}

function resolveApiRateLimitConfig(apiRateLimiterConfig?: unknown): RateLimiterConfig {
  const defaultConfig: RateLimitTokenBucketConfig = {
    type: "tokenBucket",
    refillRate: env.API_RATE_LIMIT_REFILL_RATE,
    interval: env.API_RATE_LIMIT_REFILL_INTERVAL as Duration,
    maxTokens: env.API_RATE_LIMIT_MAX,
  };

  if (!apiRateLimiterConfig) {
    return defaultConfig;
  }

  const parsed = RateLimiterConfig.safeParse(apiRateLimiterConfig);
  if (!parsed.success) {
    return defaultConfig;
  }

  return parsed.data;
}

function resolveBatchRateLimitConfig(batchRateLimitConfig?: unknown): RateLimiterConfig {
  const defaultConfig: RateLimitTokenBucketConfig = {
    type: "tokenBucket",
    refillRate: env.BATCH_RATE_LIMIT_REFILL_RATE,
    interval: env.BATCH_RATE_LIMIT_REFILL_INTERVAL as Duration,
    maxTokens: env.BATCH_RATE_LIMIT_MAX,
  };

  if (!batchRateLimitConfig) {
    return defaultConfig;
  }

  const parsed = RateLimiterConfig.safeParse(batchRateLimitConfig);
  if (!parsed.success) {
    return defaultConfig;
  }

  return parsed.data;
}

function resolveBatchConcurrencyConfig(batchConcurrencyConfig?: unknown): {
  processingConcurrency: number;
} {
  const defaultConfig = {
    processingConcurrency: env.BATCH_CONCURRENCY_LIMIT_DEFAULT,
  };

  if (!batchConcurrencyConfig) {
    return defaultConfig;
  }

  if (typeof batchConcurrencyConfig === "object" && batchConcurrencyConfig !== null) {
    const config = batchConcurrencyConfig as Record<string, unknown>;
    if (typeof config.processingConcurrency === "number") {
      return { processingConcurrency: config.processingConcurrency };
    }
  }

  return defaultConfig;
}

/**
 * Query the current remaining tokens for a rate limiter using the Upstash getRemaining method.
 * The API limiter uses the environment ID as the bucket identifier for private API keys.
 */
async function getRateLimitRemainingTokens(
  keyPrefix: string,
  identifier: string,
  config: RateLimiterConfig
): Promise<number | null> {
  try {
    // Create a Ratelimit instance with the same configuration
    const limiter = createLimiterFromConfig(config);
    const ratelimit = new Ratelimit({
      redis: rateLimitRedisClient,
      limiter,
      ephemeralCache: new Map(),
      analytics: false,
      prefix: `ratelimit:${keyPrefix}`,
    });

    // Use the same identifier as the API rate-limit middleware.
    // getRemaining returns a Promise<number>
    const remaining = await ratelimit.getRemaining(identifier);
    return remaining;
  } catch (error) {
    logger.warn("Failed to get rate limit remaining tokens", {
      keyPrefix,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Query the current remaining tokens for the batch rate limiter.
 * The batch rate limiter uses environment ID directly (not hashed) and has a different key prefix.
 */
async function getBatchRateLimitRemainingTokens(
  environmentId: string,
  config: RateLimiterConfig
): Promise<number | null> {
  try {
    // Create a Ratelimit instance with the same configuration as the batch rate limiter
    const limiter = createLimiterFromConfig(config);
    const ratelimit = new Ratelimit({
      redis: rateLimitRedisClient,
      limiter,
      ephemeralCache: new Map(),
      analytics: false,
      // The batch rate limiter uses "ratelimit:batch" as keyPrefix in RateLimiter,
      // which adds another "ratelimit:" prefix, resulting in "ratelimit:ratelimit:batch"
      prefix: `ratelimit:ratelimit:batch`,
    });

    // Batch rate limiter uses environment ID directly (not hashed)
    const remaining = await ratelimit.getRemaining(environmentId);
    return remaining;
  } catch (error) {
    logger.warn("Failed to get batch rate limit remaining tokens", {
      environmentId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Most active preview branches in any one live project of the org. */
export async function busiestProjectActiveBranches(
  prisma: PrismaClientOrTransaction,
  organizationId: string
): Promise<number> {
  const perProject = await prisma.runtimeEnvironment.groupBy({
    by: ["projectId"],
    where: {
      organizationId,
      type: "PREVIEW",
      parentEnvironmentId: { not: null },
      archivedAt: null,
      project: { deletedAt: null },
    },
    _count: { _all: true },
  });
  return Math.max(0, ...perProject.map((p) => p._count._all));
}
