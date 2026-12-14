import type {
  CheckpointInput,
  ContinueRunExecutionResult,
  CreateCheckpointResult,
} from "@trigger.dev/core/v3";
import { validateCheckpointLocation } from "@trigger.dev/core/v3";
import { encodeCheckpointMetadata } from "../checkpointMetadata.js";
import { CheckpointId } from "@trigger.dev/core/v3/isomorphic";
import type { PrismaClientOrTransaction } from "@trigger.dev/database";
import { sendNotificationToWorker } from "../eventBus.js";
import { isCheckpointable, isPendingExecuting } from "../statuses.js";
import type { ExecutionSnapshotSystem } from "./executionSnapshotSystem.js";
import {
  getLatestExecutionSnapshot,
  executionDataFromSnapshot,
  executionResultFromSnapshot,
} from "./executionSnapshotSystem.js";
import type { SystemResources } from "./systems.js";
import { hasStoreWaitpoints, snapshotRouteFromSnapshot } from "@internal/run-store";
import { LatestExecutionSnapshotNotFoundError, ServiceValidationError } from "../errors.js";
import type { EnqueueSystem } from "./enqueueSystem.js";
import { cycleAnchorSnapshotId } from "./waitpointSystem.js";

/** The description of the EXECUTING snapshot `continueRunExecution` writes. */
export const CONTINUED_AFTER_SUSPENDED_DESCRIPTION = "Run was continued after being suspended";

export type CheckpointSystemOptions = {
  resources: SystemResources;
  executionSnapshotSystem: ExecutionSnapshotSystem;
  enqueueSystem: EnqueueSystem;
  waitpointStoreEnabled?: (organizationId: string) => boolean | Promise<boolean>;
  checkpointStoreEnabled?: (organizationId: string) => boolean | Promise<boolean>;
};

export class CheckpointSystem {
  private readonly $: SystemResources;
  private readonly executionSnapshotSystem: ExecutionSnapshotSystem;
  private readonly enqueueSystem: EnqueueSystem;

  constructor(private readonly options: CheckpointSystemOptions) {
    this.$ = options.resources;
    this.executionSnapshotSystem = options.executionSnapshotSystem;
    this.enqueueSystem = options.enqueueSystem;
  }

  /**
   * This gets called AFTER the checkpoint has been created
   * The CPU/Memory checkpoint at this point exists in our snapshot storage
   */
  async createCheckpoint({
    runId,
    snapshotId,
    checkpoint,
    workerId,
    runnerId,
    environmentId,
    tx,
  }: {
    runId: string;
    snapshotId: string;
    checkpoint: CheckpointInput;
    workerId?: string;
    runnerId?: string;
    environmentId?: string;
    tx?: PrismaClientOrTransaction;
  }): Promise<CreateCheckpointResult> {
    const prisma = tx ?? this.$.prisma;

    return await this.$.runLock.lock("createCheckpoint", [runId], async () => {
      const snapshot = await getLatestExecutionSnapshot(prisma, runId, this.$.runStore);
      if (environmentId !== undefined && snapshot.environmentId !== environmentId) {
        throw new LatestExecutionSnapshotNotFoundError(runId);
      }

      const isValidSnapshot =
        // Case 1: The provided snapshotId matches the current snapshot
        snapshot.id === snapshotId ||
        // Case 2: The provided snapshotId matches the previous snapshot
        // AND we're in QUEUED_EXECUTING state (which is valid)
        (snapshot.previousSnapshotId === snapshotId &&
          snapshot.executionStatus === "QUEUED_EXECUTING");

      if (!isValidSnapshot) {
        this.$.logger.info("Tried to createCheckpoint on an invalid snapshot", {
          runId,
          snapshotId,
          latestSnapshotId: snapshot.id,
          latestSnapshotExecutionStatus: snapshot.executionStatus,
          latestSnapshotPreviousSnapshotId: snapshot.previousSnapshotId,
        });

        this.$.eventBus.emit("incomingCheckpointDiscarded", {
          time: new Date(),
          run: {
            id: runId,
          },
          checkpoint: {
            discardReason: "Not the latest snapshot",
            metadata: checkpoint,
          },
          snapshot: {
            id: snapshot.id,
            executionStatus: snapshot.executionStatus,
          },
        });

        return {
          ok: false as const,
          error: "Not the latest snapshot",
        };
      }

      if (!isCheckpointable(snapshot.executionStatus)) {
        this.$.logger.error("Tried to createCheckpoint on a run in an invalid state", {
          runId,
          snapshotId: snapshot.id,
          executionStatus: snapshot.executionStatus,
        });

        this.$.eventBus.emit("incomingCheckpointDiscarded", {
          time: new Date(),
          run: {
            id: runId,
          },
          checkpoint: {
            discardReason: `Status ${snapshot.executionStatus} is not checkpointable`,
            metadata: checkpoint,
          },
          snapshot: {
            id: snapshot.id,
            executionStatus: snapshot.executionStatus,
          },
        });

        return {
          ok: false as const,
          error: `Status ${snapshot.executionStatus} is not checkpointable`,
        };
      }

      const validLocation = validateCheckpointLocation(checkpoint);

      if (!validLocation.ok) {
        this.$.logger.error("Tried to createCheckpoint with an invalid location", {
          runId,
          snapshotId: snapshot.id,
          checkpointType: checkpoint.type,
          location: checkpoint.location.slice(0, 64),
          error: validLocation.error,
        });

        this.$.eventBus.emit("incomingCheckpointDiscarded", {
          time: new Date(),
          run: {
            id: runId,
          },
          checkpoint: {
            discardReason: "Invalid checkpoint location",
            metadata: checkpoint,
          },
          snapshot: {
            id: snapshot.id,
            executionStatus: snapshot.executionStatus,
          },
        });

        return {
          ok: false as const,
          error: "Invalid checkpoint location",
        };
      }

      // The checkpoint flag's own lookup, only for a MemoryDB-only run, after the discard checks.
      const snapshotRoute = snapshotRouteFromSnapshot(snapshot);
      const stateHeld =
        snapshotRoute.residency === "redis-primary" &&
        (await this.options.checkpointStoreEnabled?.(snapshot.organizationId)) === true;

      // Get the run (run-ops scalars only) and update the status; the control-plane env is
      // resolved separately so the run-ops DB can split without a cross-provider join.
      const run = await this.$.runStore.suspendForCheckpoint(
        runId,
        {
          include: {},
        },
        this.$.prisma
      );

      if (!run) {
        this.$.logger.error("Run not found for createCheckpoint", {
          runId,
          snapshotId: snapshot.id,
          executionStatus: snapshot.executionStatus,
        });

        throw new ServiceValidationError("Run not found", 404);
      }

      const env = await this.$.controlPlaneResolver.resolveEnv(run.runtimeEnvironmentId);

      if (!env) {
        this.$.logger.error("Environment not found for createCheckpoint", {
          runId,
          snapshotId: snapshot.id,
          executionStatus: snapshot.executionStatus,
          runtimeEnvironmentId: run.runtimeEnvironmentId,
        });

        throw new ServiceValidationError("Run not found", 404);
      }

      this.$.eventBus.emit("runStatusChanged", {
        time: new Date(),
        run: {
          id: runId,
          status: run.status,
          updatedAt: run.updatedAt,
          createdAt: run.createdAt,
          runTags: run.runTags,
          batchId: run.batchId,
        },
        organization: {
          id: env.organizationId,
        },
        project: {
          id: env.projectId,
        },
        environment: {
          id: env.id,
        },
      });

      // Create the checkpoint through the run-ops store (routed by owning run id). When a caller
      // supplied a tx distinct from the base client, pass it through so the write stays atomic with
      // that transaction; otherwise the store resolves it on its own client (passthrough in single-DB).
      const data = {
        ...CheckpointId.generate(),
        type: checkpoint.type,
        location: checkpoint.location,
        imageRef: checkpoint.imageRef,
        reason: checkpoint.reason,
        metadata: encodeCheckpointMetadata(checkpoint.digest),
        runtimeEnvironmentId: env.id,
        projectId: env.projectId,
      };
      const taskRunCheckpoint = stateHeld
        ? await this.$.runStore.createStateHeldCheckpoint(data, run.id, snapshotRoute)
        : await this.$.runStore.createTaskRunCheckpoint({ data }, run.id, tx ? prisma : undefined);

      if (snapshot.executionStatus === "QUEUED_EXECUTING") {
        // Enqueue the run again
        const newSnapshot = await this.enqueueSystem.enqueueRun({
          run,
          env,
          snapshot: {
            status: "QUEUED",
            description:
              "Run was QUEUED, because it was queued and executing and a checkpoint was created",
            metadata: snapshot.metadata,
          },
          previousSnapshotId: snapshot.id,
          previousSnapshot: snapshot,
          snapshotRoute,
          batchId: snapshot.batchId ?? undefined,
          completedWaitpoints: snapshot.completedWaitpoints.map((waitpoint) => ({
            id: waitpoint.id,
            index: waitpoint.index,
          })),
          checkpoint: taskRunCheckpoint,
          checkpointStore: stateHeld ? "state" : undefined,
        });

        this.$.logger.debug("Releasing concurrency for run because it was checkpointed", {
          runId,
          snapshotId: snapshot.id,
          executionStatus: snapshot.executionStatus,
          newSnapshotId: newSnapshot.id,
          newExecutionStatus: newSnapshot.executionStatus,
        });

        if (run.organizationId) {
          await this.$.runQueue.releaseAllConcurrency({
            orgId: run.organizationId,
            environmentId: run.runtimeEnvironmentId,
            messageId: run.id,
          });
        }

        return {
          ok: true as const,
          ...executionResultFromSnapshot(newSnapshot),
          checkpoint: taskRunCheckpoint,
        } satisfies CreateCheckpointResult;
      } else {
        // Keep the cycle anchor whenever registration may take the store path: the flag is on, or the
        // run is already marked (it keeps its store waits after the flag is turned off).
        const keepCycleAnchor =
          (snapshot.executionStatus === "EXECUTING_WITH_WAITPOINTS" ||
            snapshot.executionStatus === "SUSPENDED") &&
          (hasStoreWaitpoints(run.annotations) ||
            (await this.options.waitpointStoreEnabled?.(env.organizationId)) === true);
        //create a new execution snapshot, with the checkpoint
        const newSnapshot = await this.executionSnapshotSystem.createExecutionSnapshot(prisma, {
          run,
          snapshot: {
            executionStatus: "SUSPENDED",
            description: "Run was suspended after creating a checkpoint.",
            metadata: keepCycleAnchor
              ? {
                  ...(snapshot.metadata &&
                  typeof snapshot.metadata === "object" &&
                  !Array.isArray(snapshot.metadata)
                    ? snapshot.metadata
                    : {}),
                  waitpointCycleAnchor: cycleAnchorSnapshotId(snapshot),
                }
              : snapshot.metadata,
          },
          previousSnapshotId: snapshot.id,
          previousSnapshot: snapshot,
          snapshotRoute,
          batchId: snapshot.batchId ?? undefined,
          completedWaitpoints: snapshot.completedWaitpoints.map((waitpoint) => ({
            id: waitpoint.id,
            index: waitpoint.index,
          })),
          environmentId: snapshot.environmentId,
          environmentType: snapshot.environmentType,
          projectId: snapshot.projectId,
          organizationId: snapshot.organizationId,
          checkpointId: taskRunCheckpoint.id,
          checkpointStore: stateHeld ? "state" : undefined,
          workerId,
          runnerId,
        });

        this.$.logger.debug("Releasing concurrency for run because it was checkpointed", {
          runId,
          snapshotId: snapshot.id,
          executionStatus: snapshot.executionStatus,
          newSnapshotId: newSnapshot.id,
          newExecutionStatus: newSnapshot.executionStatus,
        });

        if (run.organizationId) {
          await this.$.runQueue.releaseAllConcurrency({
            orgId: run.organizationId,
            environmentId: run.runtimeEnvironmentId,
            messageId: run.id,
          });
        }

        return {
          ok: true as const,
          ...executionResultFromSnapshot(newSnapshot),
          checkpoint: taskRunCheckpoint,
        } satisfies CreateCheckpointResult;
      }
    });
  }

  /**
   * This is called when a run has been restored from a checkpoint and is ready to start executing again
   */
  async continueRunExecution({
    runId,
    snapshotId,
    workerId,
    runnerId,
    environmentId,
    tx,
  }: {
    runId: string;
    snapshotId: string;
    workerId?: string;
    runnerId?: string;
    environmentId?: string;
    tx?: PrismaClientOrTransaction;
  }): Promise<ContinueRunExecutionResult> {
    const prisma = tx ?? this.$.prisma;

    return await this.$.runLock.lock("continueRunExecution", [runId], async () => {
      const snapshot = await getLatestExecutionSnapshot(
        prisma,
        runId,
        this.$.runStore,
        environmentId
      );

      if (snapshot.id !== snapshotId) {
        // A retry of a continue that already succeeded: that request created this snapshot, but
        // its response never reached the runner (e.g. it was cut off while the handler kept
        // running). Answer the retry with the same result instead of failing the run.
        if (
          snapshot.executionStatus === "EXECUTING" &&
          snapshot.description === CONTINUED_AFTER_SUSPENDED_DESCRIPTION &&
          snapshot.previousSnapshotId === snapshotId &&
          (snapshot.runnerId ?? undefined) === runnerId
        ) {
          this.$.logger.info("continueRunExecution: already continued from this snapshot", {
            runId,
            snapshotId,
            latestSnapshotId: snapshot.id,
          });

          // The runner is alive but can only act on this snapshot once it has this response, and
          // its heartbeats still name the previous snapshot, so they don't extend this one. Give
          // it a fresh heartbeat window, and tell the worker again in case the first notification
          // was lost.
          await this.executionSnapshotSystem.enqueueHeartbeatIfNeeded(snapshot);
          await sendNotificationToWorker({ runId, snapshot, eventBus: this.$.eventBus });

          return {
            ...executionResultFromSnapshot(snapshot),
            executionData: executionDataFromSnapshot(snapshot),
          } satisfies ContinueRunExecutionResult;
        }

        throw new ServiceValidationError(
          "Snapshot ID doesn't match the latest snapshot in continueRunExecution",
          400,
          {
            snapshotId,
            latestSnapshotId: snapshot.id,
          }
        );
      }

      if (!isPendingExecuting(snapshot.executionStatus)) {
        throw new ServiceValidationError(
          "Snapshot is not in a valid state to continue in continueRunExecution",
          400,
          {
            snapshotId,
            snapshotStatus: snapshot.executionStatus,
          }
        );
      }

      // Get the run and update the status
      const run = await this.$.runStore.resumeFromCheckpoint(
        runId,
        {
          select: {
            id: true,
            status: true,
            attemptNumber: true,
            organizationId: true,
            runtimeEnvironmentId: true,
            projectId: true,
            updatedAt: true,
            createdAt: true,
            runTags: true,
            batchId: true,
          },
        },
        this.$.prisma
      );

      if (!run) {
        this.$.logger.error("Run not found for createCheckpoint", {
          runId,
          snapshotId: snapshot.id,
          executionStatus: snapshot.executionStatus,
        });

        throw new ServiceValidationError("Run not found", 404);
      }

      this.$.eventBus.emit("runStatusChanged", {
        time: new Date(),
        run: {
          id: runId,
          status: run.status,
          updatedAt: run.updatedAt,
          createdAt: run.createdAt,
          runTags: run.runTags,
          batchId: run.batchId,
        },
        organization: {
          id: run.organizationId ?? undefined,
        },
        project: {
          id: run.projectId,
        },
        environment: {
          id: run.runtimeEnvironmentId,
        },
      });

      const newSnapshot = await this.executionSnapshotSystem.createExecutionSnapshot(prisma, {
        run,
        snapshot: {
          executionStatus: "EXECUTING",
          description: CONTINUED_AFTER_SUSPENDED_DESCRIPTION,
        },
        previousSnapshotId: snapshot.id,
        previousSnapshot: snapshot,
        snapshotRoute: snapshotRouteFromSnapshot(snapshot),
        environmentId: snapshot.environmentId,
        environmentType: snapshot.environmentType,
        projectId: snapshot.projectId,
        organizationId: snapshot.organizationId,
        batchId: snapshot.batchId ?? undefined,
        completedWaitpoints: snapshot.completedWaitpoints,
        workerId,
        runnerId,
      });

      // Let worker know about the new snapshot so it can continue the run
      await sendNotificationToWorker({ runId, snapshot: newSnapshot, eventBus: this.$.eventBus });

      return {
        ...executionResultFromSnapshot(newSnapshot),
        // What `snapshots/since` would return for the new snapshot, read from the primary, so the
        // runner can resume without fetching it. It carries the waitpoints it was created with.
        executionData: executionDataFromSnapshot({
          ...newSnapshot,
          checkpoint: null,
          completedWaitpoints: snapshot.completedWaitpoints,
        }),
      } satisfies ContinueRunExecutionResult;
    });
  }
}
