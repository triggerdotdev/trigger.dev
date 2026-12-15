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
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import * as path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createGunzip, createZstdDecompress } from "node:zlib";
import * as tar from "tar";
import { expect } from "vitest";
import { bunLineForRuntime } from "../src/buildCommand/bunLineForRuntime.js";
import { loadConfig } from "../src/config.js";
import { bundleForDeploy } from "../src/deploy/bundleForDeploy.js";
import { prepareDeploymentError } from "@trigger.dev/core/v3/errors";
import { INDEX_ERROR_MARKER, indexErrorFromLog } from "../src/buildCommand/indexErrorLine.js";
import { bundleImageIndexController, IMAGE_INDEX_SCRIPT } from "../src/buildCommand/localImage.js";
import { xdgAppPaths } from "../src/imports/xdg-app-paths.js";
import { getTmpDir, getTmpRoot } from "../src/utilities/tempDirectories.js";
import { VERSION } from "../src/version.js";
import type { BuildImageCheck, BuildIndexingCheck } from "./fixtures.js";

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
  projectPath = workspaceDir,
  timeoutMs = COMMAND_TIMEOUT_MS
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
      timeout: timeoutMs,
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
    // As before --image existed: only an --image build has an image to report
    expect(summary).not.toHaveProperty("image");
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
        await checkInterruptRemovesImageWorkDir(workspaceDir, scratch, apiUrl);
      }

      await checkImageIndexFailure(workspaceDir, scratch, apiUrl);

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

  // With --image the image indexes on its own Bun, so this machine's isn't checked: the build gets
  // past bundling to docker. Skill discovery runs the runtime's default bun, as deploy's does,
  // never one the check resolved.
  const otherLineImage = await fakeBun(
    path.join(fakeBunsDir, "other-line-image"),
    `${major}.${minor! + 1}.0`
  );
  const refusingDocker = await writeRefusingDocker(path.join(scratch, "refusing-docker"));
  const imaged = await build(
    "bun-other-line-image",
    ["--config", "trigger.bun.config.ts", "--image", "--log-level", "log"],
    {
      BUN_INSTALL: otherLineImage.dir,
      PATH: `${refusingDocker.dir}${path.delimiter}${process.env.PATH ?? ""}`,
    }
  );
  // The image step is the one that fails, on the stand-in docker
  await expectFailedCheck(imaged.result, [BUNDLED_MESSAGE], imaged.outputDir);
  expect(outputOf(imaged.result)).not.toContain("deploys with Bun");
  expect(await refusingDocker.calls(), outputOf(imaged.result)).not.toEqual([]);
  const imageBunCalls = await otherLineImage.calls();
  expect(imageBunCalls).not.toContain(RESOLVE_EXEC_PATH_CALL);
  expect(imageBunCalls).not.toContain("--version");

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

type InterruptedBuild = {
  name: string;
  args: string[];
  env: Record<string, string>;
  // The temp directory the run creates, which the signal must not leave behind
  tempDirPrefix: string;
  // Whether the run has reached the step the signal is meant to land in
  isMidBuild: (tmpDir: string) => Promise<boolean>;
};

/**
 * Interrupts a build mid-way and checks the temp directory it was using is gone.
 * POSIX only: Windows has no signal a process can handle, a kill there ends it outright.
 */
async function checkInterruptRemovesTempDir(
  workspaceDir: string,
  scratch: string,
  { name, args, env, tempDirPrefix, isMidBuild }: InterruptedBuild
) {
  // Its own temp directory, so only this run's directories are watched
  const tmpDir = path.join(scratch, `${name}-tmp`);
  await mkdir(tmpDir);
  const outputDir = path.join(scratch, name);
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
      ...args,
    ],
    {
      cwd: workspaceDir,
      env: isolatedEnv(scratch, { ...env, ...tempDirEnv(tmpDir) }),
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
  while (!exited && !(await isMidBuild(tmpDir)) && Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
  }
  // Still running with its temp directory in place, so the signal lands mid-build
  expect(exited, name).toBe(false);
  expect(await stagingDirsIn(tmpDir, tempDirPrefix)).toHaveLength(1);

  build.kill("SIGINT");
  const interrupted = await result;

  expect(await stagingDirsIn(tmpDir, tempDirPrefix), outputOf(interrupted)).toEqual([]);
  expect(existsSync(path.join(outputDir, "trigger-build.json"))).toBe(false);
}

async function checkInterruptRemovesStaging(workspaceDir: string, scratch: string, apiUrl: string) {
  await checkInterruptRemovesTempDir(workspaceDir, scratch, {
    name: "interrupted",
    args: [],
    env: { TRIGGER_API_URL: apiUrl },
    tempDirPrefix: STAGING_DIR_PREFIX,
    isMidBuild: async (tmpDir) => (await stagingDirsIn(tmpDir)).length > 0,
  });
}

// buildLocalImage's work dir, which holds the --env-file values the image's index step reads
const IMAGE_WORK_DIR_PREFIX = "trigger-build-image-";

// How long a killed child may take to be gone once the CLI has exited
const CHILD_EXIT_DEADLINE_MS = 5_000;

/**
 * Interrupts `build --image` while docker builds the image, then while it creates the container
 * the index is read from: the work dir, with the --env-file values in it, must go too, and so must
 * the docker call, which would go on reading the bundle and loading an image nobody asked for
 * anymore, and the container a create in flight may still make. A stand-in docker, so no Docker is
 * needed.
 */
async function checkInterruptRemovesImageWorkDir(
  workspaceDir: string,
  scratch: string,
  apiUrl: string
) {
  for (const hangAt of ["buildx build", "create"] as const) {
    const name = `image-interrupted-${hangAt.replace(" ", "-")}`;
    const fakeDocker = await writeFakeDocker(path.join(scratch, `fake-docker-${name}`), hangAt);
    let hungPid: number | undefined;
    try {
      await checkInterruptRemovesTempDir(workspaceDir, scratch, {
        name,
        args: ["--image", "--tag", "trigger-build-test-interrupted:e2e"],
        env: {
          TRIGGER_API_URL: apiUrl,
          PATH: `${fakeDocker.dir}${path.delimiter}${process.env.PATH ?? ""}`,
        },
        tempDirPrefix: IMAGE_WORK_DIR_PREFIX,
        isMidBuild: async () => existsSync(fakeDocker.hangStarted),
      });

      hungPid = Number(await readFile(fakeDocker.hangStarted, "utf8"));
      const deadline = Date.now() + CHILD_EXIT_DEADLINE_MS;
      while (isRunning(hungPid) && Date.now() < deadline) {
        await sleep(POLL_INTERVAL_MS);
      }
      expect(isRunning(hungPid), `docker ${hangAt} outlived the interrupted CLI`).toBe(false);

      if (hangAt === "create") {
        const calls = (await readFile(fakeDocker.calls, "utf8")).trim().split("\n");
        const container = /^create --name (\S+) /.exec(
          calls.find((call) => call.startsWith("create ")) ?? ""
        )?.[1];
        expect(container, calls.join("\n")).toBeDefined();
        expect(calls).toContain(`rm -f ${container}`);
      }
    } finally {
      if (hungPid !== undefined && isRunning(hungPid)) {
        process.kill(hungPid, "SIGKILL");
      }
    }
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

// Stands in for docker on PATH and records each call's arguments: every call succeeds, a build
// writes an image digest to its --metadata-file, image inspect finds the digest it is given, and
// the `hangAt` call writes its pid to mark that it started, then runs for 90 s unless it is killed
async function writeFakeDocker(dir: string, hangAt: "buildx build" | "create") {
  await mkdir(dir);
  const hangStarted = path.join(dir, "hang-started");
  const calls = path.join(dir, "calls");
  const metadata = JSON.stringify({ "containerimage.config.digest": `sha256:${"0f".repeat(32)}` });
  await writeFile(
    path.join(dir, "docker"),
    [
      "#!/bin/sh",
      `echo "$*" >> "${calls}"`,
      'case "$1 $2" in',
      `  "${hangAt}"*)`,
      `    echo "$$" > "${hangStarted}.tmp" && mv "${hangStarted}.tmp" "${hangStarted}"`,
      "    i=0",
      '    while [ "$i" -lt 900 ]; do sleep 0.1; i=$((i + 1)); done ;;',
      '  "buildx build")',
      "    previous=",
      '    for arg in "$@"; do',
      `      [ "$previous" = --metadata-file ] && printf %s '${metadata}' > "$arg"`,
      '      previous="$arg"',
      "    done ;;",
      '  "image inspect") echo "$5" ;;',
      "esac",
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 }
  );

  return { dir, hangStarted, calls };
}

// Stands in for docker on PATH: records each call's arguments and fails it
async function writeRefusingDocker(dir: string) {
  await mkdir(dir);
  const callsFile = path.join(dir, "calls");
  await writeFile(
    path.join(dir, "docker"),
    `#!/bin/sh\necho "$*" >> "${callsFile}"\necho "fake docker refuses: $*" >&2\nexit 1\n`,
    { mode: 0o755 }
  );

  return {
    dir,
    calls: async () =>
      existsSync(callsFile) ? (await readFile(callsFile, "utf8")).split("\n").filter(Boolean) : [],
  };
}

// A cold build pulls the base images, installs from the registry and, on an arm machine, runs
// under emulation
export const IMAGE_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
const DOCKER_PROBE_TIMEOUT_MS = 20_000;

// Docker that builds linux images with buildx: not on Windows runners, nor where docker isn't
// installed or its daemon isn't running
async function dockerCanBuildImages(): Promise<boolean> {
  if (process.platform === "win32") {
    return false;
  }

  const probes = await Promise.all(
    [["buildx", "version"], ["info"]].map((args) =>
      execa("docker", args, { reject: false, timeout: DOCKER_PROBE_TIMEOUT_MS })
    )
  );
  return probes.every((probe) => probe.exitCode === 0);
}

async function docker(args: string[]) {
  return await execa("docker", args, { reject: false, timeout: DOCKER_PROBE_TIMEOUT_MS });
}

// A tag and a builder no other run uses, removed by the check that made them
function testImageNames() {
  const suffix = randomUUID().slice(0, 8);
  return { tag: `trigger-build-test-${suffix}:e2e`, builder: `trigger-build-test-${suffix}` };
}

async function removeTestImage({ tag, builder }: { tag: string; builder: string }) {
  await docker(["image", "rm", "--force", tag]);
  await docker(["buildx", "rm", "--force", builder]);
}

// The real Docker config, so the client finds its plugins and daemon; the HOME stays fresh
function dockerConfigEnv() {
  return { DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? path.join(homedir(), ".docker") };
}

/**
 * The image's index step failing on a task file that throws at import. Without Docker: the step's
 * script on the bundle the local index step staged and installed, as the image runs it after its
 * install. With Docker: `build --image` fails, names the file, and leaves no summary.
 */
async function checkImageIndexFailure(workspaceDir: string, scratch: string, apiUrl: string) {
  // Its own temp directory: a debug run keeps its staging directory, which `build` checks for
  const keptDir = path.join(scratch, "image-index-tmp");
  await mkdir(keptDir);
  const kept = await runBuildCommand(
    workspaceDir,
    ["--output", path.join(scratch, "image-index-staged"), "--log-level", "debug"],
    isolatedEnv(scratch, { TRIGGER_API_URL: apiUrl, ...tempDirEnv(keptDir) })
  );
  expect(kept.exitCode, outputOf(kept)).not.toBe(0);
  const stagingDir = keptStagingDir(kept.stdout);

  const indexScript = path.join(stagingDir, IMAGE_INDEX_SCRIPT);
  await bundleImageIndexController(indexScript);
  // The build secret's file: the --env-file values, none here
  const envFile = path.join(scratch, "image-index-env.json");
  await writeFile(envFile, "{}");
  const indexed = await execa("node", [indexScript, envFile], {
    cwd: stagingDir,
    env: { PATH: process.env.PATH ?? "" },
    extendEnv: false,
    reject: false,
    timeout: COMMAND_TIMEOUT_MS,
  });
  expect(indexed.exitCode, outputOf(indexed)).toBe(1);
  expect(outputOf(indexed)).toContain("src/trigger/throwsAtImport.ts");
  // The line the CLI prints the error from, as buildx prefixes it in the step's log
  const indexError = indexErrorFromLog(
    outputOf(indexed)
      .split("\n")
      .map((line) => `#25 6.478 ${line}`),
    "25"
  );
  expect(indexError && prepareDeploymentError(indexError)?.stack, outputOf(indexed)).toBe(
    "x This task file throws when it is imported in src/trigger/throwsAtImport.ts"
  );
  expect(existsSync(path.join(stagingDir, "index.json"))).toBe(false);
  await rm(keptDir, { recursive: true, force: true });

  if (!(await dockerCanBuildImages())) {
    console.warn("Skipping the build --image index failure check: docker can't build images here");
    return;
  }

  const image = testImageNames();
  try {
    const outputDir = path.join(scratch, "image-index-fails");
    const result = await runBuildCommand(
      workspaceDir,
      ["--image", "--tag", image.tag, "--builder", image.builder, "--output", outputDir],
      isolatedEnv(scratch, { TRIGGER_API_URL: apiUrl, ...dockerConfigEnv() }),
      workspaceDir,
      IMAGE_COMMAND_TIMEOUT_MS
    );
    // As deploy prints it: the file named on its own line, not inside the index step's JSON
    await expectFailedCheck(
      result,
      ["x This task file throws when it is imported in src/trigger/throwsAtImport.ts"],
      outputDir
    );
    // Docker worked: the hint for a missing Docker would send the user the wrong way
    expect(outputOf(result)).not.toContain("needs Docker");
    // What the CLI printed after the error's header: --log-level debug streams the whole build log
    // before it, which has the index step's own "Failed to index the bundle: <header>" line too
    const printed = outputOf(result).split("There was an error importing task files").at(-1)!;
    for (const fromTheLog of [INDEX_ERROR_MARKER, '"name"', "Containerfile"]) {
      expect(printed).not.toContain(fromTheLog);
    }
    const logPath = /Full build logs have been saved to (\S+)/.exec(outputOf(result))?.[1];
    expect(logPath, outputOf(result)).toBeDefined();
    try {
      expect(await readFile(logPath!, "utf8")).toContain(INDEX_ERROR_MARKER);
    } finally {
      await rm(path.dirname(logPath!), { recursive: true, force: true });
    }
  } finally {
    await removeTestImage(image);
  }
}

/**
 * `build --image` offline: the image builds with no request to the API, the step that needs the
 * --env-file's sentinel value gets it (the index step for a task file that throws at import
 * without it, prisma generate as secret env), the image's index.json lists the task, and neither a
 * credential nor the sentinel reaches the image. Skipped without Docker.
 */
export async function checkBuildImage(
  workspaceDir: string,
  { envVar, taskId, config, warnings = [] }: BuildImageCheck
) {
  if (!(await dockerCanBuildImages())) {
    console.warn("Skipping the build --image check: docker can't build images here");
    return;
  }

  const { tag, builder } = testImageNames();
  const sentinel = `sentinel-${randomUUID()}`;
  let api: Awaited<ReturnType<typeof startRecordingApi>> | undefined;
  let scratchDir: string | undefined;

  try {
    api = await startRecordingApi();
    scratchDir = await mkdtemp(path.join(tmpdir(), "trigger-build-image-e2e-"));
    const outputDir = path.join(scratchDir, "output");
    const envFile = path.join(scratchDir, "image.env");
    await writeFile(envFile, `${envVar}=${sentinel}\n`);

    const result = await runBuildCommand(
      workspaceDir,
      [
        ...(config ? ["--config", config] : []),
        "--image",
        "--tag",
        tag,
        "--builder",
        builder,
        "--env-file",
        envFile,
        "--output",
        outputDir,
      ],
      isolatedEnv(scratchDir, { TRIGGER_API_URL: api.url, ...dockerConfigEnv() }),
      workspaceDir,
      IMAGE_COMMAND_TIMEOUT_MS
    );

    expect(result.exitCode, outputOf(result)).toBe(0);
    expect(api.requests).toEqual([]);
    expectNoCredentialsIn(outputOf(result));
    expect(outputOf(result)).not.toContain(sentinel);

    const summary = await readJson(path.join(outputDir, "trigger-build.json"));
    expect(summary).toMatchObject({
      indexed: true,
      image: { tag, id: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) },
    });
    expect(summary.tasks).toBeGreaterThan(0);
    expect(summary.warnings).toEqual(expect.arrayContaining(warnings));
    // The id Docker gives the image the build's metadata names is the one it gives the loaded image
    const loadedId = await docker(["image", "inspect", "--format", "{{.Id}}", tag]);
    expect(loadedId.exitCode, loadedId.stderr).toBe(0);
    expect(summary.image.id).toBe(loadedId.stdout.trim());

    const index = await docker([
      "run",
      "--rm",
      "--platform",
      "linux/amd64",
      "--entrypoint",
      "cat",
      tag,
      "/app/index.json",
    ]);
    expect(index.exitCode, index.stderr).toBe(0);
    const taskIds = JSON.parse(index.stdout).tasks.map((task: { id: string }) => task.id);
    expect(taskIds).toContain(taskId);
    expect(taskIds).toHaveLength(summary.tasks);

    // Neither the job's credentials, the API URL nor the --env-file's value in the image's env or
    // its layers' history
    const image = await docker(["image", "inspect", tag]);
    const history = await docker(["history", "--no-trunc", tag]);
    expect(image.exitCode, image.stderr).toBe(0);
    expect(history.exitCode, history.stderr).toBe(0);
    for (const recorded of [image.stdout, history.stdout]) {
      expectNoCredentialsIn(recorded);
      expect(recorded).not.toContain(api.url);
      expect(recorded).not.toContain(sentinel);
    }

    // Nor in any file of any layer: what the steps given it (the index, prisma generate) wrote.
    // In the scratch dir, so the clean-up below removes it.
    const savedImage = path.join(scratchDir, "image.tar");
    const saved = await execa("docker", ["save", "--output", savedImage, tag], {
      reject: false,
      timeout: IMAGE_COMMAND_TIMEOUT_MS,
    });
    expect(saved.exitCode, saved.stderr).toBe(0);
    const entries = await savedImageEntriesHolding(savedImage, sentinel);
    expect(entries.layers).toBeGreaterThan(0);
    expect(entries.unrecognized).toEqual([]);
    expect(entries.holding).toEqual([]);
  } finally {
    await removeTestImage({ tag, builder });
    await api?.close();
    if (scratchDir) {
      await rm(scratchDir, { recursive: true, force: true });
    }
  }
}

/**
 * The entries of a `docker save` tar whose bytes hold `needle`, each layer unpacked first. A layer
 * is a tar stored as is, or gzip- or zstd-compressed, depending on the Docker that saved it; a tar
 * keeps its files' bytes as they are, so scanning the unpacked layer scans every file in it.
 */
async function savedImageEntriesHolding(tarFile: string, needle: string) {
  const results: { path: string; kind: EntryKind; held: boolean }[] = [];
  await tar.t({
    file: tarFile,
    // tar awaits this before it reads the next entry, which ends the body of this one: the scan
    // has to finish here
    onReadEntry: async (entry) => {
      const scan = await bytesHold(entry.body, Buffer.from(needle));
      results.push({ path: entry.path, ...scan });
    },
  });

  return {
    // Layers the scan could read inside: a layer in a format it doesn't know would be scanned as
    // raw bytes and pass without being looked into, so it is listed as unrecognized instead
    layers: results.filter((r) => r.kind === "layer").length,
    unrecognized: results.filter((r) => r.kind === "unrecognized").map((r) => r.path),
    holding: results.filter((r) => r.held).map((r) => r.path),
  };
}

type EntryKind = "layer" | "json" | "empty" | "unrecognized";

async function bytesHold(
  entry: AsyncIterable<Uint8Array>,
  needle: Buffer
): Promise<{ kind: EntryKind; held: boolean }> {
  const chunks = entry[Symbol.asyncIterator]();
  const first = await chunks.next();
  if (first.done) {
    return { kind: "empty", held: false };
  }

  const head = Buffer.from(first.value.buffer, first.value.byteOffset, first.value.byteLength);
  const kind = entryKind(head);
  let held = false;
  let tail = Buffer.alloc(0);
  await pipeline(
    Readable.from(
      (async function* () {
        yield head;
        yield* { [Symbol.asyncIterator]: () => chunks };
      })()
    ),
    decompressorFor(kind),
    async function (decoded: AsyncIterable<Buffer>) {
      for await (const chunk of decoded) {
        // With the end of the previous chunk, for a needle split across two
        const joined = Buffer.concat([tail, chunk]);
        held ||= joined.includes(needle);
        tail = joined.subarray(Math.max(0, joined.length - needle.length + 1));
      }
    }
  );

  return { kind: kind === "gzip" || kind === "zstd" || kind === "tar" ? "layer" : kind, held };
}

function entryKind(head: Buffer): "gzip" | "zstd" | "tar" | "json" | "unrecognized" {
  if (head[0] === 0x1f && head[1] === 0x8b) {
    return "gzip";
  }
  if (head.length >= 4 && head.readUInt32LE(0) === 0xfd2fb528) {
    return "zstd";
  }
  // A layer stored as is: a tar, whose first header carries "ustar" at offset 257
  if (head.length >= 262 && head.toString("latin1", 257, 262) === "ustar") {
    return "tar";
  }
  // A layer with no files (a WORKDIR on an existing directory, say): only tar's end-of-archive
  // blocks, all zeros
  if (head.length >= 512 && head.subarray(0, 512).every((byte) => byte === 0)) {
    return "tar";
  }
  // Docker 24 and older save a VERSION file ("1.0") beside each layer
  if (/^\d+(\.\d+)*\s*$/.test(head.toString("utf8", 0, 16))) {
    return "json";
  }
  // The manifest, the image config, the index and the layout files
  if (/^\s*[[{]/.test(head.toString("utf8", 0, 64))) {
    return "json";
  }
  return "unrecognized";
}

function decompressorFor(kind: ReturnType<typeof entryKind>) {
  if (kind === "gzip") {
    return createGunzip();
  }
  if (kind === "zstd") {
    return createZstdDecompress();
  }
  return new PassThrough();
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}
