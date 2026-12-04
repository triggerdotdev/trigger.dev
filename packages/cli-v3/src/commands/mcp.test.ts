import { Command } from "commander";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { configureMcpCommand } from "./mcp.js";

describe("mcp command", () => {
  it.each([
    { argv: [], expected: false },
    { argv: ["--profile", "x"], expected: true },
  ])("passes profileFromFlag $expected for $argv", async ({ argv, expected }) => {
    let profileFromFlag: boolean | undefined;
    const program = new Command();
    configureMcpCommand(
      program,
      async (_options, fromFlag) => {
        profileFromFlag = fromFlag;
      },
      () => new PassThrough()
    );

    await program.parseAsync(["node", "trigger", "mcp", "--skip-telemetry", ...argv]);

    expect(profileFromFlag).toBe(expected);
  });
});
