import {
  compareDeploymentVersions,
  parseNaturalLanguageDuration,
  resolveShard,
} from "@trigger.dev/core/v3/isomorphic";
import type { TaskRunError } from "@trigger.dev/core/v3/schemas";
import { tryCatch } from "@trigger.dev/core/utils";
import { MEMORYDB_SHARD_KEY, toWireRoute, type SnapshotRouteWire } from "@internal/run-store";
import type { MinimalAuthenticatedEnvironment } from "../../shared/index.js";
import type { EnqueueSystem } from "./enqueueSystem.js";
import {
  getLatestExecutionSnapshot,
  type ExecutionSnapshotSystem,
  type PreviousSnapshot,
} from "./executionSnapshotSystem.js";
import type { SystemResources } from "./systems.js";
import { classifyWaitpointCoordinator } from "../waitpointCoordinator/routing.js";
import type { PendingVersionLookupPosition } from "../services/pendingVersionLookup.js";
import type { workerCatalog } from "../workerCatalog.js";
import type { z } from "zod";

import { boundedIn } from "@trigger.dev/database";
export type PendingVersionSystemOptions = {
  resources: SystemResources;
  enqueueSystem: EnqueueSystem;
  queueRunsPendingVersionBatchSize?: number;
  /**
   * How long to wait before retrying when the lookup returned zero
   * candidates. Bounded by {@link lagMaxRetries}. Defaults to 5s.
   *
   * The ClickHouse-backed lookup can miss runs that were just inserted
   * to Postgres due to replication lag. One bounded retry gives the
   * pipeline time to catch up.
   */
  lagRetryDelayMs?: number;
  /**
   * Maximum number of times to reschedule when the lookup returned zero
   * candidates. Defaults to 1 — first attempt + one retry. Set to 0 to
   * disable lag-aware retries entirely.
   */
  lagMaxRetries?: number;
  externalDeploymentParkDeadlineMs?: number;
  finalizationGuardDelayMs?: number;
  executionSnapshotSystem: ExecutionSnapshotSystem;
  /**
   * Resolve a run's associated RUN waitpoint id (legacy row or store-derived). Injected as a thunk into
   * WaitpointSystem, which is constructed after this system. Absent in a bare test harness — then park
   * expiry falls back to the Postgres associated-waitpoint id, its pre-store behaviour.
   */
  resolveAssociatedRunWaitpointId?: (params: {
    runId: string;
    legacyAssociatedWaitpointId?: string;
    organizationId?: string;
  }) => Promise<string | undefined>;
  /** Check the same organisation flag before constructing association-discovery work. */
  waitpointStoreEnabled?: (organizationId?: string) => boolean | Promise<boolean>;
  /** Uses the same late-bound WaitpointSystem as association resolution; bare harnesses stay legacy. */
  serializeRunError?: (waitpointId: string, error: unknown) => string;
};

const DEFAULT_LAG_RETRY_DELAY_MS = 5_000;
const DEFAULT_LAG_MAX_RETRIES = 1;
const DEFAULT_EXTERNAL_DEPLOYMENT_PARK_DEADLINE_MS = 60 * 60 * 1000;

export const PARKED_ON_EXTERNAL_DEPLOYMENT_STATUS_REASON = "EXTERNAL_DEPLOYMENT_PENDING";

const EXPIRED_ON_EXTERNAL_DEPLOYMENT_STATUS_REASON = "EXTERNAL_DEPLOYMENT_NOT_FOUND";

const MAX_DEPLOYMENT_CANDIDATES = 20;

/** Where a `queueRunsPendingVersion` job resumes its sweep, and the sweep's totals so far. */
type PendingVersionSweepPosition = Pick<
  z.infer<typeof workerCatalog.queueRunsPendingVersion.schema>,
  "afterCreatedAt" | "afterRunId" | "totals"
>;

type PendingVersionSweepTotals = NonNullable<PendingVersionSweepPosition["totals"]>;

type SweepPage = {
  backgroundWorkerId: string;
  attempt: number;
  externalDeploymentId: string | undefined;
  /** Candidates came from the lookup, not from a caller's explicit run ids. */
  isLookupRead: boolean;
  isEmpty: boolean;
  /** The lookup returned more ids than one batch: more may follow. */
  isFull: boolean;
  /** The lookup's position of the last candidate read on this page. */
  last: PendingVersionLookupPosition | undefined;
  totals: PendingVersionSweepTotals;
};

type ExternalDeploymentWorker = {
  id: string;
  version: string;
  sdkVersion?: string;
  cliVersion?: string;
};

export function readExternalDeploymentIdAnnotation(annotations: unknown): string | undefined {
  if (typeof annotations !== "object" || annotations === null) {
    return undefined;
  }

  const value = (annotations as Record<string, unknown>).externalDeploymentId;

  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export class PendingVersionSystem {
  private readonly $: SystemResources;
  private readonly enqueueSystem: EnqueueSystem;
  private readonly executionSnapshotSystem: ExecutionSnapshotSystem;

  constructor(private readonly options: PendingVersionSystemOptions) {
    this.$ = options.resources;
    this.enqueueSystem = options.enqueueSystem;
    this.executionSnapshotSystem = options.executionSnapshotSystem;
  }

  async enqueueRunsForBackgroundWorker(
    backgroundWorkerId: string,
    attempt: number = 0,
    runIds?: string[],
    position: PendingVersionSweepPosition = {}
  ) {
    //It could be a lot of runs, so we will process them in a batch
    //if there are still more to process we will enqueue this function again
    const maxCount = this.options.queueRunsPendingVersionBatchSize ?? 200;

    const backgroundWorker = await this.$.prisma.backgroundWorker.findFirst({
      where: {
        id: backgroundWorkerId,
      },
      include: {
        runtimeEnvironment: {
          include: {
            project: true,
            organization: true,
          },
        },
        tasks: true,
        queues: true,
        deployment: {
          select: { externalId: true },
        },
      },
    });

    if (!backgroundWorker) {
      this.$.logger.error("#enqueueRunsForBackgroundWorker: background worker not found", {
        id: backgroundWorkerId,
      });
      return;
    }

    const taskIdentifiers = backgroundWorker.tasks.map((task) => task.slug);
    const queues = backgroundWorker.queues.map((queue) => queue.name);
    const externalDeploymentId = backgroundWorker.deployment?.externalId ?? undefined;

    this.$.logger.debug("Finding PENDING_VERSION runs for background worker", {
      workerId: backgroundWorker.id,
      taskIdentifiers,
      queues,
      externalDeploymentId,
    });

    const after =
      position.afterCreatedAt && position.afterRunId
        ? { createdAt: new Date(position.afterCreatedAt), runId: position.afterRunId }
        : undefined;

    // Step 1: ask the injected lookup (typically ClickHouse-backed) for
    // candidate run ids. Best-effort — results may be stale or incomplete.
    // The cursor moves past every candidate read, released or not: a stale
    // row (a run that already left PENDING_VERSION) is never read twice.
    const { runIds: candidateIds, last } = runIds
      ? { runIds, last: undefined }
      : await this.$.pendingVersionRunIdLookup.lookupPendingVersionRunIds({
          organizationId: backgroundWorker.runtimeEnvironment.organizationId,
          projectId: backgroundWorker.projectId,
          environmentId: backgroundWorker.runtimeEnvironmentId,
          taskIdentifiers,
          queues,
          externalDeploymentId,
          limit: maxCount + 1,
          after,
        });

    const page: SweepPage = {
      backgroundWorkerId,
      attempt,
      externalDeploymentId,
      isLookupRead: !runIds,
      isEmpty: candidateIds.length === 0,
      isFull: candidateIds.length > maxCount,
      last,
      totals: {
        pages: (position.totals?.pages ?? 0) + 1,
        candidates: (position.totals?.candidates ?? 0) + candidateIds.length,
        released: position.totals?.released ?? 0,
        notPending: position.totals?.notPending ?? 0,
      },
    };

    if (!candidateIds.length) {
      await this.#finishSweepPage(page);
      return;
    }

    // Step 2: fetch the actual rows from the primary by id, filtered by
    // `status: "PENDING_VERSION"` so any candidate whose status has moved
    // is dropped. The planner uses the PK for `id IN (…)`; the status
    // predicate is a residual filter and does NOT require the status
    // index.
    const pendingRuns = await this.$.runStore.findRuns(
      {
        where: {
          id: { in: boundedIn(candidateIds) },
          status: "PENDING_VERSION",
        },
        orderBy: {
          createdAt: "asc",
        },
      },
      this.$.prisma
    );

    page.totals.notPending += candidateIds.length - pendingRuns.length;

    if (!pendingRuns.length) {
      // CH returned candidates but all of them have already moved past
      // PENDING_VERSION: released by this or another sweep, with their old
      // rows not merged away yet. More parked runs can sit behind a full page.
      await this.#finishSweepPage(page);
      return;
    }

    this.$.logger.debug("Enqueueing PENDING_VERSION runs for background worker", {
      workerId: backgroundWorker.id,
      lookupName: this.$.pendingVersionRunIdLookup.name,
      candidateCount: candidateIds.length,
      pendingRunCount: pendingRuns.length,
      externalDeploymentId,
      runs: pendingRuns.map((run) => ({
        id: run.id,
        taskIdentifier: run.taskIdentifier,
        queue: run.queue,
        createdAt: run.createdAt,
        priorityMs: run.priorityMs,
      })),
    });

    const now = new Date();

    const externalDeploymentPin = externalDeploymentId
      ? ((await this.#findDeployedWorkerForExternalId(
          backgroundWorker.runtimeEnvironmentId,
          externalDeploymentId
        )) ?? {
          id: backgroundWorker.id,
          version: backgroundWorker.version,
          sdkVersion: backgroundWorker.sdkVersion ?? undefined,
          cliVersion: backgroundWorker.cliVersion ?? undefined,
        })
      : undefined;

    for (const run of pendingRuns) {
      const runExternalDeploymentId =
        run.statusReason === PARKED_ON_EXTERNAL_DEPLOYMENT_STATUS_REASON
          ? readExternalDeploymentIdAnnotation(run.annotations)
          : undefined;

      if (runExternalDeploymentId && runExternalDeploymentId !== externalDeploymentId) {
        continue;
      }

      const pin =
        runExternalDeploymentId && externalDeploymentPin
          ? {
              lockedToVersionId: externalDeploymentPin.id,
              taskVersion: externalDeploymentPin.version,
              sdkVersion: externalDeploymentPin.sdkVersion ?? undefined,
              cliVersion: externalDeploymentPin.cliVersion ?? undefined,
            }
          : {};

      const stillDelayed = run.delayUntil !== null && run.delayUntil > now;

      // Held through the commit: enqueueRun publishes to Redis inside the transaction, and a dequeue
      // that read the still-parked run before the commit would ack the new message.
      const promoted = await this.$.runLock.lock("promotePendingVersionRun", [run.id], async () => {
        const snapshotRoute = await this.#snapshotRouteBeforeTransaction(
          run.id,
          backgroundWorker.runtimeEnvironment.organization.id
        );
        await this.#settlePendingUnitBeforeTransaction(run.id, snapshotRoute);
        const previousSnapshot = await this.#latestSnapshotBeforeTransaction(
          run.id,
          backgroundWorker.runtimeEnvironment.organization.id
        );

        // Atomic unit: the status promotion and the new QUEUED snapshot must commit together
        // or a crash between them leaves the run promoted-to-PENDING with no snapshot. Under the run-ops
        // split these route to the run's owning DB but, as two router calls, would each auto-commit.
        // `runInTransaction` shares ONE owning-DB transaction; the inner writes use the tx-bound `store`
        // (promotePendingVersionRuns directly, the snapshot via enqueueRun's `store` passthrough). The
        // Redis enqueue inside enqueueRun is NOT in this transaction (Redis never was — unchanged).
        return this.$.runStore.runInTransaction(run.id, async (store, tx) => {
          // Idempotency guard: only flips PENDING_VERSION → PENDING. If another
          // worker already promoted this run between our findMany and the
          // update, count is 0 and we skip the enqueue.
          const updateResult = await store.promotePendingVersionRuns(
            run.id,
            { ...pin, status: stillDelayed ? "DELAYED" : "PENDING" },
            tx
          );

          if (updateResult.count === 0) {
            return false;
          }

          if (stillDelayed) {
            await this.executionSnapshotSystem.createExecutionSnapshot(
              tx,
              {
                run: { id: run.id, status: "DELAYED" },
                snapshot: { executionStatus: "DELAYED", description: "Run is delayed" },
                snapshotRoute,
                previousSnapshot,
                batchId: run.batchId ?? undefined,
                environmentId: backgroundWorker.runtimeEnvironment.id,
                environmentType: backgroundWorker.runtimeEnvironment.type,
                projectId: backgroundWorker.runtimeEnvironment.project.id,
                organizationId: backgroundWorker.runtimeEnvironment.organization.id,
              },
              store
            );

            return true;
          }

          const updatedRun = await store.findRunOrThrow({ id: run.id }, tx);

          await this.enqueueSystem.enqueueRun({
            run: updatedRun,
            env: backgroundWorker.runtimeEnvironment,
            snapshotRoute,
            previousSnapshot,
            store,
            tx,
            // PENDING_VERSION re-enqueue is the first time this run is actually
            // entering the run queue (the original enqueue was held back waiting
            // for a worker version). Arm TTL here so the TTL system can expire it
            // if it sits queued waiting on a concurrency slot.
            includeTtl: true,
          });

          return true;
        });
      });

      if (!promoted) continue;

      page.totals.released++;

      if (stillDelayed && run.delayUntil) {
        await this.$.worker.enqueue({
          id: `enqueueDelayedRun:${run.id}`,
          job: "enqueueDelayedRun",
          payload: { runId: run.id },
          availableAt: run.delayUntil,
        });
      }

      this.$.eventBus.emit("runStatusChanged", {
        time: new Date(),
        run: {
          id: run.id,
          status: stillDelayed ? "DELAYED" : "PENDING",
          updatedAt: run.updatedAt,
          createdAt: run.createdAt,
          runTags: run.runTags,
          batchId: run.batchId,
        },
        organization: {
          id: backgroundWorker.runtimeEnvironment.organizationId,
        },
        project: {
          id: backgroundWorker.runtimeEnvironment.projectId,
        },
        environment: {
          id: backgroundWorker.runtimeEnvironmentId,
        },
      });
    }

    await this.#finishSweepPage(page);
  }

  // A full page continues after its last candidate, whatever Postgres made of the candidates.
  // The sweep ends at the first page that is not full. The next page keeps the attempt, so a
  // lag retry's from-start re-read can never arm another retry past `lagMaxRetries`.
  async #finishSweepPage(page: SweepPage): Promise<void> {
    if (page.isFull && page.last) {
      await this.scheduleResolvePendingVersionRuns(page.backgroundWorkerId, {
        attempt: page.attempt || undefined,
        position: {
          afterCreatedAt: page.last.createdAt.toISOString(),
          afterRunId: page.last.runId,
          totals: page.totals,
        },
      });
      return;
    }

    if (page.isLookupRead) {
      this.$.logger.info("Pending-version sweep ended", {
        workerId: page.backgroundWorkerId,
        externalDeploymentId: page.externalDeploymentId,
        lookupName: this.$.pendingVersionRunIdLookup.name,
        attempt: page.attempt,
        ...page.totals,
      });
    }

    if (page.isEmpty) {
      await this.#maybeScheduleLagRetry(page, "lookup_empty");
      return;
    }

    // A run parked on an external deployment id is typically created moments before the
    // deployment finalizes, so replication lag can hide it from the candidate lookup. The
    // `lookup_empty` retry does not cover that: any other visible parked run in the
    // environment makes the lookup non-empty and suppresses it. Arm one bounded follow-up
    // whenever the landing deployment carries an id, so a just-parked run is picked up in
    // seconds instead of waiting for the park deadline.
    if (page.externalDeploymentId) {
      await this.#maybeScheduleLagRetry(page, "external_deployment_replication_lag");
    }
  }

  async scheduleResolvePendingVersionRuns(
    backgroundWorkerId: string,
    opts?: { attempt?: number; availableAt?: Date; position?: PendingVersionSweepPosition }
  ): Promise<void> {
    //we want this to happen in the background
    await this.$.worker.enqueue({
      job: "queueRunsPendingVersion",
      payload: { backgroundWorkerId, attempt: opts?.attempt, ...opts?.position },
      availableAt: opts?.availableAt,
    });
  }

  async scheduleExternalDeploymentParkDeadline({
    runId,
    externalDeploymentId,
    ttl,
    delayUntil,
  }: {
    runId: string;
    externalDeploymentId: string;
    ttl?: string | null;
    delayUntil?: Date | null;
  }): Promise<void> {
    const deadlineMs =
      this.options.externalDeploymentParkDeadlineMs ?? DEFAULT_EXTERNAL_DEPLOYMENT_PARK_DEADLINE_MS;

    const now = Date.now();
    const anchor = delayUntil && delayUntil.getTime() > now ? delayUntil.getTime() : now;

    const defaultDeadline = new Date(anchor + deadlineMs);
    const ttlDeadline = ttl ? parseNaturalLanguageDuration(ttl) : undefined;

    const availableAt =
      ttlDeadline && ttlDeadline < defaultDeadline ? ttlDeadline : defaultDeadline;

    await this.$.worker.enqueue({
      id: `expireParkedExternalDeploymentRun:${runId}`,
      job: "expireParkedExternalDeploymentRun",
      payload: { runId, externalDeploymentId },
      availableAt,
    });
  }

  async expireParkedExternalDeploymentRun({
    runId,
    externalDeploymentId,
  }: {
    runId: string;
    externalDeploymentId: string;
  }): Promise<void> {
    const run = await this.$.runStore.findRun(
      { id: runId },
      {
        select: {
          id: true,
          status: true,
          annotations: true,
          runtimeEnvironmentId: true,
          organizationId: true,
          projectId: true,
          spanId: true,
          ttl: true,
          taskEventStore: true,
          createdAt: true,
          updatedAt: true,
          delayUntil: true,
          runTags: true,
          batchId: true,
          associatedWaitpoint: { select: { id: true } },
        },
      },
      this.$.prisma
    );

    if (!run) {
      this.$.logger.debug("expireParkedExternalDeploymentRun: run not found", { runId });
      return;
    }

    if (!run.organizationId) {
      this.$.logger.error("expireParkedExternalDeploymentRun: run has no organization", { runId });
      return;
    }

    if (run.status !== "PENDING_VERSION") {
      return;
    }

    if (readExternalDeploymentIdAnnotation(run.annotations) !== externalDeploymentId) {
      this.$.logger.debug(
        "expireParkedExternalDeploymentRun: run no longer parked on this external deployment id",
        { runId, externalDeploymentId }
      );
      return;
    }

    const env = await this.$.controlPlaneResolver.resolveEnv(run.runtimeEnvironmentId);

    if (!env) {
      this.$.logger.error("expireParkedExternalDeploymentRun: environment not found", {
        runId,
        environmentId: run.runtimeEnvironmentId,
      });
      return;
    }

    const worker = await this.#findDeployedWorkerForExternalId(
      run.runtimeEnvironmentId,
      externalDeploymentId
    );

    if (worker) {
      this.$.logger.info(
        "expireParkedExternalDeploymentRun: deployment landed after all, releasing run",
        { runId, externalDeploymentId, workerId: worker.id, version: worker.version }
      );

      const released = await this.#promoteParkedRun({
        run: {
          id: run.id,
          delayUntil: run.delayUntil,
          createdAt: run.createdAt,
          updatedAt: run.updatedAt,
          runTags: run.runTags,
          batchId: run.batchId,
        },
        env,
        pin: worker,
      });

      if (released) {
        return;
      }

      const stillParked = await this.$.runStore.findRun(
        { id: runId },
        { select: { status: true } },
        this.$.prisma
      );

      if (stillParked?.status !== "PENDING_VERSION") {
        return;
      }

      this.$.logger.warn(
        "expireParkedExternalDeploymentRun: deployment holds the id but the run could not be released, expiring",
        { runId, externalDeploymentId, workerId: worker.id }
      );
    }

    if (run.delayUntil && run.delayUntil > new Date()) {
      this.$.logger.info(
        "expireParkedExternalDeploymentRun: run is not due yet, re-arming the park deadline",
        { runId, externalDeploymentId, delayUntil: run.delayUntil }
      );

      await this.scheduleExternalDeploymentParkDeadline({
        runId,
        externalDeploymentId,
        ttl: run.ttl,
        delayUntil: run.delayUntil,
      });

      return;
    }

    const error: TaskRunError = {
      type: "STRING_ERROR",
      raw: `Run expired because no deployment with external id '${externalDeploymentId}' became available`,
    };

    const now = new Date();

    // Resolve the associated waitpoint id BEFORE the terminal commit. Discovery is deterministic (the run
    // anchor + the monotonic org signal) and does not need the run to be expired, so doing it here means a
    // MemoryDB lookup failure rejects the job while the run is still PENDING_VERSION and the redelivery
    // re-runs it. Resolving after the commit would strand the parent: the retry's status guard sees EXPIRED
    // and returns before the waitpoint is ever completed. A parked child of a redis-primary parent can hold
    // a store RUN waitpoint (no Postgres row); fall back to the legacy row id when the store is not wired.
    const parkedWaitpointId =
      run.associatedWaitpoint?.id ??
      (this.options.resolveAssociatedRunWaitpointId &&
      this.options.waitpointStoreEnabled &&
      (await this.options.waitpointStoreEnabled(run.organizationId ?? undefined))
        ? await this.options.resolveAssociatedRunWaitpointId({
            runId,
            organizationId: run.organizationId ?? undefined,
          })
        : undefined);

    // The expiry retry skips terminal runs. Keep the existing finalization job durable before
    // committing a native child's expiry, so a lost finishWaitpoint enqueue cannot strand its parent.
    const needsFinalizationGuard =
      parkedWaitpointId &&
      this.options.waitpointStoreEnabled &&
      classifyWaitpointCoordinator(parkedWaitpointId) === "store" &&
      (await this.options.waitpointStoreEnabled(run.organizationId ?? undefined));
    if (needsFinalizationGuard) {
      await this.$.worker.enqueue({
        id: `ensureRunFinalized:${runId}`,
        job: "ensureRunFinalized",
        payload: { runId },
        availableAt: new Date(Date.now() + (this.options.finalizationGuardDelayMs ?? 60_000)),
      });
    }

    const organizationId = run.organizationId;
    const expireParkedRun = () =>
      this.$.runStore.expireParkedRun(
        runId,
        {
          error,
          completedAt: now,
          expiredAt: now,
          statusReason: EXPIRED_ON_EXTERNAL_DEPLOYMENT_STATUS_REASON,
          snapshot: {
            engine: "V2",
            executionStatus: "FINISHED",
            description: `Run was expired because no deployment with external id '${externalDeploymentId}' became available`,
            runStatus: "EXPIRED",
            environmentId: run.runtimeEnvironmentId,
            environmentType: env.type,
            projectId: run.projectId,
            organizationId,
          },
        },
        this.$.prisma
      );
    // A promotion staged in the in-memory run store holds no row lock until its commit, so for a run
    // of that store the expiry takes the run lock the promotions take, keeping the two apart.
    const result =
      resolveShard(runId) === MEMORYDB_SHARD_KEY
        ? await this.$.runLock.lock("expireParkedExternalDeploymentRun", [runId], expireParkedRun)
        : await expireParkedRun();

    if (result.count === 0) {
      return;
    }

    if (parkedWaitpointId) {
      await this.$.worker.enqueue({
        id: `finishWaitpoint.externalDeploymentPark.${parkedWaitpointId}`,
        job: "finishWaitpoint",
        payload: {
          waitpointId: parkedWaitpointId,
          organizationId: run.organizationId ?? undefined,
          error:
            this.options.waitpointStoreEnabled &&
            classifyWaitpointCoordinator(parkedWaitpointId) === "store" &&
            (await this.options.waitpointStoreEnabled(run.organizationId ?? undefined))
              ? (this.options.serializeRunError?.(parkedWaitpointId, error) ??
                JSON.stringify(error))
              : JSON.stringify(error),
        },
      });
    }

    this.$.eventBus.emit("runExpired", {
      time: now,
      run: {
        id: runId,
        status: "EXPIRED",
        spanId: run.spanId,
        ttl: run.ttl,
        taskEventStore: run.taskEventStore,
        createdAt: run.createdAt,
        completedAt: now,
        expiredAt: now,
        updatedAt: now,
      },
      organization: {
        id: run.organizationId,
      },
      project: {
        id: run.projectId,
      },
      environment: {
        id: run.runtimeEnvironmentId,
      },
    });
  }

  async #promoteParkedRun({
    run,
    env,
    pin,
  }: {
    run: {
      id: string;
      delayUntil: Date | null;
      createdAt: Date;
      updatedAt: Date;
      runTags: string[];
      batchId: string | null;
    };
    env: MinimalAuthenticatedEnvironment & { organizationId?: string; projectId?: string };
    pin: ExternalDeploymentWorker;
  }): Promise<boolean> {
    const stillDelayed = run.delayUntil !== null && run.delayUntil > new Date();

    // Held through the commit, as in enqueueRunsForBackgroundWorker.
    const promoted = await this.$.runLock.lock("promoteParkedRun", [run.id], async () => {
      const snapshotRoute = await this.#snapshotRouteBeforeTransaction(run.id, env.organization.id);
      await this.#settlePendingUnitBeforeTransaction(run.id, snapshotRoute);
      const previousSnapshot = await this.#latestSnapshotBeforeTransaction(
        run.id,
        env.organization.id
      );

      return this.$.runStore.runInTransaction(run.id, async (store, tx) => {
        const updateResult = await store.promotePendingVersionRuns(
          run.id,
          {
            status: stillDelayed ? "DELAYED" : "PENDING",
            lockedToVersionId: pin.id,
            taskVersion: pin.version,
            sdkVersion: pin.sdkVersion ?? undefined,
            cliVersion: pin.cliVersion ?? undefined,
          },
          tx
        );

        if (updateResult.count === 0) {
          return false;
        }

        if (stillDelayed) {
          await this.executionSnapshotSystem.createExecutionSnapshot(
            tx,
            {
              run: { id: run.id, status: "DELAYED" },
              snapshot: { executionStatus: "DELAYED", description: "Run is delayed" },
              snapshotRoute,
              previousSnapshot,
              batchId: run.batchId ?? undefined,
              environmentId: env.id,
              environmentType: env.type,
              projectId: env.project.id,
              organizationId: env.organization.id,
            },
            store
          );

          return true;
        }

        const updatedRun = await store.findRunOrThrow({ id: run.id }, tx);

        await this.enqueueSystem.enqueueRun({
          run: updatedRun,
          env,
          snapshotRoute,
          previousSnapshot,
          store,
          tx,
          includeTtl: true,
        });

        return true;
      });
    });

    if (!promoted) {
      return false;
    }

    if (stillDelayed && run.delayUntil) {
      await this.$.worker.enqueue({
        id: `enqueueDelayedRun:${run.id}`,
        job: "enqueueDelayedRun",
        payload: { runId: run.id },
        availableAt: run.delayUntil,
      });
    }

    this.$.eventBus.emit("runStatusChanged", {
      time: new Date(),
      run: {
        id: run.id,
        status: stillDelayed ? "DELAYED" : "PENDING",
        updatedAt: run.updatedAt,
        createdAt: run.createdAt,
        runTags: run.runTags,
        batchId: run.batchId,
      },
      organization: { id: env.organization.id },
      project: { id: env.project.id },
      environment: { id: env.id },
    });

    return true;
  }

  // The run's snapshot route, read BEFORE runInTransaction opens and passed to the snapshot write
  // inside it. Without a route the snapshot store resolves the run's residency itself from inside the
  // transaction, with a read on the pooled writer client the transaction already holds a connection
  // from, so concurrent promotions can exhaust the pool and every transaction times out. The read is
  // the same one, moved out of the transaction; without the snapshot store it is a no-op.
  async #snapshotRouteBeforeTransaction(
    runId: string,
    organizationId: string
  ): Promise<SnapshotRouteWire | undefined> {
    const route = await this.$.runStore.readSnapshotRoute(runId, organizationId);
    return route ? toWireRoute(route) : undefined;
  }

  // Only an ordering floor for the promotion's snapshot, so a failed read promotes without one.
  async #latestSnapshotBeforeTransaction(
    runId: string,
    organizationId: string
  ): Promise<PreviousSnapshot | undefined> {
    const [error, snapshot] = await tryCatch(
      getLatestExecutionSnapshot(this.$.prisma, runId, this.$.runStore, undefined, organizationId, {
        skipCompletedWaitpoints: true,
      })
    );
    return error ? undefined : snapshot;
  }

  // The promotion publishes the run to the queue inside its transaction, and a rollback does not undo
  // that publish. An earlier snapshot unit still pending would make the transaction's prepare busy and
  // roll it back after the publish, so settle it first. Only a run with MemoryDB residency can have one.
  async #settlePendingUnitBeforeTransaction(
    runId: string,
    route: SnapshotRouteWire | undefined
  ): Promise<void> {
    if (route?.residency === "mirrored" || route?.residency === "redis-primary") {
      await this.$.runStore.settlePendingUnit(runId);
    }
  }

  async #findDeployedWorkerForExternalId(
    environmentId: string,
    externalDeploymentId: string
  ): Promise<ExternalDeploymentWorker | undefined> {
    const candidates = await this.$.prisma.workerDeployment.findMany({
      where: {
        environmentId,
        externalId: externalDeploymentId,
        status: "DEPLOYED",
      },
      select: {
        version: true,
        worker: { select: { id: true, version: true, sdkVersion: true, cliVersion: true } },
      },
      orderBy: { id: "desc" },
      take: MAX_DEPLOYMENT_CANDIDATES,
    });

    let highest: { version: string; worker: ExternalDeploymentWorker } | undefined;

    for (const candidate of candidates) {
      if (!candidate.worker) continue;
      if (highest && compareDeploymentVersions(candidate.version, highest.version) <= 0) continue;
      highest = {
        version: candidate.version,
        worker: {
          id: candidate.worker.id,
          version: candidate.worker.version,
          sdkVersion: candidate.worker.sdkVersion ?? undefined,
          cliVersion: candidate.worker.cliVersion ?? undefined,
        },
      };
    }

    return highest?.worker;
  }

  /**
   * Schedule one more sweep to cover ClickHouse replication lag against
   * `task_runs_v2`: when the first lookup found zero candidates, and at the end
   * of every sweep for a deployment with an external id. Bounded by
   * `lagMaxRetries` so we never loop indefinitely.
   */
  // The retry starts from the beginning, with no cursor: a run parked after the first read can
  // carry any created_at (an old run parked at dequeue keeps its own). It pages past stale rows
  // like any sweep, and its pages keep its attempt, so it ends within `lagMaxRetries`.
  async #maybeScheduleLagRetry(
    page: SweepPage,
    reason: "lookup_empty" | "external_deployment_replication_lag"
  ): Promise<void> {
    const maxRetries = this.options.lagMaxRetries ?? DEFAULT_LAG_MAX_RETRIES;

    if (page.attempt >= maxRetries) {
      return;
    }

    const delayMs = this.options.lagRetryDelayMs ?? DEFAULT_LAG_RETRY_DELAY_MS;

    this.$.logger.debug("Scheduling pending-version lag retry", {
      backgroundWorkerId: page.backgroundWorkerId,
      attempt: page.attempt + 1,
      maxRetries,
      delayMs,
      reason,
    });

    await this.scheduleResolvePendingVersionRuns(page.backgroundWorkerId, {
      attempt: page.attempt + 1,
      availableAt: new Date(Date.now() + delayMs),
      position: { totals: page.totals },
    });
  }
}
