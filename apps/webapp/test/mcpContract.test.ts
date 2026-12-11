import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { toolsMetadata } from "../../../packages/cli-v3/src/mcp/config";
import { registerTools } from "../../../packages/cli-v3/src/mcp/tools";
import { mcpTools } from "~/mcp/registry.server";

// The tool modules import env.server at load; nothing here connects.
const telemetryDisabled = vi.hoisted(() => {
  const saved = process.env.TRIGGER_TELEMETRY_DISABLED;
  delete process.env.TRIGGER_TELEMETRY_DISABLED;
  process.env.DATABASE_URL ??= "postgresql://u:p@localhost:5432/db";
  process.env.DIRECT_URL ??= "postgresql://u:p@localhost:5432/db";
  process.env.MAGIC_LINK_SECRET ??= "test-magic-link-secret";
  process.env.ENCRYPTION_KEY ??= "0123456789abcdef0123456789abcdef";
  process.env.DEPLOY_REGISTRY_HOST ??= "localhost";
  process.env.V4_DEPLOY_REGISTRY_HOST ??= "localhost";
  process.env.CLICKHOUSE_URL ??= "http://localhost:8123";
  return saved;
});

const LOCAL_ONLY = [
  "whoami",
  "list_profiles",
  "switch_profile",
  "deploy",
  "start_dev_server",
  "stop_dev_server",
  "dev_server_status",
  "initialize_project",
];

const pendingWriteTools: string[] = [];

const REMOTE_ONLY: Record<string, string> = {
  list_run_tags: "the public API has no endpoint to list run tags",
  search_logs: "the public API has no endpoint to search logs",
  get_log: "the public API has no endpoint to read a log entry",
  get_run_log_download: "the link is signed by the server for its own download route",
  reset_run_idempotency_key: "the public API has no endpoint for it; it mirrors a dashboard action",
  update_run_metadata: "the CLI has no tool for it yet",
  add_run_tags: "the CLI has no tool for it yet",
  reschedule_run: "the CLI has no tool for it yet",
  replay_run_to_environment: "replay_run stays identical to its CLI twin, which has no target",
  read_run_stream: "the CLI has no tool for it yet",
  list_bulk_actions: "the CLI has no tool for it yet",
  get_bulk_action: "the CLI has no tool for it yet",
  create_bulk_action: "the CLI has no tool for it yet",
  abort_bulk_action: "the CLI has no tool for it yet",
  batch_trigger_tasks: "the CLI has no tool for it yet",
  search_webhook_endpoints:
    "the public endpoints API has no subscriber, source, status or text filters",
  get_task_webhook: "no public API returns a webhook task's file path and subscribed endpoints",
  list_webhook_waiters: "no public API lists the waiters on an endpoint",
  remove_webhook_secret: "the dashboard clears a secret; the public API has no route for it",
  generate_webhook_verify_token: "verification tokens are only generated in the dashboard",
  pause_webhook_endpoint: "the CLI has no MCP twin for the public disable route",
  resume_webhook_endpoint: "the CLI has no MCP twin for the public enable route",
  cancel_webhook_waiter: "the CLI has no MCP tool for the public waiter cancel route",
  list_tasks: "the CLI's get_current_worker lists slugs only; this mirrors the Tasks page",
  list_schedules: "the CLI has no schedule tools yet",
  get_schedule_details: "the CLI has no schedule tools yet",
  create_schedule: "the CLI has no schedule tools yet",
  update_schedule: "the CLI has no schedule tools yet",
  activate_schedule: "the CLI has no schedule tools yet",
  deactivate_schedule: "the CLI has no schedule tools yet",
  delete_schedule: "the CLI has no schedule tools yet",
  get_deployment_details: "the CLI has no tool for it yet",
  get_agent_details: "the public API has no endpoint for an agent's details and activity",
  list_environment_variables: "names only, through OAuth; the CLI has no env var tools",
  get_alert_details: "reads the Dashboard alert presenter, which only the server has",
  list_alert_channels: "reads the Dashboard channel presenter, which only the server has",
  update_alert: "edits through the Dashboard alert services, which only the server has",
  stop_alert: "stops through the Dashboard alert services, which only the server has",
  activate_alert: "activates through the Dashboard alert services, which only the server has",
  delete_alert: "deletes through the Dashboard alert services, which only the server has",
  create_alert_group: "groups through the Dashboard alert services, which only the server has",
  ungroup_alert: "ungroups through the Dashboard alert services, which only the server has",
  list_errors: "the CLI has no tool for it yet",
  get_error_details: "the CLI has no tool for it yet",
  resolve_error: "the CLI has no tool for it yet",
  ignore_error: "the CLI has no tool for it yet",
  unresolve_error: "the CLI has no tool for it yet",
  get_dashboard: "the CLI has no tool for it yet",
  list_query_history: "the public API has no endpoint for the Query page history",
  list_models: "the public API has no endpoint for the model catalogue",
  get_model: "the public API has no endpoint for a model's details",
  get_model_usage: "the public API has no endpoint for model usage",
  get_prompt: "the CLI has no tool for it yet",
  list_prompt_generations: "the public API has no endpoint for a prompt's generations",
  update_dashboard_widget: "the CLI has no tool for it yet",
  update_dashboard: "the CLI has no tool for it yet",
  delete_dashboard: "the CLI has no tool for it yet",
  delete_playground_conversation: "playground conversations are only deleted in the dashboard",
  list_sessions: "the CLI has no tool for it yet",
  get_session_details: "no public API returns a session's runs and channel names",
  read_session_transcript: "the CLI has no tool for it yet",
  list_playground_conversations: "playground conversations are only listed in the dashboard",
  update_session: "the CLI has no tool for it yet",
  close_session: "the CLI has no tool for it yet",
  list_batches: "the public API has no endpoint to list batches",
  get_batch_details: "the CLI has no tool for it yet",
  list_waitpoint_tokens: "the CLI has no tool for it yet",
  get_waitpoint_token: "the CLI has no tool for it yet",
  complete_waitpoint_token: "the CLI has no tool for it yet",
  list_environments: "the CLI has no tool for it yet; it mirrors the dashboard environment list",
  list_branches: "list_preview_branches is shared; this adds dev branches and the dashboard fields",
  list_regions: "the public API has no endpoint to list regions",
  promote_deployment: "the CLI has no MCP twin for the public promote route",
  rollback_deployment: "the public API has no rollback route; it mirrors a dashboard action",
  cancel_deployment: "the CLI has no MCP twin for the public cancel route",
  redeploy_deployment: "the public API has no redeploy route; it mirrors a dashboard action",
  deploy_tracked_branch: "the public API has no deploy-now route; it mirrors a dashboard action",
  create_branch: "the CLI has no MCP twin for the public branch route",
  archive_branch: "the CLI has no MCP twin for the public archive route",
  set_preview_auto_archive: "the public API has no route for it; it mirrors a dashboard setting",
  set_default_region: "the CLI has no MCP twin for the public default region route",
  rename_project: "the CLI has no MCP twin for the public project rename route",
  delete_project: "the CLI has no MCP twin for the public project delete route",
  list_queues:
    "the CLI has no queue tools; the public list has no limits, metrics or archive state",
  get_queue_details: "no public API returns a queue's concurrency keys and metrics series",
  get_environment_concurrency: "no public API returns an environment's concurrency and pause state",
  get_limits: "no public API returns the limits page",
  pause_queue: "the CLI has no MCP twin for the public queue pause route",
  resume_queue: "the CLI has no MCP twin for the public queue pause route",
  override_queue_concurrency: "the CLI has no MCP twin for the public override route",
  reset_queue_concurrency: "the CLI has no MCP twin for the public reset route",
  archive_queue: "queues are only archived in the dashboard",
  unarchive_queue: "queues are only unarchived in the dashboard",
  pause_environment: "environments are only paused in the dashboard",
  resume_environment: "environments are only resumed in the dashboard",
};

// Read tools that send the caller's input outside the deployment.
const OPEN_WORLD_READ_TOOLS = ["search_docs"];

type WriteToolExpectation = {
  approval: "required" | "configurable" | { none: string };
  destructive: boolean;
  openWorld: boolean;
};

const WRITE_TOOL_APPROVAL: Record<string, WriteToolExpectation> = {
  replay_webhook_delivery: { approval: "required", destructive: true, openWorld: true },
  generate_webhook_secret: { approval: "required", destructive: true, openWorld: false },
  set_webhook_secret: { approval: "required", destructive: true, openWorld: false },
  remove_webhook_secret: { approval: "required", destructive: true, openWorld: false },
  generate_webhook_verify_token: { approval: "required", destructive: true, openWorld: false },
  pause_webhook_endpoint: { approval: "configurable", destructive: true, openWorld: false },
  resume_webhook_endpoint: { approval: "configurable", destructive: true, openWorld: true },
  cancel_webhook_waiter: { approval: "configurable", destructive: true, openWorld: true },
  complete_waitpoint_token: { approval: "required", destructive: true, openWorld: true },
  submit_feedback: {
    approval: { none: "only logs a report about the MCP server, touches no project data" },
    destructive: false,
    openWorld: false,
  },
  send_agent_message: {
    approval: { none: "covered by the start_agent_chat confirmation for that chat" },
    destructive: true,
    openWorld: true,
  },
  close_agent_chat: {
    approval: { none: "covered by the start_agent_chat confirmation for that chat" },
    destructive: true,
    openWorld: true,
  },
  cancel_run: { approval: "configurable", destructive: true, openWorld: true },
  replay_run: { approval: "configurable", destructive: true, openWorld: true },
  replay_run_to_environment: { approval: "required", destructive: true, openWorld: true },
  reset_run_idempotency_key: { approval: "configurable", destructive: true, openWorld: false },
  update_run_metadata: { approval: "configurable", destructive: true, openWorld: false },
  add_run_tags: { approval: "configurable", destructive: false, openWorld: false },
  reschedule_run: { approval: "configurable", destructive: true, openWorld: false },
  create_bulk_action: { approval: "required", destructive: true, openWorld: true },
  abort_bulk_action: { approval: "configurable", destructive: true, openWorld: false },
  trigger_task: { approval: "configurable", destructive: true, openWorld: true },
  batch_trigger_tasks: { approval: "required", destructive: true, openWorld: true },
  create_alert: { approval: "configurable", destructive: false, openWorld: true },
  resolve_alert: { approval: "configurable", destructive: true, openWorld: true },
  update_alert: { approval: "configurable", destructive: true, openWorld: true },
  stop_alert: { approval: "configurable", destructive: true, openWorld: true },
  activate_alert: { approval: "configurable", destructive: true, openWorld: true },
  delete_alert: { approval: "required", destructive: true, openWorld: true },
  create_alert_group: { approval: "configurable", destructive: true, openWorld: true },
  ungroup_alert: { approval: "required", destructive: true, openWorld: true },
  create_dashboard: { approval: "configurable", destructive: false, openWorld: false },
  set_dashboard_widgets: { approval: "configurable", destructive: true, openWorld: false },
  update_dashboard_widget: { approval: "configurable", destructive: true, openWorld: false },
  update_dashboard: { approval: "configurable", destructive: true, openWorld: false },
  delete_dashboard: { approval: "required", destructive: true, openWorld: false },
  promote_prompt_version: { approval: "configurable", destructive: true, openWorld: false },
  create_prompt_override: { approval: "configurable", destructive: true, openWorld: false },
  update_prompt_override: { approval: "configurable", destructive: true, openWorld: false },
  remove_prompt_override: { approval: "configurable", destructive: true, openWorld: false },
  reactivate_prompt_override: { approval: "configurable", destructive: true, openWorld: false },
  start_agent_chat: { approval: "configurable", destructive: true, openWorld: true },
  write_session_channel: { approval: "configurable", destructive: true, openWorld: true },
  update_session: { approval: "configurable", destructive: true, openWorld: false },
  close_session: { approval: "configurable", destructive: true, openWorld: true },
  create_project_in_org: { approval: "configurable", destructive: false, openWorld: false },
  delete_playground_conversation: { approval: "required", destructive: true, openWorld: false },
  create_schedule: { approval: "configurable", destructive: true, openWorld: true },
  update_schedule: { approval: "configurable", destructive: true, openWorld: true },
  activate_schedule: { approval: "configurable", destructive: true, openWorld: true },
  deactivate_schedule: { approval: "configurable", destructive: true, openWorld: false },
  delete_schedule: { approval: "required", destructive: true, openWorld: false },
  resolve_error: { approval: "configurable", destructive: true, openWorld: false },
  ignore_error: { approval: "configurable", destructive: true, openWorld: false },
  unresolve_error: { approval: "configurable", destructive: true, openWorld: false },
  promote_deployment: { approval: "configurable", destructive: true, openWorld: true },
  rollback_deployment: { approval: "configurable", destructive: true, openWorld: true },
  cancel_deployment: { approval: "configurable", destructive: true, openWorld: false },
  redeploy_deployment: { approval: "required", destructive: true, openWorld: true },
  deploy_tracked_branch: { approval: "required", destructive: true, openWorld: true },
  create_branch: { approval: "configurable", destructive: false, openWorld: false },
  archive_branch: { approval: "required", destructive: true, openWorld: false },
  set_preview_auto_archive: { approval: "required", destructive: true, openWorld: false },
  set_default_region: { approval: "configurable", destructive: true, openWorld: false },
  rename_project: { approval: "required", destructive: true, openWorld: false },
  delete_project: { approval: "required", destructive: true, openWorld: false },
  pause_queue: { approval: "configurable", destructive: true, openWorld: false },
  resume_queue: { approval: "configurable", destructive: true, openWorld: true },
  override_queue_concurrency: { approval: "configurable", destructive: true, openWorld: true },
  reset_queue_concurrency: { approval: "configurable", destructive: true, openWorld: true },
  archive_queue: { approval: "required", destructive: true, openWorld: false },
  unarchive_queue: { approval: "required", destructive: true, openWorld: false },
  pause_environment: { approval: "required", destructive: true, openWorld: false },
  resume_environment: { approval: "configurable", destructive: true, openWorld: true },
};

type CliTool = {
  description?: string;
  inputSchema: z.ZodRawShape;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    openWorldHint?: boolean;
  };
};

// Drives the CLI's own registerTools so name/description/schema come from the real definitions.
function collectCliTools(readonly: boolean) {
  const tools = new Map<string, CliTool>();
  registerTools({
    options: { readonly, skipTelemetry: false },
    server: {
      registerTool: (name: string, config: CliTool) => {
        tools.set(name, config);
      },
    },
  } as any);
  return tools;
}

const cliAll = collectCliTools(false);
const cliReadable = collectCliTools(true);
if (telemetryDisabled !== undefined) process.env.TRIGGER_TELEMETRY_DISABLED = telemetryDisabled;
const cliWriteNames = [...cliAll.keys()].filter((name) => !cliReadable.has(name));

// toolsMetadata also holds keys the CLI never registers (e.g. get_tasks), so use registered tools.
const expectedRead = [...cliReadable.keys()].filter((name) => !LOCAL_ONLY.includes(name)).sort();
const expectedWrite = cliWriteNames
  .filter((name) => !LOCAL_ONLY.includes(name) && !pendingWriteTools.includes(name))
  .sort();
const expectedTools = [...expectedRead, ...expectedWrite].sort();

function classifyHostedTools(hosted: string[], cli: string[], remoteOnly: string[]) {
  const cliSet = new Set(cli);
  const remoteOnlySet = new Set(remoteOnly);
  return {
    shared: hosted.filter((name) => cliSet.has(name)).sort(),
    undeclared: hosted.filter((name) => !cliSet.has(name) && !remoteOnlySet.has(name)).sort(),
    remoteOnlyWithCliTwin: remoteOnly.filter((name) => cliSet.has(name)).sort(),
    remoteOnlyUnregistered: remoteOnly.filter((name) => !hosted.includes(name)).sort(),
  };
}

const toJson = (shape: z.ZodRawShape) => z.toJSONSchema(z.object(shape), { io: "input" });

const REMOTE_DESCRIBED = ["projectRef", "environment", "branch"];
const REMOTE_ONLY_ARGS: Record<string, string[]> = {};
// Args the remote tool deliberately narrows; only enum and description may differ from the CLI.
const REMOTE_NARROWED_ARGS: Record<string, string[]> = {
  query: ["scope"],
  run_dashboard_query: ["scope"],
};
const twinSchema = (shape: z.ZodRawShape, remoteOnly: string[] = [], narrowed: string[] = []) => {
  const { configPath: _configPath, ...kept } = shape;
  const rest = Object.fromEntries(
    Object.entries(kept).filter(([key]) => !remoteOnly.includes(key))
  );
  const json = toJson(rest) as {
    properties?: Record<string, { description?: string; default?: unknown; enum?: unknown }>;
  };
  for (const name of REMOTE_DESCRIBED) delete json.properties?.[name]?.description;
  for (const name of narrowed) {
    delete json.properties?.[name]?.enum;
    delete json.properties?.[name]?.description;
  }
  if ("runId" in rest) delete json.properties?.environment?.default;
  return json;
};

// The formats JSON Schema 2020-12 defines. Anything else is a custom format a client may not know.
const STANDARD_FORMATS = new Set([
  "date-time",
  "date",
  "time",
  "duration",
  "email",
  "idn-email",
  "hostname",
  "idn-hostname",
  "ipv4",
  "ipv6",
  "uri",
  "uri-reference",
  "iri",
  "iri-reference",
  "uuid",
  "uri-template",
  "json-pointer",
  "relative-json-pointer",
  "regex",
]);

function formatsIn(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) formatsIn(item, found);
  } else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (key === "format" && typeof value === "string") found.push(value);
      else formatsIn(value, found);
    }
  }
  return found;
}

describe("MCP remote/CLI contract", () => {
  // Catches: a hosted tool with no CLI twin slipping in undeclared, a REMOTE_ONLY entry with a CLI twin, or a stale REMOTE_ONLY entry.
  it("registers exactly the CLI read and write tools plus declared remote-only tools, each once, and nothing outside toolsMetadata", () => {
    const hosted = mcpTools.map((t) => t.name);
    const result = classifyHostedTools(hosted, [...cliAll.keys()], Object.keys(REMOTE_ONLY));
    expect(result.undeclared).toEqual([]);
    expect(result.remoteOnlyWithCliTwin).toEqual([]);
    expect(result.remoteOnlyUnregistered).toEqual([]);
    expect(result.shared).toEqual(expectedTools);
    expect([...hosted].sort()).toEqual([...expectedTools, ...Object.keys(REMOTE_ONLY)].sort());
    for (const name of hosted) {
      if (!(name in REMOTE_ONLY)) expect(Object.keys(toolsMetadata)).toContain(name);
    }
  });

  it.each(expectedTools)(
    "%s matches the CLI title, hints, description and input schema",
    (name) => {
      const remote = mcpTools.find((t) => t.name === name)!;
      const cli = cliAll.get(name)!;
      const meta = toolsMetadata[name as keyof typeof toolsMetadata];
      expect(remote.title).toBe(meta.title);
      expect(remote.description).toBe(meta.description);
      expect(remote.annotations).toEqual(cli.annotations);
      const narrowed = REMOTE_NARROWED_ARGS[name];
      for (const arg of narrowed ?? []) {
        expect(twinSchema(remote.inputSchema).properties?.[arg]?.enum).toEqual(["environment"]);
      }
      expect(twinSchema(remote.inputSchema, REMOTE_ONLY_ARGS[name], narrowed)).toEqual(
        twinSchema(cli.inputSchema, [], narrowed)
      );
    }
  );

  it("lists only arguments the remote tool has and the CLI twin lacks as remote-only", () => {
    for (const [name, args] of Object.entries(REMOTE_ONLY_ARGS)) {
      const remote = mcpTools.find((t) => t.name === name)!;
      const cli = cliAll.get(name)!;
      for (const arg of args) {
        expect(Object.keys(remote.inputSchema)).toContain(arg);
        expect(Object.keys(cli.inputSchema)).not.toContain(arg);
      }
    }
  });

  // Catches: a write tool (by annotations, class, CLI twin or write auth) with no approval class or a wrong one, a class that disagrees with whether the gate confirms it, or wrong destructive/open-world hints.
  it("gives every write tool its approval class and hints, none exactly for the unconfirmed ones", () => {
    const writeTools = mcpTools.filter(
      (t) =>
        t.annotations?.readOnlyHint === false ||
        t.approval !== undefined ||
        expectedWrite.includes(t.name) ||
        (t.auth !== undefined && !("public" in t.auth) && t.auth.action !== "read")
    );
    const actual = Object.fromEntries(
      writeTools.map((t) => [
        t.name,
        {
          approval: t.approval,
          confirms: t.confirm === true,
          destructive: t.annotations?.destructiveHint,
          openWorld: t.annotations?.openWorldHint,
        },
      ])
    );
    const expected = Object.fromEntries(
      Object.entries(WRITE_TOOL_APPROVAL).map(([name, { approval, destructive, openWorld }]) => [
        name,
        typeof approval === "string"
          ? { approval, confirms: true, destructive, openWorld }
          : { approval: "none", confirms: false, destructive, openWorld },
      ])
    );
    expect(actual).toEqual(expected);
  });

  // Catches: a hint left to the client's default, an extra hint such as idempotentHint, a write tool marked read-only, or a read tool with write hints.
  it("declares all three hints on every tool, and the read set on every read tool", () => {
    for (const { name, annotations } of mcpTools) {
      const { title: _title, ...hints } = annotations ?? {};
      expect({ name, hints }).toEqual({
        name,
        hints:
          name in WRITE_TOOL_APPROVAL
            ? {
                readOnlyHint: false,
                destructiveHint: expect.any(Boolean),
                openWorldHint: expect.any(Boolean),
              }
            : {
                readOnlyHint: true,
                destructiveHint: false,
                openWorldHint: OPEN_WORLD_READ_TOOLS.includes(name),
              },
      });
    }
  });

  it("leaves only the agent-chat and session write tools pending", () => {
    expect([...pendingWriteTools].sort()).toEqual(
      cliWriteNames
        .filter((name) => !LOCAL_ONLY.includes(name) && !expectedWrite.includes(name))
        .sort()
    );
    const registered = mcpTools.map((t) => t.name);
    for (const name of pendingWriteTools) expect(registered).not.toContain(name);
  });

  // Catches: a string check (startsWith, endsWith, includes, lowercase, ...) that zod prints as a
  // custom `format`, which JSON Schema validators in strict mode refuse to compile.
  it("advertises only standard JSON Schema formats in input schemas", () => {
    const tools = [
      ...mcpTools.map((t) => ({ name: `remote ${t.name}`, shape: t.inputSchema })),
      ...[...cliAll].map(([name, t]) => ({ name: `cli ${name}`, shape: t.inputSchema })),
    ];
    const custom = tools.flatMap(({ name, shape }) =>
      formatsIn(toJson(shape))
        .filter((format) => !STANDARD_FORMATS.has(format))
        .map((format) => `${name}: ${format}`)
    );
    expect(custom).toEqual([]);
  });
});
