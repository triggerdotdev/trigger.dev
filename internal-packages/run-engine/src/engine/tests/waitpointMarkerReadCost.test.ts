// Run-marker reads per engine operation once the waitpoint store is wired. Every query the engine's
// PrismaClient runs is seen through Prisma's query events; a marker read selects only the run's
// annotations. Real Postgres + Redis, no mocks.
import { containerTestWithIsolatedRedis as containerTest } from "@internal/testcontainers";
import { RedisSnapshotStore } from "@internal/run-store";
import { generateRunOpsId } from "@trigger.dev/core/v3/isomorphic";
import { describe, expect, vi } from "vitest";
import { WaitpointStoreCoordinator } from "../waitpointCoordinator/storeCoordinator.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";
import { queryCounter } from "./utils/organizationFlagLookups.js";
import {
  dequeueAndStart,
  makeEngine,
  triggerRun,
} from "./utils/storeRunWaitpointLifecycleFixtures.js";

vi.setConfig({ testTimeout: 60_000 });

const isMarkerRead = (query: string) =>
  query.startsWith('SELECT "public"."TaskRun"."id", "public"."TaskRun"."annotations" FROM');

async function withEngine(
  uri: string,
  redisOptions: Parameters<typeof makeEngine>[1],
  opts: { flagOn: boolean; everEnabled?: boolean },
  body: (ctx: {
    engine: ReturnType<typeof makeEngine>;
    env: Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>;
    prisma: ReturnType<typeof queryCounter>["client"];
    measure: ReturnType<typeof queryCounter>["measure"];
  }) => Promise<void>
) {
  const counter = queryCounter(uri, isMarkerRead);
  const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
  const store = new WaitpointStoreCoordinator({ redisOptions });
  const engine = makeEngine(counter.client, redisOptions, {
    store,
    snapshotStore,
    isWaitpointStoreEnabled: () => opts.flagOn,
    ...(opts.everEnabled !== undefined && { mayHaveMarkedRuns: () => opts.everEnabled! }),
  });
  try {
    const env = await setupAuthenticatedEnvironment(counter.client, "PRODUCTION");
    await setupBackgroundWorker(engine, env, ["parent-task"], undefined, {
      maxAttempts: 1,
    });
    await body({ engine, env, prisma: counter.client, measure: counter.measure });
  } finally {
    await engine.quit();
    await store.quit();
    await snapshotStore.quit();
    await counter.client.$disconnect();
  }
}

async function startedRun(
  engine: ReturnType<typeof makeEngine>,
  env: Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>,
  prisma: ReturnType<typeof queryCounter>["client"],
  consumerId: string
) {
  const run = await triggerRun(engine, env, prisma, {
    friendlyId: `run_${generateRunOpsId()}`,
    taskIdentifier: "parent-task",
  });
  const attempt = await dequeueAndStart(engine, consumerId);
  return { run, attempt };
}

describe("Run-marker reads with the waitpoint store wired", () => {
  containerTest(
    "a wait cycle in an org that was never enabled reads no run marker",
    async ({ postgresContainer, redisOptions }) => {
      await withEngine(
        postgresContainer.getConnectionUri(),
        redisOptions,
        { flagOn: false, everEnabled: false },
        async ({ engine, env, prisma, measure }) => {
          const { run } = await startedRun(engine, env, prisma, "never_enabled");
          const { lookups } = await measure(async () => {
            const { waitpoint } = await engine.createManualWaitpoint({
              environmentId: env.id,
              projectId: env.project.id,
              organizationId: env.organization.id,
            });
            await engine.blockRunWithWaitpoint({
              runId: run.id,
              waitpoints: waitpoint.id,
              projectId: env.project.id,
              organizationId: env.organization.id,
            });
            await engine.completeWaitpoint({
              id: waitpoint.id,
              organizationId: env.organization.id,
            });
            await vi.waitFor(
              async () => {
                const data = await engine.getRunExecutionData({ runId: run.id });
                expect(data?.snapshot.executionStatus, "run never resumed").toBe("EXECUTING");
              },
              { timeout: 10_000 }
            );
          });
          expect(lookups).toBe(0);
        }
      );
    }
  );

  // Characterization: one primary marker read decides legacy cleanup. Taking the flag alone, as before
  // this read existed, sends the same run down the store path, which reads the marker there instead.
  containerTest.for(["fail", "cancel"] as const)(
    "an enrolled org's %s of an unmarked run reads its marker once",
    async (outcome, { postgresContainer, redisOptions }) => {
      await withEngine(
        postgresContainer.getConnectionUri(),
        redisOptions,
        { flagOn: true },
        async ({ engine, env, prisma, measure }) => {
          const { run, attempt } = await startedRun(engine, env, prisma, `enrolled_${outcome}`);
          const { lookups } = await measure(async () => {
            if (outcome === "fail") {
              await engine.completeRunAttempt({
                runId: run.id,
                snapshotId: attempt.snapshot.id,
                completion: {
                  id: run.id,
                  ok: false,
                  error: { type: "BUILT_IN_ERROR", name: "Error", message: "x", stackTrace: "" },
                },
              });
            } else {
              await engine.cancelRun({ runId: run.id, organizationId: env.organization.id });
            }
          });
          expect(lookups).toBe(1);
        }
      );
    }
  );
});
