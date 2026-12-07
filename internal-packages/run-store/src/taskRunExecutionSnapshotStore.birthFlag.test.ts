// A redis-primary birth records itself in two places, written by the same pod in one unit: the
// TaskRun row's annotations (in the INSERT that creates the run) and the run's MemoryDB `seq` hash
// (`bf`). A mirrored birth records neither. Real Postgres + real Redis, no mocks.
import { describe, expect } from "vitest";
import { containerTest } from "@internal/testcontainers";
import { createRedisClient } from "@internal/redis";
import type { PrismaClient } from "@trigger.dev/database";
import { generateInternalId } from "@trigger.dev/core/v3/isomorphic";
import { PostgresRunStore } from "./PostgresRunStore.js";
import { RedisSnapshotStore } from "./redisSnapshotStore.js";
import { TaskRunExecutionSnapshotStore } from "./taskRunExecutionSnapshotStore.js";
import { hasRedisPrimaryBirth } from "./snapshotResidency.js";
import { residencyKey, snapshotKeys } from "./snapshotKeys.js";
import {
  buildCreateRunData,
  seedSnapshotEnvironment,
  type SnapshotFixtureEnv,
} from "./testFixtures/snapshotIdFixture.js";

const ROUTE = "logical:1";
const TRIGGER_ANNOTATIONS = {
  triggerSource: "api",
  triggerAction: "trigger",
  rootTriggerSource: "api",
};

function birthSnapshot(env: SnapshotFixtureEnv, id: string) {
  return {
    id,
    createdAt: new Date(),
    engine: "V2" as const,
    executionStatus: "RUN_CREATED" as const,
    description: "Run was created",
    runStatus: "PENDING" as const,
    environmentId: env.id,
    environmentType: env.type,
    projectId: env.projectId,
    organizationId: env.organizationId,
  };
}

function writer(
  prisma: PrismaClient,
  store: RedisSnapshotStore,
  redisPrimaryBirthReady: boolean
): TaskRunExecutionSnapshotStore {
  return new TaskRunExecutionSnapshotStore(
    new PostgresRunStore({ prisma, readOnlyPrisma: prisma }),
    {
      store,
      mode: "redis-only",
      resolveDial: () => "redis-only",
      logicalRunStoreRoute: ROUTE,
      redisPrimaryBirthReady: () => redisPrimaryBirthReady,
    }
  );
}

// Births a redis-primary run, optionally as a pod from before the flag would have, then finishes it.
async function finishRedisPrimaryRun(
  prisma: PrismaClient,
  store: RedisSnapshotStore,
  raw: ReturnType<typeof createRedisClient>,
  bornBeforeFlag: boolean
): Promise<string> {
  const env = await seedSnapshotEnvironment(prisma);
  const runId = generateInternalId();
  const birthId = generateInternalId();
  const w = writer(prisma, store, true);
  await w.createRun({
    data: buildCreateRunData(runId, env),
    snapshot: birthSnapshot(env, birthId),
  });
  if (bornBeforeFlag) await raw.hdel(snapshotKeys(runId).seq, "bf");
  await w.createExecutionSnapshot({
    id: generateInternalId(),
    createdAt: new Date(),
    run: { id: runId, status: "COMPLETED_SUCCESSFULLY", attemptNumber: 1 },
    snapshot: { executionStatus: "FINISHED", description: "Run finished" },
    previousSnapshotId: birthId,
    environmentId: env.id,
    environmentType: env.type,
    projectId: env.projectId,
    organizationId: env.organizationId,
  });
  expect(await raw.pttl(snapshotKeys(runId).cur)).toBeGreaterThan(0);
  return runId;
}

async function annotationsOf(prisma: PrismaClient, runId: string): Promise<unknown> {
  return (await prisma.taskRun.findUniqueOrThrow({ where: { id: runId } })).annotations;
}

describe("TaskRunExecutionSnapshotStore redis-primary birth flag", () => {
  containerTest(
    "a redis-primary createRun flags the TaskRun annotations and the seq hash",
    async ({ prisma, redisOptions }) => {
      const store = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
      const raw = createRedisClient(redisOptions);
      try {
        const env = await seedSnapshotEnvironment(prisma);
        const runId = generateInternalId();
        await writer(prisma, store, true).createRun({
          data: { ...buildCreateRunData(runId, env), annotations: TRIGGER_ANNOTATIONS },
          snapshot: birthSnapshot(env, generateInternalId()),
        });

        expect(await store.readBirthResidency(runId)).toBe("redis-primary");
        // The trigger's own annotations survive next to the flag.
        expect(await annotationsOf(prisma, runId)).toEqual({
          ...TRIGGER_ANNOTATIONS,
          redisPrimaryBirth: true,
        });
        expect(await raw.hget(snapshotKeys(runId).seq, "bf")).toBe("1");
      } finally {
        await raw.quit();
        await store.quit();
      }
    }
  );

  containerTest(
    "a mirrored createRun flags neither the TaskRun nor the seq hash",
    async ({ prisma, redisOptions }) => {
      const store = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
      const raw = createRedisClient(redisOptions);
      try {
        const env = await seedSnapshotEnvironment(prisma);
        const runId = generateInternalId();
        // Not ready: the redis-only dial degrades the birth to mirrored.
        await writer(prisma, store, false).createRun({
          data: { ...buildCreateRunData(runId, env), annotations: TRIGGER_ANNOTATIONS },
          snapshot: birthSnapshot(env, generateInternalId()),
        });

        expect(await store.readBirthResidency(runId)).toBe("mirrored");
        expect(await annotationsOf(prisma, runId)).toEqual(TRIGGER_ANNOTATIONS);
        expect(await raw.hget(snapshotKeys(runId).seq, "bf")).toBeNull();
      } finally {
        await raw.quit();
        await store.quit();
      }
    }
  );

  containerTest(
    "a flagged redis-primary run's marker takes the terminal TTL with its state",
    async ({ prisma, redisOptions }) => {
      const store = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
      const raw = createRedisClient(redisOptions);
      try {
        const runId = await finishRedisPrimaryRun(prisma, store, raw, false);
        expect(await raw.pttl(residencyKey(runId))).toBeGreaterThan(0);
        expect(await raw.pttl(residencyKey(runId))).toBeLessThanOrEqual(60_000);
      } finally {
        await raw.quit();
        await store.quit();
      }
    }
  );

  containerTest(
    "a redis-primary run born before the flag keeps a permanent marker",
    async ({ prisma, redisOptions }) => {
      const store = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
      const raw = createRedisClient(redisOptions);
      try {
        const runId = await finishRedisPrimaryRun(prisma, store, raw, true);
        // Its run row cannot be told apart from a run that never had a snapshot, so the marker stays.
        expect(await raw.pttl(residencyKey(runId))).toBe(-1);
      } finally {
        await raw.quit();
        await store.quit();
      }
    }
  );

  containerTest(
    "a redis-primary createCancelledRun flags the TaskRun annotations and the seq hash",
    async ({ prisma, redisOptions }) => {
      const store = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
      const raw = createRedisClient(redisOptions);
      try {
        const env = await seedSnapshotEnvironment(prisma);
        const runId = generateInternalId();
        const cancelledAt = new Date();
        await writer(prisma, store, true).createCancelledRun({
          data: {
            ...buildCreateRunData(runId, env),
            status: "CANCELED",
            error: { type: "STRING_ERROR", raw: "cancelled before materialisation" },
            completedAt: cancelledAt,
            updatedAt: cancelledAt,
            attemptNumber: 0,
          },
          snapshot: {
            ...birthSnapshot(env, generateInternalId()),
            executionStatus: "FINISHED",
            description: "Run cancelled before materialisation",
            runStatus: "CANCELED",
          },
        });

        expect(await store.readBirthResidency(runId)).toBe("redis-primary");
        expect(hasRedisPrimaryBirth(await annotationsOf(prisma, runId))).toBe(true);
        expect(await raw.hget(snapshotKeys(runId).seq, "bf")).toBe("1");
      } finally {
        await raw.quit();
        await store.quit();
      }
    }
  );
});
