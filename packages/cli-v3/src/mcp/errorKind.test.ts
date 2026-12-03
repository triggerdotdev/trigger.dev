import { describe, expect, it } from "vitest";
import {
  errorKindOfResult,
  errorKindOfThrown,
  kindedError,
  markErrorKind,
  type McpErrorKind,
} from "./errorKind.js";
import { errorKindProperty } from "./telemetry.js";
import { runToolCall } from "./tools.js";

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
});
