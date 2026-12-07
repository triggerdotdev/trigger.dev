import { createPrivateKey, createPublicKey, randomUUID } from "crypto";
import { env as stdEnv } from "std-env";
import { z } from "zod";
import { WeightedWorkerQueueSubscriptions } from "@trigger.dev/core/v3/runEngineWorker";
import {
  AdditionalEnvVars,
  BoolEnv,
  NodeLabelValue,
  OrgPlacementOverrides,
  ReservedPorts,
  Tolerations,
} from "./envUtil.js";
import { parseWorkloadTokenPublicKeys, parseWorkloadTokenSecrets } from "./workloadTokenEd25519.js";

function isEd25519PrivateKeyPem(pem: string): boolean {
  try {
    return createPrivateKey(pem).asymmetricKeyType === "ed25519";
  } catch {
    return false;
  }
}

function areEd25519PublicKeys(raw: string | undefined): boolean {
  try {
    const entries = parseWorkloadTokenPublicKeys(raw);
    return (
      entries.length > 0 &&
      entries.every((entry) => createPublicKey(entry.publicKey).asymmetricKeyType === "ed25519")
    );
  } catch {
    return false;
  }
}

function safePublicKeyEntries(raw: string | undefined) {
  try {
    return parseWorkloadTokenPublicKeys(raw);
  } catch {
    return [];
  }
}

function safeSecretEntries(raw: string | undefined) {
  try {
    return parseWorkloadTokenSecrets(raw);
  } catch {
    return [];
  }
}

function workloadTokenSecretsError(raw: string | undefined): string | undefined {
  try {
    parseWorkloadTokenSecrets(raw);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export const Env = z
  .object({
    // This will come from `spec.nodeName` in k8s
    TRIGGER_WORKER_INSTANCE_NAME: z.string().default(randomUUID()),
    // Name of the worker cluster (cell) this supervisor serves. Stamped on every run it starts.
    TRIGGER_WORKER_CELL_NAME: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z
        .string()
        .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
        .optional()
    ),
    TRIGGER_WORKER_HEARTBEAT_INTERVAL_SECONDS: z.coerce.number().default(30),

    // Opt-in, dev-only: stream this process's logs over a local telnet/TCP socket on this port.
    SUPERVISOR_TELNET_LOGS_PORT: z.coerce.number().optional(),

    // How long a SIGTERM or SIGINT waits for a clean stop before exiting anyway. Keep it below
    // the pod's terminationGracePeriodSeconds, so the exit is this process's and not a SIGKILL.
    SUPERVISOR_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(8_000),

    // How long an idle connection to the platform stays open when the response carries no
    // Keep-Alive hint (undici's own default is 4 s). Keep it below the idle timeout of any load
    // balancer between here and the webapp (60 s by default on an AWS ALB).
    SUPERVISOR_HTTP_KEEPALIVE_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),

    // Required settings
    TRIGGER_API_URL: z.string().url(),
    TRIGGER_WORKER_TOKEN: z.string().min(1), // accepts file:// path to read from a file
    MANAGED_WORKER_SECRET: z.string(),

    // Deployment token: sign a token into TRIGGER_DEPLOYMENT_ID at pod creation and verify it on
    // inbound workload calls. "disabled" = off; "log" = mint + verify + metrics only; "enforce" =
    // also reject invalid tokens.
    WORKLOAD_TOKEN_SECRET: z.string().optional(),
    WORKLOAD_TOKEN_SIGNING_KEY: z.string().optional(),
    WORKLOAD_TOKEN_PUBLIC_KEYS: z.string().optional(),
    WORKLOAD_TOKEN_SECRETS: z.string().optional(),
    WORKLOAD_TOKEN_ENFORCEMENT: z.enum(["disabled", "log", "enforce"]).default("disabled"),
    WORKLOAD_TOKEN_SECRET_PREVIOUS: z.string().optional(),
    WORKLOAD_TOKEN_PREVIOUS_RUN_CUTOFF: z.string().datetime().optional(),
    WORKLOAD_TOKEN_PREVIOUS_CUTOFF_MODE: z.enum(["log", "enforce"]).default("log"),
    DELETE_CHECKPOINTS_ON_COMPLETION: BoolEnv.default(false), // irreversible; enable per cluster
    // The microVM lane's equivalent: reclaim a finished run's suspend snapshots from the shared store.
    DELETE_SNAPSHOTS_ON_COMPLETION: BoolEnv.default(false), // irreversible; enable per cluster
    // Absolute expiry for minted deployment tokens. Deterministic (no wall-clock issued-at) so every
    // pod of a deployment carries an identical token; bump before this date. Must outlive any run.
    WORKLOAD_TOKEN_EXP: z.string().datetime().default("2032-01-01T00:00:00.000Z"),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url(), // set on the runners

    // Workload API settings (coordinator mode) - the workload API is what the run controller connects to
    TRIGGER_WORKLOAD_API_ENABLED: BoolEnv.default(true),
    TRIGGER_WORKLOAD_API_PROTOCOL: z
      .string()
      .transform((s) => z.enum(["http", "https"]).parse(s.toLowerCase()))
      .default("http"),
    TRIGGER_WORKLOAD_API_DOMAIN: z.string().optional(), // If unset, will use orchestrator-specific default
    // The run operator's runner identity endpoint. Unset, the runner id header is used.
    RUNNER_IDENTITY_OPERATOR_URL: z.string().url().optional(),
    RUNNER_IDENTITY_TOKEN_PATH: z.string().default("/var/run/secrets/runner-identity/token"),
    TRIGGER_WORKLOAD_API_HOST_INTERNAL: z.string().default("0.0.0.0"),
    TRIGGER_WORKLOAD_API_PORT_INTERNAL: z.coerce.number().default(8020), // This is the port the workload API listens on
    TRIGGER_WORKLOAD_API_PORT_EXTERNAL: z.coerce.number().default(8020), // This is the exposed port passed to the run controller
    // Largest attempt completion body the workload API accepts (at most 32 MiB). Other workload routes use the 1 MiB default.
    TRIGGER_WORKLOAD_API_COMPLETE_MAX_BODY_SIZE: z.coerce
      .number()
      .int()
      .positive()
      .default(10 * 1024 * 1024),
    // `shadow` serves over-limit bodies (up to a fixed ceiling) and logs them; `enforce` answers 413.
    TRIGGER_WORKLOAD_API_BODY_SIZE_LIMIT_MODE: z.enum(["shadow", "enforce"]).default("shadow"),
    // How long to keep retrying temporary failures of `continue` for a run restored from a
    // checkpoint; unset keeps the default retries.
    TRIGGER_CONTINUE_RETRY_BUDGET_MS: z.coerce
      .number()
      .int()
      .min(120_000)
      // The runner waits at most 300s for this response: Node's default `fetch` header timeout.
      .max(290_000)
      .optional(),

    // Runner settings
    RUNNER_HEARTBEAT_INTERVAL_SECONDS: z.coerce.number().optional(),
    RUNNER_SNAPSHOT_POLL_INTERVAL_SECONDS: z.coerce.number().optional(),
    RUNNER_ADDITIONAL_ENV_VARS: AdditionalEnvVars, // optional (csv)
    RUNNER_PRETTY_LOGS: BoolEnv.default(false),

    // Dequeue settings (provider mode)
    TRIGGER_DEQUEUE_ENABLED: BoolEnv.default(true),
    // Which worker-queue class this supervisor fleet serves. "default" pulls the
    // region queue (standard/agent runs); "scheduled" pulls the dedicated
    // scheduled-lineage queue. Run a separate fleet per class for isolation.
    TRIGGER_WORKER_QUEUE_CLASS: z.enum(["default", "scheduled"]).optional(),
    // JSON array of weighted v2 subscriptions; omit to retain legacy queue selection.
    TRIGGER_WORKER_QUEUE_SUBSCRIPTIONS: z
      .string()
      .transform((value, ctx) => {
        try {
          return JSON.parse(value) as unknown;
        } catch {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Worker queue subscriptions must be valid JSON",
          });
          return z.NEVER;
        }
      })
      .pipe(WeightedWorkerQueueSubscriptions)
      .optional(),
    TRIGGER_DEQUEUE_INTERVAL_MS: z.coerce.number().int().default(250),
    TRIGGER_DEQUEUE_IDLE_INTERVAL_MS: z.coerce.number().int().default(1000),
    TRIGGER_DEQUEUE_MIN_CONSUMER_COUNT: z.coerce.number().int().default(1),
    TRIGGER_DEQUEUE_MAX_CONSUMER_COUNT: z.coerce.number().int().default(10),
    TRIGGER_DEQUEUE_SCALING_STRATEGY: z.enum(["none", "smooth", "aggressive"]).default("none"),
    TRIGGER_DEQUEUE_SCALING_UP_COOLDOWN_MS: z.coerce.number().int().default(5000), // 5 seconds
    TRIGGER_DEQUEUE_SCALING_DOWN_COOLDOWN_MS: z.coerce.number().int().default(30000), // 30 seconds
    TRIGGER_DEQUEUE_SCALING_TARGET_RATIO: z.coerce.number().default(1.0), // Target ratio of queue items to consumers (1.0 = 1 item per consumer)
    TRIGGER_DEQUEUE_SCALING_EWMA_ALPHA: z.coerce.number().min(0).max(1).default(0.3), // Smooths queue length measurements (0=historical, 1=current)
    TRIGGER_DEQUEUE_SCALING_BATCH_WINDOW_MS: z.coerce.number().int().positive().default(1000), // Batch window for metrics processing (ms)
    TRIGGER_DEQUEUE_SCALING_DAMPING_FACTOR: z.coerce.number().min(0).max(1).default(0.7), // Smooths consumer count changes after EWMA (0=no scaling, 1=immediate)

    // Dequeue backpressure - off by default. When enabled, the supervisor reads a
    // verdict from Redis (written by the cluster-side aggregator) and pauses dequeues
    // while the worker cluster can't schedule pods. Disabled = total no-op: no Redis
    // client is created, no reads happen, and the dequeue loop is unaffected.
    TRIGGER_DEQUEUE_BACKPRESSURE_ENABLED: BoolEnv.default(false),
    // Safety default: even when enabled, backpressure only logs what it would do.
    // Set to false to actually skip dequeues / freeze scale-up.
    TRIGGER_DEQUEUE_BACKPRESSURE_DRY_RUN: BoolEnv.default(true),
    TRIGGER_DEQUEUE_BACKPRESSURE_REDIS_KEY: z.string().default("engine:dequeue:backpressure"),
    TRIGGER_DEQUEUE_BACKPRESSURE_REFRESH_MS: z.coerce.number().int().positive().default(1000),
    TRIGGER_DEQUEUE_BACKPRESSURE_RAMP_MS: z.coerce.number().int().min(0).default(30_000), // Resume ramp window after release; 0 = instant resume

    TRIGGER_DEQUEUE_BACKPRESSURE_MAX_VERDICT_AGE_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(120_000), // Grace window: held verdict older than this → fail-open
    TRIGGER_DEQUEUE_BACKPRESSURE_REDIS_HOST: z.string().optional(),
    TRIGGER_DEQUEUE_BACKPRESSURE_REDIS_PORT: z.coerce.number().int().optional(),
    TRIGGER_DEQUEUE_BACKPRESSURE_REDIS_USERNAME: z.string().optional(),
    TRIGGER_DEQUEUE_BACKPRESSURE_REDIS_PASSWORD: z.string().optional(),
    TRIGGER_DEQUEUE_BACKPRESSURE_REDIS_TLS_DISABLED: BoolEnv.default(false),
    TRIGGER_DEQUEUE_BACKPRESSURE_POD_COUNT_ENABLED: BoolEnv.default(false),
    TRIGGER_DEQUEUE_BACKPRESSURE_POD_COUNT_DRY_RUN: BoolEnv.default(true),
    TRIGGER_DEQUEUE_BACKPRESSURE_POD_COUNT_ENGAGE: z.coerce
      .number()
      .int()
      .positive()
      .default(10_000),
    TRIGGER_DEQUEUE_BACKPRESSURE_POD_COUNT_RELEASE: z.coerce
      .number()
      .int()
      .positive()
      .default(5_000),
    TRIGGER_DEQUEUE_BACKPRESSURE_POD_COUNT_REFRESH_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(5_000),
    // Hard timeout on the apiserver /metrics scrape. A hung request would otherwise
    // never settle and freeze the monitor's refresh loop (fail-open silently).
    TRIGGER_DEQUEUE_BACKPRESSURE_POD_COUNT_SCRAPE_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(10_000),

    SECRET_PROXY_UNSAFE_LAB_ENABLED: BoolEnv.default(false),
    SECRET_PROXY_INTERCEPTOR_SOCKET: z.string().startsWith("/").optional(),

    // Optional services
    TRIGGER_WARM_START_URL: z.string().optional(),
    TRIGGER_WARM_START_DISPATCH_URL: z.string().optional(),
    // Retries that name their previous attempt's runner skip the warm path and always cold start.
    TRIGGER_WARM_START_SKIP_RETRIES: BoolEnv.default(false),
    TRIGGER_CHECKPOINT_URL: z.string().optional(),
    // Where the microVM lane sends snapshot deletes. Separate from TRIGGER_CHECKPOINT_URL, which
    // would also route restores there.
    TRIGGER_SNAPSHOT_DELETE_URL: z.string().optional(),
    TRIGGER_METADATA_URL: z.string().optional(),

    // Warm-start delivery verification: after a warm-start hit, probe the
    // platform and cold-start the run if no runner acted on the dispatch
    TRIGGER_WARM_START_VERIFY_ENABLED: BoolEnv.default(false),
    TRIGGER_WARM_START_VERIFY_DELAY_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(60_000)
      .default(10_000),

    // Used by the resource monitor
    RESOURCE_MONITOR_ENABLED: BoolEnv.default(false),
    RESOURCE_MONITOR_OVERRIDE_CPU_TOTAL: z.coerce.number().optional(),
    RESOURCE_MONITOR_OVERRIDE_MEMORY_TOTAL_GB: z.coerce.number().optional(),

    // Docker settings
    DOCKER_API_VERSION: z.string().optional(),
    DOCKER_PLATFORM: z.string().optional(), // e.g. linux/amd64, linux/arm64
    DOCKER_STRIP_IMAGE_DIGEST: BoolEnv.default(true),
    DOCKER_REGISTRY_USERNAME: z.string().optional(),
    DOCKER_REGISTRY_PASSWORD: z.string().optional(),
    DOCKER_REGISTRY_URL: z.string().optional(), // e.g. https://index.docker.io/v1
    DOCKER_ENFORCE_MACHINE_PRESETS: BoolEnv.default(true),
    DOCKER_AUTOREMOVE_EXITED_CONTAINERS: BoolEnv.default(true),
    /**
     * Network mode to use for all runners. Supported standard values are: `bridge`, `host`, `none`, and `container:<name|id>`.
     * Any other value is taken as a custom network's name to which all runners should connect to.
     *
     * Accepts a list of comma-separated values to attach to multiple networks. Additional networks are interpreted as network names and will be attached after container creation.
     *
     * **WARNING**: Specifying multiple networks will slightly increase startup times.
     *
     * @default "host"
     */
    DOCKER_RUNNER_NETWORKS: z.string().default("host"),

    // Compute settings
    COMPUTE_SNAPSHOTS_ENABLED: BoolEnv.default(false),
    COMPUTE_SNAPSHOT_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(5_000),
    COMPUTE_SNAPSHOT_DISPATCH_LIMIT: z.coerce.number().int().min(1).max(100).default(10),
    // Deletes this node's suspend snapshots that no run can restore from any more.
    GUEST_SNAPSHOT_CLEANER_ENABLED: BoolEnv.default(false),
    GUEST_SNAPSHOT_CLEANER_INTERVAL_MS: z.coerce.number().int().positive().default(300_000),
    GUEST_SNAPSHOT_CLEANER_MIN_AGE_MS: z.coerce.number().int().min(0).default(1_800_000),
    GUEST_SNAPSHOT_CLEANER_NODE_PROXY_URL: z.string().url().optional(), // http://<host ip>:8083
    GUEST_SNAPSHOT_CLEANER_TOKEN_PATH: z.string().optional(), // projected service account token

    // Kubernetes settings
    KUBERNETES_FORCE_ENABLED: BoolEnv.default(false),
    // Create a Runner for the operator to build the pod from, instead of building it
    // here. Mutually exclusive with the pod backend, so one thing creates each cold start.
    KUBERNETES_RUN_CRD_ENABLED: BoolEnv.default(false),
    // Isolation lane for Runners, cell-wide because a cell's node pools decide what it
    // can serve. Only read by the run-crd backend; the pod backends have no guest lane.
    // Under microvm, checkpoints resume as restoring Runners, since only that lane's node
    // runtime can restore, and COMPUTE_SNAPSHOTS_ENABLED sends suspends to the operator.
    // Unrelated to the task runtime (node-24, bun), which is the Runner's taskRuntime.
    KUBERNETES_RUNNER_RUNTIME: z.enum(["container", "microvm"]).default("container"),
    // How often a suspend's or a restore's outcome is read back off the Runner when
    // polling. Backs off on 429 and 5xx.
    KUBERNETES_RUNNER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
    // Follow restores with one informer on labelled Runners instead of a poll per
    // restore. Needs list and watch on runners.
    KUBERNETES_RUNNER_RESTORE_INFORMER_ENABLED: BoolEnv.default(false),
    // Follow every Runner with one informer to report the ones the runtime killed, so
    // their runs fail with the runtime's reason. Needs list and watch on runners.
    KUBERNETES_RUNNER_KILL_INFORMER_ENABLED: BoolEnv.default(false),
    // The operator's 15 minute pod start deadline, after up to 5 minutes waiting
    // out a predecessor pod of the same name, plus a margin, so its failure
    // arrives first and carries the reason.
    KUBERNETES_RUNNER_RESTORE_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(21 * 60_000),
    // Below the platform's stall timeout for a dequeued run, so a slow but healthy
    // restore is not requeued.
    KUBERNETES_RUNNER_RESTORE_HEARTBEAT_INTERVAL_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(20_000),
    // Heartbeat a cold start's dequeued snapshot, at the restore heartbeat interval, until
    // its Runner runs or fails, so a Runner waiting for a node is not requeued as stalled.
    KUBERNETES_RUNNER_START_HEARTBEAT_ENABLED: BoolEnv.default(true),
    // The most a cold start is heartbeated for. Past the operator's pod start deadline, as
    // for restores, so its failure arrives first; and still bounded if it never comes.
    KUBERNETES_RUNNER_START_HEARTBEAT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(21 * 60_000),
    // At least the API server's default request timeout, within which a lost create can still commit.
    KUBERNETES_RUNNER_TOKEN_SECRET_SETTLE_MS: z.coerce.number().int().min(60_000).default(120_000),
    KUBERNETES_POD_TOKEN_SECRET_ENABLED: BoolEnv.default(false),
    KUBERNETES_NAMESPACE: z.string().default("default"),
    KUBERNETES_WORKER_NODETYPE_LABEL: NodeLabelValue.default("v4-worker"),
    KUBERNETES_IMAGE_PULL_SECRETS: z.string().optional(), // csv
    KUBERNETES_EPHEMERAL_STORAGE_SIZE_LIMIT: z.string().default("10Gi"),
    KUBERNETES_EPHEMERAL_STORAGE_SIZE_REQUEST: z.string().default("2Gi"),
    KUBERNETES_STRIP_IMAGE_DIGEST: BoolEnv.default(false),
    KUBERNETES_IMAGE_REGISTRY_REWRITE_FROM: z.string().optional(),
    KUBERNETES_IMAGE_REGISTRY_REWRITE_TO: z.string().optional(),
    KUBERNETES_RUN_POD_PRIORITY_CLASS_NAME: z.string().optional(),
    KUBERNETES_CPU_REQUEST_MIN_CORES: z.coerce.number().min(0).default(0),
    KUBERNETES_CPU_REQUEST_RATIO: z.coerce.number().min(0).max(1).default(0.75), // Ratio of CPU limit, so 0.75 = 75% of CPU limit
    KUBERNETES_MEMORY_REQUEST_MIN_GB: z.coerce.number().min(0).default(0),
    KUBERNETES_MEMORY_REQUEST_RATIO: z.coerce.number().min(0).max(1).default(1), // Ratio of memory limit, so 1 = 100% of memory limit

    // Per-preset overrides of the global KUBERNETES_CPU_REQUEST_RATIO
    KUBERNETES_CPU_REQUEST_RATIO_MICRO: z.coerce.number().min(0).max(1).optional(),
    KUBERNETES_CPU_REQUEST_RATIO_SMALL_1X: z.coerce.number().min(0).max(1).optional(),
    KUBERNETES_CPU_REQUEST_RATIO_SMALL_2X: z.coerce.number().min(0).max(1).optional(),
    KUBERNETES_CPU_REQUEST_RATIO_MEDIUM_1X: z.coerce.number().min(0).max(1).optional(),
    KUBERNETES_CPU_REQUEST_RATIO_MEDIUM_2X: z.coerce.number().min(0).max(1).optional(),
    KUBERNETES_CPU_REQUEST_RATIO_LARGE_1X: z.coerce.number().min(0).max(1).optional(),
    KUBERNETES_CPU_REQUEST_RATIO_LARGE_2X: z.coerce.number().min(0).max(1).optional(),

    // Per-preset overrides of the global KUBERNETES_MEMORY_REQUEST_RATIO
    KUBERNETES_MEMORY_REQUEST_RATIO_MICRO: z.coerce.number().min(0).max(1).optional(),
    KUBERNETES_MEMORY_REQUEST_RATIO_SMALL_1X: z.coerce.number().min(0).max(1).optional(),
    KUBERNETES_MEMORY_REQUEST_RATIO_SMALL_2X: z.coerce.number().min(0).max(1).optional(),
    KUBERNETES_MEMORY_REQUEST_RATIO_MEDIUM_1X: z.coerce.number().min(0).max(1).optional(),
    KUBERNETES_MEMORY_REQUEST_RATIO_MEDIUM_2X: z.coerce.number().min(0).max(1).optional(),
    KUBERNETES_MEMORY_REQUEST_RATIO_LARGE_1X: z.coerce.number().min(0).max(1).optional(),
    KUBERNETES_MEMORY_REQUEST_RATIO_LARGE_2X: z.coerce.number().min(0).max(1).optional(),

    KUBERNETES_MEMORY_OVERHEAD_GB: z.coerce.number().min(0).optional(), // Optional memory overhead to add to the limit in GB
    KUBERNETES_SCHEDULER_NAME: z.string().optional(), // Custom scheduler name for pods
    KUBERNETES_RUNNER_SECCOMP_PROFILE_PATH: z
      .string()
      .trim()
      .min(1)
      .default("profiles/block-io-uring.json"),
    KUBERNETES_RUNNER_SECCOMP_PROFILE_RUNTIMES: z
      .enum(["none", "node-24-plus", "all"])
      .default("node-24-plus"),
    KUBERNETES_RUNNER_SECURITY_CONTEXT: z.enum(["off", "baseline", "restricted"]).default("off"),
    KUBERNETES_RUNNER_RUN_AS_USER: z.coerce.number().int().min(1).default(1000),
    KUBERNETES_POD_RESERVED_SOURCE_PORTS: ReservedPorts,

    // Pod DNS config: override the cluster default ndots to `KUBERNETES_POD_DNS_NDOTS`.
    // Default k8s ndots is 5: any name with fewer than 5 dots (e.g. `api.example.com`, 2 dots) is first walked
    // through every entry in the cluster search list (`<ns>.svc.cluster.local`, `svc.cluster.local`, `cluster.local`)
    // before being tried as-is, turning one resolution into 4+ CoreDNS queries (×2 with A+AAAA).
    // Overriding the default can be useful to cut CoreDNS query amplification for external domains.
    // Note: before enabling, make sure no code path relies on search-list expansion for names with dots ≥ the value
    // set here, since those names will now hit their as-is form first and could resolve externally before falling back.
    KUBERNETES_POD_DNS_NDOTS_OVERRIDE_ENABLED: BoolEnv.default(false),
    KUBERNETES_POD_DNS_NDOTS: z.coerce.number().int().min(1).max(15).default(2),
    // Large machine affinity settings - large-* presets prefer a dedicated pool
    KUBERNETES_LARGE_MACHINE_AFFINITY_ENABLED: BoolEnv.default(false),
    KUBERNETES_LARGE_MACHINE_AFFINITY_POOL_LABEL_KEY: z
      .string()
      .trim()
      .min(1)
      .default("node.cluster.x-k8s.io/machinepool"),
    KUBERNETES_LARGE_MACHINE_AFFINITY_POOL_LABEL_VALUE: z
      .string()
      .trim()
      .min(1)
      .default("large-machines"),
    KUBERNETES_LARGE_MACHINE_AFFINITY_WEIGHT: z.coerce.number().int().min(1).max(100).default(100),

    // Project affinity settings - pods from the same project prefer the same node
    KUBERNETES_PROJECT_AFFINITY_ENABLED: BoolEnv.default(false),
    KUBERNETES_PROJECT_AFFINITY_WEIGHT: z.coerce.number().int().min(1).max(100).default(50),
    KUBERNETES_PROJECT_AFFINITY_TOPOLOGY_KEY: z
      .string()
      .trim()
      .min(1)
      .default("kubernetes.io/hostname"),

    // Schedule affinity settings - runs from schedule trees prefer a dedicated pool
    KUBERNETES_SCHEDULED_RUN_AFFINITY_ENABLED: BoolEnv.default(false),
    KUBERNETES_SCHEDULED_RUN_AFFINITY_POOL_LABEL_KEY: z
      .string()
      .trim()
      .min(1)
      .default("node.cluster.x-k8s.io/machinepool"),
    KUBERNETES_SCHEDULED_RUN_AFFINITY_POOL_LABEL_VALUE: z
      .string()
      .trim()
      .min(1)
      .default("scheduled-runs"),
    KUBERNETES_SCHEDULED_RUN_AFFINITY_WEIGHT: z.coerce.number().int().min(1).max(100).default(80),
    KUBERNETES_SCHEDULED_RUN_ANTI_AFFINITY_WEIGHT: z.coerce
      .number()
      .int()
      .min(1)
      .max(100)
      .default(20),

    KUBERNETES_RUNNER_TOLERATIONS: Tolerations.optional(), // every run pod
    KUBERNETES_SCHEDULED_RUN_TOLERATIONS: Tolerations.optional(), // schedule-tree runs only

    // Per-org placement overrides, JSON keyed by the internal org id
    // (the `org` label on run pods):
    // {"<orgId>": {"nodeSelector": {"<key>": "<value>"}, "tolerations": "<csv or array>"}}
    KUBERNETES_ORG_PLACEMENT_OVERRIDES: OrgPlacementOverrides,

    // Placement tags settings
    PLACEMENT_TAGS_ENABLED: BoolEnv.default(false),
    PLACEMENT_TAGS_PREFIX: z.string().default("node.cluster.x-k8s.io"),

    // Metrics
    METRICS_ENABLED: BoolEnv.default(true),
    METRICS_COLLECT_DEFAULTS: BoolEnv.default(true),
    METRICS_HOST: z.string().default("127.0.0.1"),
    METRICS_PORT: z.coerce.number().int().default(9090),

    // Pod cleaner
    POD_CLEANER_ENABLED: BoolEnv.default(true),
    POD_CLEANER_INTERVAL_MS: z.coerce.number().int().default(10000),
    POD_CLEANER_BATCH_SIZE: z.coerce.number().int().default(500),

    // Failed pod handler
    FAILED_POD_HANDLER_ENABLED: BoolEnv.default(true),
    // Report a run whose runner the runtime killed, so it fails as out of memory only
    // when the runtime says so. Without it the run waits out the heartbeat timeout.
    RUNNER_KILL_REPORTS_ENABLED: BoolEnv.default(true),
    // Where the workload server records the run each warm-started or restored runner executes, and
    // the kill reporter reads it, so that runner's kill fails its current run. Unset: neither.
    RUNNER_RUNS_REDIS_HOST: z.string().optional(),
    RUNNER_RUNS_REDIS_PORT: z.coerce.number().int().optional(),
    RUNNER_RUNS_REDIS_USERNAME: z.string().optional(),
    RUNNER_RUNS_REDIS_PASSWORD: z.string().optional(),
    RUNNER_RUNS_REDIS_TLS_DISABLED: BoolEnv.default(false),
    // Release a run whose container, pod or Runner could not be created, so it is requeued at once
    // instead of waiting out the pending execution timeout.
    RELEASE_UNSTARTED_RUNS_ENABLED: BoolEnv.default(false),
    // Release a run whose pod failed before the run started, likewise. Independent of the flag above.
    RELEASE_FAILED_POD_RUNS_ENABLED: BoolEnv.default(false),
    // Different runs released within a minute, by either flag, past which every release waits out
    // the timeout until a slot frees. 0 withholds every release; blank means the default.
    RUN_RELEASES_PER_MINUTE: z.preprocess(
      (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
      z.coerce.number().int().min(0).default(5)
    ),
    FAILED_POD_HANDLER_RECONNECT_INTERVAL_MS: z.coerce.number().int().default(1000),
    FAILED_POD_HANDLER_WATCH_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(300),

    // Debug
    DEBUG: BoolEnv.default(false),
    SEND_RUN_DEBUG_LOGS: BoolEnv.default(false),

    // Wide-event observability - off by default. Emits one flat-keyed JSON
    // line per natural unit of work (dequeue iteration, HTTP request, socket
    // lifecycle). High-QPS hotpath, so the kill switch must be honoured.
    TRIGGER_WIDE_EVENTS_ENABLED: BoolEnv.default(false),
    // When true, also emit wide events for high-frequency HTTP routes
    // (heartbeat, snapshots-since, logs/debug). Off in prod to keep event
    // volume manageable; on in test environments for full-fidelity debugging.
    TRIGGER_WIDE_EVENTS_NOISY_ROUTES: BoolEnv.default(false),
  })
  .superRefine((data, ctx) => {
    if (data.SECRET_PROXY_INTERCEPTOR_SOCKET && !data.SECRET_PROXY_UNSAFE_LAB_ENABLED) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Automatic secret proxy binding requires SECRET_PROXY_UNSAFE_LAB_ENABLED=true: exclusive control-socket ownership",
        path: ["SECRET_PROXY_UNSAFE_LAB_ENABLED"],
      });
    }
    if (
      data.SECRET_PROXY_INTERCEPTOR_SOCKET &&
      (!data.KUBERNETES_RUN_CRD_ENABLED ||
        !data.KUBERNETES_FORCE_ENABLED ||
        data.KUBERNETES_RUNNER_RUNTIME !== "microvm" ||
        data.WORKLOAD_TOKEN_ENFORCEMENT !== "enforce")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Secret proxy requires forced Kubernetes, run-crd microvm and workload token enforcement",
        path: ["SECRET_PROXY_INTERCEPTOR_SOCKET"],
      });
    }
    if (data.TRIGGER_WORKER_QUEUE_SUBSCRIPTIONS) {
      if (data.TRIGGER_WORKER_QUEUE_CLASS !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "TRIGGER_WORKER_QUEUE_CLASS and TRIGGER_WORKER_QUEUE_SUBSCRIPTIONS are mutually exclusive",
          path: ["TRIGGER_WORKER_QUEUE_SUBSCRIPTIONS"],
        });
      }

      const nativeMicrovm =
        data.KUBERNETES_FORCE_ENABLED &&
        data.KUBERNETES_RUN_CRD_ENABLED &&
        data.KUBERNETES_RUNNER_RUNTIME === "microvm";
      const compatibility = nativeMicrovm ? "compute" : "container";

      for (const [index, subscription] of data.TRIGGER_WORKER_QUEUE_SUBSCRIPTIONS.entries()) {
        if (subscription.compat !== "any" && subscription.compat !== compatibility) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Subscription compatibility must be any or ${compatibility} for this backend`,
            path: ["TRIGGER_WORKER_QUEUE_SUBSCRIPTIONS", index, "compat"],
          });
        } else if (
          subscription.phase === "restore" &&
          compatibility === "container" &&
          !data.TRIGGER_CHECKPOINT_URL
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Restore subscriptions require TRIGGER_CHECKPOINT_URL",
            path: ["TRIGGER_WORKER_QUEUE_SUBSCRIPTIONS", index],
          });
        }
      }
    }

    if (
      data.TRIGGER_DEQUEUE_BACKPRESSURE_POD_COUNT_ENABLED &&
      data.TRIGGER_DEQUEUE_BACKPRESSURE_POD_COUNT_RELEASE >=
        data.TRIGGER_DEQUEUE_BACKPRESSURE_POD_COUNT_ENGAGE
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "TRIGGER_DEQUEUE_BACKPRESSURE_POD_COUNT_RELEASE must be less than TRIGGER_DEQUEUE_BACKPRESSURE_POD_COUNT_ENGAGE",
        path: ["TRIGGER_DEQUEUE_BACKPRESSURE_POD_COUNT_RELEASE"],
      });
    }
    if (data.KUBERNETES_LARGE_MACHINE_AFFINITY_ENABLED && data.KUBERNETES_ORG_PLACEMENT_OVERRIDES) {
      // Non-large presets carry a hard NotIn on the large-machine pool, so an org
      // pinned to that pool could never schedule its non-large runs.
      for (const [orgId, override] of Object.entries(data.KUBERNETES_ORG_PLACEMENT_OVERRIDES)) {
        const pinnedPool =
          override.nodeSelector?.[data.KUBERNETES_LARGE_MACHINE_AFFINITY_POOL_LABEL_KEY];

        if (pinnedPool === data.KUBERNETES_LARGE_MACHINE_AFFINITY_POOL_LABEL_VALUE) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Org "${orgId}" pins run pods to the large-machine pool, but non-large presets are required to stay off it, so those runs would never schedule. Use a different pool or disable KUBERNETES_LARGE_MACHINE_AFFINITY_ENABLED.`,
            path: ["KUBERNETES_ORG_PLACEMENT_OVERRIDES"],
          });
        }
      }
    }
    const publicKeyEntries = safePublicKeyEntries(data.WORKLOAD_TOKEN_PUBLIC_KEYS);
    const hasCurrentPublicKey = publicKeyEntries.some((entry) => !entry.runCutoff);
    const hasCurrentSecretEntry = safeSecretEntries(data.WORKLOAD_TOKEN_SECRETS).some(
      (entry) => !entry.runCutoff
    );
    if (
      data.WORKLOAD_TOKEN_ENFORCEMENT !== "disabled" &&
      data.TRIGGER_WORKLOAD_API_ENABLED &&
      !data.WORKLOAD_TOKEN_SECRET &&
      !hasCurrentPublicKey &&
      !hasCurrentSecretEntry
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "WORKLOAD_TOKEN_SECRET, a WORKLOAD_TOKEN_SECRETS entry without a cutoff, or a WORKLOAD_TOKEN_PUBLIC_KEYS entry without runCutoff is required to verify tokens when TRIGGER_WORKLOAD_API_ENABLED is true and WORKLOAD_TOKEN_ENFORCEMENT is not disabled",
        path: ["WORKLOAD_TOKEN_SECRET"],
      });
    }
    if (
      data.WORKLOAD_TOKEN_ENFORCEMENT !== "disabled" &&
      data.TRIGGER_DEQUEUE_ENABLED &&
      !data.WORKLOAD_TOKEN_SIGNING_KEY &&
      !data.WORKLOAD_TOKEN_SECRET
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "WORKLOAD_TOKEN_SIGNING_KEY or WORKLOAD_TOKEN_SECRET is required to mint tokens when TRIGGER_DEQUEUE_ENABLED is true and WORKLOAD_TOKEN_ENFORCEMENT is not disabled",
        path: ["WORKLOAD_TOKEN_SIGNING_KEY"],
      });
    }
    if (data.WORKLOAD_TOKEN_PREVIOUS_RUN_CUTOFF && !data.WORKLOAD_TOKEN_SECRET_PREVIOUS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "WORKLOAD_TOKEN_PREVIOUS_RUN_CUTOFF is set but WORKLOAD_TOKEN_SECRET_PREVIOUS is not, so the cutoff would never apply",
        path: ["WORKLOAD_TOKEN_PREVIOUS_RUN_CUTOFF"],
      });
    }
    if (
      data.WORKLOAD_TOKEN_SIGNING_KEY &&
      !isEd25519PrivateKeyPem(data.WORKLOAD_TOKEN_SIGNING_KEY)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "WORKLOAD_TOKEN_SIGNING_KEY must be an Ed25519 private key in PKCS8 PEM format",
        path: ["WORKLOAD_TOKEN_SIGNING_KEY"],
      });
    }
    if (
      data.WORKLOAD_TOKEN_PUBLIC_KEYS?.trim() &&
      !areEd25519PublicKeys(data.WORKLOAD_TOKEN_PUBLIC_KEYS)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "WORKLOAD_TOKEN_PUBLIC_KEYS must be a JSON array of { publicKey: Ed25519 SPKI PEM, runCutoff?: ISO datetime } entries",
        path: ["WORKLOAD_TOKEN_PUBLIC_KEYS"],
      });
    }
    const secretsError = data.WORKLOAD_TOKEN_SECRETS?.trim()
      ? workloadTokenSecretsError(data.WORKLOAD_TOKEN_SECRETS)
      : undefined;
    if (secretsError) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: secretsError,
        path: ["WORKLOAD_TOKEN_SECRETS"],
      });
    }
    if (data.DELETE_CHECKPOINTS_ON_COMPLETION && data.WORKLOAD_TOKEN_ENFORCEMENT === "disabled") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "DELETE_CHECKPOINTS_ON_COMPLETION needs WORKLOAD_TOKEN_ENFORCEMENT set to log or enforce: the tenancy it deletes by comes from the deployment token, so with tokens disabled it would silently reclaim nothing",
        path: ["DELETE_CHECKPOINTS_ON_COMPLETION"],
      });
    }
    if (data.DELETE_SNAPSHOTS_ON_COMPLETION && data.WORKLOAD_TOKEN_ENFORCEMENT === "disabled") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "DELETE_SNAPSHOTS_ON_COMPLETION needs WORKLOAD_TOKEN_ENFORCEMENT set to log or enforce: the tenancy it deletes by comes from the deployment token",
        path: ["DELETE_SNAPSHOTS_ON_COMPLETION"],
      });
    }
    if (data.DELETE_SNAPSHOTS_ON_COMPLETION && !data.TRIGGER_SNAPSHOT_DELETE_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "DELETE_SNAPSHOTS_ON_COMPLETION needs TRIGGER_SNAPSHOT_DELETE_URL",
        path: ["DELETE_SNAPSHOTS_ON_COMPLETION"],
      });
    }
    if (data.GUEST_SNAPSHOT_CLEANER_ENABLED) {
      for (const key of [
        "GUEST_SNAPSHOT_CLEANER_NODE_PROXY_URL",
        "GUEST_SNAPSHOT_CLEANER_TOKEN_PATH",
      ] as const) {
        if (!data[key]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `${key} is required when GUEST_SNAPSHOT_CLEANER_ENABLED is true`,
            path: [key],
          });
        }
      }
    }
    if (
      data.TRIGGER_DEQUEUE_BACKPRESSURE_ENABLED &&
      !data.TRIGGER_DEQUEUE_BACKPRESSURE_REDIS_HOST
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "TRIGGER_DEQUEUE_BACKPRESSURE_REDIS_HOST is required when TRIGGER_DEQUEUE_BACKPRESSURE_ENABLED is true",
        path: ["TRIGGER_DEQUEUE_BACKPRESSURE_REDIS_HOST"],
      });
    }
  })
  .transform((data) => ({
    ...data,
    TRIGGER_WORKER_QUEUE_CLASS:
      data.TRIGGER_WORKER_QUEUE_CLASS ??
      (data.TRIGGER_WORKER_QUEUE_SUBSCRIPTIONS === undefined ? "default" : undefined),
  }));

export const env = Env.parse(stdEnv);
