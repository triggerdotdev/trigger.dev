import { intro, log, outro } from "@clack/prompts";
import type { BuildManifest } from "@trigger.dev/core/v3/schemas";
import { type Command, Option as CommandOption } from "commander";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { fetchForcedExternals, type ForcedExternals } from "../build/externals.js";
import { CommonCommandOptions, handleTelemetry, wrapCommandAction } from "../cli/common.js";
import { loadConfig } from "../config.js";
import { bundleForDeploy } from "../deploy/bundleForDeploy.js";
import {
  type DeployEnvironment,
  resolveDeployEnvironment,
  resolvePreviewBranch,
} from "../deploy/environment.js";
import { resolveDotEnvVars } from "../utilities/dotEnv.js";
import { writeJSONFile } from "../utilities/fileSystem.js";
import { createGitMeta } from "../utilities/gitMeta.js";
import { setGithubActionsOutputAndEnvVars } from "../utilities/githubActions.js";
import { printStandaloneBanner } from "../utilities/initialBanner.js";
import { logger } from "../utilities/logger.js";
import { sanitizeEnvVars } from "../utilities/sanitizeEnvVars.js";
import { getTmpDir } from "../utilities/tempDirectories.js";
import { VERSION } from "../version.js";
import { verifyDirectory } from "./deploy.js";

const SUMMARY_FILE = "trigger-build.json";

// Deploy's options that need no credential. --profile, --api-url and the deploy-only flags stay
// unknown options: the command never logs in, calls the API or deploys.
const BuildCommandOptions = z.object({
  logLevel: CommonCommandOptions.shape.logLevel,
  config: z.string().optional(),
  projectRef: z.string().optional(),
  env: z.enum(["prod", "staging", "preview", "production"]).optional(),
  prod: z.boolean().default(false),
  branch: z.string().optional(),
  envFile: z.string().optional(),
  output: z.string().optional(),
  plain: z.boolean().default(false),
  dryRun: z.boolean().default(false),
  skipTelemetry: z.boolean().default(false),
  skipUpdateCheck: z.boolean().default(false),
});

type BuildCommandOptions = z.infer<typeof BuildCommandOptions>;

export function configureBuildCommand(program: Command) {
  // --dry-run, --skip-telemetry and --skip-update-check are accepted so a CI line copied from
  // deploy still runs, and named in a notice
  return program
    .command("build")
    .description(
      "Bundle your tasks the way deploy does, without logging in or calling the Trigger.dev API. Useful as a CI check."
    )
    .argument("[path]", "The path to the project", ".")
    .option(
      "-e, --env <env>",
      "The environment to build for: prod, staging or preview. Defaults to prod."
    )
    .option("--prod", "Build for the prod environment. Shorthand for --env prod.")
    .option(
      "-b, --branch <branch>",
      "The preview branch to build for when passing --env preview. If not provided, we'll detect your git branch."
    )
    .option("-c, --config <config file>", "The name of the config file, found at [path]")
    .option(
      "-p, --project-ref <project ref>",
      "The project ref. Required if there is no config file. This will override the project specified in the config file."
    )
    .option(
      "--env-file <env file>",
      "A .env file whose variables the build sees. No other .env file is loaded."
    )
    .option(
      "-o, --output <dir>",
      "A new or empty directory to write the bundle and trigger-build.json to. Defaults to a new directory under .trigger/build, kept until you delete it."
    )
    .option(
      "-l, --log-level <level>",
      "The CLI log level to use (debug, info, log, warn, error, none). This does not effect the log level of your trigger.dev tasks.",
      "log"
    )
    .addOption(new CommandOption("--plain", "Plain output").hideHelp())
    .addOption(new CommandOption("--dry-run").hideHelp())
    .addOption(new CommandOption("--skip-telemetry").hideHelp())
    .addOption(new CommandOption("--skip-update-check").hideHelp())
    .action(async (path, options) => {
      await handleTelemetry(async () => {
        // deploy's banner, minus the stored profile and the update check
        printStandaloneBanner();
        await wrapCommandAction("buildCommand", BuildCommandOptions, options, (opts) =>
          _buildCommand(path, opts)
        );
      });
    });
}

async function _buildCommand(dir: string, options: BuildCommandOptions) {
  const environment = resolveBuildEnvironment(options);
  const projectPath = resolve(process.cwd(), dir);
  verifyDirectory(dir, projectPath, "build for");
  await assertOutputIsNewOrEmpty(options.output);

  if (!options.plain) {
    intro(`Building for ${environment}, without credentials`);
  }

  const notice = noEffectFlagsNotice(options);
  if (notice) {
    log.info(notice);
  }

  const envFileVars = readEnvFile(options.envFile);
  const resolvedConfig = await loadConfig({
    cwd: projectPath,
    overrides: { project: resolveBuildProjectRef(options.projectRef, envFileVars) },
    configFile: options.config,
  });
  const envVars = withoutProjectRef(envFileVars);

  const branch = await resolveBuildBranch({
    environment,
    specified: options.branch,
    workspaceDir: resolvedConfig.workspaceDir,
  });
  if (branch) {
    log.info(`Using preview branch "${branch}"`);
  }

  const forcedExternals = await fetchForcedExternals();
  logger.debug(
    `Forced externals (${forcedExternals.source}): ${JSON.stringify(forcedExternals.externals)}`
  );
  // Bundled where deploy bundles, then copied: chunk names and source maps depend on
  // where the bundle is written, so bundling straight into the output changes the contentHash
  const stagingDir = getTmpDir(resolvedConfig.workingDir, "build").path;

  const buildManifest = await bundleForDeploy({
    resolvedConfig,
    environment,
    branch,
    destination: stagingDir,
    envVars,
    allowEmptyEnvironmentVariableValues: false,
    forcedExternals: forcedExternals.externals,
    plain: options.plain,
  });

  const destination = options.output
    ? resolve(options.output)
    : await createDefaultOutputDir(resolvedConfig.workingDir);
  await copyStagedBuild(stagingDir, destination);

  const summary = buildSummary({ buildManifest, environment, branch, forcedExternals });
  await writeJSONFile(join(destination, SUMMARY_FILE), summary, true);

  setGithubActionsOutputAndEnvVars({
    envVars: { TRIGGER_BUILD_CONTENT_HASH: summary.contentHash },
    outputs: { contentHash: summary.contentHash, outputDir: destination },
  });

  for (const warning of summary.warnings) {
    log.warn(warning);
  }

  log.info(
    `Content hash: ${summary.contentHash}\nTask files: ${summary.taskFiles}\nSummary: ${join(destination, SUMMARY_FILE)}`
  );
  outro(`Built to ${destination}`);
}

const NO_EFFECT_FLAGS = {
  dryRun: "--dry-run",
  skipTelemetry: "--skip-telemetry",
  skipUpdateCheck: "--skip-update-check",
} as const;

export function noEffectFlagsNotice(
  options: Partial<Record<keyof typeof NO_EFFECT_FLAGS, boolean>>
): string | undefined {
  const passed = Object.entries(NO_EFFECT_FLAGS)
    .filter(([key]) => options[key as keyof typeof NO_EFFECT_FLAGS])
    .map(([, flag]) => flag);

  if (passed.length === 0) {
    return;
  }

  return `${new Intl.ListFormat("en").format(passed)} ${passed.length === 1 ? "has" : "have"} no effect on build: it never deploys, sends telemetry or checks for updates.`;
}

// No access token: build never reads TRIGGER_ACCESS_TOKEN, so it defaults to prod where deploy
// would take the API key's environment
export function resolveBuildEnvironment({
  env,
  prod,
}: Pick<Partial<BuildCommandOptions>, "env" | "prod">): DeployEnvironment {
  return resolveDeployEnvironment({ env, prod }).env;
}

// Deploy's order: the flag, then TRIGGER_PROJECT_REF from the env file, then from the CLI's own
// environment, each level dropping a blank value as deploy's resolveLocalEnvVars does. Wherever
// it comes from, it only picks the config's project: withoutProjectRef keeps it out of the
// build's env vars.
export function resolveBuildProjectRef(
  projectRef: string | undefined,
  envFileVars: Record<string, string>
): string | undefined {
  const fromEnv = {
    ...sanitizeEnvVars({ TRIGGER_PROJECT_REF: process.env.TRIGGER_PROJECT_REF }),
    ...sanitizeEnvVars({ TRIGGER_PROJECT_REF: envFileVars.TRIGGER_PROJECT_REF }),
  };
  return projectRef ?? fromEnv.TRIGGER_PROJECT_REF;
}

// The --env-file variables the bundle and its extensions see.
// Deploy's --env-file only loads the CLI's process.env and the deployment's env comes from the
// server, so TRIGGER_PROJECT_REF never reaches deploy's manifest env or env var names either.
function withoutProjectRef({
  TRIGGER_PROJECT_REF: _projectRef,
  ...envVars
}: Record<string, string>): Record<string, string> {
  return envVars;
}

export async function resolveBuildBranch({
  environment,
  specified,
  workspaceDir,
}: {
  environment: DeployEnvironment;
  specified?: string;
  workspaceDir: string;
}): Promise<string | undefined> {
  if (environment !== "preview") {
    if (specified) {
      log.warn("--branch only applies with --env preview, so it's ignored.");
    }
    return;
  }

  // Offline: a GitHub Actions pull request would otherwise `git fetch` its head commit for a
  // commit message build doesn't use
  const gitMeta = specified ? undefined : await createGitMeta(workspaceDir, { offline: true });

  return resolvePreviewBranch({ env: environment, specified, gitMeta });
}

// Checked before bundling, and nothing in --output is ever deleted: copying into a non-empty
// directory would mix stale files into the bundle, or overwrite the project's own with `-o .`
async function assertOutputIsNewOrEmpty(output: string | undefined) {
  if (!output) {
    return;
  }

  const outputDir = resolve(output);
  if (!existsSync(outputDir)) {
    return;
  }

  if (!(await stat(outputDir)).isDirectory() || (await readdir(outputDir)).length > 0) {
    throw new Error(
      `--output ${outputDir} already exists and isn't an empty directory. Pass a new or empty directory.`
    );
  }
}

// Kept for the user, so outside .trigger/tmp: `trigger dev` deletes that whole tree at startup
async function createDefaultOutputDir(workingDir: string): Promise<string> {
  const outputRoot = join(workingDir, ".trigger", "build");
  await mkdir(outputRoot, { recursive: true });
  return mkdtemp(join(outputRoot, "build-"));
}

// verbatimSymlinks, as Docker's COPY keeps them: by default fs.cp rewrites a relative link to an
// absolute path into staging, which dangles once staging is removed
export async function copyStagedBuild(stagingDir: string, destination: string) {
  await cp(stagingDir, destination, { recursive: true, verbatimSymlinks: true });
}

// Only the given file, parsed without touching process.env: the project's own .env files stay out
function readEnvFile(envFile: string | undefined): Record<string, string> {
  if (!envFile) {
    return {};
  }

  if (!existsSync(resolve(envFile))) {
    throw new Error(`--env-file ${envFile} doesn't exist.`);
  }

  const envVars = resolveDotEnvVars(undefined, envFile);
  logger.log(`Using ${Object.keys(envVars).join(", ") || "no variables"} from ${envFile}`);

  return envVars;
}

function buildSummary({
  buildManifest,
  environment,
  branch,
  forcedExternals,
}: {
  buildManifest: BuildManifest;
  environment: DeployEnvironment;
  branch: string | undefined;
  forcedExternals: ForcedExternals;
}) {
  const warnings =
    forcedExternals.source === "built-in"
      ? ["Couldn't fetch the forced externals list, so the built-in list was used."]
      : [];

  return {
    cliVersion: VERSION,
    contentHash: buildManifest.contentHash,
    environment,
    branch: branch ?? null,
    runtime: buildManifest.runtime,
    taskFiles: buildManifest.files.length,
    // Names only: values can be secrets, and build.json drops them too
    envVarNames: Object.keys(buildManifest.deploy.env ?? {}).sort(),
    forcedExternals: {
      source: forcedExternals.source,
      packages: [...forcedExternals.externals].sort(),
    },
    indexed: false,
    warnings,
  };
}
