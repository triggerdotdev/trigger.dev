import { createRedisClusterClient, type Cluster } from "@internal/redis";
import {
  ActiveRunStore,
  MEMORYDB_SHARD_KEY,
  PostgresRunStore,
  RoutingRunStore,
  type CreateRunData,
} from "@internal/run-store";
import { startLocalRedisCluster } from "@internal/testcontainers";
import { generateRunOpsIdV2 } from "@trigger.dev/core/v3/isomorphic";
import type { PrismaClient } from "@trigger.dev/database";
import { createRunResidencyGate } from "~/v3/utils/runResidencyGate.server";

/**
 * The active run store on a local Redis Cluster, and a routing store with it registered under the
 * MemoryDB key, as the webapp's run store registers it in split mode: both run-ops legs on one
 * Postgres, and the webapp's own residency gate. The gate's environment look-ups are recorded in
 * `lookups` and answer "not found"; a caller whose context carries the organisation's flags makes
 * none.
 */
export async function startMemoryDbLeg(prisma: PrismaClient) {
  const cluster = await startLocalRedisCluster();
  const client: Cluster = createRedisClusterClient({ nodes: cluster.nodes });
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await client.set("{probe}ready", "1");
      break;
    } catch (error) {
      if (Date.now() > deadline) {
        client.disconnect();
        await cluster.stop();
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  const lookups: string[] = [];
  const store = new RoutingRunStore({
    new: new PostgresRunStore({ prisma, readOnlyPrisma: prisma, schemaVariant: "legacy" }),
    legacy: new PostgresRunStore({ prisma, readOnlyPrisma: prisma, schemaVariant: "legacy" }),
    shards: [{ key: MEMORYDB_SHARD_KEY, store: new ActiveRunStore({ client }) }],
    memoryDbGate: createRunResidencyGate({
      readGlobalFlags: () => ({}),
      resolveAuthenticatedEnv: async (environmentId) => {
        lookups.push(environmentId);
        return null;
      },
    }),
  });

  /** Creates a root run held only in the active run store, in the given environment. */
  async function createMemoryDbRun(
    environment: { id: string; projectId: string; organizationId: string },
    data: Partial<CreateRunData> = {}
  ) {
    const id = generateRunOpsIdV2(MEMORYDB_SHARD_KEY);
    const friendlyId = `run_${id}`;
    await store.createRun({
      data: {
        id,
        engine: "V2",
        status: "PENDING",
        friendlyId,
        runtimeEnvironmentId: environment.id,
        environmentType: "PRODUCTION",
        organizationId: environment.organizationId,
        projectId: environment.projectId,
        taskIdentifier: "my-task",
        payload: "{}",
        payloadType: "application/json",
        traceContext: {},
        traceId: `trace_${id}`,
        spanId: `span_${id}`,
        queue: "task/my-task",
        isTest: false,
        createdAt: new Date(),
        ...data,
      },
      snapshot: {
        engine: "V2",
        executionStatus: "RUN_CREATED",
        description: "Run was created",
        runStatus: "PENDING",
        environmentId: environment.id,
        environmentType: "PRODUCTION",
        projectId: environment.projectId,
        organizationId: environment.organizationId,
      },
    });
    return { id, friendlyId };
  }

  async function stop() {
    await client.quit().catch(() => client.disconnect());
    await cluster.stop();
  }

  return { store, lookups, createMemoryDbRun, stop };
}
