import { createRedisClusterClient, type Cluster } from "@internal/redis";
import {
  ActiveRunStore,
  MEMORYDB_SHARD_KEY,
  PostgresRunStore,
  RoutingRunStore,
} from "@internal/run-store";
import {
  hasLocalRedisServer,
  postgresTest,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { Logger } from "@trigger.dev/core/logger";
import { PrismaClient } from "@trigger.dev/database";
import { afterAll, beforeAll, describe, expect } from "vitest";
import {
  buildActiveRunCreateInput,
  generation3RunId,
} from "../../../../run-store/src/testFixtures/activeRunFixtures.js";
import { LegacyPostgresWaitpointCoordinator } from "./legacyPostgresCoordinator.js";
import { parent } from "../tests/utils/waitpointRouting.js";

describe("LegacyPostgresWaitpointCoordinator completion query cost", () => {
  postgresTest(
    "returns blocked runs without issuing a TaskRun hydration query",
    async ({ prisma, postgresContainer }) => {
      const client = new PrismaClient({
        datasources: { db: { url: postgresContainer.getConnectionUri() } },
        log: [{ emit: "event", level: "query" }],
      });
      const queries: string[] = [];
      // Prisma's native query log observes real SQL; no coordinator or store method is replaced.
      client.$on("query", ({ query }) => queries.push(query));
      const runStore = new PostgresRunStore({ prisma: client, readOnlyPrisma: client });
      const coordinator = new LegacyPostgresWaitpointCoordinator({
        runStore: () => runStore,
        prisma: client,
        logger: new Logger("legacyCompleteHydration.test", "error"),
      });
      try {
        const args = await parent(prisma);
        const waitpoint = await coordinator.createDateTimeWaitpoint({
          ...args,
          completedAfter: new Date(),
        });
        await coordinator.registerBlocks({
          ...args,
          client,
          waitpointIds: [waitpoint.waitpoint.id],
        });
        queries.length = 0;
        const completed = await coordinator.complete({ waitpointId: waitpoint.waitpoint.id });
        expect(completed.blockedRuns).toEqual([
          { taskRunId: args.runId, spanIdToComplete: null, createdAt: expect.any(Date) },
        ]);
        expect(queries.some((query) => query.includes('"TaskRunWaitpoint"'))).toBe(true);
        expect(queries.filter((query) => query.includes('"TaskRun"'))).toEqual([]);
      } finally {
        await client.$disconnect();
      }
    }
  );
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

describe.skipIf(!hasLocalRedisServer())("a MemoryDB run blocked on Postgres waitpoints", () => {
  let cluster: LocalRedisCluster;
  let redis: Cluster;

  beforeAll(async () => {
    ({ cluster, client: redis } = await startActiveRunCluster());
  });

  afterAll(async () => {
    await redis?.quit();
    await cluster?.stop();
  });

  // Catches: completion's look-up that misses a MemoryDB run blocked on a token made before
  // enrolment or on a Postgres run's waitpoint, or an edge of such a run written to Postgres.
  postgresTest(
    "completion finds it and its edges stay out of Postgres",
    async ({ prisma, postgresContainer }) => {
      const client = new PrismaClient({
        datasources: { db: { url: postgresContainer.getConnectionUri() } },
        log: [{ emit: "event", level: "query" }],
      });
      const queries: string[] = [];
      client.$on("query", ({ query }) => queries.push(query));
      const memoryDb = new ActiveRunStore({ client: redis });
      const runStore = new RoutingRunStore({
        new: new PostgresRunStore({ prisma: client, readOnlyPrisma: client }),
        legacy: new PostgresRunStore({ prisma: client, readOnlyPrisma: client }),
        shards: [{ key: MEMORYDB_SHARD_KEY, store: memoryDb }],
        memoryDbGate: {
          bornHere: () => false,
          organizationOpens: async () => true,
          archiveFlagsOn: async () => false,
        },
      });
      const coordinator = new LegacyPostgresWaitpointCoordinator({
        runStore: () => runStore,
        prisma: client,
        logger: new Logger("legacyCompleteHydration.test", "error"),
      });
      try {
        const postgresRun = await parent(prisma);
        const { projectId, environmentId } = postgresRun;
        const runId = generation3RunId();
        await memoryDb.createRun(buildActiveRunCreateInput(runId));
        const token = (await coordinator.createManualWaitpoint({ projectId, environmentId }))
          .waitpoint;
        const runWaitpoint = await coordinator.createAssociatedWaitpoint({
          runId: postgresRun.runId,
          data: coordinator.mintAssociatedWaitpointData({
            projectId,
            environmentId,
            anchorRunId: postgresRun.runId,
          }),
        });
        const block = (waitpointIds: string[], spanIdToComplete: string) =>
          coordinator.registerBlocks({ runId, projectId, waitpointIds, spanIdToComplete, client });
        const states = async () =>
          (await coordinator.readRunBlockState(runId))
            .map((edge) => [edge.waitpoint?.id, edge.waitpoint?.status])
            .sort();

        expect(await block([token.id], "span-token")).toEqual({ pendingCount: 1 });
        // Both ids: registerBlocks counts the ids it is given, and the token's edge stays as it was.
        expect(await block([token.id, runWaitpoint.id], "span-run")).toEqual({ pendingCount: 2 });
        expect(await states()).toEqual(
          [
            [token.id, "PENDING"],
            [runWaitpoint.id, "PENDING"],
          ].sort()
        );

        const tokenCompletion = await coordinator.complete({ waitpointId: token.id });
        expect(tokenCompletion.blockedRuns).toEqual([
          expect.objectContaining({
            taskRunId: runId,
            spanIdToComplete: "span-token",
            createdAt: expect.any(Date),
          }),
        ]);
        expect(await states()).toEqual(
          [
            [token.id, "COMPLETED"],
            [runWaitpoint.id, "PENDING"],
          ].sort()
        );
        const tokenEdge = (await coordinator.readRunBlockState(runId)).find(
          (edge) => edge.waitpoint?.id === token.id
        );
        expect(await coordinator.clearRunBlockState({ runId, edgeIds: [tokenEdge!.id] })).toEqual({
          count: 1,
        });

        const runCompletion = await coordinator.complete({ waitpointId: runWaitpoint.id });
        expect(runCompletion.blockedRuns).toEqual([
          expect.objectContaining({ taskRunId: runId, spanIdToComplete: "span-run" }),
        ]);
        expect(await coordinator.clearRunBlockState({ runId })).toEqual({ count: 1 });
        expect(await coordinator.readRunBlockState(runId)).toEqual([]);

        // The log is live: completion's Postgres legs read the edge table.
        expect(queries.some((query) => query.includes('"TaskRunWaitpoint"'))).toBe(true);
        expect(
          queries.filter((query) =>
            /(INSERT INTO|DELETE FROM)\s+("public"\.)?"(TaskRunWaitpoint|_WaitpointRunConnections)"/.test(
              query
            )
          )
        ).toEqual([]);
        expect(await prisma.taskRunWaitpoint.count({ where: { taskRunId: runId } })).toBe(0);
        const connections = await prisma.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM "_WaitpointRunConnections" WHERE "A" = ${runId}`;
        expect(connections[0].n).toBe(0);
      } finally {
        await client.$disconnect();
      }
    }
  );
});
