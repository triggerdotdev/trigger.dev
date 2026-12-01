import { describe, expect, it } from "vitest";
import { escapeInvisible, escapeName } from "~/mcp/tools/format/previewEscape";

describe("escapeName", () => {
  const pairs: Array<[string, string]> = [
    ["\\‮", "\\u202e"],
    ["a\\b", "a\\\\b"],
  ];

  it.each(pairs)("renders %j and %j differently", (first, second) => {
    expect(escapeName(first)).not.toBe(escapeName(second));
  });

  it.each([
    ["Acme Client", "Acme Client"],
    ["a‮b", "a\\u202eb"],
    ["a\\b", "a\\\\b"],
    ["\\‮", "\\\\\\u202e"],
  ])("renders %j as %j", (name, rendered) => {
    expect(escapeName(name)).toBe(rendered);
  });
});

describe("escapeInvisible", () => {
  it("leaves a backslash alone", () => {
    expect(escapeInvisible("a\\u202e‮")).toBe("a\\u202e\\u202e");
  });
});
