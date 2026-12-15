import { randomUUID } from "node:crypto";
import { uiComponent } from "@team-plain/ui-components";
import type { PrismaClientOrTransaction } from "~/db.server";
import { env } from "~/env.server";
import { Ratelimit } from "@upstash/ratelimit";
import { createRedisClient, type RedisWithClusterOptions } from "~/redis.server";
import { publicAppOrigin } from "~/services/adminOrigin.server";
import { logger } from "~/services/logger.server";
import { RateLimiter } from "~/services/rateLimiterCore.server";
import {
  deploymentRefusedReviewMessage,
  deploymentReviewPath,
  offersDeploymentReview,
} from "~/utils/deploymentReview";
import { sendToPlain } from "~/utils/plain.server";
import { singleton } from "~/utils/singleton";
import { deploymentRefusedMessage } from "./deploymentChecks.server";
import { resolvePlanState, type FreeSchedulePlanState } from "./freeSchedulePolicy.server";

/** How long billing gets to say whether an org pays before the answer counts as unknown. */
const REVIEW_BILLING_TIMEOUT_MS = 3_000;

/** Deployments an org may request reviews of per UTC day. A deployment gets one request. */
const REVIEW_REQUESTS_PER_ORGANIZATION_PER_DAY = 5;
/** How long sending may take: well inside the hold, so a slow send can't outlast it. */
const SEND_TIMEOUT_MS = 60_000;
/** How long a deployment's request is remembered: longer than anyone retries a refused deploy. */
const DEPLOYMENT_REQUEST_TTL_SECONDS = 30 * 24 * 60 * 60;
/**
 * How long a deployment's request is held while it's sent. One whose delivery never confirms (a
 * crash, a lost reply) frees itself after this rather than blocking the deployment for 30 days.
 */
const PENDING_REQUEST_TTL_SECONDS = 5 * 60;
/** How long an org's day is kept: past its end. */
const ORGANIZATION_COUNT_TTL_SECONDS = 2 * 24 * 60 * 60;

type PlanStateLookup = (organizationId: string) => Promise<FreeSchedulePlanState>;

/**
 * Whether billing says the org pays, within the timeout: unknown when it's slow, fails or can't
 * say, and not paying without billing (self-hosted).
 */
async function payingState(
  organizationId: string,
  planState: PlanStateLookup,
  timeoutMs: number
): Promise<"paying" | "not_paying" | "unknown"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const state = await Promise.race([planState(organizationId), timeout]);
    if (state === "timeout") {
      logger.warn("deploymentReview.billingTimeout", { organizationId, timeoutMs });
      return "unknown";
    }
    if (state === "paying") return "paying";
    return state === "unknown" ? "unknown" : "not_paying";
  } catch (error) {
    logger.warn("deploymentReview.billingFailed", {
      organizationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

export type RefusalReviewOptions = {
  planState?: PlanStateLookup;
  timeoutMs?: number;
  origin?: string;
};

/**
 * The error a refused deploy is failed with. A refusal of an org that billing says pays links to
 * the review page instead of asking for support, and is marked `reviewOffered`: a mark the
 * deployment fail API can't store, since its error schema drops unknown keys, so a client can't
 * make its own failed deploy reviewable. Any other error, or an org that doesn't pay (or that
 * billing can't answer for in time), keeps its message.
 */
export async function refusalWithReview(
  error: { name: string; message: string },
  deployment: { friendlyId: string; organizationId: string },
  {
    planState = resolvePlanState,
    timeoutMs = REVIEW_BILLING_TIMEOUT_MS,
    origin = publicAppOrigin(),
  }: RefusalReviewOptions = {}
): Promise<{ name: string; message: string; reviewOffered?: true }> {
  if (error.message !== deploymentRefusedMessage(deployment.friendlyId)) return error;
  if ((await payingState(deployment.organizationId, planState, timeoutMs)) !== "paying") {
    return error;
  }
  const reviewUrl = new URL(deploymentReviewPath(deployment.friendlyId), origin).toString();
  return { ...error, message: deploymentRefusedReviewMessage(reviewUrl), reviewOffered: true };
}

/** What a review request sends us. `details` is the requester's own text. */
export type DeploymentReviewRequest = {
  user: { id: string; email: string; name: string };
  organization: { id: string; title: string };
  project: { name: string; ref: string };
  environment: { slug: string; type: string };
  deployment: { friendlyId: string; version: string; failedAt: Date | null; url: string };
  details: string | undefined;
};

/** A deployment's request, held while it's sent. */
type DeploymentReviewReservation = {
  /** Keeps the deployment's request taken, once it was delivered. */
  confirm: () => Promise<void>;
  /** Gives both requests back, after one that couldn't be delivered. */
  release: () => Promise<void>;
};

export type DeploymentReviewLimits = {
  /** Whether the deployment's request is taken, or held while it's sent. */
  requested: (deploymentId: string) => Promise<boolean>;
  /**
   * Takes the deployment's one request and one of its org's requests for the day, each with one
   * atomic Redis command on one key, so requests sent at once can't all get through. Throws when
   * Redis can't answer.
   */
  reserve: (
    deploymentId: string,
    organizationId: string
  ) => Promise<DeploymentReviewReservation | "already_requested" | "organization_limit">;
};

// Deletes the hold only if it's still this request's, so a request given back late can't free
// another request's hold or confirmation.
const RELEASE_HOLD = `if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end return 0`;
// The org's day is a set of deployment IDs: a deployment already in it, or a sixth one refused,
// changes nothing, so a retried command can't count twice.
const ADMIT_TO_DAY = `if redis.call("SISMEMBER", KEYS[1], ARGV[1]) == 1 then return 1 end
if redis.call("SCARD", KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call("SADD", KEYS[1], ARGV[1])
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[3]))
return 1`;

/**
 * The limits, in the given Redis, with one key per command or script. They fail closed: a Redis
 * that can't answer refuses the request, and the user is asked to try again or contact support.
 */
export function deploymentReviewLimits(
  options: RedisWithClusterOptions,
  keyPrefix = "deployment-review",
  { pendingSeconds = PENDING_REQUEST_TTL_SECONDS }: { pendingSeconds?: number } = {}
): DeploymentReviewLimits {
  // Fails fast while Redis is down instead of holding the request through ioredis's retries.
  const redis = createRedisClient("trigger:deploymentReview", {
    maxRetriesPerRequest: 1,
    commandTimeout: 500,
    ...options,
  });
  const deploymentKey = (deploymentId: string) => `${keyPrefix}:deployment:${deploymentId}`;
  return {
    requested: async (deploymentId) => (await redis.exists(deploymentKey(deploymentId))) === 1,
    reserve: async (deploymentId, organizationId) => {
      const held = deploymentKey(deploymentId);
      const token = randomUUID();
      if ((await redis.set(held, token, "EX", pendingSeconds, "NX")) !== "OK") {
        return "already_requested";
      }
      // The day is fixed here, so a request given back after midnight is given back to its day.
      const day = `${keyPrefix}:organization:${organizationId}:${new Date().toISOString().slice(0, 10)}`;
      const releaseHold = () => redis.eval(RELEASE_HOLD, 1, held, token);
      let admitted: unknown;
      try {
        admitted = await redis.eval(
          ADMIT_TO_DAY,
          1,
          day,
          deploymentId,
          REVIEW_REQUESTS_PER_ORGANIZATION_PER_DAY,
          ORGANIZATION_COUNT_TTL_SECONDS
        );
      } catch (error) {
        await releaseHold().catch(() => {});
        throw error;
      }
      if (admitted !== 1) {
        await releaseHold();
        return "organization_limit";
      }
      return {
        // Set again rather than extended, so it holds even if sending outlasted the hold.
        confirm: async () => {
          await redis.set(held, token, "EX", DEPLOYMENT_REQUEST_TTL_SECONDS);
        },
        // Only while the hold is still this request's: a later request's hold counts in the day.
        // The day's entry goes first, while the hold keeps a retry from taking the deployment and
        // being admitted on the entry this is about to remove.
        release: async () => {
          if ((await redis.get(held)) !== token) return;
          await redis.srem(day, deploymentId);
          await releaseHold();
        },
      };
    },
  };
}

function defaultLimits(): DeploymentReviewLimits {
  return singleton("deploymentReviewLimits", () =>
    deploymentReviewLimits({
      port: env.RATE_LIMIT_REDIS_PORT,
      host: env.RATE_LIMIT_REDIS_HOST,
      username: env.RATE_LIMIT_REDIS_USERNAME,
      password: env.RATE_LIMIT_REDIS_PASSWORD,
      tlsDisabled: env.RATE_LIMIT_REDIS_TLS_DISABLED === "true",
      clusterMode: env.RATE_LIMIT_REDIS_CLUSTER_MODE_ENABLED === "1",
    })
  );
}

/** Attempts a user may make a minute. Checked before anything else, since most attempts ask billing. */
const REVIEW_ATTEMPTS_PER_MINUTE = 10;

/** Whether the user may make another attempt now. */
export type DeploymentReviewThrottle = (userId: string) => Promise<boolean>;

/**
 * The attempts limit, in the given Redis. It fails open: the request limits behind it fail closed,
 * and this one only keeps one user from asking billing without end.
 */
export function deploymentReviewThrottle(
  options: RedisWithClusterOptions,
  keyPrefix = "deployment-review:attempts"
): DeploymentReviewThrottle {
  const limiter = new RateLimiter({
    redis: options,
    keyPrefix,
    // Ten tokens, refilled ten at a time each minute: at most about twenty attempts straddling a
    // refill. One key, so it works on a clustered Redis.
    limiter: Ratelimit.tokenBucket(REVIEW_ATTEMPTS_PER_MINUTE, "1 m", REVIEW_ATTEMPTS_PER_MINUTE),
    logSuccess: false,
    logFailure: true,
  });
  return async (userId) => (await limiter.limit(userId)).success;
}

function defaultThrottle(): DeploymentReviewThrottle {
  return singleton("deploymentReviewThrottle", () =>
    deploymentReviewThrottle({
      port: env.RATE_LIMIT_REDIS_PORT,
      host: env.RATE_LIMIT_REDIS_HOST,
      username: env.RATE_LIMIT_REDIS_USERNAME,
      password: env.RATE_LIMIT_REDIS_PASSWORD,
      tlsDisabled: env.RATE_LIMIT_REDIS_TLS_DISABLED === "true",
      clusterMode: env.RATE_LIMIT_REDIS_CLUSTER_MODE_ENABLED === "1",
    })
  );
}

type DeploymentReviewDependencies = {
  throttle?: DeploymentReviewThrottle;
  planState?: PlanStateLookup;
  billingTimeoutMs?: number;
  /** Sends the request; false when it couldn't be delivered. */
  send?: (request: DeploymentReviewRequest) => Promise<boolean>;
  sendTimeoutMs?: number;
  limits?: DeploymentReviewLimits;
  origin?: string;
};

export type DeploymentReviewResult =
  | { kind: "sent" }
  /** More attempts this minute than a user may make. */
  | { kind: "too_many_attempts" }
  /** No such deployment in an org the user belongs to. */
  | { kind: "not_found" }
  /** An admin acting as the user: a request would be sent in the user's name. */
  | { kind: "impersonating" }
  /** The deployment wasn't refused with a review link. */
  | { kind: "not_reviewable" }
  /** Billing says the org doesn't pay now. */
  | { kind: "not_paying" }
  | { kind: "already_requested" }
  | { kind: "organization_limit" }
  /** The limits couldn't be read, or billing couldn't say whether the org pays. */
  | { kind: "unavailable" }
  | { kind: "send_failed" }
  /** Sending didn't answer in time: it may have been delivered, so the request stays held. */
  | { kind: "send_unconfirmed" };

/**
 * Sends a review request for a refused deployment, from a member of its org. The deployment's
 * request is given back when the request couldn't be delivered, so it can be sent again.
 */
export async function requestDeploymentReview(
  prisma: PrismaClientOrTransaction,
  input: {
    user: {
      id: string;
      email: string;
      name: string | null;
      displayName: string | null;
      isImpersonating?: boolean;
    };
    projectId: string;
    deploymentShortCode: string;
    details: string | undefined;
  },
  {
    throttle = defaultThrottle(),
    planState = resolvePlanState,
    billingTimeoutMs = REVIEW_BILLING_TIMEOUT_MS,
    send = sendReviewToPlain,
    sendTimeoutMs = SEND_TIMEOUT_MS,
    limits = defaultLimits(),
    origin = publicAppOrigin(),
  }: DeploymentReviewDependencies = {}
): Promise<DeploymentReviewResult> {
  if (!(await throttle(input.user.id))) return { kind: "too_many_attempts" };

  const deployment = await prisma.workerDeployment.findFirst({
    where: {
      projectId: input.projectId,
      shortCode: input.deploymentShortCode,
      project: { organization: { members: { some: { userId: input.user.id } } } },
    },
    select: {
      id: true,
      friendlyId: true,
      version: true,
      status: true,
      errorData: true,
      failedAt: true,
      environment: { select: { slug: true, type: true } },
      project: {
        select: {
          name: true,
          externalRef: true,
          organization: { select: { id: true, title: true } },
        },
      },
    },
  });
  if (!deployment) return { kind: "not_found" };
  if (input.user.isImpersonating) return { kind: "impersonating" };

  const errorData =
    deployment.errorData && typeof deployment.errorData === "object"
      ? (deployment.errorData as { message?: unknown; reviewOffered?: unknown })
      : null;
  // The mark only a refusal stores: a message with the link alone could be the client's own.
  if (errorData?.reviewOffered !== true || !offersDeploymentReview({ ...deployment, errorData })) {
    return { kind: "not_reviewable" };
  }

  const organization = deployment.project.organization;
  const deploymentId = deployment.id;
  // Both IDs on every line: support searches by the friendly one, which the customer has.
  const logIds = { deploymentId, deploymentFriendlyId: deployment.friendlyId };
  const limitsUnavailable = (error: unknown): DeploymentReviewResult => {
    logger.error("deploymentReview.limitsUnavailable", {
      ...logIds,
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: "unavailable" };
  };
  // Asked before billing, so repeats of a sent request don't each ask billing.
  try {
    if (await limits.requested(deployment.id)) return { kind: "already_requested" };
  } catch (error) {
    return limitsUnavailable(error);
  }
  const paying = await payingState(organization.id, planState, billingTimeoutMs);
  // Billing that can't answer now isn't an answer: the user is asked to try again.
  if (paying === "unknown") {
    logger.warn("deploymentReview.billingUnknown", {
      ...logIds,
      organizationId: organization.id,
    });
    return { kind: "unavailable" };
  }
  if (paying === "not_paying") return { kind: "not_paying" };

  let reservation: Awaited<ReturnType<DeploymentReviewLimits["reserve"]>>;
  try {
    reservation = await limits.reserve(deployment.id, organization.id);
  } catch (error) {
    return limitsUnavailable(error);
  }
  if (typeof reservation === "string") return { kind: reservation };

  const request: DeploymentReviewRequest = {
    user: {
      id: input.user.id,
      email: input.user.email,
      name: input.user.name ?? input.user.displayName ?? input.user.email,
    },
    organization,
    project: { name: deployment.project.name, ref: deployment.project.externalRef },
    environment: deployment.environment,
    deployment: {
      friendlyId: deployment.friendlyId,
      version: deployment.version,
      failedAt: deployment.failedAt,
      url: new URL(`/deployments/${encodeURIComponent(deployment.friendlyId)}`, origin).toString(),
    },
    details: input.details?.trim() || undefined,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), sendTimeoutMs);
  });
  const sending = send(request).catch((error) => {
    logger.error("deploymentReview.sendThrew", {
      ...logIds,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  });
  const delivered = await Promise.race([sending, timedOut]).finally(() => clearTimeout(timer));
  if (delivered === "timeout") {
    // It may still arrive: giving the request back could send it twice. The hold runs out on
    // its own if it didn't. An answer that comes late settles it like any other: delivered, it's
    // kept; failed, it's given back, with the org's slot for the day.
    logger.error("deploymentReview.sendTimedOut", { ...logIds, sendTimeoutMs });
    void sending.then(async (lateDelivery) => {
      logger.info(
        lateDelivery ? "deploymentReview.deliveredLate" : "deploymentReview.failedLate",
        logIds
      );
      await (lateDelivery ? reservation.confirm() : reservation.release()).catch((error) => {
        logger.warn("deploymentReview.notSettled", {
          ...logIds,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });
    return { kind: "send_unconfirmed" };
  }
  if (!delivered) {
    logger.error("deploymentReview.sendFailed", {
      ...logIds,
      organizationId: organization.id,
    });
    await reservation.release().catch((error) => {
      logger.warn("deploymentReview.notGivenBack", {
        ...logIds,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return { kind: "send_failed" };
  }
  await reservation.confirm().catch((error) => {
    logger.warn("deploymentReview.notConfirmed", {
      ...logIds,
      error: error instanceof Error ? error.message : String(error),
    });
  });

  logger.info("deploymentReview.requested", {
    ...logIds,
    organizationId: organization.id,
    userId: input.user.id,
    hasDetails: request.details !== undefined,
  });
  return { kind: "sent" };
}

/** A support thread for the request, attributed to the requester and their org. */
async function sendReviewToPlain(request: DeploymentReviewRequest): Promise<boolean> {
  // Values are plain text: names and the requester's answer are theirs to write, and mustn't
  // read as part of the thread's own layout.
  const field = (label: string, value: string) => [
    uiComponent.text({ size: "S", color: "MUTED", text: label }),
    uiComponent.plainText({ text: value }),
    uiComponent.spacer({ size: "S" }),
  ];
  return sendToPlain({
    userId: request.user.id,
    email: request.user.email,
    name: request.user.name,
    title: `Deployment review request: ${request.deployment.friendlyId}`,
    organizationId: request.organization.id,
    organizationName: request.organization.title,
    components: [
      uiComponent.text({
        text: "A member of this organization asks for a review of a deployment that was not completed.",
      }),
      uiComponent.divider({ spacingSize: "M" }),
      ...field("Requested by", `${request.user.name} (${request.user.email})`),
      ...field("Organization", `${request.organization.title} (${request.organization.id})`),
      ...field("Project", `${request.project.name} (${request.project.ref})`),
      ...field("Environment", `${request.environment.slug} (${request.environment.type})`),
      ...field(
        "Deployment",
        `${request.deployment.friendlyId}, version ${request.deployment.version}${
          request.deployment.failedAt ? `, failed ${request.deployment.failedAt.toISOString()}` : ""
        }`
      ),
      ...field("Dashboard (opens for members of the organization)", request.deployment.url),
      uiComponent.divider({ spacingSize: "M" }),
      uiComponent.text({
        size: "S",
        color: "MUTED",
        text: "What are you building? (the requester's own words)",
      }),
      uiComponent.plainText({ text: request.details ?? "(no answer)" }),
    ],
  });
}
