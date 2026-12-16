import stableStringify from "json-stable-stringify";
import { z } from "zod";

export const FEATURE_FLAG = {
  waitpointStoreEnabled: "waitpointStoreEnabled",
  // Grace stamp carried alongside waitpointStoreEnabled on change. See mintFlipGrace.ts.
  waitpointStoreEnabledPrev: "waitpointStoreEnabledPrev",
  waitpointStoreEnabledFlippedAt: "waitpointStoreEnabledFlippedAt",
  clickhouseFeedEnabled: "clickhouseFeedEnabled",
  activeRunStoreEnabled: "activeRunStoreEnabled",
  checkpointStoreEnabled: "checkpointStoreEnabled",
  // Grace stamp carried alongside checkpointStoreEnabled on change. See mintFlipGrace.ts.
  checkpointStoreEnabledPrev: "checkpointStoreEnabledPrev",
  checkpointStoreEnabledFlippedAt: "checkpointStoreEnabledFlippedAt",
  waitpointStoreStandaloneTokens: "waitpointStoreStandaloneTokens",
  archiveStoreEnabled: "archiveStoreEnabled",
  snapshotStoreMode: "snapshotStoreMode",
  allowEmptyEnvironmentVariableValues: "allowEmptyEnvironmentVariableValues",
  aiGatewayEnabled: "aiGatewayEnabled",
  agentVault: "agentVault",
  defaultWorkerInstanceGroupId: "defaultWorkerInstanceGroupId",
  deploymentIndexCaptureEnabled: "deploymentIndexCaptureEnabled",
  dashboardAgentTurnEvalsEnabled: "dashboardAgentTurnEvalsEnabled",
  alertsEnabled: "alertsEnabled",
  promotedDashboardAgentPrompt: "promotedDashboardAgentPrompt",
  hasComputeAccess: "hasComputeAccess",
  hasRemoteMcp: "hasRemoteMcp",
  hasRemoteMcpEndpoints: "hasRemoteMcpEndpoints",
  hasDocsPanel: "hasDocsPanel",
  mollifierEnabled: "mollifierEnabled",
  workerQueueCompatibility: "workerQueueCompatibility",
  workerQueueChannel: "workerQueueChannel",
  workerQueueEnvironmentOverrides: "workerQueueEnvironmentOverrides",
  computeMigrationEnabled: "computeMigrationEnabled",
  computeOnlyDeploys: "computeOnlyDeploys",
  computeMigrationFreePercentage: "computeMigrationFreePercentage",
  computeMigrationPaidPercentage: "computeMigrationPaidPercentage",
  computeTemplatePrebuildWait: "computeTemplatePrebuildWait",
  computeTemplateRolloutMode: "computeTemplateRolloutMode",
  runOpsMintKind: "runOpsMintKind",
  // Grace-linger stamp carried alongside runOpsMintKind on flip. See mintFlipGrace.ts.
  runOpsMintKindPrev: "runOpsMintKindPrev",
  runOpsMintKindFlippedAt: "runOpsMintKindFlippedAt",
  // Gen-2 mint shard pins, read from the org override blob only. A pin is the ONLY way an org or
  // environment reaches a shard: nothing unpinned is ever placed there. See mintShardAssignment.ts.
  runOpsMintShard: "runOpsMintShard",
  runOpsMintShardEnvPins: "runOpsMintShardEnvPins",
  // The active mint-shard list, global only. Lives here rather than in the environment because a
  // rolling deploy runs two environment values at once for hours. See mintShardGrace.ts.
  runOpsMintShardSet: "runOpsMintShardSet",
  runOpsMintShardSetPrev: "runOpsMintShardSetPrev",
  runOpsMintShardSetFlippedAt: "runOpsMintShardSetFlippedAt",
  // Fleet-wide pin for the complete cutover. Beats every per-org and per-env pin.
  runOpsMintShardOverride: "runOpsMintShardOverride",
  runResidencyEnabled: "runResidencyEnabled",
  // Grace stamp carried alongside runResidencyEnabled on change. See mintFlipGrace.ts.
  runResidencyEnabledPrev: "runResidencyEnabledPrev",
  runResidencyEnabledFlippedAt: "runResidencyEnabledFlippedAt",
  // Build path for CLI deploys, resolved by DeploymentService.getDeploySettings.
  // Global only, read per dequeue from the in-memory flag snapshot; RUN_ENGINE_DEPLOYMENT_STATUS_MODE
  // applies when unset.
  deploymentStatusMode: "deploymentStatusMode",
  // Global only, read per run-queue call from the in-memory flag snapshot. Switches gate
  // parking on (needs gate skip-ahead); off when unset.
  gateParkEnabled: "gateParkEnabled",
  strandedRunReclaimEnabled: "strandedRunReclaimEnabled",
  // Global only, read per blocking worker-queue pop. Share of webapp processes, 0 to 100, that
  // reuse idle Redis connections for the pops; the rest open one per pop. Each process draws its
  // place once at start, so raising the share keeps the processes already on. Has no effect unless
  // blockingPopDeadlineEnabled is on too: a reused connection can die silently, and only the
  // deadline gets a pop off it.
  blockingPopPoolPercent: "blockingPopPoolPercent",
  // Global only, read each time a pooled blocking-pop connection is released. The most idle
  // connections a process keeps, 0 to 5,000; 50 when unset.
  blockingPopPoolMaxIdle: "blockingPopPoolMaxIdle",
  // Global only, read per blocking worker-queue pop. Give up on a pop with no reply by its timeout
  // plus a margin, so a dead connection or a lost reply can't hang the poll. Turn on before the pool.
  blockingPopDeadlineEnabled: "blockingPopDeadlineEnabled",
  // Global only, read per environment creation: honour run-queue partition pins for new
  // environments. Off when unset, which places every new environment on partition 0.
  runQueuePlacementEnabled: "runQueuePlacementEnabled",
  // Run-queue partition pins, read from the org override blob only when a new environment is
  // created. A pin decides where a NEW environment is placed; existing environments only move
  // through the mover. See runQueuePartitioning/pins.ts.
  runQueuePartition: "runQueuePartition",
  runQueuePartitionEnvPins: "runQueuePartitionEnvPins",
  // Global only, read per parking dequeue: the longest gate park in ms; 60,000 when unset.
  gateParkMaxMs: "gateParkMaxMs",
  // Global only, read per trigger request from the in-memory flag snapshot; "log" when unset.
  triggerContextDepthCheck: "triggerContextDepthCheck",
  masterQueueConsumersIntervalMs: "masterQueueConsumersIntervalMs",
  masterQueueCooloffCountThreshold: "masterQueueCooloffCountThreshold",
  masterQueueCooloffPeriodMs: "masterQueueCooloffPeriodMs",
  ckDequeueMaxRunsPerKey: "ckDequeueMaxRunsPerKey",
  enqueueFastPathRollout: "enqueueFastPathRollout",
  enqueueFastPathEnabled: "enqueueFastPathEnabled",
  masterQueueSkipRefusedEnabled: "masterQueueSkipRefusedEnabled",
  runQueueSlotWakeupsEnabled: "runQueueSlotWakeupsEnabled",
  deployCliVersionEnforcedFrom: "deployCliVersionEnforcedFrom",
  deployKeysBuildEnvVarsOnlyFrom: "deployKeysBuildEnvVarsOnlyFrom",
  deployNowEnabled: "deployNowEnabled",
  apiRateLimitMetricsEnabled: "apiRateLimitMetricsEnabled",
  legacyPublicJwtPacketAccess: "legacyPublicJwtPacketAccess",
  supportAccessSettingsEnabled: "supportAccessSettingsEnabled",
  rootKeyDeletable: "rootKeyDeletable",
  rootlessNewProjects: "rootlessNewProjects",
  signWithoutRootKeys: "signWithoutRootKeys",
  sandboxTasks: "sandboxTasks",
  namedMachines: "namedMachines",
  bufferedTasks: "bufferedTasks",
  computeOnly: "computeOnly",
  auditLogsRecording: "auditLogsRecording",
  hasAuditLogsAccess: "hasAuditLogsAccess",
  hasSlackSupportChannel: "hasSlackSupportChannel",
  hasSlackSupportAccess: "hasSlackSupportAccess",
  slackSupportChannelArchived: "slackSupportChannelArchived",
  outflowEnabled: "outflowEnabled",
} as const;

// Mirrors the core worker-queue enums; defined here because this module is imported client-side.
const WorkerQueueCompatibilityFlag = z.enum(["any", "container", "compute"]);
const WorkerQueueChannelFlag = z.enum(["stable", "canary"]);

export const WORKER_QUEUE_OVERRIDE_ENVIRONMENT_TYPES = [
  "PRODUCTION",
  "STAGING",
  "PREVIEW",
] as const;

export const WorkerQueueEnvironmentOverride = z
  .strictObject({
    compat: WorkerQueueCompatibilityFlag.optional(),
    channel: WorkerQueueChannelFlag.optional(),
  })
  .refine(
    (override) => override.compat !== undefined || override.channel !== undefined,
    "must set compat or channel"
  );
export type WorkerQueueEnvironmentOverride = z.infer<typeof WorkerQueueEnvironmentOverride>;

const WorkerQueueEnvironmentOverrideKey = z
  .string()
  .refine(
    (key) =>
      (WORKER_QUEUE_OVERRIDE_ENVIRONMENT_TYPES as readonly string[]).includes(key) ||
      /^[a-z0-9]{20,}$/.test(key),
    "must be PRODUCTION, STAGING, PREVIEW or an environment id"
  );

export const FeatureFlagCatalog = {
  // Organization override, then global default, then off, read through its grace stamp so every
  // process changes over together after a flip. Strict: coercion reads "false" as true.
  [FEATURE_FLAG.waitpointStoreEnabled]: z.boolean(),
  [FEATURE_FLAG.waitpointStoreEnabledPrev]: z.boolean(),
  [FEATURE_FLAG.waitpointStoreEnabledFlippedAt]: z.string().datetime(),
  // Whether this org's runs born in MemoryDB are fed to ClickHouse; residency in MemoryDB requires it.
  // Org override wins over the global value; off by default. Strict z.boolean(): coercion reads the
  // string "false" as true, which would turn the feed on for an org meant to be off.
  [FEATURE_FLAG.clickhouseFeedEnabled]: z.boolean(),
  // Whether new roots of this org are born in MemoryDB once the residency switch is on too. Org
  // override wins over the global value; off by default. Strict z.boolean(): coercion reads the
  // string "false" as true.
  [FEATURE_FLAG.activeRunStoreEnabled]: z.boolean(),
  // Organization override, then global default, then off. Strict: coercion reads "false" as true.
  [FEATURE_FLAG.checkpointStoreEnabled]: z.boolean(),
  [FEATURE_FLAG.checkpointStoreEnabledPrev]: z.boolean(),
  [FEATURE_FLAG.checkpointStoreEnabledFlippedAt]: z.string().datetime(),
  // Standalone wait tokens go to the waitpoint store only when waitpointStoreEnabled is on too.
  [FEATURE_FLAG.waitpointStoreStandaloneTokens]: z.boolean(),
  // Whether this org's completed runs born in MemoryDB may be copied to the archive; not nested.
  // Org override wins over the global value; off by default. Strict z.boolean(): coercion reads the
  // string "false" as true, which would archive runs for an org meant to be off.
  [FEATURE_FLAG.archiveStoreEnabled]: z.boolean(),
  // Organization override, then global default, then off.
  [FEATURE_FLAG.snapshotStoreMode]: z.enum(["off", "dual-write", "redis-read", "redis-only"]),
  [FEATURE_FLAG.allowEmptyEnvironmentVariableValues]: z.boolean(),
  [FEATURE_FLAG.agentVault]: z.boolean(),
  [FEATURE_FLAG.defaultWorkerInstanceGroupId]: z.string(),
  /** Global switch for deployment index capture. Unset falls back to DEPLOYMENT_INDEX_CAPTURE_ENABLED (default off). */
  [FEATURE_FLAG.deploymentIndexCaptureEnabled]: z.boolean(),
  /**
   * Opts an organization into API rate limit metrics while the webapp runs with
   * API_RATE_LIMIT_METRICS_ENABLED=allowlist. Read from the organization override only, on the
   * cached rate-limit resolution path, so a flip takes effect within that cache's lifetime.
   */
  [FEATURE_FLAG.apiRateLimitMetricsEnabled]: z.boolean(),
  [FEATURE_FLAG.legacyPublicJwtPacketAccess]: z.boolean(),
  // Whether this org's agent turns may be sampled for the quality judge. A data-handling
  // switch, not an entitlement: an org that turns it off has its turns judged never, and a
  // setting that can't be read is treated as off. Per-org override wins; on by default.
  // Strict z.boolean(): coercion reads the string "false" as true, which would keep judging
  // an org that asked us to stop.
  [FEATURE_FLAG.dashboardAgentTurnEvalsEnabled]: z.boolean(),
  // Per-org opt-in for the AI gateway. Off by default.
  [FEATURE_FLAG.aiGatewayEnabled]: z.boolean(),
  [FEATURE_FLAG.alertsEnabled]: z.boolean(),
  // A JSON string because this catalog is scalar-only. Validated where it's read, in
  // `suggested-prompts/promotedPrompt.server.ts`.
  [FEATURE_FLAG.promotedDashboardAgentPrompt]: z.string(),
  [FEATURE_FLAG.hasComputeAccess]: z.coerce.boolean(),
  // Set by the deploy path, never by hand: the org's deployed runs execute only on compute
  // (microVM) lanes, with no container fallback. Org-scoped only. Strict z.boolean().
  [FEATURE_FLAG.computeOnly]: z.boolean(),
  // Lets an organization use the remote MCP server. Strict: a stray string must not turn it on.
  [FEATURE_FLAG.hasRemoteMcp]: z.boolean(),
  [FEATURE_FLAG.hasRemoteMcpEndpoints]: z.boolean(),
  // Docs links that opt in open the docs in a panel beside the page instead of a new tab.
  [FEATURE_FLAG.hasDocsPanel]: z.coerce.boolean(),
  [FEATURE_FLAG.mollifierEnabled]: z.coerce.boolean(),
  [FEATURE_FLAG.workerQueueCompatibility]: WorkerQueueCompatibilityFlag,
  [FEATURE_FLAG.workerQueueChannel]: WorkerQueueChannelFlag,
  // Resolved field by field: environment id, then environment type, then the two flags above.
  [FEATURE_FLAG.workerQueueEnvironmentOverrides]: z.record(
    WorkerQueueEnvironmentOverrideKey,
    WorkerQueueEnvironmentOverride
  ),
  // Strict z.boolean() (not z.coerce.boolean()): coercion turns the string "false"
  // into true, which would silently flip this kill switch / per-org exclude the wrong
  // way if written as a string via the admin PAT route. The admin toggle sends a real
  // boolean, so this only rejects the dangerous stringified case.
  [FEATURE_FLAG.computeMigrationEnabled]: z.boolean(),
  // Global only. When on, the deployment access plugin may allow an organization it would
  // otherwise deny, with its deployed runs limited to compute (microVM) lanes. Off: it denies as before.
  // Read from the global flag snapshot and sent with each deploy access check. Strict z.boolean().
  [FEATURE_FLAG.computeOnlyDeploys]: z.boolean(),
  [FEATURE_FLAG.computeMigrationFreePercentage]: z.coerce.number().int().min(0).max(100),
  [FEATURE_FLAG.computeMigrationPaidPercentage]: z.coerce.number().int().min(0).max(100),
  // When on, deploy finalisation waits (up to a timeout) for the compute template
  // prebuild instead of firing it in the background. Never fails the deploy.
  // Global or per org. Strict boolean (see above).
  [FEATURE_FLAG.computeTemplatePrebuildWait]: z.boolean(),
  // For deploys that prebuild only because TEMPLATE_BUILDER_SHADOW_ROLLOUT_PCT sampled them:
  // shadow builds in the background, wait holds finalisation for the build, and require also
  // fails the deploy when no template was stored. Global or per org. Unset:
  // TEMPLATE_BUILDER_ROLLOUT_MODE.
  [FEATURE_FLAG.computeTemplateRolloutMode]: z.enum(["shadow", "wait", "require"]),
  // Per-org run-ops-id mint cutover. Defaults to "cuid"; only honored when
  // RUN_OPS_MINT_ENABLED is on AND isSplitEnabled() is true.
  [FEATURE_FLAG.runOpsMintKind]: z.enum(["cuid", "runOpsId"]),
  // Grace-linger stamp: the previously-effective kind and the flip timestamp, written
  // by stampMintKindFlip on a genuine flip. Display-only (see ORG_LOCKED_FLAGS).
  [FEATURE_FLAG.runOpsMintKindPrev]: z.enum(["cuid", "runOpsId"]),
  [FEATURE_FLAG.runOpsMintKindFlippedAt]: z.string().datetime(),
  // Pins one org to a gen-2 mint shard. "new" holds the org on gen-1 run-ops ids, which is also
  // what no pin does. Only honored while the key is in the active list; a drained key mints
  // gen-1. Not grace-stamped: a pin only decides where the NEXT root mints, and every id minted
  // either side of a change self-routes by the shard key it carries.
  [FEATURE_FLAG.runOpsMintShard]: z
    .string()
    .refine((v) => v === "new" || /^[a-z0-9]$/.test(v), 'must be a single [a-z0-9] char, or "new"'),
  // Per-environment pins as JSON: {"<environmentId>": "<shard key>"}. A JSON string because
  // this catalog is scalar-only. Rejected at write, so a typo cannot silently un-pin an env.
  [FEATURE_FLAG.runOpsMintShardEnvPins]: z.string().superRefine((raw, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return fail("must be valid JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return fail("must be a JSON object mapping environment id to shard key");
    }
    for (const [environmentId, value] of Object.entries(parsed)) {
      if (typeof value !== "string" || !(value === "new" || /^[a-z0-9]$/.test(value))) {
        fail(`"${environmentId}" must map to a single [a-z0-9] char, or "new"`);
      }
    }
  }),
  // CSV of the shard keys eligible for root minting right now. Empty means no gen-2 minting.
  // Reserved keys are rejected, because "new" already means gen-1.
  [FEATURE_FLAG.runOpsMintShardSet]: z.string().refine(
    (v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .every((k) => /^[a-z0-9]$/.test(k)),
    "must be a CSV of single [a-z0-9] chars"
  ),
  // Grace stamp: the previously-effective list and the flip time, written by
  // stampMintShardSetFlip on a genuine change. Display-only (see ORG_LOCKED_FLAGS).
  [FEATURE_FLAG.runOpsMintShardSetPrev]: z.string(),
  [FEATURE_FLAG.runOpsMintShardSetFlippedAt]: z.string().datetime(),
  // Sends every environment to one shard, outranking every pin, so a cutover needs no per-org
  // visit. "new" holds the whole fleet on gen-1. Only honored while the key is in the active set.
  [FEATURE_FLAG.runOpsMintShardOverride]: z
    .string()
    .refine((v) => v === "new" || /^[a-z0-9]$/.test(v), 'must be a single [a-z0-9] char, or "new"'),
  // Whether an organisation's new root runs are born in MemoryDB. Org override wins over the global
  // value, off by default. Strict z.boolean(): coercion reads the string "false" as true.
  [FEATURE_FLAG.runResidencyEnabled]: z.boolean(),
  // Grace stamp: the previously-effective value and the change time, written by
  // stampBooleanFlip on a change. Display-only (see ORG_LOCKED_FLAGS).
  [FEATURE_FLAG.runResidencyEnabledPrev]: z.boolean(),
  [FEATURE_FLAG.runResidencyEnabledFlippedAt]: z.string().datetime(),
  [FEATURE_FLAG.deploymentStatusMode]: z.enum(["off", "shadow", "enforce"]),
  [FEATURE_FLAG.gateParkEnabled]: z.boolean(),
  [FEATURE_FLAG.strandedRunReclaimEnabled]: z.boolean(),
  [FEATURE_FLAG.blockingPopPoolPercent]: z.coerce.number().int().min(0).max(100),
  [FEATURE_FLAG.blockingPopPoolMaxIdle]: z.coerce.number().int().min(0).max(5000),
  [FEATURE_FLAG.blockingPopDeadlineEnabled]: z.boolean(),
  [FEATURE_FLAG.runQueuePlacementEnabled]: z.boolean(),
  // Pins every new environment in the org to this run-queue partition. 0 is today's node. Stored
  // as a number, which is what placement reads. No z.coerce: it would turn null or true into a pin.
  [FEATURE_FLAG.runQueuePartition]: z
    .union([
      z.number(),
      z.string().regex(/^\d+$/, "must be a partition number (0 or more)").transform(Number),
    ])
    // Placement ignores anything that isn't a safe integer, so a value it would ignore is refused.
    .pipe(
      z
        .number()
        .refine(
          (value) => Number.isSafeInteger(value) && value >= 0,
          "must be a partition number (0 or more)"
        )
    ),
  // Per-environment pins as JSON: {"<environmentId>": <partition>}, beating the org pin. Pins are
  // read only when an environment is created, so a pin never moves the environment it names: it
  // places the branches (preview and dev) created from it later. Moving an existing environment
  // needs the mover. A JSON string because this catalog is scalar-only. Rejected at write, so a
  // typo cannot silently un-pin a branch.
  [FEATURE_FLAG.runQueuePartitionEnvPins]: z.string().superRefine((raw, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return fail("must be valid JSON");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return fail("must be a JSON object mapping environment id to partition");
    }
    for (const [environmentId, value] of Object.entries(parsed)) {
      // Environment ids are cuids. Anything else, such as a typo or an external id, never matches.
      if (!/^c[a-z0-9]{24}$/.test(environmentId)) {
        fail(`"${environmentId}" is not an environment id`);
      }
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        fail(`"${environmentId}" must map to a partition number (0 or more)`);
      }
    }
  }),
  [FEATURE_FLAG.gateParkMaxMs]: z.coerce.number().int().min(1000).max(600_000),
  // A trigger `context` nested deeper than the database accepts: "log" records it and lets the
  // request through, "enforce" answers 400 before anything is created.
  [FEATURE_FLAG.triggerContextDepthCheck]: z.enum(["off", "log", "enforce"]),
  // Global only. Milliseconds between master queue sweeps, read before each sweep so it changes
  // without a restart. Unset: RUN_ENGINE_MASTER_QUEUE_CONSUMERS_INTERVAL_MS. The run queue clamps
  // it to the same bounds.
  [FEATURE_FLAG.masterQueueConsumersIntervalMs]: z.coerce.number().int().min(500).max(60_000),
  // Global only. Empty sweep results before the master queue sweep skips a queue, and how long it
  // skips it; read once per sweep so they change without a restart. Unset:
  // RUN_ENGINE_MASTER_QUEUE_COOLOFF_COUNT_THRESHOLD / _PERIOD_MS. The run queue clamps them to the
  // same bounds.
  [FEATURE_FLAG.masterQueueCooloffCountThreshold]: z.coerce.number().int().min(1).max(100),
  [FEATURE_FLAG.masterQueueCooloffPeriodMs]: z.coerce.number().int().min(1_000).max(300_000),
  // Global only. Most runs one concurrency key may take in a dequeue call; read per call so it
  // changes without a restart. Unset: 1.
  [FEATURE_FLAG.ckDequeueMaxRunsPerKey]: z.coerce.number().int().min(1).max(100),
  // Global only. Per worker group master queue, the percentage of deployed runs that may take the
  // enqueue fast path. An entry overrides that group's enableFastPath in both directions; a group
  // without an entry follows its own setting. Set one group at a time through the worker group
  // admin API, which changes only that group's entry.
  [FEATURE_FLAG.enqueueFastPathRollout]: z.record(
    z.string().min(1),
    z.number().int().min(0).max(100)
  ),
  // Per org only (a global value is ignored). Strict z.boolean(): true or false beats the worker
  // group setting and the rollout percentage for the org's deployed runs in every region, except
  // that true does not turn the fast path on for runs moved to a compute backing group that has
  // it off.
  [FEATURE_FLAG.enqueueFastPathEnabled]: z.boolean(),
  // Global only, read once per master queue sweep. On: an env at its limit is skipped for the rest
  // of the sweep, and, with runQueueSlotWakeupsEnabled also on, a queue the dequeue script refused
  // at its own limit cools off at once. Unset or false: off. Strict boolean, so the string "false"
  // can't turn it on.
  [FEATURE_FLAG.masterQueueSkipRefusedEnabled]: z.boolean(),
  // Global only, read per call. On: releasing a run's concurrency, dead-lettering it, raising or
  // removing a queue limit and a new or raised per-key override wake the queue's processing job.
  // Unset or false: off, so those paths add no run queue calls. Strict boolean.
  [FEATURE_FLAG.runQueueSlotWakeupsEnabled]: z.boolean(),
  // Moves DEPLOY_MIN_CLI_VERSION_ENFORCED_FROM later for one org; an earlier date is ignored.
  [FEATURE_FLAG.deployCliVersionEnforcedFrom]: z.string().datetime({ offset: true }),
  // Moves DEPLOY_KEYS_BUILD_ENVVARS_ONLY_FROM later for one org; an earlier date is ignored.
  [FEATURE_FLAG.deployKeysBuildEnvVarsOnlyFrom]: z.string().datetime({ offset: true }),
  // Strict z.boolean() (not z.coerce.boolean()): coercion reads the string
  // "false" as true, which would enable an off-by-default gate.
  [FEATURE_FLAG.deployNowEnabled]: z.boolean(),
  // Shows the org Support Access settings page. Off until every webapp enforces the setting;
  // the org override wins over the global value.
  [FEATURE_FLAG.supportAccessSettingsEnabled]: z.boolean(),
  [FEATURE_FLAG.rootKeyDeletable]: z.boolean(),
  [FEATURE_FLAG.rootlessNewProjects]: z.boolean(),
  // Signs new public JWTs and waitpoint callback URLs with server-held keys instead of root API keys.
  // Org override wins over the global value; off by default.
  [FEATURE_FLAG.signWithoutRootKeys]: z.boolean(),
  // Lets tasks be sandboxes. Org override wins over the global value; off by default.
  [FEATURE_FLAG.sandboxTasks]: z.boolean(),
  // Lets tasks run on named machines. Org override wins over the global value; off by default.
  [FEATURE_FLAG.namedMachines]: z.boolean(),
  // Accepts items on the buffer endpoint. Org override wins over the global value, which wins
  // over BUFFERED_TASKS_ENABLED. Off: new items get a 403; items already accepted still run.
  [FEATURE_FLAG.bufferedTasks]: z.boolean(),
  // Records the org's audit events, behind the AUDIT_LOGS_RECORDING_ENABLED master switch. Org
  // override wins over the global value; off by default. Strict z.boolean(): coercion reads the
  // string "false" as true, which would record for an org meant to be off.
  [FEATURE_FLAG.auditLogsRecording]: z.boolean(),
  // Shows the org's audit log: the page, the audit events API and the `manage:audit-logs` permission
  // on the Roles page. Independent of recording. Org override wins over the global value; off by
  // default. Strict z.boolean(), as for recording: the string "false" must not show the log.
  [FEATURE_FLAG.hasAuditLogsAccess]: z.boolean(),
  // Set once the org has a shared Slack support channel; hides the side menu item that offers one.
  [FEATURE_FLAG.hasSlackSupportChannel]: z.boolean(),
  // Shows the shared Slack support channel offer (side menu, org settings, invite route). Org
  // override wins over the global value; off by default. Strict z.boolean(), as above.
  [FEATURE_FLAG.hasSlackSupportAccess]: z.boolean(),
  // Set when the org's shared Slack support channel is archived after its plan lost Slack support;
  // the dashboard then offers to contact us instead of an invite.
  [FEATURE_FLAG.slackSupportChannelArchived]: z.boolean(),
  // Whether the outflow moves this org's completed runs from MemoryDB to the archive. It moves them only
  // when the archive's and the read path's flags are on as well. Org override wins over the global value;
  // off by default. Strict z.boolean(): coercion reads the string "false" as true.
  [FEATURE_FLAG.outflowEnabled]: z.boolean(),
};

export type FeatureFlagKey = keyof typeof FeatureFlagCatalog;

// Infrastructure flags, plus org-scoped-only flags, that are read-only on the global flags
// page. Shown with current/resolved value but no controls. An org-scoped-only flag belongs
// here because its resolver never reads a global row, so an editable global control would
// offer a setting that does nothing.
export const GLOBAL_LOCKED_FLAGS: FeatureFlagKey[] = [
  FEATURE_FLAG.defaultWorkerInstanceGroupId,
  FEATURE_FLAG.runOpsMintShard,
  FEATURE_FLAG.runOpsMintShardEnvPins,
  FEATURE_FLAG.runQueuePartition,
  FEATURE_FLAG.runQueuePartitionEnvPins,
  FEATURE_FLAG.apiRateLimitMetricsEnabled,
  FEATURE_FLAG.workerQueueCompatibility,
  FEATURE_FLAG.workerQueueChannel,
  FEATURE_FLAG.workerQueueEnvironmentOverrides,
  // Grace stamps are computed server-side. An editable control here would discard what it saves.
  FEATURE_FLAG.runOpsMintKindPrev,
  FEATURE_FLAG.runOpsMintKindFlippedAt,
  FEATURE_FLAG.runOpsMintShardSetPrev,
  FEATURE_FLAG.runOpsMintShardSetFlippedAt,
  FEATURE_FLAG.runResidencyEnabledPrev,
  FEATURE_FLAG.runResidencyEnabledFlippedAt,
  FEATURE_FLAG.waitpointStoreEnabledPrev,
  FEATURE_FLAG.waitpointStoreEnabledFlippedAt,
  FEATURE_FLAG.checkpointStoreEnabledPrev,
  FEATURE_FLAG.checkpointStoreEnabledFlippedAt,
  FEATURE_FLAG.deployCliVersionEnforcedFrom,
  FEATURE_FLAG.deployKeysBuildEnvVarsOnlyFrom,
  FEATURE_FLAG.computeOnly,
  // Per org only: the resolver never reads a global value.
  FEATURE_FLAG.enqueueFastPathEnabled,
  // A map of percentages the page has no control for. Set it per worker group through the worker
  // group admin API.
  FEATURE_FLAG.enqueueFastPathRollout,
];

// Flags that are read-only on the org-level dialog.
// Shown with global value but no controls (org can't override these).
export const ORG_LOCKED_FLAGS: FeatureFlagKey[] = [
  FEATURE_FLAG.defaultWorkerInstanceGroupId,
  FEATURE_FLAG.runOpsMintKindPrev,
  FEATURE_FLAG.runOpsMintKindFlippedAt,
  // The active mint-shard list is deployment-wide; only the pins are per-org.
  FEATURE_FLAG.runOpsMintShardSet,
  FEATURE_FLAG.runOpsMintShardSetPrev,
  FEATURE_FLAG.runOpsMintShardSetFlippedAt,
  FEATURE_FLAG.runOpsMintShardOverride,
  FEATURE_FLAG.runResidencyEnabledPrev,
  FEATURE_FLAG.runResidencyEnabledFlippedAt,
  FEATURE_FLAG.waitpointStoreEnabledPrev,
  FEATURE_FLAG.waitpointStoreEnabledFlippedAt,
  FEATURE_FLAG.checkpointStoreEnabledPrev,
  FEATURE_FLAG.checkpointStoreEnabledFlippedAt,
  // Read per dequeue from the global flag snapshot only; the org's flags aren't loaded there.
  FEATURE_FLAG.deploymentStatusMode,
  FEATURE_FLAG.gateParkEnabled,
  FEATURE_FLAG.gateParkMaxMs,
  // Read per concurrency sweep from the global flag snapshot only.
  FEATURE_FLAG.strandedRunReclaimEnabled,
  // Read per blocking worker-queue pop from the global flag snapshot only.
  FEATURE_FLAG.blockingPopPoolPercent,
  FEATURE_FLAG.blockingPopPoolMaxIdle,
  FEATURE_FLAG.blockingPopDeadlineEnabled,
  // Read per environment creation from the global flag snapshot only.
  FEATURE_FLAG.runQueuePlacementEnabled,
  // Read per trigger request from the global flag snapshot only.
  FEATURE_FLAG.triggerContextDepthCheck,
  // Read per master queue sweep from the global flag snapshot only.
  FEATURE_FLAG.masterQueueConsumersIntervalMs,
  FEATURE_FLAG.masterQueueCooloffCountThreshold,
  FEATURE_FLAG.masterQueueCooloffPeriodMs,
  // Read per concurrency-key dequeue from the global flag snapshot only.
  FEATURE_FLAG.ckDequeueMaxRunsPerKey,
  // Read per trigger from the global flag snapshot only.
  FEATURE_FLAG.enqueueFastPathRollout,
  FEATURE_FLAG.masterQueueSkipRefusedEnabled,
  // Read per release, nack and limit change from the global flag snapshot only.
  FEATURE_FLAG.runQueueSlotWakeupsEnabled,
  // Read per deploy access check from the global flag snapshot only.
  FEATURE_FLAG.computeOnlyDeploys,
  FEATURE_FLAG.hasRemoteMcpEndpoints,
];

export type OrgLockedFlagEffect = "ignored" | "derived";

/**
 * What the runtime does with an org's stored value for each locked flag, so the dialog can label
 * it. "ignored": every reader goes to
 * the global row (workerGroupService, RegionsPresenter, runOpsMintShard). "derived": a grace stamp
 * the server writes (mintFlipGrace). Re-check those readers when adding a key here.
 */
export const ORG_LOCKED_FLAG_EFFECT: Partial<Record<FeatureFlagKey, OrgLockedFlagEffect>> = {
  [FEATURE_FLAG.defaultWorkerInstanceGroupId]: "ignored",
  [FEATURE_FLAG.runOpsMintShardSet]: "ignored",
  [FEATURE_FLAG.runOpsMintShardSetPrev]: "ignored",
  [FEATURE_FLAG.runOpsMintShardSetFlippedAt]: "ignored",
  [FEATURE_FLAG.runOpsMintShardOverride]: "ignored",
  [FEATURE_FLAG.deploymentStatusMode]: "ignored",
  [FEATURE_FLAG.gateParkEnabled]: "ignored",
  [FEATURE_FLAG.strandedRunReclaimEnabled]: "ignored",
  [FEATURE_FLAG.blockingPopPoolPercent]: "ignored",
  [FEATURE_FLAG.blockingPopPoolMaxIdle]: "ignored",
  [FEATURE_FLAG.blockingPopDeadlineEnabled]: "ignored",
  [FEATURE_FLAG.runQueuePlacementEnabled]: "ignored",
  [FEATURE_FLAG.gateParkMaxMs]: "ignored",
  [FEATURE_FLAG.triggerContextDepthCheck]: "ignored",
  [FEATURE_FLAG.masterQueueConsumersIntervalMs]: "ignored",
  [FEATURE_FLAG.masterQueueCooloffCountThreshold]: "ignored",
  [FEATURE_FLAG.masterQueueCooloffPeriodMs]: "ignored",
  [FEATURE_FLAG.ckDequeueMaxRunsPerKey]: "ignored",
  [FEATURE_FLAG.enqueueFastPathRollout]: "ignored",
  [FEATURE_FLAG.masterQueueSkipRefusedEnabled]: "ignored",
  [FEATURE_FLAG.runQueueSlotWakeupsEnabled]: "ignored",
  [FEATURE_FLAG.computeOnlyDeploys]: "ignored",
  [FEATURE_FLAG.hasRemoteMcpEndpoints]: "ignored",
  [FEATURE_FLAG.runOpsMintKindPrev]: "derived",
  [FEATURE_FLAG.runOpsMintKindFlippedAt]: "derived",
  [FEATURE_FLAG.runResidencyEnabledPrev]: "derived",
  [FEATURE_FLAG.runResidencyEnabledFlippedAt]: "derived",
  [FEATURE_FLAG.waitpointStoreEnabledPrev]: "derived",
  [FEATURE_FLAG.waitpointStoreEnabledFlippedAt]: "derived",
  [FEATURE_FLAG.checkpointStoreEnabledPrev]: "derived",
  [FEATURE_FLAG.checkpointStoreEnabledFlippedAt]: "derived",
};

/**
 * Flag groups where the operator sets a `primary` and the server computes the rest. The topology
 * lives here, not in the server module, because the admin page needs it too: unsetting a primary
 * clears its stamps, and the page has to disclose that.
 */
export const GRACED_FLAG_GROUPS: ReadonlyArray<{
  primary: FeatureFlagKey;
  derived: readonly FeatureFlagKey[];
  // A boolean primary, stamped by stampBooleanFlagGroups; removing the primary keeps its stamps.
  // "keepOn": a change to off records on, and once a stamp records on a later save keeps it.
  // "served": a change records the value served at that moment, and an organization that stops
  // overriding keeps serving it through the grace.
  booleanRule?: "keepOn" | "served";
}> = [
  {
    primary: FEATURE_FLAG.runOpsMintKind,
    derived: [FEATURE_FLAG.runOpsMintKindPrev, FEATURE_FLAG.runOpsMintKindFlippedAt],
  },
  {
    primary: FEATURE_FLAG.runOpsMintShardSet,
    derived: [FEATURE_FLAG.runOpsMintShardSetPrev, FEATURE_FLAG.runOpsMintShardSetFlippedAt],
  },
  {
    primary: FEATURE_FLAG.runResidencyEnabled,
    derived: [FEATURE_FLAG.runResidencyEnabledPrev, FEATURE_FLAG.runResidencyEnabledFlippedAt],
    booleanRule: "keepOn",
  },
  {
    primary: FEATURE_FLAG.waitpointStoreEnabled,
    derived: [FEATURE_FLAG.waitpointStoreEnabledPrev, FEATURE_FLAG.waitpointStoreEnabledFlippedAt],
    booleanRule: "served",
  },
  {
    primary: FEATURE_FLAG.checkpointStoreEnabled,
    derived: [
      FEATURE_FLAG.checkpointStoreEnabledPrev,
      FEATURE_FLAG.checkpointStoreEnabledFlippedAt,
    ],
    booleanRule: "served",
  },
];

/** The stamps deleted alongside `primary`. Empty unless `primary` is a graced primary; a boolean group keeps them. */
export function derivedFlagsClearedWith(primary: string): FeatureFlagKey[] {
  const group = GRACED_FLAG_GROUPS.find((g) => g.primary === primary);
  return group && !group.booleanRule ? [...group.derived] : [];
}

/**
 * Locked flags present in a payload the global page must refuse. On managed cloud the page never
 * offers them, so their presence means the request did not come from that page. Locally an admin
 * may unlock and edit them, so nothing is refused.
 */
export function lockedFlagsInPayload(
  payloadKeys: string[],
  isManagedCloud: boolean
): FeatureFlagKey[] {
  if (!isManagedCloud) return [];
  return payloadKeys.filter((key): key is FeatureFlagKey =>
    GLOBAL_LOCKED_FLAGS.includes(key as FeatureFlagKey)
  );
}

// Store and compute migration routing: moving an org has its own rollout, so never a rule.
// deployNowEnabled is also read straight from the stored column outside this app, so a rule
// would make the two readers disagree. signWithoutRootKeys needs each environment's server
// signing keys backfilled first, which a rule can't check, so its rollout stays per org.
// hasComputeAccess lets a project save compute regions as its default and allowed regions, which
// stay after the flag turns off, so pausing a rule couldn't take that access back.
export const STORED_ONLY_FLAGS: readonly FeatureFlagKey[] = [
  FEATURE_FLAG.activeRunStoreEnabled,
  FEATURE_FLAG.snapshotStoreMode,
  FEATURE_FLAG.waitpointStoreStandaloneTokens,
  FEATURE_FLAG.clickhouseFeedEnabled,
  FEATURE_FLAG.mollifierEnabled,
  FEATURE_FLAG.outflowEnabled,
  FEATURE_FLAG.archiveStoreEnabled,
  FEATURE_FLAG.computeMigrationEnabled,
  FEATURE_FLAG.computeMigrationFreePercentage,
  FEATURE_FLAG.computeMigrationPaidPercentage,
  FEATURE_FLAG.deployNowEnabled,
  FEATURE_FLAG.signWithoutRootKeys,
  FEATURE_FLAG.legacyPublicJwtPacketAccess,
  FEATURE_FLAG.hasComputeAccess,
];

/**
 * Keys a flag rules plugin may set. Graced groups flip through server-computed stamps so every
 * process changes over together, globally locked flags are infrastructure or server-computed, and
 * stored-only flags are read from the stored value (store routing, or by another service), so
 * none of them may come from a rule.
 */
export function ruleEligibleFlagKeys(): FeatureFlagKey[] {
  // ORG_LOCKED_FLAGS: their readers use the global value only, so a rule would do nothing.
  const excluded = new Set<string>([
    ...GLOBAL_LOCKED_FLAGS,
    ...ORG_LOCKED_FLAGS,
    ...STORED_ONLY_FLAGS,
    // Read with no org at deploy time (global value, then the env default), so a rule does nothing.
    FEATURE_FLAG.deploymentIndexCaptureEnabled,
  ]);
  for (const group of GRACED_FLAG_GROUPS) {
    excluded.add(group.primary);
    for (const key of group.derived) excluded.add(key);
  }
  return (Object.keys(FeatureFlagCatalog) as FeatureFlagKey[]).filter((key) => !excluded.has(key));
}

// Create a Zod schema from the existing catalog
export const FeatureFlagCatalogSchema = z.object(FeatureFlagCatalog);
export type FeatureFlagCatalog = z.infer<typeof FeatureFlagCatalogSchema>;

// Utility function to validate a feature flag value
export function validateFeatureFlagValue<T extends FeatureFlagKey>(
  key: T,
  value: unknown
): ReturnType<(typeof FeatureFlagCatalog)[T]["safeParse"]> {
  return FeatureFlagCatalog[key].safeParse(value) as ReturnType<
    (typeof FeatureFlagCatalog)[T]["safeParse"]
  >;
}

// Utility function to validate partial feature flags (all keys optional)
export function validatePartialFeatureFlags(values: Record<string, unknown>) {
  return FeatureFlagCatalogSchema.partial().safeParse(values);
}

export type StoredOrgFlags = {
  valid: Partial<FeatureFlagCatalog>;
  invalid: Record<string, unknown>;
  unknownKeys: Record<string, unknown>;
};

export function isPlainFlagObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * An org's stored flags with rule values underneath. With no rule values the stored value comes
 * back as it is, same reference, whatever it holds. With rule values, every stored key wins over
 * a rule whatever its value, and a stored value that isn't a plain object counts as no keys.
 * `undefined` means the caller never loaded the stored flags (a replayed buffered trigger), and
 * stays `undefined` so the store resolvers still read the org's stored overrides.
 */
export function mergeRuleValues(
  stored: unknown,
  ruleValues: Readonly<Record<string, unknown>>
): unknown {
  if (stored === undefined || Object.keys(ruleValues).length === 0) return stored;
  return { ...ruleValues, ...(isPlainFlagObject(stored) ? stored : {}) };
}

/**
 * Splits an org's stored flags key by key. Unlike validatePartialFeatureFlags, one invalid value
 * doesn't hide the rest, and unknown keys are returned instead of dropped, so saves can keep them.
 */
export function parseStoredOrgFlags(raw: unknown): StoredOrgFlags {
  const result: StoredOrgFlags = { valid: {}, invalid: {}, unknownKeys: {} };
  if (!isPlainFlagObject(raw)) return result;

  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(FeatureFlagCatalog, key)) {
      result.unknownKeys[key] = value;
      continue;
    }

    const parsed = FeatureFlagCatalog[key as FeatureFlagKey].safeParse(value);
    if (parsed.success) {
      (result.valid as Record<string, unknown>)[key] = parsed.data;
    } else {
      result.invalid[key] = value;
    }
  }

  return result;
}

/** Whether `key` still holds the invalid value the org has stored, i.e. the admin hasn't touched it. */
export function isUnchangedInvalidFlag(
  key: string,
  current: Record<string, unknown>,
  invalidStored: Record<string, unknown> | undefined
): boolean {
  if (!invalidStored || !Object.hasOwn(invalidStored, key) || !Object.hasOwn(current, key)) {
    return false;
  }
  return stableStringify(current[key]) === stableStringify(invalidStored[key]);
}

/**
 * The org flag set a replace-semantics save should write. A value must validate unless it equals
 * the stored one, so a save can send back an invalid stored value without having to fix it.
 * Stored keys outside the catalog are kept: a newer release may own them.
 */
export function mergeReplacedOrgFlags(
  requested: Record<string, unknown>,
  storedRaw: unknown
): { success: true; flags: Record<string, unknown> } | { success: false; rejectedKeys: string[] } {
  const stored = isPlainFlagObject(storedRaw) ? storedRaw : {};
  const flags: Record<string, unknown> = {};
  const rejectedKeys: string[] = [];

  for (const [key, value] of Object.entries(requested)) {
    if (Object.hasOwn(FeatureFlagCatalog, key)) {
      const parsed = FeatureFlagCatalog[key as FeatureFlagKey].safeParse(value);
      if (parsed.success) {
        flags[key] = parsed.data;
        continue;
      }
    }

    if (Object.hasOwn(stored, key) && stableStringify(value) === stableStringify(stored[key])) {
      flags[key] = stored[key];
      continue;
    }

    rejectedKeys.push(key);
  }

  if (rejectedKeys.length > 0) return { success: false, rejectedKeys };

  for (const [key, value] of Object.entries(stored)) {
    if (!Object.hasOwn(FeatureFlagCatalog, key) && !Object.hasOwn(flags, key)) {
      flags[key] = value;
    }
  }

  return { success: true, flags };
}

// Utility types for catalog-driven UI rendering
/**
 * Whether the org set `dashboardAgentTurnEvalsEnabled` to something the schema rejects.
 * That flag is a consent switch, not an entitlement, so an unreadable override must not fall
 * through to the global default: the org that
 * wrote it was trying to say something, and the only safe reading of an unknown answer is no.
 */
export function hasUnreadableTurnEvalsOverride(orgFeatureFlags: unknown): boolean {
  if (!orgFeatureFlags || typeof orgFeatureFlags !== "object" || Array.isArray(orgFeatureFlags)) {
    return false;
  }

  const override = (orgFeatureFlags as Record<string, unknown>)[
    FEATURE_FLAG.dashboardAgentTurnEvalsEnabled
  ];
  if (override === undefined) return false;

  return !FeatureFlagCatalog[FEATURE_FLAG.dashboardAgentTurnEvalsEnabled].safeParse(override)
    .success;
}

export type FlagControlType =
  | { type: "boolean" }
  | { type: "enum"; options: string[] }
  | { type: "number"; min?: number; max?: number }
  | { type: "string" }
  | { type: "record" };

function getFlagControlType(schema: z.ZodType): FlagControlType {
  // zod v4: schema.def.type is a lowercase tag ("boolean"/"enum"/"number"/...).
  const def = schema.def as {
    type: string;
    checks?: Array<{ _zod?: { def?: { check?: string; value?: number } } }>;
  };

  if (def.type === "boolean") {
    return { type: "boolean" };
  }

  if (def.type === "enum") {
    return { type: "enum", options: (schema as z.ZodEnum).options as string[] };
  }

  if (def.type === "record") {
    return { type: "record" };
  }

  // z.coerce.number() reports as "number"; pull min/max out of its v4 checks
  // (each check carries `_zod.def.{check,value}`) so the UI can render a
  // constrained number input instead of free text.
  if (def.type === "number") {
    const checks = def.checks ?? [];
    const min = checks.find((c) => c._zod?.def?.check === "greater_than")?._zod?.def?.value;
    const max = checks.find((c) => c._zod?.def?.check === "less_than")?._zod?.def?.value;
    return { type: "number", min, max };
  }

  return { type: "string" };
}

export function getAllFlagControlTypes(): Record<string, FlagControlType> {
  const result: Record<string, FlagControlType> = {};
  for (const [key, schema] of Object.entries(FeatureFlagCatalog)) {
    result[key] = getFlagControlType(schema);
  }
  return result;
}
