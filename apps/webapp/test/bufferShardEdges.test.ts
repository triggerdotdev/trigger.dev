import { describe, expect, it, vi } from "vitest";

vi.mock("~/env.server", () => ({ env: {} }));
vi.mock("~/v3/objectStore.server", () => ({}));
vi.mock("~/services/logger.server", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}));
vi.mock("~/services/rateLimiter.server", () => ({ RateLimiter: class {} }));
vi.mock("~/services/signals.server", () => ({ signalsEmitter: { on: () => {} } }));
vi.mock("~/v3/buffer/bufferWindowTrigger.server", () => ({ BufferWindowTrigger: class {} }));

import { WINDOW_BYTE_CAP, type BufferItem } from "~/v3/buffer/bufferItem.server";
import type { BufferStore } from "~/v3/buffer/bufferStore.server";
import { env } from "~/env.server";
import { BufferHeldTotals } from "~/v3/buffer/bufferHeld.server";
import { BufferShard, type LoggedWindow } from "~/v3/buffer/bufferShard.server";
import { BufferSweeper } from "~/v3/buffer/bufferSweeper.server";
import { adoptShardLayout, shardOf, ShardMap } from "~/v3/buffer/bufferShardMap.server";
import type { BufferObjectStoreClient as ObjectStoreClient } from "~/v3/buffer/bufferObjectStoreClient.server";

/** Conditional writes over a Map, like S3 (as in bufferShard.test.ts). */
function memoryStore(clock = { now: () => Date.now() }) {
  const objects = new Map<string, { body: string; etag: string; at: number }>();
  let etags = 0;
  const put = (key: string, body: string) => {
    const etag = `"${++etags}"`;
    objects.set(key, { body, etag, at: clock.now() });
    return { etag };
  };
  const text = (body: Uint8Array) => new TextDecoder().decode(body);
  const client = {
    async putObject(key: string, body: string) {
      put(key, body);
      return key;
    },
    async putObjectIfAbsent(key: string, body: Uint8Array) {
      if (objects.has(key)) return "exists";
      put(key, text(body));
      return "created";
    },
    async getObjectIfExists(key: string) {
      return objects.get(key)?.body;
    },
    async getObjectWithEtag(key: string) {
      return objects.get(key);
    },
    async putObjectConditional(key: string, body: Uint8Array, _type: string, ifMatch?: string) {
      const current = objects.get(key);
      if (ifMatch === undefined ? current : current?.etag !== ifMatch) return "conflict";
      return put(key, text(body));
    },
    async deleteObject(key: string) {
      objects.delete(key);
    },
    async listObjects(prefix: string) {
      return [...objects.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([key, o]) => ({ key, lastModified: o.at }));
    },
  } as unknown as ObjectStoreClient;
  const store: BufferStore = {
    client,
    key: (path) => `b/${path}`,
    pathOf: (key) => key.slice(2),
  };
  return Object.assign(store, { objects });
}
type Store = ReturnType<typeof memoryStore>;

const item = (n: number, extra: Partial<BufferItem> = {}): BufferItem => ({
  envId: "env",
  task: "t",
  bufferKey: "k",
  data: JSON.stringify(`item_${n}`),
  dataType: "application/json",
  at: Date.now(),
  maxItems: 3,
  maxDelayMs: 60_000,
  ...extra,
});
const idOf = (it: BufferItem) => JSON.parse(it.data!) as string;
const idsIn = (windows: Iterable<{ items: { item: BufferItem }[] }>) =>
  [...windows].flatMap((w) => w.items.filter(Boolean).map(({ item }) => idOf(item)));

function owner(store: BufferStore, id: string, epoch: number, shard = 0, map?: () => ShardMap) {
  const s = new BufferShard(shard, store, id, epoch, map);
  s.leaseExpiresAt = Number.POSITIVE_INFINITY;
  return s;
}

const putWal = (store: Store, instance: string, seq: number, items: BufferItem[]) =>
  store.client.putObject(
    store.key(`wal/${instance}/${seq}`),
    JSON.stringify({ instance, seq, items }),
    "application/json"
  );

/** Reads `wal/<instance>/` into the shard as the consumer does: observe, route by map, advance. */
async function read(store: Store, shard: BufferShard, instance = "w", map?: () => ShardMap) {
  for (;;) {
    const seq = shard.cursor(instance) + 1;
    const body = await store.client.getObjectIfExists(store.key(`wal/${instance}/${seq}`));
    if (!body) return shard.readEnd(instance);
    const items = (JSON.parse(body) as { items: BufferItem[] }).items;
    shard.observe(instance, seq, Math.max(...items.map((i) => i.at)));
    items.forEach((it, i) => {
      if (!map || map().shardOf(it) === shard.id) shard.receive(it, [instance, seq, i]);
    });
    shard.advance(instance, seq);
  }
}

/** Seals everything still open and logs it; returns the ids of every untriggered item. */
async function flush(shard: BufferShard, writers: string[] = ["w"]) {
  shard.closeDue(Number.MAX_SAFE_INTEGER);
  expect(await shard.writeLog(Date.now(), 0, writers)).toBe(true);
  return idsIn(shard.untriggered.values() as Iterable<LoggedWindow>);
}

function keyWhere(pred: (k: string) => boolean) {
  for (let i = 0; ; i++) if (pred(`k${i}`)) return `k${i}`;
}
const shardFor = (bufferKey: string, count: number) =>
  shardOf({ envId: "env", task: "t", bufferKey }, count);

describe("sweeping a large WAL backlog", () => {
  // Catches: one writer's object timestamps spread into Math.max, which throws past the
  // engine's argument limit, so a big backlog can never be swept.
  it("sweeps 200,000 WAL objects of one writer", async () => {
    const store = memoryStore();
    const n = 200_000;
    const at = Date.now();
    for (let seq = 1; seq <= n; seq++) {
      store.objects.set(`b/wal/w/${seq}`, { body: "{}", etag: `"w${seq}"`, at });
    }
    store.objects.set("b/reg/w", { body: "{}", etag: '"r"', at });
    store.objects.set("b/shard/0/snap/1", {
      body: JSON.stringify({ n: 1, epoch: 1, cursors: { w: n }, retired: [] }),
      etag: '"s"',
      at,
    });
    const result = await new BufferSweeper(store, 1).sweep(at);
    expect(result.deleted.wal).toBe(n);
  });
});

describe("restoring a log tail with two handoffs", () => {
  // Catches: a restore that remembers only the last handoff in its log tail redoing the earlier
  // one and overwriting its published object with an empty window list.
  it("keeps every handoff in the log tail handed off, and never rewrites a published one", async () => {
    const store = memoryStore();
    const F1 = Date.now() - 30 * 60_000;
    const F2 = Date.now() - 15 * 60_000;
    const map = () =>
      new ShardMap(
        [
          { count: 1, from: 0 },
          { count: 2, from: F1 },
          { count: 4, from: F2 },
        ],
        Date.now()
      );
    const move = keyWhere((k) => shardFor(k, 2) === 1);
    const stay = keyWhere((k) => shardFor(k, 4) === 0);

    const a = owner(store, "a", 1, 0, map);
    await a.restore(["w"]);
    await putWal(store, "w", 1, [item(1, { bufferKey: move, at: F1 - 500 })]);
    await read(store, a, "w", map);
    await a.maybeSnapshot(Date.now(), 0, true); // holds item_1's open window

    // Both epochs are read, then both handoffs committed and published; no snapshot lands after.
    await putWal(store, "w", 2, [item(2, { bufferKey: stay, at: F1 + 3_000 })]);
    await putWal(store, "w", 3, [item(3, { bufferKey: stay, at: F2 + 3_000 })]);
    await read(store, a, "w", map);
    expect(await a.writeLog(Date.now(), 0, ["w"])).toBe(true);
    await a.publishHandoff();
    a.readEnd("w");
    expect(await a.writeLog(Date.now(), 0, ["w"])).toBe(true);
    await a.publishHandoff();
    const original = store.objects.get("b/shard/0/handoff/1")!.body;
    expect(idsIn(JSON.parse(original).windows)).toEqual(["item_1"]);

    // A crashes; B restores from the snapshot plus both handoff entries and runs on.
    const b = owner(store, "b", 2, 0, map);
    await b.restore(["w"]);
    await read(store, b, "w", map);
    for (let i = 0; i < 2; i++) {
      expect(await b.writeLog(Date.now(), 0, ["w"])).toBe(true);
      await b.publishHandoff();
      b.readEnd("w");
    }
    const after = JSON.parse(store.objects.get("b/shard/0/handoff/1")!.body);
    expect(idsIn(after.windows)).toEqual(["item_1"]);
  });
});

describe("unlisted writer with a triggered window", () => {
  // Catches: a restore not listing a writer whose window the old owner sealed and triggered
  // re-reading that writer later and running its items in a second window.
  it("runs an unlisted writer's triggered items once", async () => {
    const store = memoryStore();
    const a = owner(store, "a", 1);
    await a.restore(["w"]);
    a.readEnd("w");
    await a.maybeSnapshot(Date.now(), 0, true); // before writer x exists

    [1, 2, 3].forEach((n, i) => a.receive(item(n), ["x", 1, i]));
    a.advance("x", 1);
    expect(await a.writeLog(Date.now(), 0)).toBe(true);
    const [sealed] = [...a.untriggered.values()];
    a.markTriggered(sealed!.id);
    expect(await a.writeLog(Date.now() + 10_000, 0)).toBe(true); // logs it triggered

    const b = owner(store, "b", 2);
    await b.restore(["w"]);
    b.readEnd("w");
    [1, 2, 3].forEach((n, i) => b.receive(item(n), ["x", 1, i]));
    b.advance("x", 1);
    b.readEnd("x");
    expect(await flush(b, ["w", "x"])).toEqual([]);
  });
});

describe("held caps with a lagging consumer", () => {
  // Catches: accepted counts dropped by any newer consumer report, even one from a consumer
  // that hasn't read those items yet, so the held caps stop holding during a backlog.
  it("keeps counting accepted items a fresh report hasn't read", async () => {
    Object.assign(env, {
      BUFFERED_TASKS_MAX_HELD_WINDOWS_PER_ENV: 100,
      BUFFERED_TASKS_MAX_HELD_ITEMS_PER_ENV: 1_000,
    });
    const store = memoryStore();
    await adoptShardLayout(store, 1);
    const totals = new BufferHeldTotals(store);
    const refresh = () => (totals as unknown as { refresh(): Promise<void> }).refresh();
    const tick = () => new Promise((r) => setTimeout(r, 3));
    for (let cycle = 0; cycle < 5; cycle++) {
      totals.accepted("env", 99);
      await tick();
      await refresh();
      await tick();
      // Heartbeats still land; WAL reads fail, so the consumer holds nothing and lags.
      await store.client.putObject(
        store.key("consumers/c1"),
        JSON.stringify({ id: "c1", at: Date.now(), held: {}, shards: [0], lagMs: 60_000 }),
        "application/json"
      );
      await tick();
      await refresh();
    }
    expect(totals.over("env")).toEqual({ cap: "windows", limit: 100 });
  });
});

describe("snapshot packing of custom TTLs", () => {
  // Catches: a 1s idempotency TTL stretched to almost 2s by rounding in the snapshot, dropping
  // a new use of the key after it expired.
  it("keeps a key's exact expiry across a snapshot", async () => {
    const store = memoryStore();
    const t0 = Date.now();
    const a = owner(store, "a", 1);
    await a.restore(["w"]);
    a.receive(item(1, { at: t0, idem: "k", idemTtlMs: 1_000 }), ["w", 1, 0]);
    a.advance("w", 1);
    a.readEnd("w");
    await a.maybeSnapshot(t0 + 999, 0, true);

    const b = owner(store, "b", 2);
    await b.restore(["w"]);
    b.receive(item(2, { at: t0 + 1_100, idem: "k", idemTtlMs: 1_000 }), ["w", 2, 0]);
    b.advance("w", 2);
    b.readEnd("w");
    expect((await flush(b)).sort()).toEqual(["item_1", "item_2"]);
  });
});

describe("a log tail longer than the restore budget", () => {
  // Catches: a restore that reads a long log tail, gives up at 60s and leaves nothing behind, so
  // every later owner repeats the same failure and the shard never runs again.
  it("lets a later owner restore a tail that took over the budget to read", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const store = memoryStore();
      const a = owner(store, "a", 1);
      await a.restore(["w"]);
      a.readEnd("w");
      await a.maybeSnapshot(Date.now(), 0, true); // snap/1
      // 61 entries after the snapshot (snapshot PUTs were failing).
      for (let n = 2; n <= 62; n++) {
        await store.client.putObject(
          store.key(`shard/0/log/${n}`),
          JSON.stringify({ epoch: 1, owner: "a", sealed: [], triggered: [] }),
          "application/json"
        );
      }
      // Each log GET takes 1s.
      const get = store.client.getObjectIfExists.bind(store.client);
      (store.client as { getObjectIfExists: unknown }).getObjectIfExists = async (k: string) => {
        if (k.includes("/log/")) vi.setSystemTime(Date.now() + 1_000);
        return get(k);
      };

      const results = [];
      for (const [id, epoch] of [
        ["b", 2],
        ["c", 3],
      ] as const) {
        results.push(
          await owner(store, id, epoch)
            .restore(["w"])
            .then(
              () => "ok",
              (e: Error) => e.message
            )
        );
      }
      expect(results).toContain("ok");
    } finally {
      vi.useRealTimers();
    }
  });
});

const putLease = (store: Store, shard: number, epoch: number) =>
  store.client.putObject(
    store.key(`shard/${shard}/lease`),
    JSON.stringify({ owner: `o${epoch}`, epoch, expiresAt: Date.now() + 60_000 }),
    "application/json"
  );

describe("S1 snapshot overwrite at the same log position", () => {
  // Catches: an old owner's late snap/<n> PUT replacing the version the new owner restored from,
  // so the sweeper deletes WAL the new owner hasn't read and its item is never delivered.
  it("keeps the WAL a successor restored from an overwritten snapshot still needs", async () => {
    const store = memoryStore();
    await putLease(store, 0, 1);
    const a = owner(store, "a", 1);
    await a.restore(["w"]);
    a.readEnd("w");
    await a.maybeSnapshot(Date.now(), 0, true); // snap/1, no cursor for w

    await putWal(store, "w", 1, [item(1)]);
    await read(store, a); // item_1 in an open window, cursor 1

    // A's next snap/1 PUT is delayed past its lease.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const original = store.client.putObject.bind(store.client);
    (store.client as { putObject: unknown }).putObject = async (
      k: string,
      b: string,
      t: string
    ) => {
      if (k.includes("/snap/")) await gate;
      return original(k, b, t);
    };
    const late = a.maybeSnapshot(Date.now(), 0, true);
    (store.client as { putObject: unknown }).putObject = original;

    await putLease(store, 0, 2);
    const b = owner(store, "b", 2);
    await b.restore(["w"]);
    expect(b.cursor("w")).toBe(0);
    release();
    await late;

    await new BufferSweeper(store, 1).sweep(Date.now());
    await read(store, b);
    expect(await flush(b)).toContain("item_1");
  });

  // Catches: a snapshot started after the lease ran out still being written.
  it("writes no snapshot once its lease has run out", async () => {
    const store = memoryStore();
    const a = owner(store, "a", 1);
    await a.restore(["w"]);
    a.readEnd("w");
    a.leaseExpiresAt = Date.now() - 1;
    await a.maybeSnapshot(Date.now(), 0, true);
    expect([...store.objects.keys()].filter((k) => k.includes("/snap/"))).toEqual([]);
  });
});

describe("S2 catching up across two epochs", () => {
  // Catches: a source shard that reads past two shard-map epochs before its first handoff
  // starting the second epoch's new shard after an item that belongs to it.
  it("starts the second epoch's shard before its first item when both epochs are read at once", async () => {
    const store = memoryStore();
    const F1 = Date.now() - 30 * 60_000;
    const F2 = Date.now() - 15 * 60_000;
    const map = () =>
      new ShardMap(
        [
          { count: 1, from: 0 },
          { count: 2, from: F1 },
          { count: 4, from: F2 },
        ],
        Date.now()
      );
    const key = keyWhere((k) => shardFor(k, 4) === 2); // shard 0 at epoch 1, shard 2 at epoch 2

    const src = owner(store, "a", 1, 0, map);
    await src.restore(["w"]);
    await putWal(store, "w", 1, [item(1, { bufferKey: key, at: F1 + 3_000 })]);
    await putWal(store, "w", 2, [item(2, { bufferKey: key, at: F2 + 3_000 })]);
    await read(store, src, "w", map);

    expect(await src.writeLog(Date.now(), 0, ["w"])).toBe(true);
    await src.publishHandoff(); // epoch 1
    src.readEnd("w"); // the consumer's next 404
    expect(await src.writeLog(Date.now(), 0, ["w"])).toBe(true);
    await src.publishHandoff(); // epoch 2

    const handoff2 = JSON.parse(store.objects.get("b/shard/0/handoff/2")!.body) as {
      cursors: Record<string, number>;
    };
    expect(handoff2.cursors.w).toBe(1);

    const dst = owner(store, "b", 1, 2, map);
    await dst.restore(["w"]);
    await read(store, dst, "w", map);
    expect((await flush(dst)).sort()).toEqual(["item_1", "item_2"]);
  });
});

describe("S12 handoff objects", () => {
  // Catches: a published handoff (item payloads inline) kept forever after both shards
  // have moved past it.
  it("sweeps a handoff once its source and destination have snapshots past it", async () => {
    const store = memoryStore();
    const F1 = Date.now() - 30 * 60_000;
    const map = () =>
      new ShardMap(
        [
          { count: 1, from: 0 },
          { count: 2, from: F1 },
        ],
        Date.now()
      );
    const move = keyWhere((k) => shardFor(k, 2) === 1);
    const stay = keyWhere((k) => shardFor(k, 2) === 0);
    await store.client.putObject(store.key("reg/w"), "{}", "application/json");

    const src = owner(store, "a", 1, 0, map);
    await src.restore(["w"]);
    await putWal(store, "w", 1, [item(1, { bufferKey: move, at: F1 - 500 })]);
    await putWal(store, "w", 2, [item(2, { bufferKey: stay, at: F1 + 3_000 })]);
    await read(store, src, "w", map);
    await src.maybeSnapshot(Date.now(), 0, true); // from before the handoff
    expect(await src.writeLog(Date.now(), 0, ["w"])).toBe(true);
    await src.publishHandoff();
    expect(store.objects.has("b/shard/0/handoff/1")).toBe(true);

    const dst = owner(store, "b", 1, 1, map);
    await dst.restore(["w"]);
    await read(store, dst, "w", map);
    expect(await flush(dst)).toEqual(["item_1"]);
    for (const w of [...dst.untriggered.values()]) dst.markTriggered(w.id);
    expect(await dst.writeLog(Date.now() + 10_000, 0, ["w"])).toBe(true);
    // Before the source snapshots past its handoff, a restore of it would publish it again.
    await dst.maybeSnapshot(Date.now(), 0, true);
    await new BufferSweeper(store, 2).sweep(Date.now() + 365 * 24 * 60 * 60_000);
    expect(store.objects.has("b/shard/0/handoff/1")).toBe(true);

    for (const w of [...src.untriggered.values()]) src.markTriggered(w.id);
    src.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await src.writeLog(Date.now() + 10_000, 0, ["w"])).toBe(true);
    await src.maybeSnapshot(Date.now(), 0, true);

    await new BufferSweeper(store, 2).sweep(Date.now() + 365 * 24 * 60 * 60_000);
    expect(store.objects.has("b/shard/0/handoff/1")).toBe(false);
  });
});

describe("S5 dedupe pruning with a writer listed after the restore", () => {
  // Catches: a snapshot pruning a request-id entry by a horizon that ignores a writer listed
  // after the restore and not read yet, so an SDK retry in that writer's WAL runs again.
  it("keeps a request id a listed, unread writer's retry still needs", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = Date.now();
      const store = memoryStore();
      const a = owner(store, "a", 1);
      await a.restore(["w"]);
      a.receive(item(1, { at: t0, rid: "r" }), ["w", 1, 0]);
      a.advance("w", 1);
      a.readEnd("w");
      await a.maybeSnapshot(t0, 0, true);

      // The retry went to writer x 5s later. Consumers are down for 2 hours; x registers after
      // the new owner's listing, so its restore doesn't wait for it.
      vi.setSystemTime(t0 + 2 * 60 * 60_000);
      const b = owner(store, "b", 2);
      await b.restore(["w"]);
      b.readEnd("w");
      expect(await b.writeLog(Date.now(), 0, ["w", "x"])).toBe(true); // the next listing has x
      await b.maybeSnapshot(Date.now(), 0, true);
      b.receive(item(2, { at: t0 + 5_000, rid: "r" }), ["x", 1, 0]);
      b.advance("x", 1);
      b.readEnd("x");
      expect(await flush(b, ["w", "x"])).toEqual(["item_1"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("T10 window size of escape-heavy payloads", () => {
  // Catches: the window cap counting each payload's own bytes while the run's envelope stores it
  // JSON-escaped, so a window of quote-heavy payloads ran with about twice the cap.
  it("keeps a window's envelope near the cap when payloads escape to twice their size", async () => {
    const store = memoryStore();
    const shard = owner(store, "a", 1);
    await shard.restore(["w"]);
    const data = JSON.stringify('"'.repeat(60_000)); // about 120KB, about 240KB escaped again
    for (let seq = 1; seq <= 20; seq++) {
      await putWal(store, "w", seq, [item(seq, { data, maxItems: 100 })]);
    }
    await read(store, shard);
    await flush(shard);

    const windows = [...shard.untriggered.values()];
    expect(windows.length).toBeGreaterThan(1);
    for (const window of windows) {
      // Built as the window trigger builds it; per item the envelope adds its keys and dataType.
      const envelope = JSON.stringify({
        items: window.items.map(({ item }) => ({ data: item.data, dataType: item.dataType })),
      });
      expect(Buffer.byteLength(envelope)).toBeLessThanOrEqual(
        WINDOW_BYTE_CAP + 64 * window.items.length
      );
    }
  });
});
