import { describe, expect, it } from "vitest";
import { missingCapabilityEvent } from "./telemetry.js";

const base = {
  userId: "u",
  message: "need a tool to pause a queue",
  toolName: "list_runs",
  projectRef: "proj_abc",
  cliVersion: "1.0.0",
  identity: { $mcp_session_id: "mcps_1", surface: "local" },
};

describe("missingCapabilityEvent", () => {
  it("sends the message as the intent of a missing_capability report", () => {
    expect(missingCapabilityEvent({ ...base, type: "missing_capability" })).toEqual({
      event: "$mcp_missing_capability",
      properties: {
        $mcp_session_id: "mcps_1",
        surface: "local",
        $mcp_intent: base.message,
        toolName: "list_runs",
        projectRef: "proj_abc",
      },
    });
  });

  it.each([undefined, "other", "confusing_error"])("sends nothing for type %s", (type) => {
    expect(missingCapabilityEvent({ ...base, type })).toBeUndefined();
  });
});
