import { logger } from "~/services/logger.server";
import type { BufferItem } from "./bufferItem.server";
import {
  bufferPaths,
  jsonBody,
  readJson,
  storeClock,
  type BufferStore,
} from "./bufferStore.server";

/**
 * From `from` (ms, compared with each item's `at`), items go to `hash mod count`. `shards.json`
 * holds the epochs in order; an epoch is appended at least `RESHARD_NOTICE_MS` ahead, so every
 * consumer reads it before any item it applies to.
 */
type ShardEpoch = { count: number; from: number };
/** `shards.json`. Prefixes from before resharding hold `{ count }`. */
export type ShardLayout = { epochs: ShardEpoch[] } | { count: number };

export const RESHARD_NOTICE_MS = 60_000;
/** Consumers re-read `shards.json` this often. */
export const SHARD_MAP_REFRESH_MS = 10_000;
/**
 * A consumer routes no item stamped later than its last read of `shards.json` plus this (the
 * notice, less a margin for refresh delays and clock skew between API servers and consumers).
 */
const ROUTE_AHEAD_MS = RESHARD_NOTICE_MS - 20_000;
/** A new epoch is refused while the last one began less than this ago: its handoffs may still run. */
const RESHARD_MIN_GAP_MS = 10 * 60 * 1000;
/** One change multiplies the count by at most this: every source hands off to at most 3 new shards. */
const RESHARD_MAX_FACTOR = 4;
/** Every shard id ever used stays, so the total is capped. */
const MAX_SHARDS = 256;

/** FNV-1a of (env, task, bufferKey): which shard holds an item's window, out of `count`. */
export function shardOf(item: Pick<BufferItem, "envId" | "task" | "bufferKey">, count: number) {
  const s = `${item.envId}\n${item.task}\n${item.bufferKey}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % count;
}

export function epochsOf(layout: ShardLayout): ShardEpoch[] {
  return "epochs" in layout ? layout.epochs : [{ count: layout.count, from: 0 }];
}

/**
 * Which shard an item belongs to, by the epoch its `at` falls in. Counts only grow, each to a
 * multiple of the last, so shard ids keep their meaning: shard `b` born at epoch `e` takes over
 * some keys of shard `b mod count(e - 1)`, and no shard ever gains keys from another existing one.
 */
export class ShardMap {
  constructor(
    readonly epochs: ShardEpoch[],
    /** When `shards.json` was last read. */
    readonly checkedAt: number
  ) {}

  /** Shard ids in use: every epoch's shards stay. */
  get count() {
    return this.epochs[this.epochs.length - 1]!.count;
  }

  /** Items stamped at or after this may belong to an epoch this consumer hasn't read yet. */
  get routableUntil() {
    return this.checkedAt + ROUTE_AHEAD_MS;
  }

  epochAt(at: number) {
    let e = 0;
    while (e + 1 < this.epochs.length && this.epochs[e + 1]!.from <= at) e++;
    return e;
  }

  shardOf(item: Pick<BufferItem, "envId" | "task" | "bufferKey" | "at">) {
    return shardOf(item, this.epochs[this.epochAt(item.at)]!.count);
  }

  /** The epoch `shard` was added in (0 for the first epoch's shards). */
  bornAt(shard: number) {
    return this.epochs.findIndex((epoch) => shard < epoch.count);
  }

  /** The shard whose moving keys `shard` takes when it's born at `epoch`. */
  sourceOf(shard: number, epoch: number) {
    return shard % this.epochs[epoch - 1]!.count;
  }

  /** Epochs at which `shard` hands some of its keys to new shards, in order. */
  handoffEpochs(shard: number) {
    const epochs: number[] = [];
    for (let e = this.bornAt(shard) + 1; e < this.epochs.length; e++) epochs.push(e);
    return epochs;
  }
}

/**
 * The layout after a consumer configured for `desired` shards starts: the same, or one more epoch
 * `RESHARD_NOTICE_MS` from now. Shrinking, a count that isn't a multiple, more than 4x or 256 in
 * all, and a change while the last one may still be handing off are refused (the prefix keeps its count).
 */
export function nextLayout(
  epochs: ShardEpoch[],
  desired: number,
  now: number
): { epochs: ShardEpoch[]; changed: boolean; refused?: string } {
  const last = epochs[epochs.length - 1]!;
  if (desired === last.count) return { epochs, changed: false };
  if (desired < last.count) {
    return { epochs, changed: false, refused: "shard counts can only grow" };
  }
  if (desired % last.count !== 0) {
    return {
      epochs,
      changed: false,
      refused: `the new count must be a multiple of the current one (${last.count})`,
    };
  }
  if (desired > last.count * RESHARD_MAX_FACTOR) {
    return {
      epochs,
      changed: false,
      refused: `one change can grow the count at most ${RESHARD_MAX_FACTOR}x (to ${last.count * RESHARD_MAX_FACTOR})`,
    };
  }
  if (desired > MAX_SHARDS) {
    return {
      epochs,
      changed: false,
      refused: `the most shards a prefix can have is ${MAX_SHARDS}`,
    };
  }
  if (now - last.from < RESHARD_MIN_GAP_MS) {
    return { epochs, changed: false, refused: "the previous change is less than 10 minutes old" };
  }
  return { epochs: [...epochs, { count: desired, from: now + RESHARD_NOTICE_MS }], changed: true };
}

/** The epochs in `shards.json`, or undefined when there's none yet. */
export async function readShardEpochs(store: BufferStore): Promise<ShardEpoch[] | undefined> {
  const layout = await readJson<ShardLayout>(store, bufferPaths.shardLayout);
  return layout ? epochsOf(layout) : undefined;
}

/**
 * Reads `shards.json` (creating it on a new prefix). A configured count larger than the prefix's,
 * and a multiple of it, adds an epoch that starts `RESHARD_NOTICE_MS` from now; anything else
 * keeps the prefix's count, which every consumer follows.
 */
export async function adoptShardLayout(store: BufferStore, desired: number): Promise<ShardMap> {
  const key = store.key(bufferPaths.shardLayout);
  for (;;) {
    const current = await store.client.getObjectWithEtag(key);
    const epochs = current
      ? epochsOf(JSON.parse(current.body) as ShardLayout)
      : [{ count: desired, from: 0 }];
    // A new epoch's `from` must be ahead of every consumer's routing, so take the later clock.
    const now =
      current && desired !== epochs[epochs.length - 1]!.count
        ? await storeClock(store)
        : Date.now();
    const next = current ? nextLayout(epochs, desired, now) : { epochs, changed: true };
    if (next.refused) {
      logger.warn("Buffer consumer keeps the prefix's shard count", {
        configured: desired,
        prefixShardCount: epochs[epochs.length - 1]!.count,
        reason: next.refused,
      });
    }
    if (!next.changed) return new ShardMap(epochs, Date.now());
    const result = await store.client.putObjectConditional(
      key,
      jsonBody({ epochs: next.epochs } satisfies ShardLayout),
      "application/json",
      current?.etag
    );
    // Another consumer changed it first: read it again.
    if (result === "conflict") continue;
    if (current) {
      logger.info("Buffer shard count changing", {
        from: epochs[epochs.length - 1]!.count,
        to: desired,
        at: new Date(next.epochs[next.epochs.length - 1]!.from).toISOString(),
      });
    }
    return new ShardMap(next.epochs, Date.now());
  }
}
