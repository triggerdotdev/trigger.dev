import {
  createRedisClient,
  createRedisClusterClient,
  type Cluster,
  type RedisOptions,
} from "@internal/redis";
import {
  ActiveRunStore,
  MEMORYDB_SHARD_KEY,
  PostgresRunStore,
  RoutingRunStore,
} from "@internal/run-store";
import {
  assertNonNullable,
  containerTest,
  hasLocalRedisServer,
  network,
  redisContainer,
  startLocalRedisCluster,
  type LocalRedisCluster,
  type StartedNetwork,
} from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { generateRunOpsId } from "@trigger.dev/core/v3/isomorphic";
import type { PrismaClient } from "@trigger.dev/database";
import { afterAll, beforeAll } from "vitest";
import { generation3RunId } from "../../../../run-store/src/testFixtures/activeRunFixtures.js";
import { RunEngine } from "../index.js";
import { NoopPendingVersionRunIdLookup } from "../services/pendingVersionLookup.js";
import { PostgresPendingVersionRunIdLookup } from "./postgresPendingVersionLookup.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";

vi.setConfig({ testTimeout: 60_000 });

function createEngine(
  prisma: PrismaClient,
  redisOptions: any,
  overrides?: Record<string, unknown>
) {
  return new RunEngine({
    prisma,
    worker: {
      redis: redisOptions,
      workers: 1,
      tasksPerWorker: 10,
      pollIntervalMs: 100,
    },
    queue: {
      redis: redisOptions,
      processWorkerQueueDebounceMs: 50,
      masterQueueConsumersDisabled: true,
    },
    runLock: {
      redis: redisOptions,
    },
    machines: {
      defaultMachine: "small-1x",
      machines: {
        "small-1x": {
          name: "small-1x" as const,
          cpu: 0.5,
          memory: 0.5,
          centsPerMs: 0.0001,
        },
      },
      baseCostInCents: 0.0001,
    },
    pendingVersionRunIdLookup: new PostgresPendingVersionRunIdLookup(prisma),
    tracer: trace.getTracer("test", "0.0.0"),
    ...overrides,
  });
}

async function nameDeploymentWithExternalId(
  prisma: PrismaClient,
  workerId: string,
  externalId: string
) {
  return prisma.workerDeployment.update({
    where: { workerId },
    data: { externalId },
  });
}

describe("RunEngine external deployment parking", () => {
  containerTest(
    "parks a run whose external deployment id nothing holds, then releases it pinned when a deployment carrying that id lands",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions);

      try {
        const taskIdentifier = "test-task";

        const currentWorker = await setupBackgroundWorker(
          engine,
          authenticatedEnvironment,
          taskIdentifier
        );

        const run = await engine.trigger(
          {
            number: 1,
            friendlyId: "run_1234",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1234",
            spanId: "s1234",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
            annotations: {
              triggerSource: "sdk",
              triggerAction: "trigger",
              rootTriggerSource: "sdk",
              externalDeploymentId: "commit-abc",
            },
            parkedOnExternalDeploymentId: "commit-abc",
          },
          prisma
        );

        const parked = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });

        expect(parked.status).toBe("PENDING_VERSION");
        expect(parked.statusReason).toBe("EXTERNAL_DEPLOYMENT_PENDING");
        expect(parked.lockedToVersionId).toBeNull();
        expect((parked.annotations as Record<string, unknown>).externalDeploymentId).toBe(
          "commit-abc"
        );

        const targetWorker = await setupBackgroundWorker(
          engine,
          authenticatedEnvironment,
          taskIdentifier
        );
        await nameDeploymentWithExternalId(prisma, targetWorker.worker.id, "commit-abc");

        await engine.pendingVersionSystem.enqueueRunsForBackgroundWorker(targetWorker.worker.id);

        const released = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });

        expect(released.status).toBe("PENDING");
        expect(released.lockedToVersionId).toBe(targetWorker.worker.id);
        expect(released.taskVersion).toBe(targetWorker.worker.version);
        expect(released.lockedToVersionId).not.toBe(currentWorker.worker.id);
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "an unrelated deployment landing does not release a run parked on a different id, but still releases runs parked for other reasons",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions);

      try {
        const taskIdentifier = "test-task";

        const pinnedRun = await engine.trigger(
          {
            number: 1,
            friendlyId: "run_1234",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1234",
            spanId: "s1234",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
            annotations: {
              triggerSource: "sdk",
              triggerAction: "trigger",
              rootTriggerSource: "sdk",
              externalDeploymentId: "commit-wanted",
            },
            parkedOnExternalDeploymentId: "commit-wanted",
          },
          prisma
        );

        const plainRun = await engine.trigger(
          {
            number: 2,
            friendlyId: "run_1235",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1235",
            spanId: "s1235",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
          },
          prisma
        );

        expect((await prisma.taskRun.findFirstOrThrow({ where: { id: plainRun.id } })).status).toBe(
          "PENDING"
        );

        await prisma.taskRun.update({
          where: { id: plainRun.id },
          data: { status: "PENDING_VERSION", statusReason: "NO_WORKER" },
        });

        const otherWorker = await setupBackgroundWorker(
          engine,
          authenticatedEnvironment,
          taskIdentifier
        );
        await nameDeploymentWithExternalId(prisma, otherWorker.worker.id, "commit-unrelated");

        await engine.pendingVersionSystem.enqueueRunsForBackgroundWorker(otherWorker.worker.id);

        const stillParked = await prisma.taskRun.findFirstOrThrow({ where: { id: pinnedRun.id } });
        expect(stillParked.status).toBe("PENDING_VERSION");
        expect(stillParked.lockedToVersionId).toBeNull();

        const releasedPlain = await prisma.taskRun.findFirstOrThrow({
          where: { id: plainRun.id },
        });
        expect(releasedPlain.status).toBe("PENDING");
        expect(releasedPlain.lockedToVersionId).toBeNull();
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "releases a run that reports an external deployment id but is parked for an unrelated reason",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions);

      try {
        const taskIdentifier = "test-task";

        const run = await engine.trigger(
          {
            number: 1,
            friendlyId: "run_1234",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1234",
            spanId: "s1234",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
            annotations: {
              triggerSource: "sdk",
              triggerAction: "trigger",
              rootTriggerSource: "sdk",
              externalDeploymentId: "commit-reported",
            },
          },
          prisma
        );

        await prisma.taskRun.update({
          where: { id: run.id },
          data: { status: "PENDING_VERSION", statusReason: "NO_WORKER" },
        });

        const worker = await setupBackgroundWorker(
          engine,
          authenticatedEnvironment,
          taskIdentifier
        );

        await engine.pendingVersionSystem.enqueueRunsForBackgroundWorker(worker.worker.id);

        const released = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });
        expect(released.status).toBe("PENDING");
        expect(released.lockedToVersionId).toBeNull();
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "a no-id deployment landing drains ordinary parked runs past a backlog of id-parked ones, without looping",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions, {
        queueRunsWaitingForWorkerBatchSize: 2,
      });

      try {
        const taskIdentifier = "test-task";

        for (let i = 0; i < 3; i++) {
          await engine.trigger(
            {
              number: i + 1,
              friendlyId: `run_124${i}`,
              environment: authenticatedEnvironment,
              taskIdentifier,
              payload: "{}",
              payloadType: "application/json",
              context: {},
              traceContext: {},
              traceId: `t124${i}`,
              spanId: `s124${i}`,
              queue: `task/${taskIdentifier}`,
              isTest: false,
              tags: [],
              annotations: {
                triggerSource: "sdk",
                triggerAction: "trigger",
                rootTriggerSource: "sdk",
                externalDeploymentId: "commit-never-lands",
              },
              parkedOnExternalDeploymentId: "commit-never-lands",
            },
            prisma
          );
        }

        const plainRun = await engine.trigger(
          {
            number: 4,
            friendlyId: "run_1299",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1299",
            spanId: "s1299",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
          },
          prisma
        );

        await prisma.taskRun.update({
          where: { id: plainRun.id },
          data: { status: "PENDING_VERSION", statusReason: "NO_WORKER" },
        });

        const worker = await setupBackgroundWorker(
          engine,
          authenticatedEnvironment,
          taskIdentifier
        );

        const scheduleSpy = vi.spyOn(
          engine.pendingVersionSystem,
          "scheduleResolvePendingVersionRuns"
        );

        await engine.pendingVersionSystem.enqueueRunsForBackgroundWorker(worker.worker.id);

        const releasedPlain = await prisma.taskRun.findFirstOrThrow({ where: { id: plainRun.id } });
        expect(releasedPlain.status).toBe("PENDING");

        const stillParked = await prisma.taskRun.findMany({
          where: { id: { not: plainRun.id }, runtimeEnvironmentId: authenticatedEnvironment.id },
          select: { status: true },
        });
        expect(stillParked.map((r) => r.status)).toEqual([
          "PENDING_VERSION",
          "PENDING_VERSION",
          "PENDING_VERSION",
        ]);

        expect(scheduleSpy).not.toHaveBeenCalled();
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "pins to the highest deployed version holding the id, even when an older build of that id finalizes last",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions, {
        worker: { redis: redisOptions, disabled: true },
      });

      try {
        const taskIdentifier = "test-task";

        const run = await engine.trigger(
          {
            number: 1,
            friendlyId: "run_1234",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1234",
            spanId: "s1234",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
            annotations: {
              triggerSource: "sdk",
              triggerAction: "trigger",
              rootTriggerSource: "sdk",
              externalDeploymentId: "commit-forced",
            },
            parkedOnExternalDeploymentId: "commit-forced",
          },
          prisma
        );

        const olderWorker = await setupBackgroundWorker(
          engine,
          authenticatedEnvironment,
          taskIdentifier
        );
        await prisma.backgroundWorker.update({
          where: { id: olderWorker.worker.id },
          data: { version: "20260807.9" },
        });
        await prisma.workerDeployment.update({
          where: { workerId: olderWorker.worker.id },
          data: {
            externalId: "commit-forced",
            version: "20260807.9",
            shortCode: "short_code_20260807.9",
          },
        });

        const newerWorker = await setupBackgroundWorker(
          engine,
          authenticatedEnvironment,
          taskIdentifier
        );
        await prisma.backgroundWorker.update({
          where: { id: newerWorker.worker.id },
          data: { version: "20260807.10" },
        });
        await prisma.workerDeployment.update({
          where: { workerId: newerWorker.worker.id },
          data: {
            externalId: "commit-forced",
            version: "20260807.10",
            shortCode: "short_code_20260807.10",
          },
        });

        await engine.pendingVersionSystem.enqueueRunsForBackgroundWorker(olderWorker.worker.id);

        const released = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });

        expect(released.status).toBe("PENDING");
        expect(released.lockedToVersionId).toBe(newerWorker.worker.id);
        expect(released.taskVersion).toBe("20260807.10");
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "the parking deadline is measured from the delay the caller asked for, not from creation",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions);

      try {
        const taskIdentifier = "test-task";
        const delayUntil = new Date(Date.now() + 24 * 60 * 60 * 1000);

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const enqueueSpy = vi.spyOn((engine.pendingVersionSystem as any).$.worker, "enqueue");

        await engine.trigger(
          {
            number: 1,
            friendlyId: "run_1234",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1234",
            spanId: "s1234",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
            delayUntil,
            annotations: {
              triggerSource: "sdk",
              triggerAction: "trigger",
              rootTriggerSource: "sdk",
              externalDeploymentId: "commit-delayed",
            },
            parkedOnExternalDeploymentId: "commit-delayed",
          },
          prisma
        );

        const deadlineCall = enqueueSpy.mock.calls.find(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ([args]: any[]) => args?.job === "expireParkedExternalDeploymentRun"
        );

        assertNonNullable(deadlineCall);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const availableAt = (deadlineCall[0] as any).availableAt as Date;

        expect(availableAt.getTime()).toBeGreaterThan(delayUntil.getTime());
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "a deployment carrying an external id arms a follow-up sweep even when it found candidates",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions);

      try {
        const taskIdentifier = "test-task";

        await engine.trigger(
          {
            number: 1,
            friendlyId: "run_1234",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1234",
            spanId: "s1234",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
            annotations: {
              triggerSource: "sdk",
              triggerAction: "trigger",
              rootTriggerSource: "sdk",
              externalDeploymentId: "commit-lands",
            },
            parkedOnExternalDeploymentId: "commit-lands",
          },
          prisma
        );

        const worker = await setupBackgroundWorker(
          engine,
          authenticatedEnvironment,
          taskIdentifier
        );
        await nameDeploymentWithExternalId(prisma, worker.worker.id, "commit-lands");

        const scheduleSpy = vi.spyOn(
          engine.pendingVersionSystem,
          "scheduleResolvePendingVersionRuns"
        );

        await engine.pendingVersionSystem.enqueueRunsForBackgroundWorker(worker.worker.id);

        expect(scheduleSpy).toHaveBeenCalledTimes(1);
        expect(scheduleSpy.mock.calls[0]?.[1]?.attempt).toBe(1);
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "a run released while still delayed records a DELAYED snapshot and no longer reports as parked",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions);

      try {
        const taskIdentifier = "test-task";

        const run = await engine.trigger(
          {
            number: 1,
            friendlyId: "run_1234",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1234",
            spanId: "s1234",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
            delayUntil: new Date(Date.now() + 60 * 60 * 1000),
            annotations: {
              triggerSource: "sdk",
              triggerAction: "trigger",
              rootTriggerSource: "sdk",
              externalDeploymentId: "commit-released",
            },
            parkedOnExternalDeploymentId: "commit-released",
          },
          prisma
        );

        const worker = await setupBackgroundWorker(
          engine,
          authenticatedEnvironment,
          taskIdentifier
        );
        await nameDeploymentWithExternalId(prisma, worker.worker.id, "commit-released");

        await engine.pendingVersionSystem.enqueueRunsForBackgroundWorker(worker.worker.id);

        const released = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });
        expect(released.status).toBe("DELAYED");
        expect(released.lockedToVersionId).toBe(worker.worker.id);

        const afterRelease = await prisma.taskRunExecutionSnapshot.findMany({
          where: { runId: run.id },
          orderBy: { createdAt: "asc" },
          select: { executionStatus: true, runStatus: true },
        });

        expect(afterRelease.at(-1)?.runStatus).toBe("DELAYED");
        expect(afterRelease.at(-1)?.executionStatus).toBe("DELAYED");

        // A later debounce push must not re-label an already-released run as parked.
        await engine.delayedRunSystem.rescheduleDelayedRun({
          runId: run.id,
          delayUntil: new Date(Date.now() + 2 * 60 * 60 * 1000),
          tx: prisma,
        });

        const afterPush = await prisma.taskRunExecutionSnapshot.findMany({
          where: { runId: run.id },
          orderBy: { createdAt: "asc" },
          select: { executionStatus: true, runStatus: true },
        });

        expect(afterPush.at(-1)?.runStatus).toBe("DELAYED");
        expect(afterPush.at(-1)?.executionStatus).toBe("DELAYED");
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "a debounce push on a parked run keeps the snapshot parked instead of reporting it delayed",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions);

      try {
        const taskIdentifier = "test-task";

        const run = await engine.trigger(
          {
            number: 1,
            friendlyId: "run_1234",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1234",
            spanId: "s1234",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
            delayUntil: new Date(Date.now() + 60 * 1000),
            annotations: {
              triggerSource: "sdk",
              triggerAction: "trigger",
              rootTriggerSource: "sdk",
              externalDeploymentId: "commit-snapshot",
            },
            parkedOnExternalDeploymentId: "commit-snapshot",
          },
          prisma
        );

        await engine.delayedRunSystem.rescheduleDelayedRun({
          runId: run.id,
          delayUntil: new Date(Date.now() + 10 * 60 * 1000),
          tx: prisma,
        });

        const snapshots = await prisma.taskRunExecutionSnapshot.findMany({
          where: { runId: run.id },
          orderBy: { createdAt: "asc" },
          select: { executionStatus: true, runStatus: true },
        });

        const latest = snapshots.at(-1);

        assertNonNullable(latest);
        expect(latest.runStatus).toBe("PENDING_VERSION");
        expect(latest.executionStatus).toBe("RUN_CREATED");

        const stillParked = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });
        expect(stillParked.status).toBe("PENDING_VERSION");

        // Promotion arms a parked run's delayed enqueue; the push must not arm one early.
        expect(await engine["worker"].getJob(`enqueueDelayedRun:${run.id}`)).toBeNull();

        // Nor may a stray wakeup that finds the delay still ahead.
        await engine.delayedRunSystem.enqueueDelayedRun({ runId: run.id });
        expect(await engine["worker"].getJob(`enqueueDelayedRun:${run.id}`)).toBeNull();
        expect((await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } })).status).toBe(
          "PENDING_VERSION"
        );
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "the parking deadline re-arms instead of expiring a run whose delay was pushed past it",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions);

      try {
        const taskIdentifier = "test-task";

        const run = await engine.trigger(
          {
            number: 1,
            friendlyId: "run_1234",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1234",
            spanId: "s1234",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
            delayUntil: new Date(Date.now() + 60 * 1000),
            annotations: {
              triggerSource: "sdk",
              triggerAction: "trigger",
              rootTriggerSource: "sdk",
              externalDeploymentId: "commit-pushed",
            },
            parkedOnExternalDeploymentId: "commit-pushed",
          },
          prisma
        );

        // Stand in for a debounce push: the run's delay moves out, but nothing re-arms the
        // deadline that was computed when the run was first parked.
        const pushedDelayUntil = new Date(Date.now() + 60 * 60 * 1000);
        await prisma.taskRun.update({
          where: { id: run.id },
          data: { delayUntil: pushedDelayUntil },
        });

        await engine.pendingVersionSystem.expireParkedExternalDeploymentRun({
          runId: run.id,
          externalDeploymentId: "commit-pushed",
        });

        const stillParked = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });

        expect(stillParked.status).toBe("PENDING_VERSION");
        expect(stillParked.statusReason).toBe("EXTERNAL_DEPLOYMENT_PENDING");
        expect(stillParked.expiredAt).toBeNull();
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "the parking deadline expires a run whose deployment never arrived",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions);

      try {
        const taskIdentifier = "test-task";

        const run = await engine.trigger(
          {
            number: 1,
            friendlyId: "run_1234",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1234",
            spanId: "s1234",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
            annotations: {
              triggerSource: "sdk",
              triggerAction: "trigger",
              rootTriggerSource: "sdk",
              externalDeploymentId: "commit-never",
            },
            parkedOnExternalDeploymentId: "commit-never",
          },
          prisma
        );

        await engine.pendingVersionSystem.expireParkedExternalDeploymentRun({
          runId: run.id,
          externalDeploymentId: "commit-never",
        });

        const expired = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });

        expect(expired.status).toBe("EXPIRED");
        expect(expired.statusReason).toBe("EXTERNAL_DEPLOYMENT_NOT_FOUND");
        expect(expired.expiredAt).not.toBeNull();
        expect(JSON.stringify(expired.error)).toContain("commit-never");
      } finally {
        await engine.quit();
      }
    }
  );

  // Catches: a run lock taken around the parked-run expiry of a run whose id is not of the
  // in-memory run store's shape, or a changed outcome for such a run.
  containerTest(
    "the parking deadline expires a run-ops root under no run lock",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions);

      try {
        const taskIdentifier = "test-task";

        const run = await engine.trigger(
          {
            number: 1,
            friendlyId: `run_${generateRunOpsId()}`,
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1234",
            spanId: "s1234",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
            annotations: {
              triggerSource: "sdk",
              triggerAction: "trigger",
              rootTriggerSource: "sdk",
              externalDeploymentId: "commit-unlocked",
            },
            parkedOnExternalDeploymentId: "commit-unlocked",
          },
          prisma
        );

        const lock = vi.spyOn((engine as any).runLock, "lock");
        await engine.pendingVersionSystem.expireParkedExternalDeploymentRun({
          runId: run.id,
          externalDeploymentId: "commit-unlocked",
        });
        const locksOnRun = lock.mock.calls.filter(([, resources]) =>
          (resources as string[]).includes(run.id)
        );
        expect(locksOnRun).toEqual([]);

        const expired = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });

        expect(expired.status).toBe("EXPIRED");
        expect(expired.statusReason).toBe("EXTERNAL_DEPLOYMENT_NOT_FOUND");
        expect(expired.expiredAt).not.toBeNull();
      } finally {
        vi.restoreAllMocks();
        await engine.quit();
      }
    }
  );

  containerTest(
    "the parking deadline re-checks Postgres and releases instead of expiring when the deployment did land",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions, {
        pendingVersionRunIdLookup: new NoopPendingVersionRunIdLookup(),
      });

      try {
        const taskIdentifier = "test-task";

        const run = await engine.trigger(
          {
            number: 1,
            friendlyId: "run_1234",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1234",
            spanId: "s1234",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
            annotations: {
              triggerSource: "sdk",
              triggerAction: "trigger",
              rootTriggerSource: "sdk",
              externalDeploymentId: "commit-late",
            },
            parkedOnExternalDeploymentId: "commit-late",
          },
          prisma
        );

        const targetWorker = await setupBackgroundWorker(
          engine,
          authenticatedEnvironment,
          taskIdentifier
        );
        await nameDeploymentWithExternalId(prisma, targetWorker.worker.id, "commit-late");

        await engine.pendingVersionSystem.expireParkedExternalDeploymentRun({
          runId: run.id,
          externalDeploymentId: "commit-late",
        });

        const released = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });

        expect(released.status).toBe("PENDING");
        expect(released.lockedToVersionId).toBe(targetWorker.worker.id);
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "the deadline is a no-op once the run has left PENDING_VERSION",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions);

      try {
        const taskIdentifier = "test-task";

        const run = await engine.trigger(
          {
            number: 1,
            friendlyId: "run_1234",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1234",
            spanId: "s1234",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
            annotations: {
              triggerSource: "sdk",
              triggerAction: "trigger",
              rootTriggerSource: "sdk",
              externalDeploymentId: "commit-raced",
            },
            parkedOnExternalDeploymentId: "commit-raced",
          },
          prisma
        );

        await prisma.taskRun.update({
          where: { id: run.id },
          data: { status: "PENDING" },
        });

        await engine.pendingVersionSystem.expireParkedExternalDeploymentRun({
          runId: run.id,
          externalDeploymentId: "commit-raced",
        });

        const untouched = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });
        expect(untouched.status).toBe("PENDING");
        expect(untouched.expiredAt).toBeNull();
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "a parked run keeps the delay its caller asked for, and re-delays rather than jumping the queue",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions);

      try {
        const taskIdentifier = "test-task";
        const delayUntil = new Date(Date.now() + 60 * 60 * 1000);

        const run = await engine.trigger(
          {
            number: 1,
            friendlyId: "run_1234",
            environment: authenticatedEnvironment,
            taskIdentifier,
            payload: "{}",
            payloadType: "application/json",
            context: {},
            traceContext: {},
            traceId: "t1234",
            spanId: "s1234",
            queue: `task/${taskIdentifier}`,
            isTest: false,
            tags: [],
            delayUntil,
            annotations: {
              triggerSource: "sdk",
              triggerAction: "trigger",
              rootTriggerSource: "sdk",
              externalDeploymentId: "commit-delayed",
            },
            parkedOnExternalDeploymentId: "commit-delayed",
          },
          prisma
        );

        const parked = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });
        expect(parked.status).toBe("PENDING_VERSION");
        assertNonNullable(parked.delayUntil);

        const targetWorker = await setupBackgroundWorker(
          engine,
          authenticatedEnvironment,
          taskIdentifier
        );
        await nameDeploymentWithExternalId(prisma, targetWorker.worker.id, "commit-delayed");

        await engine.pendingVersionSystem.enqueueRunsForBackgroundWorker(targetWorker.worker.id);

        const released = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });

        expect(released.status).toBe("DELAYED");
        expect(released.lockedToVersionId).toBe(targetWorker.worker.id);
      } finally {
        await engine.quit();
      }
    }
  );

  containerTest(
    "a debounced run that parks still collapses later triggers for the same key",
    async ({ prisma, redisOptions }) => {
      const authenticatedEnvironment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const engine = createEngine(prisma, redisOptions);

      try {
        const taskIdentifier = "debounced-parked-task";
        await setupBackgroundWorker(engine, authenticatedEnvironment, taskIdentifier);

        const debounce = { key: "digest-user-1", delay: "5m" };
        const delayUntil = new Date(Date.now() + 5 * 60 * 1000);

        const triggerOnce = (number: number) =>
          engine.trigger(
            {
              number,
              friendlyId: `run_123${number}`,
              environment: authenticatedEnvironment,
              taskIdentifier,
              payload: "{}",
              payloadType: "application/json",
              context: {},
              traceContext: {},
              traceId: `t_debounce_${number}`,
              spanId: `s_debounce_${number}`,
              queue: `task/${taskIdentifier}`,
              isTest: false,
              tags: [],
              annotations: {
                triggerSource: "sdk",
                triggerAction: "trigger",
                rootTriggerSource: "sdk",
                externalDeploymentId: "commit-abc",
              },
              delayUntil,
              debounce,
              parkedOnExternalDeploymentId: "commit-abc",
            },
            prisma
          );

        const first = await triggerOnce(1);
        const second = await triggerOnce(2);
        const third = await triggerOnce(3);

        expect(second.id).toBe(first.id);
        expect(third.id).toBe(first.id);

        const runs = await prisma.taskRun.findMany({
          where: { runtimeEnvironmentId: authenticatedEnvironment.id, taskIdentifier },
        });

        expect(runs).toHaveLength(1);
        expect(runs[0]!.status).toBe("PENDING_VERSION");
      } finally {
        await engine.quit();
      }
    }
  );
});

// The run queue on a Redis of its own, so a test can pause the queue while the run lock still works.
const queueApartTest = containerTest.extend<{
  network: StartedNetwork;
  queueRedisOptions: RedisOptions;
}>({
  network,
  queueRedisOptions: async ({ network, task }, use) => {
    await redisContainer({ network, task } as Parameters<typeof redisContainer>[0], (container) =>
      use({
        host: container.getHost(),
        port: container.getPort(),
        password: container.getPassword(),
      })
    );
  },
});

async function startActiveRunCluster(): Promise<{ cluster: LocalRedisCluster; client: Cluster }> {
  const cluster = await startLocalRedisCluster();
  const client = createRedisClusterClient({ nodes: cluster.nodes });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await client.set("{probe}ready", "1");
      return { cluster, client };
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

describe.skipIf(!hasLocalRedisServer())(
  "RunEngine external deployment parking of a MemoryDB root",
  () => {
    let cluster: LocalRedisCluster;
    let redis: Cluster;

    beforeAll(async () => {
      ({ cluster, client: redis } = await startActiveRunCluster());
    });

    afterAll(async () => {
      await redis?.quit();
      await cluster?.stop();
    });

    // Catches: a parking deadline that expires a MemoryDB root without the run lock. It would commit
    // EXPIRED while a promotion that started first has staged its update and is publishing the run,
    // and that promotion would then reject at commit with the run already on the queue.
    queueApartTest(
      "the parking deadline of a MemoryDB root waits for a promotion that started first",
      async ({ prisma, redisOptions, queueRedisOptions }) => {
        const routing = new RoutingRunStore({
          new: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
          legacy: new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
          shards: [{ key: MEMORYDB_SHARD_KEY, store: new ActiveRunStore({ client: redis }) }],
          memoryDbGate: {
            bornHere: () => false,
            organizationOpens: async () => true,
            archiveFlagsOn: async () => false,
          },
        });
        const engine = createEngine(prisma, redisOptions, {
          store: routing,
          worker: { redis: redisOptions, disabled: true },
          queue: {
            redis: queueRedisOptions,
            processWorkerQueueDebounceMs: 50,
            masterQueueConsumersDisabled: true,
          },
        });
        const lockRedis = createRedisClient(redisOptions);
        const queueRedis = createRedisClient(queueRedisOptions);
        const monitorClient = createRedisClient(redisOptions);
        let monitor: Awaited<ReturnType<typeof monitorClient.monitor>> | undefined;
        let queuePaused = false;

        try {
          const taskIdentifier = "test-task";
          const authenticatedEnvironment = await setupAuthenticatedEnvironment(
            prisma,
            "PRODUCTION"
          );
          const { worker } = await setupBackgroundWorker(
            engine,
            authenticatedEnvironment,
            taskIdentifier
          );
          // The worker carrying the id is registered but its deployment is not DEPLOYED yet: the
          // promotion pins the run to that worker, and the deadline finds no deployed worker and expires.
          await prisma.workerDeployment.update({
            where: { workerId: worker.id },
            data: { externalId: "commit-race", status: "DEPLOYING" },
          });

          const runId = generation3RunId();
          await engine.trigger(
            {
              number: 1,
              friendlyId: `run_${runId}`,
              environment: authenticatedEnvironment,
              taskIdentifier,
              payload: "{}",
              payloadType: "application/json",
              context: {},
              traceContext: {},
              traceId: "t1234",
              spanId: "s1234",
              queue: `task/${taskIdentifier}`,
              isTest: false,
              tags: [],
              annotations: {
                triggerSource: "sdk",
                triggerAction: "trigger",
                rootTriggerSource: "sdk",
                externalDeploymentId: "commit-race",
              },
              parkedOnExternalDeploymentId: "commit-race",
            },
            prisma
          );
          expect((await engine.runStore.findRun({ id: runId }))?.status).toBe("PENDING_VERSION");

          // With the queue's writes paused, the promotion takes the run lock, stages its update and
          // stops at its queue publish, before its commit.
          await queueRedis.client("PAUSE", 30_000, "WRITE");
          queuePaused = true;
          const promotion = engine.pendingVersionSystem.enqueueRunsForBackgroundWorker(
            worker.id,
            0,
            [runId]
          );
          const deadline = Date.now() + 10_000;
          for (;;) {
            const lockHeld = (await lockRedis.keys(`*runlock:${runId}`)).length > 0;
            const clients = (await queueRedis.client("LIST")) as string;
            const publishWaiting = clients.split("\n").some((line) => /\bflags=\S*b/.test(line));
            if (lockHeld && publishWaiting) break;
            if (Date.now() > deadline)
              throw new Error("the promotion never reached its queue publish");
            await new Promise((resolve) => setTimeout(resolve, 20));
          }

          // MONITOR sees each attempt on the run's lock key after the promotion took it: only
          // redlock's acquire script runs EXISTS on it.
          let lockAttempts = 0;
          monitor = await monitorClient.monitor();
          monitor.on("monitor", (_time: string, args: string[]) => {
            if (args[0] === "exists" && args[1]?.endsWith(`runlock:${runId}`)) lockAttempts++;
          });
          const expiry = engine.pendingVersionSystem.expireParkedExternalDeploymentRun({
            runId,
            externalDeploymentId: "commit-race",
          });
          expiry.catch(() => {});
          // The promotion is released only once the expiry waits at the run lock, however long its
          // reads before it take. An expiry outside the lock never tries it.
          await expect
            .poll(() => lockAttempts, {
              timeout: 10_000,
              interval: 10,
              message: "expiry never waited for the run lock",
            })
            .toBeGreaterThanOrEqual(1);
          await queueRedis.client("UNPAUSE");
          queuePaused = false;

          const [promoted, expired] = await Promise.allSettled([promotion, expiry]);
          expect(promoted).toEqual({ status: "fulfilled", value: undefined });
          expect(expired).toEqual({ status: "fulfilled", value: undefined });

          const run = await engine.runStore.findRun({ id: runId });
          expect(run?.status).toBe("PENDING");
          expect(run?.lockedToVersionId).toBe(worker.id);
          expect(run?.expiredAt).toBeNull();
          const data = await engine.getRunExecutionData({ runId });
          expect(data?.snapshot.executionStatus).toBe("QUEUED");
        } finally {
          if (queuePaused) await queueRedis.client("UNPAUSE");
          monitor?.disconnect();
          monitorClient.disconnect();
          await lockRedis.quit();
          await queueRedis.quit();
          await engine.quit();
        }
      }
    );
  }
);
