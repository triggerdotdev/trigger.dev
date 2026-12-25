import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { configureDevCommand, DevCommandOptions, shouldSkipMcpInstall } from "./dev.js";

describe("dev --skip-mcp-install", () => {
  it("maps --skip-mcp-install through Commander and DevCommandOptions", () => {
    const program = new Command();
    configureDevCommand(program);

    const devCommand = program.commands.find((cmd) => cmd.name() === "dev");
    const startCommand = devCommand?.commands.find((cmd) => cmd.name() === "start");
    expect(startCommand).toBeDefined();

    startCommand!.parse(["node", "trigger", "--skip-mcp-install"], { from: "user" });
    const parsed = DevCommandOptions.parse(startCommand!.opts());

    expect(parsed.skipMcpInstall).toBe(true);
    expect(shouldSkipMcpInstall(parsed)).toBe(true);
  });

  it("defaults to false when omitted and preserves skipMCPInstall compatibility", () => {
    const defaults = DevCommandOptions.parse({});
    expect(shouldSkipMcpInstall(defaults)).toBe(false);

    const legacy = DevCommandOptions.parse({ skipMCPInstall: true });
    expect(shouldSkipMcpInstall(legacy)).toBe(true);
  });
});
