import { keyedWaitpointTest as containerTest } from "./utils/keyedWaitpointTest.js";
import { RedisSnapshotStore } from "@internal/run-store";
import type { PrismaClient } from "@trigger.dev/database";
import type { RedisOptions } from "@internal/redis";
import { generateRunOpsId, parseWaitpointId } from "@trigger.dev/core/v3/isomorphic";
import { describe, expect, vi } from "vitest";
import type { RunEngine } from "../index.js";
import { WaitpointStoreCoordinator } from "../waitpointCoordinator/storeCoordinator.js";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "./setup.js";
import {
  dequeueAndStart,
  makeEngine,
  triggerRun,
} from "./utils/storeRunWaitpointLifecycleFixtures.js";

vi.setConfig({ testTimeout: 60_000 });

// An idempotency key reserved in the store while the flag was on still names its waitpoint after the
// flag is off, so a retry gets the original waitpoint instead of a second Postgres one.
async function withEngine(
  prisma: PrismaClient,
  redisOptions: RedisOptions,
  body: (ctx: {
    engine: RunEngine;
    env: Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>;
    parentId: string;
    turnFlagOff: () => void;
    commands: () => number;
    failStore: () => void;
  }) => Promise<void>,
  opts: { enabled?: boolean; mayHaveMarkedRuns?: boolean } = {}
) {
  const snapshotStore = new RedisSnapshotStore({ redisOptions, completedTtlMs: 60_000 });
  let commands = 0;
  let storeDown = false;
  const store = new WaitpointStoreCoordinator({
    redisOptions,
    beforeCommand: async () => {
      commands++;
      if (storeDown) throw new Error("waitpoint store unavailable");
    },
  });
  let enabled = opts.enabled ?? true;
  const engine = makeEngine(prisma, redisOptions, {
    store,
    snapshotStore,
    isWaitpointStoreEnabled: () => enabled,
    mayHaveMarkedRuns: () => opts.mayHaveMarkedRuns ?? true,
  });
  try {
    const env = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
    await setupBackgroundWorker(engine, env, ["parent-task"]);
    const parent = await triggerRun(engine, env, prisma, {
      friendlyId: `run_${generateRunOpsId()}`,
      taskIdentifier: "parent-task",
    });
    await dequeueAndStart(engine, "flag_off_keys_parent");
    commands = 0;
    await body({
      engine,
      env,
      parentId: parent.id,
      turnFlagOff: () => (enabled = false),
      commands: () => commands,
      failStore: () => (storeDown = true),
    });
  } finally {
    await engine.quit();
    await store.quit();
    await snapshotStore.quit();
  }
}

function keyedToken(
  engine: RunEngine,
  env: Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>,
  idempotencyKey: string,
  idempotencyKeyExpiresAt?: Date
) {
  return engine.createManualWaitpoint({
    environmentId: env.id,
    projectId: env.project.id,
    organizationId: env.organization.id,
    idempotencyKey,
    idempotencyKeyExpiresAt,
    standaloneStoreEligible: true,
  });
}

function keyedWait(
  engine: RunEngine,
  env: Awaited<ReturnType<typeof setupAuthenticatedEnvironment>>,
  runId: string,
  idempotencyKey: string
) {
  return engine.createDateTimeWaitpoint({
    runId,
    projectId: env.project.id,
    environmentId: env.id,
    organizationId: env.organization.id,
    completedAfter: new Date(Date.now() + 30_000),
    idempotencyKey,
  });
}

describe("idempotency keys after the waitpoint store flag is turned off", () => {
  containerTest(
    "a keyed token and a keyed wait created with the flag on are returned as cached after it is off",
    async ({ prisma, redisOptions }) => {
      await withEngine(prisma, redisOptions, async (ctx) => {
        const { engine, env, parentId } = ctx;
        const tokenKey = `token-${generateRunOpsId()}`;
        const waitKey = `wait-${generateRunOpsId()}`;
        const token = await keyedToken(engine, env, tokenKey);
        const wait = await keyedWait(engine, env, parentId, waitKey);
        expect(parseWaitpointId(token.waitpoint.id).format).toBe("b32hexW");
        expect(parseWaitpointId(wait.waitpoint.id).format).toBe("b32hexW");

        ctx.turnFlagOff();

        // The webhook waiter lookup reads the key before it creates anything.
        const found = await engine.readExistingStoreDateTimeWaitpointByKey({
          environmentId: env.id,
          projectId: env.project.id,
          organizationId: env.organization.id,
          idempotencyKey: tokenKey,
        });
        expect(found?.id, "the key lookup missed the enabled-era token").toBe(token.waitpoint.id);

        const tokenAgain = await keyedToken(engine, env, tokenKey);
        const waitAgain = await keyedWait(engine, env, parentId, waitKey);
        expect(tokenAgain.waitpoint.id, "the token key made a second waitpoint").toBe(
          token.waitpoint.id
        );
        expect(tokenAgain.isCached).toBe(true);
        expect(waitAgain.waitpoint.id, "the wait key made a second waitpoint").toBe(
          wait.waitpoint.id
        );
        expect(waitAgain.isCached).toBe(true);
        expect(
          await prisma.waitpoint.count({
            where: { idempotencyKey: { in: [tokenKey, waitKey] } },
          }),
          "a Postgres waitpoint was created under an enabled-era key"
        ).toBe(0);
      });
    }
  );

  containerTest(
    "a run that re-creates an enabled-era keyed token after the flag is off resumes when the original is completed",
    async ({ prisma, redisOptions }) => {
      await withEngine(prisma, redisOptions, async (ctx) => {
        const { engine, env, parentId } = ctx;
        const key = `retry-${generateRunOpsId()}`;
        const original = await keyedToken(engine, env, key);

        ctx.turnFlagOff();

        const retried = await keyedToken(engine, env, key);
        await engine.blockRunWithWaitpoint({
          runId: parentId,
          waitpoints: retried.waitpoint.id,
          projectId: env.project.id,
          organizationId: env.organization.id,
        });
        await engine.completeWaitpoint({
          id: original.waitpoint.id,
          organizationId: env.organization.id,
          onlyIfPending: true,
          output: { value: '{"approved":true}', type: "application/json", isError: false },
        });

        await vi.waitFor(
          async () =>
            expect(
              (await engine.getRunExecutionData({ runId: parentId }))?.snapshot.executionStatus,
              "the run never resumed from the original token"
            ).toBe("EXECUTING"),
          { timeout: 10_000 }
        );
      });
    }
  );

  containerTest(
    "an expired enabled-era key creates a fresh Postgres waitpoint after the flag is off",
    async ({ prisma, redisOptions }) => {
      await withEngine(prisma, redisOptions, async (ctx) => {
        const { engine, env } = ctx;
        const key = `expired-${generateRunOpsId()}`;
        const original = await keyedToken(engine, env, key, new Date(Date.now() + 1_000));
        expect(parseWaitpointId(original.waitpoint.id).format).toBe("b32hexW");

        ctx.turnFlagOff();
        await new Promise((resolve) => setTimeout(resolve, 1_200));

        const fresh = await keyedToken(engine, env, key);
        expect(fresh.isCached).toBe(false);
        expect(fresh.waitpoint.id).not.toBe(original.waitpoint.id);
        expect(parseWaitpointId(fresh.waitpoint.id).format).not.toBe("b32hexW");
      });
    }
  );

  // Catches: a store outage after the flag is off rejecting a retry for a key Postgres already owns.
  containerTest(
    "a keyed token that lives in Postgres is reused after the flag is off while the store is down",
    async ({ prisma, redisOptions }) => {
      await withEngine(
        prisma,
        redisOptions,
        async (ctx) => {
          const { engine, env } = ctx;
          const key = `pg-${generateRunOpsId()}`;
          const first = await keyedToken(engine, env, key);
          expect(parseWaitpointId(first.waitpoint.id).format).not.toBe("b32hexW");

          ctx.failStore();

          const again = await keyedToken(engine, env, key);
          expect(again.waitpoint.id, "the retry did not reuse the Postgres token").toBe(
            first.waitpoint.id
          );
          expect(again.isCached).toBe(true);
        },
        { enabled: false, mayHaveMarkedRuns: true }
      );
    }
  );

  // Characterization: an org that never enabled the store makes no store calls for keyed creation.
  containerTest(
    "a keyed token in a never-enabled org makes no store calls",
    async ({ prisma, redisOptions }) => {
      await withEngine(
        prisma,
        redisOptions,
        async (ctx) => {
          const { engine, env } = ctx;
          const token = await keyedToken(engine, env, `never-${generateRunOpsId()}`);
          expect(parseWaitpointId(token.waitpoint.id).format).not.toBe("b32hexW");
          expect(ctx.commands(), "store commands for a never-enabled org").toBe(0);
        },
        { enabled: false, mayHaveMarkedRuns: false }
      );
    }
  );
});
