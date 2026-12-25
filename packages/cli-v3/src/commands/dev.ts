import { confirm, intro, isCancel, log } from "@clack/prompts";
import { VERSION } from "@trigger.dev/core";
import { tryCatch } from "@trigger.dev/core/utils";
import { getDevBranch } from "@trigger.dev/core/v3";
import type { ResolvedConfig } from "@trigger.dev/core/v3/build";
import type { Command } from "commander";
import { Option as CommandOption } from "commander";
import { resolve } from "node:path";
import { z } from "zod";
import { CliApiClient } from "../apiClient.js";
import {
  CommonCommandOptions,
  commonOptions,
  handleTelemetry,
  wrapCommandAction,
} from "../cli/common.js";
import { loadConfig, watchConfig } from "../config.js";
import { environmentFromApiKey } from "../deploy/environment.js";
import type { DevSessionInstance } from "../dev/devSession.js";
import { startDevSession } from "../dev/devSession.js";
import { createLockFile } from "../dev/lock.js";
import { stripDevCredentials } from "../dev/runToken.js";
import { isAgent } from "../utilities/agent.js";
import { chalkError } from "../utilities/cliOutput.js";
import {
  readConfigHasSeenMCPInstallPrompt,
  writeConfigHasSeenMCPInstallPrompt,
} from "../utilities/configFiles.js";
import { printDevBanner, printStandloneInitialBanner } from "../utilities/initialBanner.js";
import { resolveLocalEnvVars } from "../utilities/localEnvVars.js";
import { logger } from "../utilities/logger.js";
import {
  awaitAndDisplayPlatformNotification,
  fetchPlatformNotification,
} from "../utilities/platformNotifications.js";
import { runtimeChecks } from "../utilities/runtimeCheck.js";
import { authenticateFromEnv, type ProjectAuthorization } from "../utilities/projectAuth.js";
import { spinner } from "../utilities/windows.js";
import { verifyDirectory } from "./deploy.js";
import { installMcpServer } from "./install-mcp.js";
import { login } from "./login.js";
import { initiateSkillsInstallWizard } from "./skills.js";
import { updateTriggerPackages } from "./update.js";

const DevArchiveCommandOptions = CommonCommandOptions.extend({
  branch: z.string().optional(),
  config: z.string().optional(),
  projectRef: z.string().optional(),
  skipUpdateCheck: z.boolean().default(false),
});

type DevArchiveCommandOptions = z.infer<typeof DevArchiveCommandOptions>;

const DevListCommandOptions = CommonCommandOptions.extend({
  config: z.string().optional(),
  projectRef: z.string().optional(),
  json: z.boolean().default(false),
});

type DevListCommandOptions = z.infer<typeof DevListCommandOptions>;

const DevCommandOptions = CommonCommandOptions.extend({
  debugOtel: z.boolean().default(false),
  config: z.string().optional(),
  projectRef: z.string().optional(),
  branch: z.string().optional(),
  skipUpdateCheck: z.boolean().default(false),
  skipPlatformNotifications: z.boolean().default(false),
  envFile: z.string().optional(),
  keepTmpFiles: z.boolean().default(false),
  maxConcurrentRuns: z.coerce.number().optional(),
  analyze: z.boolean().default(false),
  disableWarnings: z.boolean().default(false),
  skipMcpInstall: z.boolean().default(false),
  skipMCPInstall: z.boolean().optional(),
  skipRulesInstall: z.boolean().default(false),
});

export { DevCommandOptions };
export type DevCommandOptions = z.infer<typeof DevCommandOptions>;

export function shouldSkipMcpInstall(
  options: Pick<DevCommandOptions, "skipMcpInstall" | "skipMCPInstall">
): boolean {
  return Boolean(options.skipMcpInstall || options.skipMCPInstall);
}

export function configureDevCommand(program: Command) {
  // `dev` is the root command that defaults to the `start` subcommand,
  // maintains existing behaviour for `trigger dev` but `trigger dev --help` a bit different
  const devBase = program.command("dev").description("Run your Trigger.dev tasks locally");

  commonOptions(
    devBase
      .command("start", { isDefault: true })
      .description("Run your Trigger.dev tasks locally")
      .option("-c, --config <config file>", "The name of the config file")
      .option(
        "-p, --project-ref <project ref>",
        "The project ref. Required if there is no config file."
      )
      .option(
        "-b, --branch <branch>",
        "The dev branch to use. If not provided, we'll use the default branch."
      )
      .option(
        "--env-file <env file>",
        "Path to the .env file to use for the dev session. Defaults to .env in the project directory."
      )
      .option(
        "--max-concurrent-runs <max concurrent runs>",
        "The maximum number of concurrent runs to allow in the dev session"
      )
      .option("--debug-otel", "Enable OpenTelemetry debugging")
      .option("--skip-update-check", "Skip checking for @trigger.dev package updates")
      .option(
        "--keep-tmp-files",
        "Keep temporary files after the dev session ends, helpful for debugging"
      )
      .addOption(
        new CommandOption("--analyze", "Analyze the build output and import timings").hideHelp()
      )
      .addOption(
        new CommandOption(
          "--skip-mcp-install",
          "Skip the Trigger.dev MCP server install wizard"
        ).hideHelp()
      )
      .addOption(
        new CommandOption(
          "--skip-rules-install",
          "Skip the Trigger.dev agent skills install wizard"
        ).hideHelp()
      )
      .addOption(new CommandOption("--disable-warnings", "Suppress warnings output").hideHelp())
      .addOption(
        new CommandOption(
          "--skip-platform-notifications",
          "Skip showing platform notifications"
        ).hideHelp()
      )
  ).action(async (options) => {
    wrapCommandAction("dev", DevCommandOptions, options, async (opts) => {
      await devCommand(opts);
    });
  });

  commonOptions(
    devBase
      .command("archive")
      .description("Archive a dev branch")
      .argument("[path]", "The path to the project", ".")
      .option(
        "-b, --branch <branch>",
        "The dev branch to archive. Defaults to the TRIGGER_DEV_BRANCH environment variable if set."
      )
      .option("--skip-update-check", "Skip checking for @trigger.dev package updates")
      .option("-c, --config <config file>", "The name of the config file, found at [path]")
      .option(
        "-p, --project-ref <project ref>",
        "The project ref. Required if there is no config file. This will override the project specified in the config file."
      )
      .option(
        "--env-file <env file>",
        "Path to the .env file to load into the CLI process. Defaults to .env in the project directory."
      )
  ).action(async (path, options) => {
    await handleTelemetry(async () => {
      await printStandloneInitialBanner(true, options.profile);
      await devArchiveCommand(path, options);
    });
  });

  commonOptions(
    devBase
      .command("list")
      .description("List your active dev branches")
      .argument("[path]", "The path to the project", ".")
      .option("-c, --config <config file>", "The name of the config file, found at [path]")
      .option(
        "-p, --project-ref <project ref>",
        "The project ref. Required if there is no config file. This will override the project specified in the config file."
      )
      .option("--json", "Print the branches as JSON")
  ).action(async (path, options) => {
    await handleTelemetry(async () => {
      if (!options.json) {
        await printStandloneInitialBanner(true, options.profile);
      }
      await devListCommand(path, options);
    });
  });
}

async function devCommand(options: DevCommandOptions) {
  runtimeChecks();

  // Only show these install prompts to a person. Some coding agents (e.g. Cursor) run commands
  // in a real terminal, so a TTY alone doesn't mean someone is there to answer them.
  if (process.stdout.isTTY && !isAgent) {
    const skipMCPInstall = shouldSkipMcpInstall(options);

    if (!skipMCPInstall) {
      const hasSeenMCPInstallPrompt = readConfigHasSeenMCPInstallPrompt();

      if (!hasSeenMCPInstallPrompt) {
        const installChoice = await confirm({
          message: "Would you like to install the Trigger.dev MCP server?",
          initialValue: true,
        });

        writeConfigHasSeenMCPInstallPrompt(true);

        const skipInstall = isCancel(installChoice) || !installChoice;

        if (!skipInstall) {
          log.step("Welcome to the Trigger.dev MCP server install wizard 🧙");

          const [installError] = await tryCatch(
            installMcpServer(
              { yolo: false, tag: VERSION as string, logLevel: options.logLevel },
              {
                source: "dev",
                skipTelemetry: options.skipTelemetry,
                profile: options.profile,
                apiUrl: options.apiUrl,
              }
            )
          );

          if (installError) {
            log.error(`Failed to install MCP server: ${installError.message}`);
          }
        }
      }
    }

    const skipRulesInstall =
      typeof options.skipRulesInstall === "boolean" && options.skipRulesInstall;

    if (!skipRulesInstall) {
      await tryCatch(initiateSkillsInstallWizard({}));
    }
  }

  const authorization = await authenticateFromEnv({
    silent: true,
    apiUrl: options.apiUrl,
    profile: options.profile,
    login,
  });

  if (!authorization.ok) {
    if (authorization.error === "fetch failed") {
      logger.log(
        `${chalkError(
          "X Error:"
        )} Connecting to the server failed. Please check your internet connection or contact eric@trigger.dev for help.`
      );
    } else {
      logger.log(
        `${chalkError("X Error:")} You must login first. Use the \`login\` CLI command.\n\n${
          authorization.error
        }`
      );
    }
    process.exitCode = 1;
    return;
  }

  let watcher;
  try {
    const devInstance = await startDev({ ...options, cwd: process.cwd(), login: authorization });
    watcher = devInstance.watcher;
    await devInstance.waitUntilExit();
  } finally {
    await watcher?.stop();
  }
}

type StartDevOptions = DevCommandOptions & {
  login: ProjectAuthorization;
  cwd: string;
};

async function startDev({ login: authorization, ...options }: StartDevOptions) {
  logger.debug("Starting dev CLI", { cwd: options.cwd, profile: options.profile });

  let watcher: Awaited<ReturnType<typeof watchConfig>> | undefined;
  let removeLockFile: (() => void) | undefined;

  try {
    if (options.logLevel) {
      logger.loggerLevel = options.logLevel;
    }

    const { apiUrl, accessToken, tokenType } = authorization.auth;
    if (tokenType === "organization") {
      throw new Error("Dev sessions require a personal login. Run `trigger login` and try again.");
    }
    if (tokenType === "apiKey" && environmentFromApiKey(accessToken) !== "dev") {
      throw new Error("TRIGGER_ACCESS_TOKEN must be a Development API key for `trigger dev`.");
    }

    // Config and build extensions run in the CLI process.
    stripDevCredentials(process.env);

    const apiClient = new CliApiClient(apiUrl, accessToken);

    // Platform notifications are per user, so an environment API key can't fetch them.
    const notificationPromise =
      options.skipPlatformNotifications || tokenType === "apiKey"
        ? undefined
        : fetchPlatformNotification({
            apiClient,
            projectRef: options.projectRef,
          });

    await printStandloneInitialBanner(true, options.profile);

    await awaitAndDisplayPlatformNotification(notificationPromise);

    let displayedUpdateMessage = false;

    if (!options.skipUpdateCheck) {
      displayedUpdateMessage = await updateTriggerPackages(options.cwd, { ...options }, true, true);
    }

    const envVars = resolveLocalEnvVars(options.envFile);
    const branch = getDevBranch({ specified: options.branch ?? envVars.TRIGGER_DEV_BRANCH });

    removeLockFile = await createLockFile(options.cwd, branch);

    let devInstance: DevSessionInstance | undefined;

    printDevBanner(displayedUpdateMessage);

    if (envVars.TRIGGER_PROJECT_REF) {
      logger.debug("Using project ref from env", { ref: envVars.TRIGGER_PROJECT_REF });
    }

    watcher = await watchConfig({
      cwd: options.cwd,
      async onUpdate(config) {
        logger.debug("Updated config, rerendering", { config });

        await devInstance?.stop();
        devInstance = await bootDevSession(config);
      },
      overrides: {
        project: options.projectRef ?? envVars.TRIGGER_PROJECT_REF,
      },
      configFile: options.config,
    });

    logger.debug("Initial config", watcher.config);

    if (branch) {
      const upsertResult = await apiClient.upsertBranch(watcher.config.project, {
        branch,
        env: "development",
      });

      if (!upsertResult.success) {
        logger.error(`Failed to use branch "${branch}": ${upsertResult.error}`);
        process.exit(1);
      }

      if (upsertResult.data.autoArchivedBranches?.length) {
        const archivedNames = upsertResult.data.autoArchivedBranches
          .map((archivedBranch) => `"${archivedBranch.branchName}"`)
          .join(", ");
        log.warn(`Archived inactive dev branches to make room: ${archivedNames}`);
      }
    }

    // eslint-disable-next-line no-inner-declarations
    async function bootDevSession(configParam: ResolvedConfig) {
      const renew = () => apiClient.createDevWorkerSession(configParam.project, branch);
      const credential = tokenType === "personal" ? await renew() : undefined;
      if (credential && !credential.success) {
        const hint =
          credential.statusCode === 404
            ? " Check the project and branch. If you self-host Trigger.dev, upgrade the server or use the previous CLI version."
            : "";
        throw new Error(`Failed to start a dev worker session: ${credential.error}.${hint}`);
      }

      const session = credential?.data;
      return startDevSession({
        name: session?.name ?? configParam.project,
        branch,
        rawArgs: options,
        rawConfig: configParam,
        client: new CliApiClient(session?.apiUrl ?? apiUrl, session?.apiKey ?? accessToken, branch),
        credential: session && { expiresAt: session.expiresAt, renew },
        initialMode: "local",
        dashboardUrl: authorization.dashboardUrl,
        showInteractiveDevSession: true,
        keepTmpFiles: options.keepTmpFiles,
        onErr: async (error) => {
          logger.error(error.message);
          process.exitCode = 1;
          await watcher?.stop();
          removeLockFile?.();
          process.exit(1);
        },
      });
    }

    devInstance = await bootDevSession(watcher.config);

    const waitUntilExit = async () => {};

    return {
      watcher,
      stop: async () => {
        await devInstance?.stop();
        await watcher?.stop();
        removeLockFile?.();
      },
      waitUntilExit,
    };
  } catch (error) {
    removeLockFile?.();
    await watcher?.stop();
    throw error;
  }
}

async function devArchiveCommand(dir: string, options: unknown) {
  return await wrapCommandAction(
    "devArchiveCommand",
    DevArchiveCommandOptions,
    options,
    async (opts) => {
      return await archiveDevBranchCommand(dir, opts);
    }
  );
}

async function archiveDevBranchCommand(dir: string, options: DevArchiveCommandOptions) {
  intro(`Archiving dev branch`);

  if (!options.skipUpdateCheck) {
    await updateTriggerPackages(dir, { ...options }, true, true);
  }

  const cwd = process.cwd();
  const projectPath = resolve(cwd, dir);

  verifyDirectory(dir, projectPath);

  const authorization = await authenticateFromEnv({
    silent: false,
    apiUrl: options.apiUrl,
    profile: options.profile,
    login,
  });

  if (!authorization.ok) {
    if (authorization.error === "fetch failed") {
      throw new Error(
        `Failed to connect to ${authorization.auth?.apiUrl}. Are you sure it's the correct URL?`
      );
    } else {
      throw new Error(
        `You must login first. Use the \`login\` CLI command.\n\n${authorization.error}`
      );
    }
  }

  const project = await resolveProjectRef(projectPath, options);

  const branch = getDevBranch({ specified: options.branch });

  // getDevBranch returns undefined for the default branch (the root dev env),
  // which can't be archived. Require the user to name a real branch instead.
  if (!branch) {
    throw new Error(
      "You need to specify which dev branch to archive (the default branch can't be archived). Use --branch <branch>."
    );
  }

  const $buildSpinner = spinner();
  $buildSpinner.start(`Archiving "${branch}"`);
  const result = await archiveDevBranch(authorization, branch, project);

  if (!result.success) {
    $buildSpinner.stop(`Failed to archive "${branch}".`);
    throw new Error(result.error);
  }

  $buildSpinner.stop(`Successfully archived "${branch}"`);
  return true;
}

async function devListCommand(dir: string, options: unknown) {
  return await wrapCommandAction("devListCommand", DevListCommandOptions, options, async (opts) => {
    return await listDevBranchesCommand(dir, opts);
  });
}

async function listDevBranchesCommand(dir: string, options: DevListCommandOptions) {
  const projectPath = resolve(process.cwd(), dir);
  verifyDirectory(dir, projectPath);

  const authorization = await login({
    embedded: true,
    defaultApiUrl: options.apiUrl,
    profile: options.profile,
    silent: true,
  });

  if (!authorization.ok) {
    throw new Error(
      `You must login first. Use the \`login\` CLI command.\n\n${authorization.error}`
    );
  }

  const project = await resolveProjectRef(projectPath, options, { warn: !options.json });

  const apiClient = new CliApiClient(authorization.auth.apiUrl, authorization.auth.accessToken);
  const result = await apiClient.listBranches(project, "development");

  if (!result.success) {
    throw new Error(`Failed to list dev branches: ${result.error}`);
  }

  if (result.data.env !== "development") {
    throw new Error(
      "This Trigger.dev server can't list dev branches. Update the server, or list them in the dashboard."
    );
  }

  const { branches } = result.data;

  if (options.json) {
    console.log(JSON.stringify(branches, null, 2));
    return;
  }

  if (branches.length === 0) {
    log.info("You have no active dev branches.");
    return;
  }

  logger.table(
    branches.map((branch) => ({
      branch: branch.name,
      created: branch.createdAt.toLocaleString(),
      "last active": branch.lastActivityAt?.toLocaleString() ?? "-",
      connected: branch.isConnected ? "yes" : "no",
    }))
  );
}

/** `--project-ref` is enough on its own, so these commands work without a config file. */
async function resolveProjectRef(
  projectPath: string,
  options: { projectRef?: string; config?: string },
  { warn = true }: { warn?: boolean } = {}
) {
  if (options.projectRef) return options.projectRef;

  const resolvedConfig = await loadConfig({
    cwd: projectPath,
    configFile: options.config,
    warn,
  });
  return resolvedConfig.project;
}

async function archiveDevBranch(
  authorization: ProjectAuthorization,
  branch: string,
  project: string
) {
  const apiClient = new CliApiClient(authorization.auth.apiUrl, authorization.auth.accessToken);

  return apiClient.archiveBranch(project, "development", branch);
}
