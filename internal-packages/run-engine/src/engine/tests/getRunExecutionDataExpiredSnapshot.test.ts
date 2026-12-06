// Once a finished redis-primary run's MemoryDB state and residency marker have both aged out, a
// snapshot read finds nothing. If the run row records its redis-primary birth, readers must answer
// it as they answer expired state. A run without that record keeps today's not-found behaviour, and
// a non-final run is never treated as finished. Real Postgres + real Redis, no mocks.
import { containerTestWithIsolatedRedis as containerTest } from "@internal/testcontainers";
import { trace } from "@internal/tracing";
import { createRedisClient, type RedisOptions } from "@internal/redis";
import type { Prisma, PrismaClient } from "@trigger.dev/database";
import { expect } from "vitest";
import {
  hasRedisPrimaryBirth,
  PostgresRunStore,
  RedisSnapshotStore,
  residencyKey,
  TaskRunExecutionSnapshotStore,
} from "@internal/run-store";
import { ExecutionSnapshotNotFoundError } from "../errors.js";
import { RunEngine } from "../index.js";
import { createCompletedWaitpointResolver } from "../systems/completedWaitpointResolver.js";
import { isExpiredSnapshotOfFinishedRun } from "../systems/executionSnapshotSystem.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";

vi.setConfig({ testTimeout: 60_000 });

const taskIdentifier = "test-task";

type Env = Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>;

function redisOnlyEngine(
  prisma: PrismaClient,
  redisOptions: RedisOptions,
  readOnlyPrisma: PrismaClient = prisma
) {
  const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
  const delegate = new PostgresRunStore({ prisma, readOnlyPrisma: prisma });
  const engine = new RunEngine({
    prisma,
    readOnlyPrisma,
    store: new TaskRunExecutionSnapshotStore(delegate, {
      store: snapshotStore,
      mode: "redis-only",
      logicalRunStoreRoute: "logical:1",
      resolveCompletedWaitpoints: createCompletedWaitpointResolver(delegate),
    }),
    worker: { redis: redisOptions, disabled: true },
    queue: {
      redis: redisOptions,
      masterQueueConsumersDisabled: true,
      processWorkerQueueDebounceMs: 50,
    },
    runLock: { redis: redisOptions },
    machines: {
      defaultMachine: "small-1x",
      machines: {
        "small-1x": { name: "small-1x" as const, cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
      },
      baseCostInCents: 0.0001,
    },
    tracer: trace.getTracer("test", "0.0.0"),
  });
  return { engine, snapshotStore };
}

async function triggerRun(engine: RunEngine, env: Env, prisma: PrismaClient, n: number) {
  return engine.trigger(
    {
      number: n,
      friendlyId: `run_execexp${n}`,
      environment: env,
      taskIdentifier,
      payload: "{}",
      payloadType: "application/json",
      context: {},
      traceContext: {},
      traceId: `t-execexp${n}`,
      spanId: `s-execexp${n}`,
      workerQueue: "main",
      queue: `task/${taskIdentifier}`,
      isTest: false,
      tags: [],
    },
    prisma
  );
}

// What the completed TTL does once a flagged run's marker expires with its state.
async function ageOut(
  snapshotStore: RedisSnapshotStore,
  redisOptions: RedisOptions,
  runId: string
) {
  const raw = createRedisClient(redisOptions);
  try {
    await snapshotStore.dropRun(runId);
    await raw.del(residencyKey(runId));
  } finally {
    await raw.quit();
  }
  expect(await snapshotStore.getLatest(runId)).toBeNull();
  expect(await snapshotStore.readBirthResidency(runId)).toBeUndefined();
}

// A run born before its redis-primary birth was recorded on the row.
async function unflag(prisma: PrismaClient, runId: string) {
  const row = await prisma.taskRun.findFirstOrThrow({ where: { id: runId } });
  expect(hasRedisPrimaryBirth(row.annotations)).toBe(true);
  const { redisPrimaryBirth: _, ...rest } = row.annotations as Prisma.JsonObject;
  await prisma.taskRun.update({ where: { id: runId }, data: { annotations: rest } });
}

async function heartbeatError(engine: RunEngine, env: Env, runId: string, snapshotId: string) {
  return engine.heartbeatRun({ runId, snapshotId, organizationId: env.organizationId }).then(
    () => {
      throw new Error("expected the heartbeat to reject");
    },
    (error: unknown) => error
  );
}

describe("reads of a finished redis-primary run whose state and marker have aged out", () => {
  containerTest(
    "a flagged run is answered as finished, as for expired state",
    async ({ prisma, redisOptions }) => {
      const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      // Records the run-row reads made through the replica client, so the fallback's choice of
      // database is observable: these reads must stay off the writer.
      const replicaRunReads: Array<{ where?: unknown; select?: Record<string, unknown> }> = [];
      const replica = prisma.$extends({
        query: {
          taskRun: {
            async findFirst({ args, query }) {
              replicaRunReads.push(args as (typeof replicaRunReads)[number]);
              return query(args);
            },
          },
        },
      }) as unknown as PrismaClient;
      const { engine, snapshotStore } = redisOnlyEngine(prisma, redisOptions, replica);
      try {
        await setupBackgroundWorker(engine, env, taskIdentifier);
        const run = await triggerRun(engine, env, prisma, 1);
        const cancelled = await engine.cancelRun({ runId: run.id, reason: "stop" });
        expect(cancelled.snapshot.executionStatus).toBe("FINISHED");
        await ageOut(snapshotStore, redisOptions, run.id);

        // Unscoped, and env-scoped as the API routes call it (a not-found there is a 404).
        for (const environmentId of [undefined, env.id]) {
          const data = await engine.getRunExecutionData({ runId: run.id, environmentId });
          expect(data?.snapshot.executionStatus).toBe("FINISHED");
          expect(data?.snapshot.id).toBe(run.id);
          expect(data?.run.status).toBe("CANCELED");
        }

        // The dev heartbeat route answers this as a finished run, not an error.
        const row = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });
        const error = await heartbeatError(engine, env, run.id, cancelled.snapshot.id);
        expect(isExpiredSnapshotOfFinishedRun(error, row)).toBe(true);

        // The window read answers as it does for expired state: no snapshots, not a not-found.
        // Scoped to its own environment, as the worker route calls it, too.
        for (const environmentId of [undefined, env.id]) {
          expect(
            await engine.getSnapshotsSince({
              runId: run.id,
              snapshotId: cancelled.snapshot.id,
              environmentId,
            })
          ).toBeNull();
        }

        // The fallback's run-row lookups (the only reads selecting annotations) used the replica.
        const fallbackReads = replicaRunReads.filter(
          (r) => r.select?.annotations === true && JSON.stringify(r.where).includes(run.id)
        );
        expect(fallbackReads.length).toBeGreaterThanOrEqual(3);

        // A request scoped to another environment still gets the not-found (a 404 on the route).
        await expect(
          engine.getSnapshotsSince({
            runId: run.id,
            snapshotId: cancelled.snapshot.id,
            environmentId: "env_not_this_runs_environment",
          })
        ).rejects.toBeInstanceOf(ExecutionSnapshotNotFoundError);
      } finally {
        await engine.quit();
        await snapshotStore.quit();
      }
    }
  );

  containerTest(
    "a failing replica falls back to the writer, so a finished run is still answered as finished",
    async ({ prisma, redisOptions }) => {
      const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      // A replica that is down for run-row reads.
      const replica = prisma.$extends({
        query: {
          taskRun: {
            async findFirst() {
              throw new Error("replica unavailable");
            },
          },
        },
      }) as unknown as PrismaClient;
      const { engine, snapshotStore } = redisOnlyEngine(prisma, redisOptions, replica);
      try {
        await setupBackgroundWorker(engine, env, taskIdentifier);
        const run = await triggerRun(engine, env, prisma, 4);
        const cancelled = await engine.cancelRun({ runId: run.id, reason: "stop" });
        expect(cancelled.snapshot.executionStatus).toBe("FINISHED");
        await ageOut(snapshotStore, redisOptions, run.id);

        const data = await engine.getRunExecutionData({ runId: run.id, environmentId: env.id });
        expect(data?.snapshot.executionStatus).toBe("FINISHED");
        expect(data?.run.status).toBe("CANCELED");
      } finally {
        await engine.quit();
        await snapshotStore.quit();
      }
    }
  );

  containerTest(
    "a run born before the flag keeps the not-found behaviour",
    async ({ prisma, redisOptions }) => {
      const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const { engine, snapshotStore } = redisOnlyEngine(prisma, redisOptions);
      try {
        await setupBackgroundWorker(engine, env, taskIdentifier);
        const run = await triggerRun(engine, env, prisma, 2);
        const cancelled = await engine.cancelRun({ runId: run.id, reason: "stop" });
        expect(cancelled.snapshot.executionStatus).toBe("FINISHED");
        await unflag(prisma, run.id);
        await ageOut(snapshotStore, redisOptions, run.id);

        for (const environmentId of [undefined, env.id]) {
          expect(await engine.getRunExecutionData({ runId: run.id, environmentId })).toBeNull();
        }
        const row = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });
        const error = await heartbeatError(engine, env, run.id, cancelled.snapshot.id);
        expect(isExpiredSnapshotOfFinishedRun(error, row)).toBe(false);
        await expect(
          engine.getSnapshotsSince({ runId: run.id, snapshotId: cancelled.snapshot.id })
        ).rejects.toBeInstanceOf(ExecutionSnapshotNotFoundError);
      } finally {
        await engine.quit();
        await snapshotStore.quit();
      }
    }
  );

  containerTest(
    "a flagged non-final run whose state and marker are missing is not treated as finished",
    async ({ prisma, redisOptions }) => {
      const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
      const { engine, snapshotStore } = redisOnlyEngine(prisma, redisOptions);
      try {
        await setupBackgroundWorker(engine, env, taskIdentifier);
        const run = await triggerRun(engine, env, prisma, 3);
        const row = await prisma.taskRun.findFirstOrThrow({ where: { id: run.id } });
        expect(row.status).toBe("PENDING");
        expect(hasRedisPrimaryBirth(row.annotations)).toBe(true);
        // Lost state: a live run never takes a TTL.
        await ageOut(snapshotStore, redisOptions, run.id);

        for (const environmentId of [undefined, env.id]) {
          expect(await engine.getRunExecutionData({ runId: run.id, environmentId })).toBeNull();
        }
        const error = await heartbeatError(engine, env, run.id, run.id);
        expect(isExpiredSnapshotOfFinishedRun(error, row)).toBe(false);
      } finally {
        await engine.quit();
        await snapshotStore.quit();
      }
    }
  );
});
