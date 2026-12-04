import { confirm, intro, isCancel, log, outro } from "@clack/prompts";
import { tryCatch } from "@trigger.dev/core";
import chalk from "chalk";
import Table from "cli-table3";
import type { Command } from "commander";
import { resolve } from "node:path";
import { z } from "zod";
import {
  CommonCommandOptions,
  commonOptions,
  handleTelemetry,
  wrapCommandAction,
} from "../cli/common.js";
import { loadConfig } from "../config.js";
import { printInitialBanner } from "../utilities/initialBanner.js";
import { logger } from "../utilities/logger.js";
import { writePrivateEnvFile } from "../utilities/privateEnvFile.js";
import { getProjectClient } from "../utilities/session.js";
import { spinner } from "../utilities/windows.js";
import { CliApiClient } from "../apiClient.js";
import { buildEnvSetImportBody, buildSecretProxyBody } from "./envSet.js";
import { login } from "./login.js";
import { authenticateFromEnv } from "../utilities/projectAuth.js";

const EnvListOptions = CommonCommandOptions.extend({
  config: z.string().optional(),
  projectRef: z.string().optional(),
  showValues: z.boolean().default(false),
  env: z.enum(["prod", "staging", "preview", "production"]).default("prod"),
  branch: z.string().optional(),
});

const EnvGetOptions = CommonCommandOptions.extend({
  config: z.string().optional(),
  projectRef: z.string().optional(),
  name: z.string(),
  raw: z.boolean().default(false),
  env: z.enum(["prod", "staging", "preview", "production"]).default("prod"),
  branch: z.string().optional(),
});

const EnvSetOptions = CommonCommandOptions.extend({
  config: z.string().optional(),
  projectRef: z.string().optional(),
  name: z.string().trim().min(1),
  value: z
    .string()
    .refine((value) => value.trim().length > 0, "Environment variable values cannot be empty")
    .optional(),
  secret: z.boolean().default(false),
  secretProxy: z.boolean().default(false),
  allowedDomain: z.array(z.string()).optional(),
  allowedHeader: z.array(z.string()).optional(),
  env: z.enum(["prod", "staging", "preview", "production"]).default("prod"),
  branch: z.string().optional(),
});

const EnvPullOptions = CommonCommandOptions.extend({
  config: z.string().optional(),
  projectRef: z.string().optional(),
  output: z.string().default(".env.local"),
  force: z.boolean().default(false),
  env: z.enum(["prod", "staging", "preview", "production"]).default("prod"),
  branch: z.string().optional(),
});

export function configureEnvCommand(program: Command) {
  const envCommand = program
    .command("env")
    .description("Manage environment variables for your Trigger.dev project");

  commonOptions(
    envCommand
      .command("list")
      .description("List all environment variables for your project")
      .option("-c, --config <config file>", "The name of the config file")
      .option(
        "-p, --project-ref <project ref>",
        "The project ref. Required if there is no config file."
      )
      .option(
        "-e, --env <env>",
        "The environment to list variables from (prod, staging, preview)",
        "prod"
      )
      .option("-b, --branch <branch>", "The preview branch when using --env preview")
      .option(
        "--show-values",
        "Show the actual values of environment variables, including secret values"
      )
  ).action(async (options) => {
    await handleTelemetry(async () => {
      await printInitialBanner(false, options.profile);
      await envListCommand(options);
    });
  });

  commonOptions(
    envCommand
      .command("get <name>")
      .description("Get the value of a specific environment variable")
      .option("-c, --config <config file>", "The name of the config file")
      .option(
        "-p, --project-ref <project ref>",
        "The project ref. Required if there is no config file"
      )
      .option(
        "-e, --env <env>",
        "The environment to get the variable from (prod, staging, preview)",
        "prod"
      )
      .option("-b, --branch <branch>", "The preview branch when using --env preview")
      .option("--raw", "Only output the raw value without any formatting or additional information")
  ).action(async (name, options) => {
    await handleTelemetry(async () => {
      if (!options.raw) {
        await printInitialBanner(false, options.profile);
      }
      await envGetCommand({ ...options, name });
    });
  });

  commonOptions(
    envCommand
      .command("pull")
      .description("Pull environment variables from your project to a local file")
      .option("-c, --config <config file>", "The name of the config file")
      .option(
        "-p, --project-ref <project ref>",
        "The project ref. Required if there is no config file"
      )
      .option(
        "-e, --env <env>",
        "The environment to pull variables from (prod, staging, preview)",
        "prod"
      )
      .option("-b, --branch <branch>", "The preview branch when using --env preview")
      .option("-o, --output <file>", "Output file path", ".env.local")
      .option("--force", "Overwrite the output file if it exists")
  ).action(async (options) => {
    await handleTelemetry(async () => {
      await printInitialBanner(false, options.profile);
      await envPullCommand(options);
    });
  });

  commonOptions(
    envCommand
      .command("set <name> [value]")
      .description(
        "Set the value of an environment variable, creating or updating it. With --secret-proxy, the value can be left out to move an existing variable into Secret Proxy or change its policy."
      )
      .option("-c, --config <config file>", "The name of the config file")
      .option(
        "-p, --project-ref <project ref>",
        "The project ref. Required if there is no config file"
      )
      .option(
        "-e, --env <env>",
        "The environment to set the variable in (prod, staging, preview)",
        "prod"
      )
      .option("-b, --branch <branch>", "The preview branch when using --env preview")
      .option("--secret", "Store the value as a secret, so it can't be read back")
      .option(
        "--secret-proxy",
        "Store the value in Secret Proxy: tasks get a placeholder, and the real value is only sent to allowed domains"
      )
      .option(
        "--allowed-domain <domain>",
        "With --secret-proxy, a domain the value may be sent to. Repeat or comma-separate to add more. Replaces the current list",
        collectList
      )
      .option(
        "--allowed-header <header>",
        "With --secret-proxy, a request header the value may be sent in. Repeat or comma-separate to add more. Replaces the current list (default: authorization, x-api-key)",
        collectList
      )
  ).action(async (name, value, options) => {
    await handleTelemetry(async () => {
      await printInitialBanner(false, options.profile);
      await envSetCommand({ ...options, name, value });
    });
  });

  return envCommand;
}

function collectList(value: string, previous: string[] | undefined) {
  return [
    ...(previous ?? []),
    ...value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  ];
}

async function envListCommand(options: unknown) {
  return await wrapCommandAction(
    "envList",
    EnvListOptions,
    options,
    async (opts: z.infer<typeof EnvListOptions>) => {
      return await _envListCommand(opts);
    }
  );
}

async function envGetCommand(options: unknown) {
  return await wrapCommandAction(
    "envGet",
    EnvGetOptions,
    options,
    async (opts: z.infer<typeof EnvGetOptions>) => {
      return await _envGetCommand(opts);
    }
  );
}

async function envSetCommand(options: unknown) {
  return await wrapCommandAction(
    "envSet",
    EnvSetOptions,
    options,
    async (opts: z.infer<typeof EnvSetOptions>) => {
      return await _envSetCommand(opts);
    }
  );
}

async function envPullCommand(options: unknown) {
  return await wrapCommandAction(
    "envPull",
    EnvPullOptions,
    options,
    async (opts: z.infer<typeof EnvPullOptions>) => {
      return await _envPullCommand(opts);
    }
  );
}

/** Login, project and environment, without fetching the environment's API key. */
async function resolveTarget(
  options:
    | z.infer<typeof EnvListOptions>
    | z.infer<typeof EnvGetOptions>
    | z.infer<typeof EnvPullOptions>
    | z.infer<typeof EnvSetOptions>
) {
  const authorization = await authenticateFromEnv({
    apiUrl: options.apiUrl,
    profile: options.profile,
    silent: "raw" in options ? options.raw : false,
    login,
  });

  if (!authorization.ok) {
    if (authorization.error === "fetch failed") {
      throw new Error(
        `Failed to connect to ${authorization.auth?.apiUrl}. Are you sure it's the correct URL?`
      );
    }

    throw new Error(`You must login first. Use the \`login\` CLI command.`);
  }

  const resolvedConfig = await loadConfig({
    overrides: { project: options.projectRef },
    configFile: options.config,
  });

  logger.debug("Resolved config", resolvedConfig);

  // Coerce production to prod
  const env = options.env === "production" ? "prod" : options.env;

  if (env === "preview" && !options.branch) {
    throw new Error("Missing branch for the preview environment.");
  }

  return {
    projectRef: resolvedConfig.project,
    env,
    branch: options.branch,
    auth: authorization.auth,
  };
}

async function resolveProjectEnv(
  options:
    | z.infer<typeof EnvListOptions>
    | z.infer<typeof EnvGetOptions>
    | z.infer<typeof EnvPullOptions>
    | z.infer<typeof EnvSetOptions>
) {
  const { projectRef, env, branch, auth } = await resolveTarget(options);

  const projectClient = await getProjectClient({
    accessToken: auth.accessToken,
    apiUrl: auth.apiUrl,
    projectRef,
    env,
    branch,
    profile: options.profile,
  });

  if (!projectClient) {
    throw new Error("Failed to get project client");
  }

  return { projectClient, projectRef, env, branch };
}

async function _envListCommand(options: z.infer<typeof EnvListOptions>) {
  intro("Environment Variables");

  const $spinner = spinner();

  const { projectClient, projectRef, env, branch } = await resolveProjectEnv(options);

  $spinner.start("Loading environment variables from project");
  const envVars = await projectClient.client.getEnvironmentVariables(projectRef);

  if (!envVars.success) {
    $spinner.stop("Failed loading environment variables");
    throw envVars.error;
  }

  $spinner.stop("Environment variables loaded");

  const variables = envVars.data.variables;

  // Filter out TRIGGER_ system variables to only show user-set variables.
  // The current envvars endpoint doesn't support filtering, so we just do basic filtering on the client side.
  // We'll soon add a v2 of this endpoint which supports filtering and also includes more info about the variables.
  const userVariables = Object.entries(variables).filter(([key]) => !key.startsWith("TRIGGER_"));

  if (userVariables.length === 0) {
    log.info("No environment variables found");
    const envInfo = branch ? `${env} (${branch})` : env;
    outro(`Project: ${projectRef} | Environment: ${envInfo}`);
    return;
  }

  const table = new Table({
    head: ["Variable", options.showValues ? "Value" : "Value (hidden)"],
    style: {
      head: ["yellow"],
    },
    chars: {
      top: "",
      "top-mid": "",
      "top-left": "",
      "top-right": "",
      bottom: "",
      "bottom-mid": "",
      "bottom-left": "",
      "bottom-right": "",
      left: "",
      "left-mid": "",
      mid: "",
      "mid-mid": "",
      right: "",
      "right-mid": "",
      middle: " ",
    },
  });

  for (const [key, value] of userVariables) {
    table.push([key, options.showValues ? value : "******"]);
  }

  console.log();
  console.log(table.toString());
  console.log();

  if (!options.showValues) {
    log.info(chalk.dim("Use --show-values to display the actual values"));
  }

  const envInfo = branch ? `${env} (${branch})` : env;
  outro(
    `Found ${userVariables.length} environment variable${
      userVariables.length === 1 ? "" : "s"
    } | Project: ${projectRef} | Environment: ${envInfo}`
  );
}

async function _envGetCommand(options: z.infer<typeof EnvGetOptions>) {
  const $spinner = options.raw ? null : spinner();

  if (!options.raw) {
    intro(`Getting environment variable: ${options.name}`);
  }

  const { projectClient, projectRef, env, branch } = await resolveProjectEnv(options);

  $spinner?.start("Loading environment variables from project");
  const envVars = await projectClient.client.getEnvironmentVariables(projectRef);

  if (!envVars.success) {
    $spinner?.stop("Failed loading environment variables");
    throw new Error(`Failed to load environment variables: ${envVars.error}`);
  }

  $spinner?.stop("Environment variables loaded");

  const variables = envVars.data.variables;

  const value = variables[options.name];

  if (value === undefined) {
    if (options.raw) {
      throw new Error(`Environment variable "${options.name}" not found`);
    }

    log.error(chalk.red(`Environment variable '${options.name}' not found`));

    // Suggest similar variables if any exist
    const keys = Object.keys(variables);
    const similar = keys.filter(
      (k: string) =>
        k.toLowerCase().includes(options.name.toLowerCase()) ||
        options.name.toLowerCase().includes(k.toLowerCase())
    );

    if (similar.length > 0) {
      log.info(chalk.dim("Did you mean one of these?"));
      similar.forEach((s: string) => log.info(chalk.dim(`  - ${s}`)));
    }

    const envInfo = branch ? `${env} (${branch})` : env;
    outro(`Project: ${projectRef} | Environment: ${envInfo}`);
    process.exit(1);
  }

  if (options.raw) {
    console.log(value || "");
    return;
  }

  log.success(chalk.green(`${options.name}=${value}`));

  const envInfo = branch ? `${env} (${branch})` : env;
  outro(`Project: ${projectRef} | Environment: ${envInfo}`);
}

async function _envSetCommand(options: z.infer<typeof EnvSetOptions>) {
  if (options.secretProxy) {
    return await _envSetSecretProxyCommand(options);
  }
  if (options.allowedDomain || options.allowedHeader) {
    throw new Error("--allowed-domain and --allowed-header need --secret-proxy.");
  }
  if (options.value === undefined) {
    throw new Error("Missing value. Only --secret-proxy can be used without one.");
  }
  const value = options.value;

  intro(`Setting environment variable: ${options.name}`);

  const $spinner = spinner();

  const { projectClient, projectRef, env, branch } = await resolveProjectEnv(options);

  $spinner.start(`Setting ${options.name}`);

  // The import endpoint with `override: true` is the only upsert we have — the
  // create/update endpoints require knowing whether the variable already exists.
  const result = await projectClient.client.importEnvVars(
    projectRef,
    env,
    buildEnvSetImportBody(options.name, value, options.secret)
  );

  if (!result.success) {
    $spinner.stop(`Failed to set ${options.name}`);
    throw new Error(`Failed to set environment variable: ${result.error}`);
  }

  $spinner.stop(`Set ${options.name}`);

  log.success(chalk.green(`${options.name} is set${options.secret ? " as a secret" : ""}`));

  const envInfo = branch ? `${env} (${branch})` : env;
  outro(`Project: ${projectRef} | Environment: ${envInfo}`);
}

async function _envSetSecretProxyCommand(options: z.infer<typeof EnvSetOptions>) {
  if (options.secret) {
    throw new Error(
      "--secret and --secret-proxy can't be used together. Secret Proxy values are always secret."
    );
  }

  intro(`Setting Secret Proxy variable: ${options.name}`);

  const $spinner = spinner();

  if (options.branch && options.env !== "preview") {
    throw new Error("--branch can only be used with --env preview.");
  }

  const { projectRef, env, branch, auth } = await resolveTarget(options);

  if (auth.tokenType !== "personal") {
    throw new Error(
      "Secret Proxy values can only be changed with a personal login. Run `trigger login`."
    );
  }

  $spinner.start(`Setting ${options.name}`);

  // The API refuses environment API keys for Secret Proxy writes, so this uses the user's token.
  const client = new CliApiClient(auth.apiUrl, auth.accessToken, branch);
  const result = await client.setSecretProxyVariable(
    projectRef,
    env,
    options.name,
    buildSecretProxyBody(options)
  );

  if (!result.success) {
    $spinner.stop(`Failed to set ${options.name}`);
    throw new Error(`Failed to set Secret Proxy variable: ${result.error}`);
  }

  $spinner.stop(`Set ${options.name}`);

  log.success(chalk.green(`${options.name} is in Secret Proxy`));

  const envInfo = branch ? `${env} (${branch})` : env;
  outro(`Project: ${projectRef} | Environment: ${envInfo}`);
}

async function _envPullCommand(options: z.infer<typeof EnvPullOptions>) {
  intro("Pull Environment Variables");
  const $spinner = spinner();

  const { projectClient, projectRef, env, branch } = await resolveProjectEnv(options);

  $spinner.start("Loading environment variables from project");

  const envVars = await projectClient.client.getEnvironmentVariables(projectRef);

  if (!envVars.success) {
    $spinner.stop("Failed loading environment variables");
    throw envVars.error;
  }

  $spinner.stop("Environment variables loaded");

  const variables = envVars.data.variables;
  // Filter out TRIGGER_ system variables to only show user-set variables.
  // The current envvars endpoint doesn't support filtering, so we just do basic filtering on the client side.
  // We'll soon add a v2 of this endpoint which supports filtering and also includes more info about the variables.
  const userVariables = Object.entries(variables).filter(([key]) => !key.startsWith("TRIGGER_"));

  if (userVariables.length === 0) {
    log.info("No environment variables found");
    const envInfo = branch ? `${env} (${branch})` : env;
    outro(`Project: ${projectRef} | Environment: ${envInfo}`);
    return;
  }

  const outputPath = resolve(process.cwd(), options.output);

  const envContent = userVariables
    .map(([key, value]) => `${key}=${serializeDotenvValue(value)}`)
    .join("\n");

  const [createError] = await tryCatch(writePrivateEnvFile(outputPath, envContent + "\n", "wx"));

  if (createError && (!isNodeError(createError) || createError.code !== "EEXIST")) {
    throw createError;
  }

  if (createError && !options.force) {
    const shouldOverwrite = await confirm({
      message: `File ${options.output} already exists. Overwrite?`,
      initialValue: false,
    });

    if (isCancel(shouldOverwrite) || !shouldOverwrite) {
      outro("Cancelled");
      return;
    }
  }

  $spinner.start(`Writing to ${options.output}`);
  const [writeError] = createError
    ? await tryCatch(writePrivateEnvFile(outputPath, envContent + "\n", "w"))
    : [undefined];

  if (writeError) {
    $spinner.stop(`Failed to write to ${options.output}`);
    throw writeError;
  }

  $spinner.stop(`Written to ${options.output}`);

  log.success(
    chalk.green(
      `Pulled ${userVariables.length} environment variable${
        userVariables.length === 1 ? "" : "s"
      } into ${options.output}`
    )
  );

  const envInfo = branch ? `${env} (${branch})` : env;
  outro(`Project: ${projectRef} | Environment: ${envInfo}`);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

const serializeDotenvValue = (v: unknown): string => {
  if (v == null || v === undefined) return "";

  const s = String(v);
  // Quote when unsafe chars present: whitespace, equals, newlines, comments, quotes, backslashes
  const needsQuotes = /[\s#"'`\\=\n\r]/.test(s) || s === "";
  return needsQuotes ? JSON.stringify(s) : s;
};
