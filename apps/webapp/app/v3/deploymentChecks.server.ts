import { getMeter, type Meter } from "@internal/tracing";
import { Logger, type LogLevel } from "@trigger.dev/core/logger";
import type {
  DeploymentAccessBillingStatus,
  DeploymentCheckBillingPlan,
  DeploymentCheckDecision,
  DeploymentCheckOutcome,
  DeploymentCheckResult,
  DeploymentChecksController,
  DeploymentChecksPlugin,
  DeploymentChecksPluginConfig,
  DeploymentDigestCheckMode,
} from "@trigger.dev/plugins";
import { Worker as RedisWorker } from "@trigger.dev/redis-worker";
import type { RedisOptions } from "ioredis";
import { z } from "zod";
import { prisma as defaultPrisma, type PrismaClientOrTransaction } from "~/db.server";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { getCurrentPlan, isBillingConfigured, isCloud } from "~/services/platform.v3.server";
import { singleton } from "~/utils/singleton";
import { planStateOf, resolvePlanState } from "~/v3/freeSchedulePolicy.server";
import { getRegistryConfig } from "~/v3/registryConfig.server";
import {
  lookupDeploymentCheckTag,
  readDeploymentCheckImage,
  type DeploymentCheckImageRead,
  type DeploymentCheckNotRead,
  type DeploymentCheckTagLookup,
} from "~/v3/services/deploymentCheckImage.server";
import {
  resolveEcrImageDigest,
  type ResolvedImage,
} from "~/v3/services/verifyDeploymentImage.server";

const MODULE_NAME = "@triggerdotdev/plugins/deployment-checks";
const JOB = "deployments.check";
/**
 * The check after a deploy that went live on the gate wait. Its own job type, so a release from
 * before it (after a rollback) can't run it as an ordinary check that follows the settings: such a
 * worker has no schema for it and leaves it queued until a release that has it runs it.
 */
const WENT_LIVE_JOB = "deployments.checkWentLive";
const MAX_ATTEMPTS = 5;
// A missing or unconfigured plugin is looked for again after this long.
const RELOAD_AFTER_MS = 5 * 60_000;
// Window in which a check with a retryable no-answer, or an image read worth retrying, is tried
// once more.
const GATE_RECHECK_WITHIN_MS = 60_000;
/**
 * The digest check's tag lookup: up to 5 tries, each an STS call and an ECR call, cut off at the
 * 10 s timeout.
 */
const DIGEST_LOOKUP_BUCKETS_MS = [25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000];
// Histogram buckets for check durations.
const DURATION_BUCKETS_MS = [
  250, 500, 1_000, 2_500, 5_000, 10_000, 20_000, 30_000, 60_000, 120_000, 180_000, 240_000, 300_000,
  360_000, 420_000,
];

export const deploymentCheckJob = {
  // machineId: the check is for that named machine's image, not the deployment's own.
  schema: z.object({ deploymentId: z.string(), machineId: z.string().optional() }),
  visibilityTimeoutMs: 10 * 60_000,
  retry: {
    maxAttempts: MAX_ATTEMPTS,
    minTimeoutInMs: 30_000,
    maxTimeoutInMs: 10 * 60_000,
    factor: 2,
  },
};

export function deploymentCheckTelemetry(meter: Meter) {
  return {
    decisions: meter.createCounter("deployment_checks.decisions_total", {
      description: "Deployment check decisions by mode, selection, outcome and reason",
    }),
    duration: meter.createHistogram("deployment_checks.duration_ms", {
      description: "Deployment check duration",
      unit: "ms",
      advice: { explicitBucketBoundaries: DURATION_BUCKETS_MS },
    }),
    pluginMissing: meter.createCounter("deployment_checks.plugin_missing_total", {
      description: "Times the deployment checks plugin did not load on Cloud",
    }),
    noPlugin: meter.createCounter("deployment_checks.no_plugin_total", {
      description: "Queued deployment checks this worker could not run",
    }),
    digestChecks: meter.createCounter("deployment_checks.digest_checks_total", {
      description: "Digest checks at finalize by mode and result",
    }),
    // What the digest check adds to finalize: in shadow too, the deploy waits for the lookup.
    digestLookupDuration: meter.createHistogram("deployment_checks.digest_lookup_ms", {
      description: "How long finalize waited for the digest check's tag lookup, by mode and result",
      unit: "ms",
      advice: { explicitBucketBoundaries: DIGEST_LOOKUP_BUCKETS_MS },
    }),
  };
}

type DeploymentCheckTelemetry = ReturnType<typeof deploymentCheckTelemetry>;

const defaultTelemetry = singleton("deploymentCheckTelemetry", () =>
  deploymentCheckTelemetry(getMeter("deployment-checks"))
);

/** What the plugin gets from the host. It reads its own settings with this database. */
function pluginConfig(): DeploymentChecksPluginConfig {
  return {
    // Small pools: one primary-key read per decision. They connect lazily, so a process that never
    // decides opens no connection.
    database: {
      writerUrl: env.CONTROL_PLANE_DATABASE_URL ?? env.DATABASE_URL,
      readerUrl: env.CONTROL_PLANE_DATABASE_READ_REPLICA_URL ?? env.DATABASE_READ_REPLICA_URL,
      writerConnectionLimit: 1,
      readerConnectionLimit: 1,
    },
    billingStatus: billingStatusForChecks,
    billingPlan: billingPlanForChecks,
  };
}

/**
 * The org's billing status and plan from one lookup. As with the status alone, the status is
 * unknown on Cloud when billing isn't configured.
 */
async function billingPlanForChecks(organizationId: string): Promise<DeploymentCheckBillingPlan> {
  if (!isBillingConfigured()) return { status: isCloud() ? "unknown" : "not_configured" };
  return checksBillingPlanOf(await getCurrentPlan(organizationId));
}

/** What the plugin gets for a plan the caller already read; unknown when billing gave none. */
export function checksBillingPlanOf(
  plan: Awaited<ReturnType<typeof getCurrentPlan>>
): DeploymentCheckBillingPlan {
  const billed = plan?.v3Subscription?.plan;
  return { status: planStateOf(plan), type: billed?.type, code: billed?.code };
}

/** The org's billing status; unknown on Cloud when billing isn't configured. */
async function billingStatusForChecks(
  organizationId: string
): Promise<DeploymentAccessBillingStatus> {
  const status = await resolvePlanState(organizationId);
  return status === "not_configured" && isCloud() ? "unknown" : status;
}

/**
 * Loads the plugin. Null when checks are off here: not Cloud, or no plugin. With
 * REQUIRE_PLUGINS=1 a plugin that doesn't load throws, wherever the webapp runs.
 */
export async function loadDeploymentChecksController({
  requirePlugins,
  cloud,
  moduleName = MODULE_NAME,
  telemetry = defaultTelemetry,
  config = pluginConfig,
}: {
  requirePlugins: boolean;
  cloud: boolean;
  moduleName?: string;
  telemetry?: DeploymentCheckTelemetry;
  config?: () => DeploymentChecksPluginConfig;
}): Promise<DeploymentChecksController | null> {
  if (!deploymentChecksCanRun({ requirePlugins, cloud })) return null;

  let plugin: DeploymentChecksPlugin;
  try {
    plugin = ((await import(/* @vite-ignore */ moduleName)) as { default: DeploymentChecksPlugin })
      .default;
  } catch (error) {
    if (requirePlugins) {
      throw new Error(
        `REQUIRE_PLUGINS=1 but plugin "${moduleName}" did not load: ${errorMessage(error)}`,
        { cause: error }
      );
    }
    logger.warn("Deployment checks plugin did not load", { error: errorMessage(error) });
    telemetry.pluginMissing.add(1);
    return null;
  }
  return plugin.create(config());
}

type ControllerLoad = {
  promise: Promise<DeploymentChecksController | null>;
  at: number;
  /** Undefined while loading. */
  result?: DeploymentChecksController | null;
};

const controllerLoad = singleton("deploymentChecksControllerLoad", () => ({
  current: undefined as ControllerLoad | undefined,
}));

/**
 * The loaded controller. Callers share one load, so a process creates one controller and one set
 * of database pools. A null result is looked for again after a while; a failed load isn't kept.
 */
export function getDeploymentChecksController(): Promise<DeploymentChecksController | null> {
  const current = controllerLoad.current;
  if (current && (current.result !== null || Date.now() - current.at < RELOAD_AFTER_MS)) {
    return current.promise;
  }
  const load: ControllerLoad = {
    at: Date.now(),
    promise: loadDeploymentChecksController({
      requirePlugins: env.REQUIRE_PLUGINS === "1",
      cloud: isCloud(),
    }),
  };
  controllerLoad.current = load;
  load.promise.then(
    (controller) => {
      load.result = controller;
    },
    () => {
      if (controllerLoad.current === load) controllerLoad.current = undefined;
    }
  );
  return load.promise;
}

type DeploymentCheckQueue = {
  enqueueOnce(options: {
    id: string;
    job: typeof JOB | typeof WENT_LIVE_JOB;
    payload: { deploymentId: string; machineId?: string };
    availableAt?: Date;
  }): Promise<unknown>;
};

/**
 * When the check of a deploy that went live on the gate wait starts: by then finalize's own check of
 * the same image has usually ended (the plugin's gate retries, then at most one more ask), so a
 * checker slow enough to need the wait is rarely asked twice at once. A failed answer from
 * finalize's check in the meantime is counted as late_fail.
 */
const WENT_LIVE_CHECK_DELAY_MS = 5 * 60_000;

/** The selector the check of a deploy that went live on the gate wait is counted under. */
const WENT_LIVE_SELECTOR = "went_live";

/** Whether deployment checks are enabled: on Cloud, or wherever plugins are required. */
function deploymentChecksCanRun({
  requirePlugins,
  cloud,
}: {
  requirePlugins: boolean;
  cloud: boolean;
}): boolean {
  return requirePlugins || cloud;
}

/**
 * Queues one check per deployment image: the deployment's own, and each named machine's. Job ids
 * are stable. Queues checks wherever checks are enabled. Never throws. A deploy that went live on
 * the gate wait (`wentLive`) is checked as gated, a little later.
 */
export async function enqueueDeploymentCheck(
  queue: DeploymentCheckQueue,
  deploymentId: string,
  machineIds: string[],
  {
    wentLive,
    canRun = () =>
      deploymentChecksCanRun({ requirePlugins: env.REQUIRE_PLUGINS === "1", cloud: isCloud() }),
    now = () => new Date(),
    telemetry = defaultTelemetry,
  }: {
    /** Required, so no caller drops it by mistake: a lost mark runs the check as an ordinary one. */
    wentLive: boolean;
    canRun?: () => boolean;
    now?: () => Date;
    telemetry?: DeploymentCheckTelemetry;
  }
): Promise<void> {
  let enabled: boolean;
  try {
    enabled = canRun();
  } catch (error) {
    logger.error("Failed to queue the deployment check", {
      deploymentId,
      error: errorMessage(error),
    });
    return;
  }
  if (!enabled) return;
  const job = wentLive ? WENT_LIVE_JOB : JOB;
  const availableAt = wentLive
    ? { availableAt: new Date(now().getTime() + WENT_LIVE_CHECK_DELAY_MS) }
    : {};
  const jobs = [
    { id: `deploymentCheck:${deploymentId}`, payload: { deploymentId } },
    ...machineIds.map((machineId) => ({
      id: `deploymentCheck:${deploymentId}:${machineId}`,
      payload: { deploymentId, machineId },
    })),
  ];
  await Promise.all(
    jobs.map(async ({ id, payload }) => {
      try {
        await queue.enqueueOnce({ id, job, payload, ...availableAt });
      } catch (error) {
        logger.error("Failed to queue the deployment check", {
          ...payload,
          wentLive,
          error: errorMessage(error),
        });
        if (wentLive) wentLiveUnchecked(telemetry);
      }
    })
  );
}

/** The worker's handler for each job type: one, so they differ only in whether the deploy went live. */
export function deploymentCheckJobHandlers(dependencies?: DeploymentCheckJobDependencies) {
  const runJob = runJobWith(dependencies);
  return { [JOB]: runJob(false), [WENT_LIVE_JOB]: runJob(true) };
}

function runJobWith(dependencies: DeploymentCheckJobDependencies | undefined) {
  return (wentLive: boolean) =>
    async ({
      payload,
      attempt,
    }: {
      payload: z.infer<typeof deploymentCheckJob.schema>;
      attempt: number;
    }) => {
      try {
        await runDeploymentCheck(
          { deploymentId: payload.deploymentId, machineId: payload.machineId, wentLive, attempt },
          dependencies
        );
      } catch (error) {
        // A check of a deploy that went live on the gate wait that still throws on its last attempt
        // (the plugin didn't load, the database is down) goes to the dead-letter queue: count it
        // first, as one that can't run, which alerts: the deploy is live and unchecked.
        if (wentLive && attempt >= MAX_ATTEMPTS - 1) {
          wentLiveUnchecked(dependencies?.telemetry ?? defaultTelemetry);
        }
        throw error;
      }
    };
}

export function createDeploymentChecksWorker({
  redisOptions,
  concurrency,
  shutdownTimeoutMs,
  pollIntervalMs,
  logLevel = "info",
  dependencies,
}: {
  redisOptions: RedisOptions;
  concurrency: { workers: number; tasksPerWorker: number; limit: number };
  shutdownTimeoutMs: number;
  pollIntervalMs?: number;
  logLevel?: LogLevel;
  dependencies?: DeploymentCheckJobDependencies;
}) {
  return new RedisWorker({
    name: "deployment-checks-worker",
    redisOptions,
    catalog: { [JOB]: deploymentCheckJob, [WENT_LIVE_JOB]: deploymentCheckJob },
    jobs: deploymentCheckJobHandlers(dependencies),
    concurrency,
    shutdownTimeoutMs,
    pollIntervalMs,
    logger: new Logger("DeploymentChecksWorker", logLevel),
  });
}

/**
 * Counts the check of a deploy that went live on the gate wait as a gated check after the deploy
 * without an answer (reason webapp_error), for when it can't be queued or run: that pages, since
 * the deploy is live and unchecked.
 */
function wentLiveUnchecked(telemetry: DeploymentCheckTelemetry) {
  telemetry.decisions.add(1, {
    mode: "gate",
    selected_by: WENT_LIVE_SELECTOR,
    outcome: "unavailable",
    stage: "job",
    reason: "webapp_error",
  });
}

/** Thrown to retry the job later. The worker logs it at warn, not error. */
class DeploymentCheckRetryError extends Error {
  readonly logLevel = "warn";
}

export type DeploymentCheckJobOutcome =
  | "no_plugin"
  | "not_found"
  | "skipped"
  | DeploymentCheckOutcome;

export type DeploymentCheckJobDependencies = {
  prisma?: PrismaClientOrTransaction;
  /** Null means no plugin. Loaded when left out. */
  controller?: DeploymentChecksController | null;
  telemetry?: DeploymentCheckTelemetry;
  /** Reads the image for the check; the registry by default. See `readDeploymentCheckImage`. */
  readImage?: (input: DeploymentCheckImageInput) => Promise<DeploymentCheckImageRead>;
  /** What the deployment's tag points to; the registry by default. See `lookupDeploymentCheckTag`. */
  lookupTag?: (input: DeploymentCheckTagInput) => Promise<DeploymentCheckTagLookup>;
};

type DeploymentCheckTagInput = {
  imageReference: string;
  projectRef: string;
  isV4Deployment: boolean;
};

type DeploymentCheckImageInput = DeploymentCheckTagInput & { imageDigest: string };

let warnedHalfReadRole = false;

/** Where the registry reads go, as the deployment checks read role. */
function registryTarget({ imageReference, projectRef, isV4Deployment }: DeploymentCheckTagInput) {
  const roleArn = env.DEPLOYMENT_CHECKS_ECR_ROLE_ARN;
  const externalId = env.DEPLOYMENT_CHECKS_ECR_ROLE_EXTERNAL_ID;
  if (!roleArn !== !externalId && !warnedHalfReadRole) {
    warnedHalfReadRole = true;
    logger.warn(
      "Deployment checks read role half configured: set both DEPLOYMENT_CHECKS_ECR_ROLE_ARN and DEPLOYMENT_CHECKS_ECR_ROLE_EXTERNAL_ID, or neither"
    );
  }
  return {
    imageReference,
    projectRef,
    registryConfig: getRegistryConfig(isV4Deployment),
    readRole: roleArn && externalId ? { roleArn, externalId } : undefined,
  };
}

function readImageFromRegistry(
  input: DeploymentCheckImageInput
): Promise<DeploymentCheckImageRead> {
  return readDeploymentCheckImage({ ...registryTarget(input), imageDigest: input.imageDigest });
}

function lookupTagInRegistry(input: DeploymentCheckTagInput): Promise<DeploymentCheckTagLookup> {
  return lookupDeploymentCheckTag(registryTarget(input));
}

/**
 * Runs the check for one deployment image, the deployment's own or a named machine's: it compares
 * the stored digest with what the tag points to, then checks the image. It reads the deployment and
 * never writes it: the outcome goes to a log line and a metric. An unavailable answer that may change, a lookup or image read worth
 * retrying, or a failed decision, throws, so the worker retries later; the last attempt records it
 * instead.
 */
export async function runDeploymentCheck(
  {
    deploymentId,
    machineId,
    wentLive = false,
    attempt,
  }: { deploymentId: string; machineId?: string; wentLive?: boolean; attempt: number },
  {
    prisma = defaultPrisma,
    controller: injectedController,
    telemetry = defaultTelemetry,
    readImage = readImageFromRegistry,
    lookupTag = lookupTagInRegistry,
  }: DeploymentCheckJobDependencies = {}
): Promise<DeploymentCheckJobOutcome> {
  const controller =
    injectedController === undefined ? await getDeploymentChecksController() : injectedController;
  if (!controller) {
    // A queued check this worker cannot run is counted. One of a deploy that went live on the gate
    // wait is also counted as a gated check without an answer, which alerts: it is live, unchecked.
    telemetry.noPlugin.add(1);
    if (wentLive) wentLiveUnchecked(telemetry);
    return "no_plugin";
  }
  const reasons = pluginReasons(controller);

  const deployment = await prisma.workerDeployment.findFirst({
    where: { id: deploymentId },
    select: {
      id: true,
      friendlyId: true,
      imageReference: true,
      type: true,
      project: { select: { externalRef: true, organizationId: true } },
      machines: machineId ? { where: { machineId }, select: { imageReference: true } } : undefined,
    },
  });
  const machine = deployment?.machines?.[0];
  if (!deployment || (machineId && !machine)) {
    logger.warn("Deployment check skipped: deployment not found", { deploymentId, machineId });
    return "not_found";
  }
  // A machine's image is always pinned by digest; the deployment's is once finalize knows one.
  const imageReference = machine ? machine.imageReference : deployment.imageReference;
  const imageLabel = machineId ? { machineId } : {};

  const organizationId = deployment.project.organizationId;
  let decision: DeploymentCheckDecision;
  try {
    // A deploy that went live on the gate wait is checked as gated, under its own selector, even
    // if the settings changed since (a gate switched to shadow while checks can't answer would
    // otherwise skip it).
    decision = wentLive
      ? { plan: "gate", selectedBy: WENT_LIVE_SELECTOR }
      : validDecision(
          await controller.decide({ organizationId, deploymentId: deployment.id, stage: "job" })
        );
  } catch (error) {
    // Retried like any other error; the last attempt records it.
    if (attempt < MAX_ATTEMPTS - 1) throw error;
    telemetry.decisions.add(1, {
      mode: "skip",
      selected_by: "decision_failed",
      outcome: "skipped",
      stage: "job",
      reason: "none",
    });
    logger.error("deploymentChecks.result", {
      deploymentId: deployment.id,
      deploymentFriendlyId: deployment.friendlyId,
      ...imageLabel,
      organizationId,
      projectRef: deployment.project.externalRef,
      mode: "skip",
      selectedBy: "decision_failed",
      outcome: "skipped",
      stage: "job",
      attempt,
      error: errorMessage(error),
    });
    return "skipped";
  }
  const log = {
    deploymentId: deployment.id,
    deploymentFriendlyId: deployment.friendlyId,
    ...imageLabel,
    organizationId,
    projectRef: deployment.project.externalRef,
    mode: decision.plan,
    selectedBy: decision.selectedBy,
    stage: "job",
  };
  const finish = (
    outcome: DeploymentCheckJobOutcome,
    details: Record<string, unknown> = {}
  ): DeploymentCheckJobOutcome => {
    // Only an answer that isn't a pass has a reason. The line carries the one it's counted under.
    const refused = outcome === "fail" || outcome === "unavailable";
    const counted = refused ? reasonLabel(details, reasons) : "none";
    telemetry.decisions.add(1, {
      mode: decision.plan,
      selected_by: decision.selectedBy,
      outcome,
      stage: "job",
      reason: counted,
    });
    const line = {
      ...log,
      outcome,
      attempt,
      ...details,
      ...(refused && { countedReason: counted }),
    };
    // Log a deployment that was selected for a check but could not be checked.
    const selectedButSkipped = outcome === "skipped" && decision.plan !== "skip";
    if (outcome === "unavailable" || outcome === "fail" || selectedButSkipped)
      logger.warn("deploymentChecks.result", line);
    else if (outcome === "skipped") logger.debug("deploymentChecks.result", line);
    else logger.info("deploymentChecks.result", line);
    return outcome;
  };

  if (decision.plan === "skip") return finish("skipped");
  if (!imageReference) return finish("skipped");
  // Taken here, where the plan is known not to be skip; the checks below run in callbacks.
  const checkDecision = { plan: decision.plan, selectedBy: decision.selectedBy };

  const target = {
    imageReference,
    projectRef: deployment.project.externalRef,
    isV4Deployment: deployment.type === "MANAGED",
  };
  const lastAttempt = attempt >= MAX_ATTEMPTS - 1;
  // Another host or a later try may manage, so only an answer that can never change is final.
  const retryLater = (notRead: ImageNotRead, what: string, fields: Record<string, unknown>) => {
    if (notRead.kind === "unreadable" || lastAttempt) return;
    logger.info(`Deployment check ${what} not read, retrying later`, {
      ...log,
      attempt,
      ...fields,
      kind: notRead.kind,
      detail: notRead.reason,
    });
    throw new DeploymentCheckRetryError(`Deployment check ${what} not read, retrying later`);
  };

  // The digest finalize stored: outside the gate, the one the client reported. Depending on where
  // they run, a deployment's runs use it or what the tag points to, so the tag is looked up first:
  // a stored digest that isn't the tag's is a mismatch however either image reads.
  const storedDigest = imageReference.match(/@(sha256:[a-f0-9]{64})$/)?.[1];
  const tag = await lookupTag(target);
  if (tag.kind === "found" && storedDigest !== undefined && storedDigest !== tag.digest) {
    // Final at once, whatever the images hold. Both are still checked once, side by side and with
    // no retries, so the result line says what each held when it could be read. An error on either
    // side is noted in its entry, so the fail is always recorded.
    const checks = await Promise.all(
      [storedDigest, tag.digest].map(async (digest) => {
        try {
          const image = await readImage({ ...target, imageDigest: digest });
          if (image.kind !== "read") {
            return { imageDigest: digest, read: image.kind, detail: image.reason };
          }
          const checked = await controller.check({
            organizationId,
            projectRef: target.projectRef,
            deploymentId: deployment.id,
            imageDigest: digest,
            image: image.image,
            decision: checkDecision,
            stage: "job",
          });
          return { imageDigest: digest, checkId: checked.id, outcome: checked.outcome };
        } catch (error) {
          return { imageDigest: digest, error: errorMessage(error) };
        }
      })
    );
    return finish("fail", {
      reason: "digest_mismatch",
      imageDigest: tag.digest,
      reportedDigest: storedDigest,
      checks,
    });
  }

  // The stored digest when there is one, checked at once even when the lookup didn't answer (as
  // before the lookup existed), or else the tag's. With neither there is nothing to check yet.
  let imageDigest: string;
  if (tag.kind === "found") {
    imageDigest = storedDigest ?? tag.digest;
  } else if (storedDigest !== undefined) {
    imageDigest = storedDigest;
  } else {
    retryLater(tag, "image tag", {});
    const [outcome, details] = imageNotRead(tag);
    return finish(outcome, { ...details, step: "tag" });
  }
  const lookupDetails =
    tag.kind === "found" ? {} : { tagLookup: { kind: tag.kind, detail: tag.reason } };

  // Read fresh on every attempt: the download URLs are short-lived. A check is only asked for with
  // the image.
  const read = await readImage({ ...target, imageDigest });
  if (read.kind !== "read") {
    retryLater(read, "image", { imageDigest });
    const [outcome, details] = imageNotRead(read);
    return finish(outcome, { ...details, ...lookupDetails });
  }
  // Timed from here, so the duration stays the check's own and not the image read's.
  const startedAt = performance.now();
  const result = await controller.check({
    organizationId,
    projectRef: deployment.project.externalRef,
    deploymentId: deployment.id,
    imageDigest,
    image: read.image,
    decision: checkDecision,
    stage: "job",
  });
  const durationMs = Math.round(performance.now() - startedAt);
  telemetry.duration.record(durationMs, { mode: decision.plan, outcome: result.outcome });

  if (result.outcome === "unavailable" && result.retryable && !lastAttempt) {
    logger.info("Deployment check unavailable, retrying later", {
      ...log,
      checkId: result.id,
      attempt,
      durationMs,
    });
    throw new DeploymentCheckRetryError("Deployment check unavailable, retrying later");
  }

  if (tag.kind !== "found") {
    // The stored image was checked, but what the tag points to never was. Any answer but a pass
    // is final and stands at once, so a scan that already answered is never asked for again. A
    // pass waits for the lookup, tried again on a later attempt; on the last one the lookup's
    // answer stands, so the monitors for checks without an answer see it.
    if (result.outcome !== "pass") {
      return finish(result.outcome, {
        checkId: result.id,
        durationMs,
        ...answerReason(result),
        ...lookupDetails,
      });
    }
    const checked = { checkId: result.id, checkOutcome: result.outcome };
    retryLater(tag, "image tag", checked);
    const [outcome, details] = imageNotRead(tag);
    return finish(outcome, { ...details, step: "tag", ...checked, durationMs });
  }
  return finish(result.outcome, { checkId: result.id, durationMs, ...answerReason(result) });
}

type ImageNotRead = DeploymentCheckNotRead;

/**
 * The webapp's own reasons (a result line's `reason`), as `deployment_checks.decisions_total`
 * counts them. `error` there is the gate failing in the webapp: counted as `webapp_error`, apart
 * from any reason of the plugin's.
 */
const WEBAPP_REASONS: ReadonlyMap<string, string> = new Map([
  ...[
    "image_not_read",
    "image_unreadable",
    "image_read_not_configured",
    "image_missing",
    "image_unknown",
    "no_image_reference",
    "not_a_single_image",
    "digest_mismatch",
  ].map((reason) => [reason, reason] as const),
  ["error", "webapp_error"],
]);

/** The plugin's reasons counted by name: listed, short and lowercase, and only so many. */
const PLUGIN_REASON = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_PLUGIN_REASONS = 32;

const pluginReasonsByController = new WeakMap<DeploymentChecksController, ReadonlySet<string>>();

/**
 * The plugin's own reasons the count may name: the ones its controller lists, never one of the
 * webapp's labels, `none` or `other`, read once per controller. Any other reason a plugin sends
 * counts as `other`, so the label stays bounded whatever it sends.
 */
function pluginReasons(controller: DeploymentChecksController): ReadonlySet<string> {
  const known = pluginReasonsByController.get(controller);
  if (known) return known;
  const taken = new Set([...WEBAPP_REASONS.values(), "none", "other"]);
  let listed: readonly unknown[] = [];
  try {
    if (Array.isArray(controller.reasons)) listed = controller.reasons;
  } catch {
    // A plugin's list can't stop a check: its reasons then count as `other`.
  }
  const reasons = new Set(
    listed
      .filter(
        (reason): reason is string =>
          typeof reason === "string" && PLUGIN_REASON.test(reason) && !taken.has(reason)
      )
      .slice(0, MAX_PLUGIN_REASONS)
  );
  pluginReasonsByController.set(controller, reasons);
  return reasons;
}

/**
 * What `deployment_checks.decisions_total` counts a refused or unanswered decision under: the
 * webapp's own reason, else the plugin's (`checkReason`). One it doesn't know, or none at all,
 * counts as `other`. Every other decision counts as `none`.
 */
function reasonLabel(details: Record<string, unknown>, plugin: ReadonlySet<string>): string {
  const { reason, checkReason } = details;
  if (reason !== undefined) {
    return (typeof reason === "string" && WEBAPP_REASONS.get(reason)) || "other";
  }
  if (checkReason !== undefined) {
    return typeof checkReason === "string" && plugin.has(checkReason) ? checkReason : "other";
  }
  return "other";
}

/**
 * The plugin's reason for an answer, for the result line and the count. It goes on the line as
 * `checkReason`, apart from the webapp's own `reason`; one that isn't short and lowercase as
 * `other`.
 */
function answerReason(answer: DeploymentCheckResult): { checkReason?: string } {
  if (answer.reason === undefined || answer.outcome === "pass" || answer.outcome === "flagged") {
    return {};
  }
  const valid = typeof answer.reason === "string" && PLUGIN_REASON.test(answer.reason);
  return { checkReason: valid ? answer.reason : "other" };
}

const IMAGE_NOT_READ_REASONS: Record<ImageNotRead["kind"], string> = {
  retry: "image_not_read",
  unreadable: "image_unreadable",
  not_configured: "image_read_not_configured",
};

/**
 * What an image that wasn't read counts as. One that can never be read (not a single image, over
 * the caps, not the project's own) fails, like an image the checker can't read. One that a later
 * read or another host may manage has no answer.
 */
function imageNotRead(read: ImageNotRead): ["fail" | "unavailable", Record<string, unknown>] {
  return [
    read.kind === "unreadable" ? "fail" : "unavailable",
    { reason: IMAGE_NOT_READ_REASONS[read.kind], detail: read.reason },
  ];
}

/** What a deploy the check refused says. The reason stays in the logs. */
export function deploymentRefusedMessage(deploymentFriendlyId: string): string {
  return `This deployment could not be completed. If you think this is a mistake, contact support and provide the ID: ${deploymentFriendlyId}.`;
}

/** What a deploy says when its check had no answer. */
export const DEPLOYMENT_CHECK_UNAVAILABLE_MESSAGE =
  "This deployment could not be completed right now. Please deploy again in a few minutes.";

/** The error a refused deploy is failed with. */
const REFUSED_ERROR_NAME = "DeploymentFailed";

export type DeploymentGateResult =
  /** The deploy goes on, with the tag's digest when the digest check enforces it. */
  | { kind: "proceed"; checked: false; imageDigest?: string; wentLive?: undefined }
  /**
   * It went live on the gate wait without an answer, pinned to the tag's digest, with exactly these
   * machine images, and is checked after.
   */
  | {
      kind: "proceed";
      checked: false;
      imageDigest: string;
      wentLive: true;
      machineImageReferences: string[];
    }
  /** The deploy goes on with the resolved digest, and exactly these machine images. */
  | { kind: "proceed"; checked: true; imageDigest: string; machineImageReferences: string[] }
  | { kind: "refuse"; error: { name: string; message: string } };

/**
 * The finalize request with the digest to store in place of the client's, when there is one: from
 * the gate, or from the digest check in enforce mode.
 */
export function withResolvedDigest<T extends { imageDigest?: string }>(
  body: T,
  gate: DeploymentGateResult
): T {
  return gate.kind === "proceed" && gate.imageDigest
    ? { ...body, imageDigest: gate.imageDigest }
    : body;
}

export type DeploymentGateDependencies = {
  /** The waits a decision may ask for, in ms; one outside them is ignored. Tests use shorter ones. */
  failOpenAfterMsRange?: { min: number; max: number };
  /** Null means no plugin. Loaded when left out. */
  controller?: DeploymentChecksController | null;
  canRun?: () => boolean;
  /** What the deployment's tag points to. The registry by default. */
  resolveImage?: (input: {
    imageReference: string;
    isV4Deployment: boolean;
  }) => Promise<ResolvedImage>;
  readImage?: (input: DeploymentCheckImageInput) => Promise<DeploymentCheckImageRead>;
  /** Moves the deployment's DEPLOYING timeout out once. */
  extendTimeout?: (deploymentId: string) => Promise<void>;
  telemetry?: DeploymentCheckTelemetry;
  /** How long the digest check waits for the tag. */
  digestLookupTimeoutMs?: number;
};

/** Manifest types accepted for a deploy checked at finalize. */
const ACCEPTED_MANIFEST_TYPES: ReadonlySet<string> = new Set([
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
]);

function resolveImageFromRegistry({
  imageReference,
  isV4Deployment,
}: {
  imageReference: string;
  isV4Deployment: boolean;
}): Promise<ResolvedImage> {
  return resolveEcrImageDigest({
    imageReference,
    registryConfig: getRegistryConfig(isV4Deployment),
  });
}

async function extendDeployingTimeout(deploymentId: string): Promise<void> {
  const { TimeoutDeploymentService } = await import("./services/timeoutDeployment.server");
  await TimeoutDeploymentService.enqueue(
    deploymentId,
    "DEPLOYING",
    "Indexing timed out",
    new Date(Date.now() + env.DEPLOY_TIMEOUT_MS)
  );
}

const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/;

/** Decisions made without the org's settings. */
const UNREADABLE_SETTINGS: ReadonlySet<string> = new Set(["settings_unavailable", "org_not_found"]);

/**
 * The gate waits finalize accepts: from 30 s, so a plugin bug can't let gated deploys go live at
 * once, to 240 s, about as long as one check may take.
 */
const FAIL_OPEN_AFTER_MS_RANGE = { min: 30_000, max: 240_000 };

/** The wait a gated decision asks for, if it is one finalize can use; else none (wait as before). */
function failOpenAfterMsOf(
  decision: DeploymentCheckDecision,
  range: { min: number; max: number }
): number | undefined {
  const ms = decision.failOpenAfterMs;
  return typeof ms === "number" && Number.isFinite(ms) && ms >= range.min && ms <= range.max
    ? ms
    : undefined;
}

const WAIT_ENDED = Symbol("wait ended");

/** `promise`, or WAIT_ENDED when it hasn't settled within `ms`. Rejects when it rejects in time. */
async function waitAtMost<T>(promise: Promise<T>, ms: number): Promise<T | typeof WAIT_ENDED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof WAIT_ENDED>((resolve) => {
        timer = setTimeout(() => resolve(WAIT_ENDED), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The finalize-time step. Says whether the deploy goes on, and with which image digest. Never
 * throws. A refusal carries a generic message; the reason stays in the logs.
 */
export async function gateDeployment(
  deployment: {
    id: string;
    friendlyId: string;
    imageReference: string | null;
    type: string | null;
    organizationId: string;
    projectRef: string;
    /** Each named machine's image, pinned by digest, as finalize stored it. */
    machineImages?: { machineId: string; imageReference: string }[];
  },
  clientImageDigest: string | undefined,
  {
    controller: injectedController,
    canRun = () =>
      deploymentChecksCanRun({ requirePlugins: env.REQUIRE_PLUGINS === "1", cloud: isCloud() }),
    resolveImage = resolveImageFromRegistry,
    readImage = readImageFromRegistry,
    extendTimeout = extendDeployingTimeout,
    telemetry = defaultTelemetry,
    digestLookupTimeoutMs = DIGEST_LOOKUP_TIMEOUT_MS,
    failOpenAfterMsRange = FAIL_OPEN_AFTER_MS_RANGE,
  }: DeploymentGateDependencies = {}
): Promise<DeploymentGateResult> {
  if (!canRun()) return { kind: "proceed", checked: false };

  let controller: DeploymentChecksController | null;
  try {
    controller =
      injectedController === undefined ? await getDeploymentChecksController() : injectedController;
  } catch (error) {
    logger.error("deploymentChecks.gatePluginFailed", {
      deploymentId: deployment.id,
      error: errorMessage(error),
    });
    controller = null;
  }
  if (!controller) {
    telemetry.pluginMissing.add(1);
    logger.error("deploymentChecks.gateNoPlugin", { deploymentId: deployment.id });
    return { kind: "proceed", checked: false };
  }
  const checks = controller;
  const reasons = pluginReasons(checks);

  const log = {
    deploymentId: deployment.id,
    deploymentFriendlyId: deployment.friendlyId,
    organizationId: deployment.organizationId,
    projectRef: deployment.projectRef,
    stage: "finalize",
  };
  // Asks the user to deploy again when retrying may help.
  const refusal = (deployAgain: boolean): DeploymentGateResult => ({
    kind: "refuse",
    error: {
      name: REFUSED_ERROR_NAME,
      message: deployAgain
        ? DEPLOYMENT_CHECK_UNAVAILABLE_MESSAGE
        : deploymentRefusedMessage(deployment.friendlyId),
    },
  });

  let decision: DeploymentCheckDecision;
  try {
    decision = validDecision(
      await checks.decide({
        organizationId: deployment.organizationId,
        deploymentId: deployment.id,
        stage: "finalize",
      })
    );
  } catch (error) {
    // Recorded, and the deploy goes on: every deploy needs a decision, so refusing would stop them
    // all.
    telemetry.decisions.add(1, {
      mode: "skip",
      selected_by: "decision_failed",
      outcome: "skipped",
      stage: "finalize",
      reason: "none",
    });
    logger.error("deploymentChecks.result", {
      ...log,
      mode: "skip",
      selectedBy: "decision_failed",
      outcome: "skipped",
      error: errorMessage(error),
    });
    return { kind: "proceed", checked: false };
  }

  if (decision.plan !== "gate") {
    if (UNREADABLE_SETTINGS.has(decision.selectedBy)) {
      // Counted at finalize, like the job counts it.
      telemetry.decisions.add(1, {
        mode: decision.plan,
        selected_by: decision.selectedBy,
        outcome: "skipped",
        stage: "finalize",
        reason: "none",
      });
      logger.warn("deploymentChecks.result", {
        ...log,
        mode: decision.plan,
        selectedBy: decision.selectedBy,
        outcome: "skipped",
      });
    }
    return checkReportedDigest(decision.digestCheck, deployment, clientImageDigest, {
      resolveImage,
      telemetry,
      // The checks plan too, so the line says why the gate didn't check this deploy.
      log: { ...log, plan: decision.plan, selectedBy: decision.selectedBy },
      refused: refusal,
      timeoutMs: digestLookupTimeoutMs,
    });
  }

  // A gated decision may have a wait (the plugin decides which do): once its images' checks have run
  // that long with no answer but passes and flags, the deploy goes live pinned to the tag's digest
  // and the check after the deploy checks it. Any other answer that came within the wait (a fail,
  // or no answer) refuses it, as without a wait. Every line the gate logs for a decision with one
  // carries it, whatever the outcome (a refusal before the checks start too), so a saved wait shows
  // on the first gated deploy it applies to.
  const failOpenAfterMs = failOpenAfterMsOf(decision, failOpenAfterMsRange);
  const gateLog = {
    ...log,
    mode: decision.plan,
    selectedBy: decision.selectedBy,
    ...(failOpenAfterMs === undefined ? {} : { failOpenAfterMs }),
  };
  // Counted under `counted`'s reason: the refusing image's, which may be a machine image's while
  // the line's top level is the deployment image's.
  const refuse = (
    outcome: "fail" | "unavailable",
    deployAgain: boolean,
    details: Record<string, unknown>,
    counted: Record<string, unknown> = details
  ): DeploymentGateResult => {
    const countedReason = reasonLabel(counted, reasons);
    telemetry.decisions.add(1, {
      mode: "gate",
      selected_by: decision.selectedBy,
      outcome,
      stage: "finalize",
      reason: countedReason,
    });
    // The line carries the reason it's counted under, so queries group refusals as the metric does.
    logger.warn("deploymentChecks.result", { ...gateLog, outcome, ...details, countedReason });
    return refusal(outcome === "unavailable" && deployAgain);
  };

  // `outcomes`: each image's answer by the end of the wait (pending for one still checking).
  const goLive = (imageDigest: string, outcomes: string[]): DeploymentGateResult => {
    const reason = "gate_wait";
    telemetry.decisions.add(1, {
      mode: "gate",
      selected_by: decision.selectedBy,
      outcome: "went_live",
      stage: "finalize",
      reason,
    });
    logger.warn("deploymentChecks.result", {
      ...gateLog,
      outcome: "went_live",
      reason,
      imageDigest,
      outcomes,
    });
    return {
      kind: "proceed",
      checked: false,
      imageDigest,
      wentLive: true,
      machineImageReferences: (deployment.machineImages ?? []).map(
        (machine) => machine.imageReference
      ),
    };
  };
  // Each image's answer that comes after the deploy went live, as it comes: logged with that
  // image's own details, and the deploy's first failed one counted (late_fail), so it can page
  // before the check after the deploy has run, whatever the other images answer.
  const noteLateAnswers = (late: { answer: Promise<GateImageAnswer>; machineId?: string }[]) => {
    let failCounted = false;
    for (const { answer, machineId } of late) {
      const imageLog = machineId ? { ...gateLog, machineId } : gateLog;
      void answer.then(
        (answered) => {
          if (answered.outcome === "fail" && !failCounted) {
            failCounted = true;
            telemetry.decisions.add(1, {
              mode: "gate",
              selected_by: decision.selectedBy,
              outcome: "late_fail",
              stage: "finalize",
              reason: reasonLabel(answered.details, reasons),
            });
          }
          logger.warn("deploymentChecks.answerAfterWentLive", {
            ...imageLog,
            outcome: answered.outcome,
            ...answered.details,
          });
        },
        (error: unknown) => {
          logger.warn("deploymentChecks.answerAfterWentLive", {
            ...imageLog,
            error: errorMessage(error),
          });
        }
      );
    }
  };

  // Once, so the finalize steps fit in the DEPLOYING timeout.
  try {
    await extendTimeout(deployment.id);
  } catch (error) {
    logger.warn("deploymentChecks.gateTimeoutNotExtended", {
      ...gateLog,
      error: errorMessage(error),
    });
  }

  try {
    if (!deployment.imageReference) {
      return refuse("unavailable", false, { reason: "no_image_reference" });
    }
    const imageReference = deployment.imageReference;
    const isV4Deployment = deployment.type === "MANAGED";
    const resolved = await resolveImage({ imageReference, isV4Deployment });
    if (resolved.kind !== "found") {
      return refuse("unavailable", true, { reason: `image_${resolved.kind}` });
    }
    if (!ACCEPTED_MANIFEST_TYPES.has(resolved.mediaType ?? "")) {
      return refuse("fail", false, { reason: "not_a_single_image", mediaType: resolved.mediaType });
    }
    // A malformed reported digest is ignored.
    const reported = clientImageDigest?.trim() || undefined;
    if (reported !== undefined && SHA256_DIGEST.test(reported) && reported !== resolved.digest) {
      return refuse("fail", false, {
        reason: "digest_mismatch",
        imageDigest: resolved.digest,
        reportedDigest: reported.slice(0, 80),
      });
    }

    // A check is only asked for with the image. Read fresh for every check: the download URLs are
    // short-lived.
    const checkImage = async (image: {
      imageReference: string;
      imageDigest: string;
      machineId?: string;
    }): Promise<GateImageAnswer> => {
      const imageLog = image.machineId ? { ...gateLog, machineId: image.machineId } : gateLog;
      const check = async (): Promise<DeploymentCheckResult | ImageNotRead> => {
        const read = await readImage({
          imageReference: image.imageReference,
          imageDigest: image.imageDigest,
          projectRef: deployment.projectRef,
          isV4Deployment,
        });
        if (read.kind !== "read") return read;
        return checks.check({
          organizationId: deployment.organizationId,
          projectRef: deployment.projectRef,
          deploymentId: deployment.id,
          imageDigest: image.imageDigest,
          image: read.image,
          decision: { plan: "gate", selectedBy: decision.selectedBy },
          stage: "finalize",
        });
      };
      const worthAnotherTry = (answer: DeploymentCheckResult | ImageNotRead) =>
        "outcome" in answer
          ? answer.outcome === "unavailable" && answer.retryable
          : answer.kind === "retry";

      const startedAt = performance.now();
      let answer = await check();
      // A check that ran before a second read failed, kept for the log line.
      let earlierCheckId: string | undefined;
      if (worthAnotherTry(answer) && performance.now() - startedAt < GATE_RECHECK_WITHIN_MS) {
        logger.info("deploymentChecks.gateRecheck", {
          ...imageLog,
          ...("outcome" in answer
            ? { checkId: answer.id }
            : { reason: IMAGE_NOT_READ_REASONS[answer.kind], detail: answer.reason }),
        });
        if ("outcome" in answer) earlierCheckId = answer.id;
        answer = await check();
      }
      const durationMs = Math.round(performance.now() - startedAt);
      // The last answer is an image read, not a check, so no check duration is recorded.
      if (!("outcome" in answer)) {
        const [outcome, details] = imageNotRead(answer);
        return {
          outcome,
          deployAgain: answer.kind !== "unreadable",
          details: {
            ...details,
            durationMs,
            ...(earlierCheckId ? { checkId: earlierCheckId } : {}),
          },
        };
      }
      telemetry.duration.record(durationMs, { mode: "gate", outcome: answer.outcome });
      return {
        outcome: answer.outcome,
        deployAgain: answer.retryable,
        details: { checkId: answer.id, durationMs, ...answerReason(answer) },
      };
    };

    const machineImages = (deployment.machineImages ?? []).map((machine) => ({
      machineId: machine.machineId,
      ...splitPinnedReference(machine.imageReference),
    }));
    // Like the deployment's image: some runs pull by tag, so each tag must point to the digest
    // that is checked.
    const machineTags = await Promise.all(
      machineImages.map((machine) => resolveImage({ ...machine, isV4Deployment }))
    );
    const tagRefusals = machineTags.flatMap((tag, i): GateImageRefusal[] => {
      const machine = machineImages[i]!;
      const machineLog = { machineId: machine.machineId, imageDigest: machine.imageDigest };
      if (tag.kind !== "found") {
        return [
          {
            outcome: "unavailable",
            deployAgain: true,
            details: { ...machineLog, reason: `image_${tag.kind}` },
          },
        ];
      }
      if (!ACCEPTED_MANIFEST_TYPES.has(tag.mediaType ?? "")) {
        return [
          {
            outcome: "fail",
            deployAgain: false,
            details: { ...machineLog, reason: "not_a_single_image", mediaType: tag.mediaType },
          },
        ];
      }
      if (tag.digest !== machine.imageDigest) {
        return [
          {
            outcome: "fail",
            deployAgain: false,
            details: { ...machineLog, reason: "digest_mismatch", tagDigest: tag.digest },
          },
        ];
      }
      return [];
    });
    if (tagRefusals.length > 0) {
      const worst = mostFinalRefusal(tagRefusals);
      return refuse(worst.outcome, worst.deployAgain, worst.details);
    }

    const images: { imageReference: string; imageDigest: string; machineId?: string }[] = [
      { imageReference, imageDigest: resolved.digest },
      ...machineImages,
    ];
    // Each image's answer as it comes, so the end of a wait sees the ones that came in time.
    const settled: (GateImageAnswer | undefined)[] = images.map(() => undefined);
    const imageAnswers = images.map((image, i) =>
      checkImage(image).then((answer) => (settled[i] = answer))
    );
    const allAnswered = Promise.all(imageAnswers);
    let answers: GateImageAnswer[];
    if (failOpenAfterMs === undefined) {
      answers = await allAnswered;
    } else {
      const answered = await waitAtMost(allAnswered, failOpenAfterMs);
      if (answered === WAIT_ENDED) {
        // Whatever happens next, an error in an image still checking must not go unhandled.
        allAnswered.catch(() => undefined);
        // An image that failed, or had no answer, within the wait refuses the deploy even when
        // another is still checking. A busy or unreachable checker is asked again for longer than
        // the longest wait, so its no answer comes after the wait; a checker that answers at once
        // without a verdict (it refused the request, or the image couldn't be read) refuses here.
        const refused = images.flatMap((image, i) => {
          const answer = settled[i];
          return answer && isRefusal(answer) ? [{ image, answer }] : [];
        });
        if (refused.length > 0) {
          const worst = mostFinalRefusal(refused.map(({ answer }) => answer));
          const { image } = refused.find(({ answer }) => answer === worst)!;
          return refuse(
            worst.outcome,
            worst.deployAgain,
            {
              ...worst.details,
              ...(image.machineId ? { machineId: image.machineId } : {}),
              imageDigest: image.imageDigest,
            },
            worst.details
          );
        }
        noteLateAnswers(
          images.flatMap((image, i) =>
            settled[i] === undefined
              ? [{ answer: imageAnswers[i]!, machineId: image.machineId }]
              : []
          )
        );
        return goLive(
          resolved.digest,
          settled.map((answer) => answer?.outcome ?? "pending")
        );
      }
      answers = answered;
    }
    const [deploymentAnswer, ...machineAnswers] = answers;
    // The deployment image's details stay at the top level; each machine image's go in a list.
    const details = {
      ...deploymentAnswer!.details,
      ...(machineImages.length > 0
        ? {
            machines: machineAnswers.map((answer, i) => ({
              machineId: machineImages[i]!.machineId,
              imageDigest: machineImages[i]!.imageDigest,
              outcome: answer.outcome,
              ...answer.details,
            })),
          }
        : {}),
    };

    // Any image that doesn't pass refuses the deploy, with the most final answer among them.
    const refusals = answers.filter(isRefusal);
    if (refusals.length > 0) {
      const worst = mostFinalRefusal(refusals);
      // The message depends on whether retrying may help. Counted under the refusing image's
      // reason, which may be a machine image's.
      return refuse(worst.outcome, worst.deployAgain, details, worst.details);
    }

    const outcome = answers.some((answer) => answer.outcome === "flagged") ? "flagged" : "pass";
    telemetry.decisions.add(1, {
      mode: "gate",
      selected_by: decision.selectedBy,
      outcome,
      stage: "finalize",
      reason: "none",
    });
    logger.info("deploymentChecks.result", { ...gateLog, outcome, ...details });
    return {
      kind: "proceed",
      checked: true,
      imageDigest: resolved.digest,
      machineImageReferences: (deployment.machineImages ?? []).map(
        (machine) => machine.imageReference
      ),
    };
  } catch (error) {
    // Counted as `webapp_error`.
    return refuse("unavailable", true, { reason: "error", error: errorMessage(error) });
  }
}

/**
 * How long finalize waits for the tag in a digest check. The lookup asks again for about 3 s for a
 * tag that isn't there yet, on the same registry client (see `createBatchGetImageSender`).
 */
const DIGEST_LOOKUP_TIMEOUT_MS = 10_000;

const LOOKUP_TIMED_OUT = Symbol("lookup timed out");

type DigestCheckResult =
  | "match"
  | "mismatch"
  | "no_reported_digest"
  | "lookup_failed"
  | "no_image_reference"
  | "not_checkable";

/**
 * The digest check, for a deploy the gate doesn't check: compares the digest the client reported
 * with the one its tag points to. It covers the deployment's main image, not its named machine
 * images. Shadow records the result and changes nothing. Enforce refuses a mismatch, and otherwise
 * gives the tag's digest to store. When the tag can't be confirmed now (missing, an error or a
 * timeout), shadow lets the deploy go on with the reported digest, as before, and enforce asks for
 * another deploy, as the gate does. A deploy whose tag can never be looked up (no image reference,
 * a registry that isn't ECR, or a reference that doesn't parse) goes on unchecked in both modes,
 * since asking again wouldn't help. The check after the deploy compares them again only for a
 * deploy it checks, not for one it skips. Never throws.
 */
async function checkReportedDigest(
  mode: DeploymentDigestCheckMode | undefined,
  deployment: { imageReference: string | null; type: string | null },
  clientImageDigest: string | undefined,
  {
    resolveImage,
    telemetry,
    log,
    refused,
    timeoutMs,
  }: {
    resolveImage: NonNullable<DeploymentGateDependencies["resolveImage"]>;
    telemetry: DeploymentCheckTelemetry;
    log: Record<string, unknown>;
    refused: (deployAgain: boolean) => DeploymentGateResult;
    timeoutMs: number;
  }
): Promise<DeploymentGateResult> {
  const unchecked: DeploymentGateResult = { kind: "proceed", checked: false };
  if (mode !== "shadow" && mode !== "enforce") return unchecked;
  // A tag that can't be confirmed: enforce asks for another deploy, as the gate does.
  const notConfirmed = mode === "enforce" ? refused(true) : unchecked;

  // Set once the lookup has run, so a deploy without an image records no lookup time.
  let lookupMs: number | undefined;
  const record = (result: DigestCheckResult, details: Record<string, unknown> = {}) => {
    telemetry.digestChecks.add(1, { mode, result });
    if (lookupMs !== undefined) telemetry.digestLookupDuration.record(lookupMs, { mode, result });
    const timing = lookupMs === undefined ? {} : { lookupMs };
    const line = { ...log, mode, result, ...timing, ...details };
    // Most deploys match or report no digest, and a registry it can't ask says the same every
    // time: those lines are debug, the metric counts them.
    if (result === "match" || result === "no_reported_digest" || result === "not_checkable") {
      logger.debug("deploymentChecks.digestCheck", line);
    } else {
      logger.warn("deploymentChecks.digestCheck", line);
    }
  };

  if (!deployment.imageReference) {
    record("no_image_reference");
    return unchecked;
  }

  let timer: NodeJS.Timeout | undefined;
  let resolved: ResolvedImage | typeof LOOKUP_TIMED_OUT;
  const startedAt = performance.now();
  const elapsedMs = () => Math.round(performance.now() - startedAt);
  try {
    resolved = await Promise.race([
      resolveImage({
        imageReference: deployment.imageReference,
        isV4Deployment: deployment.type === "MANAGED",
      }),
      new Promise<typeof LOOKUP_TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(LOOKUP_TIMED_OUT), timeoutMs);
      }),
    ]);
  } catch (error) {
    lookupMs = elapsedMs();
    record("lookup_failed", { reason: "error", error: errorMessage(error) });
    return notConfirmed;
  } finally {
    clearTimeout(timer);
  }
  lookupMs = elapsedMs();
  if (resolved === LOOKUP_TIMED_OUT) {
    record("lookup_failed", { reason: "timeout", timeoutMs });
    return notConfirmed;
  }
  if (resolved.kind === "unknown" && resolved.unsupported) {
    record("not_checkable");
    return unchecked;
  }
  if (resolved.kind !== "found") {
    record("lookup_failed", { reason: `image_${resolved.kind}` });
    return notConfirmed;
  }

  const enforced: DeploymentGateResult =
    mode === "enforce"
      ? { kind: "proceed", checked: false, imageDigest: resolved.digest }
      : unchecked;
  // Finalize ignores a malformed reported digest, so it counts as none. It is client text, so only
  // the fact is logged.
  const reported = clientImageDigest?.trim() || undefined;
  if (reported === undefined || !SHA256_DIGEST.test(reported)) {
    record("no_reported_digest", {
      imageDigest: resolved.digest,
      ...(reported === undefined ? {} : { reportedDigestMalformed: true }),
    });
    return enforced;
  }
  if (reported !== resolved.digest) {
    record("mismatch", { imageDigest: resolved.digest, reportedDigest: reported });
    return mode === "enforce" ? refused(false) : unchecked;
  }
  record("match", { imageDigest: resolved.digest });
  return enforced;
}

type GateImageAnswer = {
  outcome: DeploymentCheckOutcome;
  /** Only for unavailable: deploying again may get an answer. */
  deployAgain: boolean;
  details: Record<string, unknown>;
};

type GateImageRefusal = GateImageAnswer & { outcome: "fail" | "unavailable" };

function isRefusal(answer: GateImageAnswer): answer is GateImageRefusal {
  return answer.outcome === "fail" || answer.outcome === "unavailable";
}

/** How final a refusal is: a fail, then no answer that won't change, then one that may. */
function refusalRank({ outcome, deployAgain }: GateImageRefusal): number {
  if (outcome === "fail") return 2;
  return deployAgain ? 0 : 1;
}

function mostFinalRefusal(refusals: GateImageRefusal[]): GateImageRefusal {
  return refusals.reduce((a, b) => (refusalRank(b) > refusalRank(a) ? b : a));
}

/** A `tag@digest` reference as its tag and digest. The digest is empty when there is none. */
function splitPinnedReference(pinned: string): { imageReference: string; imageDigest: string } {
  const at = pinned.lastIndexOf("@");
  return at < 0
    ? { imageReference: pinned, imageDigest: "" }
    : { imageReference: pinned.slice(0, at), imageDigest: pinned.slice(at + 1) };
}

const PLANS: ReadonlySet<string> = new Set(["gate", "shadow", "skip"]);

/** The plugin's decision. Throws for one this host can't act on. */
function validDecision(decision: DeploymentCheckDecision | undefined): DeploymentCheckDecision {
  if (!decision || !PLANS.has(decision.plan) || typeof decision.selectedBy !== "string")
    throw new Error("Invalid deployment check decision");
  return decision;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
