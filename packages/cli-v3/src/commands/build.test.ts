import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command, CommanderError } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncNeonEnvVars } from "../../../build/src/extensions/core/neonSyncEnvVars.js";
import { syncSupabaseEnvVars } from "../../../build/src/extensions/core/syncSupabaseEnvVars.js";
import { syncEnvVars } from "../../../build/src/extensions/core/syncEnvVars.js";
import { syncVercelEnvVars } from "../../../build/src/extensions/core/vercelSyncEnvVars.js";
import {
  configureBuildCommand,
  copyStagedBuild,
  hasSyncEnvVarsExtension,
  noEffectFlagsNotice,
  resolveBuildBranch,
  resolveBuildEnvironment,
  resolveBuildProjectRef,
} from "./build.js";

describe("hasSyncEnvVarsExtension", () => {
  // Catches: a syncEnvVars extension renamed in @trigger.dev/build, so trigger build stops telling
  // the user that its callback ran without the server's variables
  it.each([
    ["syncEnvVars", syncEnvVars(() => [])],
    ["syncVercelEnvVars", syncVercelEnvVars()],
    ["syncNeonEnvVars", syncNeonEnvVars()],
    ["syncSupabaseEnvVars", syncSupabaseEnvVars()],
  ])("finds %s", (_, extension) => {
    expect(hasSyncEnvVarsExtension([{ name: "OtherExtension" }, extension])).toBe(true);
  });

  it("finds none among other extensions", () => {
    expect(hasSyncEnvVarsExtension([{ name: "OtherExtension" }])).toBe(false);
    expect(hasSyncEnvVarsExtension(undefined)).toBe(false);
  });
});

// Parses `trigger build <args>` without running the build: the action only records the options
async function parseBuildArgs(args: string[]) {
  const program = new Command()
    .exitOverride()
    .configureOutput({ writeErr: () => {}, writeOut: () => {} });
  const build = configureBuildCommand(program);
  type ParsedOptions = Record<string, boolean | string>;
  let parsed: ParsedOptions | undefined;
  build.action((_path: string, options: ParsedOptions) => {
    parsed = options;
  });
  await program.parseAsync(["build", ...args], { from: "user" });

  return { options: parsed!, help: build.helpInformation() };
}

// The variables getBranch and createGitMeta read before local git, cleared so the machine
// running the suite (a CI job, a Vercel shell) can't pick the branch
function clearBranchSources() {
  for (const name of [
    "TRIGGER_PREVIEW_BRANCH",
    "VERCEL_GIT_COMMIT_REF",
    "TRIGGER_GITHUB_APP",
    "GITHUB_ACTIONS",
  ]) {
    vi.stubEnv(name, "");
  }
}

function git(cwd: string, args: string[]) {
  execFileSync(
    "git",
    [
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd, stdio: "ignore" }
  );
}

describe("trigger build options", () => {
  it("accepts deploy's flags that mean nothing offline, hidden from --help, and names them in one notice", async () => {
    const { options, help } = await parseBuildArgs([
      "--skip-telemetry",
      "--skip-update-check",
      "--dry-run",
    ]);

    expect(options).toMatchObject({ skipTelemetry: true, skipUpdateCheck: true, dryRun: true });
    expect(help).not.toContain("--dry-run");
    expect(help).not.toContain("--skip-telemetry");
    expect(help).not.toContain("--skip-update-check");
    expect(noEffectFlagsNotice(options)).toBe(
      "--dry-run, --skip-telemetry, and --skip-update-check have no effect on build: it never deploys, sends telemetry or checks for updates."
    );
    expect(noEffectFlagsNotice({})).toBeUndefined();
  });

  it("accepts deploy's --plain, hidden from --help", async () => {
    const { options, help } = await parseBuildArgs(["--plain"]);

    expect(options.plain).toBe(true);
    expect(help).not.toContain("--plain");
  });

  // characterization: these deploy flags imply a login, the API or a deploy, so build keeps refusing them
  it.each([
    [["--profile", "ci"]],
    [["--api-url", "http://localhost:3030"]],
    [["--skip-promotion"]],
    [["--auth-method", "oidc"]],
    [["--local-build"]],
    [["--skip-sync-env-vars"]],
  ])("refuses deploy's %j", async (args) => {
    const parsing = parseBuildArgs(args);

    await expect(parsing).rejects.toBeInstanceOf(CommanderError);
    await expect(parsing).rejects.toMatchObject({ code: "commander.unknownOption" });
  });

  // Catches: an image option silently ignored, so the user thinks an image was built and tagged
  it.each([[["--tag", "app:ci"]], [["--builder", "mine"]], [["--tag", "app:ci", "--skip-index"]]])(
    "refuses %j without --image",
    async (args) => {
      const parsing = parseBuildArgs(args);

      await expect(parsing).rejects.toBeInstanceOf(CommanderError);
      await expect(parsing).rejects.toMatchObject({
        message: expect.stringMatching(/--(tag|builder) only applies to --image/),
      });
    }
  );

  it("takes --tag and --builder with --image, and the default builder without it", async () => {
    expect(
      (await parseBuildArgs(["--image", "--tag", "app:ci", "--builder", "mine"])).options
    ).toMatchObject({ image: true, tag: "app:ci", builder: "mine" });
    expect((await parseBuildArgs([])).options).toMatchObject({ builder: "trigger" });
  });

  it("takes --prod and --env production as deploy does", async () => {
    expect((await parseBuildArgs(["--prod"])).options.prod).toBe(true);
    expect(resolveBuildEnvironment({ prod: true })).toBe("prod");
    expect(resolveBuildEnvironment({ env: "production" })).toBe("prod");
    expect(resolveBuildEnvironment({ env: "staging" })).toBe("staging");
    expect(() => resolveBuildEnvironment({ env: "staging", prod: true })).toThrow(
      "--prod can't be combined with --env staging. Pass one or the other."
    );
  });
});

describe("resolveBuildEnvironment", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to prod without reading TRIGGER_ACCESS_TOKEN", () => {
    // deploy would pick staging from this key, or refuse --env prod with it
    vi.stubEnv("TRIGGER_ACCESS_TOKEN", "tr_stg_not_a_real_key");

    expect(resolveBuildEnvironment({})).toBe("prod");
    expect(resolveBuildEnvironment({ env: "prod" })).toBe("prod");
  });
});

describe("resolveBuildProjectRef", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("takes --project-ref, then TRIGGER_PROJECT_REF from --env-file, then from the CLI's environment", () => {
    vi.stubEnv("TRIGGER_PROJECT_REF", "proj_from_process");

    expect(resolveBuildProjectRef("proj_flag", { TRIGGER_PROJECT_REF: "proj_from_file" })).toBe(
      "proj_flag"
    );
    expect(resolveBuildProjectRef(undefined, { TRIGGER_PROJECT_REF: "proj_from_file" })).toBe(
      "proj_from_file"
    );
    expect(resolveBuildProjectRef(undefined, {})).toBe("proj_from_process");

    vi.stubEnv("TRIGGER_PROJECT_REF", undefined);
    expect(resolveBuildProjectRef(undefined, {})).toBeUndefined();
  });

  // deploy's resolveLocalEnvVars drops blank values before reading TRIGGER_PROJECT_REF, so a
  // blank one never replaces the config's project
  it.each([
    ["empty", ""],
    ["whitespace-only", " \t "],
  ])(
    "treats a blank (%s) TRIGGER_PROJECT_REF as absent, in --env-file then in the CLI's environment",
    (_case, blank) => {
      vi.stubEnv("TRIGGER_PROJECT_REF", "proj_from_process");
      expect(resolveBuildProjectRef(undefined, { TRIGGER_PROJECT_REF: blank })).toBe(
        "proj_from_process"
      );

      vi.stubEnv("TRIGGER_PROJECT_REF", blank);
      expect(resolveBuildProjectRef(undefined, { TRIGGER_PROJECT_REF: blank })).toBeUndefined();
      expect(resolveBuildProjectRef(undefined, {})).toBeUndefined();
      expect(resolveBuildProjectRef(undefined, { TRIGGER_PROJECT_REF: "proj_from_file" })).toBe(
        "proj_from_file"
      );
    }
  );
});

describe("resolveBuildBranch", () => {
  let dir: string | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("ignores --branch outside preview, as deploy does", async () => {
    expect(
      await resolveBuildBranch({ environment: "prod", specified: "feature", workspaceDir: "." })
    ).toBeUndefined();
  });

  it("takes --branch, then TRIGGER_PREVIEW_BRANCH", async () => {
    clearBranchSources();
    vi.stubEnv("TRIGGER_PREVIEW_BRANCH", "from-env");

    expect(
      await resolveBuildBranch({ environment: "preview", specified: "flag", workspaceDir: "." })
    ).toBe("flag");
    expect(await resolveBuildBranch({ environment: "preview", workspaceDir: "." })).toBe(
      "from-env"
    );
  });

  it("detects the preview branch from local git", async () => {
    clearBranchSources();
    dir = await mkdtemp(join(tmpdir(), "trigger-build-branch-"));
    git(dir, ["init", "-q", "-b", "feature/from-git"]);
    await writeFile(join(dir, "file.txt"), "x");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-q", "-m", "first"]);

    expect(await resolveBuildBranch({ environment: "preview", workspaceDir: dir })).toBe(
      "feature/from-git"
    );
  });

  it("fails with deploy's message when no branch is found", async () => {
    clearBranchSources();
    dir = await mkdtemp(join(tmpdir(), "trigger-build-no-git-"));

    await expect(resolveBuildBranch({ environment: "preview", workspaceDir: dir })).rejects.toThrow(
      "Didn't auto-detect preview branch, so you need to specify one. Pass --branch <branch>."
    );
  });
});

describe("copyStagedBuild", () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("keeps a relative symlink relative, so it still resolves once staging is removed", async () => {
    dir = await mkdtemp(join(tmpdir(), "trigger-build-copy-"));
    const staging = join(dir, "staging");
    const output = join(dir, "output");
    await mkdir(join(staging, "lib"), { recursive: true });
    await writeFile(join(staging, "target.txt"), "bundled");
    await symlink("../target.txt", join(staging, "lib", "link.txt"));

    await copyStagedBuild(staging, output);
    await rm(staging, { recursive: true, force: true });

    expect(await readlink(join(output, "lib", "link.txt"))).toBe("../target.txt");
    expect(await readFile(join(output, "lib", "link.txt"), "utf8")).toBe("bundled");
  });
});
