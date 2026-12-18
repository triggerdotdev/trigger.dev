import { logger } from "../utilities/logger.js";
import { depot } from "@depot/cli";
import { x } from "tinyexec";
import type { BuildManifest, BuildRuntime, NamedMachine } from "@trigger.dev/core/v3/schemas";
import { BUILDS_MACHINE_IMAGES_ARG, machineImageTag } from "@trigger.dev/core/v3/schemas";
import { isNodelessBunRuntime } from "@trigger.dev/core/v3/build";
import { networkInterfaces } from "os";
import { join } from "path";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { safeReadJSONFile } from "../utilities/fileSystem.js";
import { readFileSync } from "fs";

import { isLinux } from "std-env";
import { z } from "zod";
import { assertExhaustive } from "../utilities/assertExhaustive.js";
import { tryCatch } from "@trigger.dev/core";
import type { CliApiClient } from "../apiClient.js";
import { EMSIGN_COMPROMISE_REJECTED_INTERMEDIATES } from "./emsignRejectedIntermediates.js";

export interface BuildImageOptions {
  // Common options
  isLocalBuild: boolean;
  useRegistryCache?: boolean;
  imagePlatform: string;
  noCache?: boolean;
  load?: boolean;
  compression?: "zstd" | "gzip";
  cacheCompression?: "zstd" | "gzip";
  compressionLevel?: number;
  forceCompression?: boolean;

  // Local build options
  push?: boolean;
  authenticateToRegistry?: boolean;
  network?: string;
  builder: string;

  // Flattened properties from nested structures
  imageTag: string;
  deploymentId: string;
  deploymentVersion: string;
  contentHash: string;
  externalBuildId?: string;
  externalBuildToken?: string;
  externalBuildProjectId?: string;
  compilationPath: string;
  projectId: string;
  projectRef: string;
  extraCACerts?: string;
  apiUrl: string;
  apiKey: string;
  apiClient: CliApiClient;
  branchName?: string;
  buildEnvVars?: Record<string, string | undefined>;
  /**
   * The server stores machine images, so a local build builds them. Tasks on a machine fail
   * indexing without it.
   */
  buildsMachineImages?: boolean;
  onLog?: (log: string) => void;

  // Optional deployment spinner
  deploymentSpinner?: any; // Replace 'any' with the actual type if known
}

export async function buildImage(options: BuildImageOptions): Promise<BuildImageResults> {
  const {
    isLocalBuild,
    useRegistryCache,
    imagePlatform,
    noCache,
    push,
    authenticateToRegistry,
    load,
    imageTag,
    deploymentId,
    deploymentVersion,
    contentHash,
    externalBuildId,
    externalBuildToken,
    externalBuildProjectId,
    compilationPath,
    projectId,
    projectRef,
    extraCACerts,
    apiUrl,
    apiKey,
    apiClient,
    branchName,
    buildEnvVars,
    network,
    builder,
    compression,
    cacheCompression,
    compressionLevel,
    forceCompression,
    buildsMachineImages,
    onLog,
  } = options;

  if (isLocalBuild) {
    return localBuildImage({
      imageTag,
      imagePlatform,
      cwd: compilationPath,
      projectId,
      deploymentId,
      deploymentVersion,
      contentHash,
      projectRef,
      push,
      authenticateToRegistry,
      load,
      noCache,
      useRegistryCache,
      extraCACerts,
      apiUrl,
      apiKey,
      apiClient,
      branchName,
      buildEnvVars,
      network,
      builder,
      compression,
      cacheCompression,
      compressionLevel,
      forceCompression,
      buildsMachineImages,
      onLog,
    });
  }

  if (!externalBuildId || !externalBuildToken || !externalBuildProjectId) {
    throw new Error(
      "Failed to initialize deployment. The deployment does not have any external build data. To deploy this project, you must use the --self-hosted flag to build and push the image yourself."
    );
  }

  return remoteBuildImage({
    buildId: externalBuildId,
    buildToken: externalBuildToken,
    buildProjectId: externalBuildProjectId,
    cwd: compilationPath,
    projectId,
    deploymentId,
    deploymentVersion,
    contentHash,
    projectRef,
    load,
    imagePlatform,
    noCache,
    extraCACerts,
    apiUrl,
    apiKey,
    branchName,
    buildEnvVars,
    compression,
    compressionLevel,
    forceCompression,
    onLog,
  });
}

interface DepotBuildImageOptions {
  buildId: string;
  buildToken: string;
  buildProjectId: string;
  cwd: string;
  projectId: string;
  deploymentId: string;
  deploymentVersion: string;
  contentHash: string;
  projectRef: string;
  imagePlatform: string;
  apiUrl: string;
  apiKey: string;
  branchName?: string;
  load?: boolean;
  noCache?: boolean;
  extraCACerts?: string;
  buildEnvVars?: Record<string, string | undefined>;
  compression?: "zstd" | "gzip";
  compressionLevel?: number;
  forceCompression?: boolean;
  onLog?: (log: string) => void;
}

type BuildImageSuccess = {
  ok: true;
  imageSizeBytes: number;
  logs: string;
  digest?: string;
  /** Each named machine's image digest, by machine id. */
  machineDigests?: Record<string, string>;
};

type BuildImageFailure = {
  ok: false;
  error: string;
  logs: string;
};

type BuildImageResults = BuildImageSuccess | BuildImageFailure;

async function remoteBuildImage(options: DepotBuildImageOptions): Promise<BuildImageResults> {
  const envBuildArgs = buildArgsFromEnv(
    { TRIGGER_SECRET_KEY: options.apiKey },
    options.buildEnvVars
  );

  const outputOptions = getOutputOptions({
    imageTag: undefined, // This is already handled via the --save flag
    push: true, // We always push the image to the registry
    load: options.load,
    compression: options.compression,
    compressionLevel: options.compressionLevel,
    forceCompression: options.forceCompression,
    isLocalBuild: false,
  });

  const args = [
    "build",
    "-f",
    "Containerfile",
    options.noCache ? "--no-cache" : undefined,
    "--platform",
    options.imagePlatform,
    "--provenance",
    "false",
    "--metadata-file",
    "metadata.json",
    "--build-arg",
    `SOURCE_DATE_EPOCH=0`,
    "--build-arg",
    `TRIGGER_PROJECT_ID=${options.projectId}`,
    "--build-arg",
    `TRIGGER_DEPLOYMENT_ID=${options.deploymentId}`,
    "--build-arg",
    `TRIGGER_CONTENT_HASH=${options.contentHash}`,
    "--build-arg",
    `TRIGGER_PROJECT_REF=${options.projectRef}`,
    "--build-arg",
    `TRIGGER_API_URL=${options.apiUrl}`,
    "--build-arg",
    `TRIGGER_PREVIEW_BRANCH=${options.branchName ?? ""}`,
    ...envBuildArgs.args,
    ...(options.extraCACerts ? ["--build-arg", `NODE_EXTRA_CA_CERTS=${options.extraCACerts}`] : []),
    "--progress",
    "plain",
    ".",
    "--save",
    "--output",
    outputOptions.join(","),
  ].filter(Boolean) as string[];

  logger.debug(`depot ${formatCommandForDiagnostics(args)}`, { cwd: options.cwd });

  // Step 4: Build and push the image
  const childProcess = depot(args, {
    cwd: options.cwd,
    env: {
      DEPOT_BUILD_ID: options.buildId,
      DEPOT_TOKEN: options.buildToken,
      DEPOT_PROJECT_ID: options.buildProjectId,
      DEPOT_NO_SUMMARY_LINK: "1",
      DEPOT_NO_UPDATE_NOTIFIER: "1",
      ...envBuildArgs.env,
    },
  });

  const errors: string[] = [];

  try {
    const processCode = await new Promise<number | null>((res, rej) => {
      // For some reason everything is output on stderr, not stdout
      childProcess.stderr?.on("data", (data: Buffer) => {
        const text = data.toString();

        // Emitted data chunks can contain multiple lines. Remove empty lines.
        const lines = text.split("\n").filter(Boolean);

        for (const line of lines) {
          options.onLog?.(line);
        }

        errors.push(...lines);
        logger.debug(text);
      });

      childProcess.on("error", (e) => rej(e));
      childProcess.on("close", (code) => res(code));
    });

    const logs = extractLogs(errors);

    if (processCode !== 0) {
      return {
        ok: false as const,
        error: `Error building image`,
        logs,
      };
    }

    const metadataPath = join(options.cwd, "metadata.json");
    const rawMetadata = await safeReadJSONFile(metadataPath);

    const meta = BuildKitMetadata.safeParse(rawMetadata);

    let digest: string | undefined;
    if (!meta.success) {
      logger.error("Failed to parse metadata.json", {
        errors: meta.error.message,
        path: metadataPath,
      });
    } else {
      logger.debug("Parsed metadata.json", { metadata: meta.data, path: metadataPath });
      digest = meta.data["containerimage.digest"];
    }

    return {
      ok: true as const,
      imageSizeBytes: 0,
      logs,
      digest,
    };
  } catch (e) {
    return {
      ok: false as const,
      error: e instanceof Error ? e.message : JSON.stringify(e),
      logs: extractLogs(errors),
    };
  }
}

interface SelfHostedBuildImageOptions {
  imageTag: string;
  cwd: string;
  projectId: string;
  deploymentId: string;
  deploymentVersion: string;
  contentHash: string;
  projectRef: string;
  imagePlatform: string;
  push?: boolean;
  authenticateToRegistry?: boolean;
  apiUrl: string;
  apiKey: string;
  apiClient: CliApiClient;
  branchName?: string;
  noCache?: boolean;
  useRegistryCache?: boolean;
  extraCACerts?: string;
  buildEnvVars?: Record<string, string | undefined>;
  network?: string;
  builder: string;
  load?: boolean;
  compression?: "zstd" | "gzip";
  cacheCompression?: "zstd" | "gzip";
  compressionLevel?: number;
  forceCompression?: boolean;
  buildsMachineImages?: boolean;
  onLog?: (log: string) => void;
}

async function localBuildImage(options: SelfHostedBuildImageOptions): Promise<BuildImageResults> {
  const {
    builder,
    imageTag,
    deploymentId,
    apiClient,
    useRegistryCache,
    compression,
    cacheCompression,
    compressionLevel,
    forceCompression,
  } = options;

  const builderReady = await ensureBuildxBuilder({
    builder,
    network: options.network,
    onLog: options.onLog,
  });
  if (!builderReady.ok) {
    return builderReady;
  }

  const envBuildArgs = buildArgsFromEnv(
    { TRIGGER_SECRET_KEY: options.apiKey },
    options.buildEnvVars
  );

  const apiUrl = normalizeApiUrlForBuild(options.apiUrl);
  const addHost = getAddHost(apiUrl);
  const push = shouldPush(options.imageTag, options.push);
  const load = shouldLoad(options.load, push);

  await ensureQemuRegistered(options.imagePlatform);

  const errors: string[] = [];

  let cloudRegistryHost: string | undefined;
  if (push && options.authenticateToRegistry) {
    cloudRegistryHost =
      process.env.TRIGGER_DOCKER_REGISTRY ?? extractRegistryHostFromImageTag(imageTag);

    if (!cloudRegistryHost) {
      return {
        ok: false as const,
        error: "Failed to extract registry host from image tag",
        logs: "",
      };
    }

    const [credentialsError, credentials] = await tryCatch(
      getDockerUsernameAndPassword(apiClient, deploymentId)
    );

    if (credentialsError) {
      return {
        ok: false as const,
        error: `Failed to get docker credentials: ${credentialsError.message}`,
        logs: "",
      };
    }

    logger.debug(`Logging in to docker registry: ${cloudRegistryHost}`);

    const loginProcess = x(
      "docker",
      ["login", "--username", credentials.username, "--password-stdin", cloudRegistryHost],
      {
        nodeOptions: {
          cwd: options.cwd,
        },
      }
    );

    loginProcess.process?.stdin?.write(credentials.password);
    loginProcess.process?.stdin?.end();

    // Login output (incl. docker's credential-storage warning) stays out of the build
    // logs; it is fully visible at debug level and returned when the login itself fails.
    const loginLogs: string[] = [];

    for await (const line of loginProcess) {
      loginLogs.push(line);
      logger.debug(line);
    }

    if (loginProcess.exitCode !== 0) {
      return {
        ok: false as const,
        error: `Failed to login to registry: ${cloudRegistryHost}`,
        logs: extractLogs(loginLogs),
      };
    }

    // `errors` is the shared build log buffer; keep a marker there so failure logs show auth ran
    errors.push(`Logged in to ${cloudRegistryHost}`);
    options.onLog?.(`Successfully logged in to the remote registry`);
  }

  const projectCacheRef = getProjectCacheRefFromImageTag(imageTag);

  // Outside the build context: a file written there by one build would change the next one's
  // `COPY . .` and rebuild (and re-index) every stage after it.
  const metadataDir = await mkdtemp(join(tmpdir(), "trigger-build-metadata-"));

  // A machine build reuses the stages the first build just made; with --no-cache, only its own
  // stage is rebuilt.
  const buildArgsFor = (
    containerfile: string,
    target: string | undefined,
    tag: string,
    metadataFile: string,
    /** True skips the cache for every stage; stage names skip it for those stages. */
    noCache: boolean | string[] | undefined
  ) => [
    "buildx",
    "build",
    "--builder",
    builder,
    "-f",
    containerfile,
    ...(target ? ["--target", target] : []),
    noCache === true ? "--no-cache" : undefined,
    ...(Array.isArray(noCache) ? noCache.flatMap((stage) => ["--no-cache-filter", stage]) : []),
    // Only the deployment's image writes the cache tag. It is the repository's one mutable tag, so
    // a tag per machine could not be written again on the next deploy.
    ...(useRegistryCache && !target
      ? [
          "--cache-to",
          `type=registry,mode=max,image-manifest=true,oci-mediatypes=true,ref=${projectCacheRef}${
            cacheCompression === "zstd" ? ",compression=zstd" : ""
          }`,
        ]
      : []),
    ...(useRegistryCache ? ["--cache-from", `type=registry,ref=${projectCacheRef}`] : []),
    "--output",
    getOutputOptions({
      imageTag: tag,
      push,
      load,
      compression,
      compressionLevel,
      forceCompression,
      isLocalBuild: true,
    }).join(","),
    "--platform",
    options.imagePlatform,
    options.network ? `--network=${options.network}` : undefined,
    addHost ? `--add-host=${addHost}` : undefined,
    "--provenance",
    "false",
    "--metadata-file",
    join(metadataDir, metadataFile),
    "--build-arg",
    `SOURCE_DATE_EPOCH=0`,
    "--build-arg",
    `TRIGGER_PROJECT_ID=${options.projectId}`,
    "--build-arg",
    `TRIGGER_DEPLOYMENT_ID=${options.deploymentId}`,
    "--build-arg",
    `TRIGGER_CONTENT_HASH=${options.contentHash}`,
    "--build-arg",
    `TRIGGER_PROJECT_REF=${options.projectRef}`,
    "--build-arg",
    `TRIGGER_API_URL=${apiUrl}`,
    "--build-arg",
    `TRIGGER_PREVIEW_BRANCH=${options.branchName ?? ""}`,
    ...(options.buildsMachineImages ? ["--build-arg", `${BUILDS_MACHINE_IMAGES_ARG}=1`] : []),
    ...envBuildArgs.args,
    ...(options.extraCACerts ? ["--build-arg", `NODE_EXTRA_CA_CERTS=${options.extraCACerts}`] : []),
    "--progress",
    "plain",
    ".", // The build context
  ];

  // Builds one stage and returns its manifest (list) digest, or false when the build failed.
  const buildTarget = async (
    containerfile: string,
    target: string | undefined,
    tag: string,
    metadataFile: string,
    noCache?: boolean | string[]
  ): Promise<string | undefined | false> => {
    const args = buildArgsFor(containerfile, target, tag, metadataFile, noCache).filter(
      Boolean
    ) as string[];

    logger.debug(`docker ${formatCommandForDiagnostics(args)}`, { cwd: options.cwd });

    const buildProcess = x("docker", args, {
      nodeOptions: {
        cwd: options.cwd,
        env: envBuildArgs.env,
      },
    });

    for await (const line of buildProcess) {
      // line will be from stderr/stdout in the order you'd see it in a term
      errors.push(line);
      logger.debug(line);
      options.onLog?.(line);
    }

    if (buildProcess.exitCode !== 0) {
      return false;
    }

    const metadataPath = join(metadataDir, metadataFile);
    const meta = BuildKitMetadata.safeParse(await safeReadJSONFile(metadataPath));

    if (!meta.success) {
      logger.error("Failed to parse build metadata", {
        errors: meta.error.message,
        path: metadataPath,
      });
      return undefined;
    }

    logger.debug("Parsed build metadata", { metadata: meta.data, path: metadataPath });
    return meta.data["containerimage.digest"];
  };

  const buildFailed = async () => {
    if (cloudRegistryHost) {
      logger.debug(`Logging out from docker registry: ${cloudRegistryHost}`);
      await x("docker", ["logout", cloudRegistryHost]);
    }

    return {
      ok: false as const,
      error: "Error building image",
      logs: extractLogs(errors),
    };
  };

  const digest = await buildTarget(
    "Containerfile",
    undefined,
    imageTag,
    "metadata.json",
    options.noCache
  );
  if (digest === false) {
    return buildFailed();
  }

  // The indexer, which ran in that build, registered the machines its tasks use.
  let machines: NamedMachine[] = [];
  if (options.buildsMachineImages) {
    const deployment = await apiClient.getDeployment(deploymentId);
    if (!deployment.success) {
      errors.push(`Failed to read the deployment's machines: ${deployment.error}`);
      return buildFailed();
    }
    machines = deployment.data.worker?.machines ?? [];
  }

  // The deployment's Containerfile plus a stage per machine, kept out of the build context.
  const machineContainerfile = join(metadataDir, "Containerfile");
  if (machines.length > 0) {
    const containerfile = await readFile(join(options.cwd, "Containerfile"), "utf8");
    await writeFile(machineContainerfile, withMachineStages(containerfile, machines));
  }

  // Each target reuses the stages already built, so only the machine's own layers are new.
  const machineDigests: Record<string, string> = {};
  for (const machine of machines) {
    const stage = machineStageName(machine.id);
    const machineDigest = await buildTarget(
      machineContainerfile,
      stage,
      machineImageTag(imageTag, machine.id),
      `metadata-${machine.id}.json`,
      options.noCache ? [machineBaseStageName(machine.id), stage] : undefined
    );
    if (machineDigest === false) {
      return buildFailed();
    }
    if (!machineDigest) {
      errors.push(`Building machine "${machine.id}" did not report an image digest`);
      return buildFailed();
    }
    machineDigests[machine.id] = machineDigest;
  }

  // Get the image size
  const sizeProcess = x("docker", ["image", "inspect", options.imageTag, "--format={{.Size}}"], {
    nodeOptions: { cwd: options.cwd },
  });

  let imageSizeBytes = 0;
  for await (const line of sizeProcess) {
    if (line.trim() === "") {
      continue;
    }

    imageSizeBytes = parseInt(line, 10);
    break;
  }

  if (imageSizeBytes) {
    // Convert to MB and log
    options.onLog?.(`Image size: ${(imageSizeBytes / (1024 * 1024)).toFixed(2)} MB`);
  }

  if (cloudRegistryHost) {
    logger.debug(`Logging out from docker registry: ${cloudRegistryHost}`);
    await x("docker", ["logout", cloudRegistryHost]);
  }

  return {
    ok: true as const,
    imageSizeBytes,
    digest,
    ...(machines.length > 0 ? { machineDigests } : {}),
    logs: extractLogs(errors),
  };
}

/**
 * Makes sure the named buildx builder exists: a local docker-container builder, which can build
 * other platforms, on `network` when one is given.
 */
export async function ensureBuildxBuilder({
  builder,
  network,
  onLog,
}: {
  builder: string;
  network?: string;
  onLog?: (log: string) => void;
}): Promise<{ ok: true } | BuildImageFailure> {
  // Ensure multi-platform build is supported on the local machine
  let builderExists = false;
  const lsLogs: string[] = [];

  // List existing builders
  const lsProcess = x("docker", ["buildx", "ls", "--format", "{{.Name}}"]);
  for await (const line of lsProcess) {
    lsLogs.push(line);
    logger.debug(line);

    if (line === builder) {
      builderExists = true;
    }
  }
  if (lsProcess.exitCode !== 0) {
    return {
      ok: false as const,
      error: `Failed to list buildx builders`,
      logs: lsLogs.join("\n"),
    };
  }

  if (builderExists && network) {
    // We need to ensure the current builder network matches
    const inspectProcess = x("docker", ["buildx", "inspect", builder]);
    const inspectLogs: string[] = [];

    let hasCorrectNetwork = false;
    for await (const line of inspectProcess) {
      inspectLogs.push(line);

      if (line.match(/Driver Options:\s+network="([^"]+)"/)?.at(1) === network) {
        hasCorrectNetwork = true;
      }
    }

    if (inspectProcess.exitCode !== 0) {
      return {
        ok: false as const,
        error: `Failed to inspect buildx builder '${builder}'`,
        logs: inspectLogs.join("\n"),
      };
    }

    if (!hasCorrectNetwork) {
      // Delete the existing builder and signal to create a new one
      const deleteProcess = x("docker", ["buildx", "rm", builder]);
      const deleteLogs: string[] = [];

      for await (const line of deleteProcess) {
        deleteLogs.push(line);
      }

      if (deleteProcess.exitCode !== 0) {
        return {
          ok: false as const,
          error: `Failed to delete buildx builder '${builder}'`,
          logs: deleteLogs.join("\n"),
        };
      }

      builderExists = false;
    }
  }

  // If the builder does not exist, create it and is compatible with multi-platform builds
  if (!builderExists) {
    const createLogs: string[] = [];

    const args = (
      [
        "buildx",
        "create",
        "--name",
        builder,
        "--driver",
        "docker-container",
        network ? `--driver-opt=network=${network}` : undefined,
      ] satisfies (string | undefined)[]
    ).filter(Boolean) as string[];

    const createProcess = x("docker", args);
    for await (const line of createProcess) {
      createLogs.push(line);
      logger.debug(line);
      onLog?.(line);
    }
    if (createProcess.exitCode !== 0) {
      return {
        ok: false as const,
        error: `Failed to create buildx builder '${builder}'`,
        logs: [...lsLogs, ...createLogs].join("\n"),
      };
    }
  }

  return { ok: true };
}

// Names the docker, buildx and depot clients read for their own configuration.
const CLIENT_ENV_NAME =
  /^(DOCKER_|BUILDX_|BUILDKIT_|DEPOT_|XDG_|LD_)|^(HOME|PATH|TMPDIR|SSL_CERT_FILE|SSL_CERT_DIR|SSH_AUTH_SOCK)$/;
const PROXY_ENV_NAME = /^(HTTP|HTTPS|NO|ALL)_PROXY$|^(http|https|no|all)_proxy$/;

/**
 * Build args passed by name, with each value in the builder's environment. Later sources override
 * earlier ones; empty values are skipped. A client setting is passed as `NAME=value` instead,
 * except a proxy the client already uses with that exact value.
 */
function buildArgsFromEnv(...sources: Array<Record<string, string | undefined> | undefined>) {
  const values = new Map<string, string>();
  for (const source of sources) {
    for (const [key, value] of Object.entries(source ?? {})) {
      if (value) values.set(key, value);
    }
  }

  const entries = [...values];
  const viaEnv = ([key, value]: [string, string]) =>
    PROXY_ENV_NAME.test(key) ? process.env[key] === value : !CLIENT_ENV_NAME.test(key);

  return {
    args: entries.flatMap((entry) => ["--build-arg", viaEnv(entry) ? entry[0] : entry.join("=")]),
    env: Object.fromEntries(entries.filter(viaEnv)),
  };
}

function extractLogs(outputs: string[]) {
  // Remove empty lines
  const cleanedOutputs = outputs.map((line) => line.trim()).filter((line) => line !== "");

  return cleanedOutputs.map((line) => line.trim()).join("\n");
}

export function formatCommandForDiagnostics(args: string[]): string {
  return args
    .map((arg, index) => {
      if (args[index - 1] !== "--build-arg") {
        return arg;
      }

      const separatorIndex = arg.indexOf("=");
      const key = separatorIndex === -1 ? arg : arg.slice(0, separatorIndex);
      return `${key}=[REDACTED]`;
    })
    .join(" ");
}

export type GenerateContainerfileOptions = {
  runtime: BuildRuntime;
  build: BuildManifest["build"];
  image: BuildManifest["image"];
  indexScript: string;
  entrypoint: string;
  compiledRunWorker?: {
    outfile: string;
    entryPoints: string[];
  };
  compileCacheDir?: string;
  /** Only `trigger build --image` sets it: deploy's index step is `DEPLOY_INDEX_STEP`. */
  indexStep?: ContainerfileIndexStep;
};

/**
 * How the index stage declares and runs its step: the ARG and ENV lines it adds (the ENV half in
 * the backslash-continued form the stages use) and the RUN line for the index command.
 */
export type ContainerfileIndexStep = {
  apiArgs: string;
  apiEnv: string;
  run: (command: string[]) => string;
};

// Deploy's index step reports to the API with these, written so a deploy Containerfile stays
// byte-identical
const DEPLOY_INDEX_STEP: ContainerfileIndexStep = {
  apiArgs: `ARG TRIGGER_SECRET_KEY
ARG TRIGGER_API_URL
`,
  apiEnv: `    TRIGGER_SECRET_KEY=\${TRIGGER_SECRET_KEY} \
    TRIGGER_API_URL=\${TRIGGER_API_URL} \
`,
  run: (command) => `RUN ${execForm(command)}`,
};

export function execForm(command: string[]) {
  return `[ ${command.map((arg) => `"${arg}"`).join(", ")} ]`;
}

/** Set in a named machine's image, so its runners only take warm starts for that machine. */
const NAMED_MACHINE_ENV = "TRIGGER_NAMED_MACHINE";

/** The Containerfile stage that builds a named machine's image. */
function machineStageName(machineId: string): string {
  return `machine-${machineId}`;
}

const FINAL_STAGE = "FROM base AS final\n";

/**
 * The stage with a machine's packages and instructions, which stays cached across deploys. Its
 * prefix differs from `machineStageName`'s, so no two machine ids share a stage name.
 */
function machineBaseStageName(machineId: string): string {
  return `machinebase-${machineId}`;
}

/**
 * The deployment's Containerfile with two stages per machine. The customization goes on `base`,
 * below the code, so its layers stay the same until the machine changes. The machine stage then
 * repeats the final stage on top, so it runs exactly the deployment's code and index.
 */
export function withMachineStages(containerfile: string, machines: NamedMachine[]): string {
  const finalStart = containerfile.lastIndexOf(FINAL_STAGE);
  if (finalStart === -1) {
    throw new Error("The Containerfile has no final stage to build machines from");
  }
  const finalStage = containerfile.slice(finalStart + FINAL_STAGE.length);
  const stages = machines
    .map((machine) => {
      const pkgs = Array.from(new Set(machine.image?.pkgs ?? []))
        .filter((pkg) => !DEFAULT_PACKAGES.includes(pkg))
        .sort();
      const instructions = (machine.image?.instructions ?? []).join("\n");
      const customization = [
        instructions,
        pkgs.length > 0 ? aptInstall(pkgs, { repair: instructions.length > 0 }) : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      return `
FROM base AS ${machineBaseStageName(machine.id)}

USER root
ENV DEBIAN_FRONTEND=noninteractive

${customization}

FROM ${machineBaseStageName(machine.id)} AS ${machineStageName(machine.id)}
${finalStage}
ENV ${NAMED_MACHINE_ENV}=${machine.id}
`;
    })
    .join("");

  return `${containerfile}\n${stages}`;
}

// "bun" and "bun-legacy" are the same node + bun image
const BUN_LEGACY_BASE_IMAGE =
  "triggerdotdev/bun:1.3-node20-bookworm@sha256:445d326788a0ba252e93c3923546fc06c44a5c303a0f476821f3f677864e160f";
const BUN_LEGACY_BUILD_IMAGE =
  "triggerdotdev/bun:1.3-node20-bookworm-build@sha256:3fbcebfc0eb098f70d7b3d29e81b26f59ef1c21887703b85621e9cfe50ab7bce";

// Prebuilt in base-images/; both maps must be bumped together, from one publish run
export const BASE_IMAGE: Record<BuildRuntime, string> = {
  bun: BUN_LEGACY_BASE_IMAGE,
  "bun-legacy": BUN_LEGACY_BASE_IMAGE,
  "bun-1.4":
    "triggerdotdev/bun:1.4-bookworm@sha256:ea45da91013847ccae499d91e9a569a258880bb0c8763b787947b23415554875",
  node: "triggerdotdev/node:24-bookworm@sha256:1f6a2ef17aa800d3aefdfffef610c9b06e3e5a40cb4f57a2ebf882ad7923d47e",
  "node-22":
    "triggerdotdev/node:22-bookworm@sha256:d5d5dc9aaca28cd89b06ad659e461f3c8b1dab4a3f05df8e6db0a77e01f09196",
  "node-24":
    "triggerdotdev/node:24-bookworm@sha256:1f6a2ef17aa800d3aefdfffef610c9b06e3e5a40cb4f57a2ebf882ad7923d47e",
  "node-26":
    "triggerdotdev/node:26-bookworm@sha256:cd5768c05afdc5fd437d39df5458679b05ee855144b1e590c8d69c19b0328f8c",
};

export const BUILD_IMAGE: Record<BuildRuntime, string> = {
  bun: BUN_LEGACY_BUILD_IMAGE,
  "bun-legacy": BUN_LEGACY_BUILD_IMAGE,
  "bun-1.4":
    "triggerdotdev/bun:1.4-bookworm-build@sha256:84de22f86f6934b3b4e4ede26fd92c8d66d2855e52de207e5754996762a03f78",
  node: "triggerdotdev/node:24-bookworm-build@sha256:f3c568e5fb5b2099b4c40c413505c201fa29b02cc88441b5a8c85b840fe50d5f",
  "node-22":
    "triggerdotdev/node:22-bookworm-build@sha256:aa50dd30fd74604d7059d2869066d2f7844761281bbf1c824c4f062234068be1",
  "node-24":
    "triggerdotdev/node:24-bookworm-build@sha256:f3c568e5fb5b2099b4c40c413505c201fa29b02cc88441b5a8c85b840fe50d5f",
  "node-26":
    "triggerdotdev/node:26-bookworm-build@sha256:5340ef78f66683f66bb54145aff8edcb579352a1f2e33f6d0de80623e944d852",
};

// Preinstalled in the published base images; must match base-images/images.json
export const DEFAULT_PACKAGES = ["busybox", "ca-certificates", "dumb-init", "git", "openssl"];

export const EMSIGN_COMPROMISE_DISTRUSTED_ROOTS = [
  "emSign_ECC_Root_CA_-_G3",
  "emSign_Root_CA_-_C1",
  "emSign_ECC_Root_CA_-_C3",
  "Comodo_AAA_Services_root",
];

export const EMSIGN_REJECT_DIR = "/usr/local/share/ca-certificates/emsign-block";

const OS_TRUST_STORE = "/etc/ssl/certs/ca-certificates.crt";

const rejectCompromisedIntermediates = `RUN mkdir -p ${EMSIGN_REJECT_DIR} && \\
${EMSIGN_COMPROMISE_REJECTED_INTERMEDIATES.map(
  ({ file, pemLines }) =>
    `  printf '%s\\n' \\\n${pemLines
      .map((line) => `    '${line}' \\`)
      .join("\n")}\n    > ${EMSIGN_REJECT_DIR}/${file}`
).join(" && \\\n")}`;

const distrustCompromisedRoots = `${rejectCompromisedIntermediates}
RUN sed -i -E 's#^(mozilla/(${EMSIGN_COMPROMISE_DISTRUSTED_ROOTS.join(
  "|"
)})\\.crt)$#!\\1#' /etc/ca-certificates.conf && \\
  update-ca-certificates --fresh
ENV NODE_OPTIONS=--use-openssl-ca
ENV SSL_CERT_FILE=\${SSL_CERT_FILE:-${OS_TRUST_STORE}} REQUESTS_CA_BUNDLE=\${REQUESTS_CA_BUNDLE:-${OS_TRUST_STORE}} PIP_CERT=\${PIP_CERT:-${OS_TRUST_STORE}}`;

// A custom base image owns its own hardening, trust store included
const trustStoreHardening = (customImage: string | undefined) =>
  customImage ? "" : distrustCompromisedRoots;

export async function generateContainerfile(options: GenerateContainerfileOptions) {
  switch (options.runtime) {
    case "node":
    case "node-22":
    case "node-24":
    case "node-26": {
      return await generateNodeContainerfile(options);
    }
    case "bun":
    case "bun-legacy":
    case "bun-1.4": {
      return await generateBunContainerfile(options);
    }
  }
}

// repair: apt-get install refuses to run on dpkg state an instruction left
// broken (the dpkg -i pattern). --allow-downgrades: a user pin of a
// preinstalled package is a downgrade by the time this runs.
function aptInstall(packages: string[], { repair }: { repair: boolean }): string {
  const repairStep = repair
    ? `apt-get --fix-broken install -y --no-install-recommends && \\
  `
    : "";

  return `RUN apt-get update && \\
  ${repairStep}apt-get install -y --no-install-recommends --allow-downgrades ${packages.join(" ")} && \\
  apt-get clean && \\
  rm -rf /var/lib/apt/lists/*`;
}

function aptRepair(): string {
  return `RUN apt-get update && \\
  apt-get --fix-broken install -y --no-install-recommends && \\
  apt-get clean && \\
  rm -rf /var/lib/apt/lists/*`;
}

// Must match base-images/images.json buildPackages, which the -build images preinstall
export const TOOLCHAIN_PACKAGES = "python3 make g++";

const parseGenerateOptions = (options: GenerateContainerfileOptions) => {
  const buildArgs = Object.entries(options.build.env || {})
    .flatMap(([key]) => `ARG ${key}`)
    .join("\n");

  const buildEnvVars = Object.entries(options.build.env || {})
    .flatMap(([key]) => `ENV ${key}=$${key}`)
    .join("\n");

  const postInstallCommands = (options.build.commands || []).map((cmd) => `RUN ${cmd}`).join("\n");

  const baseInstructions = (options.image?.instructions || []).join("\n");
  const userPackages = Array.from(new Set(options.image?.pkgs || []))
    .filter((pkg) => !DEFAULT_PACKAGES.includes(pkg))
    .sort();

  const customization = [
    baseInstructions,
    userPackages.length > 0
      ? aptInstall(userPackages, { repair: baseInstructions.length > 0 })
      : baseInstructions
        ? aptRepair()
        : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  // Instructions run once (FROM base) since their downloads are unbounded;
  // package-only projects keep the prebuilt toolchain and repeat the small install
  const buildFromBase = Boolean(baseInstructions) && !options.image?.buildBase;
  const buildStageCustomImage = buildFromBase ? options.image?.base : options.image?.buildBase;

  const buildStage = buildFromBase
    ? `FROM base AS build

RUN apt-get update && \\
  apt-get install -y --no-install-recommends ${TOOLCHAIN_PACKAGES} && \\
  apt-get clean && \\
  rm -rf /var/lib/apt/lists/*`
    : `FROM ${options.image?.buildBase ?? BUILD_IMAGE[options.runtime]} AS build

ENV DEBIAN_FRONTEND=noninteractive${customization ? `\n\n${customization}` : ""}

${trustStoreHardening(options.image?.buildBase)}`;

  return {
    baseImage: options.image?.base ?? BASE_IMAGE[options.runtime],
    buildStage,
    indexerNodeOptions: buildStageCustomImage
      ? "--max_old_space_size=8192"
      : "--max_old_space_size=8192 --use-openssl-ca",
    customization,
    buildArgs,
    buildEnvVars,
    postInstallCommands,
  };
};

// Packages stay external and load from node_modules, which needs package.json lookups turned
// back on.
export function bunCompileArgs(
  compiledRunWorker: NonNullable<GenerateContainerfileOptions["compiledRunWorker"]>
) {
  return [
    "env",
    // Bun inlines process.env.NODE_ENV when compiling the deployed worker.
    "NODE_ENV=production",
    "bun",
    "build",
    "--compile",
    "--bytecode",
    "--format=esm",
    "--splitting",
    "--sourcemap",
    "--packages=external",
    "--compile-autoload-package-json",
    // The flags the task run process passes to bun when it starts an uncompiled worker
    "--compile-exec-argv=--trace-uncaught --no-warnings",
    "--root=/app",
    // Keeps each file's on-disk name inside the executable, so the import.meta banner maps to it
    "--entry-naming=[dir]/[name].mjs",
    `--outfile=${compiledRunWorker.outfile}`,
    ...new Set(compiledRunWorker.entryPoints),
  ];
}

// Runs after the build commands, so files they generate are in the executable
function bunCompileStep(compiledRunWorker: GenerateContainerfileOptions["compiledRunWorker"]) {
  if (!compiledRunWorker) {
    return "";
  }

  return `
# Compile the run worker and the task files to bytecode, so runs start faster
RUN ${JSON.stringify(bunCompileArgs(compiledRunWorker))}
`;
}

async function generateBunContainerfile(options: GenerateContainerfileOptions) {
  const { baseImage, buildStage, buildArgs, buildEnvVars, postInstallCommands, customization } =
    parseGenerateOptions(options);
  const indexer = options.indexStep ?? DEPLOY_INDEX_STEP;

  // The node-less images have no node binary, so the run controller itself runs under bun.
  // The legacy node + bun image keeps the controller on node.
  const controllerBinary = isNodelessBunRuntime(options.runtime) ? "bun" : "node";

  return `# syntax=docker/dockerfile:1
# check=skip=SecretsUsedInArgOrEnv
FROM ${baseImage} AS base

ENV DEBIAN_FRONTEND=noninteractive

${customization}

${trustStoreHardening(options.image?.base)}

${buildStage}

USER bun
WORKDIR /app

${buildArgs}

${buildEnvVars}

COPY --chown=bun:bun package.json ./
RUN bun install --production --no-save

# Now copy all the files
# IMPORTANT: Do this after running npm install because npm i will wipe out the node_modules directory
COPY --chown=bun:bun . .

${postInstallCommands}

# node_modules may not exist when there are no dependencies to install
RUN mkdir -p node_modules
${bunCompileStep(options.compiledRunWorker)}
FROM scratch AS code

COPY --from=build --exclude=node_modules /app /app

FROM build AS indexer

USER bun
WORKDIR /app

ARG TRIGGER_PROJECT_ID
ARG TRIGGER_DEPLOYMENT_ID
ARG TRIGGER_DEPLOYMENT_VERSION
ARG TRIGGER_CONTENT_HASH
ARG TRIGGER_PROJECT_REF
ARG NODE_EXTRA_CA_CERTS
${indexer.apiArgs}ARG TRIGGER_PREVIEW_BRANCH
ARG ${BUILDS_MACHINE_IMAGES_ARG}

ENV TRIGGER_PROJECT_ID=\${TRIGGER_PROJECT_ID} \
    TRIGGER_DEPLOYMENT_ID=\${TRIGGER_DEPLOYMENT_ID} \
    TRIGGER_DEPLOYMENT_VERSION=\${TRIGGER_DEPLOYMENT_VERSION} \
    TRIGGER_PROJECT_REF=\${TRIGGER_PROJECT_REF} \
    TRIGGER_CONTENT_HASH=\${TRIGGER_CONTENT_HASH} \
${indexer.apiEnv}    TRIGGER_PREVIEW_BRANCH=\${TRIGGER_PREVIEW_BRANCH} \
    ${BUILDS_MACHINE_IMAGES_ARG}=\${${BUILDS_MACHINE_IMAGES_ARG}} \
    NODE_EXTRA_CA_CERTS=\${NODE_EXTRA_CA_CERTS} \
    NODE_ENV=production

ARG TARGETPLATFORM
ARG BUILDPLATFORM
ENV BUILDPLATFORM=$BUILDPLATFORM TARGETPLATFORM=$TARGETPLATFORM

# Run the indexer
${indexer.run(["bun", "run", options.indexScript])}

# Development or production stage builds upon the base stage
FROM base AS final

USER bun
WORKDIR /app

ARG TRIGGER_PROJECT_ID
ARG TRIGGER_CONTENT_HASH
ARG TRIGGER_PROJECT_REF
ARG NODE_EXTRA_CA_CERTS

ENV TRIGGER_PROJECT_ID=\${TRIGGER_PROJECT_ID} \
    TRIGGER_CONTENT_HASH=\${TRIGGER_CONTENT_HASH} \
    TRIGGER_PROJECT_REF=\${TRIGGER_PROJECT_REF} \
    UV_USE_IO_URING=0 \
    NODE_EXTRA_CA_CERTS=\${NODE_EXTRA_CA_CERTS} \
    NODE_ENV=production

# Unchanged dependencies produce an identical layer that repeat deploys skip
COPY --from=build --chown=bun:bun /app/node_modules ./node_modules

COPY --from=code --chown=bun:bun /app ./

# Copy the index.json file from the indexer stage
COPY --from=indexer --chown=bun:bun /app/index.json ./

ENTRYPOINT [ "dumb-init", "${controllerBinary}", "${options.entrypoint}" ]
CMD []
`;
}

async function generateNodeContainerfile(options: GenerateContainerfileOptions) {
  const {
    baseImage,
    buildStage,
    indexerNodeOptions,
    buildArgs,
    buildEnvVars,
    postInstallCommands,
    customization,
  } = parseGenerateOptions(options);
  const indexer = options.indexStep ?? DEPLOY_INDEX_STEP;

  return `# syntax=docker/dockerfile:1
# check=skip=SecretsUsedInArgOrEnv
FROM ${baseImage} AS base

ENV DEBIAN_FRONTEND=noninteractive

${customization}

${trustStoreHardening(options.image?.base)}

${buildStage}

USER node
WORKDIR /app

${buildArgs}

${buildEnvVars}

ENV NODE_ENV=production
ENV NPM_CONFIG_UPDATE_NOTIFIER=false

COPY --chown=node:node package.json ./
RUN npm i --no-audit --no-fund --no-save --no-package-lock

# Now copy all the files
# IMPORTANT: Do this after running npm install because npm i will wipe out the node_modules directory
COPY --chown=node:node . .

${postInstallCommands}

# IMPORTANT: Doing this again to fix an issue with prisma generate removing the files in node_modules/trigger.dev for some reason...
COPY --chown=node:node . .

# node_modules may not exist when there are no dependencies to install
RUN mkdir -p node_modules

FROM scratch AS code

COPY --from=build --exclude=node_modules /app /app

FROM build AS indexer

USER node
WORKDIR /app

ARG TRIGGER_PROJECT_ID
ARG TRIGGER_DEPLOYMENT_ID
ARG TRIGGER_DEPLOYMENT_VERSION
ARG TRIGGER_CONTENT_HASH
ARG TRIGGER_PROJECT_REF
ARG NODE_EXTRA_CA_CERTS
${indexer.apiArgs}ARG TRIGGER_PREVIEW_BRANCH
ARG ${BUILDS_MACHINE_IMAGES_ARG}

ENV TRIGGER_PROJECT_ID=\${TRIGGER_PROJECT_ID} \
    TRIGGER_DEPLOYMENT_ID=\${TRIGGER_DEPLOYMENT_ID} \
    TRIGGER_DEPLOYMENT_VERSION=\${TRIGGER_DEPLOYMENT_VERSION} \
    TRIGGER_PROJECT_REF=\${TRIGGER_PROJECT_REF} \
    TRIGGER_CONTENT_HASH=\${TRIGGER_CONTENT_HASH} \
${indexer.apiEnv}    TRIGGER_PREVIEW_BRANCH=\${TRIGGER_PREVIEW_BRANCH} \
    ${BUILDS_MACHINE_IMAGES_ARG}=\${${BUILDS_MACHINE_IMAGES_ARG}} \
    TRIGGER_LOG_LEVEL=debug \
    NODE_EXTRA_CA_CERTS=\${NODE_EXTRA_CA_CERTS} \
    NODE_ENV=production \
    NODE_OPTIONS="${indexerNodeOptions}"

ARG TARGETPLATFORM
ARG BUILDPLATFORM
ENV BUILDPLATFORM=$BUILDPLATFORM TARGETPLATFORM=$TARGETPLATFORM

# Run the indexer
${indexer.run(["node", options.indexScript])}

# Development or production stage builds upon the base stage
FROM base AS final

USER node
WORKDIR /app

ARG TRIGGER_PROJECT_ID
ARG TRIGGER_CONTENT_HASH
ARG TRIGGER_PROJECT_REF
ARG NODE_EXTRA_CA_CERTS

ENV TRIGGER_PROJECT_ID=\${TRIGGER_PROJECT_ID} \
    TRIGGER_CONTENT_HASH=\${TRIGGER_CONTENT_HASH} \
    TRIGGER_PROJECT_REF=\${TRIGGER_PROJECT_REF} \
    UV_USE_IO_URING=0 \
    NODE_EXTRA_CA_CERTS=\${NODE_EXTRA_CA_CERTS} \
    NODE_ENV=production

# Unchanged dependencies produce an identical layer that repeat deploys skip
COPY --from=build --chown=node:node /app/node_modules ./node_modules

COPY --from=code --chown=node:node /app ./

# Copy the index.json file from the indexer stage
COPY --from=indexer --chown=node:node /app/index.json ./
${
  options.compileCacheDir
    ? `
# The indexer filled Node's compile cache, so runs skip compiling most of the bundle
COPY --from=indexer --chown=node:node ${options.compileCacheDir} ${options.compileCacheDir}
`
    : ""
}
ENTRYPOINT [ "dumb-init", "node", "${options.entrypoint}" ]
CMD []
`;
}

// If apiUrl is something like http://localhost:3030, we need to convert it to http://host.docker.internal:3030
// this way the indexing will work because the docker image can reach the local server
function normalizeApiUrlForBuild(apiUrl: string): string {
  return apiUrl.replace("localhost", "host.docker.internal");
}

function getHostIP() {
  const interfaces = networkInterfaces();

  for (const [_name, iface] of Object.entries(interfaces)) {
    if (!iface) {
      continue;
    }

    for (const net of iface) {
      // Skip internal/loopback and non-IPv4 addresses
      if (!net.internal && net.family === "IPv4") {
        return net.address;
      }
    }
  }

  return "127.0.0.1";
}

function getAddHost(apiUrl: string) {
  if (apiUrl.includes("host.docker.internal")) {
    return `host.docker.internal:${getHostIP()}`;
  }

  return;
}

function extractRegistryHostFromImageTag(imageTag: string): string | undefined {
  const host = imageTag.split("/")[0];

  if (!host || !host.includes(".")) {
    return undefined;
  }

  return host;
}

function getProjectCacheRefFromImageTag(imageTag: string): string {
  const lastColonIndex = imageTag.lastIndexOf(":");
  return `${imageTag.substring(0, lastColonIndex)}:cache`;
}

async function getDockerUsernameAndPassword(
  apiClient: CliApiClient,
  deploymentId: string
): Promise<{ username: string; password: string }> {
  if (process.env.TRIGGER_DOCKER_USERNAME && process.env.TRIGGER_DOCKER_PASSWORD) {
    return {
      username: process.env.TRIGGER_DOCKER_USERNAME,
      password: process.env.TRIGGER_DOCKER_PASSWORD,
    };
  }

  const result = await apiClient.generateRegistryCredentials(deploymentId);

  if (!result.success) {
    logger.debug("Failed to generate registry credentials", {
      error: result.error,
      deploymentId,
    });
    throw new Error("Failed to generate registry credentials");
  }

  return {
    username: result.data.username,
    password: result.data.password,
  };
}

function isQemuRegistered() {
  try {
    // Check a single QEMU handler
    const binfmt = readFileSync("/proc/sys/fs/binfmt_misc/qemu-aarch64", "utf8");
    return binfmt.includes("enabled");
  } catch (_e) {
    return false;
  }
}

function isMultiPlatform(imagePlatform: string) {
  return imagePlatform.split(",").length > 1;
}

async function ensureQemuRegistered(imagePlatform: string) {
  if (isLinux && isMultiPlatform(imagePlatform) && !isQemuRegistered()) {
    logger.debug("Registering QEMU for multi-platform build...");

    const ensureQemuProcess = x("docker", [
      "run",
      "--rm",
      "--privileged",
      "multiarch/qemu-user-static",
      "--reset",
      "-p",
      "yes",
    ]);

    const logs: string[] = [];
    for await (const line of ensureQemuProcess) {
      logger.debug(line);
      logs.push(line);
    }

    if (ensureQemuProcess.exitCode !== 0) {
      logger.error("Failed to register QEMU for multi-platform build", {
        exitCode: ensureQemuProcess.exitCode,
        logs: logs.join("\n"),
      });
    }
  }
}

const BuildKitMetadata = z.object({
  "buildx.build.ref": z.string().optional(),
  "containerimage.descriptor": z
    .object({
      mediaType: z.string(),
      digest: z.string(),
      size: z.number(),
    })
    .optional(),
  "containerimage.digest": z.string().optional(),
  "containerimage.config.digest": z.string().optional(),
  "image.name": z.string().optional(),
});

// Don't push if the image tag is a local address, unless the user explicitly wants to push
function shouldPush(imageTag: string, push?: boolean) {
  switch (push) {
    case true: {
      return true;
    }
    case false: {
      return false;
    }
    case undefined: {
      return !(
        imageTag.startsWith("localhost") ||
        imageTag.startsWith("127.0.0.1") ||
        imageTag.startsWith("0.0.0.0")
      );
    }
    default: {
      assertExhaustive(push);
    }
  }
}

// Don't load if we're pushing, unless the user explicitly wants to load
function shouldLoad(load?: boolean, push?: boolean) {
  switch (load) {
    case true: {
      return true;
    }
    case false: {
      return false;
    }
    case undefined: {
      return !push;
    }
    default: {
      assertExhaustive(load);
    }
  }
}

function getOutputOptions({
  imageTag,
  push,
  load,
  compression,
  compressionLevel,
  forceCompression,
  isLocalBuild,
}: {
  imageTag?: string;
  push?: boolean;
  load?: boolean;
  compression?: "zstd" | "gzip";
  compressionLevel?: number;
  forceCompression?: boolean;
  isLocalBuild: boolean;
}): string[] {
  // type=docker exports directly into the local Docker daemon (what --load does).
  // type=image builds a registry-format image that can be pushed.
  // They're mutually exclusive: type=docker doesn't support push/compression,
  // and type=image silently ignores "load=true".
  // Only use type=docker for local builds to avoid affecting remote builds.
  // Note: type=docker doesn't support compression options or rewrite-timestamp,
  // so it will use the actual build time and default compression.
  if (isLocalBuild && load && !push) {
    const outputOptions: string[] = ["type=docker"];

    if (imageTag) {
      outputOptions.push(`name=${imageTag}`);
    }

    return outputOptions;
  }

  // `rewrite-timestamp` is incompatible with the buildx docker driver's
  // implicit `unpack=true` on push (used by e.g. orbstack's default builder).
  // Provide an env-var escape hatch so local-dev deploys can opt out.
  const skipRewriteTimestamp = process.env.TRIGGER_BUILD_SKIP_REWRITE_TIMESTAMP === "1";
  const outputOptions: string[] = ["type=image", "oci-mediatypes=true"];
  if (!skipRewriteTimestamp) {
    outputOptions.push("rewrite-timestamp=true");
  }

  if (imageTag) {
    outputOptions.push(`name=${imageTag}`);
  }

  if (push) {
    outputOptions.push("push=true");
  }

  // Only add compression args when using zstd (gzip is the default, no args needed)
  if (compression === "zstd") {
    outputOptions.push("compression=zstd");

    if (compressionLevel !== undefined) {
      outputOptions.push(`compression-level=${compressionLevel}`);
    }
  }

  if (forceCompression) {
    outputOptions.push("force-compression=true");
  }

  return outputOptions;
}
