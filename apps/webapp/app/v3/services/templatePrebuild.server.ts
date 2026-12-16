import { setTimeout as sleep } from "node:timers/promises";
import { Agent } from "undici";
import { z } from "zod";
import { getMeter, type Meter } from "@internal/tracing";
import { machineNameOf, RetryOptions, type MachinePresetName } from "@trigger.dev/core/v3";
import type { Prisma, RuntimeEnvironmentType } from "@trigger.dev/database";
import { prisma as defaultPrisma, type PrismaClientOrTransaction } from "~/db.server";
import { env } from "~/env.server";
import { isOrgMigrated } from "~/runEngine/concerns/computeMigration.server";
import { logger } from "~/services/logger.server";
import type { TaskMetadataCache } from "~/services/taskMetadataCache.server";
import { taskMetadataCacheInstance } from "~/services/taskMetadataCacheInstance.server";
import { defaultMachine, getEntitlement } from "~/services/platform.v3.server";
import { singleton } from "~/utils/singleton";
import { FEATURE_FLAG } from "~/v3/featureFlags";
import { makeFlag, orgFlags } from "~/v3/featureFlags.server";
import { globalFlagsRegistry } from "~/v3/globalFlagsRegistry.server";
import { machinePresetFromConfig, machinePresetFromName } from "~/v3/machinePresets.server";
import { resolveComputeAccess } from "~/v3/regionAccess.server";
import { WorkerGroupService } from "~/v3/services/worker/workerGroupService.server";
import {
  backingForQueue,
  selfBackingWorkerGroups,
  workerRegionRegistry,
} from "~/v3/workerRegions.server";

/** A named machine's image, which gets its own template. */
export type MachineImage = { machineId: string; imageReference: string };

// wait: hold finalisation until the builder replies or times out. shadow: fire and
// forget. Neither ever fails the deploy. require: as wait, and the finalizer fails the
// deploy when no template was stored.
export type TemplatePrebuildMode = "require" | "wait" | "shadow" | "skip";

export type TemplatePrebuildReason =
  | "no-builder"
  | "no-project"
  | "microvm-native"
  | "migrated"
  | "compute-access"
  | "rollout"
  | "none";

export type TemplateBuildOutcome =
  | "built"
  | "already_there"
  | "failed"
  | "timeout"
  | "rate_limited"
  /** Built, but not stored over the different key the deployment or machine already has. */
  | "key_differs";

/** Why a deploy was or was not eligible, logged when the prebuild is skipped. */
type EligibilityDiagnostics = {
  organizationId?: string;
  workloadType?: string;
  masterQueue?: string;
  hasBacking?: boolean;
  registryRows?: number | "cold";
  migrated?: boolean;
  eligible?: boolean;
};

type TemplateBuildRequestSkip = "no_builder" | "has_key" | "no_pinned_image";

/** Why a 2xx from the builder still ended as `failed`: the key was not written. */
export type TemplateKeyStoreFailure = "invalid_template_id" | "not_stored" | "store_error";

export type TemplateBuildResult =
  | { outcome: Exclude<TemplateBuildOutcome, "failed">; templateKey?: string }
  | { outcome: "failed"; reason?: TemplateKeyStoreFailure };

/** What the builder did about one deploy snapshot: `built`, `found`, `skipped` or `failed`. */
export type DeploySnapshotReport = {
  /** The named machine whose image it is over; absent for the deployment's own image. */
  machineId?: string;
  cpus?: number;
  memoryMb?: number;
  outcome: string;
  reason?: string;
};

export type TemplateBuildRequestResult = {
  deploymentId: string;
  friendlyId?: string;
  shortCode?: string;
  projectRef?: string;
  environmentType?: RuntimeEnvironmentType;
  /** The key the deployment has after the request, when it has one. */
  templateKey?: string;
  /** Each named machine's own build, when the request built any. */
  machines?: { machineId: string; outcome: TemplateBuildOutcome }[];
  /** The builder's deploy snapshot outcomes across the image, its machines and task presets. */
  deploySnapshots?: DeploySnapshotReport[];
} & (
  | TemplateBuildResult
  | { outcome: "skipped"; reason: TemplateBuildRequestSkip }
  | { outcome: "not_found" }
  | { outcome: "ambiguous" }
);

const BUILD_REQUEST_CONCURRENCY = 10;

export const TEMPLATE_BUILD_RETRY_JOB = "templateBuildRetry" as const;
/** The first retry: a build that outlived the deploy's timeout has usually finished on the
 * builder by then, so this one finds it. */
export const TEMPLATE_BUILD_RETRY_DELAY_MS = 60_000;
/** Four more after the first, 2 to 4, 4 to 8, 8 to 16 and 16 minutes apart, so a builder restart
 * or a run of full build slots is ridden out, and an image that never builds gives up within
 * about an hour. The worker counts attempts from zero. */
export const TEMPLATE_BUILD_RETRY = {
  maxAttempts: 5,
  factor: 2,
  minTimeoutInMs: 120_000,
  maxTimeoutInMs: 960_000,
  randomize: true,
};

export const TemplateBuildRetryPayloadSchema = z.object({
  deploymentId: z.string(),
  organizationId: z.string().optional(),
  /** Why the deploy was eligible, for the log. */
  reason: z.string(),
});
export type TemplateBuildRetryPayload = z.infer<typeof TemplateBuildRetryPayloadSchema>;

export type TemplateBuildRetryOutcome =
  | TemplateBuildRequestResult["outcome"]
  | "not_live"
  | "gave_up";

/** A row with no template key yet, or already this one. */
function unchangedKey(templateKey: string) {
  return { OR: [{ templateKey: null }, { templateKey }] };
}

/** Outcomes that leave the deployment, or one of its machines, without a template key. */
function lacksKey(outcome: TemplateBuildRequestResult["outcome"]): boolean {
  return outcome === "failed" || outcome === "timeout" || outcome === "rate_limited";
}

async function enqueueTemplateBuildRetry(payload: TemplateBuildRetryPayload): Promise<void> {
  // Lazy: the worker's catalog imports this module.
  const { commonWorker } = await import("~/v3/commonWorker.server");
  await commonWorker.enqueueOnce({
    id: `${TEMPLATE_BUILD_RETRY_JOB}:${payload.deploymentId}`,
    job: TEMPLATE_BUILD_RETRY_JOB,
    payload,
    availableAt: new Date(Date.now() + TEMPLATE_BUILD_RETRY_DELAY_MS),
  });
}

export type TemplateBuilderConfig = {
  url?: string;
  token?: string;
  timeoutMs: number;
  presets: MachinePresetName[];
  shadowRolloutPct: number;
  /** The mode of a deploy the rollout sampled, unless the computeTemplateRolloutMode flag is set. */
  rolloutMode: Exclude<TemplatePrebuildMode, "skip">;
  /** Worker groups that are their own compute backing (see selfBackingWorkerGroups). */
  mixedRuntimeWorkerGroups: readonly string[];
  /** Override the mean delay for both retryable responses in tests. */
  busyRetryMs?: number;
  /** Ask for the deployment's warmed snapshot (no `no_snap`), which the builder builds before it replies. */
  deploySnapshots?: boolean;
};

const INITIAL_SLOT_RETRY_MS = 2_000;
const MAX_SLOT_RETRY_MS = 16_000;
const GATEWAY_TIMEOUT_RETRY_MS = 30_000;

// A new TCP connection lets the load balancer choose another builder for each retry.
const retryDispatcher = new Agent({ pipelining: 0 });

export type TemplateCreateRequest = {
  image: string;
  machine_configs: { cpus: number; memory_mb: number }[];
  /** The presets as Runner machines; node-proxy sizes these as runner guests and replaces
   * machine_configs, which stays for a proxy that predates it. */
  machines: { name: string; cpu: string; memory: string }[];
  no_snap?: true;
  deployment_id: string;
  warmup?: string[][];
};

type TemplateCreateResponse = {
  template_id?: string;
  template_source?: string;
  image_pull_ms?: number;
  squashfs_ms?: number;
  error?: string;
  deploy_snapshots?: {
    machine_config?: { cpus?: number; memory_mb?: number };
    outcome?: string;
    reason?: string;
  }[];
};

// Build calls run up to the builder timeout (330 s in prod), past OTel's default 10 s top bucket.
const TEMPLATE_BUILD_BUCKETS_MS = [
  1_000, 2_500, 5_000, 10_000, 20_000, 30_000, 45_000, 60_000, 90_000, 120_000, 180_000, 240_000,
  330_000, 600_000,
];

export function templatePrebuildTelemetry(meter: Meter) {
  const retries = meter.createCounter("deploy.template_prebuild.retries", {
    description: "Background retries of a deploy's template build that left it without a key",
  });
  // A cumulative series first exports at its current value, so a process's first gave_up
  // would show no increase. Starting the series at 0 makes it a step an alert can see.
  retries.add(0, { outcome: "gave_up", attempt: TEMPLATE_BUILD_RETRY.maxAttempts });

  return {
    calls: meter.createCounter("deploy.template_prebuild.calls", {
      description: "Template builder calls made at deploy finalisation",
    }),
    skips: meter.createCounter("deploy.template_prebuild.skips", {
      description: "Deploy finalisations that did not call the template builder",
    }),
    duration: meter.createHistogram("deploy.template_prebuild.duration_ms", {
      description: "Template builder call duration",
      unit: "ms",
      advice: { explicitBucketBoundaries: TEMPLATE_BUILD_BUCKETS_MS },
    }),
    retries,
    busyRetries: meter.createCounter("deploy.template_prebuild.busy_retries", {
      description: "Template builder POST retries after a 429 or 504 response",
    }),
    busyWait: meter.createHistogram("deploy.template_prebuild.busy_wait_ms", {
      description: "Time spent waiting between busy retries per template builder call",
      unit: "ms",
      advice: { explicitBucketBoundaries: TEMPLATE_BUILD_BUCKETS_MS },
    }),
  };
}

type TemplatePrebuildTelemetry = ReturnType<typeof templatePrebuildTelemetry>;

const defaultTelemetry = singleton("templatePrebuildTelemetry", () =>
  templatePrebuildTelemetry(getMeter("template-prebuild"))
);

/** The image pinned by digest, or undefined when no valid digest is known. */
export function pinnedImageReference(
  imageReference: string,
  imageDigest: string | undefined
): string | undefined {
  if (/@sha256:[a-f0-9]{64}$/.test(imageReference)) {
    return imageReference;
  }
  const digest = imageDigest?.trim();
  if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest)) {
    return undefined;
  }
  return `${imageReference}@${digest}`;
}

const WarmupCommand = z.array(z.string().min(1).max(4096)).min(1).max(64);

/**
 * The warmup command a deployed worker's CLI reported, or undefined when it reported none (an older
 * CLI) or one that is not a plain argv.
 */
export function warmupCommandFromMetadata(metadata: unknown): string[] | undefined {
  if (typeof metadata !== "object" || metadata === null || !("warmupCommand" in metadata)) {
    return undefined;
  }
  const parsed = WarmupCommand.safeParse(metadata.warmupCommand);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The presets a deployment's tasks run on: each task's own machine, and the
 * machine it retries on after an OOM (`retry.outOfMemory.machine`), so both
 * restore from a snapshot built at deploy time.
 */
export function deploymentPresets(
  tasks: { machineConfig: unknown; retryConfig: unknown }[]
): MachinePresetName[] {
  const presets = new Set<MachinePresetName>();
  for (const task of tasks) {
    // An unset machine runs on the default, which the configured presets may not hold.
    presets.add(
      task.machineConfig == null ? defaultMachine : machinePresetFromConfig(task.machineConfig).name
    );
    const oom = RetryOptions.safeParse(task.retryConfig).data?.outOfMemory?.machine;
    if (oom) {
      presets.add(oom);
    }
  }
  return [...presets];
}

/** One request per deploy, carrying each distinct preset shape. */
export function templateCreateRequest(
  image: string,
  presets: MachinePresetName[],
  deploymentFriendlyId: string,
  warmupCommand?: string[],
  deploySnapshots = false
): TemplateCreateRequest {
  const shapes = new Map<string, { cpus: number; memory_mb: number }>();
  const machines = new Map<string, { name: string; cpu: string; memory: string }>();
  for (const name of presets) {
    const machine = machinePresetFromName(name);
    const shape = { cpus: machine.cpu, memory_mb: Math.round(machine.memory * 1024) };
    shapes.set(`${shape.cpus}/${shape.memory_mb}`, shape);
    // As the supervisor writes a Runner's machine (runCrd.ts machineOf).
    machines.set(machine.name, {
      name: machine.name,
      cpu: `${machine.cpu}`,
      memory: `${machine.memory}G`,
    });
  }
  return {
    image,
    machine_configs: [...shapes.values()],
    machines: [...machines.values()],
    ...(deploySnapshots ? {} : { no_snap: true as const }),
    deployment_id: deploymentFriendlyId,
    ...(warmupCommand ? { warmup: [warmupCommand] } : {}),
  };
}

/** The builder's template id when it is a valid template key, else undefined. */
export function validTemplateKey(templateId: unknown): string | undefined {
  return typeof templateId === "string" && /^[a-f0-9]{64}$/.test(templateId)
    ? templateId
    : undefined;
}

export class TemplatePrebuildService {
  constructor(
    private readonly prisma: PrismaClientOrTransaction = defaultPrisma,
    private readonly config: TemplateBuilderConfig = {
      url: env.TEMPLATE_BUILDER_URL,
      token: env.TEMPLATE_BUILDER_TOKEN,
      timeoutMs: env.TEMPLATE_BUILDER_TIMEOUT_MS,
      presets: env.TEMPLATE_BUILDER_MACHINE_PRESETS,
      shadowRolloutPct: env.TEMPLATE_BUILDER_SHADOW_ROLLOUT_PCT,
      rolloutMode: env.TEMPLATE_BUILDER_ROLLOUT_MODE,
      deploySnapshots: env.TEMPLATE_BUILDER_DEPLOY_SNAPSHOTS,
      mixedRuntimeWorkerGroups: selfBackingWorkerGroups(
        env.RUN_ENGINE_MIXED_RUNTIME_WORKER_GROUPS,
        env.TRIGGER_WORKER_QUEUE_V2_ENABLED === "1"
      ),
    },
    private readonly taskMetaCache: TaskMetadataCache = taskMetadataCacheInstance,
    private readonly telemetry: TemplatePrebuildTelemetry = defaultTelemetry
  ) {}

  /**
   * Prebuild the deployment image's template. Never throws: a template problem
   * must not fail or block a deploy beyond the wait-mode timeout.
   */
  async prebuild(options: {
    projectId: string;
    deploymentId: string;
    deploymentFriendlyId: string;
    imageReference: string;
    imageDigest: string | undefined;
    /** The deployed worker's metadata, which carries its warmup command. */
    workerMetadata?: unknown;
    writer?: WritableStreamDefaultWriter;
    /** Wait for the build whatever the wait flag says, for deployments that cannot run without it. */
    requireTemplate?: boolean;
    /** The deployed worker, whose tasks' presets are built after the configured ones. */
    workerId?: string;
    /** Images of the deployment's named machines, each built into its own template. */
    machineImages?: MachineImage[];
  }): Promise<{
    mode: TemplatePrebuildMode;
    reason?: TemplatePrebuildReason;
    outcome?: TemplateBuildOutcome;
    durationMs?: number;
    busyRetries?: number;
  }> {
    try {
      const { mode, reason, diagnostics } = await this.resolve(
        options.projectId,
        options.requireTemplate
      );
      if (mode === "skip") {
        logger.info("Template prebuild skipped", {
          deploymentId: options.deploymentFriendlyId,
          projectId: options.projectId,
          mode,
          reason,
          ...diagnostics,
        });
        this.telemetry.skips.add(1, { reason, eligible: diagnostics.eligible ?? false });
        return { mode, reason };
      }

      const image = pinnedImageReference(options.imageReference, options.imageDigest);
      if (!image) {
        logger.warn("Template prebuild skipped: deployment image has no digest", {
          deploymentId: options.deploymentFriendlyId,
          imageReference: options.imageReference,
        });
        this.telemetry.skips.add(1, { reason: "no-digest", eligible: true });
        return { mode: "skip", reason };
      }

      const deployment = {
        id: options.deploymentId,
        friendlyId: options.deploymentFriendlyId,
        warmupCommand: warmupCommandFromMetadata(options.workerMetadata),
      };
      const startedAt = performance.now();
      // One budget for the deployment's image and its named machines, so a wait-mode deploy
      // waits at most the builder timeout rather than that once per machine.
      const deadline = startedAt + this.config.timeoutMs;
      const build = this.build(image, mode, deployment);
      // After the deployment's own build, which holds fcrun's node-wide lock while it runs.
      const machineBuilds = build.then(() =>
        this.buildMachineImages(
          mode,
          deployment,
          options.workerId,
          options.machineImages,
          deadline - performance.now()
        )
      );
      void machineBuilds.then(() => this.buildTaskPresets(image, deployment, options.workerId));
      // Not awaited in either mode: queueing the retry must never hold the deploy.
      void Promise.all([build, machineBuilds]).then(([result, machines]) =>
        this.queueRetryIfUnbuilt(
          {
            deploymentId: options.deploymentId,
            organizationId: diagnostics.organizationId,
            reason,
          },
          [result.outcome, ...machines.map(({ outcome }) => outcome)]
        )
      );
      if (mode === "shadow") {
        return { mode, reason };
      }
      // Not awaited: a CLI that stops reading would hold finalisation on backpressure.
      options.writer
        ?.write(
          `event: log\ndata: ${JSON.stringify({ message: "Building compute template..." })}\n\n`
        )
        .catch(() => {});
      // The finalizer checks each machine's template, so wait mode waits for them too.
      const [result, machines] = await Promise.all([build, machineBuilds]);
      const builds = [result, ...machines];
      const failure = builds.find(({ outcome }) => lacksKey(outcome));
      return {
        mode,
        reason,
        outcome:
          failure?.outcome ??
          (builds.some(({ outcome }) => outcome === "built") ? "built" : "already_there"),
        durationMs: performance.now() - startedAt,
        busyRetries: builds.reduce((sum, build) => sum + build.busyRetries, 0),
      };
    } catch (error) {
      logger.error("Template prebuild failed before calling the builder", {
        deploymentId: options.deploymentFriendlyId,
        error: error instanceof Error ? error.message : String(error),
      });
      this.telemetry.skips.add(1, { reason: "error" });
      return { mode: "skip" };
    }
  }

  /**
   * Queues a background retry when the deployment's build or a named machine's ended without a
   * key: a version that goes live without one runs on containers for its whole life. Never rejects.
   */
  private async queueRetryIfUnbuilt(
    payload: TemplateBuildRetryPayload,
    outcomes: TemplateBuildOutcome[]
  ): Promise<void> {
    if (!outcomes.some(lacksKey)) {
      return;
    }
    try {
      await enqueueTemplateBuildRetry(payload);
      logger.info("Template prebuild retry queued", { ...payload, outcomes });
    } catch (error) {
      logger.error("Template prebuild could not queue a retry", {
        ...payload,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * One background retry of a deployment's template build, the TEMPLATE_BUILD_RETRY_JOB body.
   * `attempt` is the worker's, from zero. Throws while the deployment still lacks a key so the
   * worker tries again later; the last attempt logs and counts `gave_up` instead.
   */
  async retryBuild(
    payload: TemplateBuildRetryPayload,
    attempt: number
  ): Promise<TemplateBuildRetryOutcome> {
    const deployment = await this.prisma.workerDeployment.findFirst({
      where: { id: payload.deploymentId },
      select: { status: true },
    });
    // A superseded, canceled or failed deployment never runs again.
    if (deployment?.status !== "DEPLOYED" && deployment?.status !== "DEPLOYING") {
      return this.countRetry("not_live", payload, attempt, { status: deployment?.status });
    }
    // Skips a deployment whose keys are all stored, so a retry after a success does nothing. With
    // deploy snapshots on it asks the builder once more, which finds what is stored.
    const [result] = await this.requestBuilds({ deploymentIds: [payload.deploymentId] });
    if (!lacksKey(result.outcome)) {
      return this.countRetry(result.outcome, payload, attempt);
    }
    if (attempt + 1 < TEMPLATE_BUILD_RETRY.maxAttempts) {
      this.countRetry(result.outcome, payload, attempt);
      // Expected, so the worker logs it as info; anything else it throws still logs as an error.
      throw Object.assign(new Error(`Template build retry ended in ${result.outcome}`), {
        logLevel: "info" as const,
      });
    }
    logger.error("Template prebuild retry gave up", {
      ...payload,
      attempt: attempt + 1,
      lastOutcome: result.outcome,
    });
    return this.countRetry("gave_up", payload, attempt, { lastOutcome: result.outcome });
  }

  private countRetry(
    outcome: TemplateBuildRetryOutcome,
    payload: TemplateBuildRetryPayload,
    attempt: number,
    extra: Record<string, unknown> = {}
  ): TemplateBuildRetryOutcome {
    logger.info("Template prebuild retry finished", {
      ...payload,
      ...extra,
      attempt: attempt + 1,
      outcome,
    });
    // No reason here: gave_up keeps the one attribute set its series was started with.
    this.telemetry.retries.add(1, { outcome, attempt: attempt + 1 });
    return outcome;
  }

  async resolveMode(
    projectId: string
  ): Promise<{ mode: TemplatePrebuildMode; reason: TemplatePrebuildReason }> {
    const { mode, reason } = await this.resolve(projectId);
    return { mode, reason };
  }

  // Resolves eligibility even without a builder, so a skip shows whether the deploy would build.
  private async resolve(
    projectId: string,
    requireTemplate = false
  ): Promise<{
    mode: TemplatePrebuildMode;
    reason: TemplatePrebuildReason;
    diagnostics: EligibilityDiagnostics;
  }> {
    const project = await this.prisma.project.findFirst({
      where: { id: projectId },
      select: { organization: { select: { id: true, featureFlags: true } } },
    });

    if (!project) {
      return { mode: "skip", reason: "no-project", diagnostics: {} };
    }

    // As on the trigger path, a project without its own default group uses the global one.
    const defaultWorkerGroup = await new WorkerGroupService({
      prisma: this.prisma,
    }).getDefaultWorkerGroupForProject({ projectId });

    const diagnostics: EligibilityDiagnostics = {
      organizationId: project.organization.id,
      workloadType: defaultWorkerGroup?.workloadType,
      masterQueue: defaultWorkerGroup?.masterQueue,
    };
    const reason = await this.eligibility(
      { ...project, defaultWorkerGroup: defaultWorkerGroup ?? null },
      diagnostics
    );
    diagnostics.eligible = reason !== "none";
    if (!this.config.url) {
      return { mode: "skip", reason: "no-builder", diagnostics };
    }
    // Sandbox tasks only run on microVMs, so they need a template whatever the org's rollout state.
    // Trigger still fails clearly if the region has no microVM backing.
    if (requireTemplate) {
      return { mode: "wait", reason, diagnostics };
    }
    if (reason === "none") {
      return { mode: "skip", reason, diagnostics };
    }
    const overrides = (orgFlags(project.organization) as Record<string, unknown>) ?? {};
    // The rollout samples orgs without compute. Its own mode decides whether it holds their
    // deploys, so the wait flag of the orgs with compute never does.
    if (reason === "rollout") {
      const mode = await makeFlag(this.prisma)({
        key: FEATURE_FLAG.computeTemplateRolloutMode,
        defaultValue: this.config.rolloutMode,
        overrides,
      });
      return { mode, reason, diagnostics };
    }

    const wait = await makeFlag(this.prisma)({
      key: FEATURE_FLAG.computeTemplatePrebuildWait,
      defaultValue: false,
      overrides,
    });

    return { mode: wait ? "wait" : "shadow", reason, diagnostics };
  }

  private async eligibility(
    project: {
      defaultWorkerGroup: { workloadType: string; masterQueue: string } | null;
      organization: { id: string; featureFlags: unknown };
    },
    diagnostics: EligibilityDiagnostics
  ): Promise<TemplatePrebuildReason> {
    const groups = workerRegionRegistry.current();
    const defaultQueue = project.defaultWorkerGroup?.masterQueue;
    const backing = defaultQueue
      ? backingForQueue(defaultQueue, groups ?? [], this.config.mixedRuntimeWorkerGroups)
      : undefined;
    diagnostics.registryRows = groups ? groups.length : "cold";
    diagnostics.hasBacking = backing !== undefined;

    if (project.defaultWorkerGroup?.workloadType === "MICROVM") {
      return "microvm-native";
    }

    // Migrated orgs run on the compute backing although their stored default is
    // still the container region. A cold registry read finds no backing, so skips.
    if (backing) {
      const decision = {
        orgId: project.organization.id,
        orgFeatureFlags: orgFlags(project.organization) as Record<string, unknown> | null,
        flags: globalFlagsRegistry.current(),
      };
      // Only the percentage path needs the plan, so look it up only when it could matter.
      let migrated = isOrgMigrated({ ...decision, planType: undefined });
      if (!migrated && (decision.flags?.computeMigrationEnabled ?? false)) {
        let planType: string | undefined;
        try {
          planType = (await getEntitlement(project.organization.id))?.plan?.type;
        } catch (error) {
          logger.warn("Template prebuild: entitlement lookup failed", {
            organizationId: project.organization.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        migrated = isOrgMigrated({ ...decision, planType });
      }
      diagnostics.migrated = migrated;
      if (migrated) {
        return "migrated";
      }
    }

    if (await resolveComputeAccess(this.prisma, orgFlags(project.organization))) {
      return "compute-access";
    }

    const pct = this.config.shadowRolloutPct;
    if (pct > 0 && Math.random() * 100 < pct) {
      return "rollout";
    }

    return "none";
  }

  /**
   * Requests a shadow build for each deployment, by id, friendly id or short code, whatever its
   * age. A deployment that has a key is skipped unless `force` is set. The store guard still
   * applies. `timeoutMs` overrides the builder timeout; `onResult` sees each result as it settles.
   */
  async requestBuilds({
    deploymentIds,
    force = false,
    timeoutMs,
    onResult,
  }: {
    deploymentIds: string[];
    force?: boolean;
    timeoutMs?: number;
    onResult?: (result: TemplateBuildRequestResult) => void;
  }): Promise<TemplateBuildRequestResult[]> {
    const results: TemplateBuildRequestResult[] = [];
    for (let i = 0; i < deploymentIds.length; i += BUILD_REQUEST_CONCURRENCY) {
      const batch = deploymentIds.slice(i, i + BUILD_REQUEST_CONCURRENCY);
      results.push(
        ...(await Promise.all(
          batch.map(async (deploymentId) => {
            const result = await this.requestBuild(deploymentId, force, timeoutMs);
            onResult?.(result);
            return result;
          })
        ))
      );
    }
    return results;
  }

  private async requestBuild(
    deploymentId: string,
    force: boolean,
    timeoutMs: number | undefined
  ): Promise<TemplateBuildRequestResult> {
    const select = {
      id: true,
      friendlyId: true,
      shortCode: true,
      imageReference: true,
      templateKey: true,
      machines: { select: { machineId: true, imageReference: true, templateKey: true } },
      worker: { select: { id: true, metadata: true } },
      project: { select: { externalRef: true } },
      environment: { select: { type: true } },
    } satisfies Prisma.WorkerDeploymentSelect;
    const byId = await this.prisma.workerDeployment.findFirst({
      where: { OR: [{ id: deploymentId }, { friendlyId: deploymentId }] },
      select,
    });
    // A short code is unique per project only, so a second match means it is ambiguous. With no
    // project it cannot use the (projectId, shortCode) index, so it is looked up only as a fallback.
    const matches = byId
      ? [byId]
      : await this.prisma.workerDeployment.findMany({
          where: { shortCode: deploymentId },
          select,
          take: 2,
        });
    if (matches.length > 1) {
      return { deploymentId, outcome: "ambiguous" };
    }
    const deployment = matches[0];
    if (!deployment) {
      return { deploymentId, outcome: "not_found" };
    }
    const base = {
      deploymentId,
      friendlyId: deployment.friendlyId,
      shortCode: deployment.shortCode,
      projectRef: deployment.project.externalRef,
      environmentType: deployment.environment.type,
      ...(deployment.templateKey ? { templateKey: deployment.templateKey } : {}),
    };
    if (!this.config.url) {
      return { ...base, outcome: "skipped", reason: "no_builder" };
    }
    // A key proves only the template. Deploy snapshots and task presets have no record here, so
    // with them on the builder decides: it reuses a stored template and answers `found` for a
    // stored snapshot, building only what is missing.
    const recheck = force || this.config.deploySnapshots === true;
    const unbuiltMachines = deployment.machines.filter(
      (machine) => recheck || !machine.templateKey
    );
    if (deployment.templateKey && !recheck && unbuiltMachines.length === 0) {
      return { ...base, outcome: "skipped", reason: "has_key" };
    }
    // Finalisation stores the image pinned by digest; without one there is nothing to build.
    const image = deployment.imageReference
      ? pinnedImageReference(deployment.imageReference, undefined)
      : undefined;
    if (!image) {
      return { ...base, outcome: "skipped", reason: "no_pinned_image" };
    }
    // One budget for the deployment, the task presets included.
    const deadline = performance.now() + (timeoutMs ?? this.config.timeoutMs);
    const target = {
      id: deployment.id,
      friendlyId: deployment.friendlyId,
      warmupCommand: warmupCommandFromMetadata(deployment.worker?.metadata),
      force,
    };
    const {
      busyRetries: _busyRetries,
      deploySnapshots: imageSnapshots = [],
      ...result
    } = await this.build(image, "shadow", target, timeoutMs);
    // Before the task presets: a machine without a template cannot start on compute, while a
    // preset left unbuilt only starts cold.
    const machineOutcomes = await this.buildMachineImages(
      "shadow",
      target,
      deployment.worker?.id,
      unbuiltMachines,
      deadline - performance.now()
    );
    // Awaited so a caller that waits for rebuilds to settle (compute migration) waits for these
    // too, inside the batch's concurrency limit. Their failures leave shapes cold, so the
    // outcome stays the configured build's.
    const presetSnapshots = await this.buildTaskPresets(
      image,
      target,
      deployment.worker?.id,
      deadline
    );
    const deploySnapshots = [
      ...imageSnapshots,
      ...machineOutcomes.flatMap((machine) => machine.deploySnapshots ?? []),
      ...presetSnapshots,
    ];
    const artifacts = {
      ...(unbuiltMachines.length > 0
        ? {
            machines: unbuiltMachines.map(({ machineId }) => ({
              machineId,
              outcome:
                machineOutcomes.find((machine) => machine.machineId === machineId)?.outcome ??
                ("failed" as const),
            })),
          }
        : {}),
      ...(deploySnapshots.length > 0 ? { deploySnapshots } : {}),
    };
    // A machine without a template cannot start on compute, so its failure is the deployment's.
    const machineFailure =
      machineOutcomes.find(({ outcome }) => lacksKey(outcome)) ??
      // Not a missing key, so no retry, but the machine still runs on the template it had. It
      // never hides an image outcome a retry needs.
      (lacksKey(result.outcome)
        ? undefined
        : machineOutcomes.find(({ outcome }) => outcome === "key_differs"));
    if (machineFailure && result.outcome !== "failed") {
      return { ...base, ...artifacts, outcome: machineFailure.outcome };
    }
    return { ...base, ...artifacts, ...result };
  }

  /**
   * Builds the presets the worker's tasks run on that the configured ones do not cover, after the
   * configured build: a deploy that waits for its template key never waits on them, and a failure
   * here only leaves those shapes cold. One preset per request, one after another, because fcrun
   * holds a node-wide lock across a request's shapes, so a key-critical build on that node waits
   * at most one shape. Without deploy snapshots fcrun builds no shape, so nothing is sent.
   * Resolves with the builder's deploy snapshot outcomes; never rejects.
   */
  private async buildTaskPresets(
    image: string,
    deployment: { id: string; friendlyId: string; warmupCommand?: string[]; force?: boolean },
    workerId: string | undefined,
    /** A `performance.now()` time no preset starts after, each getting what is left of it. */
    deadline?: number
  ): Promise<DeploySnapshotReport[]> {
    const remaining = () => (deadline === undefined ? undefined : deadline - performance.now());
    const spent = () => (remaining() ?? 1) <= 0;
    const reports: DeploySnapshotReport[] = [];
    if (!workerId || !this.config.deploySnapshots || spent()) {
      return reports;
    }
    try {
      const tasks = await this.prisma.backgroundWorkerTask.findMany({
        where: { workerId },
        select: { machineConfig: true, retryConfig: true },
      });
      const presets = deploymentPresets(
        tasks.filter((task) => !machineNameOf(task.machineConfig))
      ).filter((p) => !this.config.presets.includes(p));
      for (const [index, preset] of presets.entries()) {
        if (spent()) {
          logger.info("Template prebuild ran out of time for task presets", {
            deploymentId: deployment.friendlyId,
            skipped: presets.slice(index),
          });
          break;
        }
        const result = await this.build(
          image,
          "shadow",
          { ...deployment, presets: [preset] },
          remaining()
        );
        reports.push(...(result.deploySnapshots ?? []));
      }
    } catch (error) {
      logger.warn("Template prebuild of task presets failed", {
        deploymentId: deployment.friendlyId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return reports;
  }

  /**
   * Builds each named machine's image with the presets of the tasks on it, one after another, as
   * fcrun locks a node for a whole request. Each key is stored on the deployment under its
   * machine. Never rejects.
   */
  private async buildMachineImages(
    mode: Exclude<TemplatePrebuildMode, "skip">,
    deployment: { id: string; friendlyId: string; warmupCommand?: string[]; force?: boolean },
    workerId: string | undefined,
    machines: MachineImage[] | undefined = [],
    timeoutMs?: number
  ): Promise<
    {
      outcome: TemplateBuildOutcome;
      busyRetries: number;
      machineId?: string;
      deploySnapshots?: DeploySnapshotReport[];
    }[]
  > {
    if (!workerId || machines.length === 0) {
      return [];
    }
    const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
    const remaining = () => (deadline === undefined ? undefined : deadline - performance.now());
    const results: {
      outcome: TemplateBuildOutcome;
      busyRetries: number;
      machineId?: string;
      deploySnapshots?: DeploySnapshotReport[];
    }[] = [];
    try {
      const tasks = await this.prisma.backgroundWorkerTask.findMany({
        where: { workerId },
        select: { machineConfig: true, retryConfig: true },
      });
      for (const { machineId, imageReference } of machines) {
        if ((remaining() ?? 1) <= 0) {
          results.push({ outcome: "timeout", busyRetries: 0, machineId });
          continue;
        }
        const presets = deploymentPresets(
          tasks.filter((task) => machineNameOf(task.machineConfig) === machineId)
        );
        const result = await this.build(
          imageReference,
          mode,
          { ...deployment, presets: presets.length > 0 ? presets : undefined, machineId },
          remaining()
        );
        results.push({
          outcome: result.outcome,
          busyRetries: result.busyRetries,
          machineId,
          deploySnapshots: result.deploySnapshots?.map((report) => ({ machineId, ...report })),
        });
      }
    } catch (error) {
      logger.warn("Template prebuild of machine images failed", {
        deploymentId: deployment.friendlyId,
        error: error instanceof Error ? error.message : String(error),
      });
      results.push({ outcome: "failed", busyRetries: 0 });
    }
    return results;
  }

  /**
   * Call the builder, retry when busy and store the template key on success. Resolves with
   * the outcome, which is `failed` when the key was not written; never rejects.
   */
  async build(
    image: string,
    mode: Exclude<TemplatePrebuildMode, "skip">,
    deployment: {
      id: string;
      friendlyId: string;
      warmupCommand?: string[];
      presets?: MachinePresetName[];
      /** Builds this named machine's image, whose key is stored under the machine. */
      machineId?: string;
      /** Stores the key over a different one; without it a different key is left as it is. */
      force?: boolean;
    },
    timeoutMs: number = this.config.timeoutMs
  ): Promise<
    TemplateBuildResult & { busyRetries: number; deploySnapshots?: DeploySnapshotReport[] }
  > {
    const startedAt = performance.now();
    const body = templateCreateRequest(
      image,
      deployment.presets ?? this.config.presets,
      deployment.friendlyId,
      deployment.warmupCommand,
      this.config.deploySnapshots
    );
    const log = {
      deploymentId: deployment.friendlyId,
      image,
      mode,
      machineId: deployment.machineId,
    };

    let outcome: TemplateBuildOutcome;
    let reason: TemplateKeyStoreFailure | undefined;
    let templateKey: string | undefined;
    let busyRetries = 0;
    let busyWaitMs = 0;
    let deploySnapshots: DeploySnapshotReport[] | undefined;
    const remaining = () => timeoutMs - (performance.now() - startedAt);
    try {
      const post = () =>
        fetch(new URL("/templates", this.config.url).toString(), {
          method: "POST",
          ...(busyRetries > 0 && { dispatcher: retryDispatcher }),
          headers: {
            "Content-Type": "application/json",
            ...(this.config.token ? { Authorization: `Bearer ${this.config.token}` } : {}),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(Math.max(0, Math.floor(remaining()))),
        });
      let response = await post();
      let text = await response.text();
      // A 429 started no work. After a 504 the original build may still be running.
      let slotRetryMs = INITIAL_SLOT_RETRY_MS;
      while (response.status === 429 || response.status === 504) {
        const delay = response.status === 429 ? slotRetryMs : GATEWAY_TIMEOUT_RETRY_MS;
        const wait = (this.config.busyRetryMs ?? delay) * (0.5 + Math.random());
        if (remaining() <= wait) {
          break;
        }
        const waitStartedAt = performance.now();
        await sleep(wait);
        busyWaitMs += performance.now() - waitStartedAt;
        if (remaining() <= 0) {
          break;
        }
        slotRetryMs =
          response.status === 429
            ? Math.min(slotRetryMs * 2, MAX_SLOT_RETRY_MS)
            : INITIAL_SLOT_RETRY_MS;
        busyRetries++;
        this.telemetry.busyRetries.add(1, { mode, status: response.status });
        response = await post();
        text = await response.text();
      }
      const parsed = parseResponse(text);

      if (response.ok) {
        outcome =
          parsed?.template_source === "mirror" || parsed?.template_source === "local"
            ? "already_there"
            : "built";
        logger.info("Template prebuild finished", {
          ...log,
          outcome,
          busyRetries,
          busyWaitMs,
          templateId: parsed?.template_id,
          templateSource: parsed?.template_source,
          imagePullMs: parsed?.image_pull_ms,
          squashfsMs: parsed?.squashfs_ms,
          deploySnapshots: parsed?.deploy_snapshots,
        });
        deploySnapshots = parsed?.deploy_snapshots?.map((snapshot) => ({
          ...(snapshot.machine_config?.cpus !== undefined
            ? { cpus: snapshot.machine_config.cpus }
            : {}),
          ...(snapshot.machine_config?.memory_mb !== undefined
            ? { memoryMb: snapshot.machine_config.memory_mb }
            : {}),
          outcome: snapshot.outcome ?? "unknown",
          ...(snapshot.reason ? { reason: snapshot.reason } : {}),
        }));
        // The write keeps going if it outlasts the timeout, but wait mode stops waiting.
        const write = deployment.machineId
          ? this.storeMachineTemplateKey(
              deployment.id,
              deployment.machineId,
              image,
              parsed?.template_id,
              log,
              deployment.force ?? false
            )
          : this.storeTemplateKey(
              deployment.id,
              image,
              parsed?.template_id,
              log,
              deployment.force ?? false
            );
        // The task metadata cache holds only the deployment's own template key.
        const cached = write.then((result) =>
          result === "stored" && !deployment.machineId
            ? this.cacheTemplateKey(deployment.id, parsed?.template_id as string, log)
            : undefined
        );
        const stored = await withinBudget(write, remaining());
        // The cache is best effort, so a slow cache never changes the outcome.
        await withinBudget(cached, remaining());
        if (stored === undefined) {
          outcome = "timeout";
        } else if (stored === "stored") {
          templateKey = validTemplateKey(parsed?.template_id);
        } else if (stored === "key_differs") {
          outcome = "key_differs";
        } else {
          outcome = "failed";
          reason = stored;
        }
      } else {
        outcome = response.status === 429 ? "rate_limited" : "failed";
        logger.error("Template prebuild failed", {
          ...log,
          busyRetries,
          busyWaitMs,
          status: response.status,
          error: parsed?.error ?? text.slice(0, 500),
        });
      }
    } catch (error) {
      const timedOut =
        error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      outcome = timedOut ? "timeout" : "failed";
      logger.error("Template prebuild failed", {
        ...log,
        outcome,
        busyRetries,
        busyWaitMs,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    const attributes = { outcome, mode };
    this.telemetry.calls.add(1, attributes);
    this.telemetry.duration.record(performance.now() - startedAt, attributes);
    this.telemetry.busyWait.record(busyWaitMs, { mode });
    const snapshots = deploySnapshots ? { deploySnapshots } : {};
    if (outcome === "failed") {
      return { outcome, reason, busyRetries, ...snapshots };
    }
    return templateKey
      ? { outcome, templateKey, busyRetries, ...snapshots }
      : { outcome, busyRetries, ...snapshots };
  }

  // In shadow mode the deployment may already be DEPLOYED; then only store the key
  // if this call's image is the one finalisation pinned. Without force a different stored key
  // stays: runs suspended on it restore only onto the template it names.
  private async storeTemplateKey(
    deploymentId: string,
    image: string,
    templateId: unknown,
    log: Record<string, unknown>,
    force: boolean
  ): Promise<"stored" | "key_differs" | TemplateKeyStoreFailure> {
    const templateKey = validTemplateKey(templateId);
    if (!templateKey) {
      logger.warn("Template prebuild returned no valid template id", {
        ...log,
        templateId: typeof templateId === "string" ? templateId.slice(0, 100) : templateId,
      });
      return "invalid_template_id";
    }
    try {
      const where = {
        id: deploymentId,
        OR: [{ status: "DEPLOYING" as const }, { imageReference: image }],
      };
      const { count } = await this.prisma.workerDeployment.updateMany({
        where: force ? where : { AND: [where, unchangedKey(templateKey)] },
        data: { templateKey },
      });
      if (count === 0) {
        const existing = force
          ? null
          : await this.prisma.workerDeployment.findFirst({ where, select: { templateKey: true } });
        if (existing?.templateKey) {
          logger.warn("Template prebuild left a different stored template key", {
            ...log,
            templateKey,
            storedTemplateKey: existing.templateKey,
          });
          return "key_differs";
        }
        logger.warn("Template prebuild did not store the template key", { ...log, templateKey });
        return "not_stored";
      }
    } catch (error) {
      logger.error("Template prebuild could not store the template key", {
        ...log,
        error: error instanceof Error ? error.message : String(error),
      });
      return "store_error";
    }
    return "stored";
  }

  // Only into the machine's row while it still holds this image, and without force only where
  // the row has no key or this one.
  private async storeMachineTemplateKey(
    deploymentId: string,
    machineId: string,
    image: string,
    templateId: unknown,
    log: Record<string, unknown>,
    force: boolean
  ): Promise<"stored" | "key_differs" | TemplateKeyStoreFailure> {
    const templateKey = validTemplateKey(templateId);
    if (!templateKey) {
      logger.warn("Template prebuild returned no valid template id", {
        ...log,
        templateId: typeof templateId === "string" ? templateId.slice(0, 100) : templateId,
      });
      return "invalid_template_id";
    }
    try {
      const where = { deploymentId, machineId, imageReference: image };
      const { count } = await this.prisma.workerDeploymentMachine.updateMany({
        where: force ? where : { AND: [where, unchangedKey(templateKey)] },
        data: { templateKey },
      });
      if (count === 0) {
        const existing = force
          ? null
          : await this.prisma.workerDeploymentMachine.findFirst({
              where,
              select: { templateKey: true },
            });
        if (existing?.templateKey) {
          logger.warn("Template prebuild left a machine's different stored template key", {
            ...log,
            templateKey,
            storedTemplateKey: existing.templateKey,
          });
          return "key_differs";
        }
        logger.warn("Template prebuild did not store the machine's template key", {
          ...log,
          templateKey,
        });
        return "not_stored";
      }
    } catch (error) {
      logger.error("Template prebuild could not store the machine's template key", {
        ...log,
        error: error instanceof Error ? error.message : String(error),
      });
      return "store_error";
    }
    return "stored";
  }

  // The database is the source of truth; the cache refills from it.
  private async cacheTemplateKey(
    deploymentId: string,
    templateKey: string,
    log: Record<string, unknown>
  ): Promise<void> {
    try {
      const deployment = await this.prisma.workerDeployment.findFirst({
        where: { id: deploymentId },
        select: { workerId: true, environmentId: true },
      });
      if (deployment?.workerId) {
        await this.taskMetaCache.setTemplateKey(
          deployment.environmentId,
          deployment.workerId,
          templateKey
        );
      }
    } catch (error) {
      logger.error("Template prebuild could not cache the template key", {
        ...log,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** The work's result, or undefined when the budget runs out first. */
async function withinBudget<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    work,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
    }),
  ]);
  clearTimeout(timer);
  return result;
}

function parseResponse(text: string): TemplateCreateResponse | undefined {
  try {
    return JSON.parse(text) as TemplateCreateResponse;
  } catch {
    return undefined;
  }
}
