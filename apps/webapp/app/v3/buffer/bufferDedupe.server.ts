import { createHash } from "node:crypto";
import type { BufferItem } from "./bufferItem.server";

/**
 * `hashes`: each key's 64-bit hash as 11 base64url characters, concatenated. `expires`: ms
 * from the snapshot's `at` until each one expires, in the same order (exact: a key used again just
 * after a short TTL ends is a new item). About 19 bytes per key.
 */
export type PackedDedupe = { hashes: string; expires: number[] };

/** Idempotency keys dedupe for at most this long, and this long by default. */
export const IDEMPOTENCY_HORIZON_MS = 60 * 60 * 1000;
/**
 * A request id only has to outlast one call's SDK retries (up to 60s after its first attempt), so
 * it's kept for less than an idempotency key: every item without a key carries one.
 */
const REQUEST_ID_HORIZON_MS = 10 * 60 * 1000;
const HASH_CHARS = 11;

/**
 * The dedupe set keeps a 64-bit hash of `(envId, task, bufferKey, idempotencyKey)` and of
 * `(envId, task, bufferKey, request id)`, not the keys. The fields are JSON-encoded, so no two
 * different tuples share an input (a bufferKey and a key can both hold colons). The scope includes
 * the bufferKey so it lives in one shard. Two keys share a hash with odds of about n^2 / 2^65 (1e-9
 * at 225k keys in a shard), and the cost is one item dropped as a repeat.
 *
 * An item with both gets both entries: the key holds for its own idempotency TTL (at most the
 * horizon), the request id for the SDK's retries, so a retry of one call is dropped even after a
 * short key TTL has run out. Both count from the item's `at`.
 */
export function dedupeEntries(item: BufferItem): { hash: string; expiresAt: number }[] {
  const entries: { hash: string; expiresAt: number }[] = [];
  if (item.idem !== undefined) {
    const ttl = Math.min(item.idemTtlMs ?? IDEMPOTENCY_HORIZON_MS, IDEMPOTENCY_HORIZON_MS);
    entries.push({ hash: dedupeHash(item, "idem", item.idem), expiresAt: item.at + ttl });
  }
  if (item.rid !== undefined) {
    entries.push({
      hash: dedupeHash(item, "rid", item.rid),
      expiresAt: item.at + REQUEST_ID_HORIZON_MS,
    });
  }
  return entries;
}

function dedupeHash(item: BufferItem, kind: "idem" | "rid", key: string): string {
  return createHash("sha256")
    .update(JSON.stringify([item.envId, item.task, item.bufferKey, kind, key]))
    .digest()
    .subarray(0, 8)
    .toString("base64url");
}

export function packDedupe(seen: Map<string, number>, at: number): PackedDedupe {
  return packAndPrune(seen, at, Number.NEGATIVE_INFINITY);
}

/**
 * `packDedupe` as JSON text, dropping entries that expire at or before `horizon` in the same pass.
 * A shard can hold millions of entries and this runs on the consumer's event loop, so it skips
 * JSON.stringify's scan of the hashes (base64url needs no escaping) and a separate prune pass.
 */
export function packDedupeJson(seen: Map<string, number>, at: number, horizon: number): string {
  const { hashes, expires } = packAndPrune(seen, at, horizon);
  return `{"hashes":"${hashes}","expires":[${expires.join(",")}]}`;
}

function packAndPrune(seen: Map<string, number>, at: number, horizon: number): PackedDedupe {
  const hashes = new Array<string>(seen.size);
  const expires = new Array<number>(seen.size);
  let n = 0;
  // forEach, not for-of: no entry array per key, about a third faster at millions of entries.
  seen.forEach((expiresAt, hash) => {
    if (expiresAt <= horizon) {
      seen.delete(hash);
      return;
    }
    hashes[n] = hash;
    expires[n++] = expiresAt - at;
  });
  hashes.length = n;
  expires.length = n;
  return { hashes: hashes.join(""), expires };
}

/**
 * Keeps every entry: an item accepted before a long consumer outage may still be unread, so
 * entries are pruned later against what has been read (`dedupeHorizon`), never the clock.
 */
export function unpackDedupe(packed: PackedDedupe, at: number, into: Map<string, number>) {
  packed.expires.forEach((ms, i) => {
    into.set(packed.hashes.slice(i * HASH_CHARS, (i + 1) * HASH_CHARS), at + ms);
  });
}
