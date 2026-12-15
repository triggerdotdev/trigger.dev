import type { BuildManifest, BuildRuntime } from "@trigger.dev/core/v3/schemas";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateContainerfile, type GenerateContainerfileOptions } from "../deploy/buildImage.js";
import {
  buildEnvLeftOut,
  buildLocalImage,
  localImageBuildArgs,
  localImageContainerfileOptions,
  localImageWarnings,
  GENERATE_ENV_SECRET_PREFIX,
  IMAGE_INDEX_ENV_SECRET,
  IMAGE_INDEX_SCRIPT,
  imageBuildError,
  imageBuildFailureOutput,
  indexedTaskCount,
  LocalImageError,
  prismaGenerateEnv,
} from "./localImage.js";
import {
  INDEX_ERROR_MARKER,
  indexErrorLine,
  MAX_INDEX_ERROR_LINE_LENGTH,
} from "./indexErrorLine.js";

// What prisma's extension adds with `migrate: true` (packages/build/src/extensions/prisma.ts):
// the --env-file's DATABASE_URL in build.env, and migrate deploy before generate
const DATABASE_URL = ["postgres://user", "pw@db.example:5432/app"].join(":");

function deployOptions(runtime: BuildRuntime): GenerateContainerfileOptions {
  const binary = runtime.startsWith("bun") ? "bun" : "node";

  return {
    runtime,
    build: {
      env: { DATABASE_URL },
      commands: [
        `${binary} node_modules/prisma/build/index.js migrate deploy`,
        `${binary} node_modules/prisma/build/index.js generate`,
      ],
    },
    image: undefined,
    indexScript: "/app/src/entryPoints/managed-index-controller.mjs",
    entrypoint: "/app/src/entryPoints/managed-run-controller.mjs",
  };
}

// prisma's legacy mode sets its direct URL names even when unset (packages/build/src/extensions/prisma.ts),
// despite the manifest type
const prismaLegacyEnv = {
  DATABASE_URL,
  DIRECT_URL: undefined,
  DIRECT_DATABASE_URL: undefined,
} as unknown as Record<string, string>;

async function checkContainerfile(runtime: BuildRuntime) {
  return generateContainerfile(localImageContainerfileOptions(deployOptions(runtime), []));
}

describe("localImageContainerfileOptions", () => {
  // Catches: trigger build --image migrating the --env-file's database, or baking its URL into
  // the image as a build arg
  it.each(["node", "bun"] as BuildRuntime[])(
    "never migrates and never takes build env on %s",
    async (runtime) => {
      const containerfile = await checkContainerfile(runtime);

      expect(containerfile).not.toContain("migrate deploy");
      expect(containerfile).toContain("node_modules/prisma/build/index.js generate");
      expect(containerfile).not.toContain("DATABASE_URL");
      expect(containerfile).not.toContain(DATABASE_URL);
    }
  );

  // Catches: the image's index step calling the API (getEnvironmentVariables, failDeployment) or
  // declaring the deploy's credentials
  it.each(["node", "bun"] as BuildRuntime[])("indexes without the API on %s", async (runtime) => {
    const containerfile = await checkContainerfile(runtime);

    expect(containerfile).not.toContain("managed-index-controller");
    expect(containerfile).not.toMatch(/TRIGGER_SECRET_KEY|TRIGGER_API_URL/);
    const indexRun = containerfile.split("\n").find((line) => line.includes(IMAGE_INDEX_SCRIPT));
    // Readable by the stage's non-root user: a secret mount is root-only by default
    expect(indexRun).toMatch(
      new RegExp(`^RUN --mount=type=secret,id=${IMAGE_INDEX_ENV_SECRET},mode=0444 \\[`)
    );
    expect(indexRun).toContain(`"/run/secrets/${IMAGE_INDEX_ENV_SECRET}"`);
  });

  // characterization: the --image Containerfile, byte for byte, as it was while the index step's
  // secret mount still lived in deploy's buildImage.ts
  it.each([
    { runtime: "node", sha256: "a5c478c3d211665e2d1bbba32b13c52da84cc6977bb8c347154275db92b9f82d" },
    { runtime: "bun", sha256: "21a500d26dde99dae02086f048ce5a910ee7a2505eb97bb661841c6a49d1cb84" },
    {
      runtime: "bun-1.4",
      sha256: "55e00b590e97b74cc477f6ad27765ab757afb5e8aa1ff47ee8ce408b92038770",
    },
  ] as { runtime: BuildRuntime; sha256: string }[])(
    "keeps the --image Containerfile for a $runtime bundle",
    async ({ runtime, sha256 }) => {
      const containerfile = await generateContainerfile(
        localImageContainerfileOptions(deployOptions(runtime), ["DATABASE_URL"])
      );

      expect(createHash("sha256").update(containerfile).digest("hex")).toBe(sha256);
    }
  );
});

describe("prisma generate's build env", () => {
  const DIRECT_URL = ["postgres://user", "pw@direct.example:5432/app"].join(":");
  const build = {
    env: { DATABASE_URL, DIRECT_URL, FROM_ANOTHER_EXTENSION: "x" },
    commands: [
      "node node_modules/prisma/build/index.js migrate deploy",
      "node node_modules/prisma/build/index.js generate --schema=./prisma/schema.prisma --sql",
      "node scripts/other-build-step.js",
    ],
  };

  // Catches: a value deploy resolved outside the --env-file reaching the image build, a name the
  // --env-file left blank mounted as empty, a variable outside build.env handed to prisma generate,
  // or a custom directUrlEnvVarName (here DATABASE_URL_UNPOOLED) left out, so generate --sql fails
  it("takes every build env name the --env-file has a value for, with the --env-file's values", () => {
    expect(
      prismaGenerateEnv(
        {
          ...build,
          env: {
            ...build.env,
            DIRECT_DATABASE_URL: "x",
            DATABASE_URL_UNPOOLED: "x",
            CODEGEN_TOKEN: "x",
          },
        },
        {
          DATABASE_URL: "postgres://from-env-file",
          DIRECT_URL: "",
          DIRECT_DATABASE_URL: "postgres://direct-from-env-file",
          DATABASE_URL_UNPOOLED: "postgres://unpooled",
          CODEGEN_TOKEN: "codegen-token",
          NOT_IN_BUILD_ENV: "y",
        }
      )
    ).toEqual({
      CODEGEN_TOKEN: "codegen-token",
      DATABASE_URL: "postgres://from-env-file",
      DATABASE_URL_UNPOOLED: "postgres://unpooled",
      DIRECT_DATABASE_URL: "postgres://direct-from-env-file",
    });
  });

  // Catches: a name prisma's legacy mode leaves unset in build.env (deploy sets only string values)
  // mounted from the --env-file
  it("takes no build env name without a string value", () => {
    expect(
      prismaGenerateEnv(
        {
          env: prismaLegacyEnv,
          commands: ["node node_modules/prisma/build/index.js generate"],
        },
        { DATABASE_URL: "postgres://from-env-file", DIRECT_URL: "postgres://direct" }
      )
    ).toEqual({ DATABASE_URL: "postgres://from-env-file" });
  });

  // Catches: the --env-file's URL written to a secret file and handed to a build that runs no
  // prisma generate
  it("takes nothing without a prisma generate command", () => {
    expect(
      prismaGenerateEnv(
        { env: { DATABASE_URL }, commands: ["node scripts/codegen.js"] },
        { DATABASE_URL: "postgres://from-env-file" }
      )
    ).toEqual({});
  });

  // Catches: prisma generate --sql (TypedSQL) without a database URL under --image, or the URL
  // reaching the image as a build arg, an ENV or a layer
  it.each(["node", "bun"] as BuildRuntime[])(
    "mounts them as secret env on the generate step only, on %s",
    async (runtime) => {
      const containerfile = await generateContainerfile(
        localImageContainerfileOptions({ ...deployOptions(runtime), build }, [
          "DATABASE_URL",
          "DIRECT_URL",
        ])
      );
      const runLines = containerfile.split("\n").filter((line) => line.startsWith("RUN "));

      expect(runLines).toContain(
        `RUN --mount=type=secret,id=${GENERATE_ENV_SECRET_PREFIX}DATABASE_URL,env=DATABASE_URL --mount=type=secret,id=${GENERATE_ENV_SECRET_PREFIX}DIRECT_URL,env=DIRECT_URL node node_modules/prisma/build/index.js generate --schema=./prisma/schema.prisma --sql`
      );
      expect(runLines).toContain("RUN node scripts/other-build-step.js");
      expect(containerfile).not.toMatch(/^(ARG|ENV) (DATABASE_URL|DIRECT_URL)/m);
      expect(containerfile).not.toContain(DATABASE_URL);
      expect(containerfile).not.toContain(DIRECT_URL);
    }
  );

  it("leaves the generate step as deploy writes it without any", async () => {
    const containerfile = await generateContainerfile(
      localImageContainerfileOptions({ ...deployOptions("node"), build }, [])
    );

    expect(containerfile).toContain(
      "\nRUN node node_modules/prisma/build/index.js generate --schema=./prisma/schema.prisma --sql\n"
    );
    expect(containerfile).not.toContain(GENERATE_ENV_SECRET_PREFIX);
  });
});

describe("localImageWarnings", () => {
  // Catches: dropping the migration or an extension's build env without telling the user, or
  // printing a build env value
  it("names what the image leaves out, never a value", () => {
    const warnings = localImageWarnings(deployOptions("node").build, []).join("\n");

    expect(warnings).toContain("migrate deploy");
    expect(warnings).toContain("DATABASE_URL");
    expect(warnings).not.toContain(DATABASE_URL);
  });

  // Catches: a build env var given to prisma generate alone, while deploy gives it to the install
  // and every build command, reported as passed (or not reported at all)
  it("names the vars only prisma generate got, and the vars nothing got", () => {
    const build = {
      env: { DATABASE_URL, CODEGEN_TOKEN: "codegen-token", NOT_IN_ENV_FILE: "x" },
      commands: ["node node_modules/prisma/build/index.js generate", "node scripts/codegen.js"],
    };
    const generateEnvNames = Object.keys(
      prismaGenerateEnv(build, { DATABASE_URL, CODEGEN_TOKEN: "codegen-token" })
    );

    expect(generateEnvNames).toEqual(["CODEGEN_TOKEN", "DATABASE_URL"]);
    expect(localImageWarnings(build, generateEnvNames)).toEqual([
      "Build env vars from extensions were passed to prisma generate only: CODEGEN_TOKEN, DATABASE_URL.",
      "Build env vars from extensions weren't passed to the image: NOT_IN_ENV_FILE.",
    ]);
  });

  it("names every build env var as left out without a prisma generate command", () => {
    const build = {
      env: { DATABASE_URL, CODEGEN_TOKEN: "codegen-token" },
      commands: ["node scripts/codegen.js"],
    };
    const generateEnvNames = Object.keys(
      prismaGenerateEnv(build, { DATABASE_URL, CODEGEN_TOKEN: "codegen-token" })
    );

    expect(generateEnvNames).toEqual([]);
    expect(localImageWarnings(build, generateEnvNames)).toEqual([
      "Build env vars from extensions weren't passed to the image: CODEGEN_TOKEN, DATABASE_URL.",
    ]);
  });

  // Catches: nearly every prisma project told its unset direct URL names weren't passed, when
  // deploy wouldn't pass them either
  it("names only build env vars with a string value", () => {
    const build = {
      env: prismaLegacyEnv,
      commands: ["node node_modules/prisma/build/index.js generate"],
    };

    expect(
      localImageWarnings(build, Object.keys(prismaGenerateEnv(build, { DATABASE_URL })))
    ).toEqual([
      "Build env vars from extensions were passed to prisma generate only: DATABASE_URL.",
    ]);
  });

  it("has nothing to say about a project without either", () => {
    expect(
      localImageWarnings({ commands: ["node node_modules/prisma/build/index.js generate"] }, [])
    ).toEqual([]);
  });
});

function buildArgValues(args: string[]) {
  return Object.fromEntries(
    args
      .flatMap((arg, index) => (args[index - 1] === "--build-arg" ? [arg] : []))
      .map((arg) => arg.split(/=(.*)/s).slice(0, 2))
  );
}

function secretArgs(args: string[]) {
  return args.filter((_arg, index) => args[index - 1] === "--secret");
}

describe("localImageBuildArgs", () => {
  const argsOptions = {
    builder: "trigger",
    tag: "trigger-build:0123456789ab",
    contentHash: "0123456789abcdef",
    projectRef: "proj_example",
    branch: undefined,
    envSecretFile: "/tmp/trigger-build-env.json",
    generateEnvFiles: {},
    rerunBuildStage: false,
    metadataFile: "/tmp/trigger-build-metadata.json",
  };
  const args = localImageBuildArgs(argsOptions);

  // Catches: an image check that pushes, or exports anywhere but the local Docker
  it("loads the image locally and never pushes", () => {
    expect(args.slice(0, 2)).toEqual(["buildx", "build"]);
    expect(args).toContain("--load");
    expect(args.join(" ")).not.toMatch(/--push|push=true|type=registry|--output/);
    expect(args[args.indexOf("--tag") + 1]).toBe("trigger-build:0123456789ab");
    expect(args[args.indexOf("--builder") + 1]).toBe("trigger");
  });

  // Catches: a credential or the API URL reaching the image, or a real-looking deployment id
  it("passes placeholder deployment args and no credential", () => {
    expect(buildArgValues(args)).toEqual({
      SOURCE_DATE_EPOCH: "0",
      TRIGGER_PROJECT_ID: "trigger-build",
      TRIGGER_DEPLOYMENT_ID: "trigger-build",
      TRIGGER_DEPLOYMENT_VERSION: "trigger-build",
      TRIGGER_CONTENT_HASH: "0123456789abcdef",
      TRIGGER_PROJECT_REF: "proj_example",
      TRIGGER_PREVIEW_BRANCH: "",
    });
  });

  // Catches: the --env-file values passed as build args (kept in the image's history), or an index
  // result reused from the cache after the env changed
  it("hands the index env over as a build secret and always reruns the index", () => {
    expect(secretArgs(args)).toEqual([
      `id=${IMAGE_INDEX_ENV_SECRET},src=/tmp/trigger-build-env.json`,
    ]);
    expect(args[args.indexOf("--no-cache-filter") + 1]).toBe("indexer");
  });

  // Catches: prisma generate's database URLs passed as build args, or not passed at all
  it("hands prisma generate's env over as one build secret per variable", () => {
    const withGenerateEnv = localImageBuildArgs({
      ...argsOptions,
      generateEnvFiles: { DATABASE_URL: "/tmp/work/generate-DATABASE_URL" },
    });

    expect(secretArgs(withGenerateEnv)).toEqual([
      `id=${IMAGE_INDEX_ENV_SECRET},src=/tmp/trigger-build-env.json`,
      `id=${GENERATE_ENV_SECRET_PREFIX}DATABASE_URL,src=/tmp/work/generate-DATABASE_URL`,
    ]);
    expect(buildArgValues(withGenerateEnv)).toEqual(buildArgValues(args));
  });
});

// As buildx --progress plain prints them (a failed index step, from the index-throws e2e fixture)
const INDEX_STEP_FAILED = [
  '#26 [indexer 2/2] RUN --mount=type=secret,id=trigger-build-env,mode=0444 [ "node", "/app/trigger-build-index.mjs", "/run/secrets/trigger-build-env" ]',
  "#26 3.910 Failed to index the bundle {",
  '#26 ERROR: process "node /app/trigger-build-index.mjs /run/secrets/trigger-build-env" did not complete successfully: exit code: 1',
  'ERROR: failed to build: failed to solve: process "node /app/trigger-build-index.mjs /run/secrets/trigger-build-env" did not complete successfully: exit code: 1',
];
const INSTALL_STEP_FAILED = [
  "#14 [build 4/8] RUN npm i --no-audit --no-fund --no-save --no-package-lock",
  "#14 2.101 npm error code E404",
  '#14 ERROR: process "/bin/sh -c npm i --no-audit --no-fund --no-save --no-package-lock" did not complete successfully: exit code: 1',
  'ERROR: failed to build: failed to solve: process "/bin/sh -c npm i --no-audit --no-fund --no-save --no-package-lock" did not complete successfully: exit code: 1',
];
const DAEMON_UNREACHABLE = [
  "ERROR: Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
];
// As the docker CLI prints it without the buildx plugin
const BUILDX_MISSING = ["docker: 'buildx' is not a docker command.", "See 'docker --help'"];

const GENERATE_STEP_FAILED = [
  `#15 [build 5/8] RUN --mount=type=secret,id=${GENERATE_ENV_SECRET_PREFIX}DATABASE_URL,env=DATABASE_URL node node_modules/prisma/build/index.js generate --sql`,
  "#15 2.310 Error: P1001: Can't reach database server",
  '#15 ERROR: process "/bin/sh -c node node_modules/prisma/build/index.js generate --sql" did not complete successfully: exit code: 1',
  'ERROR: failed to build: failed to solve: process "/bin/sh -c node node_modules/prisma/build/index.js generate --sql" did not complete successfully: exit code: 1',
];
const NOTHING_LEFT_OUT = { index: [], generate: [], other: [] };

// A task file that throws at import, as the index step prints it in buildx --progress plain: the
// step's log, then buildx's summary of the failed step
const BROKEN_IMPORT_ERROR_LINE = indexErrorLine({
  name: "TaskIndexingImportError",
  message: "There was an error importing task files",
  stack: JSON.stringify([
    {
      message: "rl-case-a: this task file throws when it's imported",
      file: "src/trigger/broken-import.ts",
      stack:
        "Error: rl-case-a: this task file throws when it's imported\n    at file:///src/trigger/broken-import.ts:3:7",
      name: "Error",
    },
  ]),
  stderr: "",
});
const INDEX_COMMAND = "node /app/trigger-build-index.mjs /run/secrets/trigger-build-env";
const INDEX_RUN = `RUN --mount=type=secret,id=trigger-build-env,mode=0444 [ "node", "/app/trigger-build-index.mjs", "/run/secrets/trigger-build-env" ]`;
const BROKEN_IMPORT_LOG = [
  "#22 [build 7/7] RUN mkdir -p node_modules",
  "#22 DONE 0.1s",
  "",
  `#25 [indexer 2/2] ${INDEX_RUN}`,
  "#25 6.478 Failed to index the bundle: There was an error importing task files",
  "#25 6.478 x rl-case-a: this task file throws when it's imported in src/trigger/broken-import.ts",
  `#25 6.478 ${BROKEN_IMPORT_ERROR_LINE}`,
  `#25 ERROR: process "${INDEX_COMMAND}" did not complete successfully: exit code: 1`,
  "------",
  ` > [indexer 2/2] ${INDEX_RUN}:`,
  "6.478 Failed to index the bundle: There was an error importing task files",
  "6.478 x rl-case-a: this task file throws when it's imported in src/trigger/broken-import.ts",
  `6.478 ${BROKEN_IMPORT_ERROR_LINE}`,
  "------",
  "Containerfile:286",
  "--------------------",
  ` 286 | >>> ${INDEX_RUN}`,
  "--------------------",
  `ERROR: failed to build: failed to solve: process "${INDEX_COMMAND}" did not complete successfully: exit code: 1`,
];

describe("imageBuildError", () => {
  // Catches: an index failure (a task file that throws at import) reported as a Docker problem
  it("names the index step, and sends the user to the log rather than to Docker", () => {
    const error = imageBuildError(INDEX_STEP_FAILED, NOTHING_LEFT_OUT);

    expect(error.message).toBe("Indexing failed in the image build");
    expect(error.hint).not.toContain("needs Docker");
    expect(error.logs).toBe(INDEX_STEP_FAILED.join("\n"));
  });

  it("keeps the Docker hint off any other step that ran and failed", () => {
    const error = imageBuildError(INSTALL_STEP_FAILED, NOTHING_LEFT_OUT);

    expect(error.message).toBe("A step of the image build failed");
    expect(error.hint).not.toContain("needs Docker");
  });

  // Catches: a step that fails for want of a build env var deploy would have given it, with
  // nothing saying --image left the var out (or a value printed)
  it.each([
    {
      step: "install",
      logs: INSTALL_STEP_FAILED,
      names: "CODEGEN_TOKEN, DATABASE_URL, EMPTY_IN_ENV_FILE, NOT_IN_ENV_FILE",
    },
    {
      step: "prisma generate",
      logs: GENERATE_STEP_FAILED,
      names: "EMPTY_IN_ENV_FILE, NOT_IN_ENV_FILE",
    },
    // The index step's row moved to the output test at the end of this file: its failure saves the
    // log, so the output, not the hint, says where the log is
  ])("names the build env vars the failed $step step didn't get", ({ logs, names }) => {
    const build = {
      env: {
        ...prismaLegacyEnv,
        CODEGEN_TOKEN: "codegen-token",
        EMPTY_IN_ENV_FILE: "x",
        NOT_IN_ENV_FILE: "x",
      },
      commands: [
        "node node_modules/prisma/build/index.js generate --sql",
        "node scripts/codegen.js",
      ],
    };
    const envVars = { DATABASE_URL, CODEGEN_TOKEN: "codegen-token", EMPTY_IN_ENV_FILE: "" };
    const generateEnvNames = Object.keys(prismaGenerateEnv(build, envVars));

    const error = imageBuildError(logs, buildEnvLeftOut(build, envVars, generateEnvNames));

    expect(error.hint).toBe(
      `--image ran this step without these build env vars from extensions, which deploy passes it: ${names}. Pass --log-level debug for the whole build log.`
    );
  });

  it.each([[DAEMON_UNREACHABLE], [BUILDX_MISSING]])(
    "points at Docker when it isn't usable",
    (logs) => {
      const error = imageBuildError(logs, NOTHING_LEFT_OUT);

      expect(error.message).toBe("The image build failed");
      expect(error.hint).toContain("--image needs Docker with buildx");
    }
  );

  // Catches: a --tag Docker refuses sent to check its Docker install, when the log's last line
  // already says what's wrong
  it.each([
    ['ERROR: failed to build: invalid tag "BAD:x": repository name must be lowercase'],
    ['ERROR: failed to build: invalid tag "bad::x": invalid reference format'],
  ])("sends any other failure to the log, as for %s", (line) => {
    const error = imageBuildError([line], NOTHING_LEFT_OUT);

    expect(error.message).toBe("The image build failed");
    expect(error.hint).not.toContain("needs Docker");
    expect(error.logs).toBe(line);
  });
});

// POSIX only: the stand-in docker is a shell script
describe.skipIf(process.platform === "win32")("indexedTaskCount", () => {
  let fakeDockerDir: string | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (fakeDockerDir) {
      await rm(fakeDockerDir, { recursive: true, force: true });
    }
  });

  // Catches: the container clean-up failing in `finally` and replacing the error that says why
  // the index couldn't be read
  it("reports docker cp's failure even when removing the container fails too", async () => {
    fakeDockerDir = await mkdtemp(join(tmpdir(), "trigger-build-fake-docker-"));
    await writeFile(
      join(fakeDockerDir, "docker"),
      [
        "#!/bin/sh",
        'case "$1" in',
        "  create) echo fake-container ;;",
        "  cp) echo 'no index.json in the image' >&2; exit 1 ;;",
        "  rm) echo 'the daemon went away' >&2; exit 1 ;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 }
    );
    vi.stubEnv("PATH", `${fakeDockerDir}${delimiter}${process.env.PATH ?? ""}`);

    await expect(indexedTaskCount("trigger-build-test:unit", fakeDockerDir)).rejects.toMatchObject({
      message: "docker cp failed",
      logs: expect.stringContaining("no index.json in the image"),
    });
  });

  // Catches: a failure after the image built, when Docker plainly works, sent to check the Docker
  // install rather than to the log
  it.each([
    ["create", "  create) echo 'no such image' >&2; exit 1 ;;"],
    [
      "cp",
      "  create) echo fake-container ;;\n  cp) echo 'no index.json in the image' >&2; exit 1 ;;",
    ],
  ])("sends a docker %s failure to the log, not to Docker", async (command, cases) => {
    fakeDockerDir = await mkdtemp(join(tmpdir(), "trigger-build-fake-docker-"));
    await writeFile(
      join(fakeDockerDir, "docker"),
      ["#!/bin/sh", 'case "$1" in', cases, "esac", ""].join("\n"),
      { mode: 0o755 }
    );
    vi.stubEnv("PATH", `${fakeDockerDir}${delimiter}${process.env.PATH ?? ""}`);

    const error = await indexedTaskCount("trigger-build-test:unit", fakeDockerDir).catch(
      (error: unknown) => error
    );

    expect(error).toBeInstanceOf(LocalImageError);
    expect(error).toMatchObject({ message: `docker ${command} failed` });
    expect((error as LocalImageError).hint).not.toContain("needs Docker");
  });
});

const FAKE_BUILDER = "trigger-build-test-unit";
// The image's config digest, its id on Docker's classic image store
const FAKE_IMAGE_ID = `sha256:${"0f".repeat(32)}`;
// The image's manifest digest, its id on Docker's containerd image store
const FAKE_MANIFEST_DIGEST = `sha256:${"a1".repeat(32)}`;
const FAKE_TAG = "trigger-build-test:unit";

// Stands in for docker on PATH and records, into $FAKE_DOCKER_RECORD, each call's arguments, the
// Containerfile, the index step's script and each --secret it was given, with a copy of the
// secret's file by position (ids differing only in case would share a file on a case-insensitive
// disk): the CLI removes the files after. Its build writes $FAKE_DOCKER_METADATA to the
// --metadata-file, when set, prints the file $FAKE_DOCKER_BUILD_LOG names and fails, when set, and `image inspect --format {{.Id}} <digest>` finds only the digests
// in $FAKE_DOCKER_IMAGES, as Docker does. The `hang` pattern's call writes its pid to
// $FAKE_DOCKER_RECORD/hung.pid and never returns.
async function writeRecordingDocker(dir: string, hang?: string) {
  await writeFile(
    join(dir, "docker"),
    [
      "#!/bin/sh",
      'echo "$*" >> "$FAKE_DOCKER_RECORD/calls"',
      'case "$1 $2" in',
      ...(hang ? [`  ${hang}) echo $$ > "$FAKE_DOCKER_RECORD/hung.pid"; exec sleep 30 ;;`] : []),
      `  "buildx ls") echo ${FAKE_BUILDER} ;;`,
      '  "buildx build")',
      '    cp Containerfile "$FAKE_DOCKER_RECORD/Containerfile"',
      `    cp ${IMAGE_INDEX_SCRIPT} "$FAKE_DOCKER_RECORD/${IMAGE_INDEX_SCRIPT}"`,
      "    n=0",
      "    previous=",
      '    for arg in "$@"; do',
      '      case "$arg" in',
      "        id=*,src=*)",
      '          echo "$arg" >> "$FAKE_DOCKER_RECORD/secrets"',
      '          cp "${arg#*,src=}" "$FAKE_DOCKER_RECORD/secret-$n"',
      "          n=$((n + 1)) ;;",
      "      esac",
      '      if [ "$previous" = --metadata-file ] && [ -n "$FAKE_DOCKER_METADATA" ]; then',
      '        printf %s "$FAKE_DOCKER_METADATA" > "$arg"',
      "      fi",
      '      previous="$arg"',
      "    done",
      '    if [ -n "$FAKE_DOCKER_BUILD_LOG" ]; then cat "$FAKE_DOCKER_BUILD_LOG" >&2; exit 1; fi ;;',
      '  "image inspect")',
      '    if [ -n "$FAKE_DOCKER_INSPECT_ERROR" ]; then echo "$FAKE_DOCKER_INSPECT_ERROR" >&2; exit 1; fi',
      "    for known in $FAKE_DOCKER_IMAGES; do",
      '      if [ "$known" = "$5" ]; then echo "$known"; exit 0; fi',
      "    done",
      '    echo "Error response from daemon: No such image: $5" >&2',
      "    exit 1 ;;",
      "  create*) echo fake-container ;;",
      `  cp*) echo '{"tasks":[{"id":"a-task"}]}' > "$3" ;;`,
      "esac",
      "exit 0",
      "",
    ].join("\n"),
    { mode: 0o755 }
  );
}

async function recordedLines(record: string, file: "calls" | "secrets") {
  return (await readFile(join(record, file), "utf8")).trim().split("\n");
}

// The copy the recording docker made of the file given as the secret `id`
async function recordedSecret(record: string, id: string) {
  const position = (await recordedLines(record, "secrets")).findIndex((secret) =>
    secret.startsWith(`id=${id},`)
  );
  expect(position, `no --secret id=${id}`).toBeGreaterThanOrEqual(0);

  return await readFile(join(record, `secret-${position}`), "utf8");
}

// POSIX only: the stand-in docker is a shell script
describe.skipIf(process.platform === "win32")("buildLocalImage", () => {
  let scratch: string | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (scratch) {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  const envVars = { DATABASE_URL, CODEGEN_TOKEN: "codegen-token-value" };

  async function recordDockerCalls(
    hang?: string,
    metadata = JSON.stringify({
      "containerimage.config.digest": FAKE_IMAGE_ID,
      "containerimage.digest": FAKE_MANIFEST_DIGEST,
    }),
    images = FAKE_IMAGE_ID
  ) {
    scratch = await mkdtemp(join(tmpdir(), "trigger-build-local-image-test-"));
    const record = join(scratch, "record");
    const bundleDir = join(scratch, "bundle");
    await Promise.all([mkdir(record), mkdir(bundleDir)]);
    await writeFile(join(bundleDir, "package.json"), "{}");
    await writeRecordingDocker(scratch, hang);
    vi.stubEnv("PATH", `${scratch}${delimiter}${process.env.PATH ?? ""}`);
    vi.stubEnv("FAKE_DOCKER_RECORD", record);
    vi.stubEnv("FAKE_DOCKER_METADATA", metadata);
    vi.stubEnv("FAKE_DOCKER_IMAGES", images);

    return { record, bundleDir };
  }

  function nodeManifest(build: BuildManifest["build"]) {
    return {
      runtime: "node",
      contentHash: "0123456789abcdef",
      runControllerEntryPoint: "src/entryPoints/managed-run-controller.mjs",
      indexControllerEntryPoint: "src/entryPoints/managed-index-controller.mjs",
      build,
      files: [],
    } as unknown as BuildManifest;
  }

  function buildWithTimeout(bundleDir: string) {
    return buildLocalImage({
      bundleDir,
      buildManifest: nodeManifest({ env: {}, commands: [] }),
      envVars: {},
      tag: FAKE_TAG,
      builder: FAKE_BUILDER,
      projectRef: "proj_example",
      branch: undefined,
      dockerStepTimeoutMs: 200,
    });
  }

  function isRunning(pid: number) {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  // Bounded: the process is gone once the kill reached it, or it never was
  async function hasExited(pid: number) {
    for (let attempt = 0; attempt < 100 && isRunning(pid); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return !isRunning(pid);
  }

  function hungDockerPid(record: string) {
    return readFile(join(record, "hung.pid"), "utf8").then(Number);
  }

  // So a failed case leaves no 30 s sleep behind
  async function killHungDocker(record: string) {
    const pid = await hungDockerPid(record).catch(() => undefined);
    if (pid !== undefined && isRunning(pid)) {
      process.kill(pid, "SIGKILL");
    }
  }

  // Catches: a Docker that stops answering after the image built holding trigger build forever,
  // or the hung docker process left running
  it.each([
    { hang: "image*", command: "docker image inspect" },
    { hang: "create*", command: "docker create" },
    { hang: "cp*", command: "docker cp" },
  ])("stops a $command that hangs, and says which step", async ({ hang, command }) => {
    const { record, bundleDir } = await recordDockerCalls(hang);

    try {
      const error = await buildWithTimeout(bundleDir).catch((error: unknown) => error);

      expect(error).toBeInstanceOf(LocalImageError);
      expect((error as LocalImageError).message).toContain(`${command} didn't finish in 0.2 s`);
      expect((error as LocalImageError).hint).toContain("docker info");
      expect(await hasExited(await hungDockerPid(record))).toBe(true);
    } finally {
      await killHungDocker(record);
    }
  });

  // Catches: a hung clean-up holding a build whose index was read, or replacing its result
  it("finishes the build when removing the index container hangs", async () => {
    const { record, bundleDir } = await recordDockerCalls("rm*");

    try {
      const image = await buildWithTimeout(bundleDir);

      expect(image).toMatchObject({ id: FAKE_IMAGE_ID, tasks: 1 });
      expect(await hasExited(await hungDockerPid(record))).toBe(true);
    } finally {
      await killHungDocker(record);
    }
  });

  // Catches: the id read through the tag, which another build sharing it can move between this
  // build's --load and the read, so the summary reports that build's id and tasks; and the config
  // digest taken for the id on the containerd image store, where docker create can't find it
  it.each([
    { store: "classic", images: FAKE_IMAGE_ID, id: FAKE_IMAGE_ID },
    { store: "containerd", images: FAKE_MANIFEST_DIGEST, id: FAKE_MANIFEST_DIGEST },
  ])(
    "reads the index from the image its build's metadata names on the $store image store, never through the tag",
    async ({ images, id }) => {
      const { record, bundleDir } = await recordDockerCalls(undefined, undefined, images);

      const image = await buildWithTimeout(bundleDir);

      expect(image.id).toBe(id);
      const calls = await recordedLines(record, "calls");
      const imageCalls = calls.filter((call) => /^(image|create) /.test(call));
      expect(imageCalls.filter((call) => call.includes(FAKE_TAG))).toEqual([]);
      const create = calls.filter((call) => call.startsWith("create "));
      expect(create).toHaveLength(1);
      expect(create[0]!.split(" ").at(-1)).toBe(id);
    }
  );

  // Catches: a Docker that fails to answer (daemon down, permission denied) reported as an image
  // that wasn't loaded, which sends the user to check their builder instead of Docker
  it("names Docker failing, not a missing image, when inspect fails for another reason", async () => {
    const { bundleDir } = await recordDockerCalls();
    vi.stubEnv(
      "FAKE_DOCKER_INSPECT_ERROR",
      "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"
    );

    const error = await buildWithTimeout(bundleDir).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(LocalImageError);
    expect((error as LocalImageError).message).toContain("Reading the built image's id");
    expect((error as LocalImageError).message).not.toContain("found no image");
    expect((error as LocalImageError).logs).toContain("Cannot connect to the Docker daemon");
    expect((error as LocalImageError).hint).not.toContain("docker buildx ls");
  });

  // Catches: a build Docker doesn't know by either digest falling back to the tag, or creating a
  // container from no image
  it("fails naming the step when Docker finds the image by neither digest", async () => {
    const { record, bundleDir } = await recordDockerCalls(undefined, undefined, "");

    const error = await buildWithTimeout(bundleDir).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(LocalImageError);
    expect((error as LocalImageError).message).toContain("Reading the built image's id");
    expect((error as LocalImageError).logs).toContain(`No such image: ${FAKE_MANIFEST_DIGEST}`);
    expect((error as LocalImageError).hint).toContain("docker buildx ls");
    const calls = await recordedLines(record, "calls");
    expect(calls.filter((call) => call.includes(FAKE_TAG) && !call.startsWith("buildx "))).toEqual(
      []
    );
    expect(calls.filter((call) => call.startsWith("create "))).toEqual([]);
  });

  // Catches: a buildx too old to write the metadata, or one that names the image some other way,
  // falling back to the tag, or creating a container from no image
  it.each([
    { name: "no metadata file", metadata: "" },
    { name: "neither digest", metadata: JSON.stringify({ "containerimage.name": FAKE_TAG }) },
    {
      name: "a config digest that isn't one",
      metadata: JSON.stringify({ "containerimage.config.digest": "latest" }),
    },
    {
      name: "a manifest digest that isn't one",
      metadata: JSON.stringify({ "containerimage.digest": "sha256:0f" }),
    },
    { name: "a metadata file that isn't JSON", metadata: "{" },
  ])("fails naming the step, with $name", async ({ metadata }) => {
    const { record, bundleDir } = await recordDockerCalls(undefined, metadata);

    const error = await buildWithTimeout(bundleDir).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(LocalImageError);
    expect((error as LocalImageError).message).toContain("Reading the built image's id");
    expect((error as LocalImageError).hint).toContain("newer docker buildx");
    const calls = await recordedLines(record, "calls");
    expect(calls.filter((call) => /^(image|create) /.test(call))).toEqual([]);
  });

  // Catches: a docker create that timed out leaving behind the container it went on to make, with
  // no id to remove it by
  it.each([
    { name: "once the index is read", hang: undefined },
    { name: "when docker create hangs", hang: "create*" },
  ])("removes the index container by the name it gave it, $name", async ({ hang }) => {
    const { record, bundleDir } = await recordDockerCalls(hang);

    try {
      const result = await buildWithTimeout(bundleDir).catch((error: unknown) => error);

      expect(result instanceof LocalImageError).toBe(hang !== undefined);
      const calls = await recordedLines(record, "calls");
      const create = calls.find((call) => call.startsWith("create "));
      const name = /^create --name (trigger-build-[0-9a-f]+) /.exec(create ?? "")?.[1];
      expect(name, create).toBeDefined();
      expect(calls).toContain(`rm -f ${name}`);
    } finally {
      await killHungDocker(record);
    }
  });

  // Catches: docker missing from PATH surfacing as a raw `spawn docker ENOENT`, with nothing
  // saying --image needs Docker
  it("says --image needs Docker when docker isn't on PATH", async () => {
    scratch = await mkdtemp(join(tmpdir(), "trigger-build-local-image-test-"));
    const binDir = join(scratch, "bin");
    const bundleDir = join(scratch, "bundle");
    await Promise.all([mkdir(binDir), mkdir(bundleDir)]);
    await symlink(process.execPath, join(binDir, "node"));
    vi.stubEnv("PATH", binDir);

    const error = await buildWithTimeout(bundleDir).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(LocalImageError);
    expect(error).toMatchObject({
      message: "docker isn't installed, or isn't on PATH",
      hint: expect.stringContaining("--image needs Docker"),
    });
  });

  // Catches: an --env-file name a secret mount can't carry (a `,` ends the mount's options, a `=`
  // or a newline splits it) breaking the image build, or reaching the index step's env, which
  // deploy's ARG and ENV lines could never set either
  it("passes only valid env var names to the image, and counts the rest", async () => {
    const { record, bundleDir } = await recordDockerCalls();
    const invalidNames = ["A=B", "LINE\nBREAK", "1LEADING_DIGIT", "ÜNICODE", "BAD,NAME"];

    const image = await buildLocalImage({
      bundleDir,
      buildManifest: nodeManifest({
        env: { DATABASE_URL, "BAD,NAME": "build-env-value" },
        commands: ["node node_modules/prisma/build/index.js generate"],
      }),
      envVars: {
        DATABASE_URL,
        _UNDERSCORE_1: "valid-value",
        ...Object.fromEntries(invalidNames.map((name) => [name, "invalid-name-value"])),
      },
      tag: "trigger-build-test:unit",
      builder: FAKE_BUILDER,
      projectRef: "proj_example",
      branch: undefined,
    });

    expect(JSON.parse(await recordedSecret(record, IMAGE_INDEX_ENV_SECRET))).toEqual({
      DATABASE_URL,
      _UNDERSCORE_1: "valid-value",
    });
    const secrets = await recordedLines(record, "secrets");
    expect(secrets.map((secret) => secret.split(",src=")[0])).toEqual([
      `id=${IMAGE_INDEX_ENV_SECRET}`,
      `id=${GENERATE_ENV_SECRET_PREFIX}DATABASE_URL`,
    ]);
    expect(image.warnings).toEqual([
      "--env-file variables left out of the image, as their names aren't valid environment variable names: 5.",
      "Build env vars from extensions were passed to prisma generate only: DATABASE_URL.",
      "Build env vars from extensions weren't passed to the image: BAD,NAME.",
    ]);
    expect(image.warnings.join("\n")).not.toContain("invalid-name-value");
  });

  // Catches: a prisma generate that got secret env reused from the build cache after the
  // --env-file's values changed: BuildKit leaves secret values out of its cache keys, and
  // `generate --sql` (TypedSQL) or a custom generator can read them. With no secret env, generate
  // reads only what's in the key.
  it.each([
    {
      name: "generate --sql with a database URL",
      command:
        "node node_modules/prisma/build/index.js generate --schema=./prisma/schema.prisma --sql",
      envVars: { DATABASE_URL },
      uncached: ["indexer", "build"],
    },
    {
      name: "generate --sql without a database URL",
      command: "node node_modules/prisma/build/index.js generate --sql",
      envVars: {},
      uncached: ["indexer"],
    },
    {
      name: "plain generate with a database URL",
      command: "node node_modules/prisma/build/index.js generate --schema=./prisma/schema.prisma",
      envVars: { DATABASE_URL },
      uncached: ["indexer", "build"],
    },
    {
      name: "no prisma generate",
      command: "node scripts/codegen.js --sql",
      envVars: { DATABASE_URL },
      uncached: ["indexer"],
    },
  ])("reruns the build stage only for $name", async ({ command, envVars, uncached }) => {
    const { record, bundleDir } = await recordDockerCalls();

    await buildLocalImage({
      bundleDir,
      buildManifest: nodeManifest({
        env: { DATABASE_URL: "set-by-the-extension" },
        commands: [command],
      }),
      envVars,
      tag: "trigger-build-test:unit",
      builder: FAKE_BUILDER,
      projectRef: "proj_example",
      branch: undefined,
    });

    const build = (await recordedLines(record, "calls")).find((call) =>
      call.startsWith("buildx build ")
    );
    const words = build?.split(" ") ?? [];
    const noCacheFilters = words.flatMap((word, i) =>
      words[i - 1] === "--no-cache-filter" ? [word] : []
    );
    expect(noCacheFilters).toEqual(uncached);
  });

  // Catches: a generate mount with no --secret behind it (buildx fails the build), a secret file
  // holding another variable's value (names differing only in case share a file on a
  // case-insensitive disk unless the files are named apart), a value handed to a build that runs
  // no prisma generate, or the --env-file values left on disk after the build
  it.each([
    {
      name: "with prisma generate",
      commands: ["node node_modules/prisma/build/index.js generate", "node scripts/codegen.js"],
      buildEnv: envVars,
      mounted: ["CODEGEN_TOKEN", "DATABASE_URL"],
      warning:
        "Build env vars from extensions were passed to prisma generate only: CODEGEN_TOKEN, DATABASE_URL.",
    },
    {
      name: "with names that differ only in case",
      commands: ["node node_modules/prisma/build/index.js generate"],
      buildEnv: { DB_URL: "upper-case-value", Db_Url: "mixed-case-value" },
      mounted: ["DB_URL", "Db_Url"],
      warning:
        "Build env vars from extensions were passed to prisma generate only: DB_URL, Db_Url.",
    },
    {
      name: "without prisma generate",
      commands: ["node scripts/codegen.js"],
      buildEnv: envVars,
      mounted: [],
      warning:
        "Build env vars from extensions weren't passed to the image: CODEGEN_TOKEN, DATABASE_URL.",
    },
  ])(
    "hands each generate mount its own secret file, $name",
    async ({ commands, buildEnv, mounted, warning }) => {
      const { record, bundleDir } = await recordDockerCalls();

      const image = await buildLocalImage({
        bundleDir,
        buildManifest: nodeManifest({ env: buildEnv, commands }),
        envVars: buildEnv,
        tag: "trigger-build-test:unit",
        builder: FAKE_BUILDER,
        projectRef: "proj_example",
        branch: undefined,
      });

      const containerfile = await readFile(join(record, "Containerfile"), "utf8");
      const mounts = [...containerfile.matchAll(/--mount=type=secret,id=([^,\s]+),env=(\w+)/g)].map(
        ([, id, name]) => ({ id: id!, name: name! })
      );
      expect(mounts.map(({ name }) => name)).toEqual(mounted);

      const secrets = await recordedLines(record, "secrets");
      expect(secrets.map((secret) => secret.split(",")[0])).toEqual([
        `id=${IMAGE_INDEX_ENV_SECRET}`,
        ...mounts.map(({ id }) => `id=${id}`),
      ]);
      for (const { id, name } of mounts) {
        expect(await recordedSecret(record, id), name).toBe(
          (buildEnv as Record<string, string>)[name]
        );
      }
      expect(JSON.parse(await recordedSecret(record, IMAGE_INDEX_ENV_SECRET))).toEqual(buildEnv);
      for (const secret of secrets) {
        expect(existsSync(secret.split(",src=")[1]!), secret).toBe(false);
      }

      // The index step runs from the bundle's install alone: no import of the CLI's own files
      const indexScript = await readFile(join(record, IMAGE_INDEX_SCRIPT), "utf8");
      expect(indexScript).toContain('"index.json"');
      expect(indexScript).not.toMatch(/\bfrom ["']\.\.?\//);

      expect(image).toMatchObject({ id: FAKE_IMAGE_ID, tasks: 1 });
      expect(image.warnings).toEqual([warning]);
    }
  );

  describe("a failed build's output", () => {
    const savedLogs: string[] = [];

    afterEach(async () => {
      for (const logPath of savedLogs.splice(0)) {
        await rm(dirname(logPath), { recursive: true, force: true });
      }
    });

    // The fake docker prints `log` as buildx's progress and fails; the CLI prints what this returns
    async function failedBuildOutput(log: string[]) {
      const { bundleDir } = await recordDockerCalls();
      const logFile = join(scratch!, "buildx.log");
      await writeFile(logFile, `${log.join("\n")}\n`);
      vi.stubEnv("FAKE_DOCKER_BUILD_LOG", logFile);

      const error = await buildWithTimeout(bundleDir).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(LocalImageError);

      const output = await imageBuildFailureOutput(error as LocalImageError, "unit");
      if (output.logPath) {
        savedLogs.push(output.logPath);
      }
      return output;
    }

    // Catches: an import error printed as the index step's JSON, twice, inside the build log's tail,
    // with the file name only inside an escaped stack string; or the error line read from the
    // step's log only, when buildx's summary of the failed step also has it
    it.each([
      { name: "from the step's log and buildx's summary", log: BROKEN_IMPORT_LOG },
      {
        name: "from buildx's summary alone",
        log: BROKEN_IMPORT_LOG.filter(
          (line) => !line.startsWith(`#25 6.478 ${INDEX_ERROR_MARKER}`)
        ),
      },
    ])(
      "prints an index failure as deploy does, with the whole log saved to a file, $name",
      async ({ log }) => {
        const output = await failedBuildOutput(log);

        expect(output.header).toBe("There was an error importing task files");
        expect(output.body).toBe(
          "x rl-case-a: this task file throws when it's imported in src/trigger/broken-import.ts"
        );
        expect(output.logPath).toBeDefined();
        expect(output.footer).toContain(`Full build logs have been saved to ${output.logPath}`);
        expect(await readFile(output.logPath!, "utf8")).toBe(log.join("\n"));
        for (const part of [output.body, output.footer]) {
          expect(part).not.toContain(INDEX_ERROR_MARKER);
          expect(part).not.toContain("Containerfile");
          expect(part).not.toContain('"name"');
        }
      }
    );

    // The index step runs the user's task files, and every other step the user's commands: what
    // follows the marker can be anything, and only a valid error line from the failed index step
    // (#26 in INDEX_STEP_FAILED) replaces the end of the log.
    // Catches: an index failure whose error line is lost (BuildKit clips a large step's log) or
    // unreadable printed without the whole log saved, when only the end of it is printed
    it.each([
      { name: "no error line", line: undefined },
      {
        name: "an error line that isn't base64",
        line: `#26 6.478 ${INDEX_ERROR_MARKER}not base64!`,
      },
      {
        name: "an error line that isn't JSON",
        line: `#26 6.478 ${INDEX_ERROR_MARKER}${Buffer.from("{").toString("base64")}`,
      },
      {
        name: "an error line that isn't an error",
        line: `#26 6.478 ${INDEX_ERROR_MARKER}${Buffer.from('{"name":1}').toString("base64")}`,
      },
      {
        name: "an error line over the cap",
        line: `#26 6.478 ${indexErrorLine({
          name: "Error",
          message: "too long",
          stderr: "x".repeat(MAX_INDEX_ERROR_LINE_LENGTH),
        })}`,
      },
      // An index step killed before its catch (out of memory, say) prints no error line, and a
      // user's postinstall or build command can print one
      {
        name: "a valid error line from an earlier step",
        line: `#12 0.512 ${BROKEN_IMPORT_ERROR_LINE}`,
      },
    ])(
      "prints the end of the log, with the whole log saved to a file, for $name",
      async ({ line }) => {
        const log = [
          ...Array.from({ length: 70 }, (_, step) => `#${step} DONE 0.1s`),
          ...(line === undefined ? [] : [line]),
          ...INDEX_STEP_FAILED,
        ];

        const output = await failedBuildOutput(log);

        expect(output.header).toBe("Indexing failed in the image build");
        expect(output.body).toBe(log.slice(-60).join("\n"));
        expect(output.logPath).toBeDefined();
        expect(output.footer).toContain(`Full build logs have been saved to ${output.logPath}`);
        expect(output.footer).not.toContain("--log-level debug");
        expect(await readFile(output.logPath!, "utf8")).toBe(log.join("\n"));
      }
    );

    // characterization: a step other than the index step prints the end of the log, and saves no file
    it("prints the end of the log, and saves no file, when another step fails", async () => {
      const log = [
        ...Array.from({ length: 70 }, (_, step) => `#${step} DONE 0.1s`),
        ...INSTALL_STEP_FAILED,
      ];

      const output = await failedBuildOutput(log);

      expect(output.header).toBe("A step of the image build failed");
      expect(output.body).toBe(log.slice(-60).join("\n"));
      expect(output.footer).toContain("--log-level debug");
      expect(output.logPath).toBeUndefined();
    });

    // Catches: a temp dir that can't be written (TMPDIR unwritable, a full disk) thrown in place of
    // the index error
    it.each([
      {
        name: "with its error line",
        log: BROKEN_IMPORT_LOG,
        header: "There was an error importing task files",
        body: "x rl-case-a: this task file throws when it's imported in src/trigger/broken-import.ts",
      },
      {
        name: "without its error line",
        log: INDEX_STEP_FAILED,
        header: "Indexing failed in the image build",
        body: INDEX_STEP_FAILED.join("\n"),
      },
    ])(
      "prints an index failure $name with the --log-level hint when the log can't be saved",
      async ({ log, header, body }) => {
        const error = imageBuildError(log, NOTHING_LEFT_OUT);
        // Under a file, where no directory can be made
        const notADir = join(await mkdtemp(join(tmpdir(), "trigger-build-unit-")), "file");
        await writeFile(notADir, "");
        savedLogs.push(notADir);
        vi.stubEnv("TMPDIR", notADir);

        const output = await imageBuildFailureOutput(error, "unit-unsaved");

        expect(output.header).toBe(header);
        expect(output.body).toBe(body);
        expect(output.logPath).toBeUndefined();
        expect(output.footer).toBe("Pass --log-level debug for the whole build log.");
      }
    );
  });
});

// Catches: the build env names an index failure's hint carries dropped from what it prints, with
// its error line or without
it.each([
  { name: "with its error line", log: BROKEN_IMPORT_LOG },
  { name: "without its error line", log: INDEX_STEP_FAILED },
])(
  "names the build env vars the index step didn't get on an index failure $name",
  async ({ log }) => {
    const error = imageBuildError(log, { ...NOTHING_LEFT_OUT, index: ["NOT_IN_ENV_FILE"] });

    const output = await imageBuildFailureOutput(error, "unit-hint");
    if (output.logPath) {
      await rm(dirname(output.logPath), { recursive: true, force: true });
    }

    expect(output.footer).toContain(
      "--image ran this step without these build env vars from extensions, which deploy passes it: NOT_IN_ENV_FILE."
    );
    expect(output.footer).toContain(`Full build logs have been saved to ${output.logPath}`);
  }
);
