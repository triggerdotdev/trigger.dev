import { ApiError } from "@trigger.dev/core/v3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it, vi } from "vitest";
import { McpContext } from "./context.js";
import { queryTool } from "./tools/query.js";
import {
  errorKindOfResult,
  errorKindOfThrown,
  kindedError,
  markErrorKind,
  type McpErrorKind,
} from "./errorKind.js";
import { errorKindProperty } from "./telemetry.js";
import { registerTools, runToolCall } from "./tools.js";

describe("MCP error kind", () => {
  it.each<{ case: string; found: () => McpErrorKind; kind: McpErrorKind }>([
    {
      case: "a kinded thrown error",
      found: () => errorKindOfThrown(kindedError("missing_project", "x")),
      kind: "missing_project",
    },
    {
      case: "a thrown error with its own kind property",
      found: () => errorKindOfThrown(Object.assign(new Error("x"), { kind: "proj_secret" })),
      kind: "error",
    },
    { case: "a plain thrown error", found: () => errorKindOfThrown(new Error("x")), kind: "error" },
    {
      case: "a marked error result",
      found: () => errorKindOfResult(markErrorKind({ isError: true }, "alerts_not_enabled")),
      kind: "alerts_not_enabled",
    },
    {
      case: "an unmarked error result",
      found: () => errorKindOfResult({ isError: true }),
      kind: "error",
    },
  ])("reports $kind for $case", ({ found, kind }) => {
    expect(found()).toBe(kind);
  });

  it("adds the kind to a failed call only, never the error text", () => {
    const error = kindedError("token_failed", "secret project proj_abc failed");
    const failed = errorKindProperty({ ok: false, errorKind: errorKindOfThrown(error) });
    expect(failed).toEqual({ $mcp_error_message: "token_failed" });
    expect(JSON.stringify(failed)).not.toContain(error.message);
    expect("$mcp_error_message" in errorKindProperty({ ok: true, errorKind: "error" })).toBe(false);
  });

  it.each<{ case: string; run: () => any; ok: boolean; kind: McpErrorKind }>([
    { case: "a success", run: () => ({ content: [] }), ok: true, kind: "error" },
    {
      case: "a kinded throw",
      run: () => {
        throw kindedError("project_unavailable", "x");
      },
      ok: false,
      kind: "project_unavailable",
    },
    {
      case: "a plain throw",
      run: async () => {
        throw new Error("x");
      },
      ok: false,
      kind: "error",
    },
    {
      case: "a marked result",
      run: () => markErrorKind({ isError: true, content: [] }, "profile_fixed"),
      ok: false,
      kind: "profile_fixed",
    },
    {
      case: "an unmarked error result",
      run: () => ({ isError: true, content: [] }),
      ok: false,
      kind: "error",
    },
  ])("runToolCall reports $kind for $case", async ({ run, ok, kind }) => {
    const call = await runToolCall(run);
    expect(call.ok).toBe(ok);
    expect(call.errorKind).toBe(kind);
    expect("$mcp_error_message" in errorKindProperty(call)).toBe(!ok);
  });

  const apiError = (status: number, body?: object) =>
    new ApiError(status, undefined, "secret detail", undefined, body);
  const limiterBody = { reset: 1, limit: 2, remaining: 0 };

  it.each<{ status: number; body?: object; tool?: string; kind: McpErrorKind }>([
    { status: 400, tool: "query", kind: "query_failed" },
    { status: 422, tool: "query", kind: "query_failed" },
    { status: 400, tool: "run_dashboard_query", kind: "query_failed" },
    { status: 500, tool: "query", kind: "server_error" },
    { status: 503, tool: "run_dashboard_query", kind: "server_error" },
    { status: 404, tool: "query", kind: "error" },
    { status: 429, body: limiterBody, tool: "query", kind: "rate_limited" },
    { status: 429, body: { error: "busy" }, tool: "query", kind: "concurrency_limit" },
    { status: 429, tool: "query", kind: "rate_limited" },
    { status: 400, kind: "error" },
    { status: 429, body: limiterBody, tool: "list_runs", kind: "error" },
    { status: 500, tool: "list_runs", kind: "error" },
  ])(
    "runToolCall reports $kind for ApiError $status in $tool",
    async ({ status, body, tool, kind }) => {
      const call = await runToolCall(() => {
        throw apiError(status, body);
      }, tool);
      expect(call.errorKind).toBe(kind);
    }
  );

  it("keeps an explicit kind over the ApiError status", () => {
    const error = Object.setPrototypeOf(kindedError("token_failed", "x"), ApiError.prototype);
    Object.assign(error, { status: 429 });
    expect(errorKindOfThrown(error, "query")).toBe("token_failed");
  });

  it("records only the kind for a failed API call", async () => {
    const call = await runToolCall(() => {
      throw apiError(429, limiterBody);
    }, "query");
    const props = errorKindProperty(call);
    expect(props).toEqual({ $mcp_error_message: "rate_limited" });
    expect(JSON.stringify(props)).not.toMatch(/secret detail|429/);
  });

  it("registered query tool reports query_failed to telemetry for an API 400", async () => {
    vi.spyOn(queryTool, "handler").mockRejectedValue(apiError(400));
    const server = new McpServer({ name: "trigger.dev", version: "test" });
    const context = new McpContext(server, { skipTelemetry: true });
    const toolCalled = vi.spyOn(context.telemetry, "toolCalled").mockImplementation(() => {});
    registerTools(context);
    const client = new Client({ name: "error-kind-test", version: "test" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await client.callTool({ name: "query", arguments: { query: "x" } });
    await client.close();
    expect(toolCalled).toHaveBeenCalledWith(
      expect.objectContaining({ tool: "query", ok: false, errorKind: "query_failed" })
    );
  });
});
