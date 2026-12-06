import { SupervisorHttpClient, WORKLOAD_HEADERS } from "@trigger.dev/core/v3/workers";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ComputeSnapshotService } from "../services/computeSnapshotService.js";
import type { WorkloadServer } from "./index.js";

const port = 18781;
const base = `http://127.0.0.1:${port}/api/v1/workload-actions/runs`;

describe("continue and pending delayed snapshots", () => {
  let server: WorkloadServer;
  let snapshots: ComputeSnapshotService;
  let platform: Server;
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    Object.assign(process.env, {
      TRIGGER_API_URL: "http://localhost:3030",
      TRIGGER_WORKER_TOKEN: "test-token",
      MANAGED_WORKER_SECRET: "test-secret",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318",
    });
    vi.resetModules();
    const { WorkloadServer } = await import("./index.js");
    platform = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json", "x-should-retry": "false" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => platform.listen(0, "127.0.0.1", resolve));
    server = new WorkloadServer({
      port,
      host: "127.0.0.1",
      workerClient: new SupervisorHttpClient({
        apiUrl: `http://127.0.0.1:${(platform.address() as AddressInfo).port}`,
        workerToken: "test-token",
        instanceName: "continue-cancel-test",
      }),
      // Never dispatches within a test: only cancel can remove the pending snapshot.
      runnerSnapshotter: {
        snapshotsEnabled: true,
        snapshotDelayMs: 3_600_000,
        snapshotDispatchLimit: 1,
        validateSuspend: vi.fn(),
        requestSuspend: vi.fn(),
        awaitSuspend: vi.fn(),
        publishedSuspends: vi.fn(async () => []),
        publishedSuspendOf: vi.fn(async () => undefined),
        markSuspendSubmitted: vi.fn(),
      },
      wideEventOpts: { service: "supervisor", env: { nodeId: "test" }, enabled: false },
      wideEventsNoisyRoutes: false,
    });
    snapshots = (server as unknown as { snapshotService: ComputeSnapshotService }).snapshotService;
    await server.start();
  });

  afterAll(async () => {
    await server?.stop();
    if (platform) await new Promise<void>((resolve) => platform.close(() => resolve()));
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
  });

  async function request(run: string, action: "suspend" | "continue", runnerId: string) {
    const response = await fetch(`${base}/${run}/snapshots/snapshot_1/${action}`, {
      headers: {
        [WORKLOAD_HEADERS.DEPLOYMENT_ID]: "deployment_test",
        [WORKLOAD_HEADERS.RUNNER_ID]: runnerId,
        [WORKLOAD_HEADERS.DEPLOYMENT_VERSION]: "20260710.1",
        [WORKLOAD_HEADERS.PROJECT_REF]: "proj_test",
      },
    });
    await response.body?.cancel();
    return response;
  }

  // Catches: a workload in the same deployment cancelling another run's pending snapshot.
  it("leaves another runner's pending snapshot alone", async () => {
    expect((await request("run_victim", "suspend", "runner_owner")).status).toBe(202);

    await request("run_victim", "continue", "runner_other");

    expect(snapshots.cancel("run_victim", "runner_owner")).toBe(true);
  });

  // Catches: the owner's continue no longer cancelling, so the snapshot pauses a running VM.
  it("cancels the caller's own pending snapshot", async () => {
    expect((await request("run_owner", "suspend", "runner_owner")).status).toBe(202);

    await request("run_owner", "continue", "runner_owner");

    expect(snapshots.cancel("run_owner")).toBe(false);
  });
});
