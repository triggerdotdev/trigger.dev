import "../workloadManager/testEnvironment.js";
import { mintWorkloadDeploymentToken } from "@trigger.dev/core/v3";
import { generateRunOpsId } from "@trigger.dev/core/v3/isomorphic";
import { WORKLOAD_HEADERS } from "@trigger.dev/core/v3/workers";
import { io, type Socket } from "socket.io-client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkloadServer } from "./index.js";

const PORT = 18741;
const BASE = `http://127.0.0.1:${PORT}`;

// The platform client: what the supervisor forwards upstream is what these tests check.
const heartbeatRun = vi.fn(async () => ({ success: true as const, data: { ok: true as const } }));

// Stands in for the pod lookup, which needs the caller to be a pod: the cluster suite covers the
// lookup itself against a real API server.
let podRunnerId: string | undefined;
// What a confirmed lookup answers; defaults to the cached answer. A contradicted cache is
// `podRunnerId` set and this undefined.
let confirmedRunnerId: () => string | undefined = () => podRunnerId;
const lookups: (string | undefined)[] = [];
const confirms: boolean[] = [];
const runnerIdentity = {
  runnerIdFor: async (remoteAddress: string | undefined, opts: { confirm?: boolean } = {}) => {
    lookups.push(remoteAddress);
    confirms.push(!!opts.confirm);
    return opts.confirm ? confirmedRunnerId() : podRunnerId;
  },
};

let server: WorkloadServer;

beforeAll(async () => {
  server = new WorkloadServer({
    port: PORT,
    workerClient: { heartbeatRun } as any,
    wideEventOpts: { service: "supervisor", env: { nodeId: "test" }, enabled: false },
    wideEventsNoisyRoutes: false,
    runnerIdentity,
  });
  await server.start();
});

afterAll(async () => {
  await server.stop();
});

beforeEach(() => {
  heartbeatRun.mockClear();
  lookups.length = 0;
  confirms.length = 0;
  confirmedRunnerId = () => podRunnerId;
});

function heartbeat(headerRunnerId: string) {
  return fetch(`${BASE}/api/v1/workload-actions/runs/run_1/snapshots/snapshot_1/heartbeat`, {
    method: "POST",
    headers: { "content-type": "application/json", [WORKLOAD_HEADERS.RUNNER_ID]: headerRunnerId },
    body: JSON.stringify({}),
  });
}

function runMessage(friendlyId: string) {
  return { version: "1" as const, run: { friendlyId }, snapshot: { friendlyId: "snapshot_1" } };
}

function connect(headerRunnerId: string): Promise<{ client: Socket; connected: boolean }> {
  const client = io(`http://127.0.0.1:${PORT}/workload`, {
    transports: ["websocket"],
    reconnection: false,
    // Each socket its own connection, as each runner has.
    forceNew: true,
    extraHeaders: {
      [WORKLOAD_HEADERS.DEPLOYMENT_ID]: "deployment_test",
      [WORKLOAD_HEADERS.RUNNER_ID]: headerRunnerId,
    },
  });
  return new Promise((resolve) => {
    // The server accepts the socket before its middleware decides, so a refusal is a disconnect.
    client.once("disconnect", () => resolve({ client, connected: false }));
    client.once("connect_error", () => resolve({ client, connected: false }));
    client.once("connect", () =>
      setTimeout(() => resolve({ client, connected: client.connected }), 200)
    );
  });
}

describe("WorkloadServer runner identity", () => {
  // Catches: a workload naming another runner in the header and having that id stored
  it("forwards the runner its pod names, not the header", async () => {
    podRunnerId = "runner_pod";
    const res = await heartbeat("runner_someone_else");

    expect(res.status).toBe(200);
    expect(heartbeatRun).toHaveBeenCalledTimes(1);
    expect((heartbeatRun.mock.calls[0] as unknown[])[3]).toBe("runner_pod");
    // The lookup is by the caller's own address, never anything it sent.
    expect(lookups.length).toBeGreaterThan(0);
    for (const address of lookups) expect(address).toMatch(/127\.0\.0\.1$/);
  });

  // Catches: a request no pod owns going on unnamed, where an absent id matches an absent one.
  // 503 rather than 401, since the runner retries it and a pod's address can arrive late.
  it("refuses a request no pod names a runner for, retryably", async () => {
    podRunnerId = undefined;
    const res = await heartbeat("runner_claimed");

    expect(res.status).toBe(503);
    expect(heartbeatRun).not.toHaveBeenCalled();
  });

  // Catches: a socket no pod names binding a run, or being cut off for good by a late address
  it("binds no run for a socket no pod names, until a lookup names it", async () => {
    podRunnerId = undefined;
    const runId = `run_${generateRunOpsId("us-east-1")}`;
    const message = {
      version: "1" as const,
      run: { friendlyId: runId },
      snapshot: { friendlyId: "snapshot_1" },
    };
    const bound: string[] = [];
    const onConnected = ({ run }: { run: { friendlyId: string } }) => bound.push(run.friendlyId);
    server.on("runConnected", onConnected);
    const { client, connected } = await connect("runner_claimed");
    try {
      expect(connected).toBe(true);
      client.emit("run:start", message);
      await vi.waitFor(() => expect(lookups).toHaveLength(2));
      expect(bound).toEqual([]);

      podRunnerId = "runner_pod";
      client.emit("run:start", message);
      await vi.waitFor(() => expect(bound).toEqual([runId]));
    } finally {
      server.off("runConnected", onConnected);
      client.close();
    }
  });

  // Catches: a socket left unbound for the whole attempt because its pod's address came late
  it("binds a socket once its pod is named, without a second run:start", async () => {
    podRunnerId = undefined;
    const runId = `run_${generateRunOpsId("us-east-1")}`;
    const bound: string[] = [];
    const onConnected = ({ run }: { run: { friendlyId: string } }) => bound.push(run.friendlyId);
    server.on("runConnected", onConnected);
    const { client } = await connect("runner_claimed");
    try {
      client.emit("run:start", runMessage(runId));
      await vi.waitFor(() => expect(lookups).toHaveLength(2));
      podRunnerId = "runner_pod";
      await vi.waitFor(() => expect(bound).toEqual([runId]), { timeout: 4_000 });
    } finally {
      server.off("runConnected", onConnected);
      client.close();
    }
  });

  // Catches: a bind still waiting on a lookup landing after the run already stopped
  it("drops a pending bind once the run stops", async () => {
    podRunnerId = undefined;
    const runId = `run_${generateRunOpsId("us-east-1")}`;
    const bound: string[] = [];
    const onConnected = ({ run }: { run: { friendlyId: string } }) => bound.push(run.friendlyId);
    server.on("runConnected", onConnected);
    const { client } = await connect("runner_claimed");
    try {
      client.emit("run:start", runMessage(runId));
      await vi.waitFor(() => expect(lookups).toHaveLength(2));
      client.emit("run:stop", runMessage(runId));
      await new Promise((resolve) => setTimeout(resolve, 100));
      podRunnerId = "runner_pod";
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(bound).toEqual([]);
    } finally {
      server.off("runConnected", onConnected);
      client.close();
    }
  });

  // Catches: a reused address bound or granted on the strength of a stale cache entry
  it("grants nothing when the API server contradicts the cache, on HTTP or a socket bind", async () => {
    podRunnerId = "runner_old";
    confirmedRunnerId = () => undefined;
    const runId = `run_${generateRunOpsId("us-east-1")}`;
    const bound: string[] = [];
    const onConnected = ({ run }: { run: { friendlyId: string } }) => bound.push(run.friendlyId);
    server.on("runConnected", onConnected);
    const res = await heartbeat("runner_old");
    const { client } = await connect("runner_old");
    try {
      expect(res.status).toBe(503);
      expect(heartbeatRun).not.toHaveBeenCalled();
      client.emit("run:start", runMessage(runId));
      await vi.waitFor(() => expect(lookups.length).toBeGreaterThanOrEqual(3));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(bound).toEqual([]);
      expect(confirms.every(Boolean)).toBe(true);
    } finally {
      server.off("runConnected", onConnected);
      client.close();
    }
  });

  it("binds a socket and forwards the runner once the API server confirms it", async () => {
    podRunnerId = "runner_pod";
    const runId = `run_${generateRunOpsId("us-east-1")}`;
    const bound: string[] = [];
    const onConnected = ({ run }: { run: { friendlyId: string } }) => bound.push(run.friendlyId);
    server.on("runConnected", onConnected);
    const { client } = await connect("runner_header");
    try {
      client.emit("run:start", runMessage(runId));
      await vi.waitFor(() => expect(bound).toEqual([runId]));
      expect(confirms.every(Boolean)).toBe(true);
    } finally {
      server.off("runConnected", onConnected);
      client.close();
    }
  });

  // Catches: an older socket whose bind waited on a lookup taking the run back from the newer
  // socket of the same runner (whose later disconnect would then drop the run's notifications)
  it("keeps the newer socket bound when an older one's lookup finishes late", async () => {
    podRunnerId = undefined;
    const runId = `run_${generateRunOpsId("us-east-1")}`;
    const bound: string[] = [];
    const unbound: string[] = [];
    const onConnected = ({ run }: { run: { friendlyId: string } }) => bound.push(run.friendlyId);
    const onDisconnected = ({ run }: { run: { friendlyId: string } }) =>
      unbound.push(run.friendlyId);
    server.on("runConnected", onConnected);
    server.on("runDisconnected", onDisconnected);
    // Every socket lookup here is confirmed. The older socket is named only once the newer one
    // has bound, so its retry always lands late; the newer socket's handshake (the third ask)
    // is named at once.
    let asks = 0;
    let newerBound = false;
    confirmedRunnerId = () => (++asks === 3 || newerBound ? "runner_pod" : undefined);
    const older = await connect("runner_header");
    try {
      older.client.emit("run:start", runMessage(runId));
      await vi.waitFor(() => expect(lookups).toHaveLength(2));
      const newer = await connect("runner_header");
      try {
        newer.client.emit("run:start", runMessage(runId));
        await vi.waitFor(() => expect(bound).toEqual([runId]));
        newerBound = true;
        const asksWhenBound = asks;
        // The older socket's retries land 1 and 2 s after its first ask.
        await new Promise((resolve) => setTimeout(resolve, 2_500));
        // The older socket did retry and was named, and still did not take the run.
        expect(asks).toBeGreaterThan(asksWhenBound);
        expect(bound).toEqual([runId]);
        // Only this run: an earlier test's socket can still be closing.
        expect(unbound.filter((id) => id === runId)).toEqual([]);
      } finally {
        newer.client.close();
      }
    } finally {
      server.off("runConnected", onConnected);
      server.off("runDisconnected", onDisconnected);
      older.client.close();
    }
  });

  // Catches: the handshake keeping the header's id. Two sockets whose headers differ but whose
  // pod is the same are one runner, so the newer one takes over the run's binding.
  it("binds sockets by the runner their pod names", async () => {
    podRunnerId = "runner_pod";
    const runId = `run_${generateRunOpsId("us-east-1")}`;
    const message = {
      version: "1" as const,
      run: { friendlyId: runId },
      snapshot: { friendlyId: "snapshot_1" },
    };
    const bound: string[] = [];
    const onConnected = ({ run }: { run: { friendlyId: string } }) => bound.push(run.friendlyId);
    server.on("runConnected", onConnected);
    const first = await connect("runner_header_a");
    const second = await connect("runner_header_b");
    try {
      expect(first.connected && second.connected).toBe(true);
      first.client.emit("run:start", message);
      await vi.waitFor(() => expect(bound).toHaveLength(1));
      second.client.emit("run:start", message);
      await vi.waitFor(() => expect(bound).toEqual([runId, runId]));
    } finally {
      server.off("runConnected", onConnected);
      first.client.close();
      second.client.close();
    }
  });
});

describe("WorkloadServer runner identity with the secret proxy", () => {
  // Catches: a run the secret proxy tracks getting a terminal 401 for an unnamed caller
  it("refuses an unnamed caller retryably on a run the secret proxy tracks", async () => {
    // The secret proxy needs workload tokens, which env.ts reads at import, hence the re-import.
    const secret = "runner-identity-secret-proxy-test";
    const originalEnv = { ...process.env };
    Object.assign(process.env, {
      WORKLOAD_TOKEN_SECRET: secret,
      WORKLOAD_TOKEN_ENFORCEMENT: "enforce",
    });
    vi.resetModules();
    const { WorkloadServer: TokenWorkloadServer } = await import("./index.js");
    const token = await mintWorkloadDeploymentToken(
      {
        deployment: "deployment_test",
        deployment_version: "20260710.1",
        environment_id: "env_test",
        environment_type: "PRODUCTION",
        org_id: "org_1",
        project_id: "proj_1",
        workload_network: "proxy",
      },
      secret,
      Math.floor(Date.UTC(2032, 0, 1) / 1000)
    );
    podRunnerId = undefined;
    const proxied = new TokenWorkloadServer({
      port: PORT + 1,
      workerClient: { heartbeatRun } as any,
      wideEventOpts: { service: "supervisor", env: { nodeId: "test" }, enabled: false },
      wideEventsNoisyRoutes: false,
      runnerIdentity,
      secretProxy: {
        start: async () => {},
        stop: async () => {},
        tracks: () => true,
        authorize: async () => {
          throw new Error("unknown runner");
        },
      } as any,
    });
    await proxied.start();
    try {
      const res = await fetch(
        `http://127.0.0.1:${PORT + 1}/api/v1/workload-actions/runs/run_1/snapshots/snapshot_1/heartbeat`,
        {
          method: "POST",
          headers: { "content-type": "application/json", [WORKLOAD_HEADERS.DEPLOYMENT_ID]: token },
          body: "{}",
        }
      );
      expect(res.status).toBe(503);
      expect(heartbeatRun).not.toHaveBeenCalled();
    } finally {
      await proxied.stop();
      process.env = originalEnv;
    }
  });
});
