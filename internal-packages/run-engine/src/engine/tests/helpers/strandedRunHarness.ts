import { createRedisClient, type Redis, type RedisOptions } from "@internal/redis";
import { trace, type Meter } from "@internal/tracing";
import type { PrismaClient } from "@trigger.dev/database";
import { setTimeout } from "node:timers/promises";
import { RunEngine } from "../../index.js";
import type { RunEngineOptions } from "../../types.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "../setup.js";

const TASK_IDENTIFIER = "test-task";
const TASK_QUEUE = "task/test-task";

type Environment = Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>;

export function createSweepingEngine(
  prisma: PrismaClient,
  redisOptions: RedisOptions,
  strandedRunConfirmMs = 1_000,
  overrides: {
    concurrencySweeper?: NonNullable<RunEngineOptions["queue"]>["concurrencySweeper"];
    meter?: Meter;
    legacyWorkerQueuesOnV2?: readonly string[];
    queueMetrics?: NonNullable<RunEngineOptions["queue"]>["queueMetrics"];
  } = {}
) {
  return new RunEngine({
    prisma,
    worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, pollIntervalMs: 100 },
    queue: {
      redis: redisOptions,
      masterQueueConsumersIntervalMs: 50,
      processWorkerQueueDebounceMs: 50,
      dequeueBlockingTimeoutSeconds: 1,
      retryOptions: { maxAttempts: 10, minTimeoutInMs: 50, maxTimeoutInMs: 100 },
      concurrencySweeper: {
        // Sweep every second, so a recovery or a non-event spans several sweeps.
        scanSchedule: "* * * * * *",
        scanJitterInMs: 0,
        strandedRunReclaimEnabled: () => true,
        strandedRunMinAgeMs: 0,
        strandedRunConfirmMs,
        ...overrides.concurrencySweeper,
      },
      queueMetrics: overrides.queueMetrics,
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
    meter: overrides.meter,
    legacyWorkerQueuesOnV2: overrides.legacyWorkerQueuesOnV2,
  });
}

/** A client on the run queue's key prefix, for reading queue state and injecting Redis faults. */
export function createQueueAdmin(redisOptions: RedisOptions) {
  return createRedisClient({
    ...redisOptions,
    // The same prefix the engine gives its run queue.
    keyPrefix: `${redisOptions.keyPrefix}runqueue:`,
  });
}

export async function setupQueue(prisma: PrismaClient, engine: RunEngine, concurrencyLimit = 1) {
  const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
  await setupBackgroundWorker(engine, environment, TASK_IDENTIFIER, undefined, undefined, {
    concurrencyLimit,
  });
  return environment;
}

export async function triggerRun(
  engine: RunEngine,
  prisma: PrismaClient,
  environment: Environment,
  number: number,
  workerQueue = "main",
  ttl?: string
) {
  return engine.trigger(
    {
      number,
      friendlyId: `run_s${number}`,
      environment,
      taskIdentifier: TASK_IDENTIFIER,
      payload: "{}",
      payloadType: "application/json",
      context: {},
      traceContext: {},
      traceId: `t${number}`,
      spanId: `s${number}`,
      workerQueue,
      queue: TASK_QUEUE,
      ttl,
      isTest: false,
      tags: [],
    },
    prisma
  );
}

export async function queueState(
  engine: RunEngine,
  admin: Redis,
  environment: Environment,
  runId: string
) {
  const keys = engine.runQueue.keys;
  const messageKey = keys.messageKey(environment.organization.id, runId);
  const data = await engine.getRunExecutionData({ runId });
  const message = await engine.runQueue.readMessage({
    orgId: environment.organization.id,
    environmentId: environment.id,
    messageId: runId,
  });
  return {
    executionStatus: data?.snapshot.executionStatus,
    holdsSlot:
      (await admin.sismember(keys.queueCurrentConcurrencyKey(environment, TASK_QUEUE), runId)) ===
        1 && (await admin.sismember(keys.envCurrentConcurrencyKey(environment), runId)) === 1,
    markedDequeued:
      (await admin.sismember(keys.queueCurrentDequeuedKey(environment, TASK_QUEUE), runId)) === 1,
    inTaskQueue: (await admin.zscore(keys.queueKey(environment, TASK_QUEUE), runId)) !== null,
    inWorkerQueue: (await admin.lpos(keys.workerQueueKey("main"), messageKey)) !== null,
    messageAttempt: message?.attempt,
  };
}

export type QueueState = Awaited<ReturnType<typeof queueState>>;

/** QUEUED, holding its slot, on no queue: what a dequeue that fails after the pop leaves behind. */
export function isStranded(state: QueueState) {
  return (
    state.executionStatus === "QUEUED" &&
    state.holdsSlot &&
    !state.inTaskQueue &&
    !state.inWorkerQueue
  );
}

/** Polls until `condition` holds or the deadline passes; returns whether it held. */
export async function waitUntil(condition: () => Promise<boolean>, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await condition()) return true;
    await setTimeout(25);
  }
  return condition();
}

/** Dequeues until a run comes back or the deadline passes. */
export async function dequeueWithin(engine: RunEngine, timeoutMs: number, workerQueue = "main") {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const dequeued = await engine.dequeueFromWorkerQueue({
      consumerId: "test",
      workerQueue,
      blockingPopTimeoutSeconds: 1,
    });
    if (dequeued.length > 0) return dequeued;
  }
  return [];
}

/** Redis refuses writes (maxmemory reached, noeviction) but still serves pops and reads. */
export async function exhaustRedisMemory(admin: Redis) {
  await admin.config("SET", "maxmemory-policy", "noeviction");
  await admin.config("SET", "maxmemory", "1");
}

export async function restoreRedisMemory(admin: Redis) {
  await admin.config("SET", "maxmemory", "0");
}
