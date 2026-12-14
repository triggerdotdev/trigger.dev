import { execa } from "execa";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";
import { loadConfig } from "../src/config.js";
import { bundleForDeploy } from "../src/deploy/bundleForDeploy.js";
import { xdgAppPaths } from "../src/imports/xdg-app-paths.js";
import { getTmpDir, getTmpRoot } from "../src/utilities/tempDirectories.js";
import { VERSION } from "../src/version.js";

// The CLI runs from source, never dist: CI doesn't build the CLI before the e2e, and a stale
// local dist would test old code.
const CLI_SOURCE_ENTRY = path.resolve(import.meta.dirname, "../src/index.ts");
// Resolved here because the child runs in the fixture, which has no tsx of its own. A file URL,
// since --import reads a Windows path's drive letter as a URL scheme.
const TSX_LOADER_URL = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const COMMAND_TIMEOUT_MS = 90_000;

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

// Built from an allowlist, never `...process.env`, so a token on the machine
// running the suite can't reach the command under test.
function isolatedEnv(home: string, extra: Record<string, string>) {
  return {
    PATH: process.env.PATH ?? "",
    TMPDIR: tmpdir(),
    HOME: home,
    XDG_CONFIG_HOME: home,
    TRIGGER_ACCESS_TOKEN: FAKE_ACCESS_TOKEN,
    TRIGGER_SECRET_KEY: FAKE_SECRET_KEY,
    ...extra,
  };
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
      indexed: false,
    });
    expect(buildManifest.config.project).toBe("<fixture project>");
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
    const stagingDirsBefore = await buildStagingDirs(workspaceDir);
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
    expect(await buildStagingDirs(workspaceDir)).toEqual(stagingDirsBefore);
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

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

// The build-* staging dirs under .trigger/tmp, where build bundles before copying
async function buildStagingDirs(workspaceDir: string): Promise<string[]> {
  const tmpRoot = getTmpRoot(workspaceDir);
  const entries = existsSync(tmpRoot) ? await readdir(tmpRoot) : [];
  return entries.filter((entry) => entry.startsWith("build-")).sort();
}
