import { Registry } from "prom-client";
import { createRedisClusterClient, type Cluster } from "@internal/redis";
import { ActiveRunStore, PENDING_PARTITION_COUNT } from "@internal/run-store";
import {
  hasLocalRedisServer,
  slotOf,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The real module eagerly builds the run store (Prisma + Redis). Every test injects its own runtime.
vi.mock("~/v3/runStore.server", () => ({ snapshotStoreRuntime: undefined }));
// The MemoryDB place builds nothing here; every repair test passes its own connection.
vi.mock("~/v3/memoryDbRunStore.server", () => ({ memoryDbRunStoreConnection: () => undefined }));

import { logger } from "~/services/logger.server";
import { signalsEmitter } from "~/services/signals.server";
import { initActiveRunRepairWorker } from "~/v3/activeRunRepairWorker.server";
import { initSnapshotRecoveryWorker } from "~/v3/snapshotRecoveryWorker.server";
import { createSnapshotConnection } from "~/v3/utils/snapshotStoreConnection.server";
import { ACTIVE_RUN_REPAIR_GROUP } from "../../../internal-packages/run-store/src/activeRunStore/entries.js";
import {
  activeRunRepairLeaseKey,
  activeRunSpanEntryKey,
  activeRunUnsettledStreamKeyForRun,
} from "../../../internal-packages/run-store/src/activeRunStore/keys.js";
import {
  buildActiveRunCreateInput,
  generation3RunId,
} from "../../../internal-packages/run-store/src/testFixtures/activeRunFixtures.js";

// Captured before fake timers: a real macrotask runs only after the all-microtask fake sweep settles.
const realSetImmediate = globalThis.setImmediate;
const settleMicrotasks = () => new Promise<void>((resolve) => realSetImmediate(resolve));

function fakeRuntime() {
  const store = {
    acquireOrRenewRecoveryLease: vi.fn(async (_owner: string, _ttlMs: number) => true),
    releaseRecoveryLease: vi.fn(async (_owner: string) => {}),
  };
  const worker = {
    processPartition: vi.fn(async (_partition: number) => []),
  };
  const pendingIndex = {
    ensureAllGroups: vi.fn(async () => {}),
    summary: vi.fn(async (_partition: number) => ({
      count: 0,
      oldestMs: undefined as number | undefined,
    })),
  };
  const ready = vi.fn(async () => {});
  const recovery = vi.fn(() => ({ worker, pendingIndex, store, ready }));
  return { runtime: { recovery }, recovery, store, worker, pendingIndex };
}

describe("initSnapshotRecoveryWorker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    global.__snapshotRecoveryShutdownRegistered__ = undefined;
    signalsEmitter.removeAllListeners();
  });

  afterEach(() => {
    signalsEmitter.removeAllListeners();
    global.__snapshotRecoveryShutdownRegistered__ = undefined;
    vi.useRealTimers();
  });

  it("is a no-op when there is no snapshot store runtime", () => {
    const isEnabled = vi.fn(() => true);
    initSnapshotRecoveryWorker({ getRuntime: () => undefined, isEnabled, intervalMs: 1_000 });

    expect(isEnabled).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(signalsEmitter.listenerCount("SIGTERM")).toBe(0);
  });

  it("is a no-op when the sweep flag is off for this replica", () => {
    const fake = fakeRuntime();
    initSnapshotRecoveryWorker({
      getRuntime: () => fake.runtime,
      isEnabled: () => false,
      intervalMs: 1_000,
    });

    expect(fake.recovery).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(signalsEmitter.listenerCount("SIGTERM")).toBe(0);
  });

  it("starts a leased sweep over every partition and stops it on SIGTERM", async () => {
    const fake = fakeRuntime();
    initSnapshotRecoveryWorker({
      getRuntime: () => fake.runtime,
      isEnabled: () => true,
      intervalMs: 1_000,
    });

    expect(signalsEmitter.listenerCount("SIGTERM")).toBe(1);
    expect(signalsEmitter.listenerCount("SIGINT")).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    // Construction alone does no Redis work; the interval drives it.
    expect(fake.store.acquireOrRenewRecoveryLease).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    await settleMicrotasks();
    expect(fake.pendingIndex.ensureAllGroups).toHaveBeenCalledTimes(1);
    expect(fake.worker.processPartition).toHaveBeenCalledTimes(PENDING_PARTITION_COUNT);
    // Every replica reads as one stable consumer, never a per-process hostname:pid.
    const consumers = new Set(fake.worker.processPartition.mock.calls.map((call) => call[1]));
    expect([...consumers]).toEqual(["sweeper"]);
    // The lease is taken at the start of the tick (a fast tick never reaches the quarter-TTL renewal),
    // under one owner, with a TTL floored at 60s.
    expect(fake.store.acquireOrRenewRecoveryLease).toHaveBeenCalledTimes(1);
    const owners = new Set(fake.store.acquireOrRenewRecoveryLease.mock.calls.map(([o]) => o));
    expect(owners.size).toBe(1);
    expect(fake.store.acquireOrRenewRecoveryLease.mock.calls[0][1]).toBe(60_000);
    const [owner] = owners;

    // The handler resolves only after the lease release has.
    let finishRelease!: () => void;
    fake.store.releaseRecoveryLease.mockImplementationOnce(
      () => new Promise<void>((resolve) => (finishRelease = resolve))
    );
    const [handler] = signalsEmitter.listeners("SIGTERM") as Array<() => Promise<void>>;
    let handlerReturned = false;
    const handled = handler().then(() => {
      handlerReturned = true;
    });
    expect(vi.getTimerCount()).toBe(1); // only the release timeout; the interval is cleared
    expect(fake.store.releaseRecoveryLease).toHaveBeenCalledWith(owner);
    await settleMicrotasks();
    expect(handlerReturned).toBe(false);
    finishRelease();
    await handled;
    expect(handlerReturned).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const acquiresAtStop = fake.store.acquireOrRenewRecoveryLease.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.store.acquireOrRenewRecoveryLease.mock.calls.length).toBe(acquiresAtStop);
  });

  it("gives up waiting for a hung lease release after the shutdown timeout", async () => {
    const fake = fakeRuntime();
    fake.store.releaseRecoveryLease.mockImplementation(() => new Promise<void>(() => {}));
    initSnapshotRecoveryWorker({
      getRuntime: () => fake.runtime,
      isEnabled: () => true,
      intervalMs: 1_000,
    });
    const [handler] = signalsEmitter.listeners("SIGTERM") as Array<() => Promise<void>>;
    let handlerReturned = false;
    const handled = handler().then(() => {
      handlerReturned = true;
    });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(handlerReturned).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await handled;
    expect(handlerReturned).toBe(true);
  });

  it("records sweep latency and the pending gauges on its registry", async () => {
    const fake = fakeRuntime();
    fake.pendingIndex.summary.mockImplementation(async (partition: number) => ({
      count: 1,
      oldestMs: partition === 7 ? Date.now() - 30_000 : Date.now() - 1_000,
    }));
    const register = new Registry();
    initSnapshotRecoveryWorker({
      getRuntime: () => fake.runtime,
      isEnabled: () => true,
      intervalMs: 1_000,
      register,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await settleMicrotasks();
    // A metrics sink makes the sweeper read every partition's depth/age summary.
    expect(fake.pendingIndex.summary).toHaveBeenCalledTimes(PENDING_PARTITION_COUNT);
    const exposition = await register.metrics();
    expect(exposition).toContain(
      `snapshot_store_recovery_pending_count ${PENDING_PARTITION_COUNT}`
    );
    expect(exposition).toContain("snapshot_store_recovery_oldest_pending_age_seconds 30");
    expect(exposition).toContain("snapshot_store_recovery_sweep_seconds_count 1");
  });

  it("does not register twice on a dev hot reload", () => {
    const fake = fakeRuntime();
    const opts = { getRuntime: () => fake.runtime, isEnabled: () => true, intervalMs: 1_000 };
    initSnapshotRecoveryWorker(opts);
    initSnapshotRecoveryWorker(opts);

    expect(fake.recovery).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    expect(signalsEmitter.listenerCount("SIGTERM")).toBe(1);
  });
});

// Needs no Redis, so it runs on every machine, the cluster suite below included or not.
describe("initActiveRunRepairWorker without a store", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    global.__activeRunRepairShutdownRegistered__ = undefined;
    signalsEmitter.removeAllListeners();
  });

  afterEach(() => {
    signalsEmitter.removeAllListeners();
    global.__activeRunRepairShutdownRegistered__ = undefined;
    vi.useRealTimers();
  });

  // Catches: a repair reader started on a process with no MemoryDB run store.
  it("starts nothing without a MemoryDB run store connection", () => {
    const isEnabled = vi.fn(() => true);
    initActiveRunRepairWorker({ getConnection: () => undefined, isEnabled, intervalMs: 1_000 });
    expect(isEnabled).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(signalsEmitter.listenerCount("SIGTERM")).toBe(0);
  });
});

// The repair reader against a local cluster: a real connection, a real lease and a real unsettled
// run. Only setInterval is faked, so each tick starts when a test says; everything else, the
// connection's own timeouts included, runs on real time.
describe.skipIf(!hasLocalRedisServer())("initActiveRunRepairWorker", () => {
  let cluster: LocalRedisCluster;
  // The test's own client: it writes the run to repair and reads what the reader did.
  let client: Cluster;
  const leaseKey = activeRunRepairLeaseKey();

  beforeAll(async () => {
    cluster = await startLocalRedisCluster();
    client = createRedisClusterClient({ nodes: cluster.nodes });
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        await client.set("{probe}ready", "1");
        break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }, 60_000);

  afterAll(async () => {
    await client?.quit();
    await cluster?.stop();
  });

  const opened: Array<{ close: () => Promise<void> }> = [];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    global.__activeRunRepairShutdownRegistered__ = undefined;
    signalsEmitter.removeAllListeners();
  });

  afterEach(async () => {
    signalsEmitter.removeAllListeners();
    global.__activeRunRepairShutdownRegistered__ = undefined;
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const connection of opened.splice(0)) await connection.close();
    await client.del(leaseKey);
  });

  // The production connection's shape over this cluster, as a user given in the URL, with an
  // observer that counts its readiness waits and calls the real one.
  function repairConnection(auth = "") {
    const connection = createSnapshotConnection(
      `redis://${auth}127.0.0.1:${cluster.nodes[0].port}`
    );
    opened.push(connection);
    const readyCalls = { count: 0 };
    return {
      connection: {
        client: connection.getClient(),
        ready: () => {
          readyCalls.count++;
          return connection.ready();
        },
      },
      readyCalls,
    };
  }

  // A run whose span entry is lost and whose stream entry the create did not settle, delivered to a
  // reader that stopped two minutes ago: idle past the reader's 60 s, so the next tick repairs it.
  async function unsettledRun() {
    const runId = generation3RunId();
    const store = new ActiveRunStore({ client });
    await store.createRun(buildActiveRunCreateInput(runId, { data: { spanId: `span_${runId}` } }));
    const spanKey = activeRunSpanEntryKey(`env_${runId}`, `span_${runId}`);
    await client.del(spanKey);
    const stream = activeRunUnsettledStreamKeyForRun(runId);
    await client
      .xgroup("CREATE", stream, ACTIVE_RUN_REPAIR_GROUP, "0", "MKSTREAM")
      .catch((error: Error) => {
        if (!error.message.includes("BUSYGROUP")) throw error;
      });
    const entry = await client.xadd(stream, "*", "runId", runId);
    await client.xreadgroup(
      "GROUP",
      ACTIVE_RUN_REPAIR_GROUP,
      "stopped",
      "COUNT",
      1000,
      "STREAMS",
      stream,
      ">"
    );
    await client.xclaim(stream, ACTIVE_RUN_REPAIR_GROUP, "stopped", 0, entry!, "IDLE", 120_000);
    return { runId, spanKey };
  }

  const waitFor = <T>(check: () => Promise<T> | T) =>
    vi.waitFor(check, { timeout: 20_000, interval: 50 });

  // Catches: a repair reader started on a process the recovery sweep's role setting leaves out.
  it("starts nothing with the recovery sweep's role off", () => {
    const { connection, readyCalls } = repairConnection();
    const timers = vi.getTimerCount();
    initActiveRunRepairWorker({
      getConnection: () => connection,
      isEnabled: () => false,
      intervalMs: 1_000,
    });
    expect(vi.getTimerCount()).toBe(timers);
    expect(signalsEmitter.listenerCount("SIGTERM")).toBe(0);
    expect(readyCalls.count).toBe(0);
    expect(connection.client.status).toBe("wait");
  });

  // Catches: a tick sent before the connection is ready, a tick that repairs nothing, a lease
  // lifetime or owner other than the recovery sweep's, handlers registered on every call, or a stop
  // that keeps the lease or leaves the timer running.
  it(
    "repairs an unsettled run each interval after ready(), under a host:pid:uuid lease, and stops on SIGTERM",
    { timeout: 60_000 },
    async () => {
      const { runId, spanKey } = await unsettledRun();
      const { connection, readyCalls } = repairConnection();
      const opts = {
        getConnection: () => connection,
        isEnabled: () => true,
        intervalMs: 45_000,
      };
      const timers = vi.getTimerCount();
      initActiveRunRepairWorker(opts);
      initActiveRunRepairWorker(opts);
      expect(signalsEmitter.listenerCount("SIGTERM")).toBe(1);
      expect(signalsEmitter.listenerCount("SIGINT")).toBe(1);
      expect(vi.getTimerCount()).toBe(timers + 1);
      // Nothing is sent before the first interval: the lazy client has not connected.
      expect(connection.client.status).toBe("wait");

      await vi.advanceTimersByTimeAsync(45_000);
      await waitFor(async () => expect(await client.get(spanKey)).toBe(runId));
      expect(readyCalls.count).toBe(1);
      await waitFor(async () =>
        expect(
          (await client.xrange(activeRunUnsettledStreamKeyForRun(runId), "-", "+")).filter(
            ([, fields]) => fields[1] === runId
          )
        ).toEqual([])
      );
      const owner = await client.get(leaseKey);
      expect(owner).toMatch(/^[^:]+:\d+:[0-9a-f-]{36}$/);
      expect(owner!.split(":")[1]).toBe(String(process.pid));
      const ttl = await client.pttl(leaseKey);
      expect(ttl).toBeGreaterThan(60_000);
      expect(ttl).toBeLessThanOrEqual(90_000);

      // The next interval ticks again under the same owner.
      await vi.advanceTimersByTimeAsync(45_000);
      await waitFor(() => expect(readyCalls.count).toBe(2));
      expect(await client.get(leaseKey)).toBe(owner);

      const [handler] = signalsEmitter.listeners("SIGTERM") as Array<() => Promise<void>>;
      // Let the second tick finish, so the release is the last lease call.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await handler();
      expect(await client.exists(leaseKey)).toBe(0);
      expect(vi.getTimerCount()).toBe(timers);
      await vi.advanceTimersByTimeAsync(90_000);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(readyCalls.count).toBe(2);
      expect(await client.exists(leaseKey)).toBe(0);
    }
  );

  // Catches: a lease lifetime under the 60 s floor for a short interval.
  it("keeps the lease for at least 60 s", { timeout: 60_000 }, async () => {
    const { connection } = repairConnection();
    initActiveRunRepairWorker({
      getConnection: () => connection,
      isEnabled: () => true,
      intervalMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await waitFor(async () => expect(await client.exists(leaseKey)).toBe(1));
    const ttl = await client.pttl(leaseKey);
    expect(ttl).toBeGreaterThan(55_000);
    expect(ttl).toBeLessThanOrEqual(60_000);
    const [handler] = signalsEmitter.listeners("SIGTERM") as Array<() => Promise<void>>;
    await handler();
  });

  // Catches: a shutdown that waits forever for a lease release that never answers.
  it("gives up on a hung release after 2 s, with one warning", { timeout: 60_000 }, async () => {
    // A client with no command timeout, so the paused release hangs instead of timing out.
    const hanging = createRedisClusterClient({ nodes: cluster.nodes });
    // Connected before the reader starts, so its readiness wait has nothing left to wait for.
    await hanging.ping();
    const ready = async () => {};
    try {
      initActiveRunRepairWorker({
        getConnection: () => ({ client: hanging, ready }),
        isEnabled: () => true,
        intervalMs: 1_000,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await waitFor(async () => expect(await client.exists(leaseKey)).toBe(1));
      // Let the tick finish before the lease's node stops taking writes.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      const slot = slotOf(leaseKey);
      const slots = (await client.cluster("SLOTS")) as unknown as Array<
        [number, number, [string, number]]
      >;
      const port = Number(slots.find(([start, end]) => slot >= start && slot <= end)![2][1]);
      const warn = vi.spyOn(logger, "warn");
      cluster.cli(port, "CLIENT", "PAUSE", "5000", "WRITE");
      try {
        const [handler] = signalsEmitter.listeners("SIGTERM") as Array<() => Promise<void>>;
        const started = Date.now();
        await handler();
        const elapsed = Date.now() - started;
        expect(elapsed).toBeGreaterThanOrEqual(1_900);
        expect(elapsed).toBeLessThan(4_000);
        expect(
          warn.mock.calls.filter(
            ([message]) => message === "Active run repair lease release timed out on shutdown"
          )
        ).toHaveLength(1);
      } finally {
        cluster.cli(port, "CLIENT", "UNPAUSE");
      }
    } finally {
      await hanging.quit();
    }
  });

  // Catches: a failed tick that stops the reader or goes unlogged.
  it("logs a failed tick and ticks again at the next interval", { timeout: 60_000 }, async () => {
    // The reader's user may not run scripts at first, so its lease call is refused.
    const user = `repair_${process.pid}`;
    const password = "repair-secret";
    for (const { port } of cluster.nodes) {
      cluster.cli(port, "ACL", "SETUSER", user, "on", `>${password}`, "~*", "&*", "+@all");
      cluster.cli(port, "ACL", "SETUSER", user, "-eval", "-evalsha");
    }
    try {
      const { connection, readyCalls } = repairConnection(`${user}:${password}@`);
      const warn = vi.spyOn(logger, "warn");
      initActiveRunRepairWorker({
        getConnection: () => connection,
        isEnabled: () => true,
        intervalMs: 1_000,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await waitFor(() =>
        expect(warn.mock.calls.map(([message]) => message)).toContain(
          "Active run repair tick failed"
        )
      );
      expect(await client.exists(leaseKey)).toBe(0);

      for (const { port } of cluster.nodes) {
        cluster.cli(port, "ACL", "SETUSER", user, "+eval", "+evalsha");
      }
      await vi.advanceTimersByTimeAsync(1_000);
      await waitFor(async () => expect(await client.exists(leaseKey)).toBe(1));
      expect(readyCalls.count).toBe(2);
      const [handler] = signalsEmitter.listeners("SIGTERM") as Array<() => Promise<void>>;
      await handler();
    } finally {
      for (const { port } of cluster.nodes) cluster.cli(port, "ACL", "DELUSER", user);
    }
  });
});
