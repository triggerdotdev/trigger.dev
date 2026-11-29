import { z } from "zod/v4";
import {
  QueueGateManifest,
  QueueManifest,
  RetryOptions,
  BufferConfig,
  ScheduleMetadata,
  TaskConcurrencyManifest,
  ConcurrencyLimitManifest,
} from "./schemas.js";
import { MachineConfig } from "./common.js";
import { SandboxTaskConfig } from "./executionPolicy.js";
import { NamedMachines } from "./machines.js";
import {
  WebhookVerifierArtifact,
  WebhookRoutingTarget,
  WebhookSecretProvisioning,
} from "./webhookConfig.js";

export const AgentConfig = z.object({
  type: z.string(), // "ai-sdk-chat" initially, extensible for future agent types
  /** The agent's `versionSkew` setting (`chat.agent` only). */
  versionSkew: z.string().max(32).optional(),
  /** True when the agent's SDK can continue a turn handed over mid-turn by an older run. */
  turnHandover: z.boolean().optional(),
});

export type AgentConfig = z.infer<typeof AgentConfig>;

export const TaskResource = z.object({
  id: z.string(),
  description: z.string().optional(),
  filePath: z.string(),
  exportName: z.string().optional(),
  queue: QueueManifest.extend({ name: z.string().optional() }).optional(),
  gates: QueueGateManifest.array().max(2).optional(),
  concurrency: TaskConcurrencyManifest.optional(),
  retry: RetryOptions.optional(),
  machine: MachineConfig.optional(),
  triggerSource: z.string().optional(),
  agentConfig: AgentConfig.optional(),
  buffer: BufferConfig.optional(),
  sandbox: SandboxTaskConfig.optional(),
  schedule: ScheduleMetadata.optional(),
  maxDuration: z.number().optional(),
  ttl: z.string().or(z.number().nonnegative().int()).optional(),
  // JSONSchema type - using z.unknown() for runtime validation to accept JSONSchema7
  payloadSchema: z.unknown().optional(),
});

export type TaskResource = z.infer<typeof TaskResource>;

export const BackgroundWorkerSourceFileMetadata = z.object({
  filePath: z.string(),
  contents: z.string(),
  contentHash: z.string(),
  taskIds: z.array(z.string()),
});

export type BackgroundWorkerSourceFileMetadata = z.infer<typeof BackgroundWorkerSourceFileMetadata>;

export const PromptResource = z.object({
  id: z.string(),
  description: z.string().optional(),
  filePath: z.string(),
  exportName: z.string().optional(),
  /** The default template content */
  content: z.string().optional(),
  /** Default model identifier */
  model: z.string().optional(),
  /** Default model config (temperature, maxTokens, etc.) */
  config: z.record(z.string(), z.unknown()).optional(),
  /** JSONSchema7 for template variables */
  variableSchema: z.unknown().optional(),
});

export type PromptResource = z.infer<typeof PromptResource>;

export const WebhookEndpointResource = z.object({
  id: z.string(),
  description: z.string().optional(),
  filePath: z.string(),
  exportName: z.string().optional(),
  source: z.string(),
  verifierArtifact: WebhookVerifierArtifact,
  secretProvisioning: WebhookSecretProvisioning.optional(),
  setupPrompt: z.string().max(20_000).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type WebhookEndpointResource = z.infer<typeof WebhookEndpointResource>;

export const WebhookSubscriberResource = z.object({
  endpointId: z.string(),
  target: WebhookRoutingTarget,
});
export type WebhookSubscriberResource = z.infer<typeof WebhookSubscriberResource>;

export const BackgroundWorkerMetadata = z.object({
  packageVersion: z.string(),
  contentHash: z.string(),
  cliPackageVersion: z.string().optional(),
  tasks: z.array(TaskResource),
  prompts: z.array(PromptResource).optional(),
  webhookEndpoints: z.array(WebhookEndpointResource).optional(),
  webhookSubscribers: z.array(WebhookSubscriberResource).optional(),
  queues: z.array(QueueManifest).optional(),
  concurrencyLimits: z.array(ConcurrencyLimitManifest).optional(),
  /** The machines from `defineMachine()` the tasks use; the CLI builds an image for each. */
  machines: NamedMachines.optional(),
  sourceFiles: z.array(BackgroundWorkerSourceFileMetadata).optional(),
  runtime: z.string().optional(),
  runtimeVersion: z.string().optional(),
  /**
   * A command that starts the deployed worker offline and imports the config and task files without
   * running any task, for a host to prime a snapshot of the image with.
   */
  warmupCommand: z.array(z.string()).optional(),
});

export type BackgroundWorkerMetadata = z.infer<typeof BackgroundWorkerMetadata>;

export const ImageDetailsMetadata = z.object({
  contentHash: z.string(),
  imageTag: z.string(),
});

export type ImageDetailsMetadata = z.infer<typeof ImageDetailsMetadata>;
