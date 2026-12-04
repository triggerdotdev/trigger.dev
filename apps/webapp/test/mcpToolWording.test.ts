import { describe, expect, it } from "vitest";

import { logDownloadMessage } from "~/mcp/tools/format/logDownload";
import { columnAllowedValues, formatSchemaTable } from "~/mcp/tools/format/query";

describe("MCP tool wording", () => {
  it.each([
    ["log", "Download the log of run"],
    ["jsonl", "Download the jsonl log of run"],
    ["markdown", "Download the markdown log of run"],
  ])("names the %s download once", (format, expected) => {
    const text = logDownloadMessage(format, "run_1", new Date(0), "https://x.test");
    expect(text).toContain(expected);
    expect(text).not.toContain("log log");
  });

  it("does not double the period after a description", () => {
    const text = formatSchemaTable({
      name: "runs",
      columns: [{ name: "id", type: "String", description: "The run id.", example: "run_1" }],
    } as never);
    expect(text).toContain("The run id. e.g. `run_1`");
    expect(text).not.toContain("..");
  });

  it("lists a shared value label once, in first-seen order", () => {
    const values = columnAllowedValues({
      allowedValues: ["A", "B", "C"],
      valueMap: { A: "Pending", B: "Pending version", C: "Pending version" },
    });
    expect(values).toEqual(["Pending", "Pending version"]);
  });
});
