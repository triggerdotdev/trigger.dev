import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("~/env.server", () => ({ env: {} }));
vi.mock("~/v3/objectStore.server", () => ({}));
vi.mock("~/services/logger.server", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {} },
}));
vi.mock("~/services/rateLimiter.server", () => ({ RateLimiter: class {} }));
vi.mock("~/services/signals.server", () => ({
  signalsEmitter: { on: () => {} },
}));

import { BUFFER_ENVELOPE_PACKET_TYPE, BufferEnvelope } from "@trigger.dev/core/v3";
import { parsePacketAsJson } from "@trigger.dev/core/v3/utils/ioSerialization";
import type { BufferItem, WalObject } from "~/v3/buffer/bufferItem.server";
import type { BufferStore } from "~/v3/buffer/bufferStore.server";
import { dedupeEntries } from "~/v3/buffer/bufferDedupe.server";
import { BufferShard, type LoggedWindow } from "~/v3/buffer/bufferShard.server";
import { epochsOf, ShardMap, shardOf, type ShardLayout } from "~/v3/buffer/bufferShardMap.server";
import type { BufferObjectStoreClient as ObjectStoreClient } from "~/v3/buffer/bufferObjectStoreClient.server";

/**
 * Format vectors: objects in the buffer's bucket as a build wrote them, checked in. Today's code
 * must read every one the same way, so a change to a stored format that would strand data already
 * in a bucket (WAL objects, shard logs, snapshots, handoffs, `shards.json`) or in a run's payload
 * (the envelope) fails here. Add a new vectors file for a new format version; never edit an old one.
 *
 * `WRITE_BUFFER_VECTORS=1` writes `bufferFormatVectors.v1.json` from the scenario below, for a
 * new version only.
 */
const VECTORS = join(__dirname, "fixtures", "bufferFormatVectors.v1.json");

/** A fixed clock: the scenario's times are part of the vectors. */
const T = 1_800_000_000_000;
const FROM = T + 1_000;

function memoryStore() {
  const objects = new Map<string, { body: string; etag: string }>();
  let etags = 0;
  const put = (key: string, body: string) => {
    const etag = `"${++etags}"`;
    objects.set(key, { body, etag });
    return { etag };
  };
  const text = (body: Uint8Array | string) =>
    typeof body === "string" ? body : new TextDecoder().decode(body);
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
      return [...objects.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((key) => ({ key, lastModified: T }));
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

const idOf = (it: BufferItem) => JSON.parse(it.data!) as string;

const keyIn = (shard: number) => {
  for (let i = 0; ; i++)
    if (shardOf({ envId: "env", task: "t", bufferKey: `k${i}` }, 2) === shard) return `k${i}`;
};
const STAY = keyIn(0);
const MOVE = keyIn(1);

const item = (n: number, bufferKey: string, at: number, extra: Partial<BufferItem> = {}) =>
  ({
    envId: "env",
    task: "t",
    bufferKey,
    data: JSON.stringify(`item_${n}`),
    dataType: "application/json",
    at,
    maxItems: 3,
    maxDelayMs: 60_000,
    ...extra,
  }) satisfies BufferItem;

/** Reads the WAL into the shard as the consumer does: observe, then route by the map. */
async function read(store: Store, shard: BufferShard, map: () => ShardMap) {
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
}

function shardOwner(
  store: Store,
  id: number,
  consumer: string,
  epoch: number,
  map: () => ShardMap
) {
  const shard = new BufferShard(id, store, consumer, epoch, map);
  shard.leaseExpiresAt = Number.POSITIVE_INFINITY;
  return shard;
}

async function mapOf(store: Store) {
  const layout = JSON.parse((await store.client.getObjectIfExists(store.key("shards.json")))!);
  return new ShardMap(epochsOf(layout as ShardLayout), T);
}

/**
 * Writes the vectors: shard 0 reads items before and after a reshard from 1 to 2 shards,
 * snapshots before the epoch, logs its windows and hands the moving key's open window and dedupe
 * set to shard 1. Items carry a region, an idempotency key with a TTL, a request id and tags.
 */
async function writeVectors(store: Store) {
  const put = (path: string, value: unknown) =>
    store.client.putObject(store.key(path), JSON.stringify(value), "application/json");
  await put("shards.json", {
    epochs: [
      { count: 1, from: 0 },
      { count: 2, from: FROM },
    ],
  } satisfies ShardLayout);
  await put("reg/w", {});
  const map = await mapOf(store);
  const wal = (seq: number, items: BufferItem[]) =>
    put(`wal/w/${seq}`, {
      instance: "w",
      seq,
      batch: `batch_${seq}`,
      items,
    } satisfies WalObject);

  const src = shardOwner(store, 0, "a", 1, () => map);
  await src.restore(["w"]);
  await wal(1, [
    item(1, STAY, FROM - 500, {
      region: "eu-central-1",
      tags: ["vec"],
      rid: "req_1",
    }),
    item(2, MOVE, FROM - 400, { idem: "idem", idemTtlMs: 30 * 60 * 1000 }),
    item(3, MOVE, FROM - 300, { rid: "req_3" }),
  ]);
  await read(store, src, () => map);
  await src.maybeSnapshot(FROM - 200, 0, true);
  await wal(2, [
    item(4, STAY, FROM + 100, { region: "eu-central-1", rid: "req_4" }),
    item(5, MOVE, FROM + 100),
    item(6, MOVE, FROM + 150, { idem: "idem", idemTtlMs: 30 * 60 * 1000 }),
  ]);
  await wal(3, [item(7, STAY, FROM + 2_500, { region: "eu-central-1" })]);
  await read(store, src, () => map);
  expect(await src.writeLog(FROM + 2_600, 0, ["w"])).toBe(true);
  await src.publishHandoff();
  // A seal after the handoff, so the log has an entry with sealed windows and a triggered list.
  src.closeDue(Number.MAX_SAFE_INTEGER);
  expect(await src.writeLog(FROM + 70_000, 0, ["w"])).toBe(true);
  for (const w of [...src.untriggered.values()]) src.markTriggered(w.id);
  expect(await src.writeLog(FROM + 80_000, 0, ["w"])).toBe(true);
  await src.maybeSnapshot(FROM + 90_000, 0, true);

  const vectors: Record<string, unknown> = {};
  for (const [key, { body }] of [...store.objects].sort(([a], [b]) => a.localeCompare(b)))
    vectors[store.pathOf(key)] = JSON.parse(body);
  writeFileSync(VECTORS, JSON.stringify(vectors, null, 2) + "\n");
}

function loadVectors(filter: (path: string) => boolean = () => true) {
  const store = memoryStore();
  const vectors = JSON.parse(readFileSync(VECTORS, "utf8")) as Record<string, unknown>;
  for (const [path, value] of Object.entries(vectors))
    if (filter(path))
      store.objects.set(store.key(path), {
        body: JSON.stringify(value),
        etag: `"v"`,
      });
  return { store, vectors };
}

const itemsOf = (windows: Iterable<LoggedWindow>) =>
  [...windows]
    .map((w) => ({
      bufferKey: w.bufferKey,
      region: w.region,
      ids: w.items.map((i) => idOf(i.item)),
    }))
    .sort((a, b) => a.ids[0]!.localeCompare(b.ids[0]!));

describe("buffer format vectors v1", () => {
  if (process.env.WRITE_BUFFER_VECTORS === "1") {
    it("writes the vectors", () => writeVectors(memoryStore()));
    return;
  }

  // Catches: a layout change that moves existing keys or loses the epochs of a reshard.
  it("reads shards.json with epochs", async () => {
    const { store } = loadVectors();
    const map = await mapOf(store);
    expect(map.epochs).toEqual([
      { count: 1, from: 0 },
      { count: 2, from: FROM },
    ]);
    expect(map.shardOf({ envId: "env", task: "t", bufferKey: MOVE, at: FROM - 1 })).toBe(0);
    expect(map.shardOf({ envId: "env", task: "t", bufferKey: MOVE, at: FROM })).toBe(1);
    expect(map.shardOf({ envId: "env", task: "t", bufferKey: STAY, at: FROM })).toBe(0);
    expect(epochsOf({ count: 16 })).toEqual([{ count: 16, from: 0 }]);
  });

  // Catches: a WAL field renamed or reinterpreted, or the dedupe hash changing (a retry across a
  // deploy would run twice).
  it("reads a WAL object with region, idempotency TTL, request id and tags", () => {
    const { vectors } = loadVectors();
    const wal = vectors["wal/w/1"] as Extract<WalObject, { items: unknown }>;
    expect(wal).toMatchObject({ instance: "w", seq: 1, batch: "batch_1" });
    const [first, second, third] = wal.items;
    expect(first).toMatchObject({
      region: "eu-central-1",
      tags: ["vec"],
      rid: "req_1",
    });
    expect(dedupeEntries(second!)).toEqual([
      { hash: "OnPEUtDjLQk", expiresAt: FROM - 400 + 1_800_000 },
    ]);
    expect(dedupeEntries(third!)).toEqual([
      { hash: "xahuXx5B3JE", expiresAt: FROM - 300 + 600_000 },
    ]);
  });

  // Catches: a snapshot or log entry the next owner can't restore from: windows lost, run again
  // or regrouped, cursors moved, or the dedupe set dropped.
  it("restores shard 0 from its snapshot and log", async () => {
    const { store, vectors } = loadVectors();
    const map = await mapOf(store);
    const snaps = Object.keys(vectors).filter((p) => p.startsWith("shard/0/snap/"));
    const logs = Object.keys(vectors).filter((p) => p.startsWith("shard/0/log/"));
    expect(snaps.length).toBeGreaterThan(0);
    expect(logs.length).toBeGreaterThan(1);

    const shard = shardOwner(store, 0, "next", 2, () => map);
    await shard.restore(["w"]);
    expect(shard.cursor("w")).toBe(3);
    await read(store, shard, () => map);
    expect(shard.caughtUp).toBe(true);
    // Every window was logged triggered before the last snapshot: nothing runs again.
    shard.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await shard.writeLog(FROM + 100_000, 0, ["w"])).toBe(true);
    expect(shard.untriggered.size).toBe(0);
    // The restored dedupe set still drops a retry of item 4 (by its request id).
    shard.receive(item(40, STAY, FROM + 3_000, { region: "eu-central-1", rid: "req_4" }), [
      "w",
      4,
      0,
    ]);
    shard.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await shard.writeLog(FROM + 110_000, 0, ["w"])).toBe(true);
    expect(shard.untriggered.size).toBe(0);
  });

  // Catches: a reader of an older log replaying it differently: restoring from the snapshot taken
  // before the reshard must reach the same windows the source logged.
  it("replays the log after the pre-epoch snapshot to the same windows", async () => {
    const { store, vectors } = loadVectors();
    const map = await mapOf(store);
    const snaps = Object.keys(vectors)
      .filter((p) => p.startsWith("shard/0/snap/"))
      .sort((a, b) => Number(a.split("/").pop()) - Number(b.split("/").pop()));
    // Drop every snapshot but the first, and the log entries that marked windows triggered.
    for (const p of snaps.slice(1)) store.objects.delete(store.key(p));
    const logs = Object.entries(vectors).filter(([p]) => p.startsWith("shard/0/log/"));
    for (const [p, entry] of logs)
      if ((entry as { triggered: string[] }).triggered.length > 0)
        store.objects.delete(store.key(p));

    const shard = shardOwner(store, 0, "next", 2, () => map);
    await shard.restore(["w"]);
    await read(store, shard, () => map);
    shard.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await shard.writeLog(FROM + 100_000, 0, ["w"])).toBe(true);
    expect(itemsOf(shard.untriggered.values())).toEqual([
      {
        bufferKey: STAY,
        region: "eu-central-1",
        ids: ["item_1", "item_4", "item_7"],
      },
    ]);
  });

  // Catches: a handoff the new shard can't start from: the moved window split or lost, or a
  // retry across the change (item 6 repeats item 2's key) run twice.
  it("starts shard 1 from shard 0's handoff", async () => {
    const { store, vectors } = loadVectors((p) => !p.startsWith("shard/1/"));
    expect(Object.keys(vectors).filter((p) => p.startsWith("shard/0/handoff/"))).toEqual([
      "shard/0/handoff/1",
    ]);
    const map = await mapOf(store);
    const shard = shardOwner(store, 1, "b", 1, () => map);
    await shard.restore(["w"]);
    expect(shard.cursor("w")).toBe(1);
    await read(store, shard, () => map);
    shard.closeDue(Number.MAX_SAFE_INTEGER);
    expect(await shard.writeLog(FROM + 100_000, 0, ["w"])).toBe(true);
    expect(itemsOf(shard.untriggered.values())).toEqual([
      {
        bufferKey: MOVE,
        region: undefined,
        ids: ["item_2", "item_3", "item_5"],
      },
    ]);
  });

  // Catches: the run payload envelope changing shape, which deployed workers (older SDKs) parse.
  it("reads the SDK envelope", async () => {
    const envelope =
      '{"items":[{"data":"{\\"id\\":\\"a\\",\\"n\\":1}","dataType":"application/json"},' +
      '{"data":"{\\"json\\":{\\"at\\":\\"2027-01-15T08:00:00.000Z\\"},\\"meta\\":{\\"values\\":{\\"at\\":[\\"Date\\"]}}}","dataType":"application/super+json"}]}';
    expect(BUFFER_ENVELOPE_PACKET_TYPE).toBe("application/x-trigger-buffer+json");
    expect(BufferEnvelope.parse(JSON.parse(envelope)).items).toHaveLength(2);
    expect(
      await parsePacketAsJson({
        data: envelope,
        dataType: BUFFER_ENVELOPE_PACKET_TYPE,
      })
    ).toEqual([{ id: "a", n: 1 }, { at: "2027-01-15T08:00:00.000Z" }]);
  });
});
