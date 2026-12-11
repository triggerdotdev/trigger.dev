import { ResolvedConfig } from "@trigger.dev/core/v3/build";
import { BuildManifest, BuildTarget } from "@trigger.dev/core/v3/schemas";
import {
  BundleResult,
  bundleWorker,
  createBuildManifestFromBundle,
  logBuildWarnings,
} from "./bundle.js";
import {
  collectCreateRequireWarningMessages,
  CreateRequireCollector,
  extensionInstalledPackageMatchers,
  NODE_MODULES_SEGMENT_REGEX,
} from "./createRequireWarnings.js";
import { bundleSkills } from "./bundleSkills.js";
import {
  createBuildContext,
  notifyExtensionOnBuildComplete,
  notifyExtensionOnBuildStart,
  resolvePluginsForContext,
} from "./extensions.js";
import { createExternalsBuildExtension } from "./externals.js";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import path, { join } from "node:path";
import { generateContainerfile } from "../deploy/buildImage.js";
import { writeFile } from "node:fs/promises";
import { buildManifestToJSON } from "../utilities/buildManifest.js";
import { logger } from "../utilities/logger.js";
import { readPackageJSON } from "pkg-types";
import { writeJSONFile } from "../utilities/fileSystem.js";
import { logBuildWorkerStart } from "./buildWorkerLogging.js";
import { SdkVersionExtractor } from "./plugins.js";
import { spinner } from "../utilities/windows.js";
import type { BuildEnvVarReport } from "./envVarReport.js";

type BuildWorkerEventListener = {
  onBundleStart?: () => void;
  onBundleComplete?: (result: BundleResult) => void;
};

export type BuildWorkerOptions = {
  destination: string;
  target: BuildTarget;
  environment: string;
  branch?: string;
  resolvedConfig: ResolvedConfig;
  listener?: BuildWorkerEventListener;
  envVars?: Record<string, string>;
  allowEmptyEnvironmentVariableValues?: boolean;
  envVarReport?: BuildEnvVarReport;
  rewritePaths?: boolean;
  forcedExternals?: string[];
  plain?: boolean;
};

export async function buildWorker(options: BuildWorkerOptions) {
  logBuildWorkerStart(options);

  const resolvedConfig = options.resolvedConfig;

  const extensionPackages = extensionInstalledPackageMatchers(resolvedConfig);

  const externalsExtension = createExternalsBuildExtension(
    options.target,
    resolvedConfig,
    options.forcedExternals
  );
  const buildContext = createBuildContext(options.target, resolvedConfig, {
    allowEmptyEnvironmentVariableValues: options.allowEmptyEnvironmentVariableValues,
    envVarReport: options.envVarReport,
    logger: options.plain
      ? {
          debug: (...args) => console.log(...args),
          log: (...args) => console.log(...args),
          warn: (...args) => console.log(...args),
          progress: (message) => console.log(message),
          spinner: (message) => {
            const $spinner = spinner({ plain: true });
            $spinner.start(message);
            return $spinner;
          },
        }
      : undefined,
  });
  buildContext.prependExtension(externalsExtension);
  await notifyExtensionOnBuildStart(buildContext);
  const pluginsFromExtensions = resolvePluginsForContext(buildContext);

  const sdkVersionExtractor = new SdkVersionExtractor();
  const createRequireCollector = new CreateRequireCollector(resolvedConfig.workingDir);

  options.listener?.onBundleStart?.();

  const bundleResult = await bundleWorker({
    target: options.target,
    cwd: resolvedConfig.workingDir,
    destination: options.destination,
    watch: false,
    resolvedConfig,
    plugins: [
      sdkVersionExtractor.plugin,
      ...(options.target === "dev" ? [] : [createRequireCollector.plugin]),
      ...pluginsFromExtensions,
    ],
    jsxFactory: resolvedConfig.build.jsx.factory,
    jsxFragment: resolvedConfig.build.jsx.fragment,
    jsxAutomatic: resolvedConfig.build.jsx.automatic,
  });

  options.listener?.onBundleComplete?.(bundleResult);

  let buildManifest = await createBuildManifestFromBundle({
    bundle: bundleResult,
    destination: options.destination,
    resolvedConfig,
    environment: options.environment,
    branch: options.branch,
    target: options.target,
    envVars: options.envVars,
  });

  // Built-in skill bundler — discovers `ai.defineSkill` registrations
  // via a local indexer run and copies each skill folder into
  // `{destination}/.trigger/skills/{id}/` before Docker COPY picks up
  // the bundle. First-class, not a build extension.
  const skillsTmpDir = await mkdtemp(join(tmpdir(), "trigger-skills-"));
  const skillsBuildManifestPath = join(skillsTmpDir, "build.json");
  try {
    await writeFile(skillsBuildManifestPath, JSON.stringify(buildManifest));
    const skillsResult = await bundleSkills({
      buildManifest,
      buildManifestPath: skillsBuildManifestPath,
      workingDir: resolvedConfig.workingDir,
      env: {
        ...process.env,
        ...(options.envVars ?? {}),
      },
      logger: buildContext.logger,
    });
    buildManifest = skillsResult.buildManifest;
  } catch (err) {
    logger.warn("Skill bundling failed; continuing without skills", err);
  } finally {
    await rm(skillsTmpDir, { recursive: true, force: true }).catch(() => {});
  }

  buildManifest = await notifyExtensionOnBuildComplete(buildContext, buildManifest);

  if (options.target !== "dev") {
    const buildWarnings = [
      ...bundleResult.warnings.filter(
        (warning) =>
          !warning.location?.file || !NODE_MODULES_SEGMENT_REGEX.test(warning.location.file)
      ),
      ...collectCreateRequireWarningMessages({
        usages: createRequireCollector.usages,
        buildManifest,
        extensionPackages,
        target: options.target,
      }),
    ];

    if (buildWarnings.length > 0) {
      logBuildWarnings(buildWarnings, { color: !options.plain });
    }

    buildManifest = options.rewritePaths
      ? rewriteBuildManifestPaths(buildManifest, options.destination)
      : buildManifest;

    await writeDeployFiles({
      buildManifest,
      resolvedConfig,
      outputPath: options.destination,
      bundleResult,
    });
  }

  return buildManifest;
}

/** @knipignore Exported for the CLI end-to-end suite. */
export function rewriteBuildManifestPaths(
  buildManifest: BuildManifest,
  destinationDir: string
): BuildManifest {
  return {
    ...buildManifest,
    files: buildManifest.files.map((file) => ({
      ...file,
      entry: cleanEntryPath(file.entry),
      out: rewriteOutputPath(destinationDir, file.out),
    })),
    outputPath: rewriteOutputPath(destinationDir, buildManifest.outputPath),
    configPath: rewriteOutputPath(destinationDir, buildManifest.configPath),
    runControllerEntryPoint: buildManifest.runControllerEntryPoint
      ? rewriteOutputPath(destinationDir, buildManifest.runControllerEntryPoint)
      : undefined,
    runWorkerEntryPoint: rewriteOutputPath(destinationDir, buildManifest.runWorkerEntryPoint),
    indexControllerEntryPoint: buildManifest.indexControllerEntryPoint
      ? rewriteOutputPath(destinationDir, buildManifest.indexControllerEntryPoint)
      : undefined,
    indexWorkerEntryPoint: rewriteOutputPath(destinationDir, buildManifest.indexWorkerEntryPoint),
    loaderEntryPoint: buildManifest.loaderEntryPoint
      ? rewriteOutputPath(destinationDir, buildManifest.loaderEntryPoint)
      : undefined,
    initEntryPoint: buildManifest.initEntryPoint
      ? rewriteOutputPath(destinationDir, buildManifest.initEntryPoint)
      : undefined,
    compiledRunWorkerPath: buildManifest.compiledRunWorkerPath
      ? rewriteOutputPath(destinationDir, buildManifest.compiledRunWorkerPath)
      : undefined,
    compileCacheDir: buildManifest.compileCacheDir
      ? rewriteOutputPath(destinationDir, buildManifest.compileCacheDir)
      : undefined,
  };
}
// Remove any query parameters from the entry path
// For example, src/trigger/ai.ts?sentryProxyModule=true -> src/trigger/ai.ts
function cleanEntryPath(entry: string): string {
  return entry.split("?")[0]!;
}

export function rewriteOutputPath(
  destinationDir: string,
  filePath: string,
  pathApi: Pick<typeof path, "relative" | "sep"> = path
) {
  return `/app/${pathApi.relative(destinationDir, filePath).split(pathApi.sep).join("/")}`;
}

async function writeDeployFiles({
  buildManifest,
  resolvedConfig,
  outputPath,
  bundleResult,
}: {
  buildManifest: BuildManifest;
  resolvedConfig: ResolvedConfig;
  outputPath: string;
  bundleResult: BundleResult;
}) {
  // Step 1. Read the package.json file
  const packageJson = await readProjectPackageJson(resolvedConfig.packageJsonPath);

  if (!packageJson) {
    throw new Error("Could not read the package.json file");
  }

  const dependencies =
    buildManifest.externals?.reduce(
      (acc, external) => {
        acc[external.name] = external.version;

        return acc;
      },
      {} as Record<string, string>
    ) ?? {};

  // Step 3: Write the resolved dependencies to the package.json file
  await writeJSONFile(
    join(outputPath, "package.json"),
    {
      ...packageJson,
      name: packageJson.name ?? "trigger-project",
      dependencies: {
        ...dependencies,
      },
      trustedDependencies: Object.keys(dependencies).sort(),
      devDependencies: {},
      peerDependencies: {},
      scripts: {},
    },
    true
  );

  await writeJSONFile(join(outputPath, "build.json"), buildManifestToJSON(buildManifest));
  await writeContainerfile(outputPath, buildManifest);
}

async function readProjectPackageJson(packageJsonPath: string) {
  const packageJson = await readPackageJSON(packageJsonPath);

  return packageJson;
}

export async function writeContainerfile(outputPath: string, buildManifest: BuildManifest) {
  if (!buildManifest.runControllerEntryPoint || !buildManifest.indexControllerEntryPoint) {
    throw new Error("Something went wrong with the build. Aborting deployment. [code 7789]");
  }

  const containerfile = await generateContainerfile({
    runtime: buildManifest.runtime,
    entrypoint: buildManifest.runControllerEntryPoint,
    build: buildManifest.build,
    image: buildManifest.image,
    indexScript: buildManifest.indexControllerEntryPoint,
    compiledRunWorker: buildManifest.compiledRunWorkerPath
      ? {
          outfile: buildManifest.compiledRunWorkerPath,
          entryPoints: [
            buildManifest.runWorkerEntryPoint,
            buildManifest.configPath,
            ...(buildManifest.initEntryPoint ? [buildManifest.initEntryPoint] : []),
            ...buildManifest.files.map((file) => file.out),
          ],
        }
      : undefined,
    compileCacheDir: buildManifest.compileCacheDir,
  });

  const containerfilePath = join(outputPath, "Containerfile");

  logger.debug("Writing Containerfile", { containerfilePath });
  logger.debug(containerfile);

  await writeFile(containerfilePath, containerfile);
}
