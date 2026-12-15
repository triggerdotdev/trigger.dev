import { tryCatch } from "@trigger.dev/core/v3";
import type { ResolvedConfig } from "@trigger.dev/core/v3/build";
import type {
  BuildManifest,
  GetEnvironmentVariablesResponseBody,
} from "@trigger.dev/core/v3/schemas";
import { buildWorker } from "../build/buildWorker.js";
import type { BuildEnvVarReport } from "../build/envVarReport.js";
import { logger } from "../utilities/logger.js";
import { spinner } from "../utilities/windows.js";

type BundleEnv = {
  envVars: Record<string, string>;
  allowEmptyEnvironmentVariableValues: boolean;
};

type BundleForDeployOptions = BundleEnv & {
  resolvedConfig: ResolvedConfig;
  environment: string;
  branch?: string;
  destination: string;
  forcedExternals: string[];
  /** Collects the names extensions sync; omitted, the build keeps its own */
  envVarReport?: BuildEnvVarReport;
  plain?: boolean;
  failOnExtensionError?: boolean;
  skillsEnv?: Record<string, string | undefined>;
  skillsExecPath?: string;
};

// Deploy's bundle env: the variables the server makes available to builds, empty values
// only when the project allows them
export function serverBundleEnv(serverEnvVars: GetEnvironmentVariablesResponseBody): BundleEnv {
  return {
    envVars: serverEnvVars.variables,
    allowEmptyEnvironmentVariableValues: serverEnvVars.allowEmptyEnvironmentVariableValues === true,
  };
}

// Deploy's local bundle step. It takes no API client: callers read the server's
// env vars and forced externals first, so a build without credentials runs the same code.
export async function bundleForDeploy(options: BundleForDeployOptions): Promise<BuildManifest> {
  const $buildSpinner = spinner({ plain: options.plain });

  const [error, buildManifest] = await tryCatch(
    buildWorker({
      target: "deploy",
      environment: options.environment,
      branch: options.branch,
      destination: options.destination,
      resolvedConfig: options.resolvedConfig,
      rewritePaths: true,
      envVars: options.envVars,
      allowEmptyEnvironmentVariableValues: options.allowEmptyEnvironmentVariableValues,
      envVarReport: options.envVarReport,
      forcedExternals: options.forcedExternals,
      plain: options.plain,
      failOnExtensionError: options.failOnExtensionError,
      skillsEnv: options.skillsEnv,
      skillsExecPath: options.skillsExecPath,
      listener: {
        onBundleStart() {
          $buildSpinner.start("Building trigger code");
        },
        onBundleComplete(result) {
          $buildSpinner.stop("Successfully built code");
          logger.debug("Bundle result", result);
        },
      },
    })
  );

  if (error) {
    $buildSpinner.stop("Failed to build code");
    throw error;
  }

  return buildManifest;
}

// Extensions can set undefined values at runtime despite the manifest type
export function stringBuildEnvVars(env: BuildManifest["build"]["env"]): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env ?? {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string"
    )
  );
}
