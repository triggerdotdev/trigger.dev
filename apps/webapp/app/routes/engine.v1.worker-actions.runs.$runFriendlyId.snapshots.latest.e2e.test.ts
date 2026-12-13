import { startTestServer, type TestServer } from "@internal/testcontainers/webapp";
import { ApiClient } from "@trigger.dev/core/v3";
import { SupervisorHttpClient } from "@trigger.dev/core/v3/runEngineWorker";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  MANAGED_WORKER_SECRET,
  seedEngineFixtures,
  type EngineFixtures,
} from "../../test/bench/lib/engineFixtures";

const INSTANCE_NAME = "snapshot-runner-id-e2e";
const RUNNER_ID = "runner-e2e-1";

let server: TestServer;
let fixtures: EngineFixtures;
let api: ApiClient;
let supervisor: SupervisorHttpClient;

beforeAll(async () => {
  server = await startTestServer({ overrideEnv: { RUN_ENGINE_WORKER_ENABLED: "1" } });
  fixtures = await seedEngineFixtures(server.prisma, { taskCount: 1 });
  api = new ApiClient(server.webapp.baseUrl, fixtures.environmentApiKey);
  supervisor = new SupervisorHttpClient({
    apiUrl: server.webapp.baseUrl,
    workerToken: fixtures.workerGroupToken,
    instanceName: INSTANCE_NAME,
    managedWorkerSecret: MANAGED_WORKER_SECRET,
  });
}, 180_000);

afterAll(async () => {
  await server?.stop();
}, 120_000);

describe("snapshot responses carry the runner id", () => {
  it("carries the runner id on attempt start, the latest snapshot, snapshots since and completion", async () => {
    const { id: runId } = await api.triggerTask(fixtures.taskIdentifiers[0]!, {
      payload: {},
    });

    const dequeued = await vi.waitFor(
      async () => {
        const result = await supervisor.dequeue({});
        if (!result.success) throw new Error(result.error);
        const message = result.data.find((m) => m.run.friendlyId === runId);
        if (!message) throw new Error(`${runId} was not dequeued`);
        return message;
      },
      { timeout: 10_000, interval: 100 }
    );

    const beforeStart = await supervisor.getLatestSnapshot(runId);
    if (!beforeStart.success) throw new Error(beforeStart.error);
    expect(beforeStart.data.execution.snapshot.executionStatus).toBe("PENDING_EXECUTING");
    expect(beforeStart.data.execution.snapshot.runnerId).toBeUndefined();

    const started = await supervisor.startRunAttempt(
      runId,
      dequeued.snapshot.friendlyId,
      {},
      RUNNER_ID
    );
    if (!started.success) throw new Error(started.error);
    expect(started.data.snapshot.runnerId).toBe(RUNNER_ID);

    const latest = await supervisor.getLatestSnapshot(runId);
    if (!latest.success) throw new Error(latest.error);
    expect(latest.data.execution.snapshot).toMatchObject({
      friendlyId: started.data.snapshot.friendlyId,
      executionStatus: "EXECUTING",
      runnerId: RUNNER_ID,
    });

    const since = await supervisor.getSnapshotsSince(runId, dequeued.snapshot.friendlyId);
    if (!since.success) throw new Error(since.error);
    expect(
      since.data.snapshots.map((s) => [s.snapshot.executionStatus, s.snapshot.runnerId])
    ).toEqual([["EXECUTING", RUNNER_ID]]);

    const completed = await supervisor.completeRunAttempt(
      runId,
      started.data.snapshot.friendlyId,
      {
        completion: { ok: true, id: runId, output: "{}", outputType: "application/json" },
      },
      RUNNER_ID
    );
    if (!completed.success) throw new Error(completed.error);
    expect(completed.data.result.snapshot).toMatchObject({
      executionStatus: "FINISHED",
      runnerId: RUNNER_ID,
    });
  }, 60_000);
});
