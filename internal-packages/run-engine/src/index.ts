export { RunEngine } from "./engine/index.js";
export { retrySettingsFromLockedConfig } from "./engine/retrying.js";
export type { DeploymentStatusMode } from "./engine/types.js";
// The engine's shutdown executor and its strict/best-effort gate. Exported so a caller that owns a
// resource the engine writes to can compose the same drain semantics instead of restating them.
export {
  createShutdownGate,
  engineShutdownPhases,
  executeShutdownPhases,
  shutdownAggregateError,
} from "./engine/shutdown.js";
export type {
  EngineShutdownStops,
  RunEngineShutdownFailure,
  ShutdownAggregateError,
  ShutdownOperation,
} from "./engine/shutdown.js";
export {
  ExecutionSnapshotNotFoundError,
  LatestExecutionSnapshotNotFoundError,
  RunDuplicateIdempotencyKeyError,
  RunOneTimeUseTokenError,
  ServiceValidationError as EngineServiceValidationError,
  WaitpointOwnershipConflictError,
  WaitpointCompletionGuardArmedError,
  isWaitpointCompletionGuardArmedError,
} from "./engine/errors.js";
export { LockAcquisitionTimeoutError } from "./engine/locking.js";
export type { EventBusEventArgs, EventBusEvents } from "./engine/eventBus.js";
export { PARKED_ON_EXTERNAL_DEPLOYMENT_STATUS_REASON } from "./engine/systems/pendingVersionSystem.js";
export type { AuthenticatedEnvironment } from "./shared/index.js";
export type {
  PendingVersionRunIdLookup,
  PendingVersionRunIdLookupOptions,
  PendingVersionRunIdLookupResult,
} from "./engine/services/pendingVersionLookup.js";
export { NoopPendingVersionRunIdLookup } from "./engine/services/pendingVersionLookup.js";
export { readExternalDeploymentIdAnnotation } from "./engine/systems/pendingVersionSystem.js";
export { PassthroughControlPlaneResolver } from "./engine/controlPlaneResolver.js";
export type {
  ControlPlaneResolver,
  EnvDeletionState,
  ResolvedDeploymentMachine,
  ResolvedDeploymentStatus,
  ResolvedEngineEnv,
  ResolvedAuthenticatedEnv,
  ResolvedWorkerVersion,
  ResolvedWorkerTask,
  ResolvedTaskQueue,
  ResolvedWorkerDeployment,
} from "./engine/controlPlaneResolver.js";

// Batch Queue exports
export { BatchQueue, BatchCompletionTracker } from "./batch-queue/index.js";
export type {
  BatchQueueOptions,
  InitializeBatchOptions,
  CompleteBatchResult,
  BatchItem,
  BatchMeta,
  BatchItemFailure,
  BatchItemPayload,
  ProcessBatchItemCallback,
  BatchCompletionCallback,
} from "./batch-queue/types.js";

// Waitpoint store coordinator and its fanout worker. Exported but not yet wired: a later
// ticket routes WaitpointSystem onto them behind a per-organisation flag, and the worker
// stays disabled by default until then.
export {
  DEFAULT_TERMINAL_RETENTION_MS,
  MAX_INLINE_COMPLETION_OUTPUT_BYTES,
  WaitpointCompletionConflictError,
  WaitpointNotFoundError,
  WaitpointStoreCoordinator,
} from "./engine/waitpointCoordinator/storeCoordinator.js";
export type {
  AbsorbResult,
  BlockEdge,
  BlockState,
  BlockStateEdge,
  CleanupReason,
  CleanupResult,
  CompleteResult,
  CreateIfAbsentResult,
  DeliverResult,
  FanoutAckResult,
  FanoutBacklog,
  FanoutClaim,
  FanoutPageEntry,
  FanoutReleaseAction,
  FanoutReleaseResult,
  FanoutState,
  HandoffState,
  RegisterOrReportResult,
  WaitpointCompletion,
  WaitpointCompletionOutput,
  WaitpointDiagnostics,
  WaitpointRecordInput,
  WaitpointStatus,
  WaitpointStoreCoordinatorOptions,
  WatcherEntry,
} from "./engine/waitpointCoordinator/storeCoordinator.js";
export {
  StoreWaitpointCoordinator,
  isStandaloneStoreWaitpoint,
} from "./engine/waitpointCoordinator/storeWaitpointCoordinator.js";
export { WaitpointFanoutWorker } from "./engine/waitpointCoordinator/fanoutWorker.js";
export type {
  FanoutTickSummary,
  FanoutVisitSummary,
  FanoutWorkerHooks,
  WaitpointFanoutWorkerOptions,
} from "./engine/waitpointCoordinator/fanoutWorker.js";
export {
  assertFanoutWorkerLimits,
  completionFingerprint,
  DEFAULT_FANOUT_RETRY_POLICY,
} from "./engine/waitpointCoordinator/fanoutPolicy.js";
export type {
  FanoutRetryPolicy,
  FanoutWorkerLimits,
  WatcherDeliveryOutcome,
} from "./engine/waitpointCoordinator/fanoutPolicy.js";
export {
  FANOUT_PARTITION_COUNT,
  WaitpointKeyTagError,
} from "./engine/waitpointCoordinator/keys.js";
export {
  createCompletedWaitpointResolver,
  createStoreRunCompletedWaitpointResolver,
} from "./engine/systems/completedWaitpointResolver.js";
export {
  enhanceExecutionSnapshotWithWaitpoints,
  isExpiredSnapshotOfFinishedRun,
} from "./engine/systems/executionSnapshotSystem.js";
export { parseGates, type ParsedGate } from "./engine/gateParsing.js";

export { createWaitpointResultRunStore } from "./engine/systems/waitpointResultRunStore.js";
