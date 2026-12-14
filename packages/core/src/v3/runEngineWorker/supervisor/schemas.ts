import { z } from "zod/v4";
import { WeightedWorkerQueueSubscriptions } from "../workerQueue.js";
import { discriminatedUnion } from "../../utils/zod.js";
import { TaskRunExecutionResult } from "../../schemas/common.js";
import {
  MachineResources,
  DequeuedMessage,
  StartRunAttemptResult,
  CompleteRunAttemptResult,
  RunExecutionData,
  CheckpointInput,
  ContinueRunExecutionResult,
} from "../../schemas/runEngine.js";
import { RunTokenHeartbeatReport } from "../runTokenRefresh.js";

export const WorkerApiHeartbeatRequestBody = z.object({
  cpu: z.object({
    used: z.number(),
    available: z.number(),
  }),
  memory: z.object({
    used: z.number(),
    available: z.number(),
  }),
  tasks: z.array(z.string()),
});
export type WorkerApiHeartbeatRequestBody = z.infer<typeof WorkerApiHeartbeatRequestBody>;

export const WorkerApiHeartbeatResponseBody = z.object({
  ok: z.literal(true),
});
export type WorkerApiHeartbeatResponseBody = z.infer<typeof WorkerApiHeartbeatResponseBody>;

export const WorkerApiSuspendRunRequestBody = discriminatedUnion("success", [
  z.object({
    success: z.literal(true),
    checkpoint: CheckpointInput,
  }),
  z.object({
    success: z.literal(false),
    error: z.string(),
  }),
]);
export type WorkerApiSuspendRunRequestBody = z.infer<typeof WorkerApiSuspendRunRequestBody>;

/**
 * `discarded` is the platform's final answer that it did not store the checkpoint. It rides on
 * `ok: true` so that a caller unaware of it still treats the suspend as delivered.
 */
export const WorkerApiSuspendRunResponseBody = z.object({
  ok: z.literal(true),
  environmentId: z.string().optional(),
  discarded: z.object({ error: z.string() }).optional(),
});
export type WorkerApiSuspendRunResponseBody = z.infer<typeof WorkerApiSuspendRunResponseBody>;

export const WorkerApiContinueRunExecutionRequestBody = ContinueRunExecutionResult;
export type WorkerApiContinueRunExecutionRequestBody = z.infer<
  typeof WorkerApiContinueRunExecutionRequestBody
>;

export const WorkerApiRunRestoreOutcomeRequestBody = z.object({
  // `fallback` requeues a run that has not started onto the worker queue the platform falls back to.
  outcome: z.enum(["requeue", "fail", "fallback"]),
  reason: z.string().max(256),
  // Matches the cap the engine applies to a run error's message.
  message: z
    .string()
    .max(16 * 1024)
    .optional(),
});
export type WorkerApiRunRestoreOutcomeRequestBody = z.infer<
  typeof WorkerApiRunRestoreOutcomeRequestBody
>;

export const WorkerApiRunRestoreOutcomeResponseBody = z.object({
  ok: z.literal(true),
});
export type WorkerApiRunRestoreOutcomeResponseBody = z.infer<
  typeof WorkerApiRunRestoreOutcomeResponseBody
>;

export const WorkerApiRunReleaseRequestBody = z.object({
  reason: z.string().min(1).max(256),
});
export type WorkerApiRunReleaseRequestBody = z.infer<typeof WorkerApiRunReleaseRequestBody>;

export const WorkerApiRunReleaseResponseBody = z.object({
  ok: z.literal(true),
  // False when the run could not be requeued, as when its dequeue budget is used up, so it failed.
  requeued: z.boolean(),
});
export type WorkerApiRunReleaseResponseBody = z.infer<typeof WorkerApiRunReleaseResponseBody>;

export const WorkerApiConnectRequestBody = z.object({
  metadata: z.record(z.string(), z.any()),
});
export type WorkerApiConnectRequestBody = z.infer<typeof WorkerApiConnectRequestBody>;

export const WorkerApiConnectResponseBody = z.object({
  ok: z.literal(true),
  workerGroup: z.object({
    type: z.string(),
    name: z.string(),
  }),
});
export type WorkerApiConnectResponseBody = z.infer<typeof WorkerApiConnectResponseBody>;

export const WorkerQueueClass = z.enum(["default", "scheduled"]);
export type WorkerQueueClass = z.infer<typeof WorkerQueueClass>;

export const WorkerApiDequeueRequestBody = z
  .object({
    maxResources: MachineResources.optional(),
    /** Legacy selection. Absent or "default" targets the worker group's base queue. */
    queueClass: WorkerQueueClass.optional(),
    /** V2 selection. The server derives region from the authenticated worker. */
    subscriptions: WeightedWorkerQueueSubscriptions.optional(),
  })
  .refine((body) => body.queueClass === undefined || body.subscriptions === undefined, {
    message: "queueClass and subscriptions are mutually exclusive",
    path: ["subscriptions"],
  });
export type WorkerApiDequeueRequestBody = z.infer<typeof WorkerApiDequeueRequestBody>;

export const WorkerApiDequeueResponseBody = DequeuedMessage.array();
export type WorkerApiDequeueResponseBody = z.infer<typeof WorkerApiDequeueResponseBody>;

export const USAGE_JWT_REFRESH_BEFORE_EXPIRY_SECONDS = 5 * 60;

export const WorkerApiRunHeartbeatRequestBody = z.object({
  cpu: z.number().optional(),
  memory: z.number().optional(),
  // A malformed report must never fail the heartbeat itself.
  runToken: RunTokenHeartbeatReport.optional().catch(undefined),
  /** The same report for the attempt's telemetry token, from runners that refresh it. */
  telemetryToken: RunTokenHeartbeatReport.optional().catch(undefined),
  /**
   * The same report from a runner whose attempt was given its environment's long-lived token in
   * place of a telemetry token. A due report is answered in the response's `telemetryToken`, with
   * the token an attempt starting now would be given. Its own field, so a supervisor or webapp
   * built before it drops the report whole and never reads it as a telemetry token's.
   */
  environmentToken: RunTokenHeartbeatReport.optional().catch(undefined),
  usageJwt: z
    .object({ expiresAt: z.number().finite(), attemptNumber: z.number().int().positive() })
    .optional()
    .catch(undefined),
  /** Set by the supervisor, not the runner, when it holds the run's binding without a run token. */
  needsRunToken: z.boolean().optional().catch(undefined),
});
export type WorkerApiRunHeartbeatRequestBody = z.infer<typeof WorkerApiRunHeartbeatRequestBody>;

export const WorkerApiRunHeartbeatResponseBody = z.object({
  ok: z.literal(true),
  /** A replacement TRIGGER_RUN_TOKEN, only when the runner's reported token is due for refresh. */
  runToken: z.string().optional(),
  /**
   * A replacement for the token the runner reported in `telemetryToken` or `environmentToken`,
   * only when that one is due for refresh. For an environment token it is a telemetry token
   * where the platform now signs them, and a newer environment token where it doesn't.
   */
  telemetryToken: z.string().optional(),
  /** Scoped billing credential. Never a worker token or a signing key. */
  usageJwt: z.string().optional(),
  usageJwtError: z.literal("refresh_failed").optional(),
});
export type WorkerApiRunHeartbeatResponseBody = z.infer<typeof WorkerApiRunHeartbeatResponseBody>;

export const WorkerApiRunAttemptStartRequestBody = z.object({
  isWarmStart: z.boolean().optional(),
  /** Set by the supervisor only when this runner can receive a secret proxy binding. */
  supportsSecretProxy: z.boolean().optional(),
  /** Set by the supervisor only when this runner's interceptor enforces a restricted network. */
  supportsNetworkPolicy: z.boolean().optional(),
  // Set by the supervisor, not the runner. A value this webapp cannot accept drops the stamp, never the attempt.
  workerCell: z.string().max(64).optional().catch(undefined),
  workerLane: z.string().max(32).optional().catch(undefined),
  /** Set by runners that report and install run-token refreshes, so the attempt can get a short-lived token. */
  supportsRunTokenRefresh: z.boolean().optional().catch(undefined),
  /**
   * Set by runners whose task process sends its current telemetry token with every export and
   * installs refreshes, so the attempt can get a short-lived one.
   */
  supportsTelemetryTokenRefresh: z.boolean().optional().catch(undefined),
  supportsUsageJwtRefresh: z.boolean().optional().catch(undefined),
  supportsRootKeyFreeExecution: z.boolean().optional().catch(undefined),
  /** Dev clients that never inject an environment key request a token even on self-hosted servers. */
  requestDevRunToken: z.boolean().optional().catch(undefined),
});
export type WorkerApiRunAttemptStartRequestBody = z.infer<
  typeof WorkerApiRunAttemptStartRequestBody
>;

export const SecretProxyExecution = z.object({
  runId: z.string().min(1),
  attempt: z.number().int().positive(),
  expiresAtMs: z.number().int().positive(),
  /** Proxy-only variable hosts. Empty only for a restricted network with no proxy-only variables. */
  allowedHosts: z.array(z.string().min(1).max(253)).max(256),
  /** Present only for a restricted network: the HTTPS hosts (exact or `*.`) it may reach. */
  network: z.object({ allow: z.array(z.string().min(1).max(253)).max(256) }).optional(),
});
export type SecretProxyExecution = z.infer<typeof SecretProxyExecution>;

export const WorkerApiContinueRunExecutionResponseBody = ContinueRunExecutionResult.extend({
  runToken: z.string().optional(),
  secretProxy: SecretProxyExecution.optional(),
});
export type WorkerApiContinueRunExecutionResponseBody = z.infer<
  typeof WorkerApiContinueRunExecutionResponseBody
>;

export const WorkerApiRunAttemptStartResponseBody = StartRunAttemptResult.and(
  z.object({
    envVars: z.record(z.string(), z.string()),
    requiresRunToken: z.boolean().optional(),
    secretProxy: SecretProxyExecution.optional(),
  })
);
export type WorkerApiRunAttemptStartResponseBody = z.infer<
  typeof WorkerApiRunAttemptStartResponseBody
>;

export const WorkerApiRunAttemptCompleteRequestBody = z.object({
  completion: TaskRunExecutionResult,
  attemptNumber: z.number().int().positive().safe().optional(),
  /** Queue any retry for a new runner instead of retrying on this one, e.g. when it was killed. */
  forceRequeue: z.boolean().optional(),
});
export type WorkerApiRunAttemptCompleteRequestBody = z.infer<
  typeof WorkerApiRunAttemptCompleteRequestBody
>;

export const WorkerApiRunAttemptCompleteResponseBody = z.object({
  result: CompleteRunAttemptResult,
});
export type WorkerApiRunAttemptCompleteResponseBody = z.infer<
  typeof WorkerApiRunAttemptCompleteResponseBody
>;

export const WorkerApiRunLatestSnapshotResponseBody = z.object({
  execution: RunExecutionData,
});
export type WorkerApiRunLatestSnapshotResponseBody = z.infer<
  typeof WorkerApiRunLatestSnapshotResponseBody
>;

export const DebugLogPropertiesValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string().nullish()),
  z.array(z.number().nullish()),
  z.array(z.boolean().nullish()),
]);

export const DebugLogProperties = z.record(z.string(), DebugLogPropertiesValue.optional());
export type DebugLogProperties = z.infer<typeof DebugLogProperties>;

export const DebugLogPropertiesInput = z.record(z.string(), z.unknown());
export type DebugLogPropertiesInput = z.infer<typeof DebugLogPropertiesInput>;

export const WorkerApiDebugLogBodyInput = z.object({
  time: z.coerce.date(),
  message: z.string(),
  properties: DebugLogPropertiesInput.optional(),
});
export type WorkerApiDebugLogBodyInput = z.infer<typeof WorkerApiDebugLogBodyInput>;

export const WorkerApiDebugLogBody = z.object({
  time: z.coerce.date(),
  message: z.string(),
  properties: DebugLogProperties.optional(),
});
export type WorkerApiDebugLogBody = z.infer<typeof WorkerApiDebugLogBody>;

export const WorkerApiSuspendCompletionResponseBody = z.object({
  success: z.boolean(),
  error: z.string().optional(),
});
export type WorkerApiSuspendCompletionResponseBody = z.infer<
  typeof WorkerApiSuspendCompletionResponseBody
>;

export const WorkerApiRunSnapshotsSinceResponseBody = z.object({
  snapshots: z.array(RunExecutionData),
});
export type WorkerApiRunSnapshotsSinceResponseBody = z.infer<
  typeof WorkerApiRunSnapshotsSinceResponseBody
>;
