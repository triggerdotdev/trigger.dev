import { generateRunOpsIdV2 } from "@trigger.dev/core/v3/isomorphic";
import type { TaskRun } from "@trigger.dev/database";
import { MEMORYDB_SHARD_KEY } from "../runOpsStore.js";
import type {
  CompletionSnapshotInput,
  CreateExecutionSnapshotInput,
  CreateFailedRunData,
  CreateFailedRunInput,
  CreateRunData,
  CreateRunInput,
  CreateRunSnapshotInput,
  ExpireSnapshotInput,
  LockRunData,
  LockSnapshotInput,
  RescheduleSnapshotInput,
  RunStore,
} from "../types.js";

const INT_MAX = 2_147_483_647;
const INT_MIN = -2_147_483_648;

/**
 * A complete run-ops row, also usable as the `data` of a run-ops `TaskRun` create. Every column holds
 * a value other than its create default and other than `minimalCreateRunData`'s value.
 */
export function fullRunOpsRow(runId: string): TaskRun {
  return {
    id: runId,
    number: 7,
    friendlyId: `run_full_${runId}`,
    engine: "V1",
    status: "COMPLETED_SUCCESSFULLY",
    statusReason: "finished cleanly",
    idempotencyKey: `idem_full_${runId}`,
    idempotencyKeyExpiresAt: new Date("2026-03-01T10:00:00.101Z"),
    idempotencyKeyOptions: { key: "user-key", scope: "run", origin: { source: "sdk" } },
    debounce: { key: "debounce-key", delay: "5s", window: { startedAt: "2026-03-01T09:59:00Z" } },
    taskIdentifier: "full-task",
    isTest: true,
    payload: '{"full":true}',
    payloadType: "application/super+json",
    context: { organization: { slug: "acme" }, flags: [1, 2] },
    traceContext: { traceparent: "00-full-01", baggage: { tenant: "t1" } },
    traceId: "trace_full",
    spanId: "span_full",
    runtimeEnvironmentId: `env_full_${runId}`,
    environmentType: "PRODUCTION",
    projectId: `proj_full_${runId}`,
    organizationId: `org_full_${runId}`,
    queue: "task/full-task",
    lockedQueueId: "queue_locked_full",
    workerQueue: "worker-queue-full",
    region: "eu-central",
    secondaryMasterQueue: "secondary-queue-full",
    attemptNumber: 3,
    createdAt: new Date("2026-03-01T10:00:00.102Z"),
    updatedAt: new Date("2026-03-01T10:00:00.103Z"),
    runTags: ["tag-a", "tag-b"],
    taskVersion: "20260301.1",
    sdkVersion: "4.5.0",
    cliVersion: "4.5.1",
    startedAt: new Date("2026-03-01T10:00:00.104Z"),
    executedAt: new Date("2026-03-01T10:00:00.105Z"),
    completedAt: new Date("2026-03-01T10:00:00.106Z"),
    machinePreset: "small-2x",
    usageDurationMs: 12_345,
    costInCents: 1.5,
    baseCostInCents: 0.25,
    lockedAt: new Date("2026-03-01T10:00:00.107Z"),
    lockedById: "worker_task_full",
    lockedToVersionId: "worker_version_full",
    priorityMs: 60_000,
    concurrencyKey: "concurrency-full",
    gates: { gate: { queue: "gate-queue", concurrencyKey: "gate-key" } },
    delayUntil: new Date("2026-03-01T10:00:00.108Z"),
    queuedAt: new Date("2026-03-01T10:00:00.109Z"),
    ttl: "10m",
    expiredAt: new Date("2026-03-01T10:00:00.110Z"),
    maxAttempts: 5,
    lockedRetryConfig: { maxAttempts: 5, backoff: { factor: 2 } },
    oneTimeUseToken: `ott_full_${runId}`,
    taskEventStore: "taskEventPartitioned",
    queueTimestamp: new Date("2026-03-01T10:00:00.111Z"),
    scheduleInstanceId: "schedule_instance_full",
    scheduleId: "schedule_full",
    bulkActionGroupIds: ["bulk_full"],
    logsDeletedAt: new Date("2026-03-01T10:00:00.112Z"),
    replayedFromTaskRunFriendlyId: "run_replayed_full",
    rootTaskRunId: "run_root_full",
    parentTaskRunId: "run_parent_full",
    parentTaskRunAttemptId: "attempt_parent_full",
    batchId: "batch_full",
    resumeParentOnCompletion: true,
    depth: 2,
    parentSpanId: "span_parent_full",
    runChainState: { concurrency: { queues: [{ name: "q", holding: 1 }] } },
    seedMetadata: '{"seed":1}',
    seedMetadataType: "application/super+json",
    metadata: '{"meta":1}',
    metadataType: "application/super+json",
    metadataVersion: 4,
    annotations: { triggerSource: "sdk", placement: { workerCell: "cell-a" } },
    isWarmStart: true,
    output: '{"ok":true}',
    outputType: "application/super+json",
    error: { type: "BUILT_IN_ERROR", details: { message: "boom" } },
    planType: "pro",
    maxDurationInSeconds: 3_600,
    realtimeStreamsVersion: "v2",
    realtimeStreams: ["stream-a"],
    streamBasinName: "basin-full",
  };
}

/**
 * The edge values each column can hold: empty lists, `""`, Int limits, fractions, pre-1970 dates (one
 * in the year 0).
 */
export function edgeRunOpsRow(runId: string): TaskRun {
  return {
    ...fullRunOpsRow(runId),
    runTags: [],
    bulkActionGroupIds: [],
    realtimeStreams: [],
    statusReason: "",
    concurrencyKey: "",
    number: INT_MAX,
    priorityMs: INT_MIN,
    usageDurationMs: INT_MAX,
    attemptNumber: INT_MIN,
    maxAttempts: INT_MAX,
    depth: INT_MIN,
    metadataVersion: INT_MAX,
    maxDurationInSeconds: INT_MIN,
    costInCents: 0.1 + 0.2,
    baseCostInCents: 1e-7,
    delayUntil: new Date("1969-07-20T20:17:40.123Z"),
    createdAt: new Date("0000-06-01T12:34:56.789Z"),
    context: "a top-level string",
    traceContext: 42.5,
    lockedRetryConfig: true,
    gates: ["gate-a", { queue: "gate-b" }],
    idempotencyKey: null,
    idempotencyKeyExpiresAt: null,
    idempotencyKeyOptions: null,
    debounce: null,
    environmentType: null,
    organizationId: null,
    lockedQueueId: null,
    region: null,
    secondaryMasterQueue: null,
    taskVersion: null,
    sdkVersion: null,
    cliVersion: null,
    startedAt: null,
    executedAt: null,
    completedAt: null,
    machinePreset: null,
    lockedAt: null,
    lockedById: null,
    lockedToVersionId: null,
    queuedAt: null,
    ttl: null,
    expiredAt: null,
    oneTimeUseToken: null,
    queueTimestamp: null,
    scheduleInstanceId: null,
    scheduleId: null,
    logsDeletedAt: null,
    replayedFromTaskRunFriendlyId: null,
    rootTaskRunId: null,
    parentTaskRunId: null,
    parentTaskRunAttemptId: null,
    batchId: null,
    parentSpanId: null,
    runChainState: null,
    seedMetadata: null,
    metadata: null,
    annotations: null,
    isWarmStart: null,
    output: null,
    error: null,
    planType: null,
    streamBasinName: null,
  };
}

/** Only the fields `CreateRunData` requires, with synthetic organisation, project and environment ids. */
export function minimalCreateRunData(runId: string): CreateRunData {
  return {
    id: runId,
    engine: "V2",
    status: "PENDING",
    friendlyId: `run_${runId}`,
    runtimeEnvironmentId: `env_${runId}`,
    environmentType: "DEVELOPMENT",
    organizationId: `org_${runId}`,
    projectId: `proj_${runId}`,
    taskIdentifier: "minimal-task",
    payload: '{"minimal":true}',
    payloadType: "application/json",
    traceContext: { traceparent: "00-minimal-01" },
    traceId: "trace_minimal",
    spanId: "span_minimal",
    queue: "task/minimal-task",
    isTest: false,
  };
}

/** A run id of a run born in MemoryDB: today's run-ops id with the shard character `m`. */
export function generation3RunId(): string {
  return generateRunOpsIdV2(MEMORYDB_SHARD_KEY);
}

/**
 * A create input in the shape the run-ops store tests build, with the public id `run_<runId>`,
 * synthetic organisation, project and environment ids, and every field the active run store's
 * create serves set to a value other than its create default. It leaves out the idempotency keys,
 * delay and debounce, and the parent, root and batch: the store accepts each at create, and a test
 * that needs one sets it.
 */
export function buildActiveRunCreateInput(
  runId: string,
  overrides: {
    data?: Partial<CreateRunData>;
    snapshot?: Partial<CreateRunSnapshotInput>;
  } = {}
): CreateRunInput {
  const organizationId = `org_${runId}`;
  const projectId = `proj_${runId}`;
  const environmentId = `env_${runId}`;
  // The snapshot's organisation differs from the run's, so a test can tell which one a value came from.
  const snapshotOrganizationId = `org_snapshot_${runId}`;
  return {
    data: {
      id: runId,
      engine: "V2",
      status: "PENDING_VERSION",
      statusReason: "waiting for a version",
      friendlyId: `run_${runId}`,
      runtimeEnvironmentId: environmentId,
      environmentType: "PRODUCTION",
      organizationId,
      projectId,
      taskIdentifier: "create-task",
      payload: '{"create":true}',
      payloadType: "application/super+json",
      context: { organization: { slug: "acme" }, flags: [1, 2] },
      traceContext: { traceparent: "00-create-01" },
      traceId: "trace_create",
      spanId: "span_create",
      parentSpanId: "span_parent_create",
      lockedToVersionId: "worker_version_create",
      taskVersion: "20260301.1",
      sdkVersion: "4.5.0",
      cliVersion: "4.5.1",
      concurrencyKey: "concurrency-create",
      gates: [{ queue: "gate-queue", concurrencyKey: "gate-key" }],
      queue: "task/create-task",
      lockedQueueId: "queue_locked_create",
      workerQueue: "worker-queue-create",
      region: "eu-central",
      isTest: true,
      queuedAt: new Date("2026-03-01T10:00:00.201Z"),
      maxAttempts: 5,
      taskEventStore: "taskEventPartitioned",
      priorityMs: 60_000,
      queueTimestamp: new Date("2026-03-01T10:00:00.202Z"),
      ttl: "10m",
      runTags: ["tag-a", "tag-b"],
      oneTimeUseToken: `ott_${runId}`,
      replayedFromTaskRunFriendlyId: "run_replayed_create",
      resumeParentOnCompletion: true,
      depth: 3,
      metadata: '{"meta":1}',
      metadataType: "application/super+json",
      seedMetadata: '{"seed":1}',
      seedMetadataType: "application/super+json",
      maxDurationInSeconds: 3_600,
      machinePreset: "small-2x",
      scheduleId: "schedule_create",
      scheduleInstanceId: "schedule_instance_create",
      createdAt: new Date("2026-03-01T10:00:00.203Z"),
      bulkActionGroupIds: ["bulk_create"],
      planType: "pro",
      realtimeStreamsVersion: "v2",
      streamBasinName: "basin-create",
      annotations: { triggerSource: "sdk", placement: { workerCell: "cell-a" } },
      ...overrides.data,
    },
    snapshot: {
      engine: "V2",
      executionStatus: "RUN_CREATED",
      description: "Run was created",
      runStatus: "PENDING_VERSION",
      environmentId,
      environmentType: "PRODUCTION",
      projectId,
      organizationId: snapshotOrganizationId,
      ...overrides.snapshot,
    },
  };
}

/**
 * A delayed run's create input, as `RunEngine.trigger` builds it: status `DELAYED`, the delay and the
 * queue timestamp at `delayUntil`, and the `DELAYED` birth entry.
 */
export function buildActiveRunDelayedInput(runId: string, delayUntil: Date): CreateRunInput {
  return buildActiveRunCreateInput(runId, {
    data: { status: "DELAYED", delayUntil, queueTimestamp: delayUntil },
    snapshot: { executionStatus: "DELAYED", description: "Run is delayed", runStatus: "DELAYED" },
  });
}

/**
 * The snapshot `DelayedRunSystem.rescheduleDelayedRun` passes to `rescheduleRun`, in the tenant of
 * the run `buildActiveRunCreateInput` creates (the record's organisation, not the create
 * snapshot's), with `extra` spread over it.
 */
export function buildActiveRunRescheduleSnapshot(
  runId: string,
  extra: Partial<RescheduleSnapshotInput> = {}
): RescheduleSnapshotInput {
  return {
    environmentId: `env_${runId}`,
    environmentType: "PRODUCTION",
    projectId: `proj_${runId}`,
    organizationId: `org_${runId}`,
    ...extra,
  };
}

/**
 * A born-final create's input (`createFailedRun`), built as the run engine's `createFailedTaskRun`
 * builds its data, in the tenant of `buildActiveRunCreateInput`: a `STRING_ERROR`, a fixed
 * `completedAt`, and a span and trace id of the run's own. No parent, batch or associated waitpoint.
 */
export function buildActiveRunFailedInput(
  runId: string,
  overrides: {
    data?: Partial<CreateFailedRunData>;
    associatedWaitpoint?: CreateFailedRunInput["associatedWaitpoint"];
  } = {}
): CreateFailedRunInput {
  const { data, ...input } = overrides;
  return {
    data: {
      id: runId,
      engine: "V2",
      status: "SYSTEM_FAILURE",
      friendlyId: `run_${runId}`,
      runtimeEnvironmentId: `env_${runId}`,
      environmentType: "PRODUCTION",
      organizationId: `org_${runId}`,
      projectId: `proj_${runId}`,
      taskIdentifier: "failed-task",
      payload: '{"failed":true}',
      payloadType: "application/json",
      context: {},
      traceContext: { traceparent: "00-failed-01" },
      traceId: `trace_${runId}`,
      spanId: `span_${runId}`,
      queue: "task/failed-task",
      isTest: false,
      completedAt: new Date("2026-03-01T10:00:09.001Z"),
      error: { type: "STRING_ERROR", raw: "failed before it could start" },
      depth: 0,
      ...data,
    },
    ...input,
  };
}

/**
 * A transition's input for the run `buildActiveRunCreateInput` creates, with the run's organisation
 * and synthetic environment, project, worker and runner ids. The caller sets the snapshot's id and
 * time, so neither is minted.
 */
export function buildActiveRunSnapshotInput(
  runId: string,
  overrides: { id: string; createdAt: Date } & Partial<CreateExecutionSnapshotInput>
): CreateExecutionSnapshotInput {
  return {
    run: { id: runId, status: "EXECUTING", attemptNumber: 1 },
    snapshot: {
      executionStatus: "EXECUTING",
      description: "Attempt created",
      metadata: { note: "transition" },
    },
    environmentId: `env_${runId}`,
    environmentType: "PRODUCTION",
    projectId: `proj_${runId}`,
    organizationId: `org_${runId}`,
    workerId: `worker_${runId}`,
    runnerId: `runner_${runId}`,
    ...overrides,
  };
}

/**
 * A lock's input for the run `buildActiveRunCreateInput` creates: every lock column a value other
 * than the create's, and the snapshot in the run's organisation, with no completed waitpoints. The
 * caller sets the snapshot's id, time and previous snapshot.
 */
export function buildActiveRunLockInput(
  runId: string,
  overrides: {
    snapshot: {
      id: string;
      createdAt: Date;
      previousSnapshotId: string;
    } & Partial<LockSnapshotInput>;
  } & Partial<Omit<LockRunData, "snapshot">>
): LockRunData {
  const { snapshot, ...lock } = overrides;
  return {
    lockedAt: new Date("2026-03-01T10:00:01.001Z"),
    lockedById: `task_${runId}`,
    lockedToVersionId: "worker_version_lock",
    lockedQueueId: `queue_lock_${runId}`,
    lockedRetryConfig: { maxAttempts: 4 },
    startedAt: new Date("2026-03-01T10:00:01.002Z"),
    baseCostInCents: 0.5,
    machinePreset: "medium-1x",
    taskVersion: "20260301.2",
    sdkVersion: "4.6.0",
    cliVersion: "4.6.1",
    maxDurationInSeconds: 1_800,
    maxAttempts: 4,
    ...lock,
    snapshot: {
      environmentId: `env_${runId}`,
      environmentType: "PRODUCTION",
      projectId: `proj_${runId}`,
      organizationId: `org_${runId}`,
      completedWaitpointIds: [],
      completedWaitpointOrder: [],
      workerId: `worker_${runId}`,
      runnerId: `runner_${runId}`,
      ...snapshot,
    },
  };
}

type ActiveRunCompletionData = Parameters<RunStore["completeAttemptSuccess"]>[1];

/**
 * A completion's input (the `data` of `completeAttemptSuccess`) for the run
 * `buildActiveRunCreateInput` creates: the final snapshot in the run's organisation, with synthetic
 * environment, project, worker and runner ids. The caller sets the snapshot's id and time, so
 * neither is minted.
 */
export function buildActiveRunCompletionInput(
  runId: string,
  overrides: {
    snapshot: { id: string; createdAt: Date } & Partial<CompletionSnapshotInput>;
  } & Partial<Omit<ActiveRunCompletionData, "snapshot">>
): ActiveRunCompletionData {
  const { snapshot, ...completion } = overrides;
  return {
    completedAt: new Date("2026-03-01T10:00:05.001Z"),
    output: '{"done":true}',
    outputType: "application/json",
    usageDurationMs: 1_234,
    costInCents: 0.75,
    ...completion,
    snapshot: {
      executionStatus: "FINISHED",
      description: "Task completed successfully",
      runStatus: "COMPLETED_SUCCESSFULLY",
      attemptNumber: 1,
      environmentId: `env_${runId}`,
      environmentType: "PRODUCTION",
      projectId: `proj_${runId}`,
      organizationId: `org_${runId}`,
      workerId: `worker_${runId}`,
      runnerId: `runner_${runId}`,
      ...snapshot,
    },
  };
}

type ActiveRunExpireData = Parameters<RunStore["expireRun"]>[1];

/**
 * An expiry's input (the `data` of `expireRun`, and with a `statusReason` of `expireParkedRun`) for
 * the run `buildActiveRunCreateInput` creates, as `TtlSystem.expireRun` passes it: fixed times and
 * the `FINISHED` snapshot in the run's tenant. The caller's snapshot id and time are spread over it.
 */
export function buildActiveRunExpireInput(
  runId: string,
  snapshot: Partial<ExpireSnapshotInput> = {}
): ActiveRunExpireData {
  return {
    error: { type: "STRING_ERROR", raw: "Run expired because the TTL (1s) was reached" },
    completedAt: new Date("2026-03-01T10:00:06.001Z"),
    expiredAt: new Date("2026-03-01T10:00:06.002Z"),
    snapshot: {
      engine: "V2",
      executionStatus: "FINISHED",
      description: "Run was expired because the TTL was reached",
      runStatus: "EXPIRED",
      environmentId: `env_${runId}`,
      environmentType: "PRODUCTION",
      projectId: `proj_${runId}`,
      organizationId: `org_${runId}`,
      ...snapshot,
    },
  };
}
