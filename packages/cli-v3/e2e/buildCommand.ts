import { execa } from "execa";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";
import { bunLineForRuntime } from "../src/buildCommand/bunLineForRuntime.js";
import { loadConfig } from "../src/config.js";
import { bundleForDeploy } from "../src/deploy/bundleForDeploy.js";
import { xdgAppPaths } from "../src/imports/xdg-app-paths.js";
import { getTmpDir, getTmpRoot } from "../src/utilities/tempDirectories.js";
import { VERSION } from "../src/version.js";
import type { BuildIndexingCheck } from "./fixtures.js";

// The CLI runs from source, never dist: CI doesn't build the CLI before the e2e, and a stale
// local dist would test old code. The forked index and skill-discovery workers inherit the
// tsx --import (execArgv), unlike a user's CLI: they load the esbuild bundle, so this only adds
// start-up time, but a bundle with an extensionless or .ts import could pass here and not there.
const CLI_SOURCE_ENTRY = path.resolve(import.meta.dirname, "../src/index.ts");
// Resolved here because the child runs in the fixture, which has no tsx of its own. A file URL,
// since --import reads a Windows path's drive letter as a URL scheme.
const TSX_LOADER_URL = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const COMMAND_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 20;
const STAGING_DIR_PREFIX = "trigger-build-index-";
// bundleForDeploy's spinner, once the bundle is written
const BUNDLED_MESSAGE = "Successfully built code";

type RecordedRequest = { method?: string; url?: string };

// Stands in for the Trigger.dev API: `trigger build` must never call it.
async function startRecordingApi() {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    res.writeHead(500).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// Fake credentials, so a code path that only calls the API when it finds a token would reach
// the recording server. Joined at runtime so the values never read as real ones.
const FAKE_ACCESS_TOKEN = ["tr", "pat", "fake", "for", "test"].join("_");
const FAKE_SECRET_KEY = ["tr", "dev", "fake", "for", "test"].join("_");
// A CI job's own credentials, which the bundle's install scripts must never see
const FAKE_CI_SECRET = ["fake", "ci", "credential"].join("-");

// Built from an allowlist, never `...process.env`, so a token on the machine
// running the suite can't reach the command under test. The temp directory is the scratch
// directory, so the indexing staging directories land there and are removed with it.
function isolatedEnv(home: string, extra: Record<string, string>) {
  return {
    PATH: process.env.PATH ?? "",
    ...tempDirEnv(home),
    HOME: home,
    XDG_CONFIG_HOME: home,
    TRIGGER_ACCESS_TOKEN: FAKE_ACCESS_TOKEN,
    TRIGGER_SECRET_KEY: FAKE_SECRET_KEY,
    ...extra,
  };
}

// os.tmpdir() reads TMPDIR on POSIX but TEMP, then TMP, on Windows, where libuv also copies the
// parent's TEMP into a child env that lacks it
function tempDirEnv(dir: string) {
  return { TMPDIR: dir, TEMP: dir, TMP: dir };
}

function expectNoCredentialsIn(output: string) {
  expect(output).not.toContain(FAKE_ACCESS_TOKEN);
  expect(output).not.toContain(FAKE_SECRET_KEY);
}

// Logged by the command at debug level: the list it bundled with, so deploy's side can use the same one
function forcedExternalsUsed(stdout: string): { source: string; externals: string[] } {
  const match = /Forced externals \((fetched|built-in)\): (\[.*\])/.exec(stdout);
  expect(match, stdout).not.toBeNull();

  return { source: match![1]!, externals: JSON.parse(match![2]!) };
}

// A stored login on a non-default profile in the child's fresh HOME, with the recording server as
// its API URL: deploy's banner prints the current profile, build must neither read nor use it
const STORED_PROFILE = "stored-login-profile";

async function writeStoredLogin(home: string, apiUrl: string) {
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, HOME: process.env.HOME };
  let configDir: string;
  process.env.XDG_CONFIG_HOME = home;
  process.env.HOME = home;
  try {
    configDir = xdgAppPaths("trigger").config();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }

  await mkdir(configDir, { recursive: true });
  await writeFile(
    path.join(configDir, "config.json"),
    JSON.stringify({
      version: 2,
      currentProfile: STORED_PROFILE,
      profiles: { [STORED_PROFILE]: { accessToken: FAKE_ACCESS_TOKEN, apiUrl } },
    })
  );
}

async function runBuildCommand(
  workspaceDir: string,
  args: string[],
  env: Record<string, string>,
  projectPath = workspaceDir
) {
  return await execa(
    "node",
    [
      "--import",
      TSX_LOADER_URL,
      CLI_SOURCE_ENTRY,
      "build",
      projectPath,
      "--log-level",
      "debug",
      ...args,
    ],
    {
      cwd: workspaceDir,
      env,
      extendEnv: false,
      reject: false,
      timeout: COMMAND_TIMEOUT_MS,
    }
  );
}

// The deploy bundle step from the same source the command runs, so the hashes compare like for like
async function deployBundleContentHash(workspaceDir: string, forcedExternals: string[]) {
  const manifest = await bundleForDeploy({
    resolvedConfig: await loadConfig({ cwd: workspaceDir }),
    environment: "prod",
    destination: getTmpDir(workspaceDir, "build").path,
    envVars: {},
    allowEmptyEnvironmentVariableValues: false,
    forcedExternals,
    plain: true,
  });

  return manifest.contentHash;
}

async function readJson(filePath: string) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

/**
 * Runs the CLI's `build` command offline and checks what it promises:
 * no request to the API, the bundle and summary on disk, deploy's contentHash,
 * an env taken from --env-file only, and an --output that never merges into existing files.
 */
export async function checkBuildCommand(workspaceDir: string) {
  // The project's default .env, which the command must not load
  const defaultDotEnv = path.join(workspaceDir, ".env");
  let api: Awaited<ReturnType<typeof startRecordingApi>> | undefined;
  let scratchDir: string | undefined;
  let wroteDefaultDotEnv = false;
  let envOutputDir: string | undefined;

  try {
    api = await startRecordingApi();
    scratchDir = await mkdtemp(path.join(tmpdir(), "trigger-build-e2e-"));
    // "wx" so an existing .env is never clobbered, and only ours is removed afterwards
    await writeFile(defaultDotEnv, "FROM_DOTENV=x\n", { flag: "wx" });
    wroteDefaultDotEnv = true;

    const staleOutputDir = path.join(scratchDir, "stale-output");
    const staleFile = path.join(staleOutputDir, "stale.txt");
    await mkdir(staleOutputDir);
    await writeFile(staleFile, "keep me");
    const refused = await runBuildCommand(
      workspaceDir,
      ["--output", staleOutputDir],
      isolatedEnv(scratchDir, { TRIGGER_API_URL: api.url })
    );

    expect(refused.exitCode, `${refused.stdout}\n${refused.stderr}`).not.toBe(0);
    expect(`${refused.stdout}${refused.stderr}`).toContain(staleOutputDir);
    expect(await readFile(staleFile, "utf8")).toBe("keep me");
    expect(existsSync(path.join(staleOutputDir, "trigger-build.json"))).toBe(false);

    // deploy's check on [path]: an environment name passed as the path is a mistake worth naming
    const envAsPath = await runBuildCommand(
      workspaceDir,
      [],
      isolatedEnv(scratchDir, { TRIGGER_API_URL: api.url }),
      "staging"
    );
    expect(envAsPath.exitCode, `${envAsPath.stdout}\n${envAsPath.stderr}`).not.toBe(0);
    expect(`${envAsPath.stdout}${envAsPath.stderr}`).toContain('pass "--env staging"');

    await writeStoredLogin(scratchDir, api.url);
    const githubOutput = path.join(scratchDir, "github-output");
    await writeFile(githubOutput, "");

    // Outside the project, where deploy never bundles: the hash must still match deploy's.
    // Created empty first: an empty --output is accepted.
    const outputDir = path.join(scratchDir, "output");
    await mkdir(outputDir);
    // No --env-file, so the default .env above is the only env on offer and must stay out.
    // A blank TRIGGER_PROJECT_REF in the shell is ignored as deploy ignores it (the blank
    // env-file case is covered in build.test.ts).
    const result = await runBuildCommand(
      workspaceDir,
      ["--output", outputDir],
      isolatedEnv(scratchDir, {
        TRIGGER_API_URL: api.url,
        GITHUB_OUTPUT: githubOutput,
        TRIGGER_PROJECT_REF: " ",
      })
    );

    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(api.requests).toEqual([]);
    expectNoCredentialsIn(`${result.stdout}${result.stderr}`);
    // deploy's banner, without the stored profile it would print
    expect(result.stdout).toContain(`(${VERSION})`);
    expect(`${result.stdout}${result.stderr}`).not.toContain(STORED_PROFILE);

    const summary = await readJson(path.join(outputDir, "trigger-build.json"));
    const buildManifest = await readJson(path.join(outputDir, "build.json"));

    expect(summary).toMatchObject({
      contentHash: buildManifest.contentHash,
      environment: "prod",
      runtime: buildManifest.runtime,
      taskFiles: 1,
      // The default .env check: build.json always writes `deploy: {}`, so only the summary's
      // names show which env vars the build read
      envVarNames: [],
      indexed: true,
      tasks: 1,
    });
    expect(buildManifest.config.project).toBe("<fixture project>");
    // Debug runs keep the staging directory, with the bundle's dependencies installed in it
    const stagingDir = keptStagingDir(result.stdout);
    // Both sides through the native realpath: the command's realpathSync keeps a Windows 8.3
    // short name (RUNNER~1) that the native one expands
    expect(path.dirname(await realpath(stagingDir))).toBe(await realpath(scratchDir));
    expect(existsSync(path.join(stagingDir, "node_modules", "import-in-the-middle"))).toBe(true);
    expect(existsSync(path.join(outputDir, "package.json"))).toBe(true);
    expect(await readFile(githubOutput, "utf8")).toContain(`contentHash=${summary.contentHash}`);

    // The exact list the command bundled with, not a second fetch that could differ
    const forcedExternals = forcedExternalsUsed(result.stdout);
    expect(summary.forcedExternals).toEqual({
      source: forcedExternals.source,
      packages: [...forcedExternals.externals].sort(),
    });
    expect(summary.contentHash).toBe(
      await deployBundleContentHash(workspaceDir, forcedExternals.externals)
    );

    const envFile = path.join(scratchDir, "build.env");
    await writeFile(envFile, "FROM_ENV_FILE=from-file\nTRIGGER_PROJECT_REF=proj_from_env_file\n");
    const envGithubOutput = path.join(scratchDir, "env-github-output");
    await writeFile(envGithubOutput, "");
    const stagingDirsBefore = await stagingDirsIn(getTmpRoot(workspaceDir), "build-");
    // A CI line copied from deploy: a preview branch picked up from the environment, and deploy
    // flags that mean nothing offline
    const envResult = await runBuildCommand(
      workspaceDir,
      ["--env-file", envFile, "--env", "preview", "--skip-telemetry", "--dry-run"],
      isolatedEnv(scratchDir, {
        TRIGGER_API_URL: api.url,
        GITHUB_OUTPUT: envGithubOutput,
        ONLY_IN_PROCESS_ENV: "from-process",
        TRIGGER_PREVIEW_BRANCH: "preview-from-env",
      })
    );

    expect(envResult.exitCode, `${envResult.stdout}\n${envResult.stderr}`).toBe(0);
    expect(envResult.stdout).toContain("have no effect on build");
    // Without --output the bundle is kept in a new .trigger/build directory, reported as an
    // output, outside the .trigger/tmp tree `trigger dev` clears at startup (clearTmpDirs)
    envOutputDir = /^outputDir=(.+)$/m.exec(await readFile(envGithubOutput, "utf8"))?.[1];
    expect(path.dirname(envOutputDir!)).toBe(path.join(workspaceDir, ".trigger", "build"));
    // The staging dir it bundled in is temporary, as with --output
    expect(await stagingDirsIn(getTmpRoot(workspaceDir), "build-")).toEqual(stagingDirsBefore);
    const envSummaryText = await readFile(path.join(envOutputDir!, "trigger-build.json"), "utf8");
    // TRIGGER_PROJECT_REF from --env-file picks the project but, as in deploy, isn't a build env var
    expect(JSON.parse(envSummaryText)).toMatchObject({
      environment: "preview",
      branch: "preview-from-env",
      envVarNames: ["FROM_ENV_FILE"],
    });
    expect((await readJson(path.join(envOutputDir!, "build.json"))).config.project).toBe(
      "proj_from_env_file"
    );
    expect(envSummaryText).not.toContain("from-file");
    expect(`${envResult.stdout}${envResult.stderr}`).not.toContain("from-file");
    expectNoCredentialsIn(`${envResult.stdout}${envResult.stderr}`);
    // The kept staging manifest is written as deploy writes build.json: no env or secret values
    const stagedManifestText = await readFile(
      path.join(keptStagingDir(envResult.stdout), "build.json"),
      "utf8"
    );
    expect(stagedManifestText).not.toContain("from-file");
    expect(JSON.parse(stagedManifestText).deploy).toEqual({});
    expect(api.requests).toEqual([]);
  } finally {
    await api?.close();
    if (wroteDefaultDotEnv) {
      await rm(defaultDotEnv, { force: true });
    }
    if (scratchDir) {
      await rm(scratchDir, { recursive: true, force: true });
    }
    // The command keeps its default output for the user; the test doesn't need it.
    // Only ever inside .trigger/build, so a wrong reported path can't delete the fixture.
    if (envOutputDir && isInside(path.join(workspaceDir, ".trigger", "build"), envOutputDir)) {
      await rm(envOutputDir, { recursive: true, force: true });
    }
  }
}

// Printed by debug runs, which keep the directory the bundle was installed and indexed in
function keptStagingDir(stdout: string) {
  const match = /Kept the indexing directory at (.+)$/m.exec(stdout);
  expect(match, stdout).not.toBeNull();

  return match![1]!.trim();
}

function outputOf(result: { stdout: string; stderr: string }) {
  return `${result.stdout}\n${result.stderr}`;
}

async function expectFailedCheck(
  result: { exitCode?: number; stdout: string; stderr: string },
  mentions: string[],
  outputDir: string
) {
  expect(result.exitCode, outputOf(result)).not.toBe(0);
  for (const mention of mentions) {
    expect(outputOf(result)).toContain(mention);
  }
  // A failed check leaves no summary for CI to pick up
  expect(existsSync(path.join(outputDir, "trigger-build.json"))).toBe(false);
}

/**
 * Checks that `build` indexes the bundle the way the deploy image does: a task file that throws
 * at import, or duplicate task ids, fail the command and name the files; --skip-index skips it;
 * and the index step sees --env-file's variables, never the CLI's own environment.
 */
export async function checkBuildIndexing(workspaceDir: string, check: BuildIndexingCheck) {
  let api: Awaited<ReturnType<typeof startRecordingApi>> | undefined;
  let scratchDir: string | undefined;

  try {
    api = await startRecordingApi();
    scratchDir = await mkdtemp(path.join(tmpdir(), "trigger-build-e2e-"));
    const apiUrl = api.url;
    const scratch = scratchDir;

    const build: FixtureBuild = async (name, args, extraEnv = {}, { cwd = workspaceDir } = {}) => {
      const outputDir = path.join(scratch, name);
      const result = await runBuildCommand(
        cwd,
        ["--output", outputDir, ...args],
        isolatedEnv(scratch, { TRIGGER_API_URL: apiUrl, ...extraEnv }),
        workspaceDir
      );
      // Every run stages in the scratch temp directory without --log-level debug, failed ones
      // included, so none may leave its staging directory behind. Checked per run, so a failure
      // names the run.
      expect(await stagingDirsIn(scratch), `${name}\n${outputOf(result)}`).toEqual([]);

      return { result, outputDir };
    };

    if (check === "import-error") {
      const throws = await build("throws", ["--log-level", "log"]);
      await expectFailedCheck(throws.result, ["src/trigger/throwsAtImport.ts"], throws.outputDir);

      // A registry that fails every request: the package manager's own error, and the way out
      const registry = await startRecordingApi();
      try {
        const installFails = await build("install-fails", ["--log-level", "log"], {
          npm_config_registry: registry.url,
          npm_config_fetch_retries: "0",
        });
        await expectFailedCheck(installFails.result, ["--skip-index"], installFails.outputDir);
        expect(registry.requests.length).toBeGreaterThan(0);
        expect(outputOf(installFails.result)).toContain(new URL(registry.url).host);
      } finally {
        await registry.close();
      }

      // The install runs third-party install scripts: they get the package manager's settings,
      // never the job's credentials
      const npmProbe = await writeNpmEnvProbe(path.join(scratch, "npm-probe"));
      const probed = await build("install-env", ["--log-level", "log"], {
        PATH: `${npmProbe.dir}${path.delimiter}${process.env.PATH ?? ""}`,
        npm_config_registry: "https://registry.invalid/",
        GITHUB_TOKEN: FAKE_CI_SECRET,
        AWS_SECRET_ACCESS_KEY: FAKE_CI_SECRET,
      });
      await expectFailedCheck(probed.result, ["--skip-index"], probed.outputDir);
      const installEnvNames = await npmProbe.seenNames();
      expect(installEnvNames).toContain("npm_config_registry");
      for (const name of [
        "GITHUB_TOKEN",
        "AWS_SECRET_ACCESS_KEY",
        "TRIGGER_ACCESS_TOKEN",
        "TRIGGER_SECRET_KEY",
      ]) {
        expect(installEnvNames).not.toContain(name);
      }

      if (process.platform !== "win32") {
        await checkInterruptRemovesStaging(workspaceDir, scratch, apiUrl);
      }

      const duplicates = await build("duplicates", [
        "--config",
        "trigger.duplicates.config.ts",
        "--log-level",
        "log",
      ]);
      await expectFailedCheck(
        duplicates.result,
        ["src/duplicates/first.ts", "src/duplicates/second.ts"],
        duplicates.outputDir
      );

      const skipped = await build("skipped", ["--skip-index", "--log-level", "log"]);
      expect(skipped.result.exitCode, outputOf(skipped.result)).toBe(0);
      expect(await readJson(path.join(skipped.outputDir, "trigger-build.json"))).toMatchObject({
        indexed: false,
        tasks: null,
      });
    } else if (check === "extensions") {
      await checkBuildExtensions(build, scratch, workspaceDir);
    } else {
      const withoutEnvFile = await build("without-env-file", ["--log-level", "log"]);
      await expectFailedCheck(
        withoutEnvFile.result,
        ["src/trigger/needsEnvAtLoad.ts"],
        withoutEnvFile.outputDir
      );

      // The CLI's own environment must not reach the index step: deploy indexes with the server's variables only
      const onlyInCliEnv = await build("only-in-cli-env", ["--log-level", "log"], {
        REQUIRED_AT_LOAD: "from-cli-env",
      });
      await expectFailedCheck(
        onlyInCliEnv.result,
        ["src/trigger/needsEnvAtLoad.ts"],
        onlyInCliEnv.outputDir
      );

      const envFile = path.join(scratch, "load.env");
      await writeFile(envFile, "REQUIRED_AT_LOAD=from-env-file\n");
      const withEnvFile = await build("with-env-file", [
        "--env-file",
        envFile,
        "--log-level",
        "log",
      ]);

      expect(withEnvFile.result.exitCode, outputOf(withEnvFile.result)).toBe(0);
      expect(await readJson(path.join(withEnvFile.outputDir, "trigger-build.json"))).toMatchObject({
        indexed: true,
        tasks: 1,
      });
      expect(outputOf(withEnvFile.result)).not.toContain("from-env-file");
    }

    // Each run's staging directory is checked in `build`; this catches one that a process a run
    // left behind wrote after that check
    expect(await stagingDirsIn(scratch)).toEqual([]);
    expect(api.requests).toEqual([]);
  } finally {
    await api?.close();
    if (scratchDir) {
      await rm(scratchDir, { recursive: true, force: true });
    }
  }
}

type FixtureBuild = (
  name: string,
  args: string[],
  extraEnv?: Record<string, string>,
  /** Where the CLI runs; the project path it is given is always the fixture's */
  options?: { cwd?: string }
) => Promise<{ result: Awaited<ReturnType<typeof runBuildCommand>>; outputDir: string }>;

const FIXTURE_DATABASE_URL = "postgresql://fixture@localhost:1/fixture";

/**
 * Build extensions on the `build-extensions` fixture: prisma's generate runs with --env-file's
 * variables and its migrate never does, other build commands are reported, a syncEnvVars extension
 * gets a notice, a throwing extension fails the command, a node project indexes only on its
 * runtime's Node major, and a bun project needs bun, on its image's Bun line.
 */
async function checkBuildExtensions(build: FixtureBuild, scratch: string, workspaceDir: string) {
  const markerDir = path.join(scratch, "markers");
  await mkdir(markerDir);
  const envFile = path.join(scratch, "extensions.env");
  await writeFile(envFile, `MARKER_DIR=${markerDir}\nDATABASE_URL=${FIXTURE_DATABASE_URL}\n`);

  const prisma = await build(
    "prisma",
    ["--config", "trigger.prisma.config.ts", "--env-file", envFile, "--log-level", "log"],
    { ONLY_IN_CLI_ENV: "set" }
  );
  expect(prisma.result.exitCode, outputOf(prisma.result)).toBe(0);
  expect(await readJson(path.join(markerDir, "prisma-generate.json"))).toEqual({
    args: ["generate", "--schema=./prisma/schema.prisma"],
    databaseUrl: FIXTURE_DATABASE_URL,
    sawCliOnlyVariable: false,
    sawBuildEnvVariable: false,
  });
  // The fake prisma records every call it gets: migrate never got one
  expect(await readdir(markerDir)).not.toContain("prisma-migrate.json");

  const summary = await readJson(path.join(prisma.outputDir, "trigger-build.json"));
  expect(summary).toMatchObject({ indexed: true, tasks: 1 });
  const notRun = summary.warnings.filter((warning: string) => warning.includes("not run"));
  expect(notRun).toEqual([
    expect.stringContaining(": node (3 arguments not shown)"),
    expect.stringContaining(": node (2 arguments not shown)"),
  ]);
  expect(JSON.stringify(summary)).not.toContain("fixture-value");
  // The syncEnvVars notice is in the summary and printed
  const syncNotice = summary.warnings.find((warning: string) => warning.includes("syncEnvVars"));
  expect(syncNotice, JSON.stringify(summary.warnings)).toBeDefined();
  expect(prisma.result.stdout).toContain(syncNotice);

  // Both processes that import the task file, skill discovery and the index step, saw only
  // --env-file's variables
  const imports = (await readFile(path.join(markerDir, "imports.jsonl"), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  expect(imports).toEqual([{ sawCliOnlyVariable: false }, { sawCliOnlyVariable: false }]);

  const throws = await build("extension-throws", [
    "--config",
    "trigger.throws.config.ts",
    "--log-level",
    "log",
  ]);
  await expectFailedCheck(
    throws.result,
    ["BrokenExtension", "The extension broke on purpose"],
    throws.outputDir
  );

  // The e2e runs on Node 24 (e2e.yml, .nvmrc), so a node-22 project can't be indexed here
  expect(process.versions.node.split(".")[0], "this check needs a Node other than 22").not.toBe(
    "22"
  );
  const bundleDirsBefore = await stagingDirsIn(getTmpRoot(workspaceDir), "build-");
  const node22 = await build(
    "node-22-runtime",
    ["--config", "trigger.node22.config.ts", "--log-level", "log"],
    // Keeps the dir it bundles in, so a bundle that started shows
    { KEEP_TMP_DIRS: "1" }
  );
  expect(node22.result.exitCode, outputOf(node22.result)).toBe(1);
  await expectFailedCheck(
    node22.result,
    [
      `runtime "node-22" deploys on Node 22, but this CLI is running on Node ${process.versions.node}`,
      "--skip-index",
    ],
    node22.outputDir
  );
  // Refused before bundling: a wrong Node costs no bundle
  expect(outputOf(node22.result)).not.toContain(BUNDLED_MESSAGE);
  expect(await stagingDirsIn(getTmpRoot(workspaceDir), "build-")).toEqual(bundleDirsBefore);
  const node22Skipped = await build("node-22-runtime-skipped", [
    "--config",
    "trigger.node22.config.ts",
    "--skip-index",
    "--log-level",
    "log",
  ]);
  expect(node22Skipped.result.exitCode, outputOf(node22Skipped.result)).toBe(0);
  // What a run that bundled prints, so its absence above means something
  expect(outputOf(node22Skipped.result)).toContain(BUNDLED_MESSAGE);
  expect(await readJson(path.join(node22Skipped.outputDir, "trigger-build.json"))).toMatchObject({
    runtime: "node-22",
    indexed: false,
  });

  // PATH holds only node, and HOME is the scratch dir: no bun anywhere, even where node and bun
  // share a directory
  const nodeOnlyDir = await mkdtemp(path.join(tmpdir(), "trigger-build-node-only-"));
  try {
    const nodeOnPath = path.join(nodeOnlyDir, path.basename(process.execPath));
    // A file symlink on Windows needs a privilege CI runners may not have
    await (process.platform === "win32"
      ? copyFile(process.execPath, nodeOnPath)
      : symlink(process.execPath, nodeOnPath));
    const bun = await build(
      "bun-missing",
      ["--config", "trigger.bun.config.ts", "--log-level", "log"],
      { PATH: nodeOnlyDir }
    );
    await expectFailedCheck(
      bun.result,
      ["This project uses the bun runtime", "--skip-index"],
      bun.outputDir
    );
    // Refused before bundling: a missing bun costs no bundle
    expect(outputOf(bun.result)).not.toContain(BUNDLED_MESSAGE);

    // --skip-index needs no bun: nothing looks for one
    // characterization: it passes on the base
    const bunSkipped = await build(
      "bun-missing-skipped",
      ["--config", "trigger.bun.config.ts", "--skip-index", "--log-level", "log"],
      { PATH: nodeOnlyDir }
    );
    expect(bunSkipped.result.exitCode, outputOf(bunSkipped.result)).toBe(0);
    expect(await readJson(path.join(bunSkipped.outputDir, "trigger-build.json"))).toMatchObject({
      runtime: "bun",
      indexed: false,
    });
  } finally {
    await rm(nodeOnlyDir, { recursive: true, force: true });
  }

  // A fake bun is a shell script, which Windows can't run as bun
  if (process.platform !== "win32") {
    await checkBunLine(build, scratch);
    await checkBunPathUnread(build, scratch);
    await checkBunResolvedInProject(build, scratch, workspaceDir, "from-project");
    // `trigger build <project>` run from outside it: the project's pin decides, not the cwd's
    const outsideProject = path.join(scratch, "cli-cwd-outside-project");
    await mkdir(outsideProject);
    await checkBunResolvedInProject(build, scratch, workspaceDir, "from-outside", {
      cliCwd: outsideProject,
    });
    // A --config below the project root: the config's directory is the project, with its own pin
    await checkBunResolvedInProject(build, scratch, workspaceDir, "nested-config", {
      configDir: NESTED_CONFIG_DIR,
    });
  }
}

// The build-extensions fixture's bun project below its root, with its own trigger.config.ts
const NESTED_CONFIG_DIR = "nested-config";

/**
 * A bun project indexes only with the Bun line its image runs: another line fails before anything
 * is bundled, the image's line with any patch passes the check and reaches the install. The bun
 * is a fake that records every call and answers `--version`, so no real bun is needed.
 */
async function checkBunLine(build: FixtureBuild, scratch: string) {
  const imageLine = bunLineForRuntime("bun");
  expect(imageLine, "the bun runtime's image names no Bun line").toBeDefined();
  const [major, minor] = imageLine!.split(".").map(Number);

  // Not under the run's name: that is its --output, which must be new or empty
  const fakeBunsDir = path.join(scratch, "fake-buns");
  const otherLine = await fakeBun(path.join(fakeBunsDir, "other-line"), `${major}.${minor! + 1}.0`);
  const refused = await build(
    "bun-other-line",
    ["--config", "trigger.bun.config.ts", "--log-level", "log"],
    { BUN_INSTALL: otherLine.dir }
  );
  expect(refused.result.exitCode, outputOf(refused.result)).toBe(1);
  await expectFailedCheck(
    refused.result,
    [
      `runtime "bun" deploys with Bun ${imageLine}, but this machine has Bun ${major}.${minor! + 1}.0. Install Bun ${imageLine}`,
      "--skip-index",
    ],
    refused.outputDir
  );
  // Refused before bundling: skill discovery runs bun in the bundle step, so resolving the binary
  // and the probe are the only calls a wrong line costs
  expect(await otherLine.calls()).toEqual([RESOLVE_EXEC_PATH_CALL, "--version"]);
  expect(outputOf(refused.result)).not.toContain(BUNDLED_MESSAGE);

  const sameLine = await fakeBun(path.join(fakeBunsDir, "same-line"), `${imageLine}.99`);
  const probed = await build(
    "bun-same-line",
    ["--config", "trigger.bun.config.ts", "--log-level", "log"],
    { BUN_INSTALL: sameLine.dir }
  );
  // The fake refuses the install: reaching it is what passing the check looks like
  await expectFailedCheck(
    probed.result,
    ["Couldn't install the bundle's dependencies", "--skip-index"],
    probed.outputDir
  );
  expect(outputOf(probed.result)).not.toContain("deploys with Bun");
  expect(await sameLine.installs()).toEqual(["install --production --no-save"]);
}

/**
 * A version manager's shim on PATH (mise, asdf, proto) picks Bun by directory: the image's line in
 * the project, another line anywhere else, so in the staging dir and `cliCwd` too. An --env-file
 * PATH names a third bun, for the index step's env. Every bun step runs the Bun checked in the
 * project. With `configDir`, the project is that directory of the fixture, built with its
 * trigger.config.ts: the fixture's root is "anywhere else".
 */
async function checkBunResolvedInProject(
  build: FixtureBuild,
  scratch: string,
  workspaceDir: string,
  name: string,
  { cliCwd = workspaceDir, configDir }: { cliCwd?: string; configDir?: string } = {}
) {
  const imageLine = bunLineForRuntime("bun")!;
  const [major, minor] = imageLine.split(".").map(Number);
  const fakeBunsDir = path.join(scratch, `fake-buns-by-directory-${name}`);
  const checked = await fakeBun(path.join(fakeBunsDir, "project"), `${imageLine}.99`, {
    acceptsInstall: true,
  });
  const elsewhere = await fakeBun(path.join(fakeBunsDir, "elsewhere"), `${major}.${minor! + 1}.0`, {
    acceptsInstall: true,
  });
  const fromEnvFile = await fakeBun(path.join(fakeBunsDir, "env-file"), `${imageLine}.0`, {
    acceptsInstall: true,
  });

  const projectDir = await realpath(
    configDir === undefined ? workspaceDir : path.join(workspaceDir, configDir)
  );
  const config =
    configDir === undefined ? "trigger.bun.config.ts" : path.join(configDir, "trigger.config.ts");
  const shimDir = path.join(fakeBunsDir, "shim");
  await mkdir(shimDir);
  await writeFile(
    path.join(shimDir, "bun"),
    [
      "#!/bin/sh",
      'case "$(pwd -P)" in',
      `  '${projectDir}'|'${projectDir}'/*) exec '${checked.bin}' "$@" ;;`,
      `  *) exec '${elsewhere.bin}' "$@" ;;`,
      "esac",
    ].join("\n") + "\n",
    { mode: 0o755 }
  );
  const envFile = path.join(fakeBunsDir, "bun-path.env");
  await writeFile(envFile, `PATH=${path.dirname(fromEnvFile.bin)}\n`);

  const run = await build(
    `bun-by-directory-${name}`,
    ["--config", config, "--env-file", envFile, "--log-level", "log"],
    { PATH: `${shimDir}${path.delimiter}${process.env.PATH ?? ""}` },
    { cwd: cliCwd }
  );
  // The checked fake installs, then refuses to run the index worker: reaching it is the point
  expect(run.result.exitCode, outputOf(run.result)).toBe(1);
  expect(await elsewhere.calls()).toEqual([]);
  expect(await fromEnvFile.calls()).toEqual([]);

  const calls = await checked.callsWithCwd();
  const inProject = calls.filter((call) => call.cwd === projectDir).map((call) => call.args);
  // Resolved and probed in the project, then skill discovery runs its worker there
  expect(inProject.slice(0, 2)).toEqual([RESOLVE_EXEC_PATH_CALL, "--version"]);
  expect(inProject.slice(2)).toEqual([expect.stringMatching(/\.m?js$/)]);
  const inStaging = calls.filter((call) => path.basename(call.cwd).startsWith(STAGING_DIR_PREFIX));
  // The install, then the index worker
  expect(inStaging.map((call) => call.args)).toEqual([
    "install --production --no-save",
    expect.stringMatching(/\.m?js$/),
  ]);
  expect(calls).toHaveLength(inProject.length + inStaging.length);
}

/**
 * A bun whose answer to the path lookup is no path between the markers, around a value a
 * bunfig.toml preload or an auto-loaded .env could print: the build fails before bundling, and
 * its debug log says how the lookup ended without what it printed.
 */
async function checkBunPathUnread(build: FixtureBuild, scratch: string) {
  const imageLine = bunLineForRuntime("bun")!;
  const bunDir = path.join(scratch, "fake-buns-no-path");
  const bin = path.join(bunDir, "bin", "bun");
  await mkdir(path.dirname(bin), { recursive: true });
  await writeFile(
    bin,
    [
      "#!/bin/sh",
      `if [ "$1" = "--version" ]; then echo ${imageLine}.99; exit 0; fi`,
      `echo 'preload: ${FAKE_CI_SECRET}'`,
      `printf %s '${bin}'`,
    ].join("\n") + "\n",
    { mode: 0o755 }
  );

  // At the debug level runBuildCommand sets, so the lookup's log line is in the output
  const run = await build("bun-path-unread", ["--config", "trigger.bun.config.ts"], {
    BUN_INSTALL: bunDir,
  });
  await expectFailedCheck(
    run.result,
    [
      "This project uses the bun runtime, but bun didn't report its own path; check this machine's bun or pass --skip-index.",
      `Couldn't read the path of the Bun ${bin} runs: it exited with code 0`,
    ],
    run.outputDir
  );
  expect(outputOf(run.result)).not.toContain(FAKE_CI_SECRET);
  expect(outputOf(run.result)).not.toContain(BUNDLED_MESSAGE);
}

// What trigger build runs to find the binary a bun command resolves to
const RESOLVE_EXEC_PATH_CALL =
  '-e process.stdout.write("\\n<<TRIGGER_BUN_EXEC_PATH>>" + process.execPath + "<</TRIGGER_BUN_EXEC_PATH>>\\n")';

// A bun install dir whose bin/bun records every call and the directory it ran in, prints
// `version` for `--version`, runs `-e`'s script on node as if it were itself, as a real bun
// reports its execPath, and refuses anything else (but an install, with `acceptsInstall`)
async function fakeBun(dir: string, version: string, { acceptsInstall = false } = {}) {
  const callsFile = path.join(dir, "calls.log");
  const bin = path.join(dir, "bin", "bun");
  await mkdir(path.join(dir, "bin"), { recursive: true });
  await writeFile(
    bin,
    [
      "#!/bin/sh",
      `printf '%s\\t%s\\n' "$(pwd -P)" "$*" >> '${callsFile}'`,
      `if [ "$1" = "--version" ]; then echo ${version}; exit 0; fi`,
      `if [ "$1" = "-e" ]; then node -e "process.execPath = '${bin}'; $2"; exit 0; fi`,
      ...(acceptsInstall ? ['if [ "$1" = "install" ]; then exit 0; fi'] : []),
      `echo "fake bun refuses: $*" >&2`,
      "exit 1",
    ].join("\n") + "\n",
    { mode: 0o755 }
  );

  const callsWithCwd = async () =>
    existsSync(callsFile)
      ? (await readFile(callsFile, "utf8"))
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => {
            const [cwd, ...args] = line.split("\t");
            return { cwd: cwd!, args: args.join("\t") };
          })
      : [];
  const calls = async () => (await callsWithCwd()).map((call) => call.args);

  return {
    dir,
    bin,
    calls,
    callsWithCwd,
    // Skill discovery, in the bundle step deploy shares, runs bun too: only the install is the
    // index step's
    installs: async () => (await calls()).filter((call) => call.startsWith("install ")),
  };
}

// The staging dirs in dir, sorted: the index step's by default, or build's own `build-*` ones
// under .trigger/tmp, where it bundles before copying. None when dir doesn't exist.
async function stagingDirsIn(dir: string, prefix = STAGING_DIR_PREFIX): Promise<string[]> {
  const entries = existsSync(dir) ? await readdir(dir) : [];
  return entries.filter((entry) => entry.startsWith(prefix)).sort();
}

// Stands in for npm on PATH: records the names of the variables the install was given, then
// fails it. Every install script inherits npm's environment, so these are what they would see.
async function writeNpmEnvProbe(dir: string) {
  await mkdir(dir);
  const seenFile = path.join(dir, "seen-env.txt");
  await writeFile(path.join(dir, "npm"), `#!/bin/sh\nenv | cut -d= -f1 > "${seenFile}"\nexit 1\n`, {
    mode: 0o755,
  });
  // On Windows the CLI runs npm through cmd.exe, which picks the .cmd
  await writeFile(
    path.join(dir, "npm.cmd"),
    `@echo off\r\n(for /f "delims==" %%a in ('set') do @echo %%a) > "${seenFile}"\r\nexit /b 1\r\n`
  );

  return {
    dir,
    seenNames: async () => (await readFile(seenFile, "utf8")).split(/\r?\n/).filter(Boolean),
  };
}

/**
 * Interrupts a build once it has staged the bundle and checks the staging directory is gone.
 * POSIX only: Windows has no signal a process can handle, a kill there ends it outright.
 */
async function checkInterruptRemovesStaging(workspaceDir: string, scratch: string, apiUrl: string) {
  // Its own temp directory, so only this run's staging directory is watched
  const tmpDir = path.join(scratch, "interrupt-tmp");
  await mkdir(tmpDir);
  const outputDir = path.join(scratch, "interrupted");
  const build = execa(
    "node",
    [
      "--import",
      TSX_LOADER_URL,
      CLI_SOURCE_ENTRY,
      "build",
      workspaceDir,
      "--output",
      outputDir,
      "--log-level",
      "log",
    ],
    {
      cwd: workspaceDir,
      env: isolatedEnv(scratch, { TRIGGER_API_URL: apiUrl, ...tempDirEnv(tmpDir) }),
      extendEnv: false,
      reject: false,
      timeout: COMMAND_TIMEOUT_MS,
    }
  );
  let exited = false;
  const result = build.then((finished) => {
    exited = true;
    return finished;
  });

  const deadline = Date.now() + COMMAND_TIMEOUT_MS;
  while (!exited && (await stagingDirsIn(tmpDir)).length === 0 && Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
  }
  // Still running with its staging directory in place, so the signal lands mid-build
  expect(exited).toBe(false);
  expect(await stagingDirsIn(tmpDir)).toHaveLength(1);

  build.kill("SIGINT");
  await result;

  expect(await stagingDirsIn(tmpDir)).toEqual([]);
  expect(existsSync(path.join(outputDir, "trigger-build.json"))).toBe(false);
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}
