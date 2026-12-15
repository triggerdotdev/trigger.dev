import { alwaysExternal, type BuildExtension } from "@trigger.dev/core/v3/build";
import type { BuildManifest, WorkerManifest } from "@trigger.dev/core/v3/schemas";
import * as fs from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import * as path from "node:path";
import { rimraf } from "rimraf";
import { buildWorker, rewriteBuildManifestPaths } from "../src/build/buildWorker.js";
import { createBuildEnvVarReport } from "../src/build/envVarReport.js";
import { loadConfig } from "../src/config.js";
import { bundleForDeploy } from "../src/deploy/bundleForDeploy.js";
import { indexWorkerManifest } from "../src/indexing/indexWorkerManifest.js";
import { writeJSONFile } from "../src/utilities/fileSystem.js";
import { logger } from "../src/utilities/logger.js";
import { normalizeImportPath } from "../src/utilities/normalizeImportPath.js";
import { getTmpDir } from "../src/utilities/tempDirectories.js";
import {
  checkBuildCommand,
  checkBuildImage,
  checkBuildIndexing,
  IMAGE_COMMAND_TIMEOUT_MS,
} from "./buildCommand.js";
import type { TestCase } from "./fixtures.js";
import { fixturesConfig } from "./fixtures.js";
import type { E2EOptions } from "./schemas.js";
import { E2EOptionsSchema } from "./schemas.js";
import type { PackageManager } from "./utils.js";
import {
  executeTestCaseRun,
  installFixtureDeps,
  LOCKFILES,
  parsePackageManager,
  runTsc,
} from "./utils.js";

const TIMEOUT = 120_000;

interface E2EFixtureTest extends TestCase {
  fixtureDir: string;
  packageManager: PackageManager;
  tempDir: string;
  workspaceDir: string;
}

const testCases: TestCase[] = process.env.MOD
  ? fixturesConfig.filter(({ id }) => process.env.MOD === id)
  : fixturesConfig;

let options: E2EOptions;

try {
  options = E2EOptionsSchema.parse({
    logLevel: process.env.LOG,
    packageManager: process.env.PM,
  });
} catch (_e) {
  options = {
    logLevel: "log",
  };
}

logger.loggerLevel = options.logLevel;

if (testCases.length === 0) {
  if (process.env.MOD) {
    throw new Error(`No test case found for ${process.env.MOD}`);
  } else {
    throw new Error("Nothing to test");
  }
}

// The CLI sits outside the fixture project, so its entry points land under `_.._` segments
function cliEntryPoint(name: string) {
  return new RegExp(`^/app/(_\\.\\._/)+src/entryPoints/${name}\\.mjs$`);
}

type ResolvedFixtureConfig = Awaited<ReturnType<typeof loadConfig>>;

function withExtension(
  resolvedConfig: ResolvedFixtureConfig,
  extension: BuildExtension
): ResolvedFixtureConfig {
  return {
    ...resolvedConfig,
    build: {
      ...resolvedConfig.build,
      extensions: [...(resolvedConfig.build.extensions ?? []), extension],
    },
  };
}

// console.log is where plain output goes: the plain spinner and the plain build logger
async function captureConsoleLog<T>(run: () => Promise<T>) {
  const lines: string[] = [];
  const consoleLog = vi.spyOn(console, "log").mockImplementation((...args) => {
    lines.push(args.map(String).join(" "));
  });

  try {
    return { value: await run(), lines };
  } finally {
    consoleLog.mockRestore();
  }
}

const DEPLOY_PARITY_PROGRESS = "deploy parity extension ran";
// A forced external matches a bare import exactly. The SDK imports zod bare, and a build
// bundles it unless forced (@opentelemetry/api, say, is detected as external anyway)
const FORCED_EXTERNAL = "zod";
const DEPLOY_BUNDLE_STEP_LINES = new Set([
  "Building trigger code",
  "Successfully built code",
  "Failed to build code",
  DEPLOY_PARITY_PROGRESS,
]);

// characterization: bundleForDeploy is deploy's bundle step moved out of deploy.ts. It must
// build what deploy.ts's own buildWorker call built before the move (target "deploy",
// rewritePaths, and deploy's environment, branch, env vars, allowEmptyEnvironmentVariableValues,
// forced externals and plain), fill the env var report it is given with the names extensions
// synced, print the same spinner lines, and rethrow a failed build.
// Each input is chosen so that dropping it changes the result: the forced external is one
// hello-world imports, the extension adds an empty deploy env value (kept only when empty
// values are allowed), and its progress line reaches console.log only through the plain logger.
// Not caught: the plain flag on bundleForDeploy's own spinner, since a run without a TTY
// prints the plain spinner anyway.
async function expectDeployBundleStepUnchanged(
  resolvedConfig: ResolvedFixtureConfig,
  workspaceDir: string
) {
  const deployInputs = {
    environment: "prod",
    branch: "parity-branch",
    envVars: { PARITY_CHECK: "1" },
    allowEmptyEnvironmentVariableValues: true,
    forcedExternals: [...alwaysExternal, FORCED_EXTERNAL],
  };
  // A copy per build: buildWorker prepends its externals extension to the config's extensions
  // array, so one shared config would hand a parity build's forced externals to the other. Each
  // copy starts from the fixture's config, which its own build already gave an externals
  // extension; both builds carry that one alike, and its collector resets on each start.
  const parityConfig = () =>
    withExtension(resolvedConfig, {
      name: "deploy-parity",
      onBuildComplete(context) {
        context.logger.progress(DEPLOY_PARITY_PROGRESS);
        context.addLayer({ id: "deploy-parity", deploy: { env: { PARITY_EMPTY: "" } } });
      },
    });

  const directManifest = await buildWorker({
    ...deployInputs,
    target: "deploy",
    destination: getTmpDir(workspaceDir, "build").path,
    resolvedConfig: parityConfig(),
    rewritePaths: true,
  });

  // Every input shows in the expected manifest, so the equality below can't hold vacuously
  expect(directManifest).toMatchObject({
    target: "deploy",
    environment: "prod",
    branch: "parity-branch",
    deploy: { env: { PARITY_CHECK: "1" }, sync: { env: { PARITY_EMPTY: "" } } },
  });
  expect(directManifest.externals?.map((external) => external.name)).toContain(FORCED_EXTERNAL);
  expect(directManifest.indexWorkerEntryPoint).toMatch(cliEntryPoint("managed-index-worker"));

  // A --local-bundle deploy reports the names its extensions synced from this report
  const envVarReport = createBuildEnvVarReport();
  const built = await captureConsoleLog(() =>
    bundleForDeploy({
      ...deployInputs,
      destination: getTmpDir(workspaceDir, "build").path,
      resolvedConfig: parityConfig(),
      envVarReport,
      plain: true,
    })
  );

  expect(built.value).toEqual(directManifest);
  expect([...envVarReport.synced]).toEqual(["PARITY_EMPTY"]);
  expect(built.lines.filter((line) => DEPLOY_BUNDLE_STEP_LINES.has(line))).toEqual([
    "Building trigger code",
    "Successfully built code",
    DEPLOY_PARITY_PROGRESS,
  ]);

  const buildFailure = new Error("deploy parity build failure");
  const failed = await captureConsoleLog(() =>
    bundleForDeploy({
      ...deployInputs,
      destination: getTmpDir(workspaceDir, "build").path,
      resolvedConfig: withExtension(resolvedConfig, {
        name: "deploy-parity-failure",
        onBuildStart() {
          throw buildFailure;
        },
      }),
      plain: true,
    }).then(
      () => undefined,
      (error: unknown) => error
    )
  );

  expect(failed.value).toBe(buildFailure);
  expect(failed.lines.filter((line) => DEPLOY_BUNDLE_STEP_LINES.has(line))).toEqual([
    "Failed to build code",
  ]);
}

describe("buildWorker", async () => {
  beforeEach<E2EFixtureTest>(async ({ fixtureDir, skip, packageManager, workspaceDir }) => {
    await rimraf(path.join(workspaceDir, "**/node_modules"), {
      glob: true,
    });

    await rimraf(path.join(workspaceDir, ".yarn"), { glob: true });

    if (
      packageManager === "npm" &&
      (fs.existsSync(path.resolve(path.join(workspaceDir, "yarn.lock"))) ||
        fs.existsSync(path.resolve(path.join(workspaceDir, "yarn.lock.copy"))))
    ) {
      // `npm ci` & `npm install` will update an existing yarn.lock
      try {
        await rename(
          path.resolve(path.join(workspaceDir, "yarn.lock")),
          path.resolve(path.join(workspaceDir, "yarn.lock.copy"))
        );
      } catch (_e) {
        await rename(
          path.resolve(path.join(workspaceDir, "yarn.lock.copy")),
          path.resolve(path.join(workspaceDir, "yarn.lock"))
        );
      }
    }

    if (
      options.packageManager &&
      !fs.existsSync(path.resolve(fixtureDir, LOCKFILES[options.packageManager]))
    ) {
      skip();
    }

    await installFixtureDeps({ fixtureDir, packageManager, workspaceDir });
  }, TIMEOUT);

  afterEach<E2EFixtureTest>(async ({ packageManager, workspaceDir }) => {
    if (packageManager === "npm") {
      try {
        await rename(
          path.resolve(path.join(workspaceDir, "yarn.lock.copy")),
          path.resolve(path.join(workspaceDir, "yarn.lock"))
        );
      } catch {}
    }

    vi.unstubAllEnvs();
  });

  for (let testCase of testCases) {
    test.extend<E2EFixtureTest>({
      // Seed `workspaceRelativeDir` before the spread so the key always exists.
      // vitest 4 resolves fixture-to-fixture dependencies strictly at
      // `test.extend()` time: the `workspaceDir` fixture below destructures
      // `workspaceRelativeDir`, so it must be a defined fixture even for test
      // cases that don't set it (it's an optional `TestCase` field). The spread
      // overrides this default when the case provides its own value.
      workspaceRelativeDir: "",
      ...testCase,
      fixtureDir: async ({ id }, use) =>
        await use(path.resolve(path.join(process.cwd(), "e2e/fixtures", id))),
      workspaceDir: async ({ fixtureDir, workspaceRelativeDir }, use) =>
        await use(path.resolve(path.join(fixtureDir, workspaceRelativeDir))),
      packageManager: async ({ workspaceDir }, use) =>
        await use(await parsePackageManager(options.packageManager, workspaceDir)),
      tempDir: async ({ workspaceDir }, use) => {
        const existingTempDir = path.resolve(path.join(workspaceDir, ".trigger"));

        if (fs.existsSync(existingTempDir)) {
          await rm(existingTempDir, { force: true, recursive: true });
        }
        await use(
          (await mkdir(path.join(workspaceDir, ".trigger"), { recursive: true })) as string
        );
      },
    })(
      `fixture ${testCase.id}`,
      {
        // The import-error check also builds an image whose index step fails
        timeout:
          testCase.checkBuildImage || testCase.checkBuildIndexing === "import-error"
            ? TIMEOUT + IMAGE_COMMAND_TIMEOUT_MS
            : TIMEOUT,
      },
      async ({
        id,
        tempDir,
        tsconfig,
        packageManager,
        fixtureDir,
        workspaceDir,
        wantConfigInvalidError,
        wantConfigNotFoundError,
        wantBuildWorkerError,
        wantIndexingError,
        buildManifestMatcher,
        workerManifestMatcher,
        runs,
        checkDeployBundleParity,
        checkBuildCommand: shouldCheckBuildCommand,
        checkBuildImage: shouldCheckBuildImage,
        checkBuildIndexing: buildIndexingCheck,
      }) => {
        let resolvedConfig: Awaited<ReturnType<typeof loadConfig>>;

        const configExpect = expect(
          (async () => {
            resolvedConfig = await loadConfig({
              cwd: workspaceDir,
            });
          })(),
          wantConfigNotFoundError || wantConfigInvalidError
            ? "does not resolve config"
            : "resolves config"
        );

        if (wantConfigNotFoundError) {
          await configExpect.rejects.toThrowError();
          return;
        }

        await configExpect.resolves.not.toThrowError();

        if (wantConfigInvalidError) {
          expect(resolvedConfig!).toBeUndefined();
          return;
        }

        expect(resolvedConfig!).toBeTruthy();

        if (tsconfig) {
          const tscResult = await runTsc(
            workspaceDir,
            tsconfig,
            packageManager === "yarn" ? fixtureDir : undefined
          );

          expect(tscResult.success).toBe(true);
        }

        const destination = getTmpDir(workspaceDir, "build");

        let buildManifest: BuildManifest;

        const buildExpect = expect(
          (async () => {
            buildManifest = await buildWorker({
              target: "deploy",
              environment: "test",
              destination: destination.path,
              resolvedConfig: resolvedConfig!,
              rewritePaths: false,
              forcedExternals: alwaysExternal,
            });
          })(),
          wantBuildWorkerError ? "does not build" : "builds"
        );

        if (wantBuildWorkerError) {
          await buildExpect.rejects.toThrowError();
          return;
        }

        await buildExpect.resolves.not.toThrowError();

        if (buildManifestMatcher) {
          for (const external of buildManifestMatcher.externals ?? []) {
            expect(buildManifest!.externals).toContainEqual(external);
          }

          for (const file of buildManifestMatcher.files ?? []) {
            const found = (buildManifestMatcher.files ?? []).find((f) => f?.entry === file?.entry);
            expect(found).toBeTruthy();
          }
        } else {
          expect(buildManifest!).toBeTruthy();
        }

        logger.debug("Build manifest", buildManifest!);

        const rewrittenManifest = rewriteBuildManifestPaths(buildManifest!, destination.path);

        if ((resolvedConfig!.instrumentedPackageNames?.length ?? 0) > 0) {
          expect(rewrittenManifest.loaderEntryPoint).toMatch(cliEntryPoint("loader"));
        } else {
          expect(rewrittenManifest.loaderEntryPoint).toBeUndefined();
        }

        expect(rewrittenManifest.indexWorkerEntryPoint).toMatch(
          cliEntryPoint("managed-index-worker")
        );

        if (checkDeployBundleParity) {
          await expectDeployBundleStepUnchanged(resolvedConfig!, workspaceDir);
        }

        if (shouldCheckBuildCommand) {
          await checkBuildCommand(workspaceDir);
        }

        if (shouldCheckBuildImage) {
          await checkBuildImage(workspaceDir, shouldCheckBuildImage);
        }

        if (buildIndexingCheck) {
          await checkBuildIndexing(workspaceDir, buildIndexingCheck);
        }

        const stdout: string[] = [];
        const stderr: string[] = [];

        let workerManifest: WorkerManifest;

        const indexExpect = expect(
          (async () => {
            workerManifest = await indexWorkerManifest({
              runtime: buildManifest!.runtime,
              indexWorkerPath: buildManifest!.indexWorkerEntryPoint,
              buildManifestPath: path.join(destination.path, "build.json"),
              nodeOptions: buildManifest!.loaderEntryPoint
                ? `--import=${normalizeImportPath(buildManifest!.loaderEntryPoint)}`
                : undefined,
              env: testCase.envVars ?? {},
              otelHookExclude: buildManifest!.otelImportHook?.exclude,
              otelHookInclude: buildManifest!.otelImportHook?.include,
              handleStdout(data) {
                stdout.push(data);
                logger.debug("indexWorkerManifest handleStdout");
                logger.debug(data);
              },
              handleStderr(data) {
                if (!data.includes("DeprecationWarning")) {
                  stderr.push(data);
                  logger.debug("indexWorkerManifest handleStderr");
                  logger.debug(data);
                }
              },
            });
          })(),
          wantIndexingError ? "does not index" : "indexes"
        );

        if (wantIndexingError) {
          await indexExpect.rejects.toThrowError();
          return;
        }

        await indexExpect.resolves.not.toThrowError();

        if (workerManifestMatcher) {
          expect(workerManifest!).toMatchObject(workerManifestMatcher);
        } else {
          expect(workerManifest!).toBeTruthy();
        }

        logger.debug("Worker manifest", workerManifest!);

        if (runs && runs.length > 0) {
          await writeJSONFile(path.join(destination.path, "index.json"), workerManifest!);
        }

        for (const taskRun of runs || []) {
          const { result, totalDurationMs, spans } = await executeTestCaseRun({
            run: taskRun,
            testCase,
            destination: destination.path,
            workerManifest: workerManifest!,
            contentHash: buildManifest!.contentHash,
          });

          logger.debug("Task run result", result);

          expect(result.ok).toBe(taskRun.result.ok);

          if (result.ok) {
            if (taskRun.result.durationMs) {
              expect(totalDurationMs).toBeGreaterThanOrEqual(taskRun.result.durationMs);
            }

            if (taskRun.result.output) {
              expect(result.output).toEqual(taskRun.result.output);
            }

            if (taskRun.result.outputType) {
              expect(result.outputType).toEqual(taskRun.result.outputType);
            }

            if (taskRun.result.spans) {
              for (const spanName of taskRun.result.spans) {
                const foundSpan = spans.find((span) => span.name === spanName);

                expect(foundSpan).toBeTruthy();
              }
            }
          }
        }
      }
    );
  }
});
