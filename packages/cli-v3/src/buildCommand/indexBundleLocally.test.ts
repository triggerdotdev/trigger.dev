import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkedRuntimeExecPath,
  bunLineMismatch,
  indexFailure,
  installBundleDependencies,
  installEnvironment,
  installStagedBundle,
  nodeMajorMismatch,
  selectBuildCommands,
  StagedCommandError,
  stageBundle,
} from "./indexBundleLocally.js";
import { INDEX_WORKER_TIMEOUT_MESSAGE } from "../indexing/indexWorkerManifest.js";

// Joined at runtime so the values never read as real credentials
const FAKE_SECRET = ["fake", "value", "for", "test"].join("-");

describe("installEnvironment", () => {
  // Catches: a CI job's tokens reaching the install scripts of the bundle's dependencies
  it("passes only what a package manager needs, plus the image's settings", () => {
    const env = {
      PATH: "/usr/bin",
      HOME: "/home/ci",
      TMPDIR: "/tmp/ci",
      npm_config_registry: "http://registry.local",
      NPM_CONFIG_CACHE: "/cache",
      Npm_Config_Strict_Ssl: "false",
      BUN_CONFIG_REGISTRY: "http://registry.local",
      HTTP_PROXY: "http://proxy:1",
      https_proxy: "http://proxy:2",
      NO_PROXY: "localhost",
      no_proxy: "127.0.0.1",
      NODE_EXTRA_CA_CERTS: "/ca.pem",
      SSL_CERT_FILE: "/cert.pem",
      SSL_CERT_DIR: "/certs",
      NODE_ENV: "development",
      GITHUB_TOKEN: FAKE_SECRET,
      AWS_SECRET_ACCESS_KEY: FAKE_SECRET,
      NPM_TOKEN: FAKE_SECRET,
      TRIGGER_SECRET_KEY: FAKE_SECRET,
      SystemRoot: "C:\\Windows",
      UNSET: undefined,
    };

    expect(installEnvironment(env, "linux")).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/ci",
      TMPDIR: "/tmp/ci",
      npm_config_registry: "http://registry.local",
      NPM_CONFIG_CACHE: "/cache",
      Npm_Config_Strict_Ssl: "false",
      BUN_CONFIG_REGISTRY: "http://registry.local",
      HTTP_PROXY: "http://proxy:1",
      https_proxy: "http://proxy:2",
      NO_PROXY: "localhost",
      no_proxy: "127.0.0.1",
      NODE_EXTRA_CA_CERTS: "/ca.pem",
      SSL_CERT_FILE: "/cert.pem",
      SSL_CERT_DIR: "/certs",
      NODE_ENV: "production",
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
    });
  });

  // Windows names are case-insensitive (PATH is often "Path") and the shell needs its system variables
  it("matches names in any case on Windows and keeps the Windows system variables", () => {
    const env = {
      Path: "C:\\bin",
      SystemRoot: "C:\\Windows",
      APPDATA: "C:\\Users\\ci\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\ci\\AppData\\Local",
      USERPROFILE: "C:\\Users\\ci",
      ComSpec: "C:\\Windows\\system32\\cmd.exe",
      TEMP: "C:\\Users\\ci\\AppData\\Local\\Temp",
      TMP: "C:\\Users\\ci\\AppData\\Local\\Temp",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      GITHUB_TOKEN: FAKE_SECRET,
    };

    expect(installEnvironment(env, "win32")).toEqual({
      Path: "C:\\bin",
      SystemRoot: "C:\\Windows",
      APPDATA: "C:\\Users\\ci\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\ci\\AppData\\Local",
      USERPROFILE: "C:\\Users\\ci",
      ComSpec: "C:\\Windows\\system32\\cmd.exe",
      TEMP: "C:\\Users\\ci\\AppData\\Local\\Temp",
      TMP: "C:\\Users\\ci\\AppData\\Local\\Temp",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      NODE_ENV: "production",
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
    });
  });
});

describe("nodeMajorMismatch", () => {
  // Catches: indexing on a Node the image doesn't run, which passes or fails imports the deploy
  // wouldn't (a node: builtin, a syntax or an engines range that differs between majors)
  // One matching row per major catches a broken version parse. No bare "node": loadConfig
  // resolves it before trigger build sees it.
  it.each([
    ["node-22", "22.12.0", false, undefined],
    ["node-24", "24.11.0", false, undefined],
    ["node-26", "26.1.0", true, undefined],
    [
      "node-22",
      "24.11.0",
      false,
      'runtime "node-22" deploys on Node 22, but this CLI is running on Node 24.11.0. Run trigger build on Node 22 (in GitHub Actions: actions/setup-node with node-version: 22), or pass --skip-index to bundle without indexing.',
    ],
    // A config without a runtime: the message says where node-24 came from
    [
      "node-24",
      "22.12.0",
      true,
      'runtime "node-24" (the default) deploys on Node 24, but this CLI is running on Node 22.12.0. Run trigger build on Node 24 (in GitHub Actions: actions/setup-node with node-version: 24), or pass --skip-index to bundle without indexing.',
    ],
    // bun runtimes are checked by checkedRuntimeExecPath's probe instead
    ["bun", "20.0.0", false, undefined],
    ["bun-1.4", "22.12.0", false, undefined],
  ] as const)(
    "%s on Node %s (default runtime: %s)",
    (runtime, nodeVersion, isDefaultRuntime, expected) => {
      expect(nodeMajorMismatch(runtime, nodeVersion, { isDefaultRuntime })).toEqual(expected);
    }
  );
});

describe("bunLineMismatch", () => {
  // Catches: indexing with a Bun line the image doesn't run, which installs and imports differently
  // from the deploy. Only major.minor counts: the image's tag pins no patch.
  it.each([
    ["bun-1.4", "1.4.1", undefined],
    ["bun-1.4", "1.4.3", undefined],
    ["bun", "1.3.11", undefined],
    ["bun-legacy", "1.3.0", undefined],
    [
      "bun-1.4",
      "1.3.11",
      'runtime "bun-1.4" deploys with Bun 1.4, but this machine has Bun 1.3.11. Install Bun 1.4 (in GitHub Actions: oven-sh/setup-bun with bun-version: 1.4.x), or pass --skip-index to bundle without indexing.',
    ],
    [
      "bun",
      "1.4.0",
      'runtime "bun" deploys with Bun 1.3, but this machine has Bun 1.4.0. Install Bun 1.3 (in GitHub Actions: oven-sh/setup-bun with bun-version: 1.3.x), or pass --skip-index to bundle without indexing.',
    ],
    // Compared by whole components, not as a prefix of the version string
    [
      "bun-1.4",
      "1.40.0",
      'runtime "bun-1.4" deploys with Bun 1.4, but this machine has Bun 1.40.0. Install Bun 1.4 (in GitHub Actions: oven-sh/setup-bun with bun-version: 1.4.x), or pass --skip-index to bundle without indexing.',
    ],
    // A version the probe can't read skips the check, as Bun's own output may change
    ["bun-1.4", "", undefined],
    ["bun-1.4", "not a version", undefined],
    // node runtimes are checked by nodeMajorMismatch instead
    ["node-24", "1.3.0", undefined],
  ] as const)("%s with Bun %j", (runtime, bunVersion, expected) => {
    expect(bunLineMismatch(runtime, bunVersion)).toEqual(expected);
  });
});

describe("checkedRuntimeExecPath", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function tempDir(prefix: string) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  }

  // A bun installed where execPathForRuntime looks first, which answers `--version` with `version`
  function fakeBunAnswering(version: string) {
    const bunInstall = tempDir("trigger-bun-version-");
    vi.stubEnv("BUN_INSTALL", bunInstall);
    return writeFakeBun(join(bunInstall, "bin", "bun"), version);
  }

  // The same, but `-e` runs `lines` instead of the script, which reports no usable path
  function fakeBunReportingNoPath(lines: string[]) {
    const bunInstall = tempDir("trigger-bun-no-path-");
    mkdirSync(join(bunInstall, "bin"));
    writeFileSync(
      join(bunInstall, "bin", "bun"),
      ["#!/bin/sh", '[ "$1" = --version ] && { echo 1.4.2; exit 0; }', ...lines].join("\n") + "\n",
      { mode: 0o755 }
    );
    vi.stubEnv("BUN_INSTALL", bunInstall);
  }

  // Where execPathForRuntime looks first, a version manager's shim: it runs `inCheckout` from
  // within `checkout`, `elsewhere` from anywhere else
  function shimByDirectory(checkout: string, inCheckout: string, elsewhere: string) {
    const bunInstall = tempDir("trigger-bun-shim-");
    mkdirSync(join(bunInstall, "bin"));
    writeFileSync(
      join(bunInstall, "bin", "bun"),
      `#!/bin/sh\ncase "$(pwd -P)" in\n  ${checkout}*) exec ${inCheckout} "$@" ;;\n  *) exec ${elsewhere} "$@" ;;\nesac\n`,
      { mode: 0o755 }
    );
    vi.stubEnv("BUN_INSTALL", bunInstall);
  }

  // Catches: trigger build indexing a bun-1.4 project with Bun 1.3, which deploy never does
  it.skipIf(process.platform === "win32")(
    "refuses a local Bun on another line than the image's",
    () => {
      fakeBunAnswering("1.3.11");

      expect(() => checkedRuntimeExecPath("bun-1.4", { timeoutMs: 5_000 })).toThrow(
        'runtime "bun-1.4" deploys with Bun 1.4, but this machine has Bun 1.3.11.'
      );
    }
  );

  it.skipIf(process.platform === "win32")(
    "accepts a local Bun on the image's line, whatever its patch",
    () => {
      const bun = fakeBunAnswering("1.4.99");

      expect(checkedRuntimeExecPath("bun-1.4", { timeoutMs: 5_000 })).toBe(bun);
    }
  );

  // Catches: a shim (mise, asdf, proto) choosing Bun by directory, so the checkout's Bun passed the
  // check and the install and index worker, in the staging dir, ran another line
  it.skipIf(process.platform === "win32")(
    "returns the Bun the checkout resolves to, for the steps run outside it",
    () => {
      const root = tempDir("trigger-bun-by-dir-");
      const checkout = join(root, "checkout");
      mkdirSync(checkout);
      const imageLineBun = writeFakeBun(join(root, "bun-1.4", "bun"), "1.4.2");
      const otherLineBun = writeFakeBun(join(root, "bun-1.3", "bun"), "1.3.11");
      shimByDirectory(checkout, imageLineBun, otherLineBun);

      expect(checkedRuntimeExecPath("bun-1.4", { cwd: checkout, timeoutMs: 5_000 })).toBe(
        imageLineBun
      );
    }
  );

  // Catches: a node project's build running, or failing on, this machine's bun
  // characterization: it passes on the base
  it.skipIf(process.platform === "win32").each(["node", "node-22", "node-24", "node-26"] as const)(
    "runs no bun for runtime %s",
    (runtime) => {
      const bun = fakeBunAnswering("1.4.2");

      expect(checkedRuntimeExecPath(runtime, { timeoutMs: 5_000 })).toBeUndefined();
      expect(fakeBunCalls(bun)).toEqual([]);
    }
  );

  // Catches: a bunfig.toml preload's output, which bun prints during `-e` too, mixed into the
  // answer, so the shim, which may launch another Bun from the staging dir, ran every later step
  it.skipIf(process.platform === "win32")(
    "reads the resolved Bun's path from among what a preload prints around it",
    () => {
      const root = tempDir("trigger-bun-preload-");
      const resolvedBun = writeFakeBun(join(root, "bun-1.4", "bun"), "1.4.2", {
        before: ["printf 'preload: loaded /etc/hosts'"],
        after: ["printf 'preload: exiting\\n'"],
      });
      mkdirSync(join(root, "bin"));
      writeFileSync(join(root, "bin", "bun"), `#!/bin/sh\nexec ${resolvedBun} "$@"\n`, {
        mode: 0o755,
      });
      vi.stubEnv("BUN_INSTALL", root);

      expect(checkedRuntimeExecPath("bun-1.4", { cwd: root, timeoutMs: 5_000 })).toBe(resolvedBun);
    }
  );

  // Catches: an answer that names no Bun falling back to the configured exec path, a shim that
  // nothing checked, which may launch another Bun from the staging dir
  it.skipIf(process.platform === "win32").each([
    ["a path without the script's markers", ['printf %s "$0"', "exit 0"]],
    ["a path that doesn't exist", [runScriptAs("/nonexistent/bin/bun"), "exit 0"]],
    ["a relative path", [runScriptAs("bin/bun"), "exit 0"]],
    ["its own path, with a failing exit", [runScriptAs("$0"), "exit 1"]],
  ])("fails when bun's answer to the path lookup is %s", (_case, lines) => {
    fakeBunReportingNoPath(lines);

    expect(() => checkedRuntimeExecPath("bun-1.4", { timeoutMs: 5_000 })).toThrow(
      "This project uses the bun runtime, but bun didn't report its own path; check this machine's bun or pass --skip-index."
    );
  });

  // Catches: the line read from the shim's answer rather than from the Bun it resolves to
  it.skipIf(process.platform === "win32")(
    "names the resolved Bun's version when it is on another line than the image's",
    () => {
      const root = tempDir("trigger-bun-resolved-line-");
      const otherLineBun = writeFakeBun(join(root, "bun-1.3", "bun"), "1.3.11");
      const shim = join(root, "bin", "bun");
      mkdirSync(join(root, "bin"));
      // Answers `--version` for the image's line itself, but resolves to a Bun 1.3
      writeFileSync(
        shim,
        `#!/bin/sh\n[ "$1" = --version ] && { echo 1.4.2; exit 0; }\nexec ${otherLineBun} "$@"\n`,
        { mode: 0o755 }
      );
      vi.stubEnv("BUN_INSTALL", root);

      expect(() => checkedRuntimeExecPath("bun-1.4", { cwd: root, timeoutMs: 5_000 })).toThrow(
        'runtime "bun-1.4" deploys with Bun 1.4, but this machine has Bun 1.3.11.'
      );
    }
  );

  // Catches: a bun binary that never answers hanging trigger build before it starts, including one
  // that ignores the SIGTERM a plain spawnSync timeout sends, and one that waits out the timeout
  // once per probe (resolving its path, then `--version`) rather than once
  it.skipIf(process.platform === "win32")(
    "says bun is not usable when it doesn't answer in time, waiting one timeout, even if it ignores SIGTERM",
    () => {
      const timeoutMs = 1_000;
      const bunInstall = mkdtempSync(join(tmpdir(), "trigger-bun-hangs-"));
      dirs.push(bunInstall);
      mkdirSync(join(bunInstall, "bin"));
      // An ignored signal stays ignored across exec, so sleep ignores TERM too
      writeFileSync(join(bunInstall, "bin", "bun"), "#!/bin/sh\ntrap '' TERM\nexec sleep 5\n", {
        mode: 0o755,
      });
      vi.stubEnv("BUN_INSTALL", bunInstall);

      const startedAt = performance.now();
      expect(() => checkedRuntimeExecPath("bun", { timeoutMs })).toThrow(
        "This project uses the bun runtime, and bun timed out after 1s; check this machine's bun or pass --skip-index."
      );
      // One timeout plus spawn slack; a second probe after the first timed out takes two
      expect(performance.now() - startedAt).toBeLessThan(timeoutMs * 1.8);
    },
    // Past the 5 s sleep, so a probe that waits it out fails the bound above, not the test timeout
    15_000
  );

  // Catches: a bun that crashes on `--version` reported as one that timed out
  it.skipIf(process.platform === "win32")("names the signal a crashing bun exited on", () => {
    const bunInstall = mkdtempSync(join(tmpdir(), "trigger-bun-crashes-"));
    dirs.push(bunInstall);
    mkdirSync(join(bunInstall, "bin"));
    writeFileSync(join(bunInstall, "bin", "bun"), "#!/bin/sh\nkill -SEGV $$\n", { mode: 0o755 });
    vi.stubEnv("BUN_INSTALL", bunInstall);

    expect(() => checkedRuntimeExecPath("bun", { timeoutMs: 5_000 })).toThrow(
      /and bun exited on SIGSEGV; check this machine's bun/
    );
  });
});

describe("installBundleDependencies", () => {
  const dirs: string[] = [];
  const pidFiles: string[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    // A failed run leaves the install and its script running
    for (const pid of pidFiles.splice(0).flatMap(readPids)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Catches: install scripts seeing the whole bundle, where @prisma/client's postinstall generates
  // from prisma/schema.prisma without the clientGenerator filter. The image installs from
  // package.json alone, then copies the rest and runs the filtered generate.
  it.skipIf(process.platform === "win32")(
    "installs with only the bundle's package.json staged, then adds the rest of the bundle",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "trigger-install-order-"));
      dirs.push(dir);
      const seenFile = join(dir, "seen.json");
      // npm runs every install script with INIT_CWD set to the directory the install ran in
      const tarball = packPostinstallPackage(
        dir,
        "records-install-dir",
        `const { readdirSync, writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify(readdirSync(process.env.INIT_CWD)));
`
      );
      const bundleDir = join(dir, "bundle");
      mkdirSync(join(bundleDir, "prisma"), { recursive: true });
      writeFileSync(
        join(bundleDir, "package.json"),
        JSON.stringify({
          name: "bundle",
          dependencies: { "records-install-dir": `file:${tarball}` },
        })
      );
      writeFileSync(join(bundleDir, "prisma", "schema.prisma"), "");
      writeFileSync(join(bundleDir, "index.mjs"), "");
      symlinkSync("../index.mjs", join(bundleDir, "prisma", "index-link.mjs"));

      const staged = await stageBundle(bundleDir, false);
      try {
        await installStagedBundle({
          bundleDir,
          stagingDir: staged.path,
          runtime: "node",
          prismaGenerate: [],
          envVars: {},
        });
        const seen: string[] = JSON.parse(readFileSync(seenFile, "utf8"));
        // node_modules is npm's own, made before the scripts run
        expect(seen.filter((entry) => entry !== "node_modules")).toEqual(["package.json"]);

        expect(existsSync(join(staged.path, "prisma", "schema.prisma"))).toBe(true);
        expect(existsSync(join(staged.path, "index.mjs"))).toBe(true);
        expect(existsSync(join(staged.path, "node_modules", "records-install-dir"))).toBe(true);
        // Kept as written, as the image's COPY keeps it, never pointed back into the bundle
        expect(readlinkSync(join(staged.path, "prisma", "index-link.mjs"))).toBe("../index.mjs");
      } finally {
        staged.remove();
      }
    },
    20_000
  );

  // Catches: an install script that never ends surviving the timeout with npm, hanging the build
  // or leaving an orphan behind; npm outlives the SIGTERM a plain timeout sends
  it.skipIf(process.platform === "win32")(
    "stops an install whose script hangs, with its processes, and says so",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "trigger-install-timeout-"));
      dirs.push(dir);
      const pidFile = join(dir, "pids.json");
      pidFiles.push(pidFile);
      const stagingDir = stageHangingInstall(dir, pidFile);

      const install = installBundleDependencies(stagingDir, "node", { timeoutMs: 3_000 });
      const outcome = await settleWithin(install, 10_000);

      // The script really ran: a user .npmrc with ignore-scripts would make this vacuous
      const pids = readPids(pidFile);
      expect(
        pids.length,
        `the script never started: ${String(outcome.reason)}`
      ).toBeGreaterThanOrEqual(2);
      expect(outcome.status).toBe("rejected");
      expect(outcome.reason).toBeInstanceOf(StagedCommandError);
      expect(outcome.reason).toMatchObject({ output: expect.stringContaining("timed out after") });
      expect(await pidsStillAlive(pids, 2_000)).toEqual([]);
    },
    20_000
  );

  // Catches: Ctrl-C during the install leaving npm and its script running, now that they are in a
  // process group of their own, which the terminal's SIGINT no longer reaches
  it.skipIf(process.platform === "win32")(
    "stops the install and its script when the CLI is interrupted",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "trigger-install-interrupt-"));
      dirs.push(dir);
      const pidFile = join(dir, "pids.json");
      pidFiles.push(pidFile);
      const stagingDir = stageHangingInstall(dir, pidFile);
      const cliEntryPoint = join(dir, "cli.mjs");
      writeFileSync(
        cliEntryPoint,
        [
          `import tsx from ${JSON.stringify(pathToFileURL(tsxApi).href)};`,
          "tsx.register();",
          `const { installBundleDependencies } = await import(${JSON.stringify(pathToFileURL(sourcePath).href)});`,
          `await installBundleDependencies(${JSON.stringify(stagingDir)}, "node", { timeoutMs: 60_000 });`,
        ].join("\n")
      );

      const cli = spawn(process.execPath, [cliEntryPoint], { env: process.env, stdio: "ignore" });
      const cliExit = once(cli, "exit");
      try {
        await waitUntil(() => existsSync(pidFile), 10_000);
        const pids = readPids(pidFile);
        expect(pids.length, "the script never started").toBeGreaterThanOrEqual(2);

        cli.kill("SIGINT");

        expect((await settleWithin(cliExit, 5_000)).status).toBe("fulfilled");
        expect(await pidsStillAlive(pids, 2_000)).toEqual([]);
      } finally {
        cli.kill("SIGKILL");
      }
    },
    20_000
  );
});

const sourcePath = fileURLToPath(new URL("./indexBundleLocally.ts", import.meta.url));
// The CLI's source is TypeScript, so a spawned entry point registers tsx and then imports it
const tsxApi = createRequire(import.meta.url).resolve("tsx/esm/api");

/**
 * Packs a local package named `name` whose postinstall runs `script`, and returns its tarball,
 * for a bundle to depend on with `file:`. npm runs with a clean home, so no user config can skip
 * the script, and offline.
 */
function packPostinstallPackage(dir: string, name: string, script: string) {
  const home = join(dir, "home");
  const packageDir = join(dir, name);
  for (const path of [home, packageDir]) {
    mkdirSync(path);
  }
  writeFileSync(join(home, ".npmrc"), "");
  writeFileSync(join(home, "global.npmrc"), "");
  // `pnpm run` passes its own settings down, ignore-scripts among them
  for (const name of Object.keys(process.env).filter((name) => /^npm_config_/i.test(name))) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("HOME", home);
  vi.stubEnv("npm_config_userconfig", join(home, ".npmrc"));
  vi.stubEnv("npm_config_globalconfig", join(home, "global.npmrc"));
  vi.stubEnv("npm_config_cache", join(home, "npm-cache"));
  vi.stubEnv("npm_config_offline", "true");

  writeFileSync(
    join(packageDir, "package.json"),
    JSON.stringify({ name, version: "1.0.0", scripts: { postinstall: "node postinstall.js" } })
  );
  writeFileSync(join(packageDir, "postinstall.js"), script);
  execFileSync("npm", ["pack", "--pack-destination", dir], {
    cwd: packageDir,
    env: process.env,
    stdio: "pipe",
  });

  return join(dir, `${name}-1.0.0.tgz`);
}

/**
 * A bundle depending on a packed local package whose postinstall never ends. The script first
 * records its pid and its ancestors up to this test process (npm, and the shell npm runs it in).
 */
function stageHangingInstall(dir: string, pidFile: string) {
  const stagingDir = join(dir, "staging");
  mkdirSync(stagingDir);
  const tarball = packPostinstallPackage(
    dir,
    "hanging-postinstall",
    `const { execFileSync } = require("node:child_process");
const { renameSync, writeFileSync } = require("node:fs");
const pids = [];
for (let pid = process.pid; pid > 1 && pid !== ${process.pid}; ) {
  pids.push(pid);
  pid = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)]).toString().trim());
}
writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, JSON.stringify(pids));
renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});
setInterval(() => {}, 1000);
`
  );
  writeFileSync(
    join(stagingDir, "package.json"),
    JSON.stringify({
      name: "staged-bundle",
      dependencies: { "hanging-postinstall": `file:${tarball}` },
    })
  );

  return stagingDir;
}

function readPids(pidFile: string): number[] {
  return existsSync(pidFile) ? JSON.parse(readFileSync(pidFile, "utf8")) : [];
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(isDone: () => boolean, withinMs: number) {
  const deadline = Date.now() + withinMs;
  while (!isDone() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The pids still alive once `withinMs` has passed, or none as soon as all have exited. */
async function pidsStillAlive(pids: number[], withinMs: number) {
  // A killed orphan is reaped by init shortly after it dies, not at once
  await waitUntil(() => !pids.some(isAlive), withinMs);
  return pids.filter(isAlive);
}

/** How `promise` settled, or "pending" when it didn't within `ms`. */
async function settleWithin<T>(
  promise: Promise<T>,
  ms: number
): Promise<{ status: "fulfilled" | "rejected" | "pending"; reason?: unknown }> {
  let timer: NodeJS.Timeout | undefined;
  const pending = new Promise<{ status: "pending" }>((resolve) => {
    timer = setTimeout(() => resolve({ status: "pending" }), ms);
  });

  try {
    return await Promise.race([
      promise.then(
        () => ({ status: "fulfilled" as const }),
        (reason: unknown) => ({ status: "rejected" as const, reason })
      ),
      pending,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("installStagedBundle", () => {
  // Catches: a generate step that removes bundle files from the staged node_modules leaving the
  // index step without them. The image copies the bundle again after its build commands, for
  // "prisma generate removing the files in node_modules/trigger.dev".
  it("copies the bundle again after a generate step removes part of it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "trigger-generate-recopy-"));
    const bundleDir = join(dir, "bundle");
    const bundledFile = join("node_modules", "trigger.dev", "worker.mjs");
    mkdirSync(join(bundleDir, "node_modules", "trigger.dev"), { recursive: true });
    mkdirSync(join(bundleDir, "node_modules", "prisma", "build"), { recursive: true });
    writeFileSync(join(bundleDir, "package.json"), JSON.stringify({ name: "bundle" }));
    writeFileSync(join(bundleDir, bundledFile), "");
    // Stands in for prisma: removes the bundled file (failing if it isn't there), then says it ran
    writeFileSync(
      join(bundleDir, "node_modules", "prisma", "build", "index.js"),
      `const { rmSync, writeFileSync } = require("node:fs");
rmSync(${JSON.stringify(bundledFile)});
writeFileSync("generated", "");
`
    );

    const staged = await stageBundle(bundleDir, false);
    try {
      await installStagedBundle({
        bundleDir,
        stagingDir: staged.path,
        runtime: "node",
        prismaGenerate: [["node_modules/prisma/build/index.js", "generate"]],
        envVars: {},
      });

      expect(existsSync(join(staged.path, "generated"))).toBe(true);
      expect(existsSync(join(staged.path, bundledFile))).toBe(true);
    } finally {
      staged.remove();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // Catches: the node image's second copy applied to bun, whose Containerfile copies the bundle
  // once, before its build commands: a file generate rewrites would be put back as bundled
  it.skipIf(process.platform === "win32")(
    "keeps what a generate step rewrote under bun, whose image doesn't copy the bundle again",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "trigger-generate-bun-"));
      const bunInstall = join(dir, "bun-install");
      mkdirSync(join(bunInstall, "bin"), { recursive: true });
      // Stands in for bun: the install is a no-op, anything else runs on this node
      writeFileSync(
        join(bunInstall, "bin", "bun"),
        `#!/bin/sh\n[ "$1" = install ] && exit 0\nexec ${JSON.stringify(process.execPath)} "$@"\n`,
        { mode: 0o755 }
      );
      vi.stubEnv("BUN_INSTALL", bunInstall);
      const bundleDir = join(dir, "bundle");
      const bundledFile = join("node_modules", ".prisma", "client", "index.js");
      mkdirSync(join(bundleDir, "node_modules", ".prisma", "client"), { recursive: true });
      mkdirSync(join(bundleDir, "node_modules", "prisma", "build"), { recursive: true });
      writeFileSync(join(bundleDir, "package.json"), JSON.stringify({ name: "bundle" }));
      writeFileSync(join(bundleDir, bundledFile), "bundled");
      writeFileSync(
        join(bundleDir, "node_modules", "prisma", "build", "index.js"),
        `require("node:fs").writeFileSync(${JSON.stringify(bundledFile)}, "generated");\n`
      );

      const staged = await stageBundle(bundleDir, false);
      try {
        await installStagedBundle({
          bundleDir,
          stagingDir: staged.path,
          runtime: "bun",
          prismaGenerate: [["node_modules/prisma/build/index.js", "generate"]],
          envVars: {},
        });

        expect(readFileSync(join(staged.path, bundledFile), "utf8")).toBe("generated");
      } finally {
        staged.remove();
        vi.unstubAllEnvs();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000
  );

  // Catches: the install and prisma generate running the Bun found from the staging dir rather
  // than the one trigger build checked
  it.skipIf(process.platform === "win32")(
    "runs the install and generate steps on the given Bun",
    async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "trigger-staged-bun-")));
      const checkedBun = writeFakeBun(join(dir, "checked", "bun"), "1.4.2");
      const defaultBun = writeFakeBun(join(dir, "bun-install", "bin", "bun"), "1.3.11");
      vi.stubEnv("BUN_INSTALL", join(dir, "bun-install"));
      const bundleDir = join(dir, "bundle");
      mkdirSync(bundleDir);
      writeFileSync(join(bundleDir, "package.json"), JSON.stringify({ name: "bundle" }));

      const staged = await stageBundle(bundleDir, false);
      try {
        await installStagedBundle({
          bundleDir,
          stagingDir: staged.path,
          runtime: "bun-1.4",
          runtimeExecPath: checkedBun,
          prismaGenerate: [["node_modules/prisma/build/index.js", "generate"]],
          envVars: {},
        });

        expect(fakeBunCalls(checkedBun)).toEqual([
          `${staged.path}|install --production --no-save`,
          `${staged.path}|node_modules/prisma/build/index.js generate`,
        ]);
        expect(fakeBunCalls(defaultBun)).toEqual([]);
      } finally {
        staged.remove();
        vi.unstubAllEnvs();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000
  );
});

// A bun at `path` that records each call's directory and arguments, answers `--version` with
// `version`, runs `-e`'s script on node as if it were itself, and succeeds at anything else.
// `before` and `after` are shell lines around the script, as a bunfig.toml preload's output.
function writeFakeBun(
  path: string,
  version: string,
  { before = [], after = [] }: { before?: string[]; after?: string[] } = {}
) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      `echo "$(pwd -P)|$*" >> '${path}.calls'`,
      `[ "$1" = --version ] && { echo ${version}; exit 0; }`,
      `[ "$1" = -e ] && { ${[...before, runScriptAs(path), ...after].join("; ")}; exit 0; }`,
      "exit 0",
    ].join("\n") + "\n",
    { mode: 0o755 }
  );
  return path;
}

// The shell line that runs a `-e` script ($2) on node, with `execPath` as process.execPath, as
// the bun at `execPath` would run it
function runScriptAs(execPath: string) {
  return `node -e "process.execPath = '${execPath}'; $2"`;
}

function fakeBunCalls(path: string) {
  const callsFile = `${path}.calls`;
  return existsSync(callsFile) ? readFileSync(callsFile, "utf8").split("\n").filter(Boolean) : [];
}

describe("stageBundle", () => {
  // Catches: a failed removal (EBUSY on Windows, EACCES) replacing the error that ended the build,
  // or leaving the directory behind without a word
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "warns with the path, and doesn't throw, when the staging directory can't be removed",
    async () => {
      const bundleDir = mkdtempSync(join(tmpdir(), "trigger-stage-source-"));
      writeFileSync(join(bundleDir, "package.json"), "{}");
      const staged = await stageBundle(bundleDir, false);
      const locked = join(staged.path, "locked");
      mkdirSync(locked);
      writeFileSync(join(locked, "file"), "");
      chmodSync(locked, 0o500);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      try {
        expect(() => staged.remove()).not.toThrow();
        // The removal really failed, so the case above was exercised
        expect(existsSync(join(locked, "file"))).toBe(true);
        expect(warn.mock.calls.map((args) => args.join(" "))).toEqual([
          expect.stringContaining(staged.path),
        ]);
      } finally {
        warn.mockRestore();
        chmodSync(locked, 0o700);
        rmSync(staged.path, { recursive: true, force: true });
        rmSync(bundleDir, { recursive: true, force: true });
      }
    }
  );
});

describe("indexFailure", () => {
  // Catches: the index worker's bare "Worker timed out", which doesn't say what to look for
  it("explains an index timeout and keeps the worker's stderr", () => {
    expect(indexFailure(new Error(INDEX_WORKER_TIMEOUT_MESSAGE), "still importing")).toEqual({
      name: "IndexingTimeoutError",
      message: "Indexing timed out after 20 s: a task file may block at import",
      stderr: "still importing",
    });
  });

  // characterization: every other failure keeps deploy's serialization
  it("reports any other failure as deploy does", () => {
    expect(indexFailure(new Error("boom"), "")).toMatchObject({ name: "Error", message: "boom" });
  });
});

describe("selectBuildCommands", () => {
  // Catches: trigger build running prisma's `migrate deploy` (or any extension command) against
  // the database an --env-file points at, or dropping the generate step a prisma client needs
  it("keeps prisma's generate commands, as prismaExtension writes them, and nothing else", () => {
    const selected = selectBuildCommands([
      "node node_modules/prisma/build/index.js migrate deploy",
      "node node_modules/prisma/build/index.js generate --schema=./prisma/schema.prisma ",
      "bun node_modules/prisma/build/index.js generate --generator=client --sql",
      "node node_modules/prisma/build/index.js generate ; touch pwned",
      "npx prisma generate",
    ]);

    expect(selected.prismaGenerate).toEqual([
      ["node_modules/prisma/build/index.js", "generate", "--schema=./prisma/schema.prisma"],
      ["node_modules/prisma/build/index.js", "generate", "--generator=client", "--sql"],
    ]);
    expect(selected.notRun).toEqual([
      "node (3 arguments not shown)",
      "node (5 arguments not shown)",
      "npx (2 arguments not shown)",
    ]);
  });

  // Catches: a secret an extension put in a command line reaching the CLI's output and the
  // summary. Any argument can be one (a bare token, a header, the word after --password), so the
  // report keeps the program and how many arguments it had, never their text.
  it.each([
    [
      "npm config set //npm.pkg.github.com/:_authToken ghp_fakeTOKEN123",
      "npm (4 arguments not shown)",
    ],
    // Whitespace-separated words, quotes not parsed: the count is approximate
    [`curl -H "Authorization: Bearer sk_fake_bearer" https://x`, "curl (5 arguments not shown)"],
    ["psql --password s3cr3t_fake -c select", "psql (4 arguments not shown)"],
    ["npx some-cli login --token tok_abc123", "npx (4 arguments not shown)"],
    [
      `DATABASE_URL=postgres://user:${FAKE_SECRET}@db/app node migrate.js --token=${FAKE_SECRET}`,
      "a command (3 arguments not shown)",
    ],
    [`https://example.com/${FAKE_SECRET}/run.sh --now`, "a command (1 argument not shown)"],
    ["touch done-marker", "touch (1 argument not shown)"],
    ["  make  ", "make"],
    ["", "a command"],
    // A value that a shell keeps in one word, but whitespace splits: no fragment is the program
    ["AUTH=$(echo user:sekretC | base64) curl x", "a command (5 arguments not shown)"],
    ["TOKEN=$(echo sekretB) node x", "a command (3 arguments not shown)"],
    ["TOKEN=`echo sekretD` node x", "a command (3 arguments not shown)"],
    ["TOKEN=abc\\ sekretA node x", "a command (3 arguments not shown)"],
    ['PASS="a\\"b sekretE" node x', "a command (3 arguments not shown)"],
    ["TOKEN=${X:-a sekretH} node", "a command (2 arguments not shown)"],
    ["TOKEN=a sekretG node x", "a command (3 arguments not shown)"],
    ["TOKEN=a sekretM node x", "a command (3 arguments not shown)"],
    ['"Bearer sekretI" curl', "a command (2 arguments not shown)"],
  ])("reports %s as %s, with none of its arguments", (command, reported) => {
    const [notRun] = selectBuildCommands([command]).notRun;

    expect(notRun).toBe(reported);
    expect(notRun).not.toMatch(/sekret/i);
    const program = reported.split(" ")[0];
    const argumentWords = command
      .trim()
      .split(/[\s"']+/)
      .filter((word) => word && word !== program);
    for (const word of argumentWords) {
      expect(notRun).not.toContain(word);
    }
  });

  // Catches: any input, however it is quoted or spaced, printing a character outside a plain
  // program name. Seeded, so a failure replays with the same commands.
  it("reports any command as a plain program name or 'a command'", () => {
    const alphabet = [
      ..."abcXYZ019_-./@+=:$`\\\"'(){}|;&*?~#%!<>,é€",
      " ",
      "\t",
      "\n",
      " ",
      " ",
      "　",
    ];
    // mulberry32: 32-bit integer steps, so the sequence is the same on every machine
    let seed = 0x5eed;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const commands = Array.from({ length: 2_000 }, () =>
      Array.from(
        { length: Math.floor(random() * 24) },
        () => alphabet[Math.floor(random() * alphabet.length)]
      ).join("")
    );

    const reported = selectBuildCommands(commands).notRun.filter(
      (line) => !/^(a command|[\w./@+-]+)( \(\d+ arguments? not shown\))?$/.test(line)
    );

    expect(reported).toEqual([]);
  });

  it("selects nothing from a manifest without build commands", () => {
    expect(selectBuildCommands(undefined)).toEqual({ prismaGenerate: [], notRun: [] });
  });
});
