import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ArchiveRunStore,
  MEMORYDB_SHARD_KEY,
  type MemoryDbGate,
  RoutingRunStore,
  UnknownShardKey,
  type RunStore,
} from "@internal/run-store";
import { createRedisClusterClient } from "@internal/redis";
import { hasLocalRedisServer, startLocalRedisCluster } from "@internal/testcontainers";
import { generateRunOpsIdV2 } from "@trigger.dev/core/v3/isomorphic";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { buildArchiveRunStore, buildRunStore } from "~/v3/runStore.server";
import {
  buildActiveRunCreateInput,
  generation3RunId,
} from "../../../internal-packages/run-store/src/testFixtures/activeRunFixtures.js";

// Construction-only: buildRunStore wraps clients but never connects, so stub handles suffice. This
// asserts the wiring shape (compat router vs N-way router), not query behaviour.
const stub = () => ({}) as any;

const baseSplit = {
  splitEnabled: true as const,
  newWriter: stub(),
  newReplica: stub(),
  legacyWriter: stub(),
  legacyReplica: stub(),
  singleWriter: stub(),
  singleReplica: stub(),
};

describe("buildRunStore shard wiring", () => {
  it("split ON with no shards builds the two-store compat router", () => {
    const store = buildRunStore(baseSplit);
    expect(store).toBeInstanceOf(RoutingRunStore);
  });

  it("split ON with two shard descriptors builds the N-way router", () => {
    const store = buildRunStore({
      ...baseSplit,
      shards: [
        { key: "a", writer: stub(), replica: stub() },
        { key: "b", writer: stub(), replica: stub() },
      ],
    });
    expect(store).toBeInstanceOf(RoutingRunStore);
  });

  it("split OFF builds the single-store passthrough (not a router)", () => {
    const store = buildRunStore({
      splitEnabled: false,
      singleWriter: stub(),
      singleReplica: stub(),
    });
    expect(store).not.toBeInstanceOf(RoutingRunStore);
  });
});

// A gate that records which of its members were asked and answers the case's values.
function countingGate(calls: string[], bornHere: boolean, opens: boolean): MemoryDbGate {
  return {
    bornHere: () => {
      calls.push("bornHere");
      return bornHere;
    },
    organizationOpens: async () => {
      calls.push("organizationOpens");
      return opens;
    },
    archiveFlagsOn: async () => {
      calls.push("archiveFlagsOn");
      return false;
    },
  };
}

describe("buildRunStore MemoryDB slot", () => {
  const standIn = (calls: string[]) =>
    ({
      findRun: async () => {
        calls.push("findRun");
        return null;
      },
    }) as unknown as RunStore;

  // Catches: the memoryDbStore dep not registered, or registered under a key other than m.
  it("registers memoryDbStore under m, with or without configured shards", async () => {
    for (const shards of [undefined, [{ key: "a", writer: stub(), replica: stub() }]]) {
      const calls: string[] = [];
      const store = buildRunStore({
        ...baseSplit,
        shards,
        memoryDbStore: standIn(calls),
        memoryDbGate: countingGate([], false, false),
      });
      await store.findRun({ id: generateRunOpsIdV2(MEMORYDB_SHARD_KEY) });
      expect({ shards: shards?.length ?? 0, calls }).toEqual({
        shards: shards?.length ?? 0,
        calls: ["findRun"],
      });
    }
  });

  // Catches: the slot decorated, given an alias, or placed before the configured shards.
  it("registers memoryDbStore as passed: undecorated, unaliased, after the configured shards", async () => {
    const decorated: string[] = [];
    const leafRows = (key: string) =>
      ({
        findRuns: async () => (key === "shard:a" ? [{ id: "dup", from: "a" }] : []),
      }) as unknown as RunStore;
    const found = { id: "found" };
    const standIn = {
      findRun: async () => found,
      findRuns: async () => [{ id: "dup", from: "m" }],
    } as unknown as RunStore;

    const store = buildRunStore({
      ...baseSplit,
      shards: [{ key: "a", writer: stub(), replica: stub() }],
      decorateLeaf: (_leaf, route) => {
        decorated.push(route);
        return leafRows(route);
      },
      memoryDbStore: standIn,
      memoryDbGate: countingGate([], false, false),
    });

    expect(decorated).toEqual(["new", "legacy", "shard:a"]);
    expect(await store.findRun({ id: generateRunOpsIdV2(MEMORYDB_SHARD_KEY) })).toBe(found);
    // A merge keeps the row from the store last in precedence; an aliased store is not asked. The
    // generation 3 batch id opens the gate, so the id-less read also asks the store under m.
    expect(
      await store.findRuns({
        where: { status: "PENDING", batchId: generateRunOpsIdV2(MEMORYDB_SHARD_KEY) },
      })
    ).toEqual([{ id: "dup", from: "m" }]);
  });

  // Catches: a store under m registered when no memoryDbStore is passed.
  it("without memoryDbStore, a generation 3 id names an unconfigured key", () => {
    const store = buildRunStore(baseSplit);
    let thrown: unknown;
    try {
      store.findRun({ id: generateRunOpsIdV2(MEMORYDB_SHARD_KEY) });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(UnknownShardKey);
    expect((thrown as UnknownShardKey).shardKey).toBe("m");
  });

  // Leaf stores that answer an id-less findRuns, since the stub handles cannot query.
  const idlessStore = (gate: MemoryDbGate, withMemoryDb: boolean, calls: string[]) =>
    buildRunStore({
      ...baseSplit,
      decorateLeaf: () => ({ findRuns: async () => [] }) as unknown as RunStore,
      memoryDbStore: withMemoryDb
        ? ({
            findRuns: async () => {
              calls.push("m:findRuns");
              return [];
            },
          } as unknown as RunStore)
        : undefined,
      memoryDbGate: gate,
    });

  // Catches: buildRunStore not passing memoryDbGate to the router.
  it("passes memoryDbGate to the router, which asks it only with a store under m", async () => {
    const opened: string[] = [];
    await idlessStore(countingGate(opened, false, true), true, opened).findRuns({
      where: { status: "PENDING" },
    });
    expect(opened).toEqual(["bornHere", "organizationOpens", "m:findRuns"]);

    const closed: string[] = [];
    await idlessStore(countingGate(closed, false, false), true, closed).findRuns({
      where: { status: "PENDING" },
    });
    expect(closed).toEqual(["bornHere", "organizationOpens"]);

    const noStore: string[] = [];
    await idlessStore(countingGate(noStore, true, true), false, noStore).findRuns({
      where: { status: "PENDING" },
    });
    expect(noStore).toEqual([]);
  });

  // Catches: a store under m registered with no gate, joining every id-less fan-out.
  it("refuses memoryDbStore without memoryDbGate", () => {
    expect(() => buildRunStore({ ...baseSplit, memoryDbStore: standIn([]) })).toThrow(
      /memoryDbStore.*memoryDbGate/
    );
  });

  // A fresh runStore singleton built under the given run-ops URLs, over stub database handles.
  async function freshSingleton(
    runOpsUrl: string | undefined,
    settings: Record<string, string | undefined> = {}
  ) {
    vi.resetModules();
    const singletons = (globalThis as any).__trigger_singletons ?? {};
    delete singletons.RunStore;
    delete singletons.RunStoreMemoryDbRegistration;
    delete singletons.MemoryDbRunStore;
    vi.stubEnv("RUN_OPS_DATABASE_URL", runOpsUrl);
    vi.stubEnv("RUN_OPS_LEGACY_DATABASE_URL", runOpsUrl);
    vi.stubEnv("RUN_OPS_SHARDS", undefined);
    vi.stubEnv("RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL", undefined);
    vi.stubEnv("RUN_ENGINE_WAITPOINT_STORE_REDIS_URL", undefined);
    vi.stubEnv("RUN_ENGINE_MEMORYDB_RUN_STORE_ENABLED", undefined);
    for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
    vi.doMock("~/db.server", () => ({
      prisma: stub(),
      $replica: stub(),
      runOpsNewPrismaClient: stub(),
      runOpsNewReplicaClient: stub(),
      runOpsLegacyPrisma: stub(),
      runOpsLegacyReplica: stub(),
      runOpsShardHandles: [],
    }));
    return import("~/v3/runStore.server");
  }

  // This file's top-level import built the snapshot and waitpoint singletons from the shell's
  // environment, and freshSingleton's stubbed URLs cannot replace a singleton already built. A
  // waitpoint URL in the shell would wrap every runStore singleton in the waitpoint result store, so
  // each case starts without them; a case that needs the snapshot runtime seeds it.
  beforeEach(async () => {
    const singletons = (globalThis as any).__trigger_singletons ?? {};
    delete singletons.SnapshotStoreRuntime;
    await singletons.WaitpointStoreConnection?.close();
    delete singletons.WaitpointStoreConnection;
  });

  afterEach(() => {
    vi.doUnmock("~/db.server");
    vi.doUnmock("~/v3/memoryDbRunStore.server");
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // Catches: either branch of the singleton reporting a store under m that its deps do not carry.
  it.each([
    ["split on", "postgresql://runops.invalid/db", "RoutingRunStore"],
    ["split off", undefined, "PostgresRunStore"],
  ])("the singleton built with %s registers no store under m", async (_name, url, store) => {
    const module = await freshSingleton(url);
    expect(module.runStore.constructor.name).toBe(store);
    expect(module.memoryDbStoreRegistered()).toBe(false);
  });

  // Catches: the singleton's split dependencies not carrying the store the MemoryDB place returns.
  it("the singleton's split dependencies pass the store the MemoryDB place returns", async () => {
    const marker = {} as unknown as RunStore;
    vi.doMock("~/v3/memoryDbRunStore.server", () => ({ memoryDbRunStore: () => marker }));
    const module = await freshSingleton(undefined);
    expect(module.runStore.constructor.name).toBe("PostgresRunStore");
    const deps = module.splitRunStoreDeps({
      newWriter: stub(),
      newReplica: stub(),
      legacyWriter: stub(),
      legacyReplica: stub(),
      shardHandles: [],
    });
    expect(deps.memoryDbStore).toBe(marker);
    expect(deps.memoryDbGate).toBeDefined();
  });

  // Catches: a place that builds a store per call, registers one without its opt-in switch, split
  // mode, the snapshot URL or a run-ops URL, opens a socket when built, or reaches the routing as a
  // decorated copy.
  it("the singleton registers the MemoryDB place's store: one per process, unconnected, undecorated", async () => {
    let connections = 0;
    const server = net.createServer((socket) => {
      connections++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const snapshotUrl = `redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    const runOpsUrl = "postgresql://runops.invalid/db";
    (globalThis as any).__trigger_singletons ??= {};
    const singletons = (globalThis as any).__trigger_singletons;
    // The snapshot store runtime the singleton reads, seeded so its decorate is a spy.
    const decorate = vi.fn((leaf: RunStore) => leaf);
    singletons.SnapshotStoreRuntime = { decorate };
    try {
      const module = await freshSingleton(runOpsUrl, {
        RUN_ENGINE_MEMORYDB_RUN_STORE_ENABLED: "1",
        RUN_OPS_SPLIT_ENABLED: "1",
        RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: snapshotUrl,
      });
      const place = await import("~/v3/memoryDbRunStore.server");
      const store = place.memoryDbRunStore();
      expect(store?.constructor.name).toBe("ActiveRunStore");
      expect(place.memoryDbRunStore()).toBe(store);
      expect(place.memoryDbRunStoreConnection()).toBeDefined();
      expect(module.runStore.constructor.name).toBe("RoutingRunStore");
      expect(module.memoryDbStoreRegistered()).toBe(true);
      const deps = module.splitRunStoreDeps({
        newWriter: stub(),
        newReplica: stub(),
        legacyWriter: stub(),
        legacyReplica: stub(),
        shardHandles: [],
      });
      expect(deps.memoryDbStore).toBe(store);
      await sleep(500);
      expect(connections).toBe(0);

      expect(decorate).toHaveBeenCalled();
      expect(decorate.mock.calls.filter(([leaf]) => leaf === store)).toEqual([]);

      // Catches: a place built again in the same process (as here, after its singleton is reset)
      // registering the refused-write counter a second time on the process's metrics register. The
      // place builds its store on first use, so each store is touched to build it.
      expect(store!.primaryReadClient).toBeDefined();
      await freshSingleton(runOpsUrl, {
        RUN_ENGINE_MEMORYDB_RUN_STORE_ENABLED: "1",
        RUN_OPS_SPLIT_ENABLED: "1",
        RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: snapshotUrl,
      });
      const rebuilt = (await import("~/v3/memoryDbRunStore.server")).memoryDbRunStore();
      expect(rebuilt?.constructor.name).toBe("ActiveRunStore");
      expect(rebuilt).not.toBe(store);
      expect(rebuilt!.primaryReadClient).toBeDefined();
    } finally {
      delete singletons.SnapshotStoreRuntime;
      delete singletons.MemoryDbRunStore;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // The deployed services already have split mode and the three URLs: without the switch, nothing
    // registers.
    const on = { RUN_ENGINE_MEMORYDB_RUN_STORE_ENABLED: "1" };
    for (const [missing, settings, url] of [
      [
        "the opt-in switch",
        { RUN_OPS_SPLIT_ENABLED: "1", RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: snapshotUrl },
        runOpsUrl,
      ],
      [
        "the opt-in switch set to 0",
        {
          RUN_ENGINE_MEMORYDB_RUN_STORE_ENABLED: "0",
          RUN_OPS_SPLIT_ENABLED: "1",
          RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: snapshotUrl,
        },
        runOpsUrl,
      ],
      [
        "split mode",
        { ...on, RUN_OPS_SPLIT_ENABLED: "0", RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: snapshotUrl },
        runOpsUrl,
      ],
      ["the snapshot URL", { ...on, RUN_OPS_SPLIT_ENABLED: "1" }, runOpsUrl],
      [
        "the legacy run-ops URL",
        {
          ...on,
          RUN_OPS_SPLIT_ENABLED: "1",
          RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: snapshotUrl,
          RUN_OPS_LEGACY_DATABASE_URL: undefined,
        },
        runOpsUrl,
      ],
      [
        "the new run-ops URL",
        {
          ...on,
          RUN_OPS_SPLIT_ENABLED: "1",
          RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: snapshotUrl,
          RUN_OPS_DATABASE_URL: undefined,
        },
        runOpsUrl,
      ],
    ] as const) {
      singletons.SnapshotStoreRuntime = { decorate: (leaf: RunStore) => leaf };
      const module = await freshSingleton(url, settings);
      const place = await import("~/v3/memoryDbRunStore.server");
      expect(place.memoryDbRunStore(), missing).toBeUndefined();
      expect(place.memoryDbRunStoreConnection(), missing).toBeUndefined();
      expect(module.memoryDbStoreRegistered(), missing).toBe(false);
      delete singletons.MemoryDbRunStore;
      delete singletons.SnapshotStoreRuntime;
    }
  });
  // Catches: a routing that sends a generation 3 id anywhere but the place's store, so a run that
  // store wrote is not read back from MemoryDB through the singleton.
  it.skipIf(!hasLocalRedisServer())(
    "the singleton reads a run the MemoryDB place's store wrote, from MemoryDB",
    { timeout: 60_000 },
    async () => {
      const cluster = await startLocalRedisCluster();
      const probe = createRedisClusterClient({ nodes: cluster.nodes });
      (globalThis as any).__trigger_singletons ??= {};
      const singletons = (globalThis as any).__trigger_singletons;
      singletons.SnapshotStoreRuntime = { decorate: (leaf: RunStore) => leaf };
      try {
        const deadline = Date.now() + 30_000;
        for (;;) {
          try {
            await probe.set("{probe}ready", "1");
            break;
          } catch (error) {
            if (Date.now() > deadline) throw error;
            await sleep(100);
          }
        }
        const module = await freshSingleton("postgresql://runops.invalid/db", {
          RUN_ENGINE_MEMORYDB_RUN_STORE_ENABLED: "1",
          RUN_OPS_SPLIT_ENABLED: "1",
          RUN_ENGINE_SNAPSHOT_STORE_REDIS_URL: `redis://127.0.0.1:${cluster.nodes[0].port}`,
        });
        const place = await import("~/v3/memoryDbRunStore.server");
        const store = place.memoryDbRunStore()!;
        const runId = generation3RunId();
        await store.createRun(buildActiveRunCreateInput(runId));

        const read = await module.runStore.findRun({ id: runId });
        expect(read?.id).toBe(runId);
        expect(read?.friendlyId).toBe(`run_${runId}`);
        expect(await module.runStore.findRun({ id: generation3RunId() })).toBeNull();
      } finally {
        delete singletons.SnapshotStoreRuntime;
        delete singletons.MemoryDbRunStore;
        await probe.quit();
        await cluster.stop();
      }
    }
  );
});

describe("buildArchiveRunStore", () => {
  // A client whose run delegate records "<label>.<method>" for each call and answers a fixed row.
  function fakeClient(label: string, calls: string[]) {
    const answers: Record<string, unknown> = {
      findFirst: { id: "run_1" },
      findFirstOrThrow: { id: "run_1" },
      findMany: [{ id: "run_1" }],
      update: { updatedAt: new Date(0) },
      updateMany: { count: 1 },
    };
    const taskRun = Object.fromEntries(
      Object.entries(answers).map(([method, answer]) => [
        method,
        async () => {
          calls.push(`${label}.${method}`);
          return answer;
        },
      ])
    );
    return { taskRun } as never;
  }

  function build() {
    const calls: string[] = [];
    const store = buildArchiveRunStore({
      writer: fakeClient("writer", calls),
      replica: fakeClient("replica", calls),
    });
    return { store, calls, tx: fakeClient("tx", calls) };
  }

  const where = { id: "run_1" };
  const metadata = {
    metadata: "{}",
    metadataVersion: { increment: 1 },
    updatedAt: new Date(0),
  };
  const changes: Record<
    string,
    { call: (store: RunStore, tx?: never) => Promise<unknown>; method: string }
  > = {
    pushTags: {
      call: (s, tx) => s.pushTags("run_1", ["a"], { runtimeEnvironmentId: "env_1" }, tx),
      method: "update",
    },
    recordBulkActionMembership: {
      call: (s, tx) => s.recordBulkActionMembership("run_1", "bulk_1", tx),
      method: "update",
    },
    "updateMetadata with a version": {
      call: (s, tx) => s.updateMetadata("run_1", metadata, { expectedMetadataVersion: 1 }, tx),
      method: "updateMany",
    },
    "updateMetadata with no version": {
      call: (s, tx) => s.updateMetadata("run_1", metadata, {}, tx),
      method: "update",
    },
    "clearIdempotencyKey by id": {
      call: (s, tx) =>
        s.clearIdempotencyKey({ byId: { runId: "run_1", idempotencyKey: "key_1" } }, tx),
      method: "updateMany",
    },
    "clearIdempotencyKey by predicate": {
      call: (s, tx) =>
        s.clearIdempotencyKey(
          {
            byPredicate: {
              idempotencyKey: "key_1",
              taskIdentifier: "task_1",
              runtimeEnvironmentId: "env_1",
            },
          },
          tx
        ),
      method: "updateMany",
    },
    "clearIdempotencyKey by public ids": {
      call: (s, tx) => s.clearIdempotencyKey({ byFriendlyIds: ["run_1"] }, tx),
      method: "updateMany",
    },
  };

  // Catches: the pair passed in the wrong order, or the builder returning another store.
  it("builds the archive store, whose reads reach the replica and no other client", async () => {
    const { store, calls } = build();
    expect(store).toBeInstanceOf(ArchiveRunStore);
    await store.findRun(where);
    await store.findRunOrThrow(where);
    await store.findRuns({ where });
    await store.findRunsByIds(["run_1"]);
    expect(calls).toEqual([
      "replica.findFirst",
      "replica.findFirstOrThrow",
      "replica.findMany",
      "replica.findMany",
    ]);
  });

  // Catches: a primary read, or a read given the store's own primary client, landing on the replica.
  it("reads on the primary, and with its primaryReadClient, reach the writer only", async () => {
    const { store, calls } = build();
    await store.findRunOnPrimary(where);
    await store.findRun(where, store.primaryReadClient);
    await store.findRuns({ where }, store.primaryReadClient);
    expect(calls).toEqual(["writer.findFirst", "writer.findFirst", "writer.findMany"]);
  });

  for (const [name, change] of Object.entries(changes)) {
    // Catches: a change sent to the replica, or to the caller's transaction instead of the archive's writer.
    it(`${name} reaches the writer only, with or without a caller's transaction`, async () => {
      const { store, calls, tx } = build();
      await change.call(store);
      await change.call(store, tx);
      expect(calls).toEqual([`writer.${change.method}`, `writer.${change.method}`]);
    });
  }

  // Catches: an operation the archive does not serve reaching either client.
  it("createRun reaches neither client", async () => {
    const { store, calls } = build();
    await expect(store.createRun({} as never)).rejects.toThrow("createRun");
    expect(calls).toEqual([]);
  });
});
