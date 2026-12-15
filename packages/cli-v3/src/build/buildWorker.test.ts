import type { BuildManifest } from "@trigger.dev/core/v3/schemas";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, sep, win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  rewriteBuildManifestPaths,
  rewriteOutputPath,
  skillsDiscoveryEnv,
  writeContainerfile,
} from "./buildWorker.js";

describe("rewriteBuildManifestPaths", () => {
  const destination = join(sep, "tmp", "trigger-deploy");
  const out = (...segments: string[]) => join(destination, ...segments);
  const rest = {
    target: "deploy",
    packageVersion: "4.0.0",
    cliPackageVersion: "4.0.0",
    contentHash: "content-hash",
    runtime: "node-22",
    environment: "prod",
    config: { project: "proj_test", dirs: ["src/trigger"] },
    sources: {},
    externals: [{ name: "sharp", version: "0.33.0" }],
    build: { commands: ["generate-client"] },
    deploy: { env: { KEY: "value" } },
  };

  // characterization: deploy's manifest as the image reads it, every output path under /app and
  // each task file's entry without its query
  it("maps every output path into the image and strips each entry's query", () => {
    const manifest = {
      ...rest,
      files: [
        { entry: "src/trigger/ai.ts?sentryProxyModule=true", out: out("src", "trigger", "ai.mjs") },
        { entry: "src/trigger/b.ts", out: out("src", "trigger", "b.mjs") },
      ],
      outputPath: destination,
      configPath: out("trigger.config.mjs"),
      runControllerEntryPoint: out("run-controller.mjs"),
      runWorkerEntryPoint: out("run-worker.mjs"),
      indexControllerEntryPoint: out("index-controller.mjs"),
      indexWorkerEntryPoint: out("index-worker.mjs"),
      loaderEntryPoint: out("loader.mjs"),
      initEntryPoint: out("src", "trigger", "init.mjs"),
      compiledRunWorkerPath: out(".trigger", "worker", "run-worker"),
      compileCacheDir: out(".trigger", "compile-cache"),
    } as unknown as BuildManifest;

    expect(rewriteBuildManifestPaths(manifest, destination)).toEqual({
      ...rest,
      files: [
        { entry: "src/trigger/ai.ts", out: "/app/src/trigger/ai.mjs" },
        { entry: "src/trigger/b.ts", out: "/app/src/trigger/b.mjs" },
      ],
      outputPath: "/app/",
      configPath: "/app/trigger.config.mjs",
      runControllerEntryPoint: "/app/run-controller.mjs",
      runWorkerEntryPoint: "/app/run-worker.mjs",
      indexControllerEntryPoint: "/app/index-controller.mjs",
      indexWorkerEntryPoint: "/app/index-worker.mjs",
      loaderEntryPoint: "/app/loader.mjs",
      initEntryPoint: "/app/src/trigger/init.mjs",
      compiledRunWorkerPath: "/app/.trigger/worker/run-worker",
      compileCacheDir: "/app/.trigger/compile-cache",
    });
  });

  // characterization: the optional entry points stay unset rather than becoming /app/
  it("leaves the optional output paths unset", () => {
    const manifest = {
      ...rest,
      files: [],
      outputPath: destination,
      configPath: out("trigger.config.mjs"),
      runWorkerEntryPoint: out("run-worker.mjs"),
      indexWorkerEntryPoint: out("index-worker.mjs"),
    } as unknown as BuildManifest;

    // toEqual fails on any key the expected object lacks unless its value is undefined
    expect(rewriteBuildManifestPaths(manifest, destination)).toEqual({
      ...rest,
      files: [],
      outputPath: "/app/",
      configPath: "/app/trigger.config.mjs",
      runWorkerEntryPoint: "/app/run-worker.mjs",
      indexWorkerEntryPoint: "/app/index-worker.mjs",
    });
  });
});

describe("skillsDiscoveryEnv", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // characterization: deploy (no skillsEnv) gives skill discovery the CLI's env plus envVars, and
  // an env var wins over the CLI's value of the same name
  it("defaults to the CLI's environment with envVars over it", () => {
    vi.stubEnv("TRIGGER_TEST_CLI_ONLY", "cli");
    vi.stubEnv("TRIGGER_TEST_SHARED", "cli");

    const env = skillsDiscoveryEnv({
      envVars: { TRIGGER_TEST_SHARED: "env-var", TRIGGER_TEST_ENV_VAR_ONLY: "env-var" },
    });

    expect(env).toMatchObject({
      PATH: process.env.PATH,
      TRIGGER_TEST_CLI_ONLY: "cli",
      TRIGGER_TEST_SHARED: "env-var",
      TRIGGER_TEST_ENV_VAR_ONLY: "env-var",
    });
  });

  // Catches: trigger build's skill discovery seeing the CLI's own environment (its credentials)
  it("uses skillsEnv as the whole environment when given", () => {
    vi.stubEnv("TRIGGER_TEST_CLI_ONLY", "cli");
    const skillsEnv = { PATH: "/bin", TRIGGER_TEST_SHARED: "skills" };

    const env = skillsDiscoveryEnv({ skillsEnv, envVars: { TRIGGER_TEST_SHARED: "env-var" } });

    expect(env).toEqual(skillsEnv);
  });
});

describe("rewriteOutputPath", () => {
  it("defaults to the host platform's path semantics", () => {
    const out = join(sep, "tmp", "out");
    expect(rewriteOutputPath(out, join(out, "src", "a b.mjs"))).toBe("/app/src/a b.mjs");
  });

  it("maps a bundled file to its /app path on posix", () => {
    expect(rewriteOutputPath("/tmp/out", "/tmp/out/src/trigger/a.mjs", posix)).toBe(
      "/app/src/trigger/a.mjs"
    );
  });

  it("uses forward slashes and keeps spaces and non-ASCII characters on windows", () => {
    const out = "C:\\Users\\me\\AppData\\Local\\Temp\\trigger-build";
    const file = `${out}\\Documents\\DATEN VORBEREITUNG FÜR AUKTIONEN\\trigger.config.mjs`;

    expect(rewriteOutputPath(out, file, win32)).toBe(
      "/app/Documents/DATEN VORBEREITUNG FÜR AUKTIONEN/trigger.config.mjs"
    );
  });

  it("tolerates mixed separators and drive letter case on windows", () => {
    expect(
      rewriteOutputPath("c:\\Users\\me\\out", "C:/Users/me/out/Trigger Demo/index.mjs", win32)
    ).toBe("/app/Trigger Demo/index.mjs");
  });
});

describe("writeContainerfile", () => {
  // Catches: a task file left out of the compiled worker, which then can't import it, the
  // compile running before build extension commands that generate files it bundles, or embedded
  // files renamed to .js so the import.meta banner points at a file that isn't on disk
  it("compiles every module the run worker imports, after the build commands", async () => {
    const outputPath = await mkdtemp(join(tmpdir(), "trigger-containerfile-"));

    try {
      await writeContainerfile(outputPath, {
        runtime: "bun-1.4",
        runControllerEntryPoint: "/app/run-controller.mjs",
        indexControllerEntryPoint: "/app/index-controller.mjs",
        runWorkerEntryPoint: "/app/run-worker.mjs",
        configPath: "/app/trigger.config.mjs",
        initEntryPoint: "/app/src/trigger/init.mjs",
        files: [
          { entry: "src/trigger/a.ts", out: "/app/src/trigger/a.mjs" },
          { entry: "src/trigger/b.ts", out: "/app/src/trigger/b.mjs" },
        ],
        compiledRunWorkerPath: "/app/.trigger/worker/run-worker",
        build: { commands: ["generate-client"] },
      } as unknown as BuildManifest);

      const containerfile = await readFile(join(outputPath, "Containerfile"), "utf8");
      const compileLine = containerfile.split("\n").find((line) => line.includes('"--compile"'));

      expect(compileLine).toBeDefined();
      const args = JSON.parse(compileLine!.slice("RUN ".length)) as string[];
      expect(args).toEqual(
        expect.arrayContaining([
          "--entry-naming=[dir]/[name].mjs",
          "--outfile=/app/.trigger/worker/run-worker",
          "/app/run-worker.mjs",
          "/app/trigger.config.mjs",
          "/app/src/trigger/init.mjs",
          "/app/src/trigger/a.mjs",
          "/app/src/trigger/b.mjs",
        ])
      );
      expect(containerfile.indexOf("RUN generate-client")).toBeGreaterThan(-1);
      expect(containerfile.indexOf("RUN generate-client")).toBeLessThan(
        containerfile.indexOf(compileLine!)
      );
    } finally {
      await rm(outputPath, { recursive: true, force: true });
    }
  });

  // characterization: the Containerfile deploy writes for a bundle, byte for byte, as it was before
  // trigger build --image read the same options through containerfileOptions
  it.each([
    {
      runtime: "node",
      sha256: "af520ec6aec4ab88683adb00a3d1e4038fe0635134182d806bec1d92fa7a5403",
      manifest: { compileCacheDir: "/app/.trigger/compile-cache" },
    },
    {
      runtime: "bun",
      sha256: "2e9b518686c3ea153c83761a6e2e240135a2d7b616a0794310e23906a5dd8169",
      manifest: {},
    },
    {
      runtime: "bun-1.4",
      sha256: "b591366c04c9a57393733c0e347ca45f3fe920b80e80c0f6aab66e8f800501b1",
      manifest: {
        initEntryPoint: "/app/src/trigger/init.mjs",
        compiledRunWorkerPath: "/app/.trigger/worker/run-worker",
      },
    },
  ])(
    "keeps deploy's Containerfile for a $runtime bundle",
    async ({ runtime, sha256, manifest }) => {
      const outputPath = await mkdtemp(join(tmpdir(), "trigger-containerfile-"));

      try {
        await writeContainerfile(outputPath, {
          runtime,
          runControllerEntryPoint: "/app/run-controller.mjs",
          indexControllerEntryPoint: "/app/index-controller.mjs",
          runWorkerEntryPoint: "/app/run-worker.mjs",
          configPath: "/app/trigger.config.mjs",
          files: [{ entry: "src/trigger/a.ts", out: "/app/src/trigger/a.mjs" }],
          build: {
            env: { BUILD_VAR: "x" },
            commands: ["node node_modules/prisma/build/index.js generate"],
          },
          image: { pkgs: ["ffmpeg"], instructions: ["RUN echo image-instruction"] },
          ...manifest,
        } as unknown as BuildManifest);

        const containerfile = await readFile(join(outputPath, "Containerfile"));
        expect(createHash("sha256").update(containerfile).digest("hex")).toBe(sha256);
      } finally {
        await rm(outputPath, { recursive: true, force: true });
      }
    }
  );
});
