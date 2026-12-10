import type { RedisClient } from "@internal/redis";
import { Logger } from "@trigger.dev/core/logger";
import type { ActiveRunFeedReader } from "../clickhouseFeed.js";
import type { ActiveRunOutflowStore } from "../outflowPass.js";
import { RedisSnapshotStore } from "../redisSnapshotStore.js";
import type { TaskRunExecutionSnapshotStoreOptions } from "../taskRunExecutionSnapshotStore.js";
import type { ReadClient, RunStore } from "../types.js";
import { attemptsOperations } from "./attempts.js";
import { cancellationOperations } from "./cancellation.js";
import { createOperations } from "./create.js";
import { debounceOperations } from "./debounce.js";
import { delayAndReschedulingOperations } from "./delayAndRescheduling.js";
import { feedReaderOperations } from "./feedReader.js";
import { idempotencyKeyFieldsOperations } from "./idempotencyKeyFields.js";
import { metadataTagsStreamsOperations } from "./metadataTagsStreams.js";
import { notHeldOperations } from "./notHeld.js";
import { overlapOperations } from "./overlap.js";
import { pendingVersionOperations } from "./pendingVersion.js";
import { queueAndDequeueOperations } from "./queueAndDequeue.js";
import { readsByIdOperations } from "./readsById.js";
import { statusChangesOperations } from "./statusChanges.js";
import { transactionUnitOperations } from "./transactionUnit.js";
import { ttlExpiryOperations } from "./ttlExpiry.js";
import { waitingAndResumingOperations } from "./waitingAndResuming.js";
import type { ActiveRunStoreContext, RunStoreOperations } from "./context.js";
import {
  type ActiveRunBeforeCommand,
  ActiveRunScriptRunner,
  type ActiveRunStoreMetrics,
} from "./scriptRunner.js";

export type { ActiveRunStoreMetrics };

export type ActiveRunStoreOptions = {
  client: RedisClient;
  /** The replica side of the reads; absent, they read `client`. */
  replicaClient?: RedisClient;
  /** How a read answers a run this store does not hold; absent, `"notFound"`. */
  notHeldAnswer?: "notFound" | "error";
  logger?: Logger;
  resolveCompletedWaitpointsWithContext?: TaskRunExecutionSnapshotStoreOptions["resolveCompletedWaitpointsWithContext"];
  /**
   * Awaited before each command: `"write"` before a write is sent, `"read"` once before a read's
   * first attempt. A rejection sends nothing and fails the call retryably. Absent, nothing waits.
   */
  beforeCommand?: ActiveRunBeforeCommand;
  /** The overlap lifetime in milliseconds; absent, `startOverlap` is refused. */
  overlapTtlMs?: number;
  /** Counts each write refused before it applied, by refusal. Absent, nothing is recorded. */
  metrics?: ActiveRunStoreMetrics;
};

/**
 * The active run store: the run record held in MemoryDB. Each operation comes from the module of its
 * behaviour group; the object literal's type makes the compiler refuse a build in which any
 * operation has no module. The class holds no other logic.
 */
export class ActiveRunStore implements RunStore, ActiveRunFeedReader, ActiveRunOutflowStore {
  declare readonly getWaitpointKeyScope: RunStore["getWaitpointKeyScope"];
  declare readonly getWaitpointKeyScopes: RunStore["getWaitpointKeyScopes"];
  declare readonly runInWaitpointKeyTransaction: RunStore["runInWaitpointKeyTransaction"];
  declare readonly runInTransaction: RunStore["runInTransaction"];
  declare readonly createRun: RunStore["createRun"];
  declare readonly createCancelledRun: RunStore["createCancelledRun"];
  declare readonly createFailedRun: RunStore["createFailedRun"];
  declare readonly startAttempt: RunStore["startAttempt"];
  declare readonly completeAttemptSuccess: RunStore["completeAttemptSuccess"];
  declare readonly recordRetryOutcome: RunStore["recordRetryOutcome"];
  declare readonly requeueRun: RunStore["requeueRun"];
  declare readonly recordBulkActionMembership: RunStore["recordBulkActionMembership"];
  declare readonly markRunWaitpointsOnStore: RunStore["markRunWaitpointsOnStore"];
  declare readonly cancelRun: RunStore["cancelRun"];
  declare readonly failRunPermanently: RunStore["failRunPermanently"];
  declare readonly expireRun: RunStore["expireRun"];
  declare readonly expireRunsBatch: RunStore["expireRunsBatch"];
  declare readonly lockRunToWorker: RunStore["lockRunToWorker"];
  declare readonly parkPendingVersion: RunStore["parkPendingVersion"];
  declare readonly promotePendingVersionRuns: RunStore["promotePendingVersionRuns"];
  declare readonly expireParkedRun: RunStore["expireParkedRun"];
  declare readonly suspendForCheckpoint: RunStore["suspendForCheckpoint"];
  declare readonly resumeFromCheckpoint: RunStore["resumeFromCheckpoint"];
  declare readonly rescheduleRun: RunStore["rescheduleRun"];
  declare readonly enqueueDelayedRun: RunStore["enqueueDelayedRun"];
  declare readonly rewriteDebouncedRun: RunStore["rewriteDebouncedRun"];
  declare readonly updateMetadata: RunStore["updateMetadata"];
  declare readonly clearIdempotencyKey: RunStore["clearIdempotencyKey"];
  declare readonly pushTags: RunStore["pushTags"];
  declare readonly pushRealtimeStream: RunStore["pushRealtimeStream"];
  declare readonly findRun: RunStore["findRun"];
  declare readonly findRunOrThrow: RunStore["findRunOrThrow"];
  declare readonly findRunOnPrimary: RunStore["findRunOnPrimary"];
  declare readonly findRuns: RunStore["findRuns"];
  declare readonly findRunsByIds: RunStore["findRunsByIds"];
  declare readonly findRunsByIdempotencyKeys: RunStore["findRunsByIdempotencyKeys"];
  declare readonly createBatchTaskRunItem: RunStore["createBatchTaskRunItem"];
  declare readonly findLatestExecutionSnapshot: RunStore["findLatestExecutionSnapshot"];
  declare readonly findExecutionSnapshot: RunStore["findExecutionSnapshot"];
  declare readonly findManyExecutionSnapshots: RunStore["findManyExecutionSnapshots"];
  declare readonly createExecutionSnapshot: RunStore["createExecutionSnapshot"];
  declare readonly readSnapshotRoute: RunStore["readSnapshotRoute"];
  declare readonly settlePendingUnit: RunStore["settlePendingUnit"];
  declare readonly findSnapshotCompletedWaitpointIds: RunStore["findSnapshotCompletedWaitpointIds"];
  declare readonly findSnapshotCompletedWaitpointIdsWithPresence: RunStore["findSnapshotCompletedWaitpointIdsWithPresence"];
  declare readonly findWaitpointConnectedRunIds: RunStore["findWaitpointConnectedRunIds"];
  declare readonly blockRunWithWaitpointEdges: RunStore["blockRunWithWaitpointEdges"];
  declare readonly countPendingWaitpoints: RunStore["countPendingWaitpoints"];
  declare readonly countPendingWaitpointsWithPresence: RunStore["countPendingWaitpointsWithPresence"];
  declare readonly createWaitpoint: RunStore["createWaitpoint"];
  declare readonly upsertWaitpoint: RunStore["upsertWaitpoint"];
  declare readonly findWaitpoint: RunStore["findWaitpoint"];
  declare readonly findWaitpointOnPrimary: RunStore["findWaitpointOnPrimary"];
  declare readonly findManyWaitpoints: RunStore["findManyWaitpoints"];
  declare readonly updateWaitpoint: RunStore["updateWaitpoint"];
  declare readonly markWaitpointCompleted: RunStore["markWaitpointCompleted"];
  declare readonly forWaitpointCompletion: RunStore["forWaitpointCompletion"];
  declare readonly findManyTaskRunWaitpoints: RunStore["findManyTaskRunWaitpoints"];
  declare readonly deleteManyTaskRunWaitpoints: RunStore["deleteManyTaskRunWaitpoints"];
  declare readonly findTaskRunAttempt: RunStore["findTaskRunAttempt"];
  declare readonly createTaskRunCheckpoint: RunStore["createTaskRunCheckpoint"];
  declare readonly findTaskRunCheckpointById: RunStore["findTaskRunCheckpointById"];
  declare readonly createStateHeldCheckpoint: RunStore["createStateHeldCheckpoint"];
  declare readonly markBatchWaitpointOnStore: RunStore["markBatchWaitpointOnStore"];
  declare readonly createBatchTaskRun: RunStore["createBatchTaskRun"];
  declare readonly updateBatchTaskRun: RunStore["updateBatchTaskRun"];
  declare readonly findBatchTaskRunById: RunStore["findBatchTaskRunById"];
  declare readonly findBatchTaskRunOptionsById: RunStore["findBatchTaskRunOptionsById"];
  declare readonly findBatchTaskRunByFriendlyId: RunStore["findBatchTaskRunByFriendlyId"];
  declare readonly findBatchTaskRunByIdempotencyKey: RunStore["findBatchTaskRunByIdempotencyKey"];
  declare readonly updateManyBatchTaskRun: RunStore["updateManyBatchTaskRun"];
  declare readonly countBatchTaskRunItems: RunStore["countBatchTaskRunItems"];
  declare readonly upsertWaitpointTag: RunStore["upsertWaitpointTag"];
  declare readonly findManyWaitpointTags: RunStore["findManyWaitpointTags"];
  declare readonly readRunForFeed: ActiveRunFeedReader["readRunForFeed"];
  declare readonly readRunsForOutflow: ActiveRunOutflowStore["readRunsForOutflow"];
  declare readonly removeEntries: ActiveRunOutflowStore["removeEntries"];
  declare readonly startOverlap: ActiveRunOutflowStore["startOverlap"];
  readonly #context: ActiveRunStoreContext;

  constructor(options: ActiveRunStoreOptions) {
    const logger = options.logger ?? new Logger("ActiveRunStore", "debug");
    this.#context = {
      client: options.client,
      replicaClient: options.replicaClient ?? options.client,
      runner: new ActiveRunScriptRunner(
        options.client,
        logger,
        options.beforeCommand,
        options.metrics
      ),
      // A marker, never used as a Prisma client: a read given this client goes to the primary.
      primaryReadClient: Object.freeze({}) as unknown as ReadClient,
      notHeldAnswer: options.notHeldAnswer ?? "notFound",
      logger,
      // Only the snapshot store's reads are reachable through the context, so `completedTtlMs`,
      // which only its writes read, is never read. Registers its commands on the client and sends
      // none.
      snapshotReader: new RedisSnapshotStore({
        client: options.client,
        completedTtlMs: 0,
        logger,
        beforeCommand: options.beforeCommand ? () => options.beforeCommand!("read") : undefined,
      }),
      resolveCompletedWaitpointsWithContext: options.resolveCompletedWaitpointsWithContext,
      beforeCommand: options.beforeCommand,
      metrics: options.metrics,
    };
    const operations: RunStoreOperations = {
      ...createOperations(this.#context),
      ...readsByIdOperations(this.#context),
      ...queueAndDequeueOperations(this.#context),
      ...attemptsOperations(this.#context),
      ...statusChangesOperations(this.#context),
      ...metadataTagsStreamsOperations(this.#context),
      ...cancellationOperations(this.#context),
      ...ttlExpiryOperations(this.#context),
      ...waitingAndResumingOperations(this.#context),
      ...pendingVersionOperations(this.#context),
      ...idempotencyKeyFieldsOperations(this.#context),
      ...delayAndReschedulingOperations(this.#context),
      ...debounceOperations(this.#context),
      ...transactionUnitOperations(this.#context),
      ...notHeldOperations(this.#context),
    };
    Object.assign(this, operations);
    Object.assign(this, feedReaderOperations(this.#context));
    Object.assign(this, overlapOperations(this.#context, options.overlapTtlMs));
  }

  get primaryReadClient(): ReadClient {
    return this.#context.primaryReadClient;
  }
}
