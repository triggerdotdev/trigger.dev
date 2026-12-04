import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { McpContext } from "./context.js";
import { registerTools } from "./tools.js";

describe("CLI MCP tool arguments", () => {
  let client: Client;

  beforeAll(async () => {
    const server = new McpServer({ name: "trigger.dev", version: "test" });
    registerTools(new McpContext(server, { skipTelemetry: true }));
    client = new Client({ name: "arguments-test", version: "test" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });

  afterAll(async () => {
    await client.close();
  });

  it.each([
    {
      case: "a typo in an optional field",
      name: "dev_server_status",
      args: { line: 5 },
      isError: true,
      text: "Unknown field line; did you mean lines?",
    },
    {
      case: "a typo in a required field",
      name: "trigger_task",
      args: { projectRef: "proj_x", environment: "dev", task_id: "hello", payload: {} },
      isError: true,
      text: "Unknown field task_id; did you mean taskId?",
    },
    {
      case: "an unknown field with no close field",
      name: "dev_server_status",
      args: { foo: 5 },
      isError: true,
      text: "Unknown field foo. Known fields: lines.",
    },
    {
      case: "an unknown field with hidden characters",
      name: "dev_server_status",
      args: { "lin‮s": 5 },
      isError: true,
      text: 'Unknown field "lin\\u202es"; did you mean lines?',
    },
    {
      case: "a valid call",
      name: "dev_server_status",
      args: { lines: 5 },
      isError: false,
      text: "## Dev Server Status: stopped",
    },
    {
      case: "a placeholder on a tool without inputs",
      name: "stop_dev_server",
      args: { placeholder: true },
      isError: false,
      text: "Dev server is not running.",
    },
  ])("answers $case", async ({ name, args, isError, text }) => {
    const result = await client.callTool({ name, arguments: args });
    const [content] = result.content as Array<{ type: string; text: string }>;
    expect(!!result.isError).toBe(isError);
    expect(content!.text).toContain(text);
  });

  it("lists closed input schemas only for tools that declare inputs", async () => {
    const { tools } = await client.listTools();
    const schema = (name: string) => tools.find((tool) => tool.name === name)!.inputSchema;
    expect(schema("dev_server_status").additionalProperties).toBe(false);
    expect(schema("stop_dev_server").additionalProperties).toBeUndefined();
  });
});
