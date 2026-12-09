import { describe, expect, it } from "vitest";
import {
  clientInfoFromInitialize,
  missingCapabilityEvent,
  newMcpSessionId,
  sanitizeMcpSessionId,
  sessionHandling,
  toolCalledProperties,
  userAgentOf,
} from "~/mcp/sessionTelemetry";

const UUID = "3f2b8c1e-5a4d-4e6f-9a7b-1c2d3e4f5a6b";

describe("sanitizeMcpSessionId", () => {
  it.each([
    ["minted id", newMcpSessionId(), true],
    ["wrong prefix", UUID, false],
    ["injected suffix", `mcps_${UUID}\nx`, false],
    ["too short", "mcps_abc", false],
    ["missing", undefined, false],
  ])("%s", (_name, value, kept) => {
    expect(sanitizeMcpSessionId(value)).toBe(kept ? value : undefined);
  });
});

describe("sessionHandling", () => {
  const valid = newMcpSessionId();
  const headers = new Headers({ "mcp-session-id": valid });

  // Catches: a modern call trusting a client-sent session id instead of grouping server-side.
  it("honours the header only in the legacy era", () => {
    expect(sessionHandling("legacy", headers)).toEqual({ mcpSessionId: valid, stitch: false });
    expect(sessionHandling("modern", headers)).toEqual({ mcpSessionId: undefined, stitch: true });
  });
});

describe("toolCalledProperties", () => {
  // Catches: argument values leaking into the event, or unsorted keys.
  it("carries sorted argument names and never their values", () => {
    const props = toolCalledProperties({
      tool: "query",
      outcome: "ok",
      durationMs: 12,
      args: { query: "SELECT secret", period: "7d", skipped: undefined },
      tokenKind: "pat",
    });

    expect(props.argKeys).toEqual(["period", "query"]);
    expect(JSON.stringify(props)).not.toContain("SELECT secret");
    expect(props.surface).toBe("remote");
    expect(props.$mcp_source).toBe("posthog_mcp_analytics");
  });

  // Catches: the modern-era client identity not reaching the event.
  it("maps the client identity, and omits it without one", () => {
    const base = { tool: "query", outcome: "ok", durationMs: 1, args: {}, tokenKind: "pat" };
    const client = {
      clientName: "claude-code",
      clientVersion: "2.1",
      protocolVersion: "2026-07-28",
    };

    expect(toolCalledProperties({ ...base, client })).toMatchObject({
      $mcp_client_name: "claude-code",
      $mcp_client_version: "2.1",
      $mcp_protocol_version: "2026-07-28",
    });
    expect(toolCalledProperties(base)).toMatchObject({
      $mcp_client_name: undefined,
      $mcp_protocol_version: undefined,
    });
  });
});

describe("toolCalledProperties errorKind", () => {
  const base = { tool: "query", outcome: "error", durationMs: 1, args: {}, tokenKind: "pat" };

  // Catches: the error kind missing from $mcp_error_message, or overriding a refusal kind.
  it("reports the kind, and lets a refusal kind win the message", () => {
    expect(toolCalledProperties({ ...base, errorKind: "concurrency_limit" })).toMatchObject({
      errorKind: "concurrency_limit",
      $mcp_error_message: "concurrency_limit",
    });
    expect(
      toolCalledProperties({ ...base, errorKind: "invalid_query", refusalKind: "forbidden" })
    ).toMatchObject({ errorKind: "invalid_query", $mcp_error_message: "forbidden" });
  });
});

describe("toolCalledProperties concurrency wait", () => {
  const base = { tool: "query", outcome: "ok", durationMs: 1, args: {}, tokenKind: "pat" };
  const keys = ["concurrency_wait_outcome", "concurrency_wait_ms", "concurrency_wait_attempts"];

  it("reports the wait on a successful call", () => {
    const wait = { outcome: "waited", waitMs: 420, attempts: 3 } as const;

    expect(
      toolCalledProperties({ ...base, concurrencyWait: wait, concurrencyLane: "mcp" })
    ).toMatchObject({
      concurrency_wait_outcome: "waited",
      concurrency_wait_ms: 420,
      concurrency_wait_attempts: 3,
      concurrency_lane: "mcp",
    });
  });

  it("has no wait keys when nothing was attached", () => {
    const props = toolCalledProperties(base);

    expect(keys.filter((key) => key in props)).toEqual([]);
  });
});

describe("toolCalledProperties $mcp_is_error", () => {
  it.each([
    ["error", undefined, true],
    ["ok", undefined, false],
    ["pending", undefined, false],
    ["denied", "not_authorized", true],
    ["insufficient_scope", "insufficient_scope", true],
  ] as const)("%s with refusal kind %s", (outcome, refusalKind, isError) => {
    const props = toolCalledProperties({
      tool: "query",
      outcome,
      refusalKind,
      durationMs: 1,
      args: {},
      tokenKind: "pat",
    });
    expect(props.$mcp_is_error).toBe(isError);
  });
});

describe("toolCalledProperties $mcp_error_message", () => {
  const base = { tool: "query", durationMs: 1, args: {}, tokenKind: "pat" };

  it("is the refusal kind, never the deny reason", () => {
    const props = toolCalledProperties({
      ...base,
      outcome: "denied",
      refusalKind: "forbidden",
      denyReason: "secret reason text",
    });
    expect(props.$mcp_error_message).toBe("forbidden");
  });

  it.each([
    ["ok", undefined],
    ["error", undefined],
    ["error", "text that is not a kind"],
  ])("is absent for %s without a refusal kind", (outcome, denyReason) => {
    const props = toolCalledProperties({ ...base, outcome, denyReason });
    expect("$mcp_error_message" in props).toBe(false);
  });
});

describe("missingCapabilityEvent", () => {
  const valid = newMcpSessionId();
  const headers = new Headers({ "mcp-session-id": valid });

  it("is the $mcp_missing_capability event with the message as $mcp_intent", () => {
    const event = missingCapabilityEvent({
      type: "missing_capability",
      message: "need X",
      headers: new Headers(),
    });
    expect(event?.event).toBe("$mcp_missing_capability");
    expect(event?.properties.$mcp_intent).toBe("need X");
  });

  it.each([undefined, "other", "workaround"])("is absent for type %s", (type) => {
    const event = missingCapabilityEvent({ type, message: "need X", headers: new Headers() });
    expect(event).toBeUndefined();
  });

  it("carries the session header only for the legacy era", () => {
    const input = { type: "missing_capability", message: "m", headers };
    const legacy = missingCapabilityEvent({ ...input, era: "legacy" })?.properties;
    expect(legacy?.$session_id).toBe(valid);
    for (const era of ["modern", undefined]) {
      const props = missingCapabilityEvent({ ...input, era })?.properties;
      expect(props).toBeDefined();
      expect("$session_id" in props!).toBe(false);
      expect("$mcp_session_id" in props!).toBe(false);
    }
  });
});

describe("clientInfoFromInitialize", () => {
  it("reads the client name and version", () => {
    expect(
      clientInfoFromInitialize({ params: { clientInfo: { name: "claude-code", version: "2.1" } } })
    ).toEqual({ clientName: "claude-code", clientVersion: "2.1" });
    expect(clientInfoFromInitialize({ params: {} })).toEqual({
      clientName: undefined,
      clientVersion: undefined,
    });
  });
});

describe("userAgentOf", () => {
  it("drops an empty header and caps long ones", () => {
    expect(userAgentOf(new Headers({ "user-agent": "" }))).toBeUndefined();
    expect(userAgentOf(new Headers({ "user-agent": "a".repeat(300) }))).toHaveLength(200);
  });
});
