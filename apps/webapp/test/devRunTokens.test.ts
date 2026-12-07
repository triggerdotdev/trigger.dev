// Dev attempts get run tokens like deployed ones, and an environment with root key injection
// disabled never hands the dev worker's key to a dev task. Real routes, engine, Postgres and Redis.
import { containerTest } from "@internal/testcontainers";
import { RunEngine } from "@internal/run-engine";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "@internal/run-engine/tests";
import { trace } from "@internal/tracing";
import { RunId } from "@trigger.dev/core/v3/isomorphic";
import { DEV_RUN_TOKENS_HEADER } from "@trigger.dev/core/v3/schemas";
import { decodeJwt } from "jose";
import { expect, onTestFinished, vi } from "vitest";
import { FEATURE_FLAG } from "~/v3/featureFlags";

const hoisted = vi.hoisted(() => ({ engine: undefined as unknown }));
vi.mock("~/v3/runEngine.server", () => ({
  get engine() {
    return hoisted.engine;
  },
}));

vi.setConfig({ testTimeout: 90_000 });

const NEW_CLI = { supportsRunTokenRefresh: true, supportsRootKeyFreeExecution: true };

containerTest(
  "dev attempts get run tokens, and drop the dev key when root key injection is disabled",
  async ({ prisma, redisOptions, postgresContainer }) => {
    const url = postgresContainer.getConnectionUri();
    Object.assign(process.env, {
      DATABASE_URL: url,
      DIRECT_URL: url,
      MAGIC_LINK_SECRET: "test-magic-link-secret",
      ENCRYPTION_KEY: "test-encryption-key-for-e2e!!!!!",
      DEPLOY_REGISTRY_HOST: "registry.example.com",
      V4_DEPLOY_REGISTRY_HOST: "registry.example.com",
      CLICKHOUSE_URL: "http://localhost:8123",
      RUN_TOKEN_ISSUER_URL: "https://internal-runs.example.com",
    });
    delete process.env.DATABASE_READ_REPLICA_URL;

    const engine = new RunEngine({
      prisma,
      worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, pollIntervalMs: 100 },
      queue: { redis: redisOptions, masterQueueConsumersDisabled: true },
      runLock: { redis: redisOptions },
      machines: {
        defaultMachine: "small-1x",
        machines: { "small-1x": { name: "small-1x", cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 } },
        baseCostInCents: 0.0001,
      },
      tracer: trace.getTracer("dev-run-tokens-test"),
    });
    onTestFinished(() => engine.quit());
    hoisted.engine = engine;

    const { internalRunSigningService } = await import("~/services/oidc/instance.server");
    const key = await internalRunSigningService.generateStagedKey("dev-run-tokens-test");
    await prisma.oidcSigningKey.update({ where: { id: key.id }, data: { readyAt: new Date(0) } });
    await internalRunSigningService.activateKey(key.id, "dev-run-tokens-test");

    const { action: startAction } =
      await import("~/routes/engine.v1.dev.runs.$runFriendlyId.snapshots.$snapshotFriendlyId.attempts.start");
    const { action: heartbeatAction } =
      await import("~/routes/engine.v1.dev.runs.$runFriendlyId.snapshots.$snapshotFriendlyId.heartbeat");
    const { loader: configLoader } = await import("~/routes/engine.v1.dev.config");

    const environment = await setupAuthenticatedEnvironment(prisma, "DEVELOPMENT");
    const tasks = ["flag-off", "flag-on", "required", "old-cli"];
    await setupBackgroundWorker(engine, environment, tasks);
    const headers = {
      Authorization: `Bearer ${environment.apiKey}`,
      "content-type": "application/json",
    };

    async function dequeue(task: string, number: number) {
      const run = await engine.trigger(
        {
          number,
          friendlyId: RunId.generate().friendlyId,
          environment,
          taskIdentifier: task,
          payload: "{}",
          payloadType: "application/json",
          context: {},
          traceContext: {},
          traceId: task,
          spanId: task,
          workerQueue: environment.id,
          queue: `task/${task}`,
          isTest: false,
          tags: [],
        },
        prisma
      );
      return vi.waitFor(
        async () => {
          await engine.runQueue.processMasterQueueForEnvironment(environment.id, 10);
          const [message] = await engine.dequeueFromWorkerQueue({
            consumerId: task,
            workerQueue: environment.id,
          });
          expect(message?.run.friendlyId).toBe(run.friendlyId);
          return {
            runFriendlyId: run.friendlyId,
            snapshotFriendlyId: message!.snapshot.friendlyId,
          };
        },
        { timeout: 10_000 }
      );
    }

    async function start(
      params: { runFriendlyId: string; snapshotFriendlyId: string },
      body: Record<string, unknown>
    ) {
      const response = await startAction({
        request: new Request(
          `http://localhost/engine/v1/dev/runs/${params.runFriendlyId}/snapshots/${params.snapshotFriendlyId}/attempts/start`,
          { method: "POST", headers, body: JSON.stringify(body) }
        ),
        params,
        context: {},
      });
      return { status: response.status, body: await response.json() };
    }

    async function config(cliHeaders: Record<string, string> = { [DEV_RUN_TOKENS_HEADER]: "1" }) {
      const response = await configLoader({
        request: new Request("http://localhost/engine/v1/dev/config", {
          headers: { ...headers, ...cliHeaders },
        }),
        params: {},
        context: {},
      });
      return { status: response.status, body: await response.json() };
    }

    function heartbeat(
      started: { run: { friendlyId: string }; snapshot: { friendlyId: string } },
      bearer = environment.apiKey
    ) {
      return heartbeatAction({
        request: new Request(
          `http://localhost/engine/v1/dev/runs/${started.run.friendlyId}/snapshots/${started.snapshot.friendlyId}/heartbeat`,
          {
            method: "POST",
            headers: { ...headers, Authorization: `Bearer ${bearer}` },
            body: JSON.stringify({ runToken: { expiresAt: 0, trigger: "heartbeat" } }),
          }
        ),
        params: {
          runFriendlyId: started.run.friendlyId,
          snapshotFriendlyId: started.snapshot.friendlyId,
        },
        context: {},
      });
    }

    const setFlag = (enabled: boolean) =>
      prisma.organization.update({
        where: { id: environment.organizationId },
        data: { featureFlags: { [FEATURE_FLAG.runTokenInjection]: enabled } },
      });

    await setFlag(false);
    const flagOff = await start(await dequeue("flag-off", 1), NEW_CLI);
    expect(flagOff.status).toBe(200);
    expect(flagOff.body.envVars).not.toHaveProperty("TRIGGER_RUN_TOKEN");

    await setFlag(true);
    const flagOn = await start(await dequeue("flag-on", 2), { supportsRunTokenRefresh: true });
    expect(flagOn.status).toBe(200);
    expect(decodeJwt(flagOn.body.envVars.TRIGGER_RUN_TOKEN)).toMatchObject({
      run_id: flagOn.body.run.friendlyId,
      environment_id: environment.id,
      environment_type: "DEVELOPMENT",
    });
    expect(flagOn.body.requiresRunToken).toBeUndefined();
    expect((await config()).body.requiresRunToken).toBe(false);
    expect((await config({})).status).toBe(200);

    // The heartbeat refreshes a token that is due, as deployed runners' heartbeats do.
    const refreshed = await heartbeat(flagOn.body);
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json()).runToken).toBeTruthy();

    // Task code holding the run token can't use it to renew itself.
    const selfRenewal = await heartbeat(flagOn.body, flagOn.body.envVars.TRIGGER_RUN_TOKEN);
    expect(await selfRenewal.json()).toEqual({ ok: true });

    await setFlag(false);
    await prisma.runtimeEnvironment.update({
      where: { id: environment.id },
      data: { rootKeyInjectionDisabledAt: new Date() },
    });
    expect((await config()).body.requiresRunToken).toBe(true);
    // An older CLI would pass its key to task code while indexing, so it's refused at startup.
    expect((await config({})).status).toBe(409);

    // A required token is issued whatever the best-effort flag says.
    const required = await start(await dequeue("required", 3), NEW_CLI);
    expect(required.status).toBe(200);
    expect(required.body.requiresRunToken).toBe(true);
    expect(required.body.envVars.TRIGGER_RUN_TOKEN).toBeTruthy();
    expect(required.body.envVars).not.toHaveProperty("TRIGGER_SECRET_KEY");

    // A CLI that can't run without its key is refused before the attempt starts.
    const oldCliRun = await dequeue("old-cli", 4);
    const oldCli = await start(oldCliRun, {});
    expect(oldCli.status).toBe(409);
    const afterRefusal = await engine.runStore.findRunOnPrimary(
      { friendlyId: oldCliRun.runFriendlyId },
      { select: { status: true } }
    );
    expect(afterRefusal?.status).not.toBe("EXECUTING");
  }
);
