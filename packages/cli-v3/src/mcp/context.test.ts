import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import { McpContext } from "./context.js";

describe("McpContext.switchProfile", () => {
  it("drops traces cached under the previous profile", () => {
    const ctx = new McpContext(new McpServer({ name: "test", version: "0.0.0" }), {
      skipTelemetry: true,
    });
    ctx.traceCache.store("run_1", "COMPLETED", "trace");

    ctx.switchProfile("other");

    expect(ctx.traceCache.read("run_1")).toBeUndefined();
  });
});
