import { z } from "zod/v4";
import { ConfigManifest } from "./config.js";
import { NamedMachines } from "./machines.js";
import {
  PromptManifest,
  QueueManifest,
  SkillManifest,
  TaskFile,
  TaskManifest,
  WebhookEndpointManifest,
  WebhookSubscriberManifest,
  ConcurrencyLimitManifest,
} from "./schemas.js";

export const BuildExternal = z.object({
  name: z.string(),
  version: z.string(),
});

export type BuildExternal = z.infer<typeof BuildExternal>;

export const BuildTarget = z.enum(["dev", "deploy", "unmanaged"]);

export type BuildTarget = z.infer<typeof BuildTarget>;

export const ConfigRuntime = z.enum([
  "node",
  "node-22",
  "node-24",
  "node-26",
  // Deprecated aliases, kept for backwards compatibility. Use "node-24"/"node-26" instead.
  "experimental-node-24",
  "experimental-node-26",
  // "bun" and "bun-legacy" are the same runtime: bun 1.3 alongside a node binary. "bun" stays the
  // default spelling so existing configs, bundles and build extensions keep working unchanged.
  "bun",
  "bun-legacy",
  // Node-less bun runtime: the image contains no node binary.
  "bun-1.4",
]);

export type ConfigRuntime = z.infer<typeof ConfigRuntime>;

export const BuildRuntime = z.enum([
  "node",
  "node-22",
  "node-24",
  "node-26",
  "bun",
  "bun-legacy",
  "bun-1.4",
]);

export type BuildRuntime = z.infer<typeof BuildRuntime>;

export const BuildManifest = z.object({
  target: BuildTarget,
  packageVersion: z.string(),
  cliPackageVersion: z.string(),
  contentHash: z.string(),
  runtime: BuildRuntime,
  environment: z.string(),
  branch: z.string().optional(),
  config: ConfigManifest,
  files: z.array(TaskFile),
  sources: z.record(
    z.string(),
    z.object({
      contents: z.string(),
      contentHash: z.string(),
    })
  ),
  outputPath: z.string(),
  runWorkerEntryPoint: z.string(), // Dev & Deploy has a runWorkerEntryPoint
  runControllerEntryPoint: z.string().optional(), // Only deploy has a runControllerEntryPoint
  indexWorkerEntryPoint: z.string(), // Dev & Deploy has a indexWorkerEntryPoint
  indexControllerEntryPoint: z.string().optional(), // Only deploy has a indexControllerEntryPoint
  loaderEntryPoint: z.string().optional(),
  initEntryPoint: z.string().optional(), // Optional init.ts entry point
  /** Where the image build writes the run worker compiled to a Bun executable, when it does. */
  compiledRunWorkerPath: z.string().optional(),
  // Deploys on Node runtimes that can use a compile cache built in the image
  compileCacheDir: z.string().optional(),
  configPath: z.string(),
  externals: BuildExternal.array().optional(),
  build: z.object({
    env: z.record(z.string(), z.string()).optional(),
    commands: z.array(z.string()).optional(),
  }),
  customConditions: z.array(z.string()).optional(),
  deploy: z.object({
    env: z.record(z.string(), z.string()).optional(),
    sync: z
      .object({
        env: z.record(z.string(), z.string()).optional(),
        parentEnv: z.record(z.string(), z.string()).optional(),
        secretEnv: z.record(z.string(), z.string()).optional(),
        secretParentEnv: z.record(z.string(), z.string()).optional(),
      })
      .optional(),
  }),
  image: z
    .object({
      pkgs: z.array(z.string()).optional(),
      instructions: z.array(z.string()).optional(),
      base: z.string().optional(),
      buildBase: z.string().optional(),
    })
    .optional(),
  otelImportHook: z
    .object({
      include: z.array(z.string()).optional(),
      exclude: z.array(z.string()).optional(),
    })
    .optional(),
  /** Maps output file paths to their content hashes for deduplication during dev */
  outputHashes: z.record(z.string(), z.string()).optional(),
  /** Skills discovered and bundled into `.trigger/skills/{id}/` under `outputPath`. */
  skills: SkillManifest.array().optional(),
});

export type BuildManifest = z.infer<typeof BuildManifest>;

export const IndexMessage = z.object({
  type: z.literal("index"),
  data: z.object({
    build: BuildManifest,
  }),
});

export type IndexMessage = z.infer<typeof IndexMessage>;

export const WorkerManifest = z.object({
  configPath: z.string(),
  tasks: TaskManifest.array(),
  prompts: PromptManifest.array().optional(),
  skills: SkillManifest.array().optional(),
  webhookEndpoints: WebhookEndpointManifest.array().optional(),
  webhookSubscribers: WebhookSubscriberManifest.array().optional(),
  unclaimedSessionWebhooks: z.array(z.string()).optional(), // session.webhook descriptors no agent listed
  queues: QueueManifest.array().optional(),
  concurrencyLimits: ConcurrencyLimitManifest.array().optional(),
  /** The machines from `machine()` the tasks use, one per id. Deploys only. */
  machines: NamedMachines.optional(),
  workerEntryPoint: z.string(),
  compiledWorkerPath: z.string().optional(),
  controllerEntryPoint: z.string().optional(),
  loaderEntryPoint: z.string().optional(),
  initEntryPoint: z.string().optional(), // Optional init.ts entry point
  compileCacheDir: z.string().optional(),
  runtime: BuildRuntime,
  runtimeVersion: z.string().optional(),
  customConditions: z.array(z.string()).optional(),
  timings: z.record(z.string(), z.number()).optional(),
  processKeepAlive: z
    .object({
      enabled: z.boolean(),
      maxExecutionsPerProcess: z.number().int().positive().optional(),
    })
    .optional(),

  otelImportHook: z
    .object({
      include: z.array(z.string()).optional(),
      exclude: z.array(z.string()).optional(),
    })
    .optional(),

  /** From the project config's `telemetry` options that the run controller applies. */
  telemetry: z
    .object({
      tokenInOtlpHeaders: z.boolean().optional(),
    })
    .optional(),
});

export type WorkerManifest = z.infer<typeof WorkerManifest>;

export const WorkerManifestMessage = z.object({
  type: z.literal("worker-manifest"),
  data: z.object({
    manifest: WorkerManifest,
  }),
});

export type WorkerManifestMessage = z.infer<typeof WorkerManifestMessage>;

export const ImportError = z.object({
  message: z.string(),
  file: z.string(),
  stack: z.string().optional(),
  name: z.string().optional(),
});

export type ImportError = z.infer<typeof ImportError>;

export const ImportTaskFileErrors = z.array(ImportError);

export type ImportTaskFileErrors = z.infer<typeof ImportTaskFileErrors>;
