// `resolveShard` is pure id-shape, so any 24-char base32hex core plus `[a-z0-9]` plus "2" parses as
// a gen-2 id naming a shard — including a shard no topology configures. The run routes already
// answer 404 for that, but the waitpoint-token routes wrap their body in a catch that turns every
// non-Response error into a 500, so a caller could induce a 5xx (and trip a canary) at will.
//
// Both routes are driven for real: the routing store is a REAL RoutingRunStore (it is the thing that
// throws UnknownShardKey, from its own id-shape routing — the sub-stores are never reached), and the
// route code under test is the exported action / the handler the api-builder captured.
import { describe, expect, vi } from "vitest";
import type * as SessionStreamWaitpointCache from "~/services/sessionStreamWaitpointCache.server";

const H = vi.hoisted(() => ({
  handlers: [] as Array<{ config: any; handler: any }>,
  store: undefined as any,
  // Set only by the completion-guard case: whether the in-memory run store is registered, and the
  // real engine it drives (otherwise the engine is test/setup.ts's no-op).
  memoryDbRegistered: false,
  engine: undefined as any,
  // The waitpoint ids a session channel append drains, set by the session-append case.
  drained: [] as string[],
}));

// As test/setup.ts's no-op engine, unless the completion-guard case sets `H.engine`.
vi.mock("~/v3/runEngine.server", () => {
  const noop = (): any =>
    new Proxy(() => Promise.resolve(undefined), {
      get: (_target, prop) => (prop === "then" ? undefined : noop()),
      apply: () => Promise.resolve(undefined),
    });
  const fallback = noop();
  return {
    engine: new Proxy(
      {},
      { get: (_target, prop) => (H.engine ? H.engine[prop] : (fallback as any)[prop]) }
    ),
  };
});

vi.mock("~/v3/runStore.server", () => ({
  memoryDbStoreRegistered: () => H.memoryDbRegistered,
  runStore: new Proxy(
    {},
    {
      get(_t, prop) {
        const store = H.store;
        if (!store) throw new Error("test bug: H.store not initialised before handler ran");
        const value = store[prop];
        return typeof value === "function" ? value.bind(store) : value;
      },
    }
  ),
}));

vi.mock("~/services/sessionStreamWaitpointCache.server", async (importOriginal) => ({
  ...(await importOriginal<typeof SessionStreamWaitpointCache>()),
  drainSessionStreamWaitpoints: async () => ({
    ids: H.drained.splice(0),
    recordFormatIds: new Set<string>(),
  }),
}));

vi.mock("~/services/routeBuilders/apiBuilder.server", () => ({
  anyResource: (x: unknown) => x,
  createActionApiRoute: (config: any, handler: any) => {
    H.handlers.push({ config, handler });
    return { action: vi.fn(), loader: vi.fn() };
  },
  createActionWorkerApiRoute: (config: any, handler: any) => {
    H.handlers.push({ config, handler });
    return vi.fn();
  },
}));

import { RunEngine } from "@internal/run-engine";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "@internal/run-engine/tests";
import { PostgresRunStore, RoutingRunStore, type RunStore } from "@internal/run-store";
import { containerTest } from "@internal/testcontainers";
import { trace } from "@opentelemetry/api";
import { generateRunOpsIdV2, RunId, WaitpointId } from "@trigger.dev/core/v3/isomorphic";
import { setTimeout as sleep } from "node:timers/promises";
import { action as callbackAction } from "~/routes/api.v1.waitpoints.tokens.$waitpointFriendlyId.callback.$hash";
import { generateHttpCallbackUrl } from "~/services/httpCallback.server";
import { completeSessionStreamWaitpoints } from "~/services/realtime/sessionChannelAppend.server";
import { controlPlaneResolver } from "~/v3/runOpsMigration/controlPlaneResolver.server";

// 24-char base32hex core + shard char "z" + version "2": a well-formed gen-2 id whose shard the
// router below has no store for.
const UNCONFIGURED_SHARD_WAITPOINT_ID = "waitpoint_" + "c".repeat(24) + "z2";

// Only "new" and "legacy" are configured, so a gen-2 id lands on UnknownShardKey inside the router.
// The sub-stores are unreachable placeholders: the throw happens before any of them is consulted.
function routerWithNoShards() {
  const unreachable = new Proxy(
    {},
    {
      get() {
        throw new Error("no sub-store should be reached for an unconfigured shard key");
      },
    }
  ) as RunStore;
  return new RoutingRunStore({ new: unreachable, legacy: unreachable });
}

async function completeHandler() {
  await import("~/routes/api.v1.waitpoints.tokens.$waitpointFriendlyId.complete");
  const entry = H.handlers.find((h) => Boolean(h.config?.params?.shape?.waitpointFriendlyId));
  if (!entry) throw new Error("complete-route handler was not captured");
  return entry.handler as (args: any) => Promise<Response>;
}

describe("waitpoint-token routes with an id naming an unconfigured shard", () => {
  it("answers 404, not 500, on the token completion route", async () => {
    H.store = routerWithNoShards();
    const handler = await completeHandler();

    const thrown = await handler({
      authentication: { environment: { id: "env_1", organization: { id: "org_1" } } },
      body: { data: { ok: true } },
      params: { waitpointFriendlyId: WaitpointId.toFriendlyId(UNCONFIGURED_SHARD_WAITPOINT_ID) },
    }).then(
      (response) => response,
      (error) => error
    );

    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(404);
    // Not retryable: no number of retries makes a topology grow a store.
    expect((thrown as Response).headers.get("x-should-retry")).toBe("false");
  });

  it("answers 404, not 500, on the HTTP-callback route", async () => {
    H.store = routerWithNoShards();

    const payload = JSON.stringify({ ok: true });
    const response = await callbackAction({
      request: new Request("http://localhost/callback", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(payload.length) },
        body: payload,
      }),
      params: {
        waitpointFriendlyId: WaitpointId.toFriendlyId(UNCONFIGURED_SHARD_WAITPOINT_ID),
        hash: "whatever",
      },
      context: {},
    } as any);

    expect(response.status).toBe(404);
    expect(response.headers.get("x-should-retry")).toBe("false");
  });

  // Catches: the snapshot-release route answering a run on shard m or z with anything but a final 409.
  it("answers 409, not retryable, on the worker snapshot-release route", async () => {
    H.store = routerWithNoShards();
    await import("~/routes/engine.v1.worker-actions.runs.$runFriendlyId.snapshots.$snapshotFriendlyId.release");
    const entry = H.handlers.find((h) => Boolean(h.config?.params?.shape?.snapshotFriendlyId));
    if (!entry) throw new Error("snapshot-release handler was not captured");

    for (const shard of ["m", "z"]) {
      // The release reads the run through the routing store, as the engine's release does.
      const authenticatedWorker = {
        releaseRun: async ({ runFriendlyId }: { runFriendlyId: string }) =>
          H.store.findRun({ id: RunId.fromFriendlyId(runFriendlyId) }),
      };
      const thrown = await entry
        .handler({
          authenticatedWorker,
          params: {
            runFriendlyId: `run_${generateRunOpsIdV2(shard)}`,
            snapshotFriendlyId: "snapshot_1",
          },
          body: { reason: "test" },
          runnerId: "runner_1",
          environmentId: "env_1",
        })
        .then(
          (response: Response) => response,
          (error: unknown) => error
        );

      expect(thrown).toBeInstanceOf(Response);
      expect((thrown as Response).status).toBe(409);
      expect((thrown as Response).headers.get("x-should-retry")).toBe("false");
      expect(await (thrown as Response).json()).toEqual({ error: "Run not found" });
    }
  });
});

type GuardFixture = Awaited<ReturnType<typeof guardFixture>>;

// A real engine over Postgres, an environment with a worker, and runs that each wait on their own
// Postgres-held token. `completeWaitpoint` is observed; every call goes through to the engine.
async function guardFixture(
  prisma: Parameters<typeof setupAuthenticatedEnvironment>[0],
  redisOptions: any
) {
  const store = new PostgresRunStore({ prisma, readOnlyPrisma: prisma });
  const engine = new RunEngine({
    prisma,
    store,
    completionGuardDelayMs: 1_000,
    worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, pollIntervalMs: 100 },
    queue: { redis: redisOptions },
    runLock: { redis: redisOptions },
    machines: {
      defaultMachine: "small-1x",
      machines: {
        "small-1x": { name: "small-1x", cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
      },
      baseCostInCents: 0.0001,
    },
    tracer: trace.getTracer("token-completion-guard"),
  });
  H.store = store;
  H.engine = engine;
  const completions = vi.spyOn(engine, "completeWaitpoint");
  const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
  await setupBackgroundWorker(engine, environment, "guarded-task");
  const waitingRun = async (n: number) => {
    const run = await engine.trigger(
      {
        number: n,
        friendlyId: `run_guarded${n}`,
        environment,
        taskIdentifier: "guarded-task",
        payload: "{}",
        payloadType: "application/json",
        context: {},
        traceContext: {},
        traceId: `t-guarded${n}`,
        spanId: `s-guarded${n}`,
        workerQueue: "main",
        queue: "task/guarded-task",
        isTest: false,
        tags: [],
      },
      prisma
    );
    let dequeued: Awaited<ReturnType<typeof engine.dequeueFromWorkerQueue>> = [];
    for (let i = 0; i < 50 && dequeued.length === 0; i++) {
      await sleep(100);
      dequeued = await engine.dequeueFromWorkerQueue({
        consumerId: `consumer-${n}`,
        workerQueue: "main",
      });
    }
    await engine.startRunAttempt({
      runId: dequeued[0]!.run.id,
      snapshotId: dequeued[0]!.snapshot.id,
    });
    const { waitpoint } = await engine.createManualWaitpoint({
      environmentId: environment.id,
      projectId: environment.projectId,
    });
    await engine.blockRunWithWaitpoint({
      runId: run.id,
      waitpoints: waitpoint.id,
      projectId: environment.projectId,
      organizationId: environment.organizationId,
    });
    return { runId: run.id, waitpointId: waitpoint.id };
  };
  const status = async ({ runId, waitpointId }: { runId: string; waitpointId: string }) => ({
    waitpoint: (await prisma.waitpoint.findFirstOrThrow({ where: { id: waitpointId } })).status,
    run: (await engine.getRunExecutionData({ runId }))?.snapshot.executionStatus,
  });
  // The environment as an organisation with these flags sees it.
  const withFlags = (featureFlags: unknown) => ({
    ...environment,
    organization: { ...environment.organization, featureFlags },
  });
  const quit = async () => {
    completions.mockRestore();
    H.engine = undefined;
    H.store = undefined;
    H.memoryDbRegistered = false;
    await engine.quit();
  };
  return { store, engine, completions, environment, waitingRun, status, withFlags, quit };
}

const ENROLLED = { activeRunStoreEnabled: true, runResidencyEnabled: true };
const PLAIN = { runOpsMintKind: "runOpsId" };

/**
 * Fails the read of a token's waiters (the id-less read that asks the in-memory run store for an
 * enrolled organisation) while `failing.on`, as that store does when it cannot answer. The token's
 * own update still commits first.
 */
function failWaiterReads(store: GuardFixture["store"]) {
  const failing = { on: false };
  const read = store.findManyTaskRunWaitpoints.bind(store);
  vi.spyOn(store, "findManyTaskRunWaitpoints").mockImplementation((async (
    args: any,
    client: any
  ) => {
    if (failing.on && args?.where?.waitpointId !== undefined && !args?.where?.taskRunId)
      throw new Error("Snapshot cluster connection timed out");
    return read(args, client);
  }) as any);
  return failing;
}

async function untilRunning(fixture: GuardFixture, waiter: { runId: string; waitpointId: string }) {
  for (let i = 0; i < 60; i++) {
    if ((await fixture.status(waiter)).run === "EXECUTING") break;
    await sleep(250);
  }
  return fixture.status(waiter);
}

const RESUMED = { waitpoint: "COMPLETED", run: "EXECUTING" };
// The base's outcome when the waiter read fails after the commit: completed, waiter not resumed.
const STRANDED = { waitpoint: "COMPLETED", run: "EXECUTING_WITH_WAITPOINTS" };

describe("token completion when the in-memory run store may hold a waiter", () => {
  // Catches: an enrolled organisation's token completion that does not arm the durable completion
  // guard, so when the completion fails after the request the worker never completes the token and
  // never resumes its waiter; or a guard armed for any other organisation or process.
  containerTest(
    "only an organisation whose reads ask that store gets a guard that completes and resumes",
    async ({ prisma, redisOptions }) => {
      const fixture = await guardFixture(prisma, redisOptions);
      const { completions, waitingRun, status } = fixture;
      try {
        const enrolled = ENROLLED;
        const cases = [
          { name: "enrolled", featureFlags: enrolled, registered: true },
          { name: "plain", featureFlags: PLAIN, registered: true },
          {
            name: "flag off",
            featureFlags: { ...enrolled, activeRunStoreEnabled: false },
            registered: true,
          },
          { name: "no store registered", featureFlags: enrolled, registered: false },
        ];
        const waiters = [];
        for (const [i, _case] of cases.entries()) waiters.push(await waitingRun(i + 1));

        // Postgres refuses the token's completion, so every inline completion fails.
        await prisma.$executeRawUnsafe(`
          CREATE FUNCTION refuse_completion() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'completion refused'; END $$`);
        await prisma.$executeRawUnsafe(`
          CREATE TRIGGER refuse_completion BEFORE UPDATE ON "Waitpoint" FOR EACH ROW
          WHEN (NEW.status = 'COMPLETED') EXECUTE FUNCTION refuse_completion()`);
        const handler = await completeHandler();
        const answers = [];
        for (const [i, { featureFlags, registered }] of cases.entries()) {
          H.memoryDbRegistered = registered;
          answers.push(
            await handler({
              authentication: { environment: fixture.withFlags(featureFlags) },
              body: { data: { ok: true } },
              params: { waitpointFriendlyId: WaitpointId.toFriendlyId(waiters[i]!.waitpointId) },
            }).then(
              (response) => response,
              (error) => error
            )
          );
        }
        await prisma.$executeRawUnsafe(`DROP TRIGGER refuse_completion ON "Waitpoint"`);

        // The answer to the request is unchanged: a failed completion answers 500.
        expect(answers.map((answer) => (answer as Response).status)).toEqual([500, 500, 500, 500]);
        expect(completions.mock.calls.map(([input]) => input.armGuard)).toEqual([
          true,
          undefined,
          undefined,
          undefined,
        ]);
        // Every other organisation's engine input is as it was: no key added.
        for (const [input] of completions.mock.calls.slice(1))
          expect(Object.keys(input).sort()).toEqual(["id", "organizationId", "output"]);

        // The worker's guard completes the enrolled organisation's token and resumes its waiter.
        expect(await untilRunning(fixture, waiters[0]!)).toEqual(RESUMED);
        // Past the guard's delay, no other token is completed and no other waiter resumed.
        for (const waiter of waiters.slice(1))
          expect(await status(waiter)).toEqual({
            waitpoint: "PENDING",
            run: "EXECUTING_WITH_WAITPOINTS",
          });
      } finally {
        await fixture.quit();
      }
    },
    60_000
  );

  // Catches: the HTTP callback completing an enrolled organisation's token without the guard. The
  // token commits, the read of its waiters fails, the sender's retry is answered 200 on COMPLETED,
  // and the waiter never resumes.
  containerTest(
    "the HTTP callback route arms the guard, which resumes a waiter whose read failed after the commit",
    async ({ prisma, redisOptions }) => {
      const fixture = await guardFixture(prisma, redisOptions);
      const { completions, waitingRun, status } = fixture;
      const resolveEnvironment = vi.spyOn(controlPlaneResolver, "resolveAuthenticatedEnv");
      try {
        H.memoryDbRegistered = true;
        const failing = failWaiterReads(fixture.store);
        const cases = [ENROLLED, PLAIN];
        const waiters = [];
        for (const [i] of cases.entries()) waiters.push(await waitingRun(i + 1));

        const answers = [];
        for (const [i, featureFlags] of cases.entries()) {
          resolveEnvironment.mockResolvedValue(fixture.withFlags(featureFlags) as any);
          const { waitpointId } = waiters[i]!;
          const hash = generateHttpCallbackUrl(waitpointId, fixture.environment.apiKey)
            .split("/")
            .pop()!;
          const payload = JSON.stringify({ ok: true });
          failing.on = true;
          answers.push(
            await callbackAction({
              request: new Request("http://localhost/callback", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "content-length": String(payload.length),
                },
                body: payload,
              }),
              params: { waitpointFriendlyId: WaitpointId.toFriendlyId(waitpointId), hash },
              context: {},
            } as any).then(
              (response) => response,
              (error) => error
            )
          );
          failing.on = false;
        }

        // Each answer is the base's: the failure after the commit is a 500.
        expect(answers.map((answer) => (answer as Response).status)).toEqual([500, 500]);
        // Both tokens committed before their waiters' read failed.
        for (const waiter of waiters) expect((await status(waiter)).waitpoint).toBe("COMPLETED");
        expect(completions.mock.calls.map(([input]) => input.armGuard)).toEqual([true, undefined]);
        // A plain organisation's engine input is the base's: no key added.
        expect(Object.keys(completions.mock.calls[1]![0]).sort()).toEqual([
          "id",
          "organizationId",
          "output",
        ]);

        // The guard replays the read and resumes the enrolled organisation's waiter.
        expect(await untilRunning(fixture, waiters[0]!)).toEqual(RESUMED);
        // The plain organisation's waiter is as on the base: nothing armed, nothing resumes it.
        expect(await status(waiters[1]!)).toEqual(STRANDED);
      } finally {
        resolveEnvironment.mockRestore();
        await fixture.quit();
      }
    },
    60_000
  );

  // Catches: a session channel append completing an enrolled organisation's Postgres token
  // without the guard. Its failure is only logged, so the waiter never resumes.
  containerTest(
    "a session channel append arms the guard for a Postgres token, which resumes its waiter",
    async ({ prisma, redisOptions }) => {
      const fixture = await guardFixture(prisma, redisOptions);
      const { completions, waitingRun, status } = fixture;
      try {
        H.memoryDbRegistered = true;
        const failing = failWaiterReads(fixture.store);
        const cases = [ENROLLED, PLAIN];
        const waiters = [];
        for (const [i] of cases.entries()) waiters.push(await waitingRun(i + 1));

        for (const [i, featureFlags] of cases.entries()) {
          H.drained = [waiters[i]!.waitpointId];
          failing.on = true;
          await completeSessionStreamWaitpoints(
            fixture.withFlags(featureFlags) as any,
            "chat-session-1",
            "in",
            JSON.stringify({ ok: true }),
            undefined,
            undefined,
            fixture.engine as any
          );
          failing.on = false;
        }

        for (const waiter of waiters) expect((await status(waiter)).waitpoint).toBe("COMPLETED");
        expect(completions.mock.calls.map(([input]) => input.armGuard)).toEqual([true, undefined]);
        // No guard for a plain organisation. The organisation is always passed, so the resume job
        // reads the run marker from the replica cache rather than the primary.
        expect(Object.keys(completions.mock.calls[1]![0]).sort()).toEqual([
          "id",
          "organizationId",
          "output",
        ]);

        expect(await untilRunning(fixture, waiters[0]!)).toEqual(RESUMED);
        expect(await status(waiters[1]!)).toEqual(STRANDED);
      } finally {
        await fixture.quit();
      }
    },
    60_000
  );
});
