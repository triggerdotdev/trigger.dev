import {
  CONCURRENCY_LIMIT_NAME_PATTERN,
  parseNaturalLanguageDurationInMs,
} from "@trigger.dev/core/v3/isomorphic";
import {
  ApiDeploymentListParams,
  DashboardWidgetInput,
  MachinePresetName,
  ReportPeriodSchema,
  RunStatus,
} from "@trigger.dev/core/v3/schemas";
import { z } from "zod";

// Any JSON value. The type list only changes the served JSON Schema; validation stays z.any(), with no parsing cost.
const jsonPayload = z
  .any()
  .meta({ type: ["object", "array", "string", "number", "boolean", "null"] });

export const ProjectRefSchema = z
  .string()
  .describe(
    "The trigger.dev project ref, starts with proj_. We will attempt to automatically detect the project ref if running inside a directory that includes a trigger.config.ts file, or if you pass the --project-ref option to the MCP server."
  )
  .optional();

export const ListProjectsInput = z.object({
  organization: z.string().min(1).describe("Organization slug, exact match.").optional(),
  search: z
    .string()
    .min(1)
    .describe("Case-insensitive text in a project name, slug or projectRef.")
    .optional(),
});

export type ListProjectsInput = z.output<typeof ListProjectsInput>;

export const CreateProjectInOrgInput = z.object({
  orgParam: z
    .string()
    .describe(
      "The organization to create the project in, can either be the organization slug or the ID. Use the list_orgs tool to get a list of organizations and ask the user to select one."
    ),
  name: z.string().describe("The name of the project to create."),
});

export type CreateProjectInOrgInput = z.output<typeof CreateProjectInOrgInput>;

export const InitializeProjectInput = z.object({
  orgParam: z
    .string()
    .describe(
      "The organization to create the project in, can either be the organization slug or the ID. Use the list_orgs tool to get a list of organizations and ask the user to select one."
    ),
  projectRef: ProjectRefSchema,
  projectName: z
    .string()
    .describe(
      "The name of the project to create. If projectRef is not provided, we will use this name to create a new project in the organization you select."
    ),
  cwd: z.string().describe("The current working directory of the project").optional(),
});

export type InitializeProjectInput = z.output<typeof InitializeProjectInput>;

export const CommonProjectsInput = z.object({
  projectRef: ProjectRefSchema,
  configPath: z
    .string()
    .describe(
      "The path to the trigger.config.ts file. Only used when the trigger.config.ts file is not at the root dir (like in a monorepo setup). If not provided, we will try to find the config file in the current working directory"
    )
    .optional(),
  environment: z
    .enum(["dev", "staging", "prod", "preview"])
    .describe("The environment to get tasks for")
    .default("dev"),
  branch: z
    .string()
    .describe(
      "The branch to get tasks for, only used for preview environments and branchable development environments"
    )
    .optional(),
});

export type CommonProjectsInput = z.output<typeof CommonProjectsInput>;

const DURATION = /^(\d+(w|d|hr|h|m|s))+$/;
const DURATION_MESSAGE = "Must be a duration like 5s, 1m or 2h30m";

const TTL_UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const LATEST_STORABLE_EXPIRY_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

/** Whether the key's expiry, now plus `ttl`, is still a date the server can store. */
const idempotencyKeyTtlFits = (ttl: string) => {
  const match = /^(\d+)([smhd])$/.exec(ttl);
  if (!match) return true;
  const unitMs = TTL_UNIT_MS[match[2] as keyof typeof TTL_UNIT_MS];
  return Date.now() + Number(match[1]) * unitMs <= LATEST_STORABLE_EXPIRY_MS;
};

export const TriggerTaskInput = CommonProjectsInput.extend({
  taskId: z
    .string()
    .describe(
      "The ID/slug of the task to trigger. List the project's tasks first and ask the user to select one if it's not clear which one to use."
    ),
  payload: jsonPayload.describe(
    "The payload to trigger the task with. Should match the task's payload schema. Not a JSON string, but the actual payload object"
  ),
  options: z
    .object({
      queue: z
        .object({
          name: z
            .string()
            .describe(
              "The name of the queue to trigger the task in, by default will use the queue configured in the task"
            ),
        })
        .optional(),
      delay: z
        .string()
        .or(z.iso.datetime())
        .describe("The delay before the task run is executed")
        .optional(),
      idempotencyKey: z.string().describe("The idempotency key to use for the task run").optional(),
      idempotencyKeyTTL: z
        .string()
        .regex(/^\d+[smhd]$/, "Must be a number followed by s, m, h or d, like 30m")
        .refine(
          idempotencyKeyTtlFits,
          "Too long: the key would expire after the latest date the server can store"
        )
        .describe(
          "How long the idempotency key returns the same run instead of a new one: a number followed by s, m, h or d, like 30m or 1d. Defaults to 30 days. Only used with idempotencyKey"
        )
        .optional(),
      concurrencyKey: z
        .string()
        .max(1024)
        .describe(
          "Gives each value of this key its own copy of the run's queue, so the queue's concurrency limit applies per key, e.g. per user id. It also keys the run's named concurrency limits"
        )
        .optional(),
      concurrency: z
        .array(
          z
            .string()
            .regex(
              CONCURRENCY_LIMIT_NAME_PATTERN,
              "Concurrency limit names are 1-122 characters using only letters, numbers, underscores and hyphens"
            )
        )
        .max(2)
        .describe(
          "Replaces the task's declared named concurrency limits for this run with these limit names, up to 2. An empty array removes all of them. The task's own inline concurrency limit still applies"
        )
        .optional(),
      debounce: z
        .object({
          key: z
            .string()
            .max(512)
            .describe("Triggers of this task with the same key are collapsed into one run"),
          delay: z
            .string()
            .max(64)
            .regex(DURATION, DURATION_MESSAGE)
            .describe(
              "How long the run waits before it starts, as a duration like 5s, 1m or 2h30m. Each new trigger with the same key moves the start to that trigger's time plus this delay"
            ),
          mode: z
            .enum(["leading", "trailing"])
            .describe(
              "leading (the default) runs with the first trigger's data. trailing updates the run from each later trigger: payload, metadata, tags, maxAttempts, maxDuration and machine"
            )
            .optional(),
          maxDelay: z
            .string()
            .max(64)
            .regex(DURATION, DURATION_MESSAGE)
            .describe(
              "The longest the start can be pushed back from the first trigger, as a duration longer than delay, like 5m. Without it, steady triggers keep pushing the run back"
            )
            .optional(),
        })
        .refine(
          (debounce) =>
            debounce.maxDelay === undefined ||
            (parseNaturalLanguageDurationInMs(debounce.maxDelay) ?? 0) >
              (parseNaturalLanguageDurationInMs(debounce.delay) ?? 0),
          { message: "debounce.maxDelay must be longer than debounce.delay", path: ["maxDelay"] }
        )
        .describe("Debounce triggers of this task that share a key into one run")
        .optional(),
      lockToVersion: z
        .string()
        .regex(/^\d{8}\.\d{1,9}$/, "Must be a deployed version like 20250101.1")
        .describe(
          "Run on this deployed version, e.g. 20250101.1, instead of the version that is current when the run starts"
        )
        .optional(),
      machine: MachinePresetName.describe("The machine preset to use for the task run").optional(),
      maxAttempts: z
        .number()
        .int()
        .describe("The maximum number of attempts to retry the task run")
        .optional(),
      maxDuration: z
        .number()
        .describe("The maximum duration in seconds of the task run")
        .optional(),
      metadata: z
        .record(z.string(), z.any())
        .describe("Metadata to attach to the task run, as a JSON object")
        .optional(),
      priority: z
        .number()
        .describe(
          "Priority as a time offset in seconds: the run is dequeued as if triggered this many seconds earlier, so higher values run sooner. The server clamps very large values"
        )
        .optional(),
      region: z
        .string()
        .describe(
          "The region to run the task in, overriding the default region set for the project. Available regions are listed on the Regions page in the dashboard, and this has no effect in the dev environment"
        )
        .optional(),
      tags: z
        .array(z.string())
        .describe(
          "Tags to add to the task run. Must be less than 128 characters and cannot have more than 5"
        )
        .optional(),
      ttl: z
        .string()
        .or(z.number().nonnegative().int())
        .describe(
          "The time to live of the task run. If the run doesn't start executing within this time, it will be automatically cancelled. When omitted, the task's own ttl applies, otherwise 10 minutes in dev, otherwise the server's default ttl, or its maximum ttl if it has no default. Pass 0 to opt out of every ttl except the maximum: the run gets the maximum ttl, or never expires if the server has none. Longer ttls are capped at the maximum (14 days on Trigger.dev Cloud)."
        )
        .optional(),
    })
    .optional(),
});

export type TriggerTaskInput = z.output<typeof TriggerTaskInput>;

export const CommonRunsInput = CommonProjectsInput.extend({
  runId: z.string().describe("The ID of the run to get the details of, starts with run_"),
});

export type CommonRunsInput = z.output<typeof CommonRunsInput>;

// No default: the handler tells an explicit "dev" from a missing environment.
const ReadRunsInput = CommonRunsInput.extend({
  environment: z
    .enum(["dev", "staging", "prod", "preview"])
    .describe("The environment to get tasks for")
    .optional(),
});

export const ReplayRunInput = CommonRunsInput.extend({
  payload: jsonPayload
    .describe(
      "A new payload for the replayed run, as the actual payload object (not a JSON string). Omit it to reuse the original run's payload."
    )
    .optional(),
  metadata: z
    .record(z.string(), z.any())
    .describe("New metadata for the replayed run. Omit it to reuse the original run's metadata.")
    .optional(),
  tags: z
    .array(z.string())
    .describe("Tags for the replayed run, replacing the original run's tags. Up to 10.")
    .optional(),
  queue: z
    .string()
    .describe("The name of an existing queue to run on. Omit it to use the original run's queue.")
    .optional(),
  concurrencyKey: z.string().describe("The concurrency key for the replayed run").optional(),
  machine: MachinePresetName.describe("The machine preset for the replayed run").optional(),
  version: z
    .string()
    .describe(
      "Lock the replayed run to this deployed version, e.g. 20250101.1. Defaults to the current version."
    )
    .optional(),
  region: z
    .string()
    .describe("The region to run in. Defaults to the original run's region.")
    .optional(),
  delay: z
    .string()
    .or(z.iso.datetime())
    .describe("Delay the replayed run, as a duration like 1h30m or an ISO 8601 date")
    .optional(),
  ttl: z
    .string()
    .or(z.number().nonnegative().int())
    .describe(
      "How long the replayed run can stay queued before it expires, as a duration like 10m or a number of seconds"
    )
    .optional(),
  idempotencyKey: z.string().describe("An idempotency key for the replayed run").optional(),
  maxAttempts: z
    .number()
    .int()
    .min(1)
    .describe("The maximum number of attempts for the replayed run")
    .optional(),
  maxDuration: z
    .number()
    .describe("The maximum duration in seconds of the replayed run")
    .optional(),
  priority: z
    .number()
    .describe("Priority offset in seconds. Higher values are dequeued sooner.")
    .optional(),
});

export type ReplayRunInput = z.output<typeof ReplayRunInput>;

export const WaitForRunInput = ReadRunsInput.extend({
  timeoutInSeconds: z
    .number()
    .describe(
      "The maximum time in seconds to wait for the run to complete. If the run doesn't complete within this time, the current state of the run will be returned. Defaults to 60 seconds."
    )
    .default(60),
});

export type WaitForRunInput = z.output<typeof WaitForRunInput>;

export const GetRunDetailsInput = ReadRunsInput.extend({
  maxTraceLines: z
    .number()
    .int()
    .describe(
      "The maximum number of trace lines per page. Defaults to 200. Use the `cursor` parameter to fetch subsequent pages."
    )
    .default(200),
  cursor: z
    .string()
    .describe(
      "Pagination cursor returned from a previous get_run_details call. Pass this to fetch the next page of trace events."
    )
    .optional(),
});

export type GetRunDetailsInput = z.output<typeof GetRunDetailsInput>;

export const GetSpanDetailsInput = ReadRunsInput.extend({
  spanId: z
    .string()
    .describe(
      "The span ID to get details for. You can find span IDs in the trace output from get_run_details — they appear as [spanId] before each span message."
    ),
});

export type GetSpanDetailsInput = z.output<typeof GetSpanDetailsInput>;

export const ListRunsInput = CommonProjectsInput.extend({
  cursor: z
    .string()
    .describe(
      "The Next cursor from a previous page, passed exactly as returned, to list the next page"
    )
    .optional(),
  before: z
    .string()
    .describe(
      "The Previous cursor from a page, passed exactly as returned, to list the page before it. Do not combine with cursor"
    )
    .optional(),
  limit: z
    .number()
    .int()
    .describe("The number of runs to list in a single page. Up to 100")
    .optional(),
  status: RunStatus.describe("Filter for runs with this run status").optional(),
  taskIdentifier: z.string().describe("Filter for runs that match this task identifier").optional(),
  version: z
    .string()
    .describe(
      "Filter for runs that match this version, e.g. 20250808.3. Separate several versions with commas, e.g. 20250808.3,20250809.1"
    )
    .optional(),
  tag: z.string().describe("Filter for runs that include this tag").optional(),
  from: z
    .string()
    .describe("Filter for runs created after this ISO 8601 timestamp. Ignored when period is set")
    .optional(),
  to: z
    .string()
    .describe("Filter for runs created before this ISO 8601 timestamp. Ignored when period is set")
    .optional(),
  period: z
    .string()
    .describe(
      "Filter for runs created in the last N time period. e.g. 7d, 30d, 365d. Takes precedence: when period is set, from and to are ignored"
    )
    .optional(),
  machine: MachinePresetName.describe("Filter for runs that match this machine preset").optional(),
  region: z
    .string()
    .describe(
      "Filter for runs that executed in this region (the worker instance group masterQueue identifier, e.g. 'us-east-1' or 'main')"
    )
    .optional(),
  queue: z
    .string()
    .describe("Filter for runs in this queue, e.g. task/my-task or a custom queue name")
    .optional(),
  batch: z.string().describe("Filter for runs in this batch, starts with batch_").optional(),
  schedule: z
    .string()
    .describe("Filter for runs triggered by this schedule, starts with sched_")
    .optional(),
  bulkAction: z
    .string()
    .describe("Filter for runs in this bulk action, starts with bulk_")
    .optional(),
});

export type ListRunsInput = z.output<typeof ListRunsInput>;

const DeployEnvironment = z.enum(["staging", "prod", "preview"]);

export const DeployInput = CommonProjectsInput.omit({
  environment: true,
}).extend({
  environment: DeployEnvironment.describe(
    "The environment to deploy to. There is no default: if the user hasn't said which environment, ask them. Deploying to prod changes the version that live runs use."
  ),
  skipPromotion: z
    .boolean()
    .describe("Skip promoting the deployment to the current deployment for the environment")
    .optional(),
  skipSyncEnvVars: z
    .boolean()
    .describe("Skip syncing environment variables when using the syncEnvVars extension")
    .optional(),
  skipUpdateCheck: z
    .boolean()
    .describe("Skip checking for @trigger.dev package updates")
    .optional(),
});

export type DeployInput = z.output<typeof DeployInput>;

export const ListDeploysInput = CommonProjectsInput.omit({
  environment: true,
})
  .extend({
    environment: DeployEnvironment.describe("The environment to list deploys for").default("prod"),
  })
  .extend(ApiDeploymentListParams);

export type ListDeploysInput = z.output<typeof ListDeploysInput>;

export const QueryInput = CommonProjectsInput.extend({
  query: z
    .string()
    .describe(
      "The TRQL query to execute. TRQL is a SQL-style language for analyzing your Trigger.dev data. Use the get_query_schema tool first to discover available tables and columns."
    ),
  scope: z
    .enum(["environment", "project", "organization"])
    .default("environment")
    .describe(
      "Data access scope. 'environment' (default) limits to the current environment, 'project' spans all environments, 'organization' spans all projects."
    ),
  period: z
    .string()
    .optional()
    .describe("Time period shorthand, e.g. '1h', '7d', '30d'. Mutually exclusive with from/to."),
  from: z.string().optional().describe("Start of time range (ISO 8601). Must be paired with 'to'."),
  to: z.string().optional().describe("End of time range (ISO 8601). Must be paired with 'from'."),
});

export type QueryInput = z.output<typeof QueryInput>;

export const QuerySchemaInput = CommonProjectsInput.pick({
  projectRef: true,
  configPath: true,
  environment: true,
  branch: true,
}).extend({
  table: z
    .string()
    .describe("The table name to get the schema for (e.g. 'runs', 'metrics', 'llm_metrics')."),
});

export type QuerySchemaInput = z.output<typeof QuerySchemaInput>;

export const ListDashboardsInput = CommonProjectsInput.pick({
  projectRef: true,
  configPath: true,
  environment: true,
  branch: true,
});

export type ListDashboardsInput = z.output<typeof ListDashboardsInput>;

export const CreateDashboardInput = ListDashboardsInput.extend({
  title: z.string().describe("The dashboard title"),
  description: z.string().optional().describe("An optional description"),
  widgets: z
    .array(DashboardWidgetInput)
    .optional()
    .describe("The widgets to add, in order. Leave out to create an empty dashboard."),
});

export type CreateDashboardInput = z.output<typeof CreateDashboardInput>;

export const SetDashboardWidgetsInput = ListDashboardsInput.extend({
  dashboardId: z.string().describe("The custom dashboard id, as listed by list_dashboards"),
  title: z.string().optional().describe("A new title for the dashboard"),
  widgets: z
    .array(DashboardWidgetInput)
    .describe("The full list of widgets the dashboard should have"),
});

export type SetDashboardWidgetsInput = z.output<typeof SetDashboardWidgetsInput>;

// Re-exported from core so the CLI, the API clients and the route share one period grammar. The
// route stays the authoritative boundary.
export { ReportPeriodSchema };

// `environment` inherits CommonProjectsInput's `.default("dev")` — intentional: the MCP server
// is dev-centric (often `--dev-only`), so an unspecified env reports on dev. The `trigger report`
// CLI defaults to prod instead (a manual prod check). Agents should pass `environment` explicitly.
export const GetReportInput = CommonProjectsInput.pick({
  projectRef: true,
  configPath: true,
  environment: true,
  branch: true,
}).extend({
  key: z
    .enum(["health"])
    .describe(
      "The report to render. 'health' answers 'is work flowing, and is a problem my code or the platform?' with an interpreted verdict (flow / execution / liveness)."
    ),
  period: ReportPeriodSchema.optional().describe(
    "Time period shorthand for the live window, e.g. '1h' (default), '24h', '7d'. Minutes (m) to weeks (w), max 90d. Seconds are not supported — reports bucket by whole minutes."
  ),
  color: z
    .boolean()
    .optional()
    .describe(
      "Return the report as ANSI-coloured text instead of markdown. Only renders in hosts that display ANSI in tool output."
    ),
});

export type GetReportInput = z.output<typeof GetReportInput>;

export const RunDashboardQueryInput = CommonProjectsInput.extend({
  dashboardKey: z
    .string()
    .describe(
      "The dashboard key (e.g. 'overview', 'llm'). Use list_dashboards to discover available dashboards."
    ),
  widgetId: z
    .string()
    .describe(
      "The widget ID to execute. Use list_dashboards to see available widget IDs and their queries."
    ),
  period: z
    .string()
    .optional()
    .describe("Time period shorthand, e.g. '1h', '7d', '30d'. Defaults to 1d."),
  from: z.string().optional().describe("Start of time range (ISO 8601). Must be paired with 'to'."),
  to: z.string().optional().describe("End of time range (ISO 8601). Must be paired with 'from'."),
  scope: z
    .enum(["environment", "project", "organization"])
    .default("environment")
    .describe("Data access scope."),
});

export type RunDashboardQueryInput = z.output<typeof RunDashboardQueryInput>;

export const ListPreviewBranchesInput = z.object({
  projectRef: ProjectRefSchema,
  configPath: z
    .string()
    .describe(
      "The path to the trigger.config.ts file. Only used when the trigger.config.ts file is not at the root dir (like in a monorepo setup). If not provided, we will try to find the config file in the current working directory"
    )
    .optional(),
});

export type ListPreviewBranchesInput = z.output<typeof ListPreviewBranchesInput>;

export const ListAlertCapabilitiesInput = CommonProjectsInput.omit({
  environment: true,
  branch: true,
}).extend({
  area: z
    .string()
    .describe("Filter capabilities to a specific area, e.g. 'queues', 'runs', 'health'.")
    .optional(),
});

export type ListAlertCapabilitiesInput = z.output<typeof ListAlertCapabilitiesInput>;

export const ListAlertsInput = CommonProjectsInput.extend({
  lifecycle: z
    .enum(["active", "completed", "expired", "stopped"])
    .describe("Filter by alert lifecycle state.")
    .optional(),
  attention: z
    .enum(["clear", "needs_attention"])
    .describe("Filter by whether the alert currently needs attention.")
    .optional(),
});

export type ListAlertsInput = z.output<typeof ListAlertsInput>;

const AlertScope = z.object({
  type: z.enum(["queue", "queuePattern", "task", "all", "errorGroup"]),
  queue: z.string().optional(),
  pattern: z.string().optional(),
  taskIdentifier: z.string().optional(),
  fingerprint: z.string().optional(),
});

const AlertCondition = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("threshold"),
    operator: z.enum([">", "<"]),
    value: z.number().finite(),
    windowSec: z.number().int().positive(),
    holdSec: z.number().int().positive().optional(),
  }),
  z.object({
    kind: z.literal("state"),
    stateKey: z.string(),
    holdSec: z.number().int().positive().optional(),
    params: z
      .record(z.string(), z.number())
      .optional()
      .describe("Overrides for the capability's param defaults, e.g. thresholds."),
  }),
  z.object({ kind: z.literal("occurrence") }),
  z.object({ kind: z.literal("absence"), quietWindowSec: z.number().int().min(1800) }),
]);

const AlertNotifier = z.discriminatedUnion("type", [
  z.object({ type: z.literal("channel"), channelId: z.string() }),
  z.object({
    type: z.literal("chat"),
    // No "current chat" to fall back to outside a dashboard-agent turn.
    chatId: z.string(),
    userId: z.string().optional(),
  }),
]);

export const CreateAlertInput = CommonProjectsInput.extend({
  capabilityKey: z
    .string()
    .describe(
      "The capability key to monitor. Use list_alert_capabilities to discover available keys."
    ),
  params: z
    .object({
      scope: AlertScope.optional().describe("Defaults to all."),
      windowSec: z.number().optional(),
    })
    .describe(
      "The scope for this capability, e.g. { scope: { type: 'queue', queue: 'my-queue' } } or { scope: { type: 'errorGroup', taskIdentifier, fingerprint } }."
    ),
  condition: AlertCondition.describe(
    "The condition that raises the alert, matching the kind returned by list_alert_capabilities for this capability."
  ),
  behavior: z
    .object({
      expiresAt: z.string().describe("ISO 8601 timestamp after which the alert stops.").optional(),
    })
    .describe("Optional expiry. Alerts keep firing until they expire or are stopped."),
  notifiers: z
    .array(AlertNotifier)
    .min(1)
    .describe("Who to notify when the alert raises, e.g. [{ type: 'chat', chatId: '<id>' }]."),
  name: z.string().describe("An optional display name for the alert.").optional(),
  query: z
    .string()
    .max(8192)
    .describe("The TRQL query a custom.query alert watches. Only valid with custom.query.")
    .optional(),
  signal: z
    .object({
      mode: z.enum(["threshold", "absence", "match"]),
      measure: z.string().max(128).optional(),
    })
    .describe(
      "How a custom.query alert reads its query: threshold on a measure, absence of rows, or any matching row. Only valid with custom.query."
    )
    .optional(),
});

export type CreateAlertInput = z.output<typeof CreateAlertInput>;

export const ResolveAlertInput = CommonProjectsInput.extend({
  alertId: z.string().describe("The id of the alert to resolve. Use list_alerts to find it."),
});

export type ResolveAlertInput = z.output<typeof ResolveAlertInput>;
