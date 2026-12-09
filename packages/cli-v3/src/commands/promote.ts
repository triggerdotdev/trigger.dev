import { intro, outro } from "@clack/prompts";
import type { Command } from "commander";
import { z } from "zod";
import {
  CommonCommandOptions,
  commonOptions,
  handleTelemetry,
  wrapCommandAction,
} from "../cli/common.js";
import { loadConfig } from "../config.js";
import { printStandloneInitialBanner } from "../utilities/initialBanner.js";
import { logger } from "../utilities/logger.js";
import { CliApiClient } from "../apiClient.js";
import { projectCommandCredentials } from "../utilities/session.js";
import { login } from "./login.js";
import { createGitMeta } from "../utilities/gitMeta.js";
import { getBranch } from "@trigger.dev/core/v3";
import { authenticateForProject } from "../utilities/projectAuth.js";
import {
  promoteTrustedDeployment,
  shouldUseGithubOidc,
  trustedDeployApiUrl,
} from "../deploy/trustedDeploy.js";
import { type DeployEnvironment, resolveDeployEnvironment } from "../deploy/environment.js";

const PromoteCommandOptions = CommonCommandOptions.extend({
  authMethod: z.enum(["auto", "oidc"]).default("auto"),
  projectRef: z.string().optional(),
  apiUrl: z.string().optional(),
  skipUpdateCheck: z.boolean().default(false),
  config: z.string().optional(),
  env: z.enum(["prod", "staging", "preview", "production"]).optional(),
  prod: z.boolean().default(false),
  branch: z.string().optional(),
});

// `env` is resolved from --env, --prod and TRIGGER_ACCESS_TOKEN before the command runs
type PromoteCommandOptions = Omit<z.infer<typeof PromoteCommandOptions>, "env"> & {
  env: DeployEnvironment;
};

export function configurePromoteCommand(program: Command) {
  return commonOptions(
    program
      .command("promote")
      .description("Promote a previously deployed version to the current deployment")
      .option("--auth-method <method>", "Authentication method: auto or oidc", "auto")
      .argument("[version]", "The version to promote")
      .option("-c, --config <config file>", "The name of the config file, found at [path]")
      .option(
        "-e, --env <env>",
        "The environment to promote in: prod, staging or preview. Defaults to the environment of the API key in TRIGGER_ACCESS_TOKEN, otherwise prod."
      )
      .option("--prod", "Promote in the prod environment. Shorthand for --env prod.")
      .option(
        "-b, --branch <branch>",
        "The preview branch to promote when passing --env preview. If not provided, we'll detect your git branch."
      )
      .option("--skip-update-check", "Skip checking for @trigger.dev package updates")
      .option(
        "-p, --project-ref <project ref>",
        "The project ref. Required if there is no config file. This will override the project specified in the config file."
      )
  ).action(async (version, options) => {
    await handleTelemetry(async () => {
      await printStandloneInitialBanner(!options.skipUpdateCheck, options.profile);
      await promoteCommand(version, options);
    });
  });
}

async function promoteCommand(version: string, options: unknown) {
  return await wrapCommandAction("promoteCommand", PromoteCommandOptions, options, async (opts) => {
    const environment = resolveDeployEnvironment({
      env: opts.env,
      prod: opts.prod,
      accessToken: shouldUseGithubOidc(opts.authMethod, process.env.TRIGGER_ACCESS_TOKEN)
        ? undefined
        : process.env.TRIGGER_ACCESS_TOKEN,
    });

    logger.debug("Resolved promote environment", environment);

    return await _promoteCommand(version, { ...opts, env: environment.env });
  });
}

async function _promoteCommand(version: string, options: PromoteCommandOptions) {
  if (!version) {
    throw new Error(
      "You must provide a version to promote like so: `npx trigger.dev@latest promote 20250208.1`"
    );
  }

  intro(`Promoting version ${version} in ${options.env}`);

  const resolvedConfig = await loadConfig({
    overrides: { project: options.projectRef },
    configFile: options.config,
  });

  logger.debug("Resolved config", resolvedConfig);

  const gitMeta = await createGitMeta(resolvedConfig.workspaceDir);
  logger.debug("gitMeta", gitMeta);

  const branch =
    options.env === "preview" ? getBranch({ specified: options.branch, gitMeta }) : undefined;
  if (options.env === "preview" && !branch) {
    throw new Error(
      "Didn't auto-detect preview branch, so you need to specify one. Pass --branch <branch>."
    );
  }

  if (shouldUseGithubOidc(options.authMethod, process.env.TRIGGER_ACCESS_TOKEN)) {
    const promotion = await promoteTrustedDeployment(trustedDeployApiUrl(options), {
      projectRef: resolvedConfig.project,
      env: options.env,
      branch,
      version,
    });
    if (!promotion.success) throw new Error(promotion.error);
    outro(`Promoted version ${version} in ${options.env}`);
    return;
  }

  const authorization = await authenticateForProject({
    accessToken: process.env.TRIGGER_ACCESS_TOKEN,
    apiUrl: process.env.TRIGGER_API_URL ?? options.apiUrl,
    profile: options.profile,
    silent: false,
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

  const { apiUrl, accessToken, additionalHeaders } = await projectCommandCredentials({
    ...authorization.auth,
    projectRef: resolvedConfig.project,
    env: options.env,
    branch: branch ?? options.branch,
    profile: options.profile,
  });

  const client = new CliApiClient(apiUrl, accessToken, branch, { additionalHeaders });
  const promotion = await client.promoteDeployment(version);

  if (!promotion.success) {
    throw new Error(promotion.error);
  }

  outro(`Promoted version ${version} in ${options.env}`);
}
