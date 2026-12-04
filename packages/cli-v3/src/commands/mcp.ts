import { intro, outro } from "@clack/prompts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { VERSION } from "@trigger.dev/core";
import { tryCatch } from "@trigger.dev/core/utils";
import type { Command } from "commander";
import type { Writable } from "node:stream";
import { z } from "zod";
import {
  CommonCommandOptions,
  commonOptions,
  isExplicitProfile,
  wrapCommandAction,
} from "../cli/common.js";
import { buildInstructions, checkLatestVersion, serverMetadata } from "../mcp/config.js";
import { McpContext } from "../mcp/context.js";
import { toMcpContextOptions } from "../mcp/contextOptions.js";
import { FileLogger } from "../mcp/logger.js";
import { registerPrompts } from "../mcp/prompts.js";
import { registerTools } from "../mcp/tools.js";
import { printStandloneInitialBanner, updateCheck } from "../utilities/initialBanner.js";
import { logger } from "../utilities/logger.js";
import { handleInitialized } from "../mcp/startup.js";
import { closeLegacyTraceDir } from "../mcp/traceCache.js";
import { claimStdout } from "../mcp/stdout.js";
import { installMcpServer } from "./install-mcp.js";
import { initiateSkillsInstallWizard } from "./skills.js";

const McpCommandOptions = CommonCommandOptions.extend({
  projectRef: z.string().optional(),
  logFile: z.string().optional(),
  devOnly: z.boolean().default(false),
  readonly: z.boolean().default(false),
  install: z.boolean().default(false),
});

export type McpCommandOptions = z.infer<typeof McpCommandOptions>;

export function configureMcpCommand(
  program: Command,
  run = mcpCommand,
  claim: () => Writable = claimStdout
) {
  return commonOptions(
    program
      .command("mcp")
      .description("Run the MCP server")
      .option("-p, --project-ref <project ref>", "The project ref to use")
      .option(
        "--dev-only",
        "Only run the MCP server for the dev environment. Attempts to access other environments will fail."
      )
      .option(
        "--readonly",
        "Run in read-only mode. Write tools (deploy, trigger_task, cancel_run, replay_run) are hidden from the AI."
      )
      .option("--log-file <log file>", "The file to log to")
      .option(
        "--install",
        "Run the interactive install wizard instead of starting the server. Bare `mcp` always starts the server (so clients that spawn it over a PTY don't get stuck in the wizard)."
      )
  ).action(async (options, command: Command) => {
    // Before the first log line; the install wizard keeps the terminal.
    const transportStdout = options.install ? undefined : claim();
    wrapCommandAction("mcp", McpCommandOptions, options, async (opts) => {
      await run(opts, isExplicitProfile(command), transportStdout);
    });
  });
}

async function mcpCommand(
  options: McpCommandOptions,
  profileFromFlag: boolean,
  transportStdout?: Writable
) {
  // The install wizard runs ONLY when explicitly requested (`trigger mcp --install`).
  // Bare `trigger mcp` always starts the server — MCP hosts (e.g. Claude Code) spawn it
  // over a PTY, so `process.stdout.isTTY` is true even though no human is there; gating
  // the wizard on isTTY made the server never start and the client time out.
  if (options.install) {
    await printStandloneInitialBanner(true, options.profile);

    intro("Welcome to the Trigger.dev MCP server install wizard 🧙");

    const [installError] = await tryCatch(
      installMcpServer(
        { yolo: false, tag: VERSION as string, logLevel: "log" },
        {
          source: "mcp",
          skipTelemetry: options.skipTelemetry,
          profile: options.profile,
          apiUrl: options.apiUrl,
        }
      )
    );

    if (installError) {
      outro(`Failed to install MCP server: ${installError.message}`);
      return;
    }

    await initiateSkillsInstallWizard({});

    return;
  }

  const protocolStdout = transportStdout ?? claimStdout();
  logger.loggerLevel = "none";
  closeLegacyTraceDir();

  const latestVersion = await checkLatestVersion(updateCheck);

  const server = new McpServer(
    {
      name: serverMetadata.name,
      version: serverMetadata.version,
    },
    {
      instructions: buildInstructions(serverMetadata.version, latestVersion),
    }
  );

  server.server.oninitialized = async () => {
    await handleInitialized({
      log: () => fileLogger?.log("initialized mcp command", { options, argv: process.argv }),
      loadProjectProfile: () => context.loadProjectProfile(),
      sessionStarted: () => context.telemetry.sessionStarted(server.server.getClientVersion()),
    });
  };

  // Start receiving messages on stdin and sending messages on stdout
  const transport = new StdioServerTransport(process.stdin, protocolStdout);

  const fileLogger: FileLogger | undefined = options.logFile
    ? new FileLogger(options.logFile, server)
    : undefined;

  const context = new McpContext(server, toMcpContextOptions(options, fileLogger, profileFromFlag));

  registerTools(context);
  registerPrompts(context);

  await server.connect(transport);

  // Clients kill stdio servers abruptly, so flush what is queued as soon as we are told to stop.
  const flushTelemetry = () => context.telemetry.shutdown(1000);
  process.stdin.on("close", () => void flushTelemetry());
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.removeAllListeners(signal);
    process.on(signal, () => void flushTelemetry().finally(() => process.exit(0)));
  }
}
