import { createRedisClusterClient, type Cluster } from "@internal/redis";
import type * as RedisModule from "@internal/redis";
import {
  hasLocalRedisServer,
  slotOf,
  startLocalRedisCluster,
  type LocalRedisCluster,
} from "@internal/testcontainers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as SnapshotStoreConnectionModule from "~/v3/utils/snapshotStoreConnection.server";
import { activeRunRecordKey } from "../../../internal-packages/run-store/src/activeRunStore/keys.js";
import {
  buildActiveRunCreateInput,
  generation3RunId,
} from "../../../internal-packages/run-store/src/testFixtures/activeRunFixtures.js";

// A local cluster start and its first connections can take seconds on a loaded machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

// An observer: every connection the place makes, made by the real factory and returned as it is.
const made = vi.hoisted(() => [] as Array<{ options: any; connection: any }>);
vi.mock("~/v3/utils/snapshotStoreConnection.server", async (importOriginal) => {
  const actual = await importOriginal<typeof SnapshotStoreConnectionModule>();
  return {
    ...actual,
    createSnapshotConnection: (...args: Parameters<typeof actual.createSnapshotConnection>) => {
      const connection = actual.createSnapshotConnection(...args);
      made.push({ options: args[1], connection });
      return connection;
    },
  };
});

// An observer: every cluster client made in this file, made by the real factory and returned as it is.
const clusterClients = vi.hoisted(() => [] as Cluster[]);
vi.mock("@internal/redis", async (importOriginal) => {
  const actual = await importOriginal<typeof RedisModule>();
  return {
    ...actual,
    createRedisClusterClient: (...args: Parameters<typeof actual.createRedisClusterClient>) => {
      const client = actual.createRedisClusterClient(...args);
      clusterClients.push(client);
      return client;
    },
  };
});

describe("the MemoryDB run store place with no organisation enrolled", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    try {
      for (const { connection } of made.splice(0)) await connection.close();
    } finally {
      delete (globalThis as any).__trigger_singletons?.MemoryDbRunStore;
      vi.unstubAllEnvs();
    }
  });

  // Catches: building the place (which every process with the switch set does at boot, whatever
  // the organisation flags) making its cluster clients, whose reconnect guard arms two 250 ms
  // interval timers per process. With no organisation enrolled the run store's gate never invokes
  // the store, so building it is all that happens.
  it("builds no client and arms no timer until the store is first used", async () => {
    vi.resetModules();
    delete (globalThis as any).__trigger_singletons?.MemoryDbRunStore;
    made.length = 0;
    vi.stubEnv("RUN_ENGINE_MEMORYDB_RUN_STORE_ENABLED", "1");
    vi.stubEnv("RUN_OPS_SPLIT_ENABLED", "1");
    // Nothing listens here.
    vi.stubEnv("RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL", "redis://127.0.0.1:1");
    vi.stubEnv("RUN_OPS_DATABASE_URL", "postgresql://runops.invalid/new");
    vi.stubEnv("RUN_OPS_LEGACY_DATABASE_URL", "postgresql://runops.invalid/legacy");
    const place = await import("~/v3/memoryDbRunStore.server");
    clusterClients.length = 0;
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

    const store = place.memoryDbRunStore();
    const connection = place.memoryDbRunStoreConnection();
    expect(store).toBeDefined();
    expect(connection).toBeDefined();
    expect(made).toHaveLength(2);
    expect(setIntervalSpy.mock.calls.map(([, delay]) => delay)).toEqual([]);
    expect(clusterClients).toEqual([]);

    // The first use builds both clients, once, and they stay unconnected until a command.
    expect(store!.primaryReadClient).toBeDefined();
    expect(clusterClients).toHaveLength(2);
    expect(clusterClients.map((client) => client.status)).toEqual(["wait", "wait"]);
    expect(store!.primaryReadClient).toBe(store!.primaryReadClient);
    expect(typeof store!.findRun).toBe("function");
    expect(place.memoryDbRunStore()).toBe(store);
    // The repair reader's client is the store's primary client, not a second one.
    expect(connection!.client).toBe(clusterClients[0]);
    expect(place.memoryDbRunStoreConnection()!.client).toBe(clusterClients[0]);
    expect(clusterClients).toHaveLength(2);
  });
});

describe.skipIf(!hasLocalRedisServer())("the MemoryDB run store place on a local cluster", () => {
  let cluster: LocalRedisCluster;
  // The test's own client, for the slot map and for reading what the store wrote.
  let client: Cluster;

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
  });

  afterAll(async () => {
    await client?.quit();
    await cluster?.stop();
  });

  // Every connection the test's place made is closed before the next test and before the cluster
  // stops, so no store client keeps reconnecting to a cluster that is gone. A close that fails
  // leaves no other client open and the place and env still reset; the hook then fails with it.
  afterEach(async () => {
    const errors: unknown[] = [];
    try {
      for (const { connection } of made.splice(0)) {
        try {
          let client: Cluster | undefined;
          try {
            client = connection.getClient();
          } catch {
            // The test closed this connection itself.
          }
          await connection.close();
          if (!client) continue;
          const closed = client;
          // A closed client holds no node connection and schedules no reconnect. A client that was
          // ready ends in "close": close() disconnects again after its quit.
          await vi.waitFor(
            () => {
              expect(["close", "end"]).toContain(closed.status);
              expect(closed.nodes()).toHaveLength(0);
            },
            { timeout: 5_000 }
          );
        } catch (error) {
          errors.push(error);
        }
      }
    } finally {
      delete (globalThis as any).__trigger_singletons?.MemoryDbRunStore;
      vi.unstubAllEnvs();
    }
    if (errors.length > 0) throw new AggregateError(errors, "Closing the place's clients failed");
  });

  // The place as a process with the store configured builds it, on this cluster.
  async function freshPlace() {
    vi.resetModules();
    delete (globalThis as any).__trigger_singletons?.MemoryDbRunStore;
    made.length = 0;
    vi.stubEnv("RUN_ENGINE_MEMORYDB_RUN_STORE_ENABLED", "1");
    vi.stubEnv("RUN_OPS_SPLIT_ENABLED", "1");
    vi.stubEnv("RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL", `redis://127.0.0.1:${cluster.nodes[0].port}`);
    vi.stubEnv("RUN_OPS_DATABASE_URL", "postgresql://runops.invalid/new");
    vi.stubEnv("RUN_OPS_LEGACY_DATABASE_URL", "postgresql://runops.invalid/legacy");
    const place = await import("~/v3/memoryDbRunStore.server");
    const store = place.memoryDbRunStore();
    if (!store) throw new Error("the place built no store");
    return { place, store };
  }

  async function portOf(key: string): Promise<number> {
    const slot = slotOf(key);
    const slots = (await client.cluster("SLOTS")) as unknown as Array<
      [number, number, [string, number]]
    >;
    const range = slots.find(([start, end]) => slot >= start && slot <= end);
    if (!range) throw new Error(`no node serves slot ${slot}`);
    return Number(range[2][1]);
  }

  // A generation 3 run id whose record lives on the given node.
  async function runOn(port: number): Promise<string> {
    for (;;) {
      const runId = generation3RunId();
      if ((await portOf(activeRunRecordKey(runId))) === port) return runId;
    }
  }

  // Catches: a primary read, the feed's read or a snapshot read that waits for the replica client,
  // so a replica client that cannot connect stops primary-only work.
  it("a replica client that cannot connect stops only the reads sent to it", async () => {
    const { store } = await freshPlace();
    const replica = made.find((entry) => entry.options?.scaleReads === "slave")?.connection;
    expect(replica).toBeDefined();

    // The first use builds the store's clients. A create sends nothing to the replica client.
    const runId = generation3RunId();
    await store.createRun(buildActiveRunCreateInput(runId));
    // Closed before its first command: it never connects.
    await replica.close();
    expect((await store.findRunOnPrimary({ id: runId }))?.id).toBe(runId);
    const feed = await store.readRunForFeed(runId);
    expect(feed.kind).toBe("pending");
    expect(await store.findLatestExecutionSnapshot(runId)).toBeTruthy();

    const replicaRead: any = await store.findRun({ id: runId }).catch((error) => error);
    expect(replicaRead?.name).toBe("SnapshotReadUnavailableError");
  });

  // Catches: a store client that sends a command again after its connection closed before the
  // reply, so a write script that already ran runs twice, or a write whose outcome is unknown that
  // reads as a success.
  it("a command whose connection drops before its reply is not sent again", async () => {
    const { place, store } = await freshPlace();
    const connection = place.memoryDbRunStoreConnection()!;
    await connection.ready();
    const port = cluster.nodes[1].port;

    // (a) A create in flight when its connection is killed: unknown outcome, and never resent.
    // A first create on the node loads the script and passes the write check.
    await store.createRun(buildActiveRunCreateInput(await runOn(port)));
    const dropped = await runOn(port);
    cluster.cli(port, "CLIENT", "PAUSE", "3000", "WRITE");
    try {
      const create = store.createRun(buildActiveRunCreateInput(dropped)).then(
        () => undefined,
        (error) => error
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      cluster.cli(port, "CLIENT", "KILL", "TYPE", "normal", "SKIPME", "yes");
      const error: any = await create;
      expect(error?.name).toBe("SnapshotWriteUnavailableError");
      expect(error?.phase).toBe("finalize");
    } finally {
      cluster.cli(port, "CLIENT", "UNPAUSE");
    }
    // Wait past the cluster client's resend delay: nothing was sent again.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await client.exists(activeRunRecordKey(dropped))).toBe(0);
    // The client recovers: the next create on the node succeeds.
    const after = await runOn(port);
    await store.createRun(buildActiveRunCreateInput(after));
    expect(await client.exists(activeRunRecordKey(after))).toBe(1);

    // (b) A script that ran, whose reply never arrives (the node closes a client whose reply
    // exceeds its output buffer limit): it ran once.
    const counter = `{place_${after}}:counter`;
    const counterPort = await portOf(counter);
    const commands = connection.client as unknown as Record<
      string,
      (...args: Array<string | number>) => Promise<unknown>
    >;
    connection.client.defineCommand("placeTestIncrementWithLargeReply", {
      lua: "redis.call('INCR', KEYS[1]); return string.rep('x', 65536)",
    });
    cluster.cli(counterPort, "CONFIG", "SET", "client-output-buffer-limit", "normal 1kb 1kb 0");
    try {
      const reply = await commands.placeTestIncrementWithLargeReply(1, counter).then(
        () => "answered",
        (error: Error) => error.message
      );
      expect(reply).not.toBe("answered");
    } finally {
      cluster.cli(counterPort, "CONFIG", "SET", "client-output-buffer-limit", "normal 0 0 0");
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await client.get(counter)).toBe("1");
  });
});
