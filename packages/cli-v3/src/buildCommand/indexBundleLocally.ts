import {
  execOptionsForRuntime,
  execPathForRuntime,
  isBunRuntime,
} from "@trigger.dev/core/v3/build";
import { prepareDeploymentError, serializeIndexingError } from "@trigger.dev/core/v3/errors";
import type {
  BuildManifest,
  BuildRuntime,
  DeploymentErrorData,
  WorkerManifest,
} from "@trigger.dev/core/v3/schemas";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { onExit } from "signal-exit";
import { IMAGE_APP_DIR, mapBuildManifestOutputPaths } from "../build/buildWorker.js";
import {
  INDEX_WORKER_TIMEOUT_MESSAGE,
  indexWorkerManifest,
} from "../indexing/indexWorkerManifest.js";
import { buildManifestToJSON } from "../utilities/buildManifest.js";
import { writeJSONFile } from "../utilities/fileSystem.js";
import { logger } from "../utilities/logger.js";
import type { EphemeralDirectory } from "../utilities/tempDirectories.js";
import { bunLineForRuntime } from "./bunLineForRuntime.js";
import { nodeMajorForRuntime } from "./nodeMajorForRuntime.js";

const STAGING_DIR_PREFIX = "trigger-build-index-";
// rmSync waits retryDelay longer on each retry: 0.1 + 0.2 + ... + 0.5 = 1.5 s at most
const STAGING_REMOVE_RETRIES = 5;
const STAGING_REMOVE_RETRY_DELAY_MS = 100;

const OUTPUT_MAX_BYTES = 16 * 1024 * 1024;
// Generous: a cold install of a large bundle with native builds takes minutes, a stuck install
// script takes forever
const STAGED_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
// `bun --version` answers in milliseconds; one that doesn't won't run an install either
const RUNTIME_PROBE_TIMEOUT_MS = 10_000;

/**
 * A directory to install and index the bundle in, outside the project: node resolves packages by
 * walking up parent directories, so inside the project it would also find the project's own
 * node_modules and pass imports the image can't resolve. Removed on exit unless `keep`.
 *
 * It starts with the bundle's package.json alone, as the image's install step does:
 * `copyBundleIntoStaging` adds the rest once the dependencies are installed, so no install script
 * (@prisma/client's postinstall generate first) sees the bundle's other files.
 */
export async function stageBundle(bundleDir: string, keep: boolean): Promise<EphemeralDirectory> {
  const stagingDir = realpathSync(mkdtempSync(join(tmpdir(), STAGING_DIR_PREFIX)));
  // Never throws: it runs in `finally` and on exit, where a failure would replace the error that
  // ended the build. Synchronous, since an exit handler can't wait.
  const remove = () => {
    try {
      rmSync(stagingDir, {
        recursive: true,
        force: true,
        // Windows refuses to delete a file a dying process still holds (EBUSY, EPERM) for a moment
        maxRetries: STAGING_REMOVE_RETRIES,
        retryDelay: STAGING_REMOVE_RETRY_DELAY_MS,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.warn(`Couldn't remove the indexing directory at ${stagingDir}: ${reason}`);
    }
  };
  // Last, so an install still writing into it is stopped first
  const removeExitListener = keep ? () => {} : onExit(remove, { alwaysLast: true });

  const staged = {
    path: stagingDir,
    remove() {
      removeExitListener();
      remove();
    },
  };

  try {
    await cp(join(bundleDir, "package.json"), join(stagingDir, "package.json"));
  } catch (error) {
    staged.remove();
    throw error;
  }

  return staged;
}

/**
 * The image's `COPY . .` after its install: the whole bundle, merged into the installed staging
 * directory. A node_modules in the bundle (the CLI's own worker files, an additionalFiles entry)
 * merges into the installed tree, overwriting only the files it holds. Symlinks are kept as
 * written, as COPY keeps them: fs.cp would point a relative one back into the bundle.
 */
async function copyBundleIntoStaging(bundleDir: string, stagingDir: string) {
  await cp(bundleDir, stagingDir, { recursive: true, verbatimSymlinks: true });
}

/**
 * Why a node runtime can't be indexed on this Node, or undefined when it can. The index step runs
 * on this CLI's own Node, and a different major than the image's passes or fails imports the
 * deploy wouldn't. Bun runtimes have their own check, `checkedRuntimeExecPath`.
 */
export function nodeMajorMismatch(
  runtime: BuildRuntime,
  nodeVersion: string,
  { isDefaultRuntime }: { isDefaultRuntime: boolean }
): string | undefined {
  const runtimeMajor = nodeMajorForRuntime(runtime);
  if (runtimeMajor === undefined || Number(nodeVersion.split(".")[0]) === runtimeMajor) {
    return undefined;
  }

  const runtimeName = `runtime "${runtime}"${isDefaultRuntime ? " (the default)" : ""}`;
  return `${runtimeName} deploys on Node ${runtimeMajor}, but this CLI is running on Node ${nodeVersion}. Run trigger build on Node ${runtimeMajor} (in GitHub Actions: actions/setup-node with node-version: ${runtimeMajor}), or pass --skip-index to bundle without indexing.`;
}

// `bun --version` prints "1.3.11", or "1.4.0-canary.12+abc" for a canary
const BUN_VERSION_LINE = /^(\d+\.\d+)\./;

/**
 * Why a bun runtime can't be indexed with this machine's Bun, or undefined when it can. The install
 * and index steps run on the local Bun, and another major.minor than the image's resolves and
 * imports differently from the deploy. Skipped when either line can't be read.
 */
export function bunLineMismatch(runtime: BuildRuntime, bunVersion: string): string | undefined {
  const imageLine = bunLineForRuntime(runtime);
  const localVersion = bunVersion.trim();
  const localLine = BUN_VERSION_LINE.exec(localVersion)?.[1];
  if (imageLine === undefined || localLine === undefined || localLine === imageLine) {
    return undefined;
  }

  return `runtime "${runtime}" deploys with Bun ${imageLine}, but this machine has Bun ${localVersion}. Install Bun ${imageLine} (in GitHub Actions: oven-sh/setup-bun with bun-version: ${imageLine}.x), or pass --skip-index to bundle without indexing.`;
}

/**
 * A bun project installs and indexes with bun, which the machine may not have, or on another line
 * than the image's: checked before staging, so the error says what's wrong rather than how a spawn
 * or an import failed.
 *
 * Returns the Bun that passed, as an absolute path, for every later step to run: a version
 * manager's shim (mise, asdf, proto) picks Bun by directory, and the install and index steps run
 * outside `cwd`, the project. Undefined for node runtimes, which run on this CLI's Node.
 */
export function checkedRuntimeExecPath(
  runtime: BuildRuntime,
  {
    cwd = process.cwd(),
    timeoutMs = RUNTIME_PROBE_TIMEOUT_MS,
  }: { cwd?: string; timeoutMs?: number } = {}
): string | undefined {
  if (!isBunRuntime(runtime)) {
    return;
  }

  const execPath = resolveBunExecPath(execPathForRuntime(runtime), cwd, timeoutMs);
  const probe = runRuntimeProbe(execPath, ["--version"], cwd, timeoutMs);
  throwIfBunUnusable(probe, timeoutMs);

  const lineMismatch = bunLineMismatch(runtime, probe.stdout ?? "");
  if (lineMismatch) {
    throw new Error(lineMismatch);
  }

  return execPath;
}

type RuntimeProbe = ReturnType<typeof runRuntimeProbe>;

/** Throws when a probe shows bun is missing, hung or crashed: no later call to it would answer. */
function throwIfBunUnusable(probe: RuntimeProbe, timeoutMs: number) {
  const errorCode = (probe.error as NodeJS.ErrnoException | undefined)?.code;

  if (errorCode === "ENOENT") {
    throw new Error(
      "This project uses the bun runtime; install bun on this machine or pass --skip-index."
    );
  }

  // spawnSync kills a probe that runs past its timeout and reports ETIMEDOUT with the signal
  if (errorCode === "ETIMEDOUT") {
    throw new Error(
      `This project uses the bun runtime, and bun timed out after ${timeoutMs / 1000}s; check this machine's bun or pass --skip-index.`
    );
  }

  if (probe.signal) {
    throw new Error(
      `This project uses the bun runtime, and bun exited on ${probe.signal}; check this machine's bun or pass --skip-index.`
    );
  }
}

// Bun's own answer, as `which` would give a shim's path rather than the binary it runs. Between
// markers, since a bunfig.toml preload runs during `-e` too and can print around it.
const EXEC_PATH_START = "<<TRIGGER_BUN_EXEC_PATH>>";
const EXEC_PATH_END = "<</TRIGGER_BUN_EXEC_PATH>>";
const PRINT_EXEC_PATH = `process.stdout.write("\\n${EXEC_PATH_START}" + process.execPath + "${EXEC_PATH_END}\\n")`;

/**
 * The binary `execPath` runs from `cwd`, for every later bun step and the version probe after it
 * to check. A bun that is missing, hangs or crashes fails here, so the build waits one timeout,
 * not one per probe; so does one that answers without a usable path, as `execPath` itself may be
 * a shim that picks another Bun from the staging dir.
 */
function resolveBunExecPath(execPath: string, cwd: string, timeoutMs: number) {
  const resolution = runRuntimeProbe(execPath, ["-e", PRINT_EXEC_PATH], cwd, timeoutMs);
  throwIfBunUnusable(resolution, timeoutMs);

  const stdout = resolution.stdout ?? "";
  const reported = resolution.status === 0 ? reportedExecPath(stdout) : undefined;
  if (reported !== undefined && isAbsolute(reported) && existsSync(reported)) {
    return reported;
  }

  // Never what it printed: a preload's output, or the .env values bun loads, can be in it
  const outcome = resolution.error
    ? `failed with ${(resolution.error as NodeJS.ErrnoException).code ?? "an unknown error"}`
    : `exited with code ${resolution.status}`;
  logger.debug(
    `Couldn't read the path of the Bun ${execPath} runs: it ${outcome} after printing ${stdout.length} characters.`
  );
  throw new Error(
    "This project uses the bun runtime, but bun didn't report its own path; check this machine's bun or pass --skip-index."
  );
}

/** The text between the last pair of markers `PRINT_EXEC_PATH` writes, or undefined. */
function reportedExecPath(stdout: string) {
  const end = stdout.lastIndexOf(EXEC_PATH_END);
  const start = end === -1 ? -1 : stdout.lastIndexOf(EXEC_PATH_START, end);
  return start === -1 ? undefined : stdout.slice(start + EXEC_PATH_START.length, end);
}

function runRuntimeProbe(execPath: string, args: string[], cwd: string, timeoutMs: number) {
  return spawnSync(execPath, args, {
    cwd,
    env: installEnvironment(process.env),
    stdio: ["ignore", "pipe", "ignore"],
    encoding: "utf8",
    windowsHide: true,
    timeout: timeoutMs,
    // SIGTERM, the default, lets a bun that ignores it hold the build past the timeout
    killSignal: "SIGKILL",
  });
}

/** A command run in the staged bundle (the install, prisma generate) failed. */
export class StagedCommandError extends Error {
  constructor(
    /** What failed, for the user */
    public readonly title: string,
    public readonly command: string,
    public readonly output: string
  ) {
    super(`${command} failed`);
    this.name = "StagedCommandError";
  }
}

/**
 * The deploy image's install step (the Containerfiles in deploy/buildImage.ts), run in a staging
 * directory that holds only the bundle's package.json (`stageBundle`), with no lockfile, and
 * install scripts run as they do in the image. The package manager gets `installEnvironment`,
 * never the whole CLI environment. A bun runtime installs with `runtimeExecPath` when given.
 */
export async function installBundleDependencies(
  stagingDir: string,
  runtime: BuildRuntime,
  {
    runtimeExecPath = execPathForRuntime(runtime),
    timeoutMs = STAGED_COMMAND_TIMEOUT_MS,
  }: { runtimeExecPath?: string; timeoutMs?: number } = {}
) {
  const { command, args } = isBunRuntime(runtime)
    ? { command: runtimeExecPath, args: ["install", "--production", "--no-save"] }
    : { command: "npm", args: ["i", "--no-audit", "--no-fund", "--no-save", "--no-package-lock"] };

  await runInStaging("Couldn't install the bundle's dependencies", command, args, {
    cwd: stagingDir,
    env: installEnvironment(process.env),
    timeoutMs,
    // npm is a .cmd script on Windows, which only a shell can run
    shell: command === "npm" && process.platform === "win32",
  });
}

// The generate command prismaExtension writes (packages/build/src/extensions/prisma.ts), and
// nothing looser: any other build command (prisma's `migrate deploy` first) is never run here
const PRISMA_GENERATE_COMMAND =
  /^(?:node|bun) node_modules\/prisma\/build\/index\.js generate(?: --schema=\.\/prisma\/schema\.prisma)?(?: --generator=[\w-]+| --sql)*\s*$/;

export function isPrismaGenerateCommand(command: string): boolean {
  return PRISMA_GENERATE_COMMAND.test(command);
}

/**
 * Splits the manifest's build commands, which the image runs after its install, into prisma's
 * generate steps, as arguments for the runtime, and the rest, described by their program alone.
 */
export function selectBuildCommands(commands: string[] = []) {
  const prismaGenerate: string[][] = [];
  const notRun: string[] = [];

  for (const command of commands) {
    if (isPrismaGenerateCommand(command)) {
      prismaGenerate.push(command.trim().split(/\s+/).slice(1));
    } else {
      notRun.push(programWithArgumentCount(command));
    }
  }

  return { prismaGenerate, notRun };
}

// A program name and nothing else: ASCII only, with no `=`, `:`, quote, `$`, backtick, backslash,
// brace or parenthesis, so a value or a fragment of one never passes
const PROGRAM_NAME = /^[\w./@+-]+$/;

/**
 * Names a command by its first word and how many words follow it, never their text: any of them
 * can be a secret an extension put there (a bare token, a header, the word after `--password`).
 * No shell syntax is parsed, so a first word that isn't a plain program name (`NAME=value`, a
 * quote, a URL) makes it "a command", and the count is of whitespace-separated words: approximate
 * for quoted arguments.
 */
function programWithArgumentCount(command: string) {
  const [first, ...rest] = command.trim().split(/\s+/u).filter(Boolean);
  const name = first !== undefined && PROGRAM_NAME.test(first) ? first : "a command";
  const hiddenCount = rest.length;

  if (hiddenCount === 0) {
    return name;
  }

  return `${name} (${hiddenCount} ${hiddenCount === 1 ? "argument" : "arguments"} not shown)`;
}

/**
 * The image's steps before its index, in a staging directory from `stageBundle`: the install, the
 * copy of the whole bundle, then prisma's generate steps (`selectBuildCommands`). For node only,
 * the copy again after them: the node Containerfile repeats its `COPY . .` for "prisma generate
 * removing the files in node_modules/trigger.dev", the bun one copies once, before its build
 * commands, so what generate rewrites stays (buildImage.ts, the node and bun Containerfiles).
 * Bun steps run on `runtimeExecPath` when given (`checkedRuntimeExecPath`).
 */
export async function installStagedBundle({
  bundleDir,
  stagingDir,
  runtime,
  runtimeExecPath = execPathForRuntime(runtime),
  prismaGenerate,
  envVars,
}: {
  bundleDir: string;
  stagingDir: string;
  runtime: BuildRuntime;
  runtimeExecPath?: string;
  prismaGenerate: string[][];
  envVars: Record<string, string>;
}) {
  await installBundleDependencies(stagingDir, runtime, { runtimeExecPath });
  await copyBundleIntoStaging(bundleDir, stagingDir);
  await runPrismaGenerate(stagingDir, runtimeExecPath, prismaGenerate, envVars);
  if (prismaGenerate.length > 0 && !isBunRuntime(runtime)) {
    await copyBundleIntoStaging(bundleDir, stagingDir);
  }
}

/**
 * Runs prisma's generate steps (`selectBuildCommands`) in the installed staging dir, as the image
 * runs its build commands. They see the install's environment plus `envVars`, so a schema's
 * `env("DATABASE_URL")` resolves, and never the extensions' `build.env`: what extensions copy for
 * the image build (the server's variables under deploy, the --env-file ones here), which generate
 * doesn't need.
 */
async function runPrismaGenerate(
  stagingDir: string,
  runtimeExecPath: string,
  commands: string[][],
  envVars: Record<string, string>,
  timeoutMs = STAGED_COMMAND_TIMEOUT_MS
) {
  for (const args of commands) {
    await runInStaging("prisma generate failed", runtimeExecPath, args, {
      cwd: stagingDir,
      env: { ...installEnvironment(process.env), ...envVars },
      timeoutMs,
      shell: false,
    });
  }
}

type StagedCommandOptions = {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  shell: boolean;
};

async function runInStaging(
  title: string,
  command: string,
  args: string[],
  options: StagedCommandOptions
) {
  const run = await runStagedCommand(command, args, options);

  if (!run.success) {
    throw new StagedCommandError(
      title,
      [command, ...args].join(" "),
      run.timedOut
        ? `The command timed out after ${Math.round(options.timeoutMs / 1000)} s.\n${run.output}`
        : run.output
    );
  }
}

type StagedRun = { success: true } | { success: false; timedOut: boolean; output: string };

/**
 * Runs a command in a process group of its own, which a timeout, an output past its cap or the
 * CLI's own exit stops whole: npm outlives a SIGTERM while an install script hangs, and the script
 * outlives npm.
 */
function runStagedCommand(
  command: string,
  args: string[],
  options: StagedCommandOptions
): Promise<StagedRun> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: options.shell,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    // Why the install was stopped or failed to start, once it was
    let failure: { reason: string; timedOut: boolean } | undefined;
    let isSettled = false;

    const hasExited = () => child.exitCode !== null || child.signalCode !== null;
    const stop = (reason: string, timedOut = false) => {
      if (failure) {
        return;
      }
      failure = { reason, timedOut };
      killProcessTree(child);
      // A script that left the group may hold the pipes open after the package manager exited
      if (hasExited()) {
        settle(child.exitCode, child.signalCode);
      }
    };
    const timeout = setTimeout(
      () => stop("The command didn't finish in time", true),
      options.timeoutMs
    );
    const removeExitListener = onExit(() => killProcessTree(child));

    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > OUTPUT_MAX_BYTES) {
        stop(`The command's output passed ${OUTPUT_MAX_BYTES / 1024 / 1024} MiB`);
        return;
      }
      chunks.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));

    function settle(code: number | null, signal: NodeJS.Signals | null) {
      if (isSettled) {
        return;
      }
      isSettled = true;
      clearTimeout(timeout);
      removeExitListener();
      child.stdout.destroy();
      child.stderr.destroy();

      if (!failure && code === 0) {
        resolve({ success: true });
        return;
      }

      const reason =
        failure?.reason ?? `${command} exited with ${signal ? `signal ${signal}` : `code ${code}`}`;
      const output =
        Buffer.concat(stderr).toString().trim() || Buffer.concat(stdout).toString().trim();
      resolve({ success: false, timedOut: failure?.timedOut ?? false, output: output || reason });
    }

    // Only a failure to start: the install is never killed through `child`
    child.on("error", (error) => {
      failure ??= { reason: error.message, timedOut: false };
      settle(null, null);
    });
    child.on("exit", (code, signal) => {
      // Once stopped, the package manager is reaped: don't wait on pipes a script may hold
      if (failure) {
        settle(code, signal);
      }
    });
    child.on("close", settle);
  });
}

/**
 * Kills a child spawned `detached` off Windows and every process it started, which a plain kill
 * would orphan: the package manager's scripts, docker's buildx plugin.
 */
export function killProcessTree(child: ChildProcess) {
  if (child.pid === undefined) {
    return;
  }

  try {
    if (process.platform === "win32") {
      // npm runs under cmd.exe there, in no group of its own: only taskkill walks the tree
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      process.kill(-child.pid, "SIGKILL");
    }
  } catch (error) {
    // The group already exited
    logger.debug("Couldn't kill the process group", { error });
  }
}

const INSTALL_ENV_NAMES = [
  "PATH",
  "HOME",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];
const WINDOWS_INSTALL_ENV_NAMES = [
  "SystemRoot",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "ComSpec",
  // npm's temp and cache paths, and cmd.exe's list of runnable extensions
  "TEMP",
  "TMP",
  "PATHEXT",
];
// npm's settings, and bun's own (bun install also reads npm's)
const INSTALL_ENV_PREFIXES = /^(npm_config_|bun_config_)/i;

/**
 * The install's whole environment: what a package manager needs to reach the registry, plus the
 * image's settings. The bundle's dependencies are unpinned and their install scripts run, so a CI
 * job's credentials in env vars don't reach them; an `${NPM_TOKEN}` that an .npmrc reads is dropped
 * too. Only the env is allowlisted: the scripts run as this user, on this machine, and can read
 * whatever files it can (HOME, an .npmrc, the checkout).
 */
export function installEnvironment(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): Record<string, string> {
  const isWindows = platform === "win32";
  // Windows variable names are case-insensitive: PATH is often "Path" there
  const normalize = (name: string) => (isWindows ? name.toUpperCase() : name);
  const allowed = new Set(
    [...INSTALL_ENV_NAMES, ...(isWindows ? WINDOWS_INSTALL_ENV_NAMES : [])].map(normalize)
  );
  const isAllowed = (name: string) =>
    allowed.has(normalize(name)) || INSTALL_ENV_PREFIXES.test(name);
  const passed = Object.entries(env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && isAllowed(entry[0])
  );

  return {
    ...Object.fromEntries(passed),
    NODE_ENV: "production",
    NPM_CONFIG_UPDATE_NOTIFIER: "false",
  };
}

/**
 * What the index step sees: the given variables plus what a process needs to start, never the
 * CLI's own environment. Deploy indexes with only the server's variables, so anything wider
 * would pass here and fail there.
 */
export function indexEnvironment(
  envVars: Record<string, string>
): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ...envVars,
  };
}

type LocalIndexResult =
  | { success: true; workerManifest: WorkerManifest }
  | { success: false; error: DeploymentErrorData };

/**
 * Indexes a staged, installed bundle the way the deploy image's index step does, without the
 * API: the same index worker and node options, with `env` as its whole environment. It runs on
 * this machine's install of the runtime, not the image's: for node, this CLI's own Node, whose
 * major must match the runtime's; for bun, `runtimeExecPath` when given, whatever `env`'s PATH
 * finds. Failures come back as deploy reports them.
 */
export async function indexStagedBundle({
  stagingDir,
  buildManifest,
  runtimeExecPath,
  env,
}: {
  stagingDir: string;
  buildManifest: BuildManifest;
  runtimeExecPath?: string;
  env: Record<string, string | undefined>;
}): Promise<LocalIndexResult> {
  // The bundle's manifest points into the image (/app/...); the staged one points at the copy
  const stagedManifest = mapBuildManifestOutputPaths(buildManifest, (imagePath) =>
    resolveImagePath(stagingDir, imagePath)
  );
  const stagedManifestPath = join(stagingDir, "build.json");
  // As deploy writes it: without `deploy` and `build`, which hold env and secret values. The index
  // worker reads neither; the node options below come from the full manifest in memory.
  await writeJSONFile(stagedManifestPath, buildManifestToJSON(stagedManifest));

  const stderr: string[] = [];

  try {
    const workerManifest = await indexWorkerManifest({
      runtime: stagedManifest.runtime,
      execPath: runtimeExecPath,
      indexWorkerPath: stagedManifest.indexWorkerEntryPoint,
      buildManifestPath: stagedManifestPath,
      nodeOptions: execOptionsForRuntime(stagedManifest.runtime, stagedManifest),
      env,
      cwd: stagingDir,
      otelHookExclude: stagedManifest.otelImportHook?.exclude,
      otelHookInclude: stagedManifest.otelImportHook?.include,
      // The staging dir is removed next, which Windows refuses while the worker still runs in it
      waitForExit: true,
      handleStderr(data) {
        if (!data.includes("DeprecationWarning")) {
          stderr.push(data);
        }
      },
    });

    return { success: true, workerManifest };
  } catch (error) {
    return { success: false, error: indexFailure(error, stderr.join("\n")) };
  }
}

/** The inverse of `rewriteOutputPath`: where an image path lies in a copy of the bundle at `bundleDir`. */
function resolveImagePath(bundleDir: string, imagePath: string) {
  if (!imagePath.startsWith(IMAGE_APP_DIR)) {
    throw new Error(`Expected a path under ${IMAGE_APP_DIR}, got ${imagePath}`);
  }

  return join(bundleDir, ...imagePath.slice(IMAGE_APP_DIR.length).split("/"));
}

/** An index failure as deploy reports it, with a timeout explained rather than bare. */
export function indexFailure(error: unknown, stderr: string): DeploymentErrorData {
  if (error instanceof Error && error.message === INDEX_WORKER_TIMEOUT_MESSAGE) {
    return {
      name: "IndexingTimeoutError",
      message: "Indexing timed out after 20 s: a task file may block at import",
      stderr,
    };
  }

  const errorData = serializeIndexingError(error, stderr);

  return prepareDeploymentError(errorData) ?? errorData;
}
