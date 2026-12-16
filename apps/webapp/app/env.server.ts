import { createPrivateKey } from "node:crypto";
import { z } from "zod";
import { resolveEncryptionKeyring, parseEncryptionKeyring } from "./utils/encryptionKeyring.server";
import { MachinePresetName } from "@trigger.dev/core/v3";
import {
  parseNaturalLanguageDurationInMs,
  webhookDeliveryRetentionClass,
} from "@trigger.dev/core/v3/isomorphic";
import { BoolEnv } from "./utils/boolEnv";
import { OidcIssuerSchema } from "./utils/oidcIssuer";
import { isValidDatabaseUrl } from "./utils/db";
import { parseDeployBaseImages } from "~/v3/deployBaseImages.server";
import { parseRunOpsShards, validateShardListAgainstNewUrl } from "~/v3/runOpsShards.server";
import { parseWorkerActionTokenConfig } from "~/v3/services/worker/workerActionTokenVerifier.server";
import { isValidRegex } from "./utils/regex";
import { isValidCronExpression } from "./utils/cron";
import { DEFAULT_EVENT_RETENTION_DAYS } from "~/v3/eventRepository/eventRetention";
import { isValidDuration } from "./services/realtime/duration.server";
import { WorkerQueueSubscriptionPolicyEnv } from "./runEngine/concerns/workerQueueSubscriptions.server";
import { applyBufferRolePreset } from "./v3/buffer/bufferRolePreset";

const isEd25519PrivateKey = (value: string) => {
  try {
    const key = createPrivateKey({
      key: Buffer.from(value, "base64"),
      format: "der",
      type: "pkcs8",
    });
    return key.asymmetricKeyType === "ed25519";
  } catch {
    return false;
  }
};

applyBufferRolePreset(process.env);

// `z.string()` constrained to a `parseDuration`-parseable string (e.g.
// `7d`, `1h`). Validated at boot so a typo'd duration fails fast.
function durationString() {
  return z.string().refine(isValidDuration, "must be a duration like 7d, 30d, 365d, 1h, 1y");
}

const parseDeployBaseImagesEnv = (
  value: string | undefined,
  envVarName: string,
  ctx: z.RefinementCtx
) => {
  const { images, errors } = parseDeployBaseImages(value, envVarName);
  for (const message of errors) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  }
  return errors.length > 0 ? z.NEVER : images;
};

// Parses a CSV of day counts from 1 to 3650 (e.g. "30,90,365") into a non-empty, ascending, de-duplicated array.
const parseExpiryDaysCsv = (raw: string, ctx: z.RefinementCtx): number[] => {
  const values = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const numbers = values.map(Number);
  if (numbers.length === 0 || numbers.some((n) => !Number.isInteger(n) || n <= 0 || n > 3650)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "must be a comma-separated list of whole numbers from 1 to 3650",
    });
    return z.NEVER;
  }
  return [...new Set(numbers)].sort((a, b) => a - b);
};

// Parses a CSV of machine preset names (e.g. "small-1x,small-2x") into a
// non-empty array of MachinePresetName.
const parseMachinePresetCsv = (raw: string, ctx: z.RefinementCtx): MachinePresetName[] => {
  const names = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "must list at least one machine preset",
    });
    return z.NEVER;
  }
  const out: MachinePresetName[] = [];
  for (const name of names) {
    const parsed = MachinePresetName.safeParse(name);
    if (!parsed.success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `unknown machine preset: "${name}"`,
      });
      return z.NEVER;
    }
    out.push(parsed.data);
  }
  return out;
};

const GithubAppEnvSchema = z.preprocess(
  (val) => {
    const obj = val as any;
    if (!obj || !obj.GITHUB_APP_ENABLED) {
      return { ...obj, GITHUB_APP_ENABLED: "0" };
    }
    return obj;
  },
  z
    .discriminatedUnion("GITHUB_APP_ENABLED", [
      z.object({
        GITHUB_APP_ENABLED: z.literal("1"),
        GITHUB_APP_ID: z.string(),
        GITHUB_APP_PRIVATE_KEY: z.string().transform((key) => key.replace(/\\n/g, "\n")),
        GITHUB_APP_WEBHOOK_SECRET: z.string(),
        GITHUB_APP_SLUG: z.string(),
        GITHUB_APP_CLIENT_ID: z.string().min(1).optional(),
        GITHUB_APP_CLIENT_SECRET: z.string().min(1).optional(),
      }),
      z.object({
        GITHUB_APP_ENABLED: z.literal("0"),
      }),
    ])
    .superRefine((value, ctx) => {
      if (
        value.GITHUB_APP_ENABLED === "1" &&
        Boolean(value.GITHUB_APP_CLIENT_ID) !== Boolean(value.GITHUB_APP_CLIENT_SECRET)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "GITHUB_APP_CLIENT_ID and GITHUB_APP_CLIENT_SECRET must be configured together",
        });
      }
    })
);

// eventually we can make all S2 env vars required once the S2 OSS version is out
const S2EnvSchema = z.preprocess(
  (val) => {
    const obj = val as any;
    if (!obj || !obj.S2_ENABLED) {
      return { ...obj, S2_ENABLED: "0" };
    }
    return obj;
  },
  z
    .discriminatedUnion("S2_ENABLED", [
      z.object({
        S2_ENABLED: z.literal("1"),
        S2_ACCESS_TOKEN: z.string(),
        S2_DEPLOYMENT_LOGS_BASIN_NAME: z.string(),
        S2_DEPLOYMENT_STREAMS_LOCAL: z.string().default("0"),
        // A self-hosted S2 (e.g. s2-lite), instead of s2.dev. The public endpoint is the one
        // browsers read build logs from, when it differs from the server's.
        S2_DEPLOYMENT_LOGS_ENDPOINT: z.string().url().optional(),
        S2_DEPLOYMENT_LOGS_PUBLIC_ENDPOINT: z.string().url().optional(),
        // s2-lite has no access tokens: read the logs without a scoped token.
        S2_DEPLOYMENT_LOGS_SKIP_ACCESS_TOKENS: z.enum(["0", "1"]).default("0"),
        S2_DEPLOYMENT_LOGS_TOKEN_VALIDITY_MS: z.coerce
          .number()
          .int()
          .min(60 * 1000)
          .default(60 * 60 * 1000),
        S2_DEPLOYMENT_LOGS_TOKEN_CACHE_TTL_MS: z.coerce
          .number()
          .int()
          .min(1000)
          .default(30 * 60 * 1000),
      }),
      z.object({
        S2_ENABLED: z.literal("0"),
      }),
    ])
    .refine(
      (val) =>
        val.S2_ENABLED !== "1" ||
        val.S2_DEPLOYMENT_LOGS_TOKEN_CACHE_TTL_MS * 2 <= val.S2_DEPLOYMENT_LOGS_TOKEN_VALIDITY_MS,
      {
        path: ["S2_DEPLOYMENT_LOGS_TOKEN_CACHE_TTL_MS"],
        message: "must be at most half of S2_DEPLOYMENT_LOGS_TOKEN_VALIDITY_MS",
      }
    )
);

// Previously published secret values must never be accepted, including when
// an existing deployment or external secret manager still supplies one.
const INSECURE_SECRET_VALUES = [
  "managed-secret",
  "2818143646516f6fffd707b36f334bbb",
  "44da78b7bbb0dfe709cf38931d25dcdd",
  "f686147ab967943ebbe9ed3b496e465a",
  "447c29678f9eaf289e9c4b70d3dd8a7f",
];

// Escape hatch for deployments that can't rotate a published default yet (e.g.
// ENCRYPTION_KEY protects existing data). Read raw: a refine can't see the
// sibling parsed flag.
const allowInsecureDefaultSecrets = ["true", "1"].includes(
  (process.env.ALLOW_INSECURE_DEFAULT_SECRETS ?? "").toLowerCase().trim()
);

const isNotInsecureSecret = (value: string) =>
  allowInsecureDefaultSecrets || !INSECURE_SECRET_VALUES.includes(value);

const INSECURE_SECRET_MESSAGE =
  "must not be a known-insecure published default; set a strong, unique value. If you cannot rotate it yet (e.g. it protects existing encrypted data or active sessions), set ALLOW_INSECURE_DEFAULT_SECRETS=1 to boot while you migrate.";

/** Optional int env var; blank/whitespace normalises to undefined (z.coerce turns "" into 0). */
const OptionalIntEnv = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.coerce.number().int().optional()
);

/** Optional boolean env var; blank/whitespace/unset normalises to undefined (so it falls back). */
const OptionalBoolEnv = z.preprocess((v) => {
  if (typeof v !== "string" || v.trim() === "") return undefined;
  return ["true", "1"].includes(v.toLowerCase().trim());
}, z.boolean().optional());

/** Boolean env var with a default where blank/whitespace falls back to the default instead of parsing as false. */
const BoolEnvWithDefault = (defaultValue: boolean) =>
  z.preprocess((v) => {
    if (typeof v !== "string" || v.trim() === "") return undefined;
    return ["true", "1"].includes(v.toLowerCase().trim());
  }, z.boolean().default(defaultValue));

/** Int env var with a default where a blank/whitespace value falls back to the default instead of coercing to 0. */
const IntEnvWithDefault = (defaultValue: number) =>
  z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().int().default(defaultValue)
  );

/**
 * Optional int env var for a limit that can be switched off. Blank, whitespace and `0` all mean
 * "no limit" and normalise to undefined; anything else that is set must be greater than zero.
 */
const OptionalLimitEnv = z.preprocess((v) => {
  if (typeof v === "string" && (v.trim() === "" || Number(v.trim()) === 0)) {
    return undefined;
  }

  return v === 0 ? undefined : v;
}, z.coerce.number().int().positive().optional());

const EnvironmentSchema = z
  .object({
    NODE_ENV: z.union([z.literal("development"), z.literal("production"), z.literal("test")]),
    DATABASE_URL: z
      .string()
      .refine(
        isValidDatabaseUrl,
        "DATABASE_URL is invalid, for details please check the additional output above this message."
      ),
    DATABASE_CONNECTION_LIMIT: z.coerce.number().int().default(10),
    DATABASE_POOL_TIMEOUT: z.coerce.number().int().default(60),
    DATABASE_CONNECTION_TIMEOUT: z.coerce.number().int().default(20),
    DATABASE_WRITER_POOL_TIMEOUT: OptionalIntEnv,
    DATABASE_WRITER_CONNECTION_TIMEOUT: OptionalIntEnv,
    DATABASE_READ_REPLICA_POOL_TIMEOUT: OptionalIntEnv,
    DATABASE_READ_REPLICA_CONNECTION_TIMEOUT: OptionalIntEnv,
    // Max age of a pooled connection, in seconds. Unset or 0 leaves it uncapped.
    DATABASE_MAX_CONNECTION_LIFETIME: OptionalLimitEnv,
    DATABASE_TRANSACTION_MAX_WAIT_MS: IntEnvWithDefault(10000),
    DATABASE_TRANSACTION_START_RETRY_ENABLED: BoolEnvWithDefault(true),
    DATABASE_TRANSACTION_START_RETRY_MAX_ATTEMPTS: IntEnvWithDefault(3),
    DATABASE_TRANSACTION_START_RETRY_BACKOFF_MIN_MS: IntEnvWithDefault(50),
    DATABASE_TRANSACTION_START_RETRY_BACKOFF_MAX_MS: IntEnvWithDefault(250),
    DATABASE_TRANSACTION_START_RETRY_BUDGET_PER_SEC: IntEnvWithDefault(50),
    DATABASE_TRANSACTION_START_RETRY_BUDGET_BURST: IntEnvWithDefault(100),
    RUN_OPS_DATABASE_TRANSACTION_MAX_WAIT_MS: OptionalIntEnv,
    RUN_OPS_DATABASE_TRANSACTION_START_RETRY_ENABLED: OptionalBoolEnv,
    RUN_OPS_DATABASE_TRANSACTION_START_RETRY_MAX_ATTEMPTS: OptionalIntEnv,
    RUN_OPS_DATABASE_TRANSACTION_START_RETRY_BACKOFF_MIN_MS: OptionalIntEnv,
    RUN_OPS_DATABASE_TRANSACTION_START_RETRY_BACKOFF_MAX_MS: OptionalIntEnv,
    RUN_OPS_DATABASE_TRANSACTION_START_RETRY_BUDGET_PER_SEC: OptionalIntEnv,
    RUN_OPS_DATABASE_TRANSACTION_START_RETRY_BUDGET_BURST: OptionalIntEnv,
    RUN_OPS_LEGACY_DATABASE_TRANSACTION_MAX_WAIT_MS: OptionalIntEnv,
    RUN_OPS_LEGACY_DATABASE_TRANSACTION_START_RETRY_ENABLED: OptionalBoolEnv,
    RUN_OPS_LEGACY_DATABASE_TRANSACTION_START_RETRY_MAX_ATTEMPTS: OptionalIntEnv,
    RUN_OPS_LEGACY_DATABASE_TRANSACTION_START_RETRY_BACKOFF_MIN_MS: OptionalIntEnv,
    RUN_OPS_LEGACY_DATABASE_TRANSACTION_START_RETRY_BACKOFF_MAX_MS: OptionalIntEnv,
    RUN_OPS_LEGACY_DATABASE_TRANSACTION_START_RETRY_BUDGET_PER_SEC: OptionalIntEnv,
    RUN_OPS_LEGACY_DATABASE_TRANSACTION_START_RETRY_BUDGET_BURST: OptionalIntEnv,
    // Dashboard-agent conversation store. Cloud points this at a dedicated
    // database; when unset it falls back to DATABASE_URL (OSS), where
    // the tables live in the isolated `trigger_dashboard_agent` schema.
    DASHBOARD_AGENT_DATABASE_URL: z.string().optional(),
    // The secret key (tr_*) for the runtime environment the dashboard-agent task
    // is deployed to. The chat session is created in that environment via the
    // standard chat.agent SDK flow. When unset, the live agent is disabled — the
    // conversation store / History still work, no chat can start.
    DASHBOARD_AGENT_SECRET_KEY: z.string().optional(),
    DASHBOARD_AGENT_BASE_URL: z.string().optional(),
    // Pins agent sessions to a specific deployed version (paired with
    // --skip-promotion deploys); unset => the project env's current version.
    DASHBOARD_AGENT_VERSION: z.string().optional(),
    // How long an agent turn's run may sit undequeued before it expires,
    // so a superseded/never-picked-up run doesn't wait indefinitely.
    DASHBOARD_AGENT_RUN_TTL: z
      .string()
      .refine(
        (v) => parseNaturalLanguageDurationInMs(v) !== undefined,
        "must be a duration like 2m, 90s, 1h30m"
      )
      .default("2m"),
    // Global default for the `hasDashboardAgentAccess` flag. "0" (off) ships the
    // agent dark; flip to "1" to enable it for everyone at GA. Per-org overrides
    // (org featureFlags) win regardless.
    DASHBOARD_AGENT_ENABLED: z.string().default("0"),
    ALERTS_ENABLED: z.string().default("false"),
    // Gates the create-org management API endpoint (default off).
    ORG_CREATION_API_ENABLED: z.string().default("0"),
    // "1" issues new API keys, PATs and OATs in the checksummed v2 format (default off).
    API_KEY_FORMAT_V2: z.string().default("0"),
    // "1" gives admins/impersonators an everywhere-preview (default off),
    // separate from the per-org rollout flag above.
    DASHBOARD_AGENT_ADMIN_PREVIEW: z.string().default("0"),
    // Free for now (TRI-12863): "0" (default) leaves the message quota unenforced,
    // unrecorded and hidden. The quota code stays in place behind this switch.
    DASHBOARD_AGENT_QUOTA_ENABLED: z.string().default("0"),
    // Anthropic key for the dashboard agent's Head Start route only (the warm
    // first-turn step-1 LLM call runs in this process). The agent run itself
    // uses its own key on the Trigger side. When unset, Head Start is disabled
    // and the first turn falls back to the normal cold-start path.
    ANTHROPIC_API_KEY: z.string().optional(),
    // The model the dashboard agent's head-start step runs on (canonical `claude-…`
    // id, default in the agent package). The internal seam reads process.env
    // directly; this entry documents it webapp-side. The agent run reads its own
    // DASHBOARD_AGENT_*_MODEL vars from the agent project's environment.
    DASHBOARD_AGENT_MODEL: z.string().optional(),
    // Effort for the dashboard agent's main turns and head-start step (low, medium,
    // high, xhigh, max; default per model in the agent package). Read from process.env
    // by the internal seam; set it in the agent project's environment too, or the
    // head-start step and the run disagree and the prefix cache misses.
    DASHBOARD_AGENT_EFFORT: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.enum(["low", "medium", "high", "xhigh", "max"]).optional()
    ),
    // Selects the dashboard agent's LLM provider (default anthropic). The internal
    // seam reads process.env directly; this entry validates the value webapp-side.
    DASHBOARD_AGENT_MODEL_PROVIDER: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.enum(["anthropic", "bedrock"]).default("anthropic")
    ),
    // AWS credentials for the dashboard agent's Bedrock provider (only used when
    // DASHBOARD_AGENT_MODEL_PROVIDER=bedrock; default path stays Anthropic). The
    // provider resolves credentials itself, so only the region is read here.
    AWS_REGION: z.string().optional(),
    AWS_DEFAULT_REGION: z.string().optional(),
    AWS_ACCESS_KEY_ID: z.string().optional(),
    AWS_SECRET_ACCESS_KEY: z.string().optional(),
    AWS_SESSION_TOKEN: z.string().optional(),
    AI_GATEWAY_ENABLED: BoolEnv.default(false),
    AI_GATEWAY_BEDROCK_REGION: z.string().default("us-east-1"),
    AI_GATEWAY_BEDROCK_ROLE_ARN: z.string().optional(),
    AI_GATEWAY_RATE_LIMIT_REFILL_INTERVAL: z.string().default("10s"),
    AI_GATEWAY_RATE_LIMIT_REFILL_RATE: z.coerce.number().int().default(20),
    AI_GATEWAY_RATE_LIMIT_MAX: z.coerce.number().int().default(60),
    AI_GATEWAY_RATE_LIMIT_REJECTION_LOGS_ENABLED: z.string().default("1"),
    AWS_BEARER_TOKEN_BEDROCK: z.string().optional(),
    // Dedicated, non-global credentials for the dashboard agent's Bedrock calls (a
    // Bedrock-invoke-only IAM user). Kept separate from AWS_ACCESS_KEY_ID/etc so
    // injecting them can't hijack the default credential chain the ECR/STS deploy
    // clients rely on.
    DASHBOARD_AGENT_AWS_ACCESS_KEY_ID: z.string().optional(),
    DASHBOARD_AGENT_AWS_SECRET_ACCESS_KEY: z.string().optional(),
    DASHBOARD_AGENT_AWS_REGION: z.string().optional(),
    DIRECT_URL: z
      .string()
      .refine(
        isValidDatabaseUrl,
        "DIRECT_URL is invalid, for details please check the additional output above this message."
      ),
    DATABASE_READ_REPLICA_URL: z.string().optional(),
    // --- Run-ops DB split — Cloud-only scaling concern; OFF by default. ---
    // Explicit positive opt-in. Split behavior is unreachable unless this is true
    // AND the distinct-DB sentinel confirms the two URLs are physically distinct DBs.
    RUN_OPS_SPLIT_ENABLED: BoolEnv.default(false),
    RUN_OPS_WORKER_VERSION_FRESH_READ_ENABLED: BoolEnv.default(true),
    // Canonical connection URL for the dedicated NEW run-ops DB — drives the runtime pool, the split
    // decision, replication, and migrations. Optional so single-DB installs never set it.
    RUN_OPS_DATABASE_URL: z
      .string()
      .refine(isValidDatabaseUrl, "RUN_OPS_DATABASE_URL is invalid")
      .optional(),
    // The LEGACY run-ops DB. Now a CONNECTED DSN (Track 2): when split is on and this is set it builds
    // an INDEPENDENT legacy Prisma client, no longer an alias of the control-plane client (nor merely
    // the sentinel's probe target). Unset -> legacy reuses the control-plane client / DATABASE_URL, so
    // single-DB and self-host installs boot byte-identical.
    RUN_OPS_LEGACY_DATABASE_URL: z
      .string()
      .refine(isValidDatabaseUrl, "RUN_OPS_LEGACY_DATABASE_URL is invalid")
      .optional(),
    // The NEW dedicated run-ops DB read replica. Optional; self-host never sets it.
    // Refined (unlike the unrefined control-plane DATABASE_READ_REPLICA_URL) so a malformed run-ops
    // replica URL fails boot loudly rather than silently degrading — do not align it down to the CP shape.
    RUN_OPS_DATABASE_READ_REPLICA_URL: z
      .string()
      .refine(isValidDatabaseUrl, "RUN_OPS_DATABASE_READ_REPLICA_URL is invalid")
      .optional(),
    // The LEGACY run-ops DB read replica (Track 2). Unset -> the legacy replica handle falls back to the
    // legacy WRITER (as $replica does with no CP replica). Set in production so legacy reads hit the reader.
    RUN_OPS_LEGACY_DATABASE_READ_REPLICA_URL: z
      .string()
      .refine(isValidDatabaseUrl, "RUN_OPS_LEGACY_DATABASE_READ_REPLICA_URL is invalid")
      .optional(),
    // Optional cap for the unpooled new run-ops read replica. Unset falls back to DATABASE_CONNECTION_LIMIT.
    RUN_OPS_DATABASE_READ_REPLICA_CONNECTION_LIMIT: OptionalIntEnv,
    RUN_OPS_DATABASE_WRITER_POOL_TIMEOUT: OptionalIntEnv,
    RUN_OPS_DATABASE_WRITER_CONNECTION_TIMEOUT: OptionalIntEnv,
    RUN_OPS_DATABASE_READ_REPLICA_POOL_TIMEOUT: OptionalIntEnv,
    RUN_OPS_DATABASE_READ_REPLICA_CONNECTION_TIMEOUT: OptionalIntEnv,
    RUN_OPS_LEGACY_DATABASE_WRITER_POOL_TIMEOUT: OptionalIntEnv,
    RUN_OPS_LEGACY_DATABASE_WRITER_CONNECTION_TIMEOUT: OptionalIntEnv,
    RUN_OPS_LEGACY_DATABASE_READ_REPLICA_POOL_TIMEOUT: OptionalIntEnv,
    RUN_OPS_LEGACY_DATABASE_READ_REPLICA_CONNECTION_TIMEOUT: OptionalIntEnv,
    // Direct DSN for applying the full @trigger.dev/database migrations to the LEGACY run-ops DB, keeping
    // its schema current after the control plane moves off it. Direct, not pooled — migrations never run
    // over a pooler. Optional; unset -> the entrypoint's legacy migrate step is skipped.
    RUN_OPS_LEGACY_DIRECT_URL: z
      .string()
      .refine(isValidDatabaseUrl, "RUN_OPS_LEGACY_DIRECT_URL is invalid")
      .optional(),
    // Advisory control-plane co-residency sentinel enforcement (Track 2, T2.3). Default OFF; the advisory
    // arm always emits its metric, this only turns a still-co-resident pair into a hard boot failure.
    RUN_OPS_EXPECT_CONTROL_PLANE_SPLIT: BoolEnv.default(false),
    // --- Control-plane datasource repoint. Additive-only. ---
    // Optional control-plane DB. Unset (self-host/single-DB) -> getClient()/getReplicaClient() fall back to
    // DATABASE_URL/DATABASE_READ_REPLICA_URL, so boot is byte-identical. When set, these point at the
    // dedicated control-plane DSN; moving off the shared DB is an ops config change, not a code edit.
    CONTROL_PLANE_DATABASE_URL: z
      .string()
      .refine(
        (v) => v === undefined || isValidDatabaseUrl(v),
        "CONTROL_PLANE_DATABASE_URL is invalid"
      )
      .optional(),
    CONTROL_PLANE_DATABASE_READ_REPLICA_URL: z.string().optional(),
    CONTROL_PLANE_DATABASE_WRITER_DRIVER_ADAPTER: z.string().default("0"),
    CONTROL_PLANE_DATABASE_REPLICA_DRIVER_ADAPTER: z.string().default("0"),
    CONTROL_PLANE_DEQUEUE_READS_FROM_REPLICA: z.string().default("0"),
    RUN_OPS_DATABASE_WRITER_DRIVER_ADAPTER: z.string().default("0"),
    RUN_OPS_DATABASE_REPLICA_DRIVER_ADAPTER: z.string().default("0"),
    RUN_OPS_LEGACY_DATABASE_WRITER_DRIVER_ADAPTER: z.string().default("0"),
    RUN_OPS_LEGACY_DATABASE_REPLICA_DRIVER_ADAPTER: z.string().default("0"),
    // Gen-2 shard descriptors as a JSON array. Unset/"" -> [] (today). See runOpsShards.server.ts.
    RUN_OPS_SHARDS: z.string().optional().transform(parseRunOpsShards),
    // The archive database (completed runs). Unset builds nothing and adds no boot probe.
    RUN_ARCHIVE_DATABASE_URL: z
      .string()
      .refine(isValidDatabaseUrl, "RUN_ARCHIVE_DATABASE_URL is invalid")
      .optional(),
    // The archive's read replica. Unset falls back to the writer.
    RUN_ARCHIVE_DATABASE_READ_REPLICA_URL: z
      .string()
      .refine(isValidDatabaseUrl, "RUN_ARCHIVE_DATABASE_READ_REPLICA_URL is invalid")
      .optional(),
    // How long an archived run is kept after it completes, in milliseconds; 30 days by default.
    RUN_ARCHIVE_RETENTION_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(30 * 24 * 60 * 60 * 1_000),
    // Control-plane cache relax knobs. Unset -> defaults (DEFAULT_CP_CACHE_TTL_MS / _MAX_ENTRIES).
    CONTROL_PLANE_CACHE_TTL_MS: z.coerce.number().int().optional(),
    CONTROL_PLANE_CACHE_MAX_ENTRIES: z.coerce.number().int().optional(),
    // Webhook feature data-plane DB (WebhookEndpoint + WebhookDelivery). Unset -> the webhook
    // clients reuse the main prisma / $replica, so this is connection-neutral until you split.
    WEBHOOK_DATABASE_URL: z.string().optional(),
    // Direct connection with ownership privileges for bootstrap and partition maintenance.
    WEBHOOK_DATABASE_DIRECT_URL: z.string().optional(),
    WEBHOOK_DATABASE_READ_REPLICA_URL: z.string().optional(),
    WEBHOOK_DATABASE_CONNECTION_LIMIT: z.coerce.number().int().optional(),
    SESSION_SECRET: z.string().min(1).refine(isNotInsecureSecret, INSECURE_SECRET_MESSAGE),
    MAGIC_LINK_SECRET: z.string().min(1).refine(isNotInsecureSecret, INSECURE_SECRET_MESSAGE),
    ENCRYPTION_KEY: z
      .string()
      .refine(
        (val) => Buffer.from(val, "utf8").length === 32,
        "ENCRYPTION_KEY must be exactly 32 bytes"
      )
      .refine(isNotInsecureSecret, INSECURE_SECRET_MESSAGE),
    ENCRYPTION_KEYRING: z.string().transform(parseEncryptionKeyring).optional(),
    SECRET_PROXY_ENABLED: BoolEnv.default(false),
    SECRET_PROXY_RESOLVER_ENABLED: BoolEnv.default(false),
    // Comma-separated HTTPS hosts every restricted sandbox may reach, beyond those derived from the
    // platform's own URLs (API, streams, object storage, OTel).
    SANDBOX_NETWORK_PLATFORM_HOSTS: z.string().optional(),
    SECRET_PROXY_PLACEHOLDER_KEYS: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().optional()
    ),
    SECRET_PROXY_SERVICE_TOKEN: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(32).optional()
    ),
    // The relay's ServiceAccount, checked when WORKLOAD_IDENTITY_ISSUERS is set.
    SECRET_PROXY_RELAY_SUBJECT: z
      .string()
      .min(1)
      .default("system:serviceaccount:v4-infra:secret-proxy-relay"),
    // Comma-separated Kubernetes ServiceAccount token issuers (cluster OIDC issuer URLs) whose
    // workloads may authenticate to internal platform services. When set, those services accept
    // only workload identity tokens, never their shared tokens.
    WORKLOAD_IDENTITY_ISSUERS: z
      .string()
      .default("")
      .transform((raw) =>
        raw
          .split(",")
          .map((issuer) => issuer.trim())
          .filter(Boolean)
      )
      .pipe(z.array(z.string().url().startsWith("https://"))),
    ENVIRONMENT_ENCRYPTION_ENABLED: BoolEnv.default(false),
    ENVIRONMENT_ENCRYPTION_KMS_KEY_ARN: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z
        .string()
        .regex(/^arn:(aws|aws-us-gov|aws-cn):kms:[a-z0-9-]+:[0-9]{12}:key\/[a-zA-Z0-9-]+$/)
        .optional()
    ),
    PUBLIC_TOKEN_SEALED_SUBJECT_ENABLED: BoolEnv.default(false),
    PUBLIC_TOKEN_SUBJECT_SECRET: z
      .string()
      .min(32)
      .refine(isNotInsecureSecret, INSECURE_SECRET_MESSAGE)
      .optional(),
    // Enables the AWS_KMS secret store provider. Callers opt in per secret; everything else
    // stays encrypted with the platform keyring.
    SECRET_STORE_AWS_KMS_KEY_ID: z.string().optional(),
    WHITELISTED_EMAILS: z
      .string()
      .refine(isValidRegex, "WHITELISTED_EMAILS must be a valid regex.")
      .optional(),
    BLOCKED_EMAIL_DOMAINS: z.string().optional(),
    TURNSTILE_SITE_KEY: z.string().optional(),
    TURNSTILE_SECRET_KEY: z.string().optional(),
    ADMIN_EMAILS: z.string().refine(isValidRegex, "ADMIN_EMAILS must be a valid regex.").optional(),
    // Instance-level kill switch for the admin dashboard and user impersonation.
    ADMIN_DASHBOARD_ENABLED: BoolEnv.default(true),
    // Instance-level switch for the /admin/api routes. When off they answer 404 for every
    // credential, so an instance that serves public traffic can refuse the admin API outright.
    ADMIN_API_ENABLED: BoolEnv.default(true),
    // Comma-separated route groups this instance serves (see app/utils/routeGroups.ts); `*` is
    // every group and `-name` removes one. Unset serves everything. Read directly from process.env
    // in server.ts; declared here for discoverability.
    ROUTE_GROUPS: z.string().optional(),
    // Blank means unset, as in parseRouteGroups.
    ROUTE_GROUPS_MODE: z.preprocess(
      (value) => (typeof value === "string" ? value.trim() || undefined : value),
      z.enum(["report", "enforce"]).optional()
    ),
    MCP_SERVER_ENABLED: BoolEnv.default(false),
    MCP_CONFIRMATION_ERROR_MODE: z.enum(["rpc-error", "tool-error"]).default("rpc-error"),
    // Origin the MCP server is reached on. Defaults to APP_ORIGIN.
    MCP_ORIGIN: z
      .string()
      .url()
      .transform((url) => url.replace(/\/+$/, ""))
      .optional(),
    OAUTH_GRANT_IDLE_DAYS: z.coerce.number().int().positive().default(30),
    OAUTH_GRANT_ABSOLUTE_DAYS: z.coerce.number().int().positive().default(90),
    BILLING_SERVICE_SECRET: z.string().min(32).optional(),
    REMIX_APP_PORT: z.string().optional(),
    // Opt-in, dev-only: stream this process's logs over a local telnet/TCP socket on this port.
    // Read directly from process.env in server.ts (before this schema loads); declared here for discoverability.
    WEBAPP_TELNET_LOGS_PORT: z.coerce.number().optional(),
    LOGIN_ORIGIN: z.string().default("http://localhost:3030"),
    // Temporary single admin origin; retain the name used by the cloud sidecars.
    ADDITIONAL_LOGIN_ORIGINS: z.string().optional(),
    LOGIN_RATE_LIMITS_ENABLED: BoolEnv.default(true),
    MAGIC_LINK_SAME_BROWSER_REQUIRED: BoolEnv.default(true),
    APP_ORIGIN: z.string().default("http://localhost:3030"),
    PUBLIC_APP_ORIGIN: z.url().optional(),
    // Comma-separated origins of the docs site, the only origins that may read the signed-in
    // reader (/resources/docs/*) with credentials and that the docs sign-in returns to.
    DOCS_ORIGINS: z
      .string()
      .default("https://trigger.dev")
      .transform((raw) =>
        raw
          .split(",")
          .map((origin) => origin.trim())
          .filter(Boolean)
      )
      // Each entry is an origin like https://trigger.dev; a bad one fails at startup, not per request.
      // Normalized to the origin, since browsers send Origin without a trailing slash or path.
      .pipe(
        z
          .array(z.url({ protocol: /^https?$/ }))
          .transform((origins) => origins.map((o) => new URL(o).origin))
      ),
    // Signs the grant that lets a reader fetch docs gated on their orgs' feature flags: an Ed25519
    // private key, base64 PKCS#8 DER (apps/docs/README.md has the command for a key pair). The docs
    // site holds only the public key. Unset: no grant, so readers see no gated docs.
    DOCS_GRANT_PRIVATE_KEY: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z
        .string()
        .refine(isEd25519PrivateKey, "must be an Ed25519 private key, base64 PKCS#8 DER")
        .optional()
    ),
    OIDC_ISSUER_URL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      OidcIssuerSchema.optional()
    ),
    // Issuer for per-attempt run tokens, signed with a separate internal key set. Nothing is served
    // at this URL; it only has to differ from OIDC_ISSUER_URL.
    RUN_TOKEN_ISSUER_URL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      OidcIssuerSchema.optional()
    ),
    // Extra exact origins (comma separated) added to the document `img-src` CSP,
    // e.g. an SSO host serving profile images. Wildcards are refused.
    CSP_IMG_SRC_ALLOWLIST: z.string().optional(),
    API_ORIGIN: z.string().optional(),
    // Alternative API origin for deployed runs whose org has the
    // internalApiOriginEnabled feature flag on. Unset = flag is a no-op.
    INTERNAL_API_ORIGIN: z.string().optional(),
    // Global default for internalApiOriginEnabled when an org hasn't set it.
    INTERNAL_API_ORIGIN_ENABLED: z.string().default("0"),
    STREAM_ORIGIN: z.string().optional(),
    APP_ENV: z.string().default(process.env.NODE_ENV),
    SERVICE_NAME: z.string().default("trigger.dev webapp"),
    SENTRY_DSN: z.string().optional(),
    POSTHOG_PROJECT_KEY: z.string().default("phc_LFH7kJiGhdIlnO22hTAKgHpaKhpM8gkzWAFvHmf5vfS"),
    // Upstream hosts the /ph reverse proxy forwards to (defaults: PostHog Cloud
    // EU). The client points api_host at the same-origin /ph path; the proxy
    // fans out to the ingest vs assets host by path.
    POSTHOG_INGEST_HOST: z.string().default("eu.i.posthog.com"),
    POSTHOG_ASSETS_HOST: z.string().default("eu-assets.i.posthog.com"),
    // PostHog app host, used for the browser toolbar (ui_host) and the server
    // client. Set to https://us.posthog.com for a US project (also switch the
    // ingest/assets hosts to their us.i / us-assets equivalents).
    POSTHOG_HOST: z.string().default("https://eu.posthog.com"),
    TRIGGER_TELEMETRY_DISABLED: z.string().optional(),
    AUTH_GITHUB_CLIENT_ID: z.string().optional(),
    AUTH_GITHUB_CLIENT_SECRET: z.string().optional(),
    GITHUB_IGNORED_PATHS_LIMIT: z.coerce.number().int().positive().default(100),
    GITHUB_IGNORED_PATH_MAX_LENGTH: z.coerce.number().int().positive().default(256),
    AUTH_GOOGLE_CLIENT_ID: z.string().optional(),
    AUTH_GOOGLE_CLIENT_SECRET: z.string().optional(),
    EMAIL_TRANSPORT: z.enum(["resend", "smtp", "aws-ses"]).optional(),
    FROM_EMAIL: z.string().optional(),
    REPLY_TO_EMAIL: z.string().optional(),
    RESEND_API_KEY: z.string().optional(),
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.coerce.number().optional(),
    SMTP_SECURE: BoolEnv.optional(),
    SMTP_USER: z.string().optional(),
    SMTP_PASSWORD: z.string().optional(),

    PLAIN_API_KEY: z.string().optional(),
    PLAIN_CUSTOMER_CARDS_SECRET: z.string().optional(),
    PLAIN_CUSTOMER_CARDS_KEY: z.string().optional(),
    PLAIN_CUSTOMER_CARDS_HEADERS: z.string().optional(),
    // How often each replica reloads the global flags snapshot from the DB.
    // Sets kill/ramp propagation latency.
    GLOBAL_FLAGS_RELOAD_INTERVAL_MS: z.coerce.number().int().min(1000).default(5000),
    WORKER_ENABLED: z.string().default("true"),
    GRACEFUL_SHUTDOWN_TIMEOUT: z.coerce.number().int().default(60000),
    DISABLE_SSE: z.string().optional(),
    OPENAI_API_KEY: z.string().optional(),

    // Redis options
    REDIS_HOST: z.string().optional(),
    REDIS_READER_HOST: z.string().optional(),
    REDIS_READER_PORT: z.coerce.number().optional(),
    REDIS_PORT: z.coerce.number().optional(),
    REDIS_USERNAME: z.string().optional(),
    REDIS_PASSWORD: z.string().optional(),
    REDIS_TLS_DISABLED: z.string().optional(),

    RATE_LIMIT_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    RATE_LIMIT_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    RATE_LIMIT_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    RATE_LIMIT_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    RATE_LIMIT_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    RATE_LIMIT_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    RATE_LIMIT_REDIS_TLS_DISABLED: z.string().default(process.env.REDIS_TLS_DISABLED ?? "false"),
    RATE_LIMIT_REDIS_CLUSTER_MODE_ENABLED: z.string().default("0"),

    CACHE_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    CACHE_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    CACHE_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    CACHE_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    CACHE_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    CACHE_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    CACHE_REDIS_TLS_DISABLED: z.string().default(process.env.REDIS_TLS_DISABLED ?? "false"),
    CACHE_REDIS_CLUSTER_MODE_ENABLED: z.string().default("0"),

    TASK_META_CACHE_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    TASK_META_CACHE_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    TASK_META_CACHE_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    TASK_META_CACHE_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    TASK_META_CACHE_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),
    TASK_META_CACHE_CURRENT_ENV_TTL_SECONDS: z.coerce.number().default(86400),

    EXTERNAL_DEPLOYMENT_CACHE_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    EXTERNAL_DEPLOYMENT_CACHE_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    EXTERNAL_DEPLOYMENT_CACHE_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    EXTERNAL_DEPLOYMENT_CACHE_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    EXTERNAL_DEPLOYMENT_CACHE_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),
    EXTERNAL_DEPLOYMENT_CACHE_TTL_SECONDS: z.coerce.number().default(2592000),
    EXTERNAL_DEPLOYMENT_CACHE_MISSING_TTL_SECONDS: z.coerce.number().default(20),
    EXTERNAL_DEPLOYMENT_PARK_DEADLINE_MS: z.coerce.number().default(3600000),

    // Runs-list empty-state check: how far back the ClickHouse "does this env have any run"
    // probe looks. Bounds the prove-absence partition scan. 0 = unbounded ("any run ever").
    RUN_LIST_HAS_RUNS_LOOKBACK_DAYS: z.coerce.number().default(30),
    // SWR TTLs for the empty-state has-runs cache (memory + Redis).
    RUN_LIST_HAS_RUNS_CACHE_FRESH_MS: z.coerce.number().default(86_400_000),
    RUN_LIST_HAS_RUNS_CACHE_STALE_MS: z.coerce.number().default(604_800_000),
    TASK_META_CACHE_BY_WORKER_TTL_SECONDS: z.coerce.number().default(2592000),

    REALTIME_STREAMS_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    REALTIME_STREAMS_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    REALTIME_STREAMS_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    REALTIME_STREAMS_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    REALTIME_STREAMS_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    REALTIME_STREAMS_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    REALTIME_STREAMS_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),
    REALTIME_STREAMS_REDIS_CLUSTER_MODE_ENABLED: z.string().default("0"),
    REALTIME_STREAMS_INACTIVITY_TIMEOUT_MS: z.coerce.number().int().default(60000), // 1 minute
    REALTIME_SESSION_IN_HANDOVER_GUARD: z.enum(["enforce", "log"]).default("enforce"),

    REALTIME_MAXIMUM_CREATED_AT_FILTER_AGE_IN_MS: z.coerce
      .number()
      .int()
      .default(24 * 60 * 60 * 1000), // 1 day in milliseconds

    // Live long-poll backstop hold (ms).
    REALTIME_BACKEND_NATIVE_LIVE_POLL_TIMEOUT_MS: z.coerce.number().int().default(20_000),
    // Jitter ratio on the live-poll hold (0.15 = ±15%) to avoid synchronized refetch herds.
    REALTIME_BACKEND_NATIVE_LIVE_POLL_JITTER_RATIO: z.coerce.number().default(0.15),
    // Hard cap on the tag-list snapshot size.
    REALTIME_BACKEND_NATIVE_MAX_LIST_RESULTS: z.coerce.number().int().default(1_000),
    // TTL/size of the coalescing cache for the multi-run resolve+hydrate (same-filter feeds share one query).
    REALTIME_BACKEND_NATIVE_RUNSET_CACHE_TTL_MS: z.coerce.number().int().default(1_000),
    REALTIME_BACKEND_NATIVE_RUNSET_CACHE_MAX_ENTRIES: z.coerce.number().int().default(5_000),
    // Size/TTL of the per-handle working-set cache used to diff multi-run live polls.
    REALTIME_BACKEND_NATIVE_WORKING_SET_MAX_ENTRIES: z.coerce.number().int().default(10_000),
    REALTIME_BACKEND_NATIVE_WORKING_SET_TTL_MS: z.coerce.number().int().default(300_000),
    // Bucket (ms) the tag-list createdAt floor is quantized to so same-tag feeds share a cache entry; 0 disables.
    REALTIME_BACKEND_NATIVE_RUNSET_CREATED_AT_BUCKET_MS: z.coerce.number().int().default(60_000),
    // Leading-edge throttle (ms) on per-env wake delivery; 0 wakes on every change.
    REALTIME_BACKEND_NATIVE_ENV_WAKE_COALESCE_WINDOW_MS: z.coerce.number().int().default(250),
    // "1" shares per-connection replay cursors fleet-wide via Redis, so a load-balancer hop reads the connection's true inter-poll gap instead of cold-resolving.
    REALTIME_BACKEND_NATIVE_SHARED_REPLAY_CURSORS: z.string().default("1"),
    // "1" holds a multi-run live poll open on a non-matching wake instead of replying up-to-date.
    REALTIME_BACKEND_NATIVE_HOLD_ON_EMPTY: z.string().default("1"),
    // Max concurrent fresh ClickHouse resolves per instance (reconnect-stampede gate); 0 disables.
    REALTIME_BACKEND_NATIVE_RESOLVE_ADMISSION_LIMIT: z.coerce.number().int().default(16),
    // Replay window (ms) for buffered change records delivered to newly-armed feeds; 0 disables.
    REALTIME_BACKEND_NATIVE_REPLAY_WINDOW_MS: z.coerce.number().int().default(2_000),
    // Cap on buffered recent records per env (latest record per run).
    REALTIME_BACKEND_NATIVE_REPLAY_MAX_RUNS: z.coerce.number().int().default(512),
    // Keep an env subscribed + buffering this long (ms) after its last feed closes; 0 disables.
    REALTIME_BACKEND_NATIVE_UNSUBSCRIBE_LINGER_MS: z.coerce.number().int().default(5_000),
    // Fallback per-env concurrent-connection limit when the org has none configured.
    REALTIME_BACKEND_NATIVE_DEFAULT_CONCURRENCY_LIMIT: z.coerce.number().int().default(100_000),
    // TTL/size of the single-run read-through cache that collapses duplicate refetch bursts.
    REALTIME_BACKEND_NATIVE_RUN_CACHE_TTL_MS: z.coerce.number().int().default(250),
    REALTIME_BACKEND_NATIVE_RUN_CACHE_MAX_ENTRIES: z.coerce.number().int().default(5_000),
    REALTIME_BACKEND_NATIVE_RUN_READS_FROM_PRIMARY: z.string().default("0"),
    // "1" enables the read-your-writes gate: wake hydrates wait out the measured replica lag
    // (anchored to the change record's updatedAtMs) and stale reads are retried.
    REALTIME_BACKEND_NATIVE_REPLICA_LAG_GATE_ENABLED: z.string().default("1"),
    // Reader-side lag probe cadence while the router is active; probing pauses when idle.
    REALTIME_BACKEND_NATIVE_REPLICA_LAG_SAMPLE_INTERVAL_MS: z.coerce.number().int().default(250),
    REALTIME_BACKEND_NATIVE_REPLICA_LAG_IDLE_AFTER_MS: z.coerce.number().int().default(30_000),
    // The lag estimate is the max sample inside this window (spikes widen it immediately).
    REALTIME_BACKEND_NATIVE_REPLICA_LAG_WINDOW_MS: z.coerce.number().int().default(5_000),
    // Estimate before the first sample lands (and the floor when probing is unavailable).
    REALTIME_BACKEND_NATIVE_REPLICA_LAG_DEFAULT_MS: z.coerce.number().int().default(30),
    // Safety margin (clock skew + scheduling) added on top of the lag estimate.
    REALTIME_BACKEND_NATIVE_REPLICA_LAG_MARGIN_MS: z.coerce.number().int().default(10),
    // Hard cap on any single gate delay — a sick replica degrades freshness, never liveness.
    REALTIME_BACKEND_NATIVE_REPLICA_LAG_MAX_DELAY_MS: z.coerce.number().int().default(1_000),
    // Re-hydrate attempts for rows the tripwire still finds stale after the delay.
    REALTIME_BACKEND_NATIVE_STALE_HYDRATE_RETRIES: z.coerce.number().int().default(3),
    // How long a tripwire-observed staleness floors the lag estimate (vanilla-PG replicas
    // can't measure mid-apply lag, so observations carry the estimate between races).
    REALTIME_BACKEND_NATIVE_REPLICA_LAG_OBSERVED_FLOOR_TTL_MS: z.coerce
      .number()
      .int()
      .default(60_000),

    PUBSUB_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    PUBSUB_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    PUBSUB_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    PUBSUB_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    PUBSUB_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    PUBSUB_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    PUBSUB_REDIS_TLS_DISABLED: z.string().default(process.env.REDIS_TLS_DISABLED ?? "false"),
    PUBSUB_REDIS_CLUSTER_MODE_ENABLED: z.string().default("0"),

    // Dedicated pub/sub Redis for the native realtime backend; falls back to PUBSUB_REDIS_* then REDIS_*.
    REALTIME_BACKEND_NATIVE_PUBSUB_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.PUBSUB_REDIS_HOST ?? process.env.REDIS_HOST),
    REALTIME_BACKEND_NATIVE_PUBSUB_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform((v) => {
        if (v !== undefined) return v;
        const raw = process.env.PUBSUB_REDIS_PORT ?? process.env.REDIS_PORT;
        return raw ? parseInt(raw) : undefined;
      }),
    REALTIME_BACKEND_NATIVE_PUBSUB_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.PUBSUB_REDIS_USERNAME ?? process.env.REDIS_USERNAME),
    REALTIME_BACKEND_NATIVE_PUBSUB_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.PUBSUB_REDIS_PASSWORD ?? process.env.REDIS_PASSWORD),
    REALTIME_BACKEND_NATIVE_PUBSUB_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.PUBSUB_REDIS_TLS_DISABLED ?? process.env.REDIS_TLS_DISABLED ?? "false"),
    REALTIME_BACKEND_NATIVE_PUBSUB_REDIS_CLUSTER_MODE_ENABLED: z
      .string()
      .default(process.env.PUBSUB_REDIS_CLUSTER_MODE_ENABLED ?? "0"),
    // Use sharded pub/sub (SSUBSCRIBE/SPUBLISH) in cluster mode; "0" forces classic pub/sub.
    REALTIME_BACKEND_NATIVE_PUBSUB_REDIS_SHARDED_ENABLED: z.string().default("1"),

    DEFAULT_ENV_EXECUTION_CONCURRENCY_LIMIT: z.coerce.number().int().default(100),
    DEFAULT_ENV_EXECUTION_CONCURRENCY_BURST_FACTOR: z.coerce.number().default(1.0),
    DEFAULT_ORG_EXECUTION_CONCURRENCY_LIMIT: z.coerce.number().int().default(300),
    DEFAULT_DEV_ENV_EXECUTION_ATTEMPTS: z.coerce.number().int().positive().default(1),

    //API Rate limiting
    /**
     * @example "60s"
     * @example "1m"
     * @example "1h"
     * @example "1d"
     * @example "1000ms"
     * @example "1000s"
     */
    API_RATE_LIMIT_REFILL_INTERVAL: z.string().default("10s"), // refill 250 tokens every 10 seconds
    API_RATE_LIMIT_MAX: z.coerce.number().int().default(750), // allow bursts of 750 requests
    API_RATE_LIMIT_REFILL_RATE: z.coerce.number().int().default(250), // refix 250 tokens every 10 seconds
    API_RATE_LIMIT_REQUEST_LOGS_ENABLED: z.string().default("0"),
    API_RATE_LIMIT_REJECTION_LOGS_ENABLED: z.string().default("1"),
    API_RATE_LIMIT_LIMITER_LOGS_ENABLED: z.string().default("0"),

    API_RATE_LIMIT_METRICS_ENABLED: z.enum(["0", "1", "allowlist"]).default("0"),
    API_RATE_LIMIT_METRICS_BUCKET_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .multipleOf(10)
      .refine((seconds) => 60 % seconds === 0 || seconds % 60 === 0, {
        message: "must divide or be a multiple of 60 so buckets align to minute boundaries",
      })
      .default(10),
    API_RATE_LIMIT_METRICS_FLUSH_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
    API_RATE_LIMIT_METRICS_MAX_ENTRIES: z.coerce.number().int().positive().default(10_000),
    API_RATE_LIMIT_METRICS_WAIT_FOR_ASYNC_INSERT: z.string().default("0"),
    API_RATE_LIMIT_METRICS_INSERT_BUSY_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(10_000),

    QUEUE_SIZE_METRICS_INTERVAL_SEC: z.coerce
      .number()
      .int()
      .positive()
      .refine((seconds) => 60 % seconds === 0, { message: "must divide 60" })
      .default(30),
    QUEUE_SIZE_METRICS_MAX_ENVS: z.coerce.number().int().positive().default(2000),

    WEBHOOK_METRICS_FLUSH_INTERVAL_MS: z.coerce.number().int().positive().default(10_000),
    WEBHOOK_METRICS_MAX_ENTRIES: z.coerce.number().int().positive().default(10_000),
    WEBHOOK_METRICS_MAX_ENDPOINTS: z.coerce.number().int().positive().default(500),

    // Lets API key IP allowlists include private and reserved ranges. Only for installs whose
    // clients reach the API over a private network; where requests from inside the platform
    // arrive from private addresses, such a range would admit them.
    API_KEY_ALLOW_PRIVATE_IP_RANGES: BoolEnvWithDefault(false),
    API_RATE_LIMIT_JWT_WINDOW: z.string().default("1m"),
    API_RATE_LIMIT_JWT_TOKENS: z.coerce.number().int().default(60),

    // Separate budget for deploy-flow endpoints, see deploymentRateLimit.server.ts
    DEPLOYMENT_RATE_LIMIT_REFILL_INTERVAL: z.string().default("10s"),
    DEPLOYMENT_RATE_LIMIT_MAX: z.coerce.number().int().default(1500),
    DEPLOYMENT_RATE_LIMIT_REFILL_RATE: z.coerce.number().int().default(500),
    DEPLOYMENT_RATE_LIMIT_REQUEST_LOGS_ENABLED: z.string().default("0"),
    DEPLOYMENT_RATE_LIMIT_REJECTION_LOGS_ENABLED: z.string().default("1"),
    DEPLOYMENT_RATE_LIMIT_LIMITER_LOGS_ENABLED: z.string().default("0"),

    // Per-IP rate limit for the unauthenticated OTLP ingestion endpoints
    // (/otel/*). Bounds unauthenticated request rates. Opt-in
    // (disabled by default): because it keys on the source IP, it is only
    // safe to enable when each client presents a distinct IP through a proxy
    // that appends the real client IP to X-Forwarded-For. Enabling it where
    // many clients share one egress IP (e.g. behind NAT or a shared proxy)
    // would collapse that traffic into a single bucket and could throttle
    // legitimate telemetry. Set OTLP_RATE_LIMIT_ENABLED=1 to enable, then tune
    // OTLP_RATE_LIMIT_MAX / OTLP_RATE_LIMIT_WINDOW for expected volume.
    OTLP_RATE_LIMIT_ENABLED: z.string().default("0"),
    OTLP_RATE_LIMIT_WINDOW: z
      .string()
      .regex(/^\d+ ?(?:ms|s|m|h|d)$/)
      .default("1m"),
    OTLP_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(3000),

    DEPOT_TOKEN: z.string().optional(),
    DEPOT_ORG_ID: z.string().optional(),
    DEPOT_REGION: z.string().default("us-east-1"),

    // Deployment registry (v3)
    DEPLOY_REGISTRY_HOST: z.string().min(1),
    DEPLOY_REGISTRY_USERNAME: z.string().optional(),
    DEPLOY_REGISTRY_PASSWORD: z.string().optional(),
    DEPLOY_REGISTRY_NAMESPACE: z.string().min(1).default("trigger"),
    DEPLOY_REGISTRY_ECR_TAGS: z.string().optional(), // csv, for example: "key1=value1,key2=value2"
    DEPLOY_REGISTRY_ECR_ASSUME_ROLE_ARN: z.string().optional(),
    DEPLOY_REGISTRY_ECR_ASSUME_ROLE_EXTERNAL_ID: z.string().optional(),
    DEPLOY_REGISTRY_ECR_DEFAULT_REPOSITORY_POLICY: z.string().optional(), // raw IAM policy JSON applied to every repo created by the webapp

    // Deployment registry (v4) - falls back to v3 registry if not specified
    V4_DEPLOY_REGISTRY_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.DEPLOY_REGISTRY_HOST)
      .pipe(z.string().min(1)), // Ensure final type is required string
    V4_DEPLOY_REGISTRY_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.DEPLOY_REGISTRY_USERNAME),
    V4_DEPLOY_REGISTRY_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.DEPLOY_REGISTRY_PASSWORD),
    V4_DEPLOY_REGISTRY_NAMESPACE: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.DEPLOY_REGISTRY_NAMESPACE)
      .pipe(z.string().min(1).default("trigger")), // Ensure final type is required string
    V4_DEPLOY_REGISTRY_ECR_TAGS: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.DEPLOY_REGISTRY_ECR_TAGS),
    V4_DEPLOY_REGISTRY_ECR_ASSUME_ROLE_ARN: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.DEPLOY_REGISTRY_ECR_ASSUME_ROLE_ARN),
    V4_DEPLOY_REGISTRY_ECR_ASSUME_ROLE_EXTERNAL_ID: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.DEPLOY_REGISTRY_ECR_ASSUME_ROLE_EXTERNAL_ID),
    V4_DEPLOY_REGISTRY_ECR_DEFAULT_REPOSITORY_POLICY: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.DEPLOY_REGISTRY_ECR_DEFAULT_REPOSITORY_POLICY),

    // Tags the last suspend snapshot of a finished microVM run for the snapshot cleaner.
    RUN_SNAPSHOT_TAG_ENABLED: BoolEnv.default(false),
    // JSON object keyed by worker group region: {"<region>": {"awsRegion", "bucket", "roleArn",
    // "keyPrefix", "keyTemplate"}}: the region's snapshot bucket, the tagger role the webapp assumes
    // to tag in it, the nodes' snapshot store root with `{cell}` for the cell (`snapshots/{cell}/v1`)
    // and their FCRUN_STORE_S3_SNAPSHOT_KEY_TEMPLATE (unset for the default layout).
    RUN_SNAPSHOT_TAG_REGIONS: z.preprocess(
      (v) => {
        if (typeof v !== "string" || v.trim() === "") return {};
        try {
          return JSON.parse(v);
        } catch {
          return v;
        }
      },
      z.record(
        z.string(),
        z.object({
          awsRegion: z.string().min(1),
          bucket: z.string().min(1),
          roleArn: z.string().min(1),
          keyPrefix: z.string().min(1),
          keyTemplate: z.string().default(""),
        })
      )
    ),

    // MicroVM template builder, called at deploy finalisation to prebuild the
    // deployment image's template. Unset URL skips it.
    TEMPLATE_BUILDER_URL: z.string().optional(),
    TEMPLATE_BUILDER_TOKEN: z.string().optional(),
    // How long wait mode holds finalisation for the builder before carrying on.
    TEMPLATE_BUILDER_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
    // How long the admin template-builds route waits on each build when `wait` is set.
    TEMPLATE_BUILDER_ADMIN_TIMEOUT_MS: z.coerce.number().int().positive().default(900_000),
    // Machine presets whose shapes are sent with the template request.
    TEMPLATE_BUILDER_MACHINE_PRESETS: z
      .string()
      .default("small-1x")
      .transform(parseMachinePresetCsv),
    // Percentage of deploys from orgs without compute that still prebuild.
    TEMPLATE_BUILDER_SHADOW_ROLLOUT_PCT: z.coerce.number().min(0).max(100).default(0),
    // Fallback for the computeTemplateRolloutMode flag: what those sampled deploys do with their
    // build. shadow builds in the background, wait holds finalisation for it, and require also
    // fails the deploy when no template was stored.
    TEMPLATE_BUILDER_ROLLOUT_MODE: z.enum(["shadow", "wait", "require"]).default("shadow"),
    // Leave `no_snap` off the request, so a builder with deploy snapshots builds the deployment's
    // warmed snapshot before it answers. Only once every builder runs an fcrun that has them: an
    // older one would build a whole template's snapshot with the deployment's warmup.
    TEMPLATE_BUILDER_DEPLOY_SNAPSHOTS: BoolEnvWithDefault(false),

    DEPLOY_IMAGE_PLATFORM: z.string().default("linux/amd64"),
    // How CLI deploys build when the build server is configured.
    DEPLOY_BUILD_PATH: z.enum(["depot", "native", "native_local_bundle"]).default("depot"),
    DEPLOY_BASE_IMAGES: z
      .string()
      .optional()
      .transform((v, ctx) => parseDeployBaseImagesEnv(v, "DEPLOY_BASE_IMAGES", ctx)),
    DEPLOY_BUILD_BASE_IMAGES: z
      .string()
      .optional()
      .transform((v, ctx) => parseDeployBaseImagesEnv(v, "DEPLOY_BUILD_BASE_IMAGES", ctx)),
    DEPLOY_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .default(60 * 1000 * 8), // 8 minutes
    DEPLOY_QUEUE_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .default(60 * 1000 * 15), // 15 minutes
    DEPLOYMENT_CONTEXT_ARTIFACT_SIZE_LIMIT_BYTES: z.coerce
      .number()
      .int()
      .default(100 * 1024 * 1024), // 100MB
    DEPLOYMENT_BUNDLE_ARTIFACT_SIZE_LIMIT_BYTES: z.coerce
      .number()
      .int()
      .default(100 * 1024 * 1024), // 100MB
    DEPLOYMENT_ARTIFACT_DOWNLOAD_URL_TTL_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .max(60 * 60 * 24 * 7) // SigV4 presign limit
      .default(60 * 10), // 10 minutes
    DEPLOYMENT_BUILD_ENV_VARS_SIZE_LIMIT_BYTES: z.coerce
      .number()
      .int()
      .default(128 * 1024), // 128KB
    DEPLOYMENT_BUILD_ENV_VARS_MAX_KEYS: z.coerce.number().int().default(400),

    // When enabled, reject deploys made by v3 CLI versions (i.e. payloads that
    // omit the `type` field). v4 CLI versions always send `type` ("MANAGED" or "V1"),
    // so they are unaffected. Defaults to off so detection can run in
    // log-only mode before enforcement.
    DEPRECATE_V3_CLI_DEPLOYS_ENABLED: z.string().default("0"),

    // Parsed in cliVersionPolicy.server.ts, where a bad value is logged instead of failing boot.
    DEPLOY_MIN_CLI_VERSION: z.string().optional(),
    DEPLOY_MIN_CLI_VERSION_ENFORCED_FROM: z.string().optional(),
    ENVVAR_AVAILABILITY_CLI_VERSION: z.string().optional(),
    DEPLOY_KEYS_BUILD_ENVVARS_ONLY_FROM: z.string().optional(),
    DEPLOY_CLI_VERSION_WARNING_LOOKBACK_DAYS: z.coerce.number().int().positive().max(365).catch(30),
    ENVVAR_AVAILABILITY_UI_ENABLED: BoolEnv.default(false),

    // Verify the deploy image exists before promoting. Disable for out-of-band/air-gapped push. ECR only.
    DEPLOY_IMAGE_VERIFICATION_ENABLED: BoolEnv.default(true),

    OBJECT_STORE_BASE_URL: z.string().optional(),
    OBJECT_STORE_BUCKET: z.string().optional(),
    OBJECT_STORE_ACCESS_KEY_ID: z.string().optional(),
    OBJECT_STORE_SECRET_ACCESS_KEY: z.string().optional(),
    OBJECT_STORE_REGION: z.string().optional(),
    OBJECT_STORE_SERVICE: z.string().default("s3"),

    // Protocol to use for new uploads (e.g., "s3", "r2"). Data without protocol uses default provider above.
    // If specified, you must configure the corresponding provider using OBJECT_STORE_{PROTOCOL}_* env vars.
    // Example: OBJECT_STORE_DEFAULT_PROTOCOL=s3 requires OBJECT_STORE_S3_BASE_URL, OBJECT_STORE_S3_ACCESS_KEY_ID, etc.
    // Enables zero-downtime migration between providers (old data keeps working, new data uses new provider).
    OBJECT_STORE_DEFAULT_PROTOCOL: z
      .string()
      .regex(/^[a-z0-9]+$/)
      .optional(),

    // Buffered tasks: items are written to the object store (the provider named by
    // BUFFERED_TASKS_OBJECT_STORE_PROTOCOL, else the default one) under BUFFERED_TASKS_OBJECT_PREFIX.
    BUFFERED_TASKS_OBJECT_STORE_PROTOCOL: z
      .string()
      .regex(/^[a-z0-9]+$/)
      .optional(),
    // For tests. Changing it on a running deployment strands every held item, so
    // it isn't documented for operators.
    BUFFERED_TASKS_OBJECT_PREFIX: z.string().default("buffer"),
    // Whether orgs without their own bufferedTasks flag (and no global one) can buffer items.
    BUFFERED_TASKS_ENABLED: z.string().default("1"),
    BUFFERED_TASKS_INGEST_INTERVAL_MS: z.coerce.number().int().default(50),
    // "all": this process accepts and stores items. "api": forward items to BUFFERED_TASKS_INGEST_ORIGIN
    // and never write to the buffer store. "ingest": serve only the internal ingest endpoint.
    // "consumer": only turn windows into runs (no HTTP beyond the health check).
    BUFFERED_TASKS_ROLE: z.enum(["all", "api", "ingest", "consumer"]).default("all"),
    BUFFERED_TASKS_INGEST_ORIGIN: z.string().optional(),
    BUFFERED_TASKS_INGEST_SECRET: z.string().optional(),
    // Windows are spread over shards by (env, task, bufferKey). It can grow to a multiple of the
    // current count (at most 4x per change) and never shrink.
    // Default 1 with BUFFERED_TASKS_ROLE=all (one process does everything), else 16.
    BUFFERED_TASKS_SHARD_COUNT: z.coerce.number().int().min(1).max(256).optional(),
    // Buffered items per second per environment (token bucket, separate from the API rate limit).
    BUFFERED_TASKS_INGEST_RATE_LIMIT_PER_SECOND: z.coerce.number().int().default(1000),
    BUFFERED_TASKS_INGEST_RATE_LIMIT_BURST: z.coerce.number().int().default(2000),
    // Per environment, what may wait in buffer windows before new items get a 429.
    BUFFERED_TASKS_MAX_HELD_WINDOWS_PER_ENV: z.coerce.number().int().min(1).default(100_000),
    BUFFERED_TASKS_MAX_HELD_ITEMS_PER_ENV: z.coerce.number().int().min(1).default(1_000_000),

    ARTIFACTS_OBJECT_STORE_BUCKET: z.string().optional(),
    ARTIFACTS_OBJECT_STORE_BASE_URL: z.string().optional(),
    ARTIFACTS_OBJECT_STORE_ACCESS_KEY_ID: z.string().optional(),
    ARTIFACTS_OBJECT_STORE_SECRET_ACCESS_KEY: z.string().optional(),
    ARTIFACTS_OBJECT_STORE_REGION: z.string().optional(),

    // Dedicated store for full deployment index snapshots. Unset falls back to the OBJECT_STORE_* provider.
    DEPLOYMENT_INDEX_OBJECT_STORE_BASE_URL: z.string().optional(),
    DEPLOYMENT_INDEX_OBJECT_STORE_BUCKET: z.string().optional(),
    DEPLOYMENT_INDEX_OBJECT_STORE_ACCESS_KEY_ID: z.string().optional(),
    DEPLOYMENT_INDEX_OBJECT_STORE_SECRET_ACCESS_KEY: z.string().optional(),
    DEPLOYMENT_INDEX_OBJECT_STORE_REGION: z.string().optional(),
    DEPLOYMENT_INDEX_OBJECT_STORE_SERVICE: z.string().default("s3"),
    DEPLOYMENT_INDEX_UPLOAD_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(4),
    // Default for the deploymentIndexCaptureEnabled flag; a global flag row overrides it.
    DEPLOYMENT_INDEX_CAPTURE_ENABLED: BoolEnv.default(false),
    EVENTS_BATCH_SIZE: z.coerce.number().int().default(100),
    EVENTS_BATCH_INTERVAL: z.coerce.number().int().default(1000),
    EVENTS_DEFAULT_LOG_RETENTION: z.coerce.number().int().default(7),
    EVENTS_MIN_CONCURRENCY: z.coerce.number().int().default(1),
    EVENTS_MAX_CONCURRENCY: z.coerce.number().int().default(10),
    EVENTS_MAX_BATCH_SIZE: z.coerce.number().int().default(500),
    EVENTS_MEMORY_PRESSURE_THRESHOLD: z.coerce.number().int().default(5000),
    EVENTS_LOAD_SHEDDING_THRESHOLD: z.coerce.number().int().default(100000),
    EVENTS_LOAD_SHEDDING_ENABLED: z.string().default("1"),

    MANAGED_WORKER_SECRET: z.string().min(1).refine(isNotInsecureSecret, INSECURE_SECRET_MESSAGE),
    MANAGED_WORKER_SECRET_PREVIOUS: z.preprocess(
      (v) => (v === "" ? undefined : v),
      z.string().min(1).refine(isNotInsecureSecret, INSECURE_SECRET_MESSAGE).optional()
    ),

    // Allow booting with a known-insecure published default secret. Temporary
    // bridge for deployments that can't rotate yet; rotate as soon as possible.
    ALLOW_INSECURE_DEFAULT_SECRETS: BoolEnv.default(false),

    // Tenant scoping on worker actions is header-driven (folded into the engine snapshot read) and
    // needs no flag. This is only the no-header fallback: when "1", a worker action on a run created
    // after WORKLOAD_TOKEN_CUTOFF without a verified env header is rejected; runs on or before the
    // cutoff pass (grandfathered). Default off = no run-row read, byte-for-byte today's behavior.
    WORKLOAD_CREATED_AT_GATE_ENABLED: z.string().default("0"),
    WORKLOAD_TOKEN_CUTOFF: z.string().datetime().optional(),
    WORKLOAD_TOKEN_PUBLIC_KEYS: z.string().optional(),
    WORKER_ACTION_TOKEN_MODES: z.string().optional(),
    WORKER_ACTION_TOKEN_CUTOFF: z.string().datetime().optional(),
    // Free orgs without a verified card can't deploy to cloud. Off by default. With no cutoff, every
    // Free org is gated; with one, only orgs created at or after it.
    CARD_VERIFICATION_GATE_ENABLED: BoolEnv.default(false),
    CARD_VERIFICATION_REQUIRED_FROM: z.string().datetime().optional(),
    // Whether an attempt start for a run that already has an attempt executing is logged or refused.
    RUN_ENGINE_DUPLICATE_ATTEMPT_START_CHECK: z.enum(["off", "log", "enforce"]).default("log"),
    // What the engine does with an attempt completion that names a snapshot that is no longer the
    // latest. "count" refuses it as before and only counts what "enforce" would do, with no extra
    // database read or Redis call. "classify" adds the one read the count needs to be exact.
    // "enforce" fails a run at once when its task returned while the run was resuming from a wait,
    // and reports a stall that follows a refused completion as that, not as out of memory.
    RUN_ENGINE_STALE_COMPLETION_MODE: z.enum(["count", "classify", "enforce"]).default("count"),

    // Lifetimes, in days, offered when creating a personal access token on the dashboard, and the
    // preselected one. A default that isn't in the list falls back to the first option.
    PERSONAL_ACCESS_TOKEN_EXPIRY_DAYS: z
      .string()
      .default("30,90,365")
      .transform(parseExpiryDaysCsv),
    PERSONAL_ACCESS_TOKEN_DEFAULT_EXPIRY_DAYS: z.coerce
      .number()
      .int()
      .positive()
      .max(3650)
      .default(90),

    // A personal access token minted by a CLI or MCP login stops working after this many days
    // without use. 0 turns it off. Applies to logins from now on: each token keeps the setting it
    // was minted with, so tokens minted while it is 0 never expire from disuse.
    CLI_LOGIN_IDLE_TIMEOUT_DAYS: z.coerce.number().int().min(0).max(3650).default(7),
    CLI_LOGIN_NETWORK_CHECK: z.enum(["off", "log", "confirm"]).default("log"),
    CLI_LOGIN_LEGACY_UNTIL: z.string().datetime().default("2027-01-01T00:00:00.000Z"),

    // Development OTEL environment variables
    DEV_OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
    DEV_OTEL_METRICS_ENDPOINT: z.string().optional(),
    // If this is set to 1, then the below variables are used to configure the batch processor for spans and logs
    DEV_OTEL_BATCH_PROCESSING_ENABLED: z.string().default("0"),
    DEV_OTEL_SPAN_MAX_EXPORT_BATCH_SIZE: z.string().default("64"),
    DEV_OTEL_SPAN_SCHEDULED_DELAY_MILLIS: z.string().default("200"),
    DEV_OTEL_SPAN_EXPORT_TIMEOUT_MILLIS: z.string().default("30000"),
    DEV_OTEL_SPAN_MAX_QUEUE_SIZE: z.string().default("512"),
    DEV_OTEL_LOG_MAX_EXPORT_BATCH_SIZE: z.string().default("64"),
    DEV_OTEL_LOG_SCHEDULED_DELAY_MILLIS: z.string().default("200"),
    DEV_OTEL_LOG_EXPORT_TIMEOUT_MILLIS: z.string().default("30000"),
    DEV_OTEL_LOG_MAX_QUEUE_SIZE: z.string().default("512"),
    DEV_OTEL_METRICS_EXPORT_INTERVAL_MILLIS: z.string().optional(),
    DEV_OTEL_METRICS_EXPORT_TIMEOUT_MILLIS: z.string().optional(),
    DEV_OTEL_METRICS_COLLECTION_INTERVAL_MILLIS: z.string().optional(),

    PROD_OTEL_BATCH_PROCESSING_ENABLED: z.string().default("0"),
    PROD_OTEL_SPAN_MAX_EXPORT_BATCH_SIZE: z.string().default("64"),
    PROD_OTEL_SPAN_SCHEDULED_DELAY_MILLIS: z.string().default("200"),
    PROD_OTEL_SPAN_EXPORT_TIMEOUT_MILLIS: z.string().default("30000"),
    PROD_OTEL_SPAN_MAX_QUEUE_SIZE: z.string().default("512"),
    PROD_OTEL_LOG_MAX_EXPORT_BATCH_SIZE: z.string().default("64"),
    PROD_OTEL_LOG_SCHEDULED_DELAY_MILLIS: z.string().default("200"),
    PROD_OTEL_LOG_EXPORT_TIMEOUT_MILLIS: z.string().default("30000"),
    PROD_OTEL_LOG_MAX_QUEUE_SIZE: z.string().default("512"),
    PROD_OTEL_METRICS_EXPORT_INTERVAL_MILLIS: z.string().optional(),
    PROD_OTEL_METRICS_EXPORT_TIMEOUT_MILLIS: z.string().optional(),
    PROD_OTEL_METRICS_COLLECTION_INTERVAL_MILLIS: z.string().optional(),

    TRIGGER_OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT: z.string().default("1024"),
    TRIGGER_OTEL_LOG_ATTRIBUTE_COUNT_LIMIT: z.string().default("1024"),
    TRIGGER_OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT: z.string().default("131072"),
    TRIGGER_OTEL_LOG_ATTRIBUTE_VALUE_LENGTH_LIMIT: z.string().default("131072"),
    TRIGGER_OTEL_SPAN_EVENT_COUNT_LIMIT: z.string().default("10"),
    TRIGGER_OTEL_LINK_COUNT_LIMIT: z.string().default("2"),
    TRIGGER_OTEL_ATTRIBUTE_PER_LINK_COUNT_LIMIT: z.string().default("10"),
    TRIGGER_OTEL_ATTRIBUTE_PER_EVENT_COUNT_LIMIT: z.string().default("10"),

    CHECKPOINT_THRESHOLD_IN_MS: z.coerce.number().int().default(30000),

    // Internal OTEL environment variables
    INTERNAL_OTEL_TRACE_EXPORTER_URL: z.string().optional(),
    INTERNAL_OTEL_TRACE_EXPORTER_AUTH_HEADERS: z.string().optional(),
    INTERNAL_OTEL_TRACE_LOGGING_ENABLED: z.string().default("1"),
    // this means 1/20 traces or 5% of traces will be sampled (sampled = recorded)
    INTERNAL_OTEL_TRACE_SAMPLING_RATE: z.string().default("20"),
    INTERNAL_OTEL_TRACE_INSTRUMENT_PRISMA_ENABLED: z.string().default("0"),
    INTERNAL_OTEL_TRACE_DISABLED: z.string().default("0"),
    DISABLE_HTTP_INSTRUMENTATION: BoolEnv.default(false),

    INTERNAL_OTEL_LOG_EXPORTER_URL: z.string().optional(),

    // Second trace exporter receiving only `deployment.*` spans; they still flow to the main one
    INTERNAL_OTEL_DEPLOYMENT_EVENT_EXPORTER_URL: z.string().optional(),
    INTERNAL_OTEL_DEPLOYMENT_EVENT_EXPORTER_AUTH_HEADERS: z.string().optional(),
    INTERNAL_OTEL_METRIC_EXPORTER_URL: z.string().optional(),
    INTERNAL_OTEL_METRIC_EXPORTER_AUTH_HEADERS: z.string().optional(),
    INTERNAL_OTEL_METRIC_EXPORTER_ENABLED: z.string().default("0"),
    INTERNAL_OTEL_METRIC_EXPORTER_INTERVAL_MS: z.coerce.number().int().default(30_000),
    INTERNAL_OTEL_HOST_METRICS_ENABLED: BoolEnv.default(true),
    INTERNAL_OTEL_NODEJS_METRICS_ENABLED: BoolEnv.default(true),
    INTERNAL_OTEL_ADDITIONAL_DETECTORS_ENABLED: BoolEnv.default(true),

    ORG_SLACK_INTEGRATION_CLIENT_ID: z.string().optional(),
    ORG_SLACK_INTEGRATION_CLIENT_SECRET: z.string().optional(),

    /** Vercel integration OAuth credentials */
    VERCEL_INTEGRATION_CLIENT_ID: z.string().optional(),
    VERCEL_INTEGRATION_CLIENT_SECRET: z.string().optional(),
    VERCEL_INTEGRATION_APP_SLUG: z.string().optional(),

    /** These enable the alerts feature in v3 */
    ALERT_EMAIL_TRANSPORT: z.enum(["resend", "smtp", "aws-ses"]).optional(),
    ALERT_EVALUATION_CADENCE_CAP_SEC: z.coerce.number().int().positive().default(60),
    ALERT_FROM_EMAIL: z.string().optional(),
    ALERT_REPLY_TO_EMAIL: z.string().optional(),
    ALERT_RESEND_API_KEY: z.string().optional(),
    ALERT_SMTP_HOST: z.string().optional(),
    ALERT_SMTP_PORT: z.coerce.number().optional(),
    ALERT_SMTP_SECURE: BoolEnv.optional(),
    ALERT_SMTP_USER: z.string().optional(),
    ALERT_SMTP_PASSWORD: z.string().optional(),
    /** Per-project query concurrency for alert evaluations, separate from the user lane. */
    ALERTS_QUERY_CONCURRENCY_LIMIT: z.coerce.number().int().min(1).default(2),
    /** Min sample size for runs.failure_rate before the rate is trusted (DEC-113, value TBD). */
    ALERT_FAILURE_RATE_MIN_VOLUME: z.coerce.number().int().default(10),
    ALERT_CHECKPOINT_LOOKBACK_SEC: z.coerce.number().int().min(0).default(3600),
    ALERT_SEEN_RETENTION_SEC: z.coerce.number().int().min(7200).default(604800),
    ALERT_DETAIL_MAX_WINDOW_DAYS: z.coerce.number().int().min(1).default(90),
    ALERT_DELIVERY_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(8),
    ALERT_DELIVERY_MAX_AGE_HOURS: z.coerce.number().positive().default(24),
    ALERT_SNAPSHOT_RANGE_SEC: z.coerce
      .number()
      .int()
      .default(90 * 86_400),
    ALERT_RATE_LIMITER_EMISSION_INTERVAL: z.coerce.number().int().default(2_500),
    ALERT_RATE_LIMITER_BURST_TOLERANCE: z.coerce.number().int().default(10_000),
    ALERT_RATE_LIMITER_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    ALERT_RATE_LIMITER_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    ALERT_RATE_LIMITER_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    ALERT_RATE_LIMITER_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    ALERT_RATE_LIMITER_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    ALERT_RATE_LIMITER_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    ALERT_RATE_LIMITER_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),
    ALERT_RATE_LIMITER_REDIS_CLUSTER_MODE_ENABLED: z.string().default("0"),

    LOOPS_API_KEY: z.string().optional(),
    // Secret key for the project that sends Slack support invites. Unset = no invites (self-hosted).
    SLACK_SUPPORT_INVITE_SECRET_KEY: z.string().optional(),
    ATTIO_API_KEY: z.string().optional(),
    // Syncs workspace memberships to Attio on join, leave and role change. On by default when
    // APP_ENV is production; "0" turns it off, "1" turns it on elsewhere.
    ATTIO_MEMBER_SYNC_ENABLED: z.string().optional(),

    PROD_TASK_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().optional(),

    /* Usage settings */
    USAGE_EVENT_URL: z.string().optional(),
    PROD_USAGE_HEARTBEAT_INTERVAL_MS: z.coerce.number().int().optional(),
    /** "1" lets runs resend usage reports that got no definite answer. Turn on only with billing dedup enabled. */
    USAGE_RETRY_AMBIGUOUS_REPORTS: z.enum(["0", "1"]).default("0"),

    CENTS_PER_RUN: z.coerce.number().default(0),

    EVENT_LOOP_MONITOR_ENABLED: z.string().default("0"),
    EVENT_LOOP_UTILIZATION_MONITOR_ENABLED: z.string().default("1"),
    MAXIMUM_LIVE_RELOADING_EVENTS: z.coerce.number().int().default(1000),
    MAXIMUM_TRACE_SUMMARY_VIEW_COUNT: z.coerce.number().int().default(25_000),
    MAXIMUM_TRACE_DETAILED_SUMMARY_VIEW_COUNT: z.coerce.number().int().default(10_000),
    // Emergency circuit breaker: when set, clamps the trace summary and detailed
    // summary span limits on both event store paths to this value. Unset = disabled.
    TRACE_VIEW_EMERGENCY_SPAN_CAP: z.coerce.number().int().positive().optional(),
    TASK_PAYLOAD_OFFLOAD_THRESHOLD: z.coerce.number().int().default(524_288), // 512KB
    BATCH_PAYLOAD_OFFLOAD_THRESHOLD: z.coerce.number().int().optional(), // Defaults to TASK_PAYLOAD_OFFLOAD_THRESHOLD if not set
    TASK_PAYLOAD_MAXIMUM_SIZE: z.coerce.number().int().default(3_145_728), // 3MB
    BATCH_TASK_PAYLOAD_MAXIMUM_SIZE: z.coerce.number().int().default(1_000_000), // 1MB
    // The most keys one environment variables comparison reads and compares; above it the page asks to narrow down.
    ENVIRONMENT_VARIABLES_COMPARE_MAX_KEYS: z.coerce.number().int().positive().default(1_000),
    TASK_RUN_METADATA_MAXIMUM_SIZE: z.coerce.number().int().default(262_144), // 256KB
    // Inflated size limits for a worker's uploaded source files: one file, and all files of a worker.
    WORKER_SOURCE_FILE_MAX_INFLATED_BYTES: z.coerce.number().int().positive().default(67_108_864), // 64MiB
    WORKER_SOURCE_MAX_TOTAL_INFLATED_BYTES: z.coerce.number().int().positive().default(134_217_728), // 128MiB
    // Worker source reads per process: how many run at once, how many may wait, and how long one holds its slot.
    WORKER_SOURCE_READ_CONCURRENCY: z.coerce.number().int().positive().default(1),
    WORKER_SOURCE_READ_MAX_PENDING: z.coerce.number().int().nonnegative().default(10),
    WORKER_SOURCE_READ_MAX_HOLD_MS: z.coerce.number().int().positive().default(60_000),

    MAXIMUM_DEV_QUEUE_SIZE: z.coerce.number().int().optional(),
    MAXIMUM_DEPLOYED_QUEUE_SIZE: z.coerce.number().int().optional(),
    QUEUE_SIZE_CACHE_TTL_MS: z.coerce.number().int().optional().default(1_000), // 1 second
    QUEUE_SIZE_CACHE_MAX_SIZE: z.coerce.number().int().optional().default(5_000),
    QUEUE_SIZE_CACHE_ENABLED: z.coerce.number().int().optional().default(1),
    MAX_BATCH_V2_TRIGGER_ITEMS: z.coerce.number().int().default(500),
    MAX_BATCH_AND_WAIT_V2_TRIGGER_ITEMS: z.coerce.number().int().default(500),

    // 2-phase batch API settings
    STREAMING_BATCH_MAX_ITEMS: z.coerce.number().int().default(1_000), // Max items in streaming batch
    STREAMING_BATCH_ITEM_MAXIMUM_SIZE: z.coerce.number().int().default(3_145_728),
    // Number of streamed batch items ingested concurrently in Phase 2. Peak
    // in-flight memory per request ≈ this × STREAMING_BATCH_ITEM_MAXIMUM_SIZE,
    // so raise with care. Set to 1 for fully sequential ingestion.
    STREAMING_BATCH_INGEST_CONCURRENCY: z.coerce.number().int().positive().default(10),
    BATCH_RATE_LIMIT_REFILL_RATE: z.coerce.number().int().default(100),
    BATCH_RATE_LIMIT_MAX: z.coerce.number().int().default(1200),
    BATCH_RATE_LIMIT_REFILL_INTERVAL: z.string().default("10s"),
    BATCH_CONCURRENCY_LIMIT_DEFAULT: z.coerce.number().int().default(5),
    /**
     * How long a created batch may remain unsealed before the seal-timeout reaper
     * aborts it and resumes any blocked parent with an error. Must exceed the SDK's
     * worst-case stream-retry budget (maxAttempts x server request timeout).
     * Doubles as the TTL of the phase 2 streaming grant, so the grant and the reaper
     * always agree on how long a batch is allowed to be sealing.
     */
    BATCH_SEAL_TIMEOUT_MS: z.coerce.number().int().positive().default(1_800_000),
    /**
     * Number of phase 2 (`POST /api/v3/batches/:id/items`) requests a created batch is
     * granted, exempt from the general API rate limit. Sized above the SDK's stream
     * maxAttempts so a batch admitted by the batch limiter can always finish streaming.
     */
    BATCH_STREAM_GRANT_ATTEMPTS: z.coerce.number().int().positive().default(10),

    REALTIME_STREAM_VERSION: z.enum(["v1", "v2"]).default("v1"),
    REALTIME_STREAM_MAX_LENGTH: z.coerce.number().int().default(1000),
    REALTIME_STREAM_TTL: z.coerce
      .number()
      .int()
      .default(60 * 60 * 24), // 1 day in seconds
    BATCH_METADATA_OPERATIONS_FLUSH_INTERVAL_MS: z.coerce.number().int().default(1000),
    BATCH_METADATA_OPERATIONS_FLUSH_ENABLED: z.string().default("1"),
    BATCH_METADATA_OPERATIONS_FLUSH_LOGGING_ENABLED: z.string().default("1"),
    BATCH_METADATA_OPERATIONS_BUFFER_BACKEND: z.enum(["memory", "redis"]).default("memory"),
    BATCH_METADATA_OPERATIONS_DRAIN_BATCH_SIZE: z.coerce.number().int().default(10),
    BATCH_METADATA_OPERATIONS_MAX_PENDING_PER_RUN: z.coerce.number().int().default(1_000),
    METADATA_BUFFER_REDIS_LOCK_TTL_MS: z.coerce.number().int().default(30_000),
    METADATA_BUFFER_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    METADATA_BUFFER_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    METADATA_BUFFER_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    METADATA_BUFFER_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    METADATA_BUFFER_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),
    METADATA_BUFFER_REDIS_CLUSTER_MODE_ENABLED: z.string().default("0"),

    // Run Engine 2.0
    RUN_ENGINE_WORKER_COUNT: z.coerce.number().int().default(4),
    RUN_ENGINE_TASKS_PER_WORKER: z.coerce.number().int().default(10),
    RUN_ENGINE_WORKER_CONCURRENCY_LIMIT: z.coerce.number().int().default(10),
    RUN_ENGINE_WORKER_POLL_INTERVAL: z.coerce.number().int().default(100),
    RUN_ENGINE_WORKER_IMMEDIATE_POLL_INTERVAL: z.coerce.number().int().default(100),
    RUN_ENGINE_TIMEOUT_PENDING_EXECUTING: z.coerce.number().int().default(60_000),
    RUN_ENGINE_TIMEOUT_PENDING_CANCEL: z.coerce.number().int().default(60_000),
    RUN_ENGINE_TIMEOUT_EXECUTING: z.coerce.number().int().default(300_000), // 5 minutes
    RUN_ENGINE_TIMEOUT_EXECUTING_WITH_WAITPOINTS: z.coerce.number().int().default(300_000), // 5 minutes
    RUN_ENGINE_TIMEOUT_SUSPENDED: z.coerce
      .number()
      .int()
      .default(60_000 * 10),
    RUN_ENGINE_DEBUG_WORKER_NOTIFICATIONS: BoolEnv.default(false),
    RUN_ENGINE_PARENT_QUEUE_LIMIT: z.coerce.number().int().default(1000),
    RUN_ENGINE_CONCURRENCY_LIMIT_BIAS: z.coerce.number().default(0.75),
    RUN_ENGINE_AVAILABLE_CAPACITY_BIAS: z.coerce.number().default(0.3),
    RUN_ENGINE_QUEUE_AGE_RANDOMIZATION_BIAS: z.coerce.number().default(0.25),
    RUN_ENGINE_REUSE_SNAPSHOT_COUNT: z.coerce.number().int().default(0),
    RUN_ENGINE_MAXIMUM_ENV_COUNT: z.coerce.number().int().optional(),
    RUN_ENGINE_RUN_QUEUE_SHARD_COUNT: z.coerce.number().int().default(4),
    // Queue metrics ingestion (Redis Stream -> ClickHouse). The runtime on/off is the
    // `queue_metrics:enabled` Redis key; these gate emitter construction + consumer boot.
    QUEUE_METRICS_EMIT_ENABLED: z.string().default("0"),
    QUEUE_METRICS_CONSUMER_ENABLED: z.string().default("0"),
    QUEUE_METRICS_STREAM_SHARD_COUNT: z.coerce.number().int().default(4),
    QUEUE_METRICS_CONSUMER_BATCH_SIZE: z.coerce.number().int().default(1000),
    // Counter stream (exact counts, loss-intolerant). Unset host => the run-queue Redis;
    // set it to a dedicated instance so counter backlog never competes with the run queue.
    QUEUE_METRICS_REDIS_HOST: z.string().optional(),
    QUEUE_METRICS_REDIS_PORT: z.coerce.number().optional(),
    QUEUE_METRICS_REDIS_USERNAME: z.string().optional(),
    QUEUE_METRICS_REDIS_PASSWORD: z.string().optional(),
    QUEUE_METRICS_REDIS_TLS_DISABLED: z.string().default(process.env.REDIS_TLS_DISABLED ?? "false"),
    // Default depends on where the stream lives: see metricsDefinition() in
    // queueMetrics.server.ts (2M on the shared run-queue Redis, 8M on a dedicated one).
    QUEUE_METRICS_COUNTER_STREAM_MAXLEN: z.coerce.number().int().optional(),
    // TTL (seconds) on the per-(queue,op) cumulative odometer key, refreshed on every write.
    // Idle-past-TTL queues purge and self-heal (restart from 1) on return; default 7 days.
    QUEUE_METRICS_COUNTER_ODOMETER_TTL_SECONDS: z.coerce.number().int().default(604_800),
    // Per-env distinct queue_name cap (0 = unlimited); overflow maps to "__overflow__".
    QUEUE_METRICS_MAX_QUEUE_NAMES_PER_ENV: z.coerce.number().int().default(1000),
    QUEUE_METRICS_MAX_CONCURRENCY_KEYS_PER_QUEUE: z.coerce.number().int().default(10_000),
    // Fraction (0..1) of ops that emit a gauge; counters are never sampled. Dial below 1
    // only if EngineCPU is too high in slow-path-heavy regions (hurts low-traffic queues).
    QUEUE_METRICS_GAUGE_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(1),
    /**
     * Lists the queue-metrics tables in the Query page, its schema docs, the schema API and the
     * AI query context. Off by default so the tables are not advertised before ingestion is
     * enabled. Listing only: a query naming one of these tables still runs either way.
     */
    QUEUE_METRICS_QUERY_TABLES_VISIBLE: z.string().default("0"),
    RUN_ENGINE_WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().default(60_000),
    RUN_ENGINE_RETRY_WARM_START_THRESHOLD_MS: z.coerce.number().int().default(30_000),
    RUN_ENGINE_PROCESS_WORKER_QUEUE_DEBOUNCE_MS: z.coerce.number().int().default(200),
    RUN_ENGINE_DEQUEUE_BLOCKING_TIMEOUT_SECONDS: z.coerce.number().int().default(10),
    RUN_ENGINE_DEQUEUE_DISABLED_WORKER_QUEUES: z.string().optional(),
    // JSON map of worker-group IDs to allowed v2 subscriptions. Unlisted groups are denied.
    RUN_ENGINE_WORKER_QUEUE_SUBSCRIPTIONS: WorkerQueueSubscriptionPolicyEnv,
    // Comma-separated worker-group IDs that carry container and compute consumers side by side. A
    // MICROVM group must be listed here to consume the container lanes its allowlist names.
    RUN_ENGINE_MIXED_RUNTIME_WORKER_GROUPS: z
      .string()
      .default("")
      .transform((raw) =>
        raw
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean)
      ),
    RUN_ENGINE_MASTER_QUEUE_CONSUMERS_INTERVAL_MS: z.coerce.number().int().default(1000),
    // Off by default. Enable on a single service (e.g. the engine worker) so only one
    // instance reports worker queue length, rather than every replica.
    RUN_ENGINE_WORKER_QUEUE_OBSERVER_ENABLED: z.string().default("0"),
    // Per-script run queue metrics (runqueue.script.*, runqueue.dequeue.wait). Wraps every
    // run queue Lua call, so it is off unless enabled.
    RUN_ENGINE_RUN_QUEUE_SCRIPT_METRICS_ENABLED: z.string().default("0"),
    RUN_ENGINE_WORKER_QUEUE_OBSERVER_INTERVAL_MS: z.coerce.number().int().default(30_000),
    // Comma-separated cloud providers to exclude from worker queue length observation.
    RUN_ENGINE_WORKER_QUEUE_OBSERVER_EXCLUDED_CLOUD_PROVIDERS: z.string().default("digitalocean"),
    RUN_ENGINE_MASTER_QUEUE_COOLOFF_PERIOD_MS: z.coerce.number().int().default(10_000),
    RUN_ENGINE_MASTER_QUEUE_COOLOFF_COUNT_THRESHOLD: z.coerce.number().int().default(10),
    RUN_ENGINE_MASTER_QUEUE_CONSUMER_DEQUEUE_COUNT: z.coerce.number().int().default(10),
    RUN_ENGINE_CONCURRENCY_SWEEPER_SCAN_SCHEDULE: z.string().optional(),
    RUN_ENGINE_CONCURRENCY_SWEEPER_PROCESS_MARKED_SCHEDULE: z.string().optional(),
    RUN_ENGINE_CONCURRENCY_SWEEPER_SCAN_JITTER_IN_MS: z.coerce.number().int().optional(),
    RUN_ENGINE_CONCURRENCY_SWEEPER_PROCESS_MARKED_JITTER_IN_MS: z.coerce.number().int().optional(),
    // Blank or 0 means the engine default of 1000; clamped to 1..10000 in RunQueue.
    RUN_ENGINE_CONCURRENCY_SWEEPER_SCAN_COUNT: OptionalLimitEnv,
    /** Fallback for the strandedRunReclaimEnabled global flag. Off unless "1". */
    RUN_ENGINE_STRANDED_RUN_RECLAIM_ENABLED: z.string().default("0"),
    /** A stranded run older than this is failed instead of requeued. Blank or 0: the default, 30 days. */
    RUN_ENGINE_STRANDED_RUN_MAX_AGE_MS: OptionalLimitEnv,
    /** Fallback for the blockingPopPoolPercent global flag: "1" is 100, anything else 0. */
    RUN_ENGINE_BLOCKING_POP_POOL_ENABLED: z.string().default("0"),
    /** Fallback for the blockingPopDeadlineEnabled global flag. Off unless "1". */
    RUN_ENGINE_BLOCKING_POP_DEADLINE_ENABLED: z.string().default("0"),

    // TTL System settings for automatic run expiration
    RUN_ENGINE_TTL_SYSTEM_DISABLED: BoolEnv.default(false),
    RUN_ENGINE_TTL_SYSTEM_SHARD_COUNT: z.coerce.number().int().optional(),
    RUN_ENGINE_TTL_SYSTEM_POLL_INTERVAL_MS: z.coerce.number().int().default(1_000),
    RUN_ENGINE_TTL_SYSTEM_BATCH_SIZE: z.coerce.number().int().default(100),
    RUN_ENGINE_TTL_WORKER_CONCURRENCY: z.coerce.number().int().default(1),
    RUN_ENGINE_TTL_WORKER_BATCH_MAX_SIZE: z.coerce.number().int().default(50),
    RUN_ENGINE_TTL_CONSUMERS_DISABLED: BoolEnv.default(false),
    RUN_ENGINE_TTL_WORKER_BATCH_MAX_WAIT_MS: z.coerce.number().int().default(5_000),

    /** Optional TTL for runs that don't set one (e.g. "7d"). Falls back to
     *  RUN_ENGINE_DEFAULT_MAX_TTL when unset, and is clamped to it. */
    RUN_ENGINE_DEFAULT_TTL: z.string().optional(),
    /** Optional maximum TTL for all runs (e.g. "14d"). Runs with a larger TTL are clamped. */
    RUN_ENGINE_DEFAULT_MAX_TTL: z.string().optional(),

    RUN_ENGINE_RUN_LOCK_DURATION: z.coerce.number().int().default(5000),
    RUN_ENGINE_RUN_LOCK_AUTOMATIC_EXTENSION_THRESHOLD: z.coerce.number().int().default(1000),
    RUN_ENGINE_RUN_LOCK_MAX_RETRIES: z.coerce.number().int().default(10),
    RUN_ENGINE_RUN_LOCK_BASE_DELAY: z.coerce.number().int().default(100),
    RUN_ENGINE_RUN_LOCK_MAX_DELAY: z.coerce.number().int().default(3000),
    RUN_ENGINE_RUN_LOCK_BACKOFF_MULTIPLIER: z.coerce.number().default(1.8),
    RUN_ENGINE_RUN_LOCK_JITTER_FACTOR: z.coerce.number().default(0.15),
    RUN_ENGINE_RUN_LOCK_MAX_TOTAL_WAIT_TIME: z.coerce.number().int().default(15000),

    RUN_ENGINE_SUSPENDED_HEARTBEAT_RETRIES_MAX_COUNT: z.coerce.number().int().default(12),
    RUN_ENGINE_SUSPENDED_HEARTBEAT_RETRIES_MAX_DELAY_MS: z.coerce
      .number()
      .int()
      .default(60_000 * 60 * 6),
    RUN_ENGINE_SUSPENDED_HEARTBEAT_RETRIES_INITIAL_DELAY_MS: z.coerce
      .number()
      .int()
      .default(60_000),
    RUN_ENGINE_SUSPENDED_HEARTBEAT_RETRIES_FACTOR: z.coerce.number().default(2),

    /**
     * Optional ceiling on how long a debounced run can be pushed back, measured from the first
     * trigger. Unset by default: a continuously triggered debounce key is pushed back for as
     * long as the triggers keep coming, and `debounce.maxDelay` on the trigger is the only
     * bound. Setting this applies a ceiling to every debounced run that does not carry its own
     * `maxDelay`, and any `delay` at or above it is rejected at trigger time. It is a default
     * rather than an enforced limit: a trigger that sets `maxDelay` uses that value even when it
     * is longer than this. `0` and blank both mean no ceiling.
     */
    RUN_ENGINE_MAXIMUM_DEBOUNCE_DURATION_MS: OptionalLimitEnv,

    /**
     * Bucket size in milliseconds used to quantize the newly computed `delayUntil`
     * in the debounce system. Quantization collapses concurrent triggers on the
     * same hot debounce key onto the same target time so the unlocked fast-path
     * skip is effective. Set to 0 to disable. Default: 1000ms (1s).
     */
    RUN_ENGINE_DEBOUNCE_QUANTIZE_NEW_DELAY_UNTIL_MS: z.coerce.number().int().min(0).default(1000),

    /**
     * Whether the unlocked fast-path skip is enabled in the debounce system.
     * Acts as a kill switch in case the fast-path needs to be disabled in
     * production without a redeploy. Default: "1" (enabled).
     */
    RUN_ENGINE_DEBOUNCE_FAST_PATH_SKIP_ENABLED: z.string().default("1"),

    RUN_ENGINE_WORKER_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    RUN_ENGINE_WORKER_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    RUN_ENGINE_WORKER_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    RUN_ENGINE_WORKER_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    RUN_ENGINE_WORKER_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    RUN_ENGINE_WORKER_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    RUN_ENGINE_WORKER_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),

    RUN_ENGINE_RUN_QUEUE_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    RUN_ENGINE_RUN_QUEUE_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    RUN_ENGINE_RUN_QUEUE_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    RUN_ENGINE_RUN_QUEUE_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    RUN_ENGINE_RUN_QUEUE_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    RUN_ENGINE_RUN_QUEUE_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    RUN_ENGINE_RUN_QUEUE_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),

    // Infrastructure endpoint only. Modes and organization overrides are polled feature flags.
    RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: z.string().optional(),
    // "1" registers the MemoryDB run store on a process with split mode, the snapshot store URL and
    // both run-ops URLs; anything else leaves it unregistered. Set it on every service at once, with
    // RUN_REPLICATION_MEMORYDB_ENABLED=1 on the replication processes in the same task revision.
    // Unsetting it while MemoryDB runs exist leaves them unreachable until it is set again.
    RUN_ENGINE_MEMORYDB_RUN_STORE_ENABLED: z.string().default("0"),
    // Infrastructure only; the global/org waitpointStoreEnabled flag owns activation.
    RUN_ENGINE_WAITPOINT_STORE_REDIS_URL: z.string().optional(),
    // How long completed waitpoints (and finished runs' waitpoint state) stay in the waitpoint
    // store. Keep it at least RUN_ENGINE_SNAPSHOT_STORE_COMPLETED_TTL_MS, so a run that can
    // still read its snapshots also finds its waitpoints.
    RUN_ENGINE_WAITPOINT_STORE_COMPLETED_TTL_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(24 * 60 * 60 * 1_000),
    // How long an organization's feature flags, read from the replica for the waitpoint store,
    // checkpoint store and snapshot store flags, are reused per process. 0 disables caching.
    RUN_ENGINE_ORG_FLAGS_CACHE_MS: z.coerce.number().int().min(0).default(5000),
    // How many organizations' flags that cache holds per process; the oldest goes first.
    RUN_ENGINE_ORG_FLAGS_CACHE_MAX_ENTRIES: z.coerce.number().int().min(1).default(10_000),
    // How long after a waitpoint or checkpoint store flag change every process keeps serving the
    // previous value. Must exceed RUN_ENGINE_ORG_FLAGS_CACHE_MS plus GLOBAL_FLAGS_RELOAD_INTERVAL_MS
    // plus replica lag, so every process switches together. Other graced flags use
    // RUN_OPS_MINT_FLIP_GRACE_MS.
    RUN_ENGINE_STORE_FLAGS_GRACE_MS: z.coerce.number().int().min(0).default(15_000),
    // How long a finished run's snapshot state stays in the store. Redis-primary runs fail closed
    // after it expires.
    RUN_ENGINE_SNAPSHOT_STORE_COMPLETED_TTL_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(4 * 24 * 60 * 60 * 1_000),
    // How long a run moved to the archive stays readable in the in-memory run store.
    RUN_ENGINE_ACTIVE_RUN_STORE_OVERLAP_TTL_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(60 * 60 * 1_000),
    // Background sweep that resolves snapshot units left pending by an interrupted transition
    // (see snapshotRecoveryWorker.server.ts). Inert without RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL.
    // Off unless set to "1": enable it on one background replica. Several replicas with it on are
    // safe: a single fleet lease in the snapshot cluster lets only one of them scan at a time.
    RUN_ENGINE_SNAPSHOT_RECOVERY_SWEEP_ENABLED: z.string().default("0"),
    // How often the sweep scans all pending partitions. The fleet lease TTL is derived from it.
    RUN_ENGINE_SNAPSHOT_RECOVERY_SWEEP_INTERVAL_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(30_000),

    RUN_ENGINE_RUN_LOCK_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    RUN_ENGINE_RUN_LOCK_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    RUN_ENGINE_RUN_LOCK_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    RUN_ENGINE_RUN_LOCK_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    RUN_ENGINE_RUN_LOCK_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    RUN_ENGINE_RUN_LOCK_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    RUN_ENGINE_RUN_LOCK_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),

    RUN_ENGINE_DEV_PRESENCE_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    RUN_ENGINE_DEV_PRESENCE_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    RUN_ENGINE_DEV_PRESENCE_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    RUN_ENGINE_DEV_PRESENCE_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    RUN_ENGINE_DEV_PRESENCE_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    RUN_ENGINE_DEV_PRESENCE_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    RUN_ENGINE_DEV_PRESENCE_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),

    //API Rate limiting
    /**
     * @example "60s"
     * @example "1m"
     * @example "1h"
     * @example "1d"
     * @example "1000ms"
     * @example "1000s"
     */
    RUN_ENGINE_RATE_LIMIT_REFILL_INTERVAL: z.string().default("10s"), // refill 250 tokens every 10 seconds
    RUN_ENGINE_RATE_LIMIT_MAX: z.coerce.number().int().default(1200), // allow bursts of 750 requests
    RUN_ENGINE_RATE_LIMIT_REFILL_RATE: z.coerce.number().int().default(400), // refix 250 tokens every 10 seconds
    RUN_ENGINE_RATE_LIMIT_REQUEST_LOGS_ENABLED: z.string().default("0"),
    RUN_ENGINE_RATE_LIMIT_REJECTION_LOGS_ENABLED: z.string().default("1"),
    RUN_ENGINE_RATE_LIMIT_LIMITER_LOGS_ENABLED: z.string().default("0"),

    RUN_ENGINE_RELEASE_CONCURRENCY_ENABLED: z.string().default("0"),
    RUN_ENGINE_RELEASE_CONCURRENCY_DISABLE_CONSUMERS: z.string().default("0"),
    RUN_ENGINE_RELEASE_CONCURRENCY_MAX_TOKENS_RATIO: z.coerce.number().default(1),
    RUN_ENGINE_RELEASE_CONCURRENCY_RELEASINGS_MAX_AGE: z.coerce
      .number()
      .int()
      .default(60_000 * 30),
    RUN_ENGINE_RELEASE_CONCURRENCY_RELEASINGS_POLL_INTERVAL: z.coerce
      .number()
      .int()
      .default(60_000),
    RUN_ENGINE_RELEASE_CONCURRENCY_MAX_RETRIES: z.coerce.number().int().default(3),
    RUN_ENGINE_RELEASE_CONCURRENCY_CONSUMERS_COUNT: z.coerce.number().int().default(1),
    RUN_ENGINE_RELEASE_CONCURRENCY_POLL_INTERVAL: z.coerce.number().int().default(500),
    RUN_ENGINE_RELEASE_CONCURRENCY_BATCH_SIZE: z.coerce.number().int().default(10),

    RUN_ENGINE_WORKER_ENABLED: z.string().default("1"),
    RUN_ENGINE_WORKER_LOG_LEVEL: z.enum(["log", "error", "warn", "info", "debug"]).default("info"),
    RUN_ENGINE_RUN_QUEUE_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),
    RUN_ENGINE_TOTAL_CONCURRENCY_LIMITS_ENABLED: z.string().default("1"),
    RUN_ENGINE_QUEUE_GATES_ENABLED: z.string().default("0"),
    RUN_ENGINE_CONCURRENCY_KEY_LIMITS_ENABLED: z.string().default("0"),
    RUN_ENGINE_QUEUE_RECONCILE_ENABLED: z.string().default("1"),
    RUN_ENGINE_QUEUE_RECONCILE_SCAN_COUNT: z.coerce.number().int().positive().default(100),
    RUN_ENGINE_QUEUE_RECONCILE_LOCK_TTL_SECONDS: z.coerce.number().int().positive().default(10),
    RUN_ENGINE_QUEUE_RECONCILE_MAX_PASSES_PER_DEQUEUE: z.coerce.number().int().min(0).default(2),
    /** Read past gate-blocked sub-queues at dequeue. Applies to the concurrency-key dequeue. */
    RUN_ENGINE_QUEUE_GATE_SKIP_AHEAD_ENABLED: z.string().default("0"),
    RUN_ENGINE_QUEUE_GATE_SKIP_AHEAD_READ_MULTIPLIER: z.coerce
      .number()
      .int()
      .min(2)
      .max(20)
      .default(10),
    // Gate parking (needs skip-ahead) is switched by the gateParkEnabled global flag; this is
    // how many parked sub-queues a queue re-reads a second.
    RUN_ENGINE_QUEUE_GATE_PARK_RECHECKS_PER_SECOND: z.coerce
      .number()
      .int()
      .min(1)
      .max(10_000)
      .default(50),
    RUN_ENGINE_TREAT_PRODUCTION_EXECUTION_STALLS_AS_OOM: z.string().default("0"),
    // The microVM lane reports its OOM kills, so its stalls need not be guessed to be one.
    RUN_ENGINE_MICROVM_EXECUTION_STALLS_AS_OOM_DISABLED: z.string().default("0"),
    // Fallback for the deploymentStatusMode global flag: how dequeue treats a run whose
    // deployment hasn't finished deploying (off, shadow = log and count only, enforce).
    RUN_ENGINE_DEPLOYMENT_STATUS_MODE: z.enum(["off", "shadow", "enforce"]).default("shadow"),
    // When on, the worker continue route answers temporary database errors with 503 and a busy run
    // lock with 409, which the supervisor keeps retrying, instead of a 422 that aborts the run.
    RUN_ENGINE_CONTINUE_RETRYABLE_ERRORS_ENABLED: BoolEnv.default(false),
    RUN_ENGINE_READ_REPLICA_SNAPSHOTS_SINCE_ENABLED: z.string().default("0"),
    RUN_ENGINE_SNAPSHOTS_SINCE_REPLICA_RETRY_MIN_MS: z.coerce.number().int().default(50),
    RUN_ENGINE_SNAPSHOTS_SINCE_REPLICA_RETRY_MAX_MS: z.coerce.number().int().default(200),
    RUN_ENGINE_DEBOUNCE_USE_REPLICA_FOR_FAST_PATH_READ: z.string().default("0"),

    /** How long should the presence ttl last */
    DEV_PRESENCE_SSE_TIMEOUT: z.coerce.number().int().default(30_000),
    DEV_PRESENCE_TTL_MS: z.coerce.number().int().default(5_000),
    DEV_PRESENCE_POLL_MS: z.coerce.number().int().default(1_000),
    /** How many ms to wait until dequeuing again, if there was a run last time */
    DEV_DEQUEUE_INTERVAL_WITH_RUN: z.coerce.number().int().default(250),
    /** How many ms to wait until dequeuing again, if there was no run last time */
    DEV_DEQUEUE_INTERVAL_WITHOUT_RUN: z.coerce.number().int().default(1_000),
    /** The max number of runs per API call that we'll dequeue in DEV */
    DEV_DEQUEUE_MAX_RUNS_PER_PULL: z.coerce.number().int().default(10),

    /** The maximum concurrent local run processes executing at once in dev. This is a hard limit */
    DEV_MAX_CONCURRENT_RUNS: z.coerce.number().int().optional(),

    /** The CLI should connect to this for dev runs */
    DEV_ENGINE_URL: z.string().default(process.env.APP_ORIGIN ?? "http://localhost:3030"),

    COMMON_WORKER_ENABLED: z.string().default(process.env.WORKER_ENABLED ?? "true"),
    COMMON_WORKER_CONCURRENCY_WORKERS: z.coerce.number().int().default(2),
    COMMON_WORKER_CONCURRENCY_TASKS_PER_WORKER: z.coerce.number().int().default(10),
    COMMON_WORKER_POLL_INTERVAL: z.coerce.number().int().default(1000),
    COMMON_WORKER_IMMEDIATE_POLL_INTERVAL: z.coerce.number().int().default(50),
    COMMON_WORKER_CONCURRENCY_LIMIT: z.coerce.number().int().default(50),
    COMMON_WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().default(60_000),
    COMMON_WORKER_LOG_LEVEL: z.enum(["log", "error", "warn", "info", "debug"]).default("info"),

    COMMON_WORKER_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    COMMON_WORKER_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    COMMON_WORKER_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    COMMON_WORKER_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    COMMON_WORKER_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    COMMON_WORKER_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    COMMON_WORKER_REDIS_TLS_DISABLED: z.string().default(process.env.REDIS_TLS_DISABLED ?? "false"),
    COMMON_WORKER_REDIS_CLUSTER_MODE_ENABLED: z.string().default("0"),

    // Requires consumers configured for scheduled queues. Never applies to development.
    TRIGGER_WORKER_QUEUE_SCHEDULED_SPLIT_ENABLED: z.string().default("0"),
    // Controls new assignments only; existing v2 runs retain their routing.
    TRIGGER_WORKER_QUEUE_V2_ENABLED: z.string().default("0"),
    TRIGGER_WORKER_QUEUE_LEGACY_ON_V2: z
      .string()
      .default("")
      .transform((raw) =>
        raw
          .split(",")
          .map((queue) => queue.trim())
          .filter(Boolean)
      ),

    TRIGGER_MOLLIFIER_ENABLED: z.string().default("0"),
    // Separate switch for the drainer (consumer side) so it can be split
    // off onto a dedicated worker service. Unset → inherits
    // TRIGGER_MOLLIFIER_ENABLED, so single-container self-hosters don't have to
    // flip two switches. Multi-replica drainers are correct — `popAndMarkDraining`
    // is an atomic RPOP + status flip in one Lua call, so only one replica
    // can win any given entry — but inefficient: polling load (SMEMBERS +
    // per-env scans) multiplies by N, and `TRIGGER_MOLLIFIER_DRAIN_CONCURRENCY`
    // is per-process so engine load also multiplies. Splitting the drainer
    // onto a dedicated worker keeps that traffic off the request-serving
    // replicas. `TRIGGER_MOLLIFIER_ENABLED` is still the master kill switch;
    // setting this to "1" while `TRIGGER_MOLLIFIER_ENABLED` is "0" is a
    // no-op because the gate-side singleton refuses to construct a buffer
    // when the system is off.
    TRIGGER_MOLLIFIER_DRAINER_ENABLED: z
      .string()
      .default(process.env.TRIGGER_MOLLIFIER_ENABLED ?? "0"),
    TRIGGER_MOLLIFIER_SHADOW_MODE: z.string().default("0"),
    TRIGGER_MOLLIFIER_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    TRIGGER_MOLLIFIER_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    TRIGGER_MOLLIFIER_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    TRIGGER_MOLLIFIER_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    TRIGGER_MOLLIFIER_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),
    TRIGGER_MOLLIFIER_TRIP_WINDOW_MS: z.coerce.number().int().positive().default(200),
    TRIGGER_MOLLIFIER_TRIP_THRESHOLD: z.coerce.number().int().positive().default(100),
    TRIGGER_MOLLIFIER_HOLD_MS: z.coerce.number().int().positive().default(500),
    TRIGGER_MOLLIFIER_DRAIN_CONCURRENCY: z.coerce.number().int().positive().default(50),
    TRIGGER_MOLLIFIER_DRAIN_MAX_ATTEMPTS: z.coerce.number().int().positive().default(3),
    TRIGGER_MOLLIFIER_DRAIN_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
    TRIGGER_MOLLIFIER_DRAIN_MAX_ORGS_PER_TICK: z.coerce.number().int().positive().default(500),
    // Per-env per-tick pop cap. The drainer rotates one env per org per
    // tick; this bounds how many entries it pops from that env before
    // dispatching them through the shared `DRAIN_CONCURRENCY`-bounded
    // limiter. Default matches `DRAIN_CONCURRENCY` so a single-env burst
    // uses the full handler-parallelism budget — for 20k buffered on one
    // env this is the difference between ~17m (one-pop-per-tick × ~50ms)
    // and ~20s (400 ticks × concurrent engine.trigger). Org/env fairness
    // is preserved because the per-tick env selection is unchanged; only
    // the in-env pop count grows.
    TRIGGER_MOLLIFIER_DRAIN_BATCH_SIZE: z.coerce.number().int().positive().default(50),
    // Periodic sweep that scans buffer queue LISTs for entries whose
    // dwell exceeds the stale threshold. Independent of the drainer —
    // its job is exactly to make a stuck/offline drainer visible to
    // ops. Defaults: explicitly opt-in (a separate kill switch from
    // the mollifier itself), run every 5 minutes, alert on anything
    // that's been dwelling for 5+ minutes (matches the sweep interval
    // — "anything still here when we check" is the simplest threshold
    // that converges).
    //
    // The sweep was previously defaulting to inherit
    // `TRIGGER_MOLLIFIER_ENABLED`, which meant any deployment already
    // running with the mollifier on would auto-start the sweep worker
    // on upgrade — turning on new background load with no explicit
    // rollout step. Hard-defaulting to "0" preserves the intent of
    // exposing the sweep as a separate switch.
    TRIGGER_MOLLIFIER_STALE_SWEEP_ENABLED: z.string().default("0"),
    TRIGGER_MOLLIFIER_STALE_SWEEP_INTERVAL_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(5 * 60_000),
    TRIGGER_MOLLIFIER_STALE_SWEEP_THRESHOLD_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(5 * 60_000),
    // Bounds for one stale-sweep pass (see mollifierStaleSweep.server.ts).
    // Max entries scanned per env and max orgs visited per tick — together
    // they cap the Redis traffic / wall-time of a single sweep pass.
    TRIGGER_MOLLIFIER_STALE_SWEEP_MAX_ENTRIES_PER_ENV: z.coerce
      .number()
      .int()
      .positive()
      .default(1000),
    TRIGGER_MOLLIFIER_STALE_SWEEP_MAX_ORGS_PER_PASS: z.coerce
      .number()
      .int()
      .positive()
      .default(100),

    // --- Mollifier buffer internals (wired into MollifierBuffer in
    // mollifierBuffer.server.ts). ---
    // Grace TTL applied to the entry hash on drainer ack so direct reads
    // (retrieve, trace) have a safety net while PG replica lag settles.
    TRIGGER_MOLLIFIER_ACK_GRACE_TTL_SECONDS: z.coerce.number().int().positive().default(30),
    // ioredis per-request retry limit on the buffer's Redis client.
    TRIGGER_MOLLIFIER_REDIS_MAX_RETRIES_PER_REQUEST: z.coerce.number().int().positive().default(20),
    // ioredis reconnect backoff envelope for the buffer client: the base
    // grows by `STEP_MS` per attempt, capped at `MAX_MS`, then equal-jittered.
    TRIGGER_MOLLIFIER_REDIS_RECONNECT_STEP_MS: z.coerce.number().int().positive().default(50),
    TRIGGER_MOLLIFIER_REDIS_RECONNECT_MAX_MS: z.coerce.number().int().positive().default(1000),

    // --- Mollifier drainer loop internals (wired into MollifierDrainer in
    // mollifierDrainer.server.ts). ---
    // Tick gap when a tick drained nothing; under backlog ticks run back-to-back.
    TRIGGER_MOLLIFIER_DRAIN_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(100),
    // Cap on the drainer's exponential backoff after consecutive runOnce errors.
    TRIGGER_MOLLIFIER_DRAIN_MAX_BACKOFF_MS: z.coerce.number().int().positive().default(5_000),
    // Floor for the drainer's backoff base (so a tiny poll interval doesn't
    // collapse the backoff to near-zero during a sustained outage).
    TRIGGER_MOLLIFIER_DRAIN_BACKOFF_FLOOR_MS: z.coerce.number().int().positive().default(100),
    // Required margin between the drainer's shutdown deadline and
    // GRACEFUL_SHUTDOWN_TIMEOUT; boot fails loud if the timeout leaves less.
    TRIGGER_MOLLIFIER_DRAIN_SHUTDOWN_MARGIN_MS: z.coerce.number().int().positive().default(1_000),

    // How often the draining-tracker ZSET cardinality is polled into the gauge.
    TRIGGER_MOLLIFIER_DRAINING_GAUGE_INTERVAL_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(15_000),

    // --- Pre-gate idempotency claim (idempotencyClaim.server.ts). ---
    // TTL on the claim key (and the upper clamp on the customer-derived
    // claim TTL), how long a waiter blocks before timing out, and the
    // waiter poll interval.
    TRIGGER_MOLLIFIER_CLAIM_TTL_SECONDS: z.coerce.number().int().positive().default(30),
    // Pipeline floor: the claim never shrinks below this even for a short customer key TTL, so it
    // can't expire mid-pipeline and let a loser re-claim (cross-DB duplicate under the split).
    TRIGGER_MOLLIFIER_CLAIM_MIN_TTL_SECONDS: z.coerce.number().int().positive().default(5),
    TRIGGER_MOLLIFIER_CLAIM_WAIT_MS: z.coerce.number().int().positive().default(5_000),
    TRIGGER_MOLLIFIER_CLAIM_POLL_MS: z.coerce.number().int().positive().default(25),

    // --- Buffered-run mutate-with-fallback wait loop (mutateWithFallback.server.ts). ---
    // Ceiling on the wait-for-materialisation loop, initial poll gap, the
    // backoff ceiling, and the exponential growth factor (a float).
    TRIGGER_MOLLIFIER_MUTATE_SAFETY_NET_MS: z.coerce.number().int().positive().default(2_000),
    TRIGGER_MOLLIFIER_MUTATE_POLL_STEP_MS: z.coerce.number().int().positive().default(20),
    TRIGGER_MOLLIFIER_MUTATE_MAX_POLL_STEP_MS: z.coerce.number().int().positive().default(250),
    TRIGGER_MOLLIFIER_MUTATE_BACKOFF_FACTOR: z.coerce.number().gt(1).default(1.7),

    // --- Buffered-run metadata CAS retry loop (applyMetadataMutation.server.ts). ---
    // Retry budget for concurrent metadata writers, and the jittered
    // conflict-backoff envelope: random in [0, base + attempt * step) ms.
    TRIGGER_MOLLIFIER_METADATA_MAX_RETRIES: z.coerce.number().int().positive().default(12),
    TRIGGER_MOLLIFIER_METADATA_BACKOFF_BASE_MS: z.coerce.number().int().positive().default(5),
    TRIGGER_MOLLIFIER_METADATA_BACKOFF_STEP_MS: z.coerce.number().int().positive().default(5),

    BATCH_TRIGGER_PROCESS_JOB_VISIBILITY_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .default(60_000 * 5), // 5 minutes

    BATCH_TRIGGER_CACHED_RUNS_CHECK_ENABLED: BoolEnv.default(false),

    BATCH_TRIGGER_WORKER_ENABLED: z.string().default(process.env.WORKER_ENABLED ?? "true"),
    BATCH_TRIGGER_WORKER_CONCURRENCY_WORKERS: z.coerce.number().int().default(2),
    BATCH_TRIGGER_WORKER_CONCURRENCY_TASKS_PER_WORKER: z.coerce.number().int().default(10),
    BATCH_TRIGGER_WORKER_POLL_INTERVAL: z.coerce.number().int().default(1000),
    BATCH_TRIGGER_WORKER_IMMEDIATE_POLL_INTERVAL: z.coerce.number().int().default(50),
    BATCH_TRIGGER_WORKER_CONCURRENCY_LIMIT: z.coerce.number().int().default(20),
    BATCH_TRIGGER_WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().default(60_000),
    BATCH_TRIGGER_WORKER_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),

    BATCH_TRIGGER_WORKER_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    BATCH_TRIGGER_WORKER_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    BATCH_TRIGGER_WORKER_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    BATCH_TRIGGER_WORKER_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    BATCH_TRIGGER_WORKER_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    BATCH_TRIGGER_WORKER_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    BATCH_TRIGGER_WORKER_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),
    BATCH_TRIGGER_WORKER_REDIS_CLUSTER_MODE_ENABLED: z.string().default("0"),

    // BatchQueue DRR settings (Run Engine v2)
    BATCH_QUEUE_DRR_QUANTUM: z.coerce.number().int().default(25),
    BATCH_QUEUE_MAX_DEFICIT: z.coerce.number().int().default(100),
    BATCH_QUEUE_CONSUMER_COUNT: z.coerce.number().int().default(3),
    BATCH_QUEUE_CONSUMER_INTERVAL_MS: z.coerce.number().int().default(50),
    BATCH_QUEUE_WORKER_ENABLED: BoolEnv.default(true),
    // Number of master queue shards for horizontal scaling
    BATCH_QUEUE_SHARD_COUNT: z.coerce.number().int().default(1),
    // Maximum queues to fetch from master queue per iteration
    BATCH_QUEUE_MASTER_QUEUE_LIMIT: z.coerce.number().int().default(1000),
    // Enable worker queue for two-stage processing (claim messages, push to worker queue, process from worker queue)
    BATCH_QUEUE_WORKER_QUEUE_ENABLED: BoolEnv.default(true),
    // Worker queue blocking timeout in seconds (for two-stage processing, only used when BATCH_QUEUE_WORKER_QUEUE_ENABLED is true)
    BATCH_QUEUE_WORKER_QUEUE_TIMEOUT_SECONDS: z.coerce.number().int().default(10),
    // Global rate limit: max items processed per second across all consumers
    // If not set, no global rate limiting is applied
    BATCH_QUEUE_GLOBAL_RATE_LIMIT: z.coerce.number().int().positive().optional(),
    // Max items in the worker queue before claiming pauses (protects visibility timeouts)
    // If not set, no depth limit is applied
    BATCH_QUEUE_WORKER_QUEUE_MAX_DEPTH: z.coerce.number().int().positive().optional(),
    // Total attempts for a batch item whose trigger keeps hitting a transient snapshot store
    // outage. Other failures stop at the regular 6 attempts. 16 retries for about 6 minutes.
    BATCH_QUEUE_INFRA_RETRY_MAX_ATTEMPTS: z.coerce.number().int().positive().default(16),

    ADMIN_WORKER_ENABLED: z.string().default(process.env.WORKER_ENABLED ?? "true"),
    ADMIN_WORKER_CONCURRENCY_WORKERS: z.coerce.number().int().default(2),
    ADMIN_WORKER_CONCURRENCY_TASKS_PER_WORKER: z.coerce.number().int().default(10),
    ADMIN_WORKER_POLL_INTERVAL: z.coerce.number().int().default(1000),
    ADMIN_WORKER_IMMEDIATE_POLL_INTERVAL: z.coerce.number().int().default(50),
    ADMIN_WORKER_CONCURRENCY_LIMIT: z.coerce.number().int().default(20),
    ADMIN_WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().default(60_000),
    ADMIN_WORKER_LOG_LEVEL: z.enum(["log", "error", "warn", "info", "debug"]).default("info"),

    ADMIN_WORKER_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    ADMIN_WORKER_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    ADMIN_WORKER_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    ADMIN_WORKER_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    ADMIN_WORKER_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    ADMIN_WORKER_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    ADMIN_WORKER_REDIS_TLS_DISABLED: z.string().default(process.env.REDIS_TLS_DISABLED ?? "false"),
    ADMIN_WORKER_REDIS_CLUSTER_MODE_ENABLED: z.string().default("0"),

    ALERTS_WORKER_ENABLED: z.string().default(process.env.WORKER_ENABLED ?? "true"),
    ALERTS_WORKER_CONCURRENCY_WORKERS: z.coerce.number().int().default(2),
    ALERTS_WORKER_CONCURRENCY_TASKS_PER_WORKER: z.coerce.number().int().default(10),
    ALERTS_WORKER_POLL_INTERVAL: z.coerce.number().int().default(1000),
    ALERTS_WORKER_IMMEDIATE_POLL_INTERVAL: z.coerce.number().int().default(100),
    ALERTS_WORKER_CONCURRENCY_LIMIT: z.coerce.number().int().default(50),
    ALERTS_WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().default(60_000),
    ALERTS_WORKER_LOG_LEVEL: z.enum(["log", "error", "warn", "info", "debug"]).default("info"),

    ALERTS_WORKER_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    ALERTS_WORKER_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    ALERTS_WORKER_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    ALERTS_WORKER_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    ALERTS_WORKER_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    ALERTS_WORKER_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    ALERTS_WORKER_REDIS_TLS_DISABLED: z.string().default(process.env.REDIS_TLS_DISABLED ?? "false"),
    ALERTS_WORKER_REDIS_CLUSTER_MODE_ENABLED: z.string().default("0"),

    // Uses the common worker's Redis under its own key prefix.
    DEPLOYMENT_CHECKS_WORKER_ENABLED: z.string().default(process.env.WORKER_ENABLED ?? "true"),
    DEPLOYMENT_CHECKS_WORKER_CONCURRENCY_WORKERS: z.coerce.number().int().default(1),
    DEPLOYMENT_CHECKS_WORKER_CONCURRENCY_TASKS_PER_WORKER: z.coerce.number().int().default(5),
    DEPLOYMENT_CHECKS_WORKER_CONCURRENCY_LIMIT: z.coerce.number().int().default(5),
    DEPLOYMENT_CHECKS_WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().default(300_000),
    DEPLOYMENT_CHECKS_WORKER_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),
    // A read-only role the checks assume, tagged with the project ref, to read the image they hand
    // the checker. Unset, checks run without supplying the image.
    DEPLOYMENT_CHECKS_ECR_ROLE_ARN: z.string().optional(),
    DEPLOYMENT_CHECKS_ECR_ROLE_EXTERNAL_ID: z.string().optional(),

    ALERT_ENGINE_WORKER_ENABLED: z.string().default(process.env.WORKER_ENABLED ?? "true"),
    ALERT_ENGINE_WORKER_CONCURRENCY_WORKERS: z.coerce.number().int().default(1),
    ALERT_ENGINE_WORKER_CONCURRENCY_TASKS_PER_WORKER: z.coerce.number().int().default(10),
    ALERT_ENGINE_WORKER_CONCURRENCY_LIMIT: z.coerce.number().int().default(10),
    ALERT_ENGINE_WORKER_POLL_INTERVAL_MS: z.coerce.number().int().default(1000),
    ALERT_ENGINE_WORKER_IMMEDIATE_POLL_INTERVAL_MS: z.coerce.number().int().default(100),
    ALERT_ENGINE_WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().default(60_000),
    ALERT_ENGINE_WORKER_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),
    ALERT_ENGINE_WORKER_DISTRIBUTION_WINDOW_SECONDS: z.coerce.number().int().positive().default(30),
    ALERT_ENGINE_WORKER_EVAL_VISIBILITY_TIMEOUT_MS: z.coerce.number().int().default(120_000),
    ALERT_ENGINE_WORKER_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    ALERT_ENGINE_WORKER_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    ALERT_ENGINE_WORKER_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    ALERT_ENGINE_WORKER_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    ALERT_ENGINE_WORKER_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    ALERT_ENGINE_WORKER_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    ALERT_ENGINE_WORKER_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),
    ALERT_ENGINE_WORKER_REDIS_CLUSTER_MODE_ENABLED: z.string().default("0"),

    BILLING_LIMIT_WORKER_ENABLED: z.string().default(process.env.WORKER_ENABLED ?? "true"),
    BILLING_LIMIT_WORKER_CONCURRENCY_WORKERS: z.coerce.number().int().default(2),
    BILLING_LIMIT_WORKER_CONCURRENCY_TASKS_PER_WORKER: z.coerce.number().int().default(10),
    BILLING_LIMIT_WORKER_POLL_INTERVAL: z.coerce.number().int().default(1000),
    BILLING_LIMIT_WORKER_IMMEDIATE_POLL_INTERVAL: z.coerce.number().int().default(50),
    BILLING_LIMIT_WORKER_CONCURRENCY_LIMIT: z.coerce.number().int().default(20),
    BILLING_LIMIT_WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().default(60_000),
    BILLING_LIMIT_WORKER_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),
    BILLING_LIMIT_RECONCILE_INTERVAL_MS: z.coerce.number().int().default(90_000),
    BILLING_LIMIT_WORKER_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    BILLING_LIMIT_WORKER_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    BILLING_LIMIT_WORKER_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    BILLING_LIMIT_WORKER_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    BILLING_LIMIT_WORKER_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),

    // Stable, non-secret input shared by every schedule calculator. Stored phases take precedence.
    SCHEDULE_PHASE_SEED: z.string().min(1).default("trigger.dev-schedule-phase-v1"),
    // New schedules without an explicit window get a 60-minute spread window.
    SCHEDULE_DEFAULT_WINDOW_ENABLED: BoolEnv.default(false),
    SCHEDULE_ENGINE_LOG_LEVEL: z.enum(["log", "error", "warn", "info", "debug"]).default("info"),
    SCHEDULE_WORKER_ENABLED: z.string().default(process.env.WORKER_ENABLED ?? "true"),
    SCHEDULE_WORKER_CONCURRENCY_WORKERS: z.coerce.number().int().default(2),
    SCHEDULE_WORKER_CONCURRENCY_TASKS_PER_WORKER: z.coerce.number().int().default(10),
    SCHEDULE_WORKER_POLL_INTERVAL: z.coerce.number().int().default(1000),
    SCHEDULE_WORKER_IMMEDIATE_POLL_INTERVAL: z.coerce.number().int().default(50),
    SCHEDULE_WORKER_CONCURRENCY_LIMIT: z.coerce.number().int().default(50),
    SCHEDULE_WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().default(30_000),
    SCHEDULE_WORKER_DISTRIBUTION_WINDOW_SECONDS: z.coerce.number().int().default(30),

    SCHEDULE_WORKER_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    SCHEDULE_WORKER_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    SCHEDULE_WORKER_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    SCHEDULE_WORKER_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    SCHEDULE_WORKER_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    SCHEDULE_WORKER_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    SCHEDULE_WORKER_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),
    SCHEDULE_WORKER_REDIS_CLUSTER_MODE_ENABLED: z.string().default("0"),

    WEBHOOK_ENGINE_LOG_LEVEL: z.enum(["log", "error", "warn", "info", "debug"]).default("info"),
    WEBHOOK_WORKER_ENABLED: z.string().default(process.env.WORKER_ENABLED ?? "true"),
    WEBHOOK_WORKER_CONCURRENCY_LIMIT: z.coerce.number().int().positive().default(20),
    WEBHOOK_WORKER_TENANT_CONCURRENCY: z.coerce.number().int().positive().default(100),
    WEBHOOK_WORKER_POLL_INTERVAL: z.coerce.number().int().default(1000),
    WEBHOOK_ENABLED: z.string().default("0"),

    // The webhooks Redis: a cluster (durable in production), reached through any node as a seed.
    // It holds the job queue, the ingest front gate, waiters and session append claims.
    WEBHOOK_REDIS_HOST: z.string().optional(),
    WEBHOOK_REDIS_PORT: z.coerce.number().optional(),
    WEBHOOK_REDIS_USERNAME: z.string().optional(),
    WEBHOOK_REDIS_PASSWORD: z.string().optional(),
    WEBHOOK_REDIS_TLS_DISABLED: z.string().default(process.env.REDIS_TLS_DISABLED ?? "false"),
    // The share of a primary's maxmemory past which ingest refuses deliveries whose jobs live on it.
    WEBHOOK_QUEUE_HIGH_WATER: z.coerce.number().positive().max(1).default(0.75),
    WEBHOOK_WAITER_MAX_PER_ENVIRONMENT: z.coerce.number().int().positive().default(1_000_000),
    WEBHOOK_WAITER_MAX_PER_ENDPOINT: z.coerce.number().int().positive().default(10_000),
    WEBHOOK_WAITER_MAX_SHAPES: z.coerce.number().int().positive().default(25),
    WEBHOOK_WAITER_COMPLETION_CHUNK_SIZE: z.coerce.number().int().positive().default(500),
    WEBHOOK_WAITER_COMPLETION_CONCURRENCY: z.coerce.number().int().positive().default(25),

    WEBHOOK_PARTITION_ENSURE_SCHEDULE: z.string().optional(),
    WEBHOOK_PARTITION_ENSURE_JITTER_MS: z.coerce.number().int().optional(),
    WEBHOOK_PARTITION_LOOKAHEAD_DAYS: z.coerce.number().int().default(10),
    WEBHOOK_DELIVERY_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
    WEBHOOK_DELIVERY_STORAGE_DAYS: z.coerce
      .number()
      .int()
      .default(30)
      .refine(
        (days) => webhookDeliveryRetentionClass(days) !== undefined,
        "WEBHOOK_DELIVERY_STORAGE_DAYS must be a delivery retention class (3, 7, 30, 90, 180 or 365)"
      ),

    WEBHOOK_INGRESS_ENABLED: z.string().default("1"),

    // Public origin for the webhook ingress URL shown to users / returned by the API. Defaults to the
    // API origin; set to a dedicated host (e.g. https://webhook.trigger.dev) when one is fronted.
    WEBHOOK_INGRESS_ORIGIN: z.string().optional(),
    WEBHOOK_INGRESS_BODY_SIZE_LIMIT_MB: z.coerce.number().int().default(1),
    OTLP_INGRESS_BODY_SIZE_LIMIT_MB: z.coerce.number().int().positive().default(64),
    // Body limit for every route without one of its own, and whether going over it is refused
    // (`enforce`) or only logged (`shadow`).
    INGRESS_BODY_SIZE_LIMIT_MB: z.coerce.number().int().positive().default(1),
    INGRESS_BODY_SIZE_LIMIT_MODE: z.enum(["shadow", "enforce"]).default("shadow"),
    WEBHOOK_INGRESS_RATE_LIMIT_WINDOW: z.string().default("10s"),
    WEBHOOK_INGRESS_RATE_LIMIT_TOKENS: z.coerce.number().int().default(100),
    // Per-environment ingress limit across all of its endpoints. A request costs one token per 64 KiB
    // of body, at least one.
    WEBHOOK_INGRESS_ENV_RATE_LIMIT_TOKENS: z.coerce.number().int().positive().default(3_000),
    WEBHOOK_INGRESS_ENV_RATE_LIMIT_WINDOW: z.string().default("10s"),
    // The most webhook job payload bytes one environment may have queued or in flight.
    WEBHOOK_QUEUED_PAYLOAD_BYTES_LIMIT: z.coerce
      .number()
      .int()
      .nonnegative()
      .default(1024 * 1024 * 1024),
    WEBHOOK_INGRESS_IP_RATE_LIMIT_WINDOW: z.string().default("10s"),
    WEBHOOK_INGRESS_IP_RATE_LIMIT_TOKENS: z.coerce.number().int().default(300),
    WEBHOOK_FRONT_GATE_DEFAULT_TTL_SECONDS: z.coerce
      .number()
      .int()
      .default(6 * 60 * 60),
    WEBHOOK_FRONT_GATE_MAX_TTL_SECONDS: z.coerce
      .number()
      .int()
      .default(6 * 60 * 60),

    TASK_EVENT_PARTITIONING_ENABLED: z.string().default("0"),
    TASK_EVENT_PARTITIONED_WINDOW_IN_SECONDS: z.coerce.number().int().default(60), // 1 minute

    DEPLOYMENTS_AUTORELOAD_POLL_INTERVAL_MS: z.coerce.number().int().default(5_000),
    DEPLOYMENTS_REDEPLOY_WINDOW_DAYS: z.coerce.number().int().positive().default(7),
    DEPLOYMENTS_BUILD_ENV_VARS_SWEEP_ENABLED: BoolEnv.default(true),
    DEPLOYMENTS_BUILD_ENV_VARS_SWEEP_SCHEDULE: z
      .string()
      .refine(isValidCronExpression, "must be a valid cron expression")
      .default("0 * * * *"),
    DEPLOYMENTS_BUILD_ENV_VARS_SWEEP_JITTER_MS: z.coerce
      .number()
      .int()
      .nonnegative()
      .default(60_000),
    DEPLOYMENTS_BUILD_ENV_VARS_SWEEP_BATCH_SIZE: z.coerce.number().int().positive().default(500),
    /** Emails owners before and when a dashboard-created personal access token expires. */
    PERSONAL_ACCESS_TOKEN_EXPIRY_EMAILS_ENABLED: BoolEnv.default(true),
    BULK_ACTION_AUTORELOAD_POLL_INTERVAL_MS: z.coerce.number().int().default(1_000),
    QUEUES_AUTORELOAD_POLL_INTERVAL_MS: z.coerce.number().int().default(5_000),

    SLACK_BOT_TOKEN: z.string().optional(),
    SLACK_SIGNUP_REASON_CHANNEL_ID: z.string().optional(),

    // BetterStack
    BETTERSTACK_API_KEY: z.string().optional(),
    BETTERSTACK_STATUS_PAGE_ID: z.string().optional(),

    RUN_REPLICATION_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    RUN_REPLICATION_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    RUN_REPLICATION_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    RUN_REPLICATION_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    RUN_REPLICATION_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    RUN_REPLICATION_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    RUN_REPLICATION_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),

    RUN_REPLICATION_CLICKHOUSE_URL: z.string().optional(),
    RUN_REPLICATION_ENABLED: z.string().default("0"),
    RUN_REPLICATION_SLOT_NAME: z.string().default("task_runs_to_clickhouse_v1"),
    RUN_REPLICATION_PUBLICATION_NAME: z.string().default("task_runs_to_clickhouse_v1_publication"),
    RUN_REPLICATION_MAX_FLUSH_CONCURRENCY: z.coerce.number().int().default(2),
    RUN_REPLICATION_FLUSH_INTERVAL_MS: z.coerce.number().int().default(1000),
    RUN_REPLICATION_FLUSH_BATCH_SIZE: z.coerce.number().int().default(100),
    RUN_REPLICATION_MAX_POISON_STRIPS_PER_BATCH: z.coerce.number().int().default(1),
    RUN_REPLICATION_LEADER_LOCK_TIMEOUT_MS: z.coerce.number().int().default(30_000),

    // Replication self-heals in-process: a lost stream or leader lock is retried
    // with backoff. These bound that. 0 (the default) retries forever, which is
    // right without a supervisor; set a budget where something can restart the
    // process (k8s, ECS, systemd) so an unrecoverable stream gets a clean slate
    // instead of retrying against a slot that is never coming back.
    RUN_REPLICATION_MAX_RESUBSCRIBE_ATTEMPTS: z.coerce.number().int().min(0).default(0),
    // Grace period before exiting, so the final logs can flush.
    RUN_REPLICATION_EXIT_DELAY_MS: z.coerce.number().int().min(0).default(5_000),
    // Capped at 255: POSIX masks the code to `code & 0xff`, so anything larger
    // could silently become 0 and read as a clean exit to a supervisor.
    RUN_REPLICATION_EXIT_CODE: z.coerce.number().int().min(0).max(255).default(1),
    RUN_REPLICATION_LEADER_LOCK_EXTEND_INTERVAL_MS: z.coerce.number().int().default(10_000),
    RUN_REPLICATION_ACK_INTERVAL_SECONDS: z.coerce.number().int().default(10),
    RUN_REPLICATION_LOG_LEVEL: z.enum(["log", "error", "warn", "info", "debug"]).default("info"),
    RUN_REPLICATION_CLICKHOUSE_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),
    RUN_REPLICATION_LEADER_LOCK_ADDITIONAL_TIME_MS: z.coerce.number().int().default(10_000),
    RUN_REPLICATION_LEADER_LOCK_RETRY_INTERVAL_MS: z.coerce.number().int().default(500),
    RUN_REPLICATION_WAIT_FOR_ASYNC_INSERT: z.string().default("0"),
    RUN_REPLICATION_KEEP_ALIVE_ENABLED: z.string().default("0"),
    RUN_REPLICATION_KEEP_ALIVE_IDLE_SOCKET_TTL_MS: z.coerce.number().int().optional(),
    RUN_REPLICATION_MAX_OPEN_CONNECTIONS: z.coerce.number().int().default(10),
    // Retry configuration for insert operations
    RUN_REPLICATION_INSERT_MAX_RETRIES: z.coerce.number().int().default(3),
    RUN_REPLICATION_INSERT_BASE_DELAY_MS: z.coerce.number().int().default(100),
    RUN_REPLICATION_INSERT_MAX_DELAY_MS: z.coerce.number().int().default(2000),
    RUN_REPLICATION_INSERT_STRATEGY: z.enum(["insert", "insert_async"]).default("insert"),
    RUN_REPLICATION_DISABLE_PAYLOAD_INSERT: z.string().default("0"),
    RUN_REPLICATION_DISABLE_ERROR_FINGERPRINTING: z.string().default("0"),

    // Connection URL for the LEGACY runs-replication source (the runs-CDC slot on the legacy runs DB, plus
    // the admin recovery route). Direct, not pooled: replication can't run over a pooler. Optional; unset ->
    // falls back to DATABASE_URL, so nothing changes today.
    RUN_REPLICATION_LEGACY_DATABASE_URL: z
      .string()
      .refine(isValidDatabaseUrl, "RUN_REPLICATION_LEGACY_DATABASE_URL is invalid")
      .optional(),

    // --- Run-ops DB split — second replication source (the NEW dedicated run-ops DB). ---
    // Cloud-only; only consulted when isSplitEnabled() is true. Self-host never sets these.
    // Connection URL for the run-ops DB used by the runs-replication source. Required when the split is
    // enabled (unset → boot fails via SplitReplicationMisconfiguredError, no silent fallback). Kept
    // separate from the app's RUN_OPS_DATABASE_URL: replication can't run over a pooler, so this is direct.
    RUN_REPLICATION_RUN_OPS_DATABASE_URL: z
      .string()
      .refine(isValidDatabaseUrl, "RUN_REPLICATION_RUN_OPS_DATABASE_URL is invalid")
      .optional(),
    RUN_REPLICATION_NEW_SLOT_NAME: z.string().default("task_runs_to_clickhouse_v2"),
    RUN_REPLICATION_NEW_PUBLICATION_NAME: z
      .string()
      .default("task_runs_to_clickhouse_v2_publication"),
    RUN_REPLICATION_NEW_ENABLED: z.string().default("0"),
    // Origin generations packed into _version via composeTaskRunVersion.
    // Legacy DB = 0, new dedicated run-ops DB = 1. Exposed as env so the mapping is auditable
    // per-deploy, but DEFAULTS encode the canonical legacy=0 / new=1 contract.
    RUN_REPLICATION_LEGACY_ORIGIN_GENERATION: z.coerce.number().int().default(0),
    RUN_REPLICATION_NEW_ORIGIN_GENERATION: z.coerce.number().int().default(1),
    // "1" builds the MemoryDB source at a replication process's boot; anything else leaves it off.
    RUN_REPLICATION_MEMORYDB_ENABLED: z.string().default("0"),
    // The MemoryDB source's origin generation, the top 8 bits of every version it writes.
    RUN_REPLICATION_MEMORYDB_ORIGIN_GENERATION: z.coerce.number().int().default(254),

    // Run-ops id mint cutover — per-env, canary-first, OFF by default.
    // Even when on, an env mints run-ops ids only if its per-org runOpsMintKind flag is
    // "runOpsId" AND isSplitEnabled() is true.
    RUN_OPS_MINT_ENABLED: BoolEnv.default(false),
    RUN_OPS_MINT_FLAG_CACHE_TTL_MS: z.coerce.number().int().default(30_000),
    RUN_OPS_MINT_FLAG_CACHE_MAX_ENTRIES: z.coerce.number().int().default(10_000),
    // Deterministic wall-clock cutover after a runOpsMintKind flip. Must exceed the sum
    // of RUN_OPS_MINT_FLAG_CACHE_TTL_MS, the control-plane cache TTL and
    // GLOBAL_FLAGS_RELOAD_INTERVAL_MS so every process (stale or fresh) resolves to the
    // same kind for the whole window. See mintFlipGrace.ts.
    RUN_OPS_MINT_FLIP_GRACE_MS: z.coerce.number().int().default(90_000),

    // Session replication (Postgres → ClickHouse sessions_v1). Shares Redis
    // with the runs replicator for leader locking but has its own slot and
    // publication so the two consume independently.
    SESSION_REPLICATION_CLICKHOUSE_URL: z.string().optional(),
    SESSION_REPLICATION_ENABLED: z.string().default("0"),
    SESSION_REPLICATION_SLOT_NAME: z.string().default("sessions_to_clickhouse_v1"),
    SESSION_REPLICATION_PUBLICATION_NAME: z
      .string()
      .default("sessions_to_clickhouse_v1_publication"),
    // Connection URL for the sessions-replication slot. Direct, not pooled: replication can't run over a
    // pooler. Optional; unset -> falls back to DATABASE_URL, so nothing changes today.
    SESSION_REPLICATION_DATABASE_URL: z
      .string()
      .refine(isValidDatabaseUrl, "SESSION_REPLICATION_DATABASE_URL is invalid")
      .optional(),
    SESSION_REPLICATION_MAX_FLUSH_CONCURRENCY: z.coerce.number().int().default(1),
    SESSION_REPLICATION_FLUSH_INTERVAL_MS: z.coerce.number().int().default(1000),
    SESSION_REPLICATION_FLUSH_BATCH_SIZE: z.coerce.number().int().default(100),
    SESSION_REPLICATION_LEADER_LOCK_TIMEOUT_MS: z.coerce.number().int().default(30_000),

    // Replication self-heals in-process: a lost stream or leader lock is retried
    // with backoff. These bound that. 0 (the default) retries forever, which is
    // right without a supervisor; set a budget where something can restart the
    // process (k8s, ECS, systemd) so an unrecoverable stream gets a clean slate
    // instead of retrying against a slot that is never coming back.
    SESSION_REPLICATION_MAX_RESUBSCRIBE_ATTEMPTS: z.coerce.number().int().min(0).default(0),
    // Grace period before exiting, so the final logs can flush.
    SESSION_REPLICATION_EXIT_DELAY_MS: z.coerce.number().int().min(0).default(5_000),
    // Capped at 255: POSIX masks the code to `code & 0xff`, so anything larger
    // could silently become 0 and read as a clean exit to a supervisor.
    SESSION_REPLICATION_EXIT_CODE: z.coerce.number().int().min(0).max(255).default(1),
    SESSION_REPLICATION_LEADER_LOCK_EXTEND_INTERVAL_MS: z.coerce.number().int().default(10_000),
    SESSION_REPLICATION_LEADER_LOCK_ADDITIONAL_TIME_MS: z.coerce.number().int().default(10_000),
    SESSION_REPLICATION_LEADER_LOCK_RETRY_INTERVAL_MS: z.coerce.number().int().default(500),
    SESSION_REPLICATION_ACK_INTERVAL_SECONDS: z.coerce.number().int().default(10),
    SESSION_REPLICATION_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),
    SESSION_REPLICATION_CLICKHOUSE_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),
    SESSION_REPLICATION_WAIT_FOR_ASYNC_INSERT: z.string().default("0"),
    SESSION_REPLICATION_KEEP_ALIVE_ENABLED: z.string().default("0"),
    SESSION_REPLICATION_KEEP_ALIVE_IDLE_SOCKET_TTL_MS: z.coerce.number().int().optional(),
    SESSION_REPLICATION_MAX_OPEN_CONNECTIONS: z.coerce.number().int().default(10),
    SESSION_REPLICATION_INSERT_STRATEGY: z.enum(["insert", "insert_async"]).default("insert"),
    SESSION_REPLICATION_INSERT_MAX_RETRIES: z.coerce.number().int().default(3),
    SESSION_REPLICATION_INSERT_BASE_DELAY_MS: z.coerce.number().int().default(100),
    SESSION_REPLICATION_INSERT_MAX_DELAY_MS: z.coerce.number().int().default(2000),

    // Webhook deliveries replication (Postgres → ClickHouse webhook_deliveries_v2).
    // Shares Redis with the runs replicator for leader locking but has its own
    // slot and publication so the two consume independently. The source table is
    // a partitioned parent, so the publication is created with
    // publish_via_partition_root.
    // Direct PostgreSQL connection with replication privileges. When unset, use the webhook
    // writer URL, then DATABASE_URL; those fallbacks must also support logical replication.
    WEBHOOK_DELIVERIES_REPLICATION_DATABASE_URL: z
      .string()
      .refine(isValidDatabaseUrl, "WEBHOOK_DELIVERIES_REPLICATION_DATABASE_URL is invalid")
      .optional(),
    WEBHOOK_DELIVERIES_REPLICATION_CLICKHOUSE_URL: z.string().optional(),
    WEBHOOK_DELIVERIES_REPLICATION_ENABLED: z.string().default("0"),
    WEBHOOK_DELIVERIES_REPLICATION_SLOT_NAME: z
      .string()
      .default("webhook_deliveries_to_clickhouse_v1"),
    WEBHOOK_DELIVERIES_REPLICATION_PUBLICATION_NAME: z
      .string()
      .default("webhook_deliveries_to_clickhouse_v1_publication"),
    WEBHOOK_DELIVERIES_REPLICATION_MAX_FLUSH_CONCURRENCY: z.coerce.number().int().default(1),
    WEBHOOK_DELIVERIES_REPLICATION_FLUSH_INTERVAL_MS: z.coerce.number().int().default(1000),
    WEBHOOK_DELIVERIES_REPLICATION_FLUSH_BATCH_SIZE: z.coerce.number().int().default(100),
    WEBHOOK_DELIVERIES_REPLICATION_LEADER_LOCK_TIMEOUT_MS: z.coerce.number().int().default(30_000),
    WEBHOOK_DELIVERIES_REPLICATION_LEADER_LOCK_EXTEND_INTERVAL_MS: z.coerce
      .number()
      .int()
      .default(10_000),
    WEBHOOK_DELIVERIES_REPLICATION_LEADER_LOCK_ADDITIONAL_TIME_MS: z.coerce
      .number()
      .int()
      .default(10_000),
    WEBHOOK_DELIVERIES_REPLICATION_LEADER_LOCK_RETRY_INTERVAL_MS: z.coerce
      .number()
      .int()
      .default(500),
    WEBHOOK_DELIVERIES_REPLICATION_ACK_INTERVAL_SECONDS: z.coerce.number().int().default(10),
    WEBHOOK_DELIVERIES_REPLICATION_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),
    WEBHOOK_DELIVERIES_REPLICATION_WAIT_FOR_ASYNC_INSERT: z.string().default("0"),
    WEBHOOK_DELIVERIES_REPLICATION_INSERT_STRATEGY: z
      .enum(["insert", "insert_async"])
      .default("insert"),
    WEBHOOK_DELIVERIES_REPLICATION_INSERT_MAX_RETRIES: z.coerce.number().int().default(3),
    WEBHOOK_DELIVERIES_REPLICATION_INSERT_BASE_DELAY_MS: z.coerce.number().int().default(100),
    WEBHOOK_DELIVERIES_REPLICATION_INSERT_MAX_DELAY_MS: z.coerce.number().int().default(2000),

    // Clickhouse
    CLICKHOUSE_URL: z.string(),
    // Optional read replica endpoint. Read-only clients (logs, query, admin, runsList,
    // engine, realtime) default to this when their own URL is unset; writes always stay on
    // CLICKHOUSE_URL. Events reads opt in separately via EVENTS_READER_CLICKHOUSE_URL (no
    // fallback here). Must share storage with the CLICKHOUSE_URL warehouse.
    CLICKHOUSE_READER_URL: z.string().optional(),
    CLICKHOUSE_KEEP_ALIVE_ENABLED: z.string().default("1"),
    CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS: z.coerce.number().int().optional(),
    CLICKHOUSE_MAX_OPEN_CONNECTIONS: z.coerce.number().int().default(10),
    CLICKHOUSE_LOG_LEVEL: z.enum(["log", "error", "warn", "info", "debug"]).default("info"),
    CLICKHOUSE_COMPRESSION_REQUEST: z.string().default("1"),

    // Logs Query Settings
    CLICKHOUSE_LOGS_LIST_MAX_MEMORY_USAGE: z.coerce.number().int().default(1_000_000_000),
    CLICKHOUSE_LOGS_LIST_MAX_BYTES_BEFORE_EXTERNAL_SORT: z.coerce
      .number()
      .int()
      .default(256_000_000),
    CLICKHOUSE_LOGS_LIST_MAX_THREADS: z.coerce.number().int().default(2),
    // Logs list only: read the sort columns first and fetch the rest for the final page. Fewer
    // column reads, which matters most on object storage. The settings exist from ClickHouse 25.4,
    // but this query reads in sort order, which blocked lazy materialization until 25.8. Opt-in.
    CLICKHOUSE_LOGS_LIST_LAZY_MATERIALIZATION: BoolEnv.default(false),
    // The HTTP request timeout is derived from this so ClickHouse gives up before the client does.
    CLICKHOUSE_LOGS_LIST_MAX_EXECUTION_TIME: z.coerce.number().int().default(15),
    // Bound read-in-order memory on object-storage reads: each part opens a per-column read
    // stream, and the default ~1 MiB+ S3 buffers dominate peak memory. These two byte sizes
    // cap the per-stream buffers and exist on every supported ClickHouse, so they are always on.
    CLICKHOUSE_LOGS_LIST_PREFETCH_BUFFER_SIZE: z.coerce
      .number()
      .int()
      .nonnegative()
      .default(262_144),
    CLICKHOUSE_LOGS_LIST_MAX_READ_BUFFER_SIZE: z.coerce
      .number()
      .int()
      .nonnegative()
      .default(262_144),
    // The decisive lever on Cloud SharedMergeTree, but it only exists on newer ClickHouse and
    // is a no-op on local-disk MergeTree, so it is opt-in: unset means it is never sent (safe on
    // any self-hosted version). Set to 0 on object-storage deployments to get the memory win.
    CLICKHOUSE_LOGS_LIST_FILESYSTEM_CACHE_PREFER_BIGGER_BUFFER_SIZE: z.coerce
      .number()
      .int()
      .nonnegative()
      .optional(),

    LOGS_SEARCH_DUAL_WRITE_ACTIVE: z.enum(["off", "by-id", "on"]).default("off"),
    LOGS_SEARCH_DUAL_WRITE_ORGANIZATION_IDS: z.string().default(""),
    LOGS_SEARCH_DUAL_WRITE_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(10).default(2),
    LOGS_SEARCH_DUAL_WRITE_MAX_PENDING: z.coerce.number().int().min(1).max(100).default(4),
    // Requires ClickHouse 26.2+ when enabled; leave disabled on 25.8.
    LOGS_SEARCH_INSERT_ASYNC: BoolEnvWithDefault(false),
    // Logs-search write side (dual writer). Must share storage with
    // EVENTS_CLICKHOUSE_URL and allow writes. Unset: the dual writer uses the events client.
    LOGS_SEARCH_WRITER_CLICKHOUSE_URL: z.string().optional(),
    // Logs-search read side (logs page). Falls back to CLICKHOUSE_READER_URL, then CLICKHOUSE_URL.
    LOGS_SEARCH_READER_CLICKHOUSE_URL: z.string().optional(),

    // Logs list pagination tuning.
    LOGS_LIST_DEFAULT_PAGE_SIZE: z.coerce.number().int().positive().default(50),
    LOGS_LIST_MAX_PAGE_SIZE: z.coerce.number().int().positive().default(100),

    // Query page ClickHouse limits (for TSQL queries)
    QUERY_CLICKHOUSE_URL: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.CLICKHOUSE_READER_URL ?? process.env.CLICKHOUSE_URL),
    QUERY_CLICKHOUSE_MAX_EXECUTION_TIME: z.coerce.number().int().default(10),
    QUERY_CLICKHOUSE_MAX_MEMORY_USAGE: z.coerce.number().int().default(1_073_741_824), // 1GB in bytes
    QUERY_CLICKHOUSE_MAX_AST_ELEMENTS: z.coerce.number().int().default(4_000_000),
    QUERY_CLICKHOUSE_MAX_EXPANDED_AST_ELEMENTS: z.coerce.number().int().default(4_000_000),
    QUERY_CLICKHOUSE_MAX_BYTES_BEFORE_EXTERNAL_GROUP_BY: z.coerce.number().int().default(0),
    QUERY_CLICKHOUSE_MAX_RETURNED_ROWS: z.coerce.number().int().default(10_000),

    // Query page concurrency limits
    QUERY_DEFAULT_ORG_CONCURRENCY_LIMIT: z.coerce.number().int().default(3),
    QUERY_GLOBAL_CONCURRENCY_LIMIT: z.coerce.number().int().default(100),
    // 0 sends MCP queries to the shared per-project lane
    QUERY_MCP_CONCURRENCY_LIMIT: z.coerce.number().int().min(0).default(3),
    // 0 turns waiting for a slot off for MCP queries
    QUERY_MCP_CONCURRENCY_MAX_WAIT_MS: z.coerce.number().int().min(0).default(5000),
    QUERY_MCP_CONCURRENCY_MAX_WAITERS: z.coerce.number().int().min(0).default(5),
    // Sends local MCP calls on the query API to the MCP lane
    QUERY_LOCAL_MCP_LANE_ENABLED: BoolEnv.default(false),

    // Metric widget concurrency limits
    METRIC_WIDGET_DEFAULT_ORG_CONCURRENCY_LIMIT: z.coerce.number().int().default(30),
    // Unset uses the widget limit above on the widgets lane; 0 sends widgets to the shared lane
    QUERY_WIDGETS_CONCURRENCY_LIMIT: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
      z.coerce.number().int().min(0).optional()
    ),

    // Admin ClickHouse URL (for admin dashboard queries like missing models)
    ADMIN_CLICKHOUSE_URL: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.CLICKHOUSE_READER_URL ?? process.env.CLICKHOUSE_URL),

    EVENTS_CLICKHOUSE_URL: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.CLICKHOUSE_URL),
    // Events read replica (traces/spans/logs). No CLICKHOUSE_READER_URL fallback by design: this write-capable client opts in explicitly.
    EVENTS_READER_CLICKHOUSE_URL: z.string().optional(),
    // Reader-only limits for event reads; each is sent only when set.
    EVENTS_READER_CLICKHOUSE_MAX_EXECUTION_TIME: z.coerce.number().int().positive().optional(),
    EVENTS_READER_CLICKHOUSE_EXPORT_MAX_EXECUTION_TIME: z.coerce
      .number()
      .int()
      .positive()
      .optional(),
    EVENTS_READER_CLICKHOUSE_MAX_THREADS: z.coerce.number().int().positive().optional(),
    EVENTS_READER_CLICKHOUSE_MAX_MEMORY_USAGE: z.coerce.number().int().positive().optional(),
    EVENTS_READER_CLICKHOUSE_READONLY: z.enum(["1", "2"]).optional(),
    EVENTS_READER_CLICKHOUSE_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
    EVENTS_CLICKHOUSE_KEEP_ALIVE_ENABLED: z.string().default("1"),
    EVENTS_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS: z.coerce.number().int().optional(),
    EVENTS_CLICKHOUSE_MAX_OPEN_CONNECTIONS: z.coerce.number().int().default(10),
    EVENTS_CLICKHOUSE_LOG_LEVEL: z.enum(["log", "error", "warn", "info", "debug"]).default("info"),
    EVENTS_CLICKHOUSE_COMPRESSION_REQUEST: z.string().default("1"),
    // ClickHouse client used by @internal/run-engine's PendingVersionSystem.
    // Kept on its own URL + pool so this low-QPS path can't contend with
    // the main analytics client (CLICKHOUSE_URL). Falls back to the main
    // URL when unset so unconfigured environments still work.
    RUN_ENGINE_CLICKHOUSE_URL: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.CLICKHOUSE_READER_URL ?? process.env.CLICKHOUSE_URL),
    RUN_ENGINE_CLICKHOUSE_KEEP_ALIVE_ENABLED: z.string().default("1"),
    RUN_ENGINE_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS: z.coerce.number().int().optional(),
    RUN_ENGINE_CLICKHOUSE_MAX_OPEN_CONNECTIONS: z.coerce.number().int().default(5),
    RUN_ENGINE_CLICKHOUSE_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),
    RUN_ENGINE_CLICKHOUSE_COMPRESSION_REQUEST: z.string().default("1"),
    // Dedicated ClickHouse pool for the native backend's tag/batch id resolution; falls back to CLICKHOUSE_URL.
    REALTIME_BACKEND_NATIVE_CLICKHOUSE_URL: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.CLICKHOUSE_READER_URL ?? process.env.CLICKHOUSE_URL),
    REALTIME_BACKEND_NATIVE_CLICKHOUSE_KEEP_ALIVE_ENABLED: z.string().default("1"),
    REALTIME_BACKEND_NATIVE_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS: z.coerce
      .number()
      .int()
      .optional(),
    REALTIME_BACKEND_NATIVE_CLICKHOUSE_MAX_OPEN_CONNECTIONS: z.coerce.number().int().default(10),
    REALTIME_BACKEND_NATIVE_CLICKHOUSE_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),
    REALTIME_BACKEND_NATIVE_CLICKHOUSE_COMPRESSION_REQUEST: z.string().default("1"),
    // Dedicated ClickHouse pool for the runs list (dashboard + API). Lets us point
    // the highest-traffic read path at a read replica without moving ingest/replication
    // writes off CLICKHOUSE_URL. Falls back to CLICKHOUSE_URL when unset.
    RUNS_LIST_CLICKHOUSE_URL: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.CLICKHOUSE_READER_URL ?? process.env.CLICKHOUSE_URL),
    RUNS_LIST_CLICKHOUSE_KEEP_ALIVE_ENABLED: z.string().default("1"),
    RUNS_LIST_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS: z.coerce.number().int().optional(),
    RUNS_LIST_CLICKHOUSE_MAX_OPEN_CONNECTIONS: z.coerce.number().int().default(10),
    RUNS_LIST_CLICKHOUSE_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),
    RUNS_LIST_CLICKHOUSE_COMPRESSION_REQUEST: z.string().default("1"),
    RUNS_LIST_CLICKHOUSE_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(40_000),
    RUNS_LIST_CLICKHOUSE_MAX_EXECUTION_TIME: z.coerce.number().int().positive().default(35),
    RUNS_LIST_CLICKHOUSE_MAX_THREADS: z.coerce.number().int().positive().default(4),
    RUNS_LIST_CLICKHOUSE_MAX_MEMORY_USAGE: z.coerce
      .number()
      .int()
      .positive()
      .default(1_073_741_824),
    RUNS_LIST_CLICKHOUSE_READONLY: z.enum(["0", "1", "2"]).default("2"),
    /**
     * Dedicated ClickHouse service for queue metrics: the ingestion consumer's inserts and every
     * queue-metrics read (dashboards, queue pages, run inspector, health report) go through it, so
     * metrics traffic never competes with runs-list or trace reads. Unset keeps the previous
     * wiring: inserts on CLICKHOUSE_URL, reads on the query pool.
     */
    QUEUE_METRICS_CLICKHOUSE_URL: z.string().optional(),
    /** Reader split so the consumer's inserts can never land on a read endpoint. Defaults to QUEUE_METRICS_CLICKHOUSE_URL. */
    QUEUE_METRICS_CLICKHOUSE_READER_URL: z.string().optional(),
    QUEUE_METRICS_CLICKHOUSE_KEEP_ALIVE_ENABLED: z.string().default("1"),
    QUEUE_METRICS_CLICKHOUSE_KEEP_ALIVE_IDLE_SOCKET_TTL_MS: z.coerce.number().int().optional(),
    QUEUE_METRICS_CLICKHOUSE_MAX_OPEN_CONNECTIONS: z.coerce.number().int().default(10),
    QUEUE_METRICS_CLICKHOUSE_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),
    QUEUE_METRICS_CLICKHOUSE_COMPRESSION_REQUEST: z.string().default("1"),
    EVENTS_CLICKHOUSE_BATCH_SIZE: z.coerce.number().int().default(1000),
    EVENTS_CLICKHOUSE_FLUSH_INTERVAL_MS: z.coerce.number().int().default(1000),
    METRICS_CLICKHOUSE_BATCH_SIZE: z.coerce.number().int().default(10000),
    METRICS_CLICKHOUSE_FLUSH_INTERVAL_MS: z.coerce.number().int().default(1000),
    METRICS_CLICKHOUSE_MAX_CONCURRENCY: z.coerce.number().int().default(3),
    EVENTS_CLICKHOUSE_INSERT_STRATEGY: z.enum(["insert", "insert_async"]).default("insert"),
    EVENTS_CLICKHOUSE_WAIT_FOR_ASYNC_INSERT: z.string().default("1"),
    EVENTS_CLICKHOUSE_ASYNC_INSERT_MAX_DATA_SIZE: z.coerce.number().int().default(10485760),
    EVENTS_CLICKHOUSE_ASYNC_INSERT_BUSY_TIMEOUT_MS: z.coerce.number().int().default(5000),
    EVENTS_CLICKHOUSE_START_TIME_MAX_AGE_MS: z.coerce
      .number()
      .int()
      .default(60_000 * 5), // 5 minutes
    EVENT_REPOSITORY_DEFAULT_STORE: z
      .enum(["postgres", "clickhouse", "clickhouse_v2"])
      .default("postgres"),
    // Route the legacy "clickhouse" store (task_events_v1) to clickhouse_v2. Set to 0 to keep v1.
    EVENT_REPOSITORY_V1_REROUTE_ENABLED: BoolEnvWithDefault(true),
    EVENT_REPOSITORY_DEBUG_LOGS_DISABLED: BoolEnv.default(false),
    EVENT_REPOSITORY_POSTGRES_WRITES_DISABLED: BoolEnv.default(false),
    EVENTS_CLICKHOUSE_MAX_TRACE_SUMMARY_VIEW_COUNT: z.coerce.number().int().default(25_000),
    EVENTS_CLICKHOUSE_MAX_TRACE_DETAILED_SUMMARY_VIEW_COUNT: z.coerce.number().int().default(5_000),
    EVENTS_CLICKHOUSE_MAX_LIVE_RELOADING_SETTING: z.coerce.number().int().default(2000),
    EVENTS_CLICKHOUSE_TRACE_CHUNK_SIZE: z.coerce.number().int().positive().default(1_000),
    EVENTS_CLICKHOUSE_MAX_TRACE_VIEW_COUNT: z.coerce.number().int().positive().default(150_000),
    EVENTS_CLICKHOUSE_RETENTION_DAYS: z.coerce
      .number()
      .int()
      .positive()
      .default(DEFAULT_EVENT_RETENTION_DAYS),

    // OTLP ingest transform worker pool (opt-in). When enabled, decode/convert/enrich run in a
    // worker_threads pool instead of the request event loop; the single consolidated insert path
    // is unchanged.
    OTEL_TRANSFORM_WORKER_POOL_ENABLED: BoolEnv.default(false),
    OTEL_TRANSFORM_WORKER_POOL_SIZE: z.coerce.number().int().optional(),
    OTEL_TRANSFORM_WORKER_PATH: z.string().optional(),

    // Organization data stores registry
    ORGANIZATION_DATA_STORES_RELOAD_INTERVAL_MS: z.coerce
      .number()
      .int()
      .default(60 * 1000), // 1 minute

    // LLM cost tracking
    LLM_COST_TRACKING_ENABLED: BoolEnv.default(true),
    LLM_PRICING_RELOAD_INTERVAL_MS: z.coerce
      .number()
      .int()
      .default(5 * 60 * 1000), // 5 minutes
    LLM_PRICING_RELOAD_CHANNEL: z.string().default("llm-registry:reload"),
    LLM_PRICING_RELOAD_DEBOUNCE_MS: z.coerce.number().int().default(1000),
    // Whether to subscribe this process to the LLM_PRICING_RELOAD_CHANNEL.
    // Default off — only OTel-ingesting services need real-time pricing
    // freshness; dashboard/worker processes are fine on the existing
    // 5-minute periodic reload. In multi-service deployments, set this to
    // true on the span-ingesting services.
    LLM_PRICING_RELOAD_PUBSUB_ENABLED: BoolEnv.default(false),
    LLM_PRICING_SEED_ON_STARTUP: BoolEnv.default(false),
    LLM_PRICING_READY_TIMEOUT_MS: z.coerce.number().int().default(500),
    LLM_METRICS_BATCH_SIZE: z.coerce.number().int().default(5000),
    LLM_METRICS_FLUSH_INTERVAL_MS: z.coerce.number().int().default(2000),
    LLM_METRICS_MAX_BATCH_SIZE: z.coerce.number().int().default(10000),
    LLM_METRICS_MAX_CONCURRENCY: z.coerce.number().int().default(2),

    // Bootstrap
    TRIGGER_BOOTSTRAP_ENABLED: z.string().default("0"),
    TRIGGER_BOOTSTRAP_WORKER_GROUP_NAME: z.string().optional(),
    TRIGGER_BOOTSTRAP_WORKER_TOKEN_PATH: z.string().optional(),

    // Machine presets
    MACHINE_PRESETS_OVERRIDE_PATH: z.string().optional(),

    // CLI package tag (e.g. "latest", "v4-beta", "4.0.0") - used for setup commands
    TRIGGER_CLI_TAG: z.string().default("latest"),

    HEALTHCHECK_DATABASE_DISABLED: z.string().default("0"),

    REQUEST_IDEMPOTENCY_REDIS_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_HOST),
    REQUEST_IDEMPOTENCY_REDIS_READER_HOST: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_READER_HOST),
    REQUEST_IDEMPOTENCY_REDIS_READER_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) =>
          v ?? (process.env.REDIS_READER_PORT ? parseInt(process.env.REDIS_READER_PORT) : undefined)
      ),
    REQUEST_IDEMPOTENCY_REDIS_PORT: z.coerce
      .number()
      .optional()
      .transform(
        (v) => v ?? (process.env.REDIS_PORT ? parseInt(process.env.REDIS_PORT) : undefined)
      ),
    REQUEST_IDEMPOTENCY_REDIS_USERNAME: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_USERNAME),
    REQUEST_IDEMPOTENCY_REDIS_PASSWORD: z
      .string()
      .optional()
      .transform((v) => v ?? process.env.REDIS_PASSWORD),
    REQUEST_IDEMPOTENCY_REDIS_TLS_DISABLED: z
      .string()
      .default(process.env.REDIS_TLS_DISABLED ?? "false"),

    REQUEST_IDEMPOTENCY_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),

    REQUEST_IDEMPOTENCY_TTL_IN_MS: z.coerce
      .number()
      .int()
      .default(60_000 * 60 * 24),

    // Bulk action
    BULK_ACTION_BATCH_SIZE: z.coerce.number().int().default(100),
    BULK_ACTION_BATCH_DELAY_MS: z.coerce.number().int().default(200),
    BULK_ACTION_SUBBATCH_CONCURRENCY: z.coerce.number().int().default(5),
    /// Max number of concurrent in-flight (PENDING) bulk replays per environment.
    BULK_ACTION_MAX_CONCURRENT_REPLAYS: z.coerce.number().int().default(3),
    /// Max number of explicit run IDs accepted in a single bulk action create request.
    BULK_ACTION_MAX_RUN_IDS: z.coerce.number().int().default(500),

    // AI Run Filter
    AI_RUN_FILTER_MODEL: z.string().optional(),

    EVENT_LOOP_MONITOR_THRESHOLD_MS: z.coerce.number().int().default(100),
    EVENT_LOOP_MONITOR_UTILIZATION_INTERVAL_MS: z.coerce.number().int().default(1000),
    EVENT_LOOP_MONITOR_UTILIZATION_SAMPLE_RATE: z.coerce.number().default(0.05),
    EVENT_LOOP_MONITOR_NOTIFY_ENABLED: z.string().default("0"),

    VERY_SLOW_QUERY_THRESHOLD_MS: z.coerce.number().int().optional(),

    REALTIME_STREAMS_S2_BASIN: z.string().optional(),
    REALTIME_STREAMS_S2_ACCESS_TOKEN: z.string().optional(),
    REALTIME_STREAMS_S2_ENDPOINT: z.string().optional(),
    REALTIME_STREAMS_S2_ACCOUNT_URL: z.string().default("https://a.s2.dev/v1"),
    REALTIME_STREAMS_S2_BASIN_URL: z.string().default("https://{basin}.b.s2.dev/v1"),
    REALTIME_STREAMS_S2_SKIP_ACCESS_TOKENS: z.enum(["true", "false"]).default("false"),
    REALTIME_STREAMS_S2_ACCESS_TOKEN_EXPIRATION_IN_MS: z.coerce
      .number()
      .int()
      .default(60_000 * 60 * 24), // 1 day
    REALTIME_STREAMS_S2_LOG_LEVEL: z
      .enum(["log", "error", "warn", "info", "debug"])
      .default("info"),
    REALTIME_STREAMS_S2_FLUSH_INTERVAL_MS: z.coerce.number().int().default(100),
    REALTIME_STREAMS_S2_MAX_RETRIES: z.coerce.number().int().default(10),
    REALTIME_STREAMS_S2_WAIT_SECONDS: z.coerce.number().int().default(60),
    // When "true", provision a dedicated S2 basin per org and stamp
    // `streamBasinName` on new rows. Off keeps everything on the single
    // basin defined by `REALTIME_STREAMS_S2_BASIN`.
    REALTIME_STREAMS_PER_ORG_BASINS_ENABLED: z.enum(["true", "false"]).default("false"),
    // Per-org basin name = `{prefix}-{env}-org-{orgId}`.
    REALTIME_STREAMS_BASIN_NAME_PREFIX: z.string().default("triggerdotdev"),
    REALTIME_STREAMS_BASIN_NAME_ENV: z.string().default("dev"),
    REALTIME_STREAMS_BASIN_DEFAULT_RETENTION: durationString().default("30d"),
    REALTIME_STREAMS_BASIN_STORAGE_CLASS: z.enum(["express", "standard"]).default("express"),
    REALTIME_STREAMS_BASIN_DELETE_ON_EMPTY_MIN_AGE: durationString().default("30d"),
    REALTIME_STREAMS_DEFAULT_VERSION: z.enum(["v1", "v2"]).default("v1"),
    WAIT_UNTIL_TIMEOUT_MS: z.coerce.number().int().default(600_000),

    // Private connections
    PRIVATE_CONNECTIONS_ENABLED: z.string().optional(),
    PRIVATE_CONNECTIONS_AWS_ACCOUNT_IDS: z.string().optional(),

    REQUIRE_PLUGINS: z.string().optional(),
    // "1" turns off flag rules from the feature flag rules plugin in this deploy.
    FEATURE_FLAG_RULES_DISABLED: z.string().optional(),

    // Force RBAC to not use the plugin
    RBAC_FORCE_FALLBACK: BoolEnv.default(false),

    // Per-process pool sizes for an RBAC plugin that owns its own database
    // client (the fallback queries through Prisma and ignores these). Writes
    // are rare role mutations; reads run on the per-request auth hot path.
    RBAC_DATABASE_WRITER_CONNECTION_LIMIT: z.coerce.number().int().default(2),
    RBAC_DATABASE_READER_CONNECTION_LIMIT: z.coerce.number().int().default(5),

    // Force SSO to not use the plugin (contributors without the cloud
    // plugin installed can opt in to a clean OSS-only experience).
    SSO_FORCE_FALLBACK: BoolEnv.default(false),

    // Per-process pool sizes for an SSO plugin that owns its own database
    // client (the fallback queries through Prisma and ignores these). Writes
    // are rare config mutations and webhook processing; reads run on the
    // login path.
    SSO_DATABASE_WRITER_CONNECTION_LIMIT: z.coerce.number().int().default(2),
    SSO_DATABASE_READER_CONNECTION_LIMIT: z.coerce.number().int().default(5),

    /** Records admin API calls, admin dashboard mutations and admin PAT minting through the admin audit plugin. */
    ADMIN_AUDIT_ENABLED: BoolEnv.default(false),
    /**
     * Records customer audit log events through the audit log plugin, when it is installed, for
     * orgs with the `auditLogsRecording` flag (set it globally to record for every org).
     */
    AUDIT_LOGS_RECORDING_ENABLED: BoolEnv.default(false),
    /** How long, and for how many orgs, each process caches the `auditLogsRecording` flag. */
    AUDIT_LOGS_RECORDING_FLAG_CACHE_TTL_MS: z.coerce.number().int().default(30_000),
    AUDIT_LOGS_RECORDING_FLAG_CACHE_MAX_ENTRIES: z.coerce.number().int().default(50_000),
    /** How long a flag lookup may take before the org's events are dropped, as for a failure. */
    AUDIT_LOGS_RECORDING_FLAG_LOOKUP_TIMEOUT_MS: z.coerce.number().int().default(5_000),
    // Emit a console.log when the SSO fallback is selected because no
    // plugin is installed. Default off so OSS deployments stay quiet.
    SSO_LOG_FALLBACK: BoolEnv.default(false),
    // Master deploy gate for the whole SSO feature. Default OFF so the
    // image can ship dark and be flipped on only once the SSO plugin's
    // backing services are available. When false, the SSO controller is
    // forced to the OSS fallback — login link hidden, SSO login disabled,
    // settings inert, and session re-validation skipped.
    SSO_ENABLED: BoolEnv.default(false),
    // How often (seconds) a live SSO session is re-validated against the
    // identity provider. The check is single-flight per user, so this is
    // the minimum interval between plugin round-trips, not a per-request
    // cost. Defaults to 5 minutes: every active SSO user drives one
    // billing→IdP round-trip per window, so a seconds-scale default
    // exhausts vendor rate limits at trivial user counts (masked by
    // fail-open, so it degrades silently).
    SSO_SESSION_REVALIDATION_INTERVAL_SECONDS: z.coerce.number().int().positive().default(300),
    // Hard timeout (ms) on the re-validation round-trip. If the SSO plugin
    // doesn't answer within this window the check fails OPEN (session kept)
    // and emits a `sso.revalidation.timeout` warn log — alert on an
    // elevated rate of those to catch a slow/unhealthy SSO dependency.
    SSO_SESSION_REVALIDATION_TIMEOUT_MS: z.coerce.number().int().positive().default(2000),

    BILLING_PLUGIN_ENABLED: BoolEnv.default(false),
    BILLING_FORCE_FALLBACK: BoolEnv.default(false),
    BILLING_V2_ENABLED: BoolEnv.default(false),
    BILLING_DATABASE_CONNECTION_LIMIT: z.coerce.number().int().default(2),
  })
  .and(GithubAppEnvSchema)
  .and(S2EnvSchema)
  .superRefine((env, ctx) => {
    if (env.RUN_TOKEN_ISSUER_URL && env.RUN_TOKEN_ISSUER_URL === env.OIDC_ISSUER_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["RUN_TOKEN_ISSUER_URL"],
        message: "RUN_TOKEN_ISSUER_URL must differ from OIDC_ISSUER_URL",
      });
    }
    if (!validateShardListAgainstNewUrl(env.RUN_OPS_SHARDS, env.RUN_OPS_DATABASE_URL)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["RUN_OPS_SHARDS"],
        message:
          "RUN_OPS_SHARDS is non-empty but RUN_OPS_DATABASE_URL is unset; a shard requires the gen-1 new store",
      });
    }
    try {
      parseWorkerActionTokenConfig({
        modes: env.WORKER_ACTION_TOKEN_MODES,
        publicKeys: env.WORKLOAD_TOKEN_PUBLIC_KEYS,
        cutoff: env.WORKER_ACTION_TOKEN_CUTOFF,
      });
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["WORKER_ACTION_TOKEN_MODES"],
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });

const environment = EnvironmentSchema.parse(process.env);
export const env = {
  ...environment,
  MCP_ORIGIN: environment.MCP_ORIGIN ?? environment.APP_ORIGIN,
  ENCRYPTION_KEYRING: resolveEncryptionKeyring(
    environment.ENCRYPTION_KEYRING,
    environment.ENCRYPTION_KEY
  ),
};
export type Environment = typeof env;

if (env.ALLOW_INSECURE_DEFAULT_SECRETS) {
  const insecure = (
    [
      ["SESSION_SECRET", env.SESSION_SECRET],
      ["MAGIC_LINK_SECRET", env.MAGIC_LINK_SECRET],
      ["ENCRYPTION_KEY", env.ENCRYPTION_KEY],
      ["MANAGED_WORKER_SECRET", env.MANAGED_WORKER_SECRET],
      ["PUBLIC_TOKEN_SUBJECT_SECRET", env.PUBLIC_TOKEN_SUBJECT_SECRET],
    ] as const
  )
    .filter(([, value]) => value !== undefined && INSECURE_SECRET_VALUES.includes(value))
    .map(([name]) => name);

  if (insecure.length > 0) {
    console.warn(
      `⚠️  ALLOW_INSECURE_DEFAULT_SECRETS is enabled and these secrets still use a known-insecure published default: ${insecure.join(
        ", "
      )}. This is insecure - rotate them as soon as you can.`
    );
  }
}
