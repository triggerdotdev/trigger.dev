import { z } from "zod/v4";
import { discriminatedUnion } from "../utils/zod.js";
import type { Enum, RuntimeEnvironmentType } from "./common.js";
import { MachinePreset, TaskRunExecution } from "./common.js";
import { EnvironmentType } from "./schemas.js";
import { RunExecutionPolicy } from "./executionPolicy.js";
import { RUNNER_ID_PATTERN } from "../isomorphic/friendlyId.js";
import type * as DB_TYPES from "@trigger.dev/database";

const anyString = z.custom<string & {}>((v) => typeof v === "string");

export const TriggerSource = z
  .enum(["sdk", "api", "dashboard", "cli", "mcp", "schedule"])
  .or(anyString);

export type TriggerSource = z.infer<typeof TriggerSource>;

export const TriggerAction = z.enum(["trigger", "replay", "test"]).or(anyString);

export type TriggerAction = z.infer<typeof TriggerAction>;

export const TaskKind = z.enum(["STANDARD", "SCHEDULED", "AGENT"]).or(anyString);
export type TaskKind = z.infer<typeof TaskKind>;

export const RunAnnotations = z.object({
  triggerSource: TriggerSource,
  triggerAction: TriggerAction,
  rootTriggerSource: TriggerSource,
  rootScheduleId: z.string().optional(),
  /** The region this run's children trigger in when they name none. Set only for hidden microVM groups. */
  childRegion: z.string().optional(),
  taskKind: TaskKind.optional(),
  externalDeploymentId: z.string().optional(),
  /** The webhook delivery (friendly id) that triggered this run. */
  webhookDeliveryId: z.string().optional(),
  /** The endpoint (friendly id) that delivery arrived on. */
  webhookEndpointId: z.string().optional(),
  /**
   * For a session run: where the run-end check starts reading `.in` when the run wrote no turn of
   * its own, so messages at or after it are ones this run is held to answer. It is the session's
   * `.in` tail seq (the next seq) read just before the run was triggered, so those messages arrived
   * after the run started; except for a session's first run not started for messages already on
   * `.in` (no `sessionInFirstSeq`), which records 0 without a read: that run reads `.in` from the
   * start, so every message already on it is its own.
   */
  sessionInSeq: z.number().int().nonnegative().optional(),
  /**
   * For a session run started for messages already on `.in` (a revive after an append, or the
   * continuation the run-end check starts): the first `.in` seq it was started to answer, which is
   * below `sessionInSeq`. A `turn-complete` on `.out` whose `.in` cursor is at or past it is this
   * run's own. Absent when the run was started before its messages landed: `sessionInSeq` is then
   * the first one.
   */
  sessionInFirstSeq: z.number().int().nonnegative().optional(),
  /** Where the most recently stamped attempt executed. Set by the supervisor at attempt start. */
  workerCell: z.string().optional().catch(undefined),
  workerLane: z.string().optional().catch(undefined),
  executionMode: z.enum(["STANDARD", "SANDBOX"]).optional(),
  /** The run's organization runs deployed work only on microVM compute. Pinned at trigger. */
  computeOnly: z.literal(true).optional(),
  /** Server-owned provisioning requirement, pinned when the run is created. */
  secretProxyRequired: z.literal(true).optional(),
  /** Set only for runs whose task declares a non-standard policy. Pinned for the run's lifetime. */
  executionPolicy: RunExecutionPolicy.optional(),
  /** The Session that triggered this run. Fills `$session` in policy scopes. */
  sessionId: z.string().optional(),
  /** Set on a buffered task's window run: what the window held and why it closed. */
  buffer: z
    .object({
      bufferKey: z.string().optional(),
      itemCount: z.number().int(),
      closeReason: z.enum(["count", "time", "size", "direct"]),
      /** The region the window was triggered in, when its items named one. */
      region: z.string().optional(),
      /** Epoch ms of the window's first item. */
      firstItemAt: z.number(),
      /** Epoch ms the window closed. */
      closedAt: z.number(),
      /** The window's limits when its first item arrived. */
      maxItems: z.number().int().optional(),
      maxDelayMs: z.number().int().optional(),
    })
    .optional()
    .catch(undefined),
});

export type RunAnnotations = z.infer<typeof RunAnnotations>;

export function requiresSecretProxy(annotations: unknown): boolean {
  return (
    typeof annotations === "object" &&
    annotations !== null &&
    "secretProxyRequired" in annotations &&
    annotations.secretProxyRequired === true
  );
}

/** Lenient read of the worker stamp: works on blobs that predate or fail RunAnnotations. */
export const WorkerStampAnnotations = z.object({
  workerCell: z.string().optional().catch(undefined),
  workerLane: z.string().optional().catch(undefined),
});

export type WorkerStampAnnotations = z.infer<typeof WorkerStampAnnotations>;

export const TaskRunExecutionStatus = {
  RUN_CREATED: "RUN_CREATED",
  QUEUED: "QUEUED",
  QUEUED_EXECUTING: "QUEUED_EXECUTING",
  PENDING_EXECUTING: "PENDING_EXECUTING",
  EXECUTING: "EXECUTING",
  EXECUTING_WITH_WAITPOINTS: "EXECUTING_WITH_WAITPOINTS",
  SUSPENDED: "SUSPENDED",
  PENDING_CANCEL: "PENDING_CANCEL",
  FINISHED: "FINISHED",
  DELAYED: "DELAYED",
} satisfies Enum<DB_TYPES.TaskRunExecutionStatus>;

export type TaskRunExecutionStatus =
  (typeof TaskRunExecutionStatus)[keyof typeof TaskRunExecutionStatus];

export const TaskRunStatus = {
  DELAYED: "DELAYED",
  PENDING: "PENDING",
  PENDING_VERSION: "PENDING_VERSION",
  WAITING_FOR_DEPLOY: "WAITING_FOR_DEPLOY",
  DEQUEUED: "DEQUEUED",
  EXECUTING: "EXECUTING",
  WAITING_TO_RESUME: "WAITING_TO_RESUME",
  RETRYING_AFTER_FAILURE: "RETRYING_AFTER_FAILURE",
  PAUSED: "PAUSED",
  CANCELED: "CANCELED",
  INTERRUPTED: "INTERRUPTED",
  COMPLETED_SUCCESSFULLY: "COMPLETED_SUCCESSFULLY",
  COMPLETED_WITH_ERRORS: "COMPLETED_WITH_ERRORS",
  SYSTEM_FAILURE: "SYSTEM_FAILURE",
  CRASHED: "CRASHED",
  EXPIRED: "EXPIRED",
  TIMED_OUT: "TIMED_OUT",
} satisfies Enum<DB_TYPES.TaskRunStatus>;

export type TaskRunStatus = (typeof TaskRunStatus)[keyof typeof TaskRunStatus];

export const WaitpointType = {
  RUN: "RUN",
  DATETIME: "DATETIME",
  MANUAL: "MANUAL",
  BATCH: "BATCH",
} satisfies Enum<DB_TYPES.WaitpointType>;

export type WaitpointType = (typeof WaitpointType)[keyof typeof WaitpointType];

const WaitpointStatusValues = {
  PENDING: "PENDING",
  COMPLETED: "COMPLETED",
} satisfies Enum<DB_TYPES.WaitpointStatus>;
export const WaitpointStatus = z.enum(
  Object.values(WaitpointStatusValues) as [DB_TYPES.WaitpointStatus]
);
export type WaitpointStatus = z.infer<typeof WaitpointStatus>;

export type TaskEventEnvironment = {
  id: string;
  type: RuntimeEnvironmentType;
  organizationId: string;
  projectId: string;
  project: {
    externalRef: string;
  };
};

export const CompletedWaitpoint = z.object({
  id: z.string(),
  index: z.number().optional(),
  friendlyId: z.string(),
  type: z.enum(Object.values(WaitpointType) as [WaitpointType]),
  completedAt: z.coerce.date(),
  idempotencyKey: z.string().optional(),
  /** For type === "RUN" */
  completedByTaskRun: z
    .object({
      id: z.string(),
      friendlyId: z.string(),
      /** If the run has an associated batch */
      batch: z
        .object({
          id: z.string(),
          friendlyId: z.string(),
        })
        .optional(),
    })
    .optional(),
  /** For type === "DATETIME" */
  completedAfter: z.coerce.date().optional(),
  /** For type === "BATCH" */
  completedByBatch: z
    .object({
      id: z.string(),
      friendlyId: z.string(),
    })
    .optional(),
  output: z.string().optional(),
  outputType: z.string().optional(),
  outputIsError: z.boolean(),
});

export type CompletedWaitpoint = z.infer<typeof CompletedWaitpoint>;

const ExecutionSnapshot = z.object({
  id: z.string(),
  friendlyId: z.string(),
  executionStatus: z.enum(Object.values(TaskRunExecutionStatus) as [TaskRunExecutionStatus]),
  description: z.string(),
  createdAt: z.coerce.date(),
  runnerId: z.string().nullish(),
});

const BaseRunMetadata = z.object({
  id: z.string(),
  friendlyId: z.string(),
  status: z.enum(Object.values(TaskRunStatus) as [TaskRunStatus]),
  attemptNumber: z.number().nullish(),
  taskEventStore: z.string().optional(),
});

export const ExecutionResult = z.object({
  snapshot: ExecutionSnapshot,
  run: BaseRunMetadata,
});

export type ExecutionResult = z.infer<typeof ExecutionResult>;

/** The response to the Worker when starting an attempt */
export const StartRunAttemptResult = ExecutionResult.and(
  z.object({
    execution: TaskRunExecution,
  })
);
export type StartRunAttemptResult = z.infer<typeof StartRunAttemptResult>;

/** The response to the Worker when completing an attempt */
const CompleteAttemptStatus = z.enum([
  "RUN_FINISHED",
  "RUN_PENDING_CANCEL",
  "RETRY_QUEUED",
  "RETRY_IMMEDIATELY",
]);
export type CompleteAttemptStatus = z.infer<typeof CompleteAttemptStatus>;

export const CompleteRunAttemptResult = z
  .object({
    attemptStatus: CompleteAttemptStatus,
  })
  .and(ExecutionResult);
export type CompleteRunAttemptResult = z.infer<typeof CompleteRunAttemptResult>;

export const CheckpointTypeEnum = {
  DOCKER: "DOCKER",
  KUBERNETES: "KUBERNETES",
  COMPUTE: "COMPUTE",
} satisfies Enum<DB_TYPES.TaskRunCheckpointType>;
export type CheckpointTypeEnum = (typeof CheckpointTypeEnum)[keyof typeof CheckpointTypeEnum];

export const CheckpointType = z.enum(Object.values(CheckpointTypeEnum) as [CheckpointTypeEnum]);
export type CheckpointType = z.infer<typeof CheckpointType>;

/** The sha256 digest of a checkpoint's image manifest, recorded when it is taken. */
export const CheckpointDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export type CheckpointDigest = z.infer<typeof CheckpointDigest>;

export const CheckpointInput = z.object({
  type: CheckpointType,
  location: z.string(),
  imageRef: z.string().nullish(),
  reason: z.string().nullish(),
  digest: CheckpointDigest.nullish(),
});

export type CheckpointInput = z.infer<typeof CheckpointInput>;

export const TaskRunCheckpoint = CheckpointInput.merge(
  z.object({
    id: z.string(),
    friendlyId: z.string(),
  })
);

export type TaskRunCheckpoint = z.infer<typeof TaskRunCheckpoint>;

/** The response when a Worker asks for the latest execution state */
export const RunExecutionData = z.object({
  version: z.literal("1"),
  snapshot: ExecutionSnapshot,
  run: BaseRunMetadata,
  batch: z
    .object({
      id: z.string(),
      friendlyId: z.string(),
    })
    .optional(),
  checkpoint: TaskRunCheckpoint.optional(),
  completedWaitpoints: z.array(CompletedWaitpoint),
});
export type RunExecutionData = z.infer<typeof RunExecutionData>;

/** The response to the Worker when it continues a run restored from a checkpoint */
export const ContinueRunExecutionResult = ExecutionResult.extend({
  /**
   * The snapshot `continue` created, as `snapshots/since` returns it, so the runner can act on it
   * without fetching. Older platforms don't send it.
   */
  executionData: RunExecutionData.optional(),
});
export type ContinueRunExecutionResult = z.infer<typeof ContinueRunExecutionResult>;

export const CreateCheckpointResult = discriminatedUnion("ok", [
  z
    .object({
      ok: z.literal(true),
      checkpoint: TaskRunCheckpoint,
    })
    .merge(ExecutionResult),
  z.object({
    ok: z.literal(false),
    error: z.string(),
  }),
]);

export type CreateCheckpointResult = z.infer<typeof CreateCheckpointResult>;

export const MachineResources = z.object({
  cpu: z.number(),
  memory: z.number(),
});
export type MachineResources = z.infer<typeof MachineResources>;

export const DequeueMessageCheckpoint = z.object({
  id: z.string(),
  type: CheckpointType,
  location: z.string(),
  imageRef: z.string().nullish(),
  reason: z.string().nullish(),
  /** Absent for a checkpoint taken without one; the restore can then only trust its location. */
  digest: CheckpointDigest.nullish(),
});
export type DequeueMessageCheckpoint = z.infer<typeof DequeueMessageCheckpoint>;

export const PlacementTag = z.object({
  key: z.string(),
  values: z.array(z.string()).optional(),
});
export type PlacementTag = z.infer<typeof PlacementTag>;

/** This is sent to a Worker when a run is dequeued (a new run or continuing run) */
export const DequeuedMessage = z.object({
  version: z.literal("1"),
  snapshot: ExecutionSnapshot,
  dequeuedAt: z.coerce.date(),
  workerQueueLength: z.number().optional(),
  image: z.string().optional(),
  /** Names a prebuilt template of `image`. */
  templateKey: z.string().optional(),
  /** The named machine whose image `image` is, when the task runs on one. */
  machineName: z.string().optional(),
  checkpoint: DequeueMessageCheckpoint.optional(),
  completedWaitpoints: z.array(CompletedWaitpoint),
  backgroundWorker: z.object({
    id: z.string(),
    friendlyId: z.string(),
    version: z.string(),
    // Canonical runtime identifier (e.g. "node", "node-22", "node-24", "bun")
    runtime: z.string().optional(),
  }),
  deployment: z.object({
    id: z.string().optional(),
    friendlyId: z.string().optional(),
    imagePlatform: z.string().optional(),
  }),
  run: z.object({
    id: z.string(),
    friendlyId: z.string(),
    isTest: z.boolean(),
    isReplay: z.boolean().default(false),
    machine: MachinePreset,
    attemptNumber: z.number(),
    masterQueue: z.string(),
    traceContext: z.record(z.string(), z.unknown()),
    annotations: RunAnnotations.optional(),
  }),
  environment: z.object({
    id: z.string(),
    type: EnvironmentType,
  }),
  organization: z.object({
    id: z.string(),
    hasPrivateLink: z.boolean().optional(),
  }),
  project: z.object({
    id: z.string(),
  }),
  placementTags: z.array(PlacementTag).optional(),
  /**
   * The runner that executed the run's previous attempt, for placement. Only on a retry. A value
   * that is not a runner name is dropped rather than failing the message.
   */
  previousRunnerId: z.string().regex(RUNNER_ID_PATTERN).optional().catch(undefined),
});
export type DequeuedMessage = z.infer<typeof DequeuedMessage>;
