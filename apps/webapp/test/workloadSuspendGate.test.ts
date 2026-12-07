import { containerTest, assertNonNullable } from "@internal/testcontainers";
import { RunEngine } from "@internal/run-engine";
import { setupAuthenticatedEnvironment, setupBackgroundWorker } from "@internal/run-engine/tests";
import { trace } from "@opentelemetry/api";
import { SnapshotId } from "@trigger.dev/core/v3/isomorphic";
import { expect, onTestFinished, vi } from "vitest";

vi.hoisted(() => {
  Object.assign(process.env, {
    MAGIC_LINK_SECRET: "test-magic-link-secret",
    ENCRYPTION_KEY: "test-encryption-key-for-e2e!!!!!",
    DEPLOY_REGISTRY_HOST: "registry.example.com",
    V4_DEPLOY_REGISTRY_HOST: "registry.example.com",
    CLICKHOUSE_URL: "http://localhost:8123",
  });
  process.env.WORKLOAD_CREATED_AT_GATE_ENABLED = "1";
  process.env.WORKLOAD_TOKEN_CUTOFF = "2026-09-01T00:00:00.000Z";
});

vi.setConfig({ testTimeout: 60_000 });

// Catches: unscoped suspend authorization or rejecting legitimate post-cutoff requests.
containerTest(
  "gates suspend preflight while restore heartbeats and legacy completion remain compatible",
  async ({ prisma, redisOptions, postgresContainer }) => {
    process.env.DATABASE_URL = postgresContainer.getConnectionUri();
    process.env.DIRECT_URL = postgresContainer.getConnectionUri();
    delete process.env.DATABASE_READ_REPLICA_URL;
    const { AuthenticatedWorkerInstance } =
      await import("~/v3/services/worker/workerGroupTokenService.server");
    const engine = new RunEngine({
      prisma,
      worker: { redis: redisOptions, workers: 1, tasksPerWorker: 10, pollIntervalMs: 100 },
      queue: { redis: redisOptions, masterQueueConsumersDisabled: true },
      runLock: { redis: redisOptions },
      machines: {
        defaultMachine: "small-1x",
        machines: {
          "small-1x": { name: "small-1x", cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
        },
        baseCostInCents: 0.0005,
      },
      tracer: trace.getTracer("workload-suspend-gate"),
    });
    onTestFinished(() => engine.quit());
    const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
    const foreignOrg = await prisma.organization.create({
      data: { title: "Foreign", slug: "foreign" },
    });
    const foreignProject = await prisma.project.create({
      data: {
        name: "Foreign",
        slug: "foreign",
        externalRef: "proj_foreign",
        organizationId: foreignOrg.id,
      },
    });
    const foreignEnvironment = await prisma.runtimeEnvironment.create({
      data: {
        type: "PRODUCTION",
        slug: "foreign",
        projectId: foreignProject.id,
        organizationId: foreignOrg.id,
        apiKey: "foreign-api-key",
        pkApiKey: "foreign-pk",
        shortcode: "foreign",
      },
    });
    await setupBackgroundWorker(engine, environment, "suspend-gate");
    const worker = new AuthenticatedWorkerInstance({
      prisma,
      engine,
      type: "MANAGED",
      name: "gate-test",
      workerGroupId: "gate-group",
      workerInstanceId: "gate-worker",
      masterQueue: "main",
      region: null,
      workloadType: "CONTAINER",
      allowedSubscriptions: [],
    });
    const run = await engine.trigger(
      {
        number: 1,
        friendlyId: "run_suspendgate",
        environment,
        taskIdentifier: "suspend-gate",
        payload: "{}",
        payloadType: "application/json",
        context: {},
        traceContext: {},
        traceId: "suspend-gate",
        spanId: "suspend-gate",
        workerQueue: "main",
        queue: "task/suspend-gate",
        isTest: false,
        tags: [],
      },
      prisma
    );
    await prisma.taskRun.update({
      where: { id: run.id },
      data: { createdAt: new Date("2026-09-02T00:00:00.000Z") },
    });
    const execution = await engine.getRunExecutionData({ runId: run.id });
    assertNonNullable(execution);
    const params = {
      runFriendlyId: run.friendlyId,
      snapshotFriendlyId: execution.snapshot.friendlyId,
    };

    await expect(worker.authorizeSuspend(run.friendlyId)).rejects.toMatchObject({ status: 403 });

    // A current runner's verified environment must survive dispatch, even for post-cutoff runs.
    await expect(worker.authorizeSuspend(run.friendlyId, environment.id)).resolves.toBe(
      environment.id
    );
    await expect(
      worker.heartbeatRun({ ...params, environmentId: environment.id })
    ).resolves.toEqual({});
    await expect(
      worker.authorizeSuspend(run.friendlyId, foreignEnvironment.id)
    ).rejects.toMatchObject({ status: 403 });

    await prisma.taskRun.update({
      where: { id: run.id },
      data: { createdAt: new Date("2026-09-01T00:00:00.000Z") },
    });
    await expect(worker.authorizeSuspend(run.friendlyId)).resolves.toBe(environment.id);
    await expect(worker.heartbeatRun(params)).resolves.toEqual({});

    await prisma.taskRun.update({
      where: { id: run.id },
      data: { createdAt: new Date("2026-09-02T00:00:00.000Z") },
    });
    const dequeue = async () =>
      vi.waitFor(
        async () => {
          const messages = await engine.dequeueFromWorkerQueue({
            consumerId: "gate-test",
            workerQueue: "main",
          });
          expect(messages).toHaveLength(1);
          return messages[0]!;
        },
        { timeout: 5_000 }
      );
    const message = await dequeue();
    await engine.startRunAttempt({ runId: run.id, snapshotId: message.snapshot.id });
    const { waitpoint } = await engine.createManualWaitpoint({
      environmentId: environment.id,
      projectId: environment.projectId,
    });
    const blocked = await engine.blockRunWithWaitpoint({
      runId: run.id,
      waitpoints: waitpoint.id,
      projectId: environment.projectId,
      organizationId: environment.organizationId,
    });
    await worker.authorizeSuspend(run.friendlyId, environment.id);
    // Catches: deploying the webapp before old reporters upgrade must not lose completed snapshots.
    const checkpoint = await worker.createCheckpoint({
      runFriendlyId: run.friendlyId,
      snapshotFriendlyId: SnapshotId.toFriendlyId(blocked.id),
      checkpoint: { type: "COMPUTE", location: "node/snapshot" },
    });
    expect(checkpoint.ok).toBe(true);
    await engine.completeWaitpoint({ id: waitpoint.id });
    const restored = await dequeue();
    await expect(
      worker.heartbeatRun({
        runFriendlyId: run.friendlyId,
        snapshotFriendlyId: restored.snapshot.friendlyId,
      })
    ).resolves.toEqual({});
    const continued = await worker.continueRunExecution({
      runFriendlyId: run.friendlyId,
      snapshotFriendlyId: restored.snapshot.friendlyId,
      environmentId: environment.id,
    });
    expect(continued.snapshot.executionStatus).toBe("EXECUTING");
  }
);

// Catches: the created-at gate reading the run from a writer instead of the replica. The gate lets
// through a run its replica has not seen yet, and the engine answers for it; a writer read would
// find the post-cutoff run and refuse the untokened worker action.
containerTest(
  "the created-at gate reads the replica, so a post-cutoff run the replica has not seen passes",
  async ({ prisma, schemaOnlyPrisma, redisOptions, postgresContainer }) => {
    process.env.DATABASE_URL = postgresContainer.getConnectionUri();
    process.env.DIRECT_URL = postgresContainer.getConnectionUri();
    delete process.env.DATABASE_READ_REPLICA_URL;
    const { AuthenticatedWorkerInstance } =
      await import("~/v3/services/worker/workerGroupTokenService.server");
    // Each engine is one webapp pod. Its replica is either the writer itself (caught up) or a
    // second database with the same schema that the run never reached (behind).
    const makeEngine = (readOnlyPrisma: typeof prisma) => {
      const engine = new RunEngine({
        prisma,
        readOnlyPrisma,
        worker: { redis: redisOptions, disabled: true },
        queue: { redis: redisOptions, masterQueueConsumersDisabled: true },
        runLock: { redis: redisOptions },
        machines: {
          defaultMachine: "small-1x",
          machines: {
            "small-1x": { name: "small-1x", cpu: 0.5, memory: 0.5, centsPerMs: 0.0001 },
          },
          baseCostInCents: 0.0005,
        },
        tracer: trace.getTracer("workload-created-at-gate-replica"),
      });
      onTestFinished(() => engine.quit());
      return engine;
    };
    const makeWorker = (engine: RunEngine) =>
      new AuthenticatedWorkerInstance({
        prisma,
        engine,
        type: "MANAGED",
        name: "gate-replica-test",
        workerGroupId: "gate-replica-group",
        workerInstanceId: "gate-replica-worker",
        masterQueue: "main",
        region: null,
        workloadType: "CONTAINER",
        allowedSubscriptions: [],
      });

    const caughtUp = makeEngine(prisma);
    const behind = makeEngine(schemaOnlyPrisma);
    const environment = await setupAuthenticatedEnvironment(prisma, "PRODUCTION");
    await setupBackgroundWorker(caughtUp, environment, "gate-replica");
    const run = await caughtUp.trigger(
      {
        number: 1,
        friendlyId: "run_gatereplica",
        environment,
        taskIdentifier: "gate-replica",
        payload: "{}",
        payloadType: "application/json",
        context: {},
        traceContext: {},
        traceId: "gate-replica",
        spanId: "gate-replica",
        workerQueue: "main",
        queue: "task/gate-replica",
        isTest: false,
        tags: [],
      },
      prisma
    );
    await prisma.taskRun.update({
      where: { id: run.id },
      data: { createdAt: new Date("2026-09-02T00:00:00.000Z") },
    });
    const execution = await caughtUp.getRunExecutionData({ runId: run.id });
    assertNonNullable(execution);
    expect(await schemaOnlyPrisma.taskRun.findFirst({ where: { id: run.id } })).toBeNull();
    const params = {
      runFriendlyId: run.friendlyId,
      snapshotId: execution.snapshot.friendlyId,
    };

    // Control: with the run on the replica, the gate refuses the untokened post-cutoff action.
    await expect(makeWorker(caughtUp).getSnapshotsSince(params)).rejects.toMatchObject({
      status: 403,
    });
    // Behind: the gate's replica read misses, so it lets the action through to the engine.
    await expect(makeWorker(behind).getSnapshotsSince(params)).resolves.toEqual([]);
  }
);
