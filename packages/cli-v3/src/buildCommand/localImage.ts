import { prepareDeploymentError } from "@trigger.dev/core/v3/errors";
import type { BuildManifest, DeploymentErrorData } from "@trigger.dev/core/v3/schemas";
import * as esbuild from "esbuild";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onExit } from "signal-exit";
import { x } from "tinyexec";
import { z } from "zod";
import { containerfileOptions } from "../build/buildWorker.js";
import {
  ensureBuildxBuilder,
  execForm,
  generateContainerfile,
  type ContainerfileIndexStep,
  type GenerateContainerfileOptions,
} from "../deploy/buildImage.js";
import { stringBuildEnvVars } from "../deploy/bundleForDeploy.js";
import { saveLogs } from "../deploy/logs.js";
import { sourceDir } from "../sourceDir.js";
import { logger } from "../utilities/logger.js";
import { isPrismaGenerateCommand, killProcessTree } from "./indexBundleLocally.js";
import { indexErrorFromLog } from "./indexErrorLine.js";

export const IMAGE_INDEX_ENV_SECRET = "trigger-build-env";
export const IMAGE_INDEX_SCRIPT = "trigger-build-index.mjs";

// Deploy's default platform: on an arm machine the image builds under emulation
const IMAGE_PLATFORM = "linux/amd64";
// Stands in for the ids only a deployment has
const PLACEHOLDER_ID = "trigger-build";

const imageIndexController = join(sourceDir, "buildCommand", "image-index-controller.js");

// What prisma's extension adds with `migrate: true` (packages/build/src/extensions/prisma.ts)
const PRISMA_MIGRATE_DEPLOY_COMMAND =
  /^(?:node|bun) node_modules\/prisma\/build\/index\.js migrate deploy\s*$/;

function isMigrateDeploy(command: string) {
  return PRISMA_MIGRATE_DEPLOY_COMMAND.test(command);
}

export const GENERATE_ENV_SECRET_PREFIX = "trigger-build-generate-";

/**
 * The build env prisma generate gets in the image, when the build runs it: every string-valued
 * build.env name the --env-file has a value for, with the --env-file's values, as trigger build's
 * local generate sees the whole --env-file. build.env merges every extension's names, so this is
 * what reaches `generate --sql` whatever its URL is called (a custom directUrlEnvVarName too).
 *
 * So generate may receive variables it doesn't need (a codegen token, say), as secret env for its
 * RUN only: never in a layer, a build arg or the history. That's still narrower than deploy, which
 * gives every build.env value to every RUN as a build arg.
 */
export function prismaGenerateEnv(
  build: BuildManifest["build"],
  envVars: Record<string, string>
): Record<string, string> {
  if (!build.commands?.some(isPrismaGenerateCommand)) {
    return {};
  }

  return Object.fromEntries(
    Object.keys(stringBuildEnvVars(build.env))
      .filter((name) => envVars[name])
      .sort()
      .map((name) => [name, envVars[name]!])
  );
}

/**
 * Whether the build stage has to re-run on every build: prisma generate gets secret env, and
 * BuildKit leaves secret values out of its cache keys, so a cached generate would keep the output
 * of whichever values built it first. `generate --sql` (TypedSQL) writes query types from the
 * database the env points at, and a custom generator can read any of it, so `--sql` alone can't
 * tell. Deploy passes the values as build args, which are in the key. With no secret env, generate
 * reads only what's in the build context, so its cache stays.
 */
function buildStageReadsSecretEnv(
  build: BuildManifest["build"],
  generateEnvNames: string[]
): boolean {
  return (
    // Any secret env generate gets, not the URL by name: the extension's URL names can be custom
    generateEnvNames.length > 0 && (build.commands ?? []).some(isPrismaGenerateCommand)
  );
}

// Secret mounts as env on the RUN: the values stay out of the image, its layers and its history.
// The build runs in buildx's container, so a database on this machine's localhost isn't reachable.
function withGenerateEnvMounts(command: string, generateEnvNames: string[]) {
  if (generateEnvNames.length === 0 || !isPrismaGenerateCommand(command)) {
    return command;
  }
  const mounts = generateEnvNames.map(
    (name) => `--mount=type=secret,id=${GENERATE_ENV_SECRET_PREFIX}${name},env=${name}`
  );

  // Before the command, so the Containerfile's `RUN ${command}` takes them as RUN flags
  return [...mounts, command].join(" ");
}

/**
 * Deploy's Containerfile options, changed so the image calls no API and touches no database: the
 * API-free index step, no `prisma migrate deploy`, and no extension build env as ARG or ENV, which
 * would keep the --env-file's DATABASE_URL in the image when prisma migrates. prisma generate
 * alone gets `generateEnvNames`, as secret env on its RUN lines. Nothing else differs from deploy's
 * image but the compile cache, which only deploy's index step fills.
 */
export function localImageContainerfileOptions(
  deploy: GenerateContainerfileOptions,
  generateEnvNames: string[]
): GenerateContainerfileOptions {
  return {
    ...deploy,
    build: {
      ...deploy.build,
      env: {},
      commands: deploy.build.commands
        ?.filter((command) => !isMigrateDeploy(command))
        .map((command) => withGenerateEnvMounts(command, generateEnvNames)),
    },
    indexScript: `/app/${IMAGE_INDEX_SCRIPT}`,
    indexStep: IMAGE_INDEX_STEP,
    compileCacheDir: undefined,
  };
}

// The API-free index step: no API URL or secret key declared, and the --env-file as a secret
// mount, not a build arg, so its values stay out of the image and its history. Readable by the
// stage's non-root user, as a secret mount is root-only by default.
const IMAGE_INDEX_STEP: ContainerfileIndexStep = {
  apiArgs: "",
  apiEnv: "",
  run: (command) =>
    `RUN --mount=type=secret,id=${IMAGE_INDEX_ENV_SECRET},mode=0444 ${execForm([
      ...command,
      `/run/secrets/${IMAGE_INDEX_ENV_SECRET}`,
    ])}`,
};

/**
 * What the image leaves out of deploy's build, by name only: a build env value can be a secret.
 * Deploy sets every string-valued build env var for the install and every build command, so each
 * one is named: a var prisma generate got still missed the rest.
 */
export function localImageWarnings(
  build: BuildManifest["build"],
  generateEnvNames: string[]
): string[] {
  const envNames = Object.keys(stringBuildEnvVars(build.env)).sort();
  const mounted = new Set(generateEnvNames);
  const generateOnly = envNames.filter((name) => mounted.has(name));
  const leftOut = envNames.filter((name) => !mounted.has(name));

  return [
    ...(build.commands?.some(isMigrateDeploy)
      ? [
          "prisma migrate deploy was left out of the image: trigger build never migrates a database.",
        ]
      : []),
    ...(generateOnly.length > 0
      ? [
          `Build env vars from extensions were passed to prisma generate only: ${generateOnly.join(", ")}.`,
        ]
      : []),
    ...(leftOut.length > 0
      ? [`Build env vars from extensions weren't passed to the image: ${leftOut.join(", ")}.`]
      : []),
  ];
}

export function localImageBuildArgs({
  builder,
  tag,
  contentHash,
  projectRef,
  branch,
  envSecretFile,
  generateEnvFiles,
  rerunBuildStage,
  metadataFile,
}: {
  builder: string;
  tag: string;
  contentHash: string;
  projectRef: string;
  branch: string | undefined;
  envSecretFile: string;
  /** prisma generate's env, as a file per variable name */
  generateEnvFiles: Record<string, string>;
  /** See buildStageReadsSecretEnv */
  rerunBuildStage: boolean;
  /** Where buildx writes what it built, the image's id among it */
  metadataFile: string;
}): string[] {
  const buildArgs = {
    SOURCE_DATE_EPOCH: "0",
    TRIGGER_PROJECT_ID: PLACEHOLDER_ID,
    TRIGGER_DEPLOYMENT_ID: PLACEHOLDER_ID,
    TRIGGER_DEPLOYMENT_VERSION: PLACEHOLDER_ID,
    TRIGGER_CONTENT_HASH: contentHash,
    TRIGGER_PROJECT_REF: projectRef,
    TRIGGER_PREVIEW_BRANCH: branch ?? "",
  };

  return [
    "buildx",
    "build",
    "--builder",
    builder,
    "-f",
    "Containerfile",
    "--platform",
    IMAGE_PLATFORM,
    "--load",
    "--tag",
    tag,
    "--metadata-file",
    metadataFile,
    // The index is the check: a cached result could hide a failure the current env causes
    "--no-cache-filter",
    "indexer",
    ...(rerunBuildStage ? ["--no-cache-filter", "build"] : []),
    "--secret",
    `id=${IMAGE_INDEX_ENV_SECRET},src=${envSecretFile}`,
    ...Object.entries(generateEnvFiles).flatMap(([name, file]) => [
      "--secret",
      `id=${GENERATE_ENV_SECRET_PREFIX}${name},src=${file}`,
    ]),
    "--provenance",
    "false",
    ...Object.entries(buildArgs).flatMap(([name, value]) => ["--build-arg", `${name}=${value}`]),
    "--progress",
    "plain",
    ".",
  ];
}

const DOCKER_HINT =
  "--image needs Docker with buildx. Pass --log-level debug for the whole build log.";

export class LocalImageError extends Error {
  constructor(
    message: string,
    readonly logs: string,
    readonly hint = DOCKER_HINT,
    /** Set when the index step failed: its error, as deploy prints it, when the step printed one */
    readonly indexFailure?: { error?: DeploymentErrorData }
  ) {
    super(message);
    this.name = "LocalImageError";
  }
}

const LOG_HINT = "Pass --log-level debug for the whole build log.";
// What buildx prints for a RUN that ran and exited non-zero, with its command (a shell-form RUN
// without its mount flags): Docker itself worked
const FAILED_STEP = /\bprocess "(?:\/bin\/sh -c )?(.*)" did not complete successfully/;
// What docker prints when its daemon or the buildx plugin isn't there. Anything else (a --tag
// Docker refuses, say) is explained by the log, which the user sees the end of.
const DOCKER_UNUSABLE =
  /Cannot connect to the Docker daemon|Is the docker daemon running|'buildx' is not a docker command|unknown command: docker buildx/i;

type BuildEnvLeftOut = Record<"index" | "generate" | "other", string[]>;

/**
 * By kind of image step, the string-valued build env names deploy passes it and --image doesn't:
 * the index gets the --env-file, prisma generate its secret mounts, any other step none.
 */
export function buildEnvLeftOut(
  build: BuildManifest["build"],
  envVars: Record<string, string>,
  generateEnvNames: string[]
): BuildEnvLeftOut {
  const envNames = Object.keys(stringBuildEnvVars(build.env)).sort();
  const mounted = new Set(generateEnvNames);

  return {
    index: envNames.filter((name) => !Object.hasOwn(envVars, name)),
    generate: envNames.filter((name) => !mounted.has(name)),
    other: envNames,
  };
}

// buildx's number for a step, on each line of the step's log (`#26 ERROR: process …`)
const STEP_NUMBER = /^#(\d+) /;

function failedStep(logs: string[]): { command: string; step: string | undefined } | undefined {
  for (const line of logs) {
    const command = FAILED_STEP.exec(line)?.[1];
    if (command !== undefined) {
      return { command, step: STEP_NUMBER.exec(line)?.[1] };
    }
  }

  return undefined;
}

// Names only: a build env value can be a secret
function buildEnvLeftOutHint(leftOut: string[]) {
  return leftOut.length > 0
    ? `--image ran this step without these build env vars from extensions, which deploy passes it: ${leftOut.join(", ")}.`
    : "";
}

function failedStepHint(leftOut: string[]) {
  return [buildEnvLeftOutHint(leftOut), LOG_HINT].filter(Boolean).join(" ");
}

/**
 * Why `docker buildx build` failed, from its log: a step of the Containerfile, with the build env
 * vars --image didn't pass that kind of step, Docker, or else.
 */
export function imageBuildError(logs: string[], leftOut: BuildEnvLeftOut): LocalImageError {
  const failed = failedStep(logs);
  const failedCommand = failed?.command;
  const text = logs.join("\n");

  if (failedCommand?.includes(`/app/${IMAGE_INDEX_SCRIPT}`)) {
    const indexError = indexErrorFromLog(logs, failed?.step);
    // The whole log goes to a file, so the hint needs no way to see it
    return new LocalImageError(
      "Indexing failed in the image build",
      text,
      buildEnvLeftOutHint(leftOut.index),
      { error: indexError && (prepareDeploymentError(indexError) ?? indexError) }
    );
  }
  if (failedCommand !== undefined) {
    return new LocalImageError(
      "A step of the image build failed",
      text,
      failedStepHint(isPrismaGenerateCommand(failedCommand) ? leftOut.generate : leftOut.other)
    );
  }
  if (logs.some((line) => DOCKER_UNUSABLE.test(line))) {
    return new LocalImageError("The image build failed", text);
  }

  return new LocalImageError("The image build failed", text, LOG_HINT);
}

// The last lines of the build's log, where buildx explains the failure
const LOG_TAIL_LINES = 60;

// prettyError's three parts, and where the whole log was saved, if it was
type ImageBuildFailureOutput = {
  header: string;
  body: string | undefined;
  footer: string | undefined;
  logPath?: string;
};

function logTail(logs: string) {
  return logs.split("\n").slice(-LOG_TAIL_LINES).join("\n");
}

/**
 * What the CLI prints for a failed image build: the index step's error as deploy prints it, or
 * else the end of the log. An index step's failure saves the whole log to a file named
 * `build-<logName>.log`.
 */
export async function imageBuildFailureOutput(
  error: LocalImageError,
  logName: string
): Promise<ImageBuildFailureOutput> {
  if (!error.indexFailure) {
    return { header: error.message, body: logTail(error.logs), footer: error.hint };
  }

  // A temp dir that can't be written loses the file, not the index error
  const logPath = await saveLogs(logName, error.logs).catch((saveError: unknown) => {
    logger.debug("Couldn't save the build log", { error: saveError });
    return undefined;
  });
  const whereTheLogIs = logPath ? `Full build logs have been saved to ${logPath}` : LOG_HINT;
  const indexError = error.indexFailure.error;

  // No error line to read: BuildKit clipped the step's log, or the step died before printing it
  if (!indexError) {
    return {
      header: error.message,
      body: logTail(error.logs),
      footer: [error.hint, whereTheLogIs].filter(Boolean).join(" "),
      logPath,
    };
  }

  const { message, stack, stderr } = indexError;
  return {
    header: message,
    body: stack,
    footer: [stderr, error.hint, whereTheLogIs].filter((part) => part?.trim()).join("\n\n"),
    logPath,
  };
}

export type LocalImage = { tag: string; id: string; tasks: number; warnings: string[] };

// What deploy's ARG and ENV lines can name, and a secret mount's id and env= can carry: a `,`
// ends the mount's options, and a `/` would put a secret file outside the build's directory
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// The rest are counted, never named: a malformed line could hold a value
function withValidEnvNames(envVars: Record<string, string>) {
  const imageEnv = Object.fromEntries(
    Object.entries(envVars).filter(([name]) => ENV_NAME.test(name))
  );

  return {
    imageEnv,
    invalidNameCount: Object.keys(envVars).length - Object.keys(imageEnv).length,
  };
}

/**
 * Builds the bundle's deploy image locally and loads it into Docker, with the install, its scripts
 * and the index running inside the build. `envVars` reach only the index step, and prisma generate
 * for the names it mounts, as build secrets.
 */
export async function buildLocalImage({
  bundleDir,
  buildManifest,
  envVars,
  tag,
  builder,
  projectRef,
  branch,
  dockerStepTimeoutMs = DOCKER_STEP_TIMEOUT_MS,
}: {
  bundleDir: string;
  buildManifest: BuildManifest;
  envVars: Record<string, string>;
  tag: string;
  builder: string;
  projectRef: string;
  branch: string | undefined;
  /** For each docker call after the build: reading the image's index, the clean-up */
  dockerStepTimeoutMs?: number;
}): Promise<LocalImage> {
  const builderReady = await ensureBuildxBuilder({ builder }).catch(dockerNotFound);
  if (!builderReady.ok) {
    throw new LocalImageError(builderReady.error, builderReady.logs);
  }

  const { imageEnv, invalidNameCount } = withValidEnvNames(envVars);
  const workDir = await mkdtemp(join(tmpdir(), "trigger-build-image-"));
  // It holds the --env-file values, so an interrupt removes it too
  const removeExitListener = onExit(() => removeWorkDir(workDir), { alwaysLast: true });
  try {
    const generateEnv = prismaGenerateEnv(buildManifest.build, imageEnv);
    const generateEnvNames = Object.keys(generateEnv);

    const contextDir = join(workDir, "context");
    await cp(bundleDir, contextDir, { recursive: true, verbatimSymlinks: true });
    await writeFile(
      join(contextDir, "Containerfile"),
      await generateContainerfile(
        localImageContainerfileOptions(containerfileOptions(buildManifest), generateEnvNames)
      )
    );
    await bundleImageIndexController(join(contextDir, IMAGE_INDEX_SCRIPT));

    const envSecretFile = join(workDir, "index-env.json");
    await writeFile(envSecretFile, JSON.stringify(imageEnv), { mode: 0o600 });
    // Named by position: names differing only in case would share a file on a case-insensitive disk
    const generateEnvFiles: Record<string, string> = {};
    for (const [position, [name, value]] of Object.entries(generateEnv).entries()) {
      generateEnvFiles[name] = join(workDir, `generate-env-${position}`);
      await writeFile(generateEnvFiles[name], value, { mode: 0o600 });
    }

    const metadataFile = join(workDir, "build-metadata.json");
    const args = localImageBuildArgs({
      builder,
      tag,
      contentHash: buildManifest.contentHash,
      projectRef,
      branch,
      envSecretFile,
      generateEnvFiles,
      rerunBuildStage: buildStageReadsSecretEnv(buildManifest.build, generateEnvNames),
      metadataFile,
    });
    logger.debug(`docker ${args.join(" ")}`);

    const logs: string[] = [];
    const buildProcess = spawnDocker(args, contextDir);
    for await (const line of buildProcess) {
      logs.push(line);
      logger.debug(line);
    }
    if (buildProcess.exitCode !== 0) {
      throw imageBuildError(logs, buildEnvLeftOut(buildManifest.build, imageEnv, generateEnvNames));
    }

    // From this build's own record, never the tag: another build sharing it can move it first
    const id = await builtImageId(await builtImageDigests(metadataFile), dockerStepTimeoutMs);

    return {
      tag,
      id,
      tasks: await indexedTaskCount(id, workDir, dockerStepTimeoutMs),
      warnings: [
        ...(invalidNameCount > 0
          ? [
              `--env-file variables left out of the image, as their names aren't valid environment variable names: ${invalidNameCount}.`,
            ]
          : []),
        ...localImageWarnings(buildManifest.build, generateEnvNames),
      ],
    };
  } finally {
    removeExitListener();
    removeWorkDir(workDir);
  }
}

// The first docker call is the one that finds docker missing, as a spawn error rather than an exit
// code
function dockerNotFound(error: unknown): never {
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    throw new LocalImageError("docker isn't installed, or isn't on PATH", "");
  }
  throw error;
}

// Synchronous, since an exit handler can't wait, and never throws: in `finally` a failure would
// replace the error that ended the build
function removeWorkDir(workDir: string) {
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn(`Couldn't remove the image build directory at ${workDir}: ${reason}`);
  }
}

/**
 * Self-contained, so the index step runs from the bundle's install alone.
 * @knipignore Exported for the CLI end-to-end suite.
 */
export async function bundleImageIndexController(outfile: string) {
  await esbuild.build({
    entryPoints: [imageIndexController],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
  });
}

const ImageDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
// The image --load put in Docker has the config digest for its id on the classic (overlay2) image
// store, and the manifest digest on the containerd one
const BuildMetadata = z.object({
  "containerimage.config.digest": ImageDigest.optional(),
  "containerimage.digest": ImageDigest.optional(),
});

const READ_IMAGE_ID_STEP = "Reading the built image's id";
const BUILDX_METADATA_HINT =
  "--image reads the image's id from the --metadata-file buildx writes: install a newer docker buildx.";
const IMAGE_NOT_LOADED_HINT =
  "--image loads the image into the Docker the CLI runs: check the builder's driver loads images there (docker buildx ls).";

async function builtImageDigests(metadataFile: string): Promise<string[]> {
  const metadata = await readFile(metadataFile, "utf8")
    .then((text): unknown => JSON.parse(text))
    .catch(() => undefined);
  const parsed = BuildMetadata.safeParse(metadata);
  const digests = parsed.success
    ? [parsed.data["containerimage.config.digest"], parsed.data["containerimage.digest"]].filter(
        (digest) => digest !== undefined
      )
    : [];
  if (digests.length === 0) {
    throw new LocalImageError(
      `${READ_IMAGE_ID_STEP} failed: docker buildx wrote no image digest to its --metadata-file`,
      "",
      BUILDX_METADATA_HINT
    );
  }

  return digests;
}

// The id Docker gives the digest it knows the image by: a digest names this build's content
// alone, where the tag can be moved by another build sharing it
async function builtImageId(digests: string[], timeoutMs: number): Promise<string> {
  const notFound: string[] = [];
  for (const digest of digests) {
    const args = ["image", "inspect", "--format", "{{.Id}}", digest];
    const result = await runDockerStep(args, timeoutMs);
    if (result === "timed out") {
      throw stepTimedOut(READ_IMAGE_ID_STEP, args, timeoutMs);
    }
    const id = result.stdout.trim();
    if (result.exitCode === 0 && ImageDigest.safeParse(id).success) {
      return id;
    }
    notFound.push(`${result.stdout}${result.stderr}`);
  }

  // Only "No such image" from every digest means the image isn't there; anything else (the daemon
  // down, permission denied) is Docker failing, whatever the builder loaded
  if (notFound.every((output) => output.includes("No such image"))) {
    throw new LocalImageError(
      `${READ_IMAGE_ID_STEP} failed: docker image inspect found no image by the digests buildx wrote to its --metadata-file`,
      notFound.join(""),
      IMAGE_NOT_LOADED_HINT
    );
  }

  throw new LocalImageError(
    `${READ_IMAGE_ID_STEP} failed: docker image inspect failed`,
    notFound.join("")
  );
}

const IndexedTasks = z.object({ tasks: z.array(z.object({ id: z.string() })) });

// From the loaded image, without running it: index.json is what the index step wrote
export async function indexedTaskCount(
  imageId: string,
  workDir: string,
  timeoutMs = DOCKER_STEP_TIMEOUT_MS
): Promise<number> {
  const step = "Reading the index from the image";
  // Named before it exists: a create that timed out or was interrupted may still make it, and
  // returns no id to remove it by
  const container = `trigger-build-${randomBytes(8).toString("hex")}`;
  // After spawnDocker's own exit listener has stopped the create. Two windows still leave the
  // container behind, by this name, which only costs disk: the daemon finishing a create whose
  // client was killed after this rm ran, and an interrupt during the rm in `finally`.
  const removeExitListener = onExit(() => removeContainerOnExit(container), { alwaysLast: true });
  try {
    await dockerOutput(
      ["create", "--name", container, "--platform", IMAGE_PLATFORM, imageId],
      step,
      timeoutMs
    );
    const indexFile = join(workDir, "index.json");
    await dockerOutput(["cp", `${container}:/app/index.json`, indexFile], step, timeoutMs);

    return IndexedTasks.parse(JSON.parse(await readFile(indexFile, "utf8"))).tasks.length;
  } finally {
    removeExitListener();
    await removeContainer(container, timeoutMs);
  }
}

// Never throws: in `finally` a failure would replace the error that says why the index couldn't be
// read, and a container left behind (created, never started) only costs disk. `-f` as the
// container may not exist, when create failed.
async function removeContainer(container: string, timeoutMs: number) {
  const result = await runDockerStep(["rm", "-f", container], timeoutMs);
  if (result === "timed out") {
    logger.warn(
      `Couldn't remove the container ${container}: docker rm didn't finish in ${seconds(timeoutMs)} s. Remove it with docker rm -f ${container}.`
    );
  } else if (result.exitCode !== 0) {
    logger.warn(`Couldn't remove the container ${container}: ${result.stderr.trim()}`);
  }
}

// Bounded tighter than a step: it holds the interrupted CLI's exit
const EXIT_REMOVE_TIMEOUT_MS = 10_000;

// Synchronous, since an exit handler can't wait, and never throws
function removeContainerOnExit(container: string) {
  spawnSync("docker", ["rm", "-f", container], {
    stdio: "ignore",
    timeout: EXIT_REMOVE_TIMEOUT_MS,
  });
}

// Only run once the image built, so Docker works: its own output says what went wrong
async function dockerOutput(args: string[], step: string, timeoutMs: number): Promise<string> {
  const result = await runDockerStep(args, timeoutMs);
  if (result === "timed out") {
    throw stepTimedOut(step, args, timeoutMs);
  }
  if (result.exitCode !== 0) {
    throw new LocalImageError(
      `docker ${args[0]} failed`,
      `${result.stdout}${result.stderr}`,
      LOG_HINT
    );
  }

  return result.stdout.trim();
}

function stepTimedOut(step: string, args: string[], timeoutMs: number) {
  return new LocalImageError(
    `${step} timed out: docker ${dockerCommand(args)} didn't finish in ${seconds(timeoutMs)} s`,
    "",
    DOCKER_STUCK_HINT
  );
}

// Generous: each call is a local metadata read or write on an image that just built
const DOCKER_STEP_TIMEOUT_MS = 2 * 60 * 1000;
const DOCKER_STUCK_HINT =
  "The image built, but Docker stopped answering. Check it responds (docker info), restart it if not, then run trigger build --image again.";

function dockerCommand(args: string[]) {
  return args[0] === "image" ? `image ${args[1]}` : args[0];
}

function seconds(ms: number) {
  return ms / 1000;
}

/**
 * Stops a docker call that runs past `timeoutMs`, its whole group with it, without waiting on its
 * output: a process that left the group could hold the pipes open.
 */
async function runDockerStep(args: string[], timeoutMs: number) {
  const docker = spawnDocker(args);
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timed out">((resolve) => {
    timer = setTimeout(() => resolve("timed out"), timeoutMs);
  });

  try {
    const result = await Promise.race([docker, timedOut]);
    if (result === "timed out" && docker.process) {
      killProcessTree(docker.process);
    }

    return result;
  } finally {
    clearTimeout(timer);
  }
}

// In a group of its own, killed when the CLI exits: an interrupted build would otherwise go on
// reading the bundle and load an image nobody waits for. The group takes the buildx plugin docker
// runs with it.
function spawnDocker(args: string[], cwd?: string) {
  const docker = x("docker", args, {
    nodeOptions: { cwd, detached: process.platform !== "win32" },
  });
  const child = docker.process;
  if (child) {
    const removeExitListener = onExit(() => killProcessTree(child));
    child.once("close", removeExitListener);
  }

  return docker;
}
