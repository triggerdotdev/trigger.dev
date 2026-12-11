import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpContext } from "./context.js";
import { registerTools } from "./tools.js";

const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const write = (destructiveHint: boolean, openWorldHint: boolean) => ({
  readOnlyHint: false,
  destructiveHint,
  openWorldHint,
});

const TOOLS: Record<string, typeof read> = {
  search_docs: { ...read, openWorldHint: true },
  list_orgs: read,
  list_projects: read,
  get_current_worker: read,
  get_task_schema: read,
  list_runs: read,
  get_run_details: read,
  get_span_details: read,
  wait_for_run_to_complete: read,
  list_deploys: read,
  list_preview_branches: read,
  get_query_schema: read,
  query: read,
  list_dashboards: read,
  run_dashboard_query: read,
  whoami: read,
  list_profiles: read,
  dev_server_status: read,
  list_prompts: read,
  get_prompt_versions: read,
  list_agents: read,
  read_session_channel: read,
  get_report: read,
  list_alert_capabilities: read,
  list_alerts: read,
  list_webhook_endpoints: read,
  get_webhook_endpoint_details: read,
  list_webhook_deliveries: read,
  get_webhook_delivery: read,
  submit_feedback: write(false, false),
  create_project_in_org: write(false, false),
  initialize_project: write(false, true),
  switch_profile: write(true, false),
  start_dev_server: write(true, true),
  stop_dev_server: write(true, true),
  trigger_task: write(true, true),
  cancel_run: write(true, true),
  replay_run: write(true, true),
  deploy: write(true, true),
  create_dashboard: write(false, false),
  set_dashboard_widgets: write(true, false),
  promote_prompt_version: write(true, false),
  create_prompt_override: write(true, false),
  update_prompt_override: write(true, false),
  remove_prompt_override: write(true, false),
  reactivate_prompt_override: write(true, false),
  start_agent_chat: write(true, true),
  send_agent_message: write(true, true),
  close_agent_chat: write(true, true),
  write_session_channel: write(true, true),
  create_alert: write(false, true),
  resolve_alert: write(true, true),
  replay_webhook_delivery: write(true, true),
  generate_webhook_secret: write(true, false),
  set_webhook_secret: write(true, false),
};

const TELEMETRY_ONLY = ["submit_feedback"];
// Write by their hints, but kept under --readonly because they only touch the local machine.
const KEPT_UNDER_READONLY = ["switch_profile", "start_dev_server", "stop_dev_server"];

async function registeredHints(options: { skipTelemetry: boolean; readonly?: boolean }) {
  const server = new McpServer({ name: "trigger.dev", version: "test" });
  registerTools(new McpContext(server, options));
  const client = new Client({ name: "annotations-test", version: "test" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const { tools } = await client.listTools();
  await client.close();
  return Object.fromEntries(
    tools.map((tool) => {
      const { title: _title, ...hints } = tool.annotations ?? {};
      return [tool.name, hints];
    })
  );
}

describe("CLI MCP tool annotations", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // Catches: a hint missing or wrong on any tool, an extra hint, or a new tool registered without a table entry.
  it.each([
    { telemetry: "off", skipTelemetry: true, hidden: TELEMETRY_ONLY },
    { telemetry: "on", skipTelemetry: false, hidden: [] as string[] },
  ])(
    "registers every tool with its expected hints, telemetry $telemetry",
    async ({ skipTelemetry, hidden }) => {
      vi.stubEnv("TRIGGER_TELEMETRY_DISABLED", undefined);
      const expected = Object.fromEntries(
        Object.entries(TOOLS).filter(([name]) => !hidden.includes(name))
      );
      expect(await registeredHints({ skipTelemetry })).toEqual(expected);
    }
  );

  // Catches: a write tool left out of WRITE_TOOLS (kept under --readonly) or a read tool added to it.
  it("hides every write tool under --readonly except the local ones", async () => {
    vi.stubEnv("TRIGGER_TELEMETRY_DISABLED", undefined);
    const kept = Object.keys(await registeredHints({ skipTelemetry: false, readonly: true }));
    const expected = Object.entries(TOOLS)
      .filter(([name, hints]) => hints.readOnlyHint || KEPT_UNDER_READONLY.includes(name))
      .map(([name]) => name);
    expect(kept.sort()).toEqual(expected.sort());
  });
});
