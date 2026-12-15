import { describe, expect, it } from "vitest";
import { indexErrorLine, indexFailureLog, INDEX_STDERR_TAIL_LENGTH } from "./indexErrorLine.js";

describe("indexFailureLog", () => {
  // Catches: the index step's stderr reaching the build log only inside the base64 error line, so
  // the saved log and the end of the log the CLI prints without the line don't show it
  it("prints the step's stderr readable, its end only, before the error line", () => {
    const errorData = {
      name: "Error",
      message: "Indexing timed out",
      stderr: ["first stderr line", "x".repeat(INDEX_STDERR_TAIL_LENGTH), "last stderr line"].join(
        "\n"
      ),
    };

    const lines = indexFailureLog(errorData).split("\n");
    const readable = lines.slice(0, -1).join("\n");

    expect(lines[0]).toBe("Failed to index the bundle: Indexing timed out");
    expect(readable).toContain("last stderr line");
    expect(readable).not.toContain("first stderr line");
    expect(readable.length).toBeLessThan(INDEX_STDERR_TAIL_LENGTH + 200);
    expect(lines.at(-1)).toBe(indexErrorLine(errorData));
  });
});
