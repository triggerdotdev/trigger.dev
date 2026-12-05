import { describe, expect, it, vi } from "vitest";

vi.mock("~/env.server", () => ({ env: {} }));
vi.mock("~/v3/objectStore.server", () => ({}));
vi.mock("~/services/logger.server", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}));
vi.mock("~/services/rateLimiter.server", () => ({ RateLimiter: class {} }));
vi.mock("~/services/signals.server", () => ({ signalsEmitter: { on: () => {} } }));
vi.mock("~/v3/buffer/bufferWindowTrigger.server", () => ({ BufferWindowTrigger: class {} }));

import type { BufferItem } from "~/v3/buffer/bufferItem.server";
import type { BufferStore } from "~/v3/buffer/bufferStore.server";
import { env } from "~/env.server";
import { BufferHeldTotals } from "~/v3/buffer/bufferHeld.server";
import { BufferConsumer } from "~/v3/buffer/bufferConsumer.server";
import { BufferIngest } from "~/v3/buffer/bufferIngest.server";
import { BufferShard, takeTurnsByEnv, type LoggedWindow } from "~/v3/buffer/bufferShard.server";
import { itemPacket } from "~/v3/buffer/bufferTrigger.server";
import { BufferSweeper } from "~/v3/buffer/bufferSweeper.server";
import {
  adoptShardLayout,
  nextLayout,
  RESHARD_NOTICE_MS,
  shardOf,
  ShardMap,
} from "~/v3/buffer/bufferShardMap.server";
import { storeClock } from "~/v3/buffer/bufferStore.server";
import type { BufferObjectStoreClient as ObjectStoreClient } from "~/v3/buffer/bufferObjectStoreClient.server";

/** Conditional writes over a Map, like S3. `clock.now` stamps LastModified. */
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
      // Catches: a listing that S3 Express directory buckets refuse (prefix must end in a delimiter).
      if (!prefix.endsWith("/")) throw new Error(`InvalidRequest: prefix ${prefix} must end in /`);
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

const item = (n: number): BufferItem => ({
  envId: "env",
  task: "t",
  bufferKey: "k",
  data: JSON.stringify(`item_${n}`),
  dataType: "application/json",
  at: Date.now(),
  maxItems: 3,
  maxDelayMs: 60_000,
});

/** Items carry no id: tests name them by their payload. */
const idOf = (it: BufferItem) => JSON.parse(it.data!) as string;

/** A shard owner whose lease never runs out during the test. */
function owner(store: BufferStore, id: string, epoch: number) {
  const shard = new BufferShard(0, store, id, epoch);
  shard.leaseExpiresAt = Number.POSITIVE_INFINITY;
  return shard;
}

/** Reads `wal/w/<cursor+1>...` into the shard as the consumer does, until a 404. */
async function readWal(store: ReturnType<typeof memoryStore>, shard: BufferShard) {
  for (;;) {
    const seq = shard.cursor("w") + 1;
    const body = await store.client.getObjectIfExists(store.key(`wal/w/${seq}`));
    if (!body) return shard.readEnd("w");
    (JSON.parse(body) as { items: BufferItem[] }).items.forEach((it, i) =>
      shard.receive(it, ["w", seq, i])
    );
    shard.cursors.set("w", seq);
  }
}

function itemsByWindow(windows: Map<string, LoggedWindow>) {
  const byItem = new Map<string, Set<string>>();
  for (const [id, w] of windows) {
    for (const { item } of w.items) {
      byItem.set(idOf(item), (byItem.get(idOf(item)) ?? new Set()).add(id));
    }
  }
  return byItem;
}

describe("BufferShard takeover", () => {
  // Catches: an item lost or put in two windows when a new owner takes a shard mid-stream.
  it("puts every item in exactly one window across a takeover, and fences the old owner", async () => {
    const store = memoryStore();
    const windows = new Map<string, LoggedWindow>();
    const collect = (shard: BufferShard) => {
      for (const w of shard.untriggered.values()) windows.set(w.id, w);
    };

    const a = owner(store, "a", 1);
    await a.restore(["w"]);
    [1, 2, 3, 4, 5].forEach((n, i) => a.receive(item(n), ["w", 1, i]));
    a.cursors.set("w", 1);
    a.readEnd("w");
    expect(await a.writeLog(Date.now(), 0)).toBe(true);
    await a.maybeSnapshot(Date.now(), 0, true);

    // After the snapshot: 6 closes [4, 5, 6], 7 opens the next window.
    [6, 7].forEach((n, i) => a.receive(item(n), ["w", 2, i]));
    a.cursors.set("w", 2);
    expect(await a.writeLog(Date.now(), 0)).toBe(true);
    collect(a);

    const b = owner(store, "b", 2);
    await b.restore(["w"]);
    expect(b.cursor("w")).toBe(1);

    // The old owner is fenced on its next write.
    [8, 9, 10].forEach((n, i) => a.receive(item(n), ["w", 3, i]));
    expect(await a.writeLog(Date.now(), 0)).toBe(false);

    // The new owner re-reads from the snapshot's cursor, then gets the rest.
    [6, 7].forEach((n, i) => b.receive(item(n), ["w", 2, i]));
    [8, 9, 10].forEach((n, i) => b.receive(item(n), ["w", 3, i]));
    b.readEnd("w");
    expect(b.caughtUp).toBe(true);
    expect(await b.writeLog(Date.now(), 0)).toBe(true);
    collect(b);

    const byItem = itemsByWindow(windows);
    // [1,2,3] (re-triggered under the same id), [4,5,6], [7,8,9]; 10 is still open.
    expect([...byItem.keys()].sort()).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `item_${n}`).sort()
    );
    for (const ids of byItem.values()) expect(ids.size).toBe(1);
    expect(windows.size).toBe(3);
  });
});

describe("Dedupe across a takeover", () => {
  // Catches: a retry read from another writer before its original's writer, after the old owner
  // logged and triggered the original's window but before it snapshotted, running a second time.
  it("remembers a logged window's dedupe keys before reading the WAL", async () => {
    const store = memoryStore();
    const original = { ...item(1), rid: "req_1" };
    const a = owner(store, "a", 1);
    await a.restore(["A", "B"]);
    [original, item(2), item(3)].forEach((it, i) => a.receive(it, ["A", 1, i]));
    a.advance("A", 1);
    a.readEnd("A");
    a.readEnd("B");
    expect(await a.writeLog(Date.now(), 0)).toBe(true);
    const [sealed] = [...a.untriggered.values()];
    a.markTriggered(sealed!.id);
    expect(await a.writeLog(Date.now(), 0)).toBe(true);

    const b = owner(store, "b", 2);
    await b.restore(["A", "B"]);
    b.receive({ ...item(4), rid: "req_1" }, ["B", 1, 0]);
    b.advance("B", 1);
    b.readEnd("B");
    [original, item(2), item(3)].forEach((it, i) => b.receive(it, ["A", 1, i]));
    b.advance("A", 1);
    b.readEnd("A");
    expect(b.caughtUp).toBe(true);
    b.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await b.writeLog(Date.now(), 0)).toBe(true);

    const ids = [...b.untriggered.values()].flatMap((w) => w.items.map((wi) => idOf(wi.item)));
    expect(ids).not.toContain("item_4");
  });

  // Catches: an earlier use of a key, still in an open window, dropped on replay because a later
  // use after the key's TTL (another region's window, sealed first, with a shorter TTL) was logged.
  it("keeps an earlier use of a key whose TTL ended before a logged one", async () => {
    const store = memoryStore();
    const t0 = Date.now() - 10_000;
    const first = { ...item(1), idem: "order", idemTtlMs: 2_000, region: "eu", at: t0 };
    const later = {
      ...item(2),
      idem: "order",
      idemTtlMs: 1_000,
      region: "us",
      at: t0 + 2_500,
      maxItems: 1,
    };
    const repeat = { ...item(3), idem: "order", idemTtlMs: 5_000, region: "eu", at: t0 + 3_000 };
    const a = owner(store, "a", 1);
    await a.restore(["A"]);
    [first, later].forEach((it, i) => a.receive(it, ["A", 1, i]));
    a.advance("A", 1);
    a.readEnd("A");
    expect(await a.writeLog(Date.now(), 0)).toBe(true);

    const b = owner(store, "b", 2);
    await b.restore(["A"]);
    [first, later, repeat].forEach((it, i) => b.receive(it, ["A", 1, i]));
    b.advance("A", 1);
    b.readEnd("A");
    b.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await b.writeLog(Date.now(), 0)).toBe(true);

    const ids = [...b.untriggered.values()].flatMap((w) => w.items.map((wi) => idOf(wi.item)));
    expect(ids.sort()).toEqual(["item_1", "item_2"]);
  });

  // Catches: a repeat the old owner dropped run on replay because a later use of its key (after
  // the TTL) was logged, and only the latest expiry was kept.
  it("still drops a repeat of an earlier logged use when a later use is logged too", async () => {
    const store = memoryStore();
    const t0 = Date.now() - 10_000;
    const use = (n: number, at: number) => ({
      ...item(n),
      idem: "k",
      idemTtlMs: 1_000,
      at: t0 + at,
      maxItems: 1,
    });
    const items = [use(1, 0), use(2, 500), use(3, 2_000)];
    const a = owner(store, "a", 1);
    await a.restore(["A"]);
    items.forEach((it, i) => a.receive(it, ["A", 1, i]));
    a.advance("A", 1);
    a.readEnd("A");
    expect(await a.writeLog(Date.now(), 0)).toBe(true);

    const b = owner(store, "b", 2);
    await b.restore(["A"]);
    items.forEach((it, i) => b.receive(it, ["A", 1, i]));
    b.advance("A", 1);
    b.readEnd("A");
    expect(await b.writeLog(Date.now(), 0)).toBe(true);

    const ids = [...b.untriggered.values()].flatMap((w) => w.items.map((wi) => idOf(wi.item)));
    expect(ids.sort()).toEqual(["item_1", "item_3"]);
  });
});

describe("Dedupe with mixed TTLs", () => {
  // Catches: a repeat with a shorter TTL than the use before it run while that use's key is live.
  it("drops a repeat within an earlier use's TTL when its own TTL is shorter", async () => {
    const t0 = Date.now() - 10_000;
    const shard = owner(memoryStore(), "a", 1);
    await shard.restore(["A"]);
    shard.receive({ ...item(1), idem: "k", idemTtlMs: 60_000, at: t0, maxItems: 1 }, ["A", 1, 0]);
    shard.receive({ ...item(2), idem: "k", idemTtlMs: 10_000, at: t0 + 5_000 }, ["A", 1, 1]);
    shard.advance("A", 1);
    shard.readEnd("A");
    shard.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await shard.writeLog(Date.now(), 0)).toBe(true);

    const ids = [...shard.untriggered.values()].flatMap((w) => w.items.map((wi) => idOf(wi.item)));
    expect(ids).toEqual(["item_1"]);
  });
});

describe("Resharding", () => {
  // Catches: an item lost, run twice, or split from its window when a shard's keys move to a
  // shard added by a new epoch; a retry across the change run twice; a new owner of the source
  // shard running the moved items again.
  it("hands a moving key's open window and dedupe set to the new shard", async () => {
    const store = memoryStore();
    const from = Date.now() + 1_000;
    const map = () =>
      new ShardMap(
        [
          { count: 1, from: 0 },
          { count: 2, from },
        ],
        Date.now()
      );
    const keyIn = (shard: number) => {
      for (let i = 0; ; i++)
        if (shardOf({ envId: "env", task: "t", bufferKey: `k${i}` }, 2) === shard) return `k${i}`;
    };
    const stay = keyIn(0);
    const move = keyIn(1);
    const at = (n: number, bufferKey: string, at: number, idem?: string): BufferItem => ({
      ...item(n),
      bufferKey,
      at,
      ...(idem ? { idem } : {}),
    });
    const writeWal = (seq: number, items: BufferItem[]) =>
      store.client.putObject(
        store.key(`wal/w/${seq}`),
        JSON.stringify({ instance: "w", seq, items }),
        "application/json"
      );
    /** Reads the WAL into the shard as the consumer does: observe, then route by the map. */
    const read = async (shard: BufferShard) => {
      for (;;) {
        const seq = shard.cursor("w") + 1;
        const body = await store.client.getObjectIfExists(store.key(`wal/w/${seq}`));
        if (!body) return shard.readEnd("w");
        const items = (JSON.parse(body) as { items: BufferItem[] }).items;
        shard.observe("w", seq, Math.max(...items.map((i) => i.at)));
        items.forEach((it, i) => {
          if (map().shardOf(it) === shard.id) shard.receive(it, ["w", seq, i]);
        });
        shard.cursors.set("w", seq);
      }
    };
    const shardOwner = (id: number, consumer: string, epoch: number) => {
      const shard = new BufferShard(id, store, consumer, epoch, map);
      shard.leaseExpiresAt = Number.POSITIVE_INFINITY;
      return shard;
    };
    const windows = new Map<string, LoggedWindow>();
    const collect = (shard: BufferShard) => {
      for (const w of shard.untriggered.values()) windows.set(w.id, w);
    };

    const src = shardOwner(0, "a", 1);
    await src.restore(["w"]);
    await writeWal(1, [
      at(1, stay, from - 500),
      at(2, move, from - 400, "idem"),
      at(3, move, from - 300),
    ]);
    await read(src);
    await src.maybeSnapshot(Date.now(), 0, true);

    // After the epoch: 5 joins the moved window in shard 1, 6 repeats 2's idempotency key, and
    // object 3 is far enough past the epoch's start that nothing older can follow.
    await writeWal(2, [
      at(4, stay, from + 100),
      at(5, move, from + 100),
      at(6, move, from + 150, "idem"),
    ]);
    await writeWal(3, [at(7, stay, from + 2_500)]);
    await read(src);
    expect(await src.writeLog(from + 2_600, 0, ["w"])).toBe(true);
    await src.publishHandoff();
    collect(src);

    const dst = shardOwner(1, "b", 1);
    await dst.restore(["w"]);
    expect(dst.cursor("w")).toBe(1);
    await read(dst);
    dst.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await dst.writeLog(Date.now(), 0, ["w"])).toBe(true);
    collect(dst);

    // A new owner of shard 0 restores from the snapshot taken before the handoff.
    const src2 = shardOwner(0, "c", 2);
    await src2.restore(["w"]);
    await read(src2);
    src2.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await src2.writeLog(Date.now(), 0, ["w"])).toBe(true);
    collect(src2);

    const byItem = itemsByWindow(windows);
    expect([...byItem.keys()].sort()).toEqual([1, 2, 3, 4, 5, 7].map((n) => `item_${n}`).sort());
    for (const ids of byItem.values()) expect(ids.size).toBe(1);
    // The window open across the change runs once with all its items.
    const moved = [...windows.values()].find((w) => w.bufferKey === move)!;
    expect(moved.items.map((i) => idOf(i.item))).toEqual(["item_2", "item_3", "item_5"]);
  });

  // Catches: a count change that moves keys between existing shards (no handoff covers that).
  it("only grows a prefix's count to a multiple, and not twice within 10 minutes", () => {
    const now = Date.now();
    const one = [{ count: 16, from: 0 }];
    expect(nextLayout(one, 32, now).epochs).toEqual([...one, { count: 32, from: now + 60_000 }]);
    expect(nextLayout(one, 24, now).changed).toBe(false);
    expect(nextLayout(one, 8, now).changed).toBe(false);
    expect(nextLayout([...one, { count: 32, from: now - 60_000 }], 64, now).changed).toBe(false);
  });

  // Catches: one config change multiplying the shard count (and the handoffs per source) without
  // bound, or a prefix growing past the shard ids every consumer keeps leases for.
  it("grows at most 4x per change and to at most 256 shards", () => {
    const now = Date.now();
    expect(nextLayout([{ count: 1, from: 0 }], 4, now).changed).toBe(true);
    expect(nextLayout([{ count: 1, from: 0 }], 8, now).refused).toMatch(/4x/);
    expect(nextLayout([{ count: 4, from: 0 }], 16, now).changed).toBe(true);
    expect(nextLayout([{ count: 128, from: 0 }], 256, now).changed).toBe(true);
    expect(nextLayout([{ count: 128, from: 0 }], 512, now).refused).toMatch(/256/);
  });
});

describe("BufferSweeper", () => {
  // Catches: the sweeper deleting a WAL object, log entry or snapshot that a consumer restoring
  // the shard afterwards still reads (an acked item lost, or a log number written twice).
  it("deletes only what a later restore doesn't read", async () => {
    let now = Date.now();
    const store = memoryStore({ now: () => now });
    const windows = new Map<string, LoggedWindow>();
    const collect = (shard: BufferShard) => {
      for (const w of shard.untriggered.values()) windows.set(w.id, w);
    };
    const writeWal = (seq: number, ns: number[]) =>
      store.client.putObject(
        store.key(`wal/w/${seq}`),
        JSON.stringify({ instance: "w", seq, items: ns.map(item) }),
        "application/json"
      );
    await store.client.putObject(store.key("reg/w"), "{}", "application/json");

    const a = owner(store, "a", 1);
    await a.restore(["w"]);
    // 8 WAL objects of 2 items; windows close at 3 items, so some straddle objects and snapshots.
    for (let seq = 1; seq <= 8; seq++) {
      await writeWal(seq, [seq * 2 - 1, seq * 2]);
      await readWal(store, a);
      expect(await a.writeLog(now, 0)).toBe(true);
      collect(a);
      for (const w of [...a.untriggered.values()]) a.markTriggered(w.id);
      await a.maybeSnapshot(now, 0, true);
      now += 30_000;
    }
    // One more object after the last snapshot; item 17 sits in an open window, 18 isn't read yet.
    await writeWal(9, [17]);
    await readWal(store, a);
    await writeWal(10, [18]);

    now += 10 * 60 * 1000;
    const result = await new BufferSweeper(store, 1).sweep(now);
    expect(result.walSwept).toBe(true);
    expect(result.deleted.wal).toBeGreaterThan(0);
    expect(result.deleted.snap).toBeGreaterThan(0);
    expect(result.deleted.log).toBeGreaterThan(0);
    // Only the newest snapshot stays: the others were replaced more than the grace period ago.
    expect([...store.objects.keys()].filter((k) => k.includes("/snap/"))).toHaveLength(1);

    // A new owner restores from what's left and reads the WAL to its end.
    const b = owner(store, "b", 2);
    await b.restore(["w"]);
    const firstRead = b.cursor("w") + 1;
    expect(store.objects.has(`b/wal/w/${firstRead}`)).toBe(true);
    await readWal(store, b);
    expect(b.caughtUp).toBe(true);
    b.closeDue(now + 120_000);
    expect(await b.writeLog(now, 0)).toBe(true);
    collect(b);

    const byItem = itemsByWindow(windows);
    expect([...byItem.keys()].sort()).toEqual(
      Array.from({ length: 18 }, (_, i) => `item_${i + 1}`).sort()
    );
    for (const ids of byItem.values()) expect(ids.size).toBe(1);
  });

  // Catches: a quiet shard (one idle snapshot after its cursors moved, then nothing) keeping its
  // previous snapshot forever, which pins every writer's WAL below that snapshot's cursors.
  it("sweeps the WAL up to a quiet shard's newest snapshot", async () => {
    let now = Date.now();
    const store = memoryStore({ now: () => now });
    await store.client.putObject(store.key("reg/w"), "{}", "application/json");
    const a = owner(store, "a", 1);
    await a.restore(["w"]);
    for (let seq = 1; seq <= 4; seq++) {
      await store.client.putObject(
        store.key(`wal/w/${seq}`),
        JSON.stringify({ instance: "w", seq, items: [1, 2, 3].map((n) => item(seq * 3 + n)) }),
        "application/json"
      );
      await readWal(store, a);
      expect(await a.writeLog(now, 0)).toBe(true);
      for (const w of [...a.untriggered.values()]) a.markTriggered(w.id);
      // Snapshots after objects 2 and 4 only, 10 minutes apart; then the shard goes quiet.
      if (seq % 2 === 0) {
        await a.maybeSnapshot(now, 0, true);
        now += 10 * 60 * 1000;
      }
    }
    expect(a.cursor("w")).toBe(4);

    const result = await new BufferSweeper(store, 1).sweep(now);
    expect(result.walSwept).toBe(true);
    const wal = [...store.objects.keys()].filter((k) => k.startsWith("b/wal/w/"));
    expect(wal.some((k) => k.endsWith("/3"))).toBe(false);
  });
});

describe("BufferShard request ids", () => {
  // Catches: an SDK retry after an ambiguous 503 (stored, but the caller saw an error) adding the
  // item twice when it has no idempotency key, including after a takeover.
  it("keeps one copy of items that share a request id, across a takeover", async () => {
    const store = memoryStore();
    const withRid = (n: number, rid: string): BufferItem => ({ ...item(n), rid });

    const a = owner(store, "a", 1);
    await a.restore(["w"]);
    // 2 and its retry 102 carry the same request id; 4 carries none.
    [withRid(1, "r1"), withRid(2, "r2"), withRid(102, "r2"), withRid(3, "r3"), item(4)].forEach(
      (it, i) => a.receive(it, ["w", 1, i])
    );
    a.cursors.set("w", 1);
    a.readEnd("w");
    expect(await a.writeLog(Date.now(), 0)).toBe(true);
    await a.maybeSnapshot(Date.now(), 0, true);

    const [window] = [...a.untriggered.values()];
    expect(window.items.map(({ item }) => idOf(item))).toEqual(["item_1", "item_2", "item_3"]);

    // A later retry read by the next owner is dropped too: the request id is in the snapshot.
    const b = owner(store, "b", 2);
    await b.restore(["w"]);
    [withRid(202, "r2"), item(5), item(6)].forEach((it, i) => b.receive(it, ["w", 2, i]));
    b.cursors.set("w", 2);
    b.readEnd("w");
    expect(await b.writeLog(Date.now(), 0)).toBe(true);
    const ids = [...b.untriggered.values()].flatMap((w) => w.items.map(({ item }) => idOf(item)));
    expect(ids).not.toContain("item_202");
    expect(ids).toEqual(expect.arrayContaining(["item_4", "item_5", "item_6"]));
  });
});

describe("probeConditionalWrites", () => {
  // Catches: buffered tasks enabled on a store that silently ignores If-None-Match / If-Match,
  // where two writers could take one WAL number or two consumers one shard.
  it("passes a store with conditional writes and names what's missing otherwise", async () => {
    const { probeConditionalWrites } = await import("~/v3/buffer/bufferStoreCheck.server");

    const good = memoryStore();
    expect(await probeConditionalWrites(good)).toEqual({ ok: true });
    expect(good.objects.size).toBe(0);

    const ignoresConditions = memoryStore();
    const plainPut = ignoresConditions.client.putObject.bind(ignoresConditions.client);
    (ignoresConditions.client as unknown as Record<string, unknown>).putObjectConditional = async (
      key: string,
      body: Uint8Array
    ) => {
      await plainPut(key, new TextDecoder().decode(body) as never, "application/json");
      return { etag: '"x"' };
    };
    const result = await probeConditionalWrites(ignoresConditions);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason).toContain("If-None-Match");

    const ignoresIfMatch = memoryStore();
    const conditional = ignoresIfMatch.client.putObjectConditional.bind(ignoresIfMatch.client);
    (ignoresIfMatch.client as unknown as Record<string, unknown>).putObjectConditional = async (
      key: string,
      body: Uint8Array,
      type: string,
      ifMatch?: string
    ) =>
      ifMatch === undefined
        ? conditional(key, body as Uint8Array<ArrayBuffer>, type, undefined)
        : { etag: '"y"' };
    const result2 = await probeConditionalWrites(ignoresIfMatch);
    expect(result2.ok === false && result2.reason).toContain("If-Match is ignored");

    // MinIO before 2024 answers a create-only PUT with 404 NoSuchKey.
    const refuses = memoryStore();
    (refuses.client as unknown as Record<string, unknown>).putObjectConditional = async () => {
      throw Object.assign(new Error("Failed to upload to object store: 404 Not Found"), {
        $metadata: { httpStatusCode: 404 },
      });
    };
    const result3 = await probeConditionalWrites(refuses);
    expect(result3.ok === false && result3.reason).toContain("404");
    expect(result3.ok === false && result3.reason).not.toContain("Not Found");
    expect(refuses.objects.size).toBe(0);

    // An unreachable store stays unknown.
    const down = memoryStore();
    (down.client as unknown as Record<string, unknown>).putObject = async () => {
      throw new Error("fetch failed");
    };
    await expect(probeConditionalWrites(down)).rejects.toThrow("fetch failed");
  });

  // Catches: one conditional write timing out (or a 5xx) after the plain write worked, recorded as
  // "unsupported", so every buffered trigger got a 501 that isn't retried for the next minute.
  it("leaves the answer unknown when a conditional write times out or gets a 5xx", async () => {
    const { probeConditionalWrites } = await import("~/v3/buffer/bufferStoreCheck.server");
    for (const thrown of [
      Object.assign(new Error("The operation was aborted due to timeout"), {
        name: "TimeoutError",
      }),
      Object.assign(new Error("Failed to upload to object store: 503 Slow Down"), {
        $metadata: { httpStatusCode: 503 },
      }),
    ]) {
      const flaky = memoryStore();
      (flaky.client as unknown as Record<string, unknown>).putObjectConditional = async () => {
        throw thrown;
      };
      await expect(probeConditionalWrites(flaky)).rejects.toBe(thrown);
    }

    const notImplemented = memoryStore();
    (notImplemented.client as unknown as Record<string, unknown>).putObjectConditional =
      async () => {
        throw Object.assign(new Error("NotImplemented"), { $metadata: { httpStatusCode: 501 } });
      };
    expect((await probeConditionalWrites(notImplemented)).ok).toBe(false);
  });
});

/**
 * The write's signal is the batch's write limit, timed from the item's accept (at most `leftMs`
 * away), not a fresh limit started by the write.
 */
function expectLimitFromAccept(
  limits: { mock: { calls: number[][]; results: { value: unknown }[] }; mockRestore(): void },
  signal: AbortSignal | undefined,
  leftMs: number
) {
  const call = limits.mock.results.findIndex((r) => r.value === signal);
  const ms = limits.mock.calls[call]?.[0];
  limits.mockRestore();
  expect(call).toBeGreaterThanOrEqual(0);
  expect(ms).toBeLessThanOrEqual(leftMs);
}

describe("Ingest", () => {
  it("ends its sequence with a tombstone when it drains", async () => {
    const store = memoryStore();
    const ingest = new BufferIngest(store, 10);
    await ingest.append(item(1));
    await ingest.drain();

    const wal = [...store.objects.keys()].filter((k) => k.startsWith("b/wal/")).sort();
    expect(wal).toHaveLength(2);
    expect(wal[1]).toMatch(/\/2$/);
    expect(JSON.parse(store.objects.get(wal[1]!)!.body)).toEqual({ retired: true });
  });

  // Catches: a hung WAL PUT holding the caller past the SDK's timeout, so an item that may still
  // land is reported neither stored nor failed (abort 6s after the oldest item's accept).
  it("aborts a hung WAL write 6s after the item was accepted, and fails its caller", async () => {
    const store = memoryStore();
    const put = store.client.putObjectIfAbsent.bind(store.client);
    const limits = vi.spyOn(AbortSignal, "timeout");
    let aborted = false;
    let walSignal: AbortSignal | undefined;
    (store.client as any).putObjectIfAbsent = (
      key: string,
      body: Uint8Array,
      type: string,
      signal?: AbortSignal
    ) =>
      key.includes("/wal/")
        ? new Promise((_, reject) => {
            walSignal = signal;
            const abort = () => {
              aborted = true;
              reject(signal!.reason);
            };
            if (signal?.aborted) abort();
            else signal?.addEventListener("abort", abort);
          })
        : put(key, body, type, signal);
    const ingest = new BufferIngest(store, 10);

    // The WAL PUT never finishes on its own: only the write limit ends it.
    await expect(ingest.append({ ...item(1), at: Date.now() - 5_800 })).rejects.toBeDefined();
    expect(aborted).toBe(true);
    expectLimitFromAccept(limits, walSignal, 200);
  });

  // Catches: items queued behind a slow write (a registration PUT that hangs) waiting for every
  // batch ahead of them, so callers fail long after the 6s write limit.
  it("refuses queued items at the write limit while an earlier batch is still writing", async () => {
    const store = memoryStore();
    const put = store.client.putObject.bind(store.client);
    (store.client as any).putObject = async (key: string, ...rest: any[]) => {
      if (key.includes("/reg/")) await new Promise((resolve) => setTimeout(resolve, 1_500));
      return (put as any)(key, ...rest);
    };
    const ingest = new BufferIngest(store, 10);
    const at = Date.now() - 5_900;
    const first = ingest.append({ ...item(1), at }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const started = Date.now();
    await expect(ingest.append({ ...item(2), at })).rejects.toMatchObject({ status: 503 });
    expect(Date.now() - started).toBeLessThan(1_000);
    await first;
    await ingest.drain();
  });

  // Catches: a batch's registration PUT awaited without the batch's write-limit signal, so a hung
  // registration held items whose callers were already past their limit until it returned.
  it("aborts a batch's registration at the batch's write limit", async () => {
    const store = memoryStore();
    const put = store.client.putObject.bind(store.client);
    const limits = vi.spyOn(AbortSignal, "timeout");
    let regSignal: AbortSignal | undefined;
    (store.client as any).putObject = async (key: string, ...rest: any[]) => {
      const signal = rest[2] as AbortSignal | undefined;
      if (key.includes("/reg/")) {
        regSignal = signal;
        // Registration never finishes on its own: only the batch's write limit ends it.
        await new Promise((_, reject) => {
          if (signal?.aborted) return reject(signal.reason);
          signal?.addEventListener("abort", () => reject(signal.reason));
        });
      }
      return (put as any)(key, ...rest);
    };
    const ingest = new BufferIngest(store, 10);
    await expect(ingest.append({ ...item(1), at: Date.now() - 5_900 })).rejects.toMatchObject({
      status: 503,
    });
    expectLimitFromAccept(limits, regSignal, 100);
    await ingest.drain();
  });

  // Catches: no limit on what ingest queues behind a slow store, so memory grew with the arrival
  // rate until the write limit refused it.
  it("refuses items with a 503 once its queue holds three full batches", async () => {
    const store = memoryStore();
    const putIfAbsent = store.client.putObjectIfAbsent.bind(store.client);
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => (release = resolve));
    (store.client as any).putObjectIfAbsent = async (key: string, ...rest: any[]) => {
      if (key.includes("/wal/")) await stalled;
      return (putIfAbsent as any)(key, ...rest);
    };
    const ingest = new BufferIngest(store, 10);
    const big = (n: number) => ({ ...item(n), data: JSON.stringify("x".repeat(100_000)) });
    const accepted: Promise<unknown>[] = [];
    // One 4MB batch in flight, then 12MB queued behind it.
    for (let n = 0; n < 41 + 125; n++) {
      accepted.push(ingest.append(big(n)).catch((error) => error));
      if (n === 40) await new Promise((resolve) => setTimeout(resolve, 30));
    }
    const started = Date.now();
    await expect(ingest.append(big(999))).rejects.toMatchObject({ status: 503 });
    expect(Date.now() - started).toBeLessThan(100);
    release();
    await Promise.all(accepted);
    await ingest.drain();
  });

  // Catches: closing while a write is in flight, so the tombstone lands mid-sequence and a later
  // batch is acknowledged after it, where consumers never read.
  it("acknowledges nothing written after its tombstone when it closes mid-write", async () => {
    const store = memoryStore();
    const put = store.client.putObjectIfAbsent.bind(store.client);
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let landed!: () => void;
    const firstLanded = new Promise<void>((resolve) => (landed = resolve));
    (store.client as any).putObjectIfAbsent = async (key: string, ...rest: any[]) => {
      const result = await (put as any)(key, ...rest);
      if (key.endsWith("/1") && key.includes("/wal/")) {
        landed();
        await released;
      }
      return result;
    };
    const ingest = new BufferIngest(store, 10);
    const first = ingest.append(item(1));
    await firstLanded;
    const second = ingest.append(item(2)).then(
      () => "stored",
      () => "refused"
    );
    const closing = (ingest as any).close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await first;
    await closing;
    await ingest.drain();

    const wal = [...store.objects.entries()]
      .filter(([k]) => k.includes("/wal/"))
      .map(([k, o]) => ({ seq: Number(k.split("/").pop()), body: JSON.parse(o.body) }))
      .sort((a, b) => a.seq - b.seq);
    const tombstone = wal.find((o) => "retired" in o.body);
    expect(tombstone).toBeDefined();
    expect(wal.filter((o) => o.seq > tombstone!.seq)).toEqual([]);
    if ((await second) === "stored") {
      expect(wal.some((o) => o.body.items?.some((it: BufferItem) => idOf(it) === "item_2"))).toBe(
        true
      );
    }
  });

  // Catches: a heartbeat that succeeds after 5+ minutes of failures reviving a writer id that
  // consumers may have retired and the sweeper deleted, so its next items are never read.
  it("starts a new writer id when its heartbeat recovers after the stale interval", async () => {
    const store = memoryStore();
    const ingest = new BufferIngest(store, 10);
    await ingest.append(item(1));
    const before = [...store.objects.keys()].find((k) => k.includes("/wal/"))!.split("/")[2];

    (ingest as any).registeredAt -= 6 * 60_000;
    await (ingest as any).register();
    await ingest.append(item(2));

    const writers = new Set(
      [...store.objects.keys()].filter((k) => k.includes("/wal/")).map((k) => k.split("/")[2])
    );
    expect(writers.size).toBe(2);
    expect(writers.has(before)).toBe(true);
    await ingest.drain();
  });
});

describe("assertBufferStoreSupported", () => {
  // Catches: a failed first probe letting items into a store that later turns out to ignore
  // conditional writes, where no consumer ever starts to run them.
  it("refuses with a retryable 503 while the store's support is unknown", async () => {
    vi.resetModules();
    const flaky = memoryStore();
    (flaky.client as unknown as Record<string, unknown>).putObject = async () => {
      throw new Error("fetch failed");
    };
    vi.doMock("~/v3/objectStore.server", () => ({
      getObjectStoreConfig: () => ({ baseUrl: "http://flaky-store.test" }),
    }));
    vi.doMock("~/v3/buffer/bufferObjectStoreClient.server", () => ({
      createBufferObjectStoreClient: () => flaky.client,
    }));
    try {
      const { assertBufferStoreSupported } = await import("~/v3/buffer/bufferStoreCheck.server");
      await expect(assertBufferStoreSupported()).rejects.toMatchObject({ status: 503 });
    } finally {
      vi.doUnmock("~/v3/objectStore.server");
      vi.doUnmock("~/v3/buffer/bufferObjectStoreClient.server");
      vi.resetModules();
    }
  });
});

describe("Resharding with a retired writer", () => {
  // Catches: a writer that wrote a moved key's item after the epoch and then shut down (its
  // tombstone read by the source) being handed over as retired, so the new shard never reads it.
  it("leaves a rewound writer out of the handoff's retired list", async () => {
    const store = memoryStore();
    const from = Date.now() + 1_000;
    const map = () =>
      new ShardMap(
        [
          { count: 1, from: 0 },
          { count: 2, from },
        ],
        Date.now()
      );
    const keyIn = (shard: number) => {
      for (let i = 0; ; i++)
        if (shardOf({ envId: "env", task: "t", bufferKey: `k${i}` }, 2) === shard) return `k${i}`;
    };
    const stay = keyIn(0);
    const move = keyIn(1);
    const at = (n: number, bufferKey: string, at: number): BufferItem => ({
      ...item(n),
      bufferKey,
      at,
    });
    const put = (seq: number, body: unknown) =>
      store.client.putObject(store.key(`wal/w/${seq}`), JSON.stringify(body), "application/json");
    const read = async (shard: BufferShard) => {
      for (;;) {
        const seq = shard.cursor("w") + 1;
        const body = await store.client.getObjectIfExists(store.key(`wal/w/${seq}`));
        if (!body) return shard.readEnd("w");
        const object = JSON.parse(body) as { items: BufferItem[] } | { retired: true };
        if ("retired" in object) return shard.retire("w", seq);
        shard.observe("w", seq, Math.max(...object.items.map((i) => i.at)));
        object.items.forEach((it, i) => {
          if (map().shardOf(it) === shard.id) shard.receive(it, ["w", seq, i]);
        });
        shard.advance("w", seq);
      }
    };
    const shardOwner = (id: number, consumer: string) => {
      const shard = new BufferShard(id, store, consumer, 1, map);
      shard.leaseExpiresAt = Number.POSITIVE_INFINITY;
      return shard;
    };

    const src = shardOwner(0, "a");
    await src.restore(["w"]);
    await put(1, { items: [at(1, stay, from - 500)] });
    await put(2, { items: [at(2, move, from + 100)] });
    await put(3, { items: [at(3, stay, from + 2_500)] });
    await put(4, { retired: true });
    await read(src);
    expect(src.retired.has("w")).toBe(true);
    expect(await src.writeLog(from + 2_600, 0, ["w"])).toBe(true);
    await src.publishHandoff();

    const handoff = JSON.parse(store.objects.get("b/shard/0/handoff/1")!.body) as {
      cursors: Record<string, number>;
      retired: string[];
    };
    expect(handoff.cursors.w).toBe(1);
    expect(handoff.retired).not.toContain("w");

    const dst = shardOwner(1, "b");
    await dst.restore(["w"]);
    await read(dst);
    dst.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await dst.writeLog(Date.now(), 0, ["w"])).toBe(true);
    const ids = [...dst.untriggered.values()].flatMap((w) => w.items.map(({ item }) => idOf(item)));
    expect(ids).toEqual(["item_2"]);
  });
});

describe("BufferShard restore", () => {
  // Catches: a new owner that hasn't listed a writer yet reaching the end of the writers it knows
  // and triggering a window the old owner sealed without that writer's items.
  it("waits for every writer a sealed window names, listed or not", async () => {
    const store = memoryStore();
    const a = owner(store, "a", 1);
    await a.restore(["w", "x"]);
    a.readEnd("w");
    a.readEnd("x");
    await a.maybeSnapshot(Date.now(), 0, true);
    [1, 2, 3].forEach((n, i) => a.receive(item(n), ["x", 1, i]));
    a.advance("x", 1);
    expect(await a.writeLog(Date.now(), 0)).toBe(true);

    const b = owner(store, "b", 2);
    await b.restore(["w"]);
    b.readEnd("w");
    expect(b.caughtUp).toBe(false);
    expect(b.untriggered.size).toBe(0);

    [1, 2, 3].forEach((n, i) => b.receive(item(n), ["x", 1, i]));
    b.advance("x", 1);
    b.readEnd("x");
    expect(b.caughtUp).toBe(true);
    const [window] = [...b.untriggered.values()];
    expect(window!.items.map(({ item }) => idOf(item))).toEqual(["item_1", "item_2", "item_3"]);
  });
});

describe("BufferShard dedupe", () => {
  const withIdem = (n: number, idem: string, extra: Partial<BufferItem> = {}): BufferItem => ({
    ...item(n),
    idem,
    ...extra,
  });

  // Catches: the same idempotency key under two bufferKeys deduped or not depending on whether
  // the keys hash to the same shard.
  it("scopes idempotency keys by bufferKey", async () => {
    const shard = owner(memoryStore(), "a", 1);
    await shard.restore(["w"]);
    shard.receive(withIdem(1, "k1", { bufferKey: "a" }), ["w", 1, 0]);
    shard.receive(withIdem(2, "k1", { bufferKey: "b" }), ["w", 1, 1]);
    shard.receive(withIdem(3, "k1", { bufferKey: "a" }), ["w", 1, 2]);
    shard.readEnd("w");
    shard.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await shard.writeLog(Date.now(), 0)).toBe(true);
    const ids = [...shard.untriggered.values()].flatMap((w) =>
      w.items.map(({ item }) => idOf(item))
    );
    expect(ids.sort()).toEqual(["item_1", "item_2"]);
  });

  // Catches: a custom idempotencyKeyTTL under 1 hour ignored by the consumer, so a new item with
  // the same key after the TTL is dropped as a repeat.
  it("holds a key for the item's own TTL", async () => {
    const shard = owner(memoryStore(), "a", 1);
    await shard.restore(["w"]);
    const t0 = Date.now();
    const ttl = 5 * 60_000;
    shard.receive(withIdem(1, "k", { at: t0, idemTtlMs: ttl }), ["w", 1, 0]);
    shard.receive(withIdem(2, "k", { at: t0 + 60_000, idemTtlMs: ttl }), ["w", 1, 1]);
    shard.receive(withIdem(3, "k", { at: t0 + 10 * 60_000, idemTtlMs: ttl }), ["w", 1, 2]);
    shard.readEnd("w");
    shard.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await shard.writeLog(Date.now(), 0)).toBe(true);
    const ids = [...shard.untriggered.values()].flatMap((w) =>
      w.items.map(({ item }) => idOf(item))
    );
    expect(ids.sort()).toEqual(["item_1", "item_3"]);
  });

  // Catches: the dedupe hash input joined with colons, so bufferKey "c:a" with key "b" and
  // bufferKey "c" with key "a:b" were one key and the second item was dropped.
  it("keeps keys apart when a bufferKey or key holds a colon", async () => {
    const shard = owner(memoryStore(), "a", 1);
    await shard.restore(["w"]);
    shard.receive(withIdem(1, "b", { bufferKey: "c:a" }), ["w", 1, 0]);
    shard.receive(withIdem(2, "a:b", { bufferKey: "c" }), ["w", 1, 1]);
    shard.readEnd("w");
    shard.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await shard.writeLog(Date.now(), 0)).toBe(true);
    const ids = [...shard.untriggered.values()].flatMap((w) =>
      w.items.map(({ item }) => idOf(item))
    );
    expect(ids.sort()).toEqual(["item_1", "item_2"]);
  });

  // Catches: an item with an idempotency key deduped only by the key, so an SDK retry of the same
  // call (same request id) after a short idempotencyKeyTTL added the item twice.
  it("drops an SDK retry by its request id after a short key TTL", async () => {
    const shard = owner(memoryStore(), "a", 1);
    await shard.restore(["w"]);
    const t0 = Date.now();
    shard.receive(withIdem(1, "k", { at: t0, idemTtlMs: 1_000, rid: "r1" }), ["w", 1, 0]);
    // The retry of the same call, 3s later: the key's TTL is over, the request id isn't.
    shard.receive(withIdem(1, "k", { at: t0 + 3_000, idemTtlMs: 1_000, rid: "r1" }), ["w", 1, 1]);
    // A new call with the same key after the TTL is a new item.
    shard.receive(withIdem(2, "k", { at: t0 + 4_000, idemTtlMs: 1_000, rid: "r2" }), ["w", 1, 2]);
    shard.readEnd("w");
    shard.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await shard.writeLog(Date.now(), 0)).toBe(true);
    const ids = [...shard.untriggered.values()].flatMap((w) =>
      w.items.map(({ item }) => idOf(item))
    );
    expect(ids.sort()).toEqual(["item_1", "item_2"]);
  });

  // Catches: dedupe entries expired by the clock on restore after a long consumer outage, so an
  // SDK retry accepted seconds after the original (already in the WAL) runs again.
  it("keeps entries an unread retry still needs after a long outage", async () => {
    vi.useFakeTimers();
    try {
      const t0 = Date.now();
      vi.setSystemTime(t0);
      const store = memoryStore();
      const a = owner(store, "a", 1);
      await a.restore(["w"]);
      a.receive(withIdem(1, "k", { at: t0 }), ["w", 1, 0]);
      a.advance("w", 1);
      a.readEnd("w");
      await a.maybeSnapshot(t0, 0, true);

      // Consumers are down for 2 hours; the retry, stamped 5s after the original, is in the WAL.
      vi.setSystemTime(t0 + 2 * 60 * 60_000);
      const b = owner(store, "b", 2);
      await b.restore(["w"]);
      b.receive(withIdem(2, "k", { at: t0 + 5_000 }), ["w", 2, 0]);
      b.advance("w", 2);
      b.readEnd("w");
      b.closeDue(Number.MAX_SAFE_INTEGER);
      expect(await b.writeLog(Date.now(), 0)).toBe(true);
      const ids = [...b.untriggered.values()].flatMap((w) => w.items.map(({ item }) => idOf(item)));
      expect(ids).toEqual(["item_1"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("packDedupeJson", () => {
  // Catches: the snapshot's hand-built dedupe JSON drifting from what restore unpacks, or the
  // prune in the same pass keeping an expired entry or dropping a live one.
  it("writes what packDedupe does, minus entries at or before the horizon, and prunes them", async () => {
    const { packDedupe, packDedupeJson, unpackDedupe } =
      await import("~/v3/buffer/bufferDedupe.server");
    const at = 1_000_000;
    const seen = new Map([
      ["AAAAAAAAAAA", at + 5_000],
      ["BBBBBBBBBBB", at - 1],
      ["CCCCCCCCCCC", at + 3_600_000],
      ["DDDDDDDDDDD", at + 1],
    ]);
    const live = new Map([...seen].filter(([, expiresAt]) => expiresAt > at));
    const packed = JSON.parse(packDedupeJson(seen, at, at));
    expect(packed).toEqual(packDedupe(live, at));
    expect([...seen.keys()]).toEqual([...live.keys()]);

    const restored = new Map<string, number>();
    unpackDedupe(packed, at, restored);
    expect([...restored.keys()]).toEqual([...live.keys()]);
    expect(JSON.parse(packDedupeJson(new Map(), at, at))).toEqual({ hashes: "", expires: [] });
  });
});

describe("BufferShard trigger backoff", () => {
  // Catches: windows whose trigger keeps failing (one tenant's full queue) taking the shard's
  // trigger slots, so other tenants' windows behind them trigger late.
  it("holds a failing environment's windows behind the others until its backoff passes", async () => {
    const shard = owner(memoryStore(), "a", 1);
    await shard.restore(["w"]);
    const of = (n: number, envId: string, bufferKey: string): BufferItem => ({
      ...item(n),
      envId,
      bufferKey,
    });
    [1, 2, 3].forEach((n, i) => shard.receive(of(n, "full", "a"), ["w", 1, i]));
    [4, 5, 6].forEach((n, i) => shard.receive(of(n, "full", "b"), ["w", 1, 3 + i]));
    [7, 8, 9].forEach((n, i) => shard.receive(of(n, "quiet", "c"), ["w", 1, 6 + i]));
    shard.readEnd("w");
    expect(await shard.writeLog(Date.now(), 0)).toBe(true);
    const [fullA, fullB, quiet] = [...shard.untriggered.values()];
    const ids = (now: number) => [...shard.triggerable(now)].map((w) => w.id);
    const now = Date.now();

    shard.triggerFailed(fullA!.id, now);
    expect(ids(now)).toEqual([quiet!.id]);
    // Backoff over: one window of the environment probes, behind the others.
    expect(ids(now + 1_000)).toEqual([fullB!.id, quiet!.id]);

    // The probe fails too: the backoff doubles.
    shard.triggerFailed(fullB!.id, now + 1_000);
    expect(ids(now + 2_500)).toEqual([quiet!.id]);
    expect(ids(now + 3_000)).toEqual([fullA!.id, quiet!.id]);

    // A success lets the rest through.
    shard.markTriggered(fullA!.id);
    expect(ids(now + 3_000)).toEqual([fullB!.id, quiet!.id]);
  });
});

describe("takeTurnsByEnv", () => {
  // Catches: one environment with thousands of ready windows filling a consumer's whole trigger
  // pool, so another environment's window (in the same shard or another) starts late.
  it("gives each next slot to the environment with the fewest in flight, across shards", async () => {
    // `two` stands in for a second shard of the same consumer.
    const one = owner(memoryStore(), "a", 1);
    const two = owner(memoryStore(), "a", 1);
    const of = (n: number, envId: string): BufferItem => ({ ...item(n), envId, maxItems: 1 });
    for (const shard of [one, two]) await shard.restore(["w"]);
    for (let n = 1; n <= 6; n++) one.receive(of(n, "flood"), ["w", 1, n - 1]);
    one.receive(of(7, "b"), ["w", 1, 6]);
    for (let n = 8; n <= 10; n++) two.receive(of(n, "flood"), ["w", 1, n - 8]);
    two.receive(of(11, "c"), ["w", 1, 3]);
    for (const shard of [one, two]) {
      shard.readEnd("w");
      expect(await shard.writeLog(Date.now(), 0)).toBe(true);
    }
    const envOf = (w: LoggedWindow) => w.envId;

    const turns0 = [...takeTurnsByEnv([one, two], new Map())].map(([, w]) => envOf(w));
    expect(turns0[0]).toBe("flood");
    expect(turns0.slice(1, 3).sort()).toEqual(["b", "c"]);
    expect(turns0.slice(3)).toEqual(Array(8).fill("flood"));

    // The flood already holds three slots: b and c go first, then the flood gets the rest.
    const [floodWindow] = [...one.untriggered.values()];
    const inFlight = new Map([
      [floodWindow!.id, "flood"],
      ["x", "flood"],
      ["y", "flood"],
    ]);
    const turns = [...takeTurnsByEnv([one, two], inFlight)];
    expect(
      turns
        .slice(0, 2)
        .map(([, w]) => envOf(w))
        .sort()
    ).toEqual(["b", "c"]);
    expect(turns.map(([, w]) => w.id)).not.toContain(floodWindow!.id);
    expect(turns).toHaveLength(10);
  });

  // Catches: environments tied on triggers in flight always resolved in favour of the same one
  // (the first in the shard), so with a full pool a few environments' backlogs run while the
  // rest wait for them to drain.
  it("takes turns among environments tied on triggers in flight", async () => {
    const shard = owner(memoryStore(), "a", 1);
    await shard.restore(["w"]);
    let n = 0;
    for (const envId of ["a", "b", "c"])
      for (let i = 0; i < 3; i++)
        shard.receive({ ...item(++n), envId, maxItems: 1 }, ["w", 1, n - 1]);
    shard.readEnd("w");
    expect(await shard.writeLog(Date.now(), 0)).toBe(true);

    // A pool of one: each window finishes before the next pick.
    const order: string[] = [];
    for (let turn = 0; turn < 6; turn++) {
      const [[, window]] = takeTurnsByEnv([shard], new Map(), Date.now(), turn);
      order.push(window!.envId);
      shard.untriggered.delete(window!.id);
    }
    expect(order).toEqual(["a", "b", "c", "a", "b", "c"]);
  });
});

describe("BufferShard idle snapshots", () => {
  // Catches: a shard that seals nothing never snapshotting, so the sweeper (which deletes WAL only
  // up to every shard's snapshot) keeps every WAL object forever.
  it("snapshots moved cursors without a log write", async () => {
    const store = memoryStore();
    const shard = owner(store, "a", 1);
    await shard.restore(["w"]);
    shard.readEnd("w");
    const t0 = Date.now();
    await shard.maybeSnapshot(t0, 0, true);
    const snap = () =>
      JSON.parse(store.objects.get("b/shard/0/snap/1")!.body) as {
        cursors: Record<string, number>;
      };
    expect(snap().cursors.w).toBeUndefined();

    shard.advance("w", 7);
    await shard.maybeSnapshot(t0 + 60_000, 3 * 60_000);
    expect(snap().cursors.w).toBeUndefined();
    await shard.maybeSnapshot(t0 + 4 * 60_000, 3 * 60_000);
    expect(snap().cursors.w).toBe(7);
  });
});

describe("BufferShard oversized snapshots", () => {
  // Catches: a backlog too large to serialize throwing out of every tick and rebuilding the whole
  // snapshot string each time.
  it("skips a snapshot it can't serialize until the next interval", async () => {
    const store = memoryStore();
    const shard = owner(store, "a", 1);
    await shard.restore(["w"]);
    const big = item(1);
    shard.receive(big, ["w", 1, 0]);
    shard.readEnd("w");
    let packs = 0;
    Object.assign(big, {
      toJSON: () => {
        packs++;
        throw new RangeError("Invalid string length");
      },
    });

    const t0 = Date.now();
    await expect(shard.maybeSnapshot(t0, 60_000, true)).resolves.toBeUndefined();
    expect(packs).toBe(1);
    expect([...store.objects.keys()].some((key) => key.includes("/snap/"))).toBe(false);
    await shard.maybeSnapshot(t0 + 1_000, 60_000);
    expect(packs).toBe(1);
    await shard.maybeSnapshot(t0 + 61_000, 60_000);
    expect(packs).toBe(2);
  });
});

describe("Ingest batches", () => {
  // Catches: a WAL object over its byte budget (CJK text counted in UTF-16 units, 3x under), and
  // a batch's items stored out of order.
  it("splits objects by UTF-8 bytes and keeps input order", async () => {
    const store = memoryStore();
    const ingest = new BufferIngest(store, 10);
    // 3 bytes per character: 500k characters is 1.5MB, so 3 of them pass the 4MB budget.
    const big = (n: number): BufferItem => ({
      ...item(n),
      data: JSON.stringify("中".repeat(500_000)),
    });
    await Promise.all([big(1), big(2), big(3), item(4), item(5)].map((it) => ingest.append(it)));
    await ingest.drain();

    const objects = [...store.objects.entries()]
      .filter(([k]) => k.startsWith("b/wal/"))
      .sort(([a], [b]) => Number(a.split("/").pop()) - Number(b.split("/").pop()))
      .map(([, o]) => JSON.parse(o.body) as { items?: BufferItem[] })
      .filter((o) => o.items);
    for (const object of objects) {
      const bytes = object.items!.reduce((n, it) => n + Buffer.byteLength(it.data!, "utf8"), 0);
      expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    }
    expect(objects.length).toBeGreaterThan(1);
    const order = objects.flatMap((o) => o.items!.map((it) => it.data!.length));
    expect(order.slice(3)).toEqual([item(4).data!.length, item(5).data!.length]);
  });
});

describe("BufferHeldTotals", () => {
  // Catches: held caps that stop holding once consumers are down (their reports go stale and
  // the totals fall to zero), and items counted twice once a report includes them.
  it("adds items accepted since the newest report to the reported totals", async () => {
    Object.assign(env, {
      BUFFERED_TASKS_MAX_HELD_WINDOWS_PER_ENV: 100,
      BUFFERED_TASKS_MAX_HELD_ITEMS_PER_ENV: 1_000,
    });
    const store = memoryStore();
    await adoptShardLayout(store, 1);
    const totals = new BufferHeldTotals(store);
    const refresh = () => (totals as unknown as { refresh(): Promise<void> }).refresh();
    const report = (at: number, held: [number, number, number]) =>
      store.client.putObject(
        store.key("consumers/c1"),
        JSON.stringify({ id: "c1", at, held: { 0: { env: held } }, shards: [0], lagMs: 0 }),
        "application/json"
      );

    await report(Date.now(), [90, 500, 0]);
    await refresh();
    totals.accepted("env", 9);
    expect(totals.over("env")).toBeUndefined();
    expect(totals.over("other")).toBeUndefined();
    totals.accepted("env");
    expect(totals.over("env")).toEqual({ cap: "windows", limit: 100 });

    // Consumers down: no new report, the accepted count stays.
    await refresh();
    expect(totals.over("env")).toEqual({ cap: "windows", limit: 100 });

    // A report newer than those items counts them, so they drop out of the accepted count.
    await new Promise((r) => setTimeout(r, 5));
    await report(Date.now(), [95, 510, 0]);
    await refresh();
    expect(totals.over("env")).toBeUndefined();
  });
});

describe("BufferHeldTotals across a stopped consumer", () => {
  // Catches: a stopped consumer's report expiring after 15s, so what its shards still held fell
  // out of the totals and ingest took up to a full cap more before the next owner reported.
  it("keeps each shard's newest report until a newer one lists the shard", async () => {
    Object.assign(env, {
      BUFFERED_TASKS_MAX_HELD_WINDOWS_PER_ENV: 100,
      BUFFERED_TASKS_MAX_HELD_ITEMS_PER_ENV: 1_000,
    });
    const store = memoryStore();
    await adoptShardLayout(store, 2);
    const totals = new BufferHeldTotals(store);
    const refresh = () => (totals as unknown as { refresh(): Promise<void> }).refresh();
    const report = (id: string, at: number, held: Record<number, number>) =>
      store.client.putObject(
        store.key(`consumers/${id}`),
        JSON.stringify({
          id,
          at,
          held: Object.fromEntries(
            Object.entries(held).map(([s, windows]) => [s, { env: [windows, windows, 0] }])
          ),
          shards: Object.keys(held).map(Number),
          lagMs: 0,
        }),
        "application/json"
      );

    await report("a", Date.now(), { 0: 60, 1: 40 });
    await refresh();
    expect(totals.over("env")).toEqual({ cap: "windows", limit: 100 });

    // a stops; 20s later only b reports, and only shard 1 (it hasn't restored shard 0 yet).
    vi.useFakeTimers({ now: Date.now() + 20_000, toFake: ["Date"] });
    try {
      await report("b", Date.now(), { 1: 0 });
      await refresh();
      expect(totals.over("env")).toBeUndefined();
      totals.accepted("env", 40);
      expect(totals.over("env")).toEqual({ cap: "windows", limit: 100 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Buffered item size", () => {
  // Catches: the 128KB item limit counted in UTF-16 units (a 3-byte character counted once), and
  // offloaded payloads accepted as items.
  it("refuses items over 128KB of UTF-8 with a 413", () => {
    const at = (chars: number) => itemPacket("中".repeat(chars), undefined, "");
    expect(() => at(40_000)).not.toThrow();
    expect(() => at(50_000)).toThrow(expect.objectContaining({ status: 413 }));
    expect(() => itemPacket("x".repeat(200_000), undefined, "")).toThrow(
      expect.objectContaining({ status: 413 })
    );
    expect(() => itemPacket("s3://key", "application/store", "")).toThrow(
      expect.objectContaining({ status: 413 })
    );
    expect(itemPacket({ a: 1 }, undefined, "")).toEqual({
      data: JSON.stringify({ a: 1 }),
      dataType: "application/json",
    });
  });
});

describe("Buffered item nesting", () => {
  // Catches: a JSON payload nested deeper than JSON.stringify can handle threw a RangeError, which
  // the buffer route answered as a 500.
  it("refuses a too deeply nested payload with a 400", () => {
    let payload: unknown = 0;
    for (let i = 0; i < 10_000; i++) payload = { a: payload };
    expect(() => itemPacket(payload, undefined, "item 1: ")).toThrow(
      expect.objectContaining({
        message: "item 1: Payload is too deeply nested to serialize",
        status: 400,
      })
    );
  });
});

describe("BufferShard lease", () => {
  // Catches: an owner frozen past its lease while its log PUT was in flight landing the entry in
  // a number the sweeper deleted, then triggering windows the new owner also holds (run twice).
  it("triggers nothing from a log write that lands after the lease ran out", async () => {
    const store = memoryStore();
    const shard = owner(store, "a", 1);
    await shard.restore(["w"]);
    [1, 2, 3].forEach((n, i) => shard.receive(item(n), ["w", 1, i]));
    shard.cursors.set("w", 1);
    shard.readEnd("w");

    shard.leaseExpiresAt = Date.now() + 20;
    const put = store.client.putObjectIfAbsent.bind(store.client);
    (store.client as any).putObjectIfAbsent = async (...args: Parameters<typeof put>) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return put(...args);
    };

    expect(await shard.writeLog(Date.now(), 0)).toBe(false);
    expect(store.objects.has("b/shard/0/log/2")).toBe(true);
    expect(shard.untriggered.size).toBe(0);
    expect(shard.stopped).toBe(true);
  });

  // Catches: windows logged under a live lease still triggered after it ran out.
  it("offers no window to trigger once the lease has run out", async () => {
    const store = memoryStore();
    const shard = owner(store, "a", 1);
    await shard.restore(["w"]);
    [1, 2, 3].forEach((n, i) => shard.receive(item(n), ["w", 1, i]));
    shard.cursors.set("w", 1);
    shard.readEnd("w");
    expect(await shard.writeLog(Date.now(), 0)).toBe(true);
    expect([...shard.triggerable()]).toHaveLength(1);

    shard.leaseExpiresAt = Date.now() - 1;
    expect([...shard.triggerable()]).toHaveLength(0);
  });
});

describe("Ingest stamps", () => {
  // Catches: a clock step back on an ingest process writing a later object with an earlier `at`,
  // which the handoff's settle check and the dedupe horizon assume never happens.
  it("never stamps an item earlier than the one before it", async () => {
    const store = memoryStore();
    const ingest = new BufferIngest(store, 10);
    const now = Date.now();
    await Promise.all([
      ingest.append({ ...item(1), at: now }),
      ingest.append({ ...item(2), at: now - 5_000 }),
    ]);
    await ingest.drain();
    const wal = [...store.objects.entries()].filter(([k]) => k.startsWith("b/wal/"));
    const ats = wal.flatMap(([, o]) => (JSON.parse(o.body).items ?? []) as BufferItem[]);
    expect(ats.map((i) => i.at)).toEqual([now, now]);
  });
});

describe("Resharding with a backdated epoch", () => {
  // Catches: an epoch whose `from` is already past when the old shard first reads it putting an
  // item stamped after `from`, read by the old shard under the previous map, in a window of both
  // shards (the new shard starts where the old one noticed the epoch, not at `from`).
  it("puts every item in exactly one window when no shard changes owner", async () => {
    const store = memoryStore();
    const from = Date.now() - 30_000;
    let epochs = [{ count: 1, from: 0 }];
    const map = () => new ShardMap(epochs, Date.now());
    const keyIn = (shard: number) => {
      for (let i = 0; ; i++)
        if (shardOf({ envId: "env", task: "t", bufferKey: `k${i}` }, 2) === shard) return `k${i}`;
    };
    const stay = keyIn(0);
    const move = keyIn(1);
    const at = (n: number, bufferKey: string, at: number): BufferItem => ({
      ...item(n),
      bufferKey,
      at,
    });
    const writeWal = (seq: number, items: BufferItem[]) =>
      store.client.putObject(
        store.key(`wal/w/${seq}`),
        JSON.stringify({ instance: "w", seq, items }),
        "application/json"
      );
    const read = async (shard: BufferShard) => {
      for (;;) {
        const seq = shard.cursor("w") + 1;
        const body = await store.client.getObjectIfExists(store.key(`wal/w/${seq}`));
        if (!body) return shard.readEnd("w");
        const items = (JSON.parse(body) as { items: BufferItem[] }).items;
        shard.observe("w", seq, Math.max(...items.map((i) => i.at)));
        items.forEach((it, i) => {
          if (map().shardOf(it) === shard.id) shard.receive(it, ["w", seq, i]);
        });
        shard.advance("w", seq);
      }
    };
    const shardOwner = (id: number, consumer: string) => {
      const shard = new BufferShard(id, store, consumer, 1, map);
      shard.leaseExpiresAt = Number.POSITIVE_INFINITY;
      return shard;
    };
    const windows = new Map<string, LoggedWindow>();
    const collect = (shard: BufferShard) => {
      for (const w of shard.untriggered.values()) windows.set(w.id, w);
    };

    // Before the epoch is known, the old shard takes moved-key items stamped after its `from`:
    // [1, 3, 4] closes on count, 5 stays open.
    const src = shardOwner(0, "a");
    await src.restore(["w"]);
    await writeWal(1, [at(1, move, from + 100), at(2, stay, from + 100)]);
    await writeWal(2, [at(3, move, from + 200), at(4, move, from + 300), at(5, move, from + 400)]);
    await read(src);
    expect(await src.writeLog(Date.now(), 0, ["w"])).toBe(true);
    collect(src);

    // The epoch is read, already begun: object 3 is the first the old shard reads knowing it.
    epochs = [
      { count: 1, from: 0 },
      { count: 2, from },
    ];
    await writeWal(3, [at(6, move, Date.now()), at(7, stay, Date.now())]);
    await writeWal(4, [at(8, stay, Date.now() + 1)]);
    await read(src);
    expect(await src.writeLog(Date.now(), 0, ["w"])).toBe(true);
    await src.publishHandoff();
    src.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await src.writeLog(Date.now(), 0, ["w"])).toBe(true);
    collect(src);

    const dst = shardOwner(1, "b");
    await dst.restore(["w"]);
    expect(dst.cursor("w")).toBe(2);
    await read(dst);
    dst.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await dst.writeLog(Date.now(), 0, ["w"])).toBe(true);
    collect(dst);

    const byItem = itemsByWindow(windows);
    expect([...byItem.keys()].sort()).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `item_${n}`).sort()
    );
    for (const ids of byItem.values()) expect(ids.size).toBe(1);
    const moved = [...windows.values()].filter((w) => w.bufferKey === move);
    expect(moved.map((w) => w.items.map((i) => idOf(i.item)))).toEqual([
      ["item_1", "item_3", "item_4"],
      ["item_5", "item_6"],
    ]);
  });

  // Catches: a consumer whose clock runs behind proposing an epoch that has already begun for
  // everyone else (a new owner of the old shard would then route its replayed items differently).
  it("dates a new epoch by the store's clock when it is ahead", async () => {
    const ahead = 90_000;
    const store = memoryStore({ now: () => Date.now() + ahead });
    const now = await storeClock(store);
    expect(now).toBeGreaterThanOrEqual(Date.now() + ahead - 1_000);
    const next = nextLayout([{ count: 1, from: 0 }], 4, now);
    expect(next.epochs[1]!.from).toBeGreaterThanOrEqual(
      Date.now() + ahead + RESHARD_NOTICE_MS - 1_000
    );
  });
});

/** Makes the first PUT of a key under `part` land and then throw, as if the answer was lost. */
function loseFirstAnswer(store: ReturnType<typeof memoryStore>, part: string) {
  const put = store.client.putObjectIfAbsent.bind(store.client);
  let lost = false;
  (store.client as any).putObjectIfAbsent = async (
    key: string,
    body: Uint8Array<ArrayBuffer>,
    type: string,
    signal?: AbortSignal
  ) => {
    const result = await put(key, body, type, signal);
    if (!lost && key.includes(part)) {
      lost = true;
      throw new Error("socket hang up");
    }
    return result;
  };
  return () => lost;
}

describe("Writes whose answer is lost", () => {
  // Catches: a shard log PUT that landed with its answer lost retried as a new entry (its windows
  // logged and triggered twice) or seen on retry as another owner's (the shard stops).
  it("recognises its own shard log entry on retry and logs each window once", async () => {
    const store = memoryStore();
    const shard = owner(store, "a", 1);
    await shard.restore(["w"]);
    const lost = loseFirstAnswer(store, "/log/");

    [1, 2, 3].forEach((n, i) => shard.receive(item(n), ["w", 1, i]));
    shard.cursors.set("w", 1);
    shard.readEnd("w");
    await expect(shard.writeLog(Date.now(), 0)).rejects.toThrow("socket hang up");
    expect(lost()).toBe(true);
    expect(shard.untriggered.size).toBe(0);

    // Items read before the retry wait for the next entry.
    [4, 5, 6].forEach((n, i) => shard.receive(item(n), ["w", 2, i]));
    shard.cursors.set("w", 2);
    expect(await shard.writeLog(Date.now(), 0)).toBe(true);
    expect(await shard.writeLog(Date.now(), 0)).toBe(true);

    const logs = [...store.objects.keys()].filter((k) => k.includes("/log/"));
    const sealed = logs.flatMap((k) => JSON.parse(store.objects.get(k)!.body).sealed);
    expect(sealed).toHaveLength(2);
    const byItem = itemsByWindow(new Map([...shard.untriggered.values()].map((w) => [w.id, w])));
    expect(byItem.size).toBe(6);
    for (const ids of byItem.values()) expect(ids.size).toBe(1);
  });

  // Catches: a WAL PUT that landed with its answer lost written again at the next number (the
  // items stored twice) or reported to the caller as failed.
  it("acks a WAL write whose answer was lost once, and writes the next batch at the next number", async () => {
    const store = memoryStore();
    const lost = loseFirstAnswer(store, "/wal/");
    const ingest = new BufferIngest(store, 10);

    await ingest.append(item(1));
    expect(lost()).toBe(true);
    await ingest.append(item(2));

    const wal = [...store.objects.keys()].filter((k) => k.startsWith("b/wal/")).sort();
    expect(
      wal.map((k) => (JSON.parse(store.objects.get(k)!.body).items as BufferItem[]).map(idOf))
    ).toEqual([["item_1"], ["item_2"]]);
    expect(wal[1]).toMatch(/\/2$/);
  });
});

describe("BufferConsumer acquiring", () => {
  // Catches: a shard restored before the consumer has listed any writer, so a writer it doesn't
  // know of is read after catch-up, its triggered items run twice and its retries aren't deduped.
  it("takes no shard until it has listed the writers", async () => {
    const store = memoryStore();
    const consumer = new BufferConsumer(store, new ShardMap([{ count: 1, from: 0 }], Date.now()));
    await (consumer as any).tryAcquire(0);
    expect((consumer as any).owned.size).toBe(0);
    expect([...store.objects.keys()].some((k) => k.includes("lease"))).toBe(false);

    (consumer as any).lastList = Date.now();
    await (consumer as any).tryAcquire(0);
    expect((consumer as any).owned.size).toBe(1);
    (consumer as any).owned.get(0).shard.stopped = true;
  });
});

describe("BufferConsumer reading", () => {
  // Catches: a consumer whose shards stand at different cursors for one writer (one just taken
  // over, one caught up) handing an object to a shard that already read it, or skipping one.
  it("hands each WAL object once to every shard that hasn't read it", async () => {
    const store = memoryStore();
    const keyIn = (shard: number) => {
      for (let i = 0; ; i++)
        if (shardOf({ envId: "env", task: "t", bufferKey: `k${i}` }, 2) === shard) return `k${i}`;
    };
    const keys = [keyIn(0), keyIn(1)];
    for (let seq = 1; seq <= 6; seq++) {
      const items = keys.map((bufferKey) => ({ ...item(seq), bufferKey }));
      await store.client.putObject(
        store.key(`wal/w/${seq}`),
        JSON.stringify({ instance: "w", seq, batch: `b${seq}`, items }),
        "application/json"
      );
    }

    const consumer = new BufferConsumer(store, new ShardMap([{ count: 2, from: 0 }], Date.now()));
    const received = new Map<number, number[]>();
    for (const id of [0, 1]) {
      const shard = new BufferShard(id, store, "c", 1);
      shard.leaseExpiresAt = Number.POSITIVE_INFINITY;
      await shard.restore(["w"]);
      received.set(id, []);
      const receive = shard.receive.bind(shard);
      shard.receive = (it, ref) => {
        received.get(id)!.push(ref[1]);
        receive(it, ref);
      };
      (consumer as any).owned.set(id, { ready: true, shard, etag: "", lease: {} });
    }
    // Shard 0 has read up to 4 already; shard 1 starts from the beginning.
    (consumer as any).owned.get(0).shard.cursors.set("w", 4);
    (consumer as any).writers.set("w", {
      heartbeatAt: Date.now(),
      nextReadAt: 0,
      backoffMs: 0,
      prefetch: 1,
      readOkAt: 0,
      itemsAt: undefined,
    });

    await (consumer as any).readWriter("w");

    expect(received.get(0)).toEqual([5, 6]);
    expect(received.get(1)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const id of [0, 1]) expect((consumer as any).owned.get(id).shard.cursor("w")).toBe(6);
  });
});
