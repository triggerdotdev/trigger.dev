/** One item accepted for a buffered task, as written to a WAL object. */
export type BufferItem = {
  envId: string;
  task: string;
  /** "" when the caller gave no bufferKey. */
  bufferKey: string;
  /** The region the window's run goes to; absent means the project default when it closes. */
  region?: string;
  data?: string;
  dataType: string;
  /** Caller's idempotency key; the consumer drops repeats per (env, task, bufferKey). */
  idem?: string;
  /** How long `idem` dedupes for (ms), at most an hour. Absent means an hour. */
  idemTtlMs?: number;
  /**
   * The SDK's id for this item, the same on every retry of one call. Without `idem`, the consumer
   * drops repeats of it, so a retry after an ambiguous failure (stored, but the caller saw an
   * error) doesn't add the item twice.
   */
  rid?: string;
  tags?: string[];
  /** Sent as a test (the dashboard test page). A window of only test items runs as a test run. */
  test?: boolean;
  /** Accept time (ms). A window's deadline is its first item's `at` plus `maxDelayMs`. */
  at: number;
  /** The task's window settings when the item was accepted. */
  maxItems: number;
  maxDelayMs: number;
};

/**
 * `wal/<instance>/<seq>`: one ingest batch, or a tombstone that ends the prefix. `batch` is unique
 * per batch, so a retried PUT recognises its own earlier attempt.
 */
export type WalObject =
  | { instance: string; seq: number; batch: string; items: BufferItem[] }
  | { retired: true };

/** Windows above this many bytes (`windowItemBytes`) close and the next item opens a new window. */
export const WINDOW_BYTE_CAP = 3 * 1024 * 1024;

/** The largest buffered item, in UTF-8 bytes of its serialized payload. */
export const MAX_ITEM_BYTES = 128 * 1024;

/** An item's size as the byte caps count it. */
export const itemBytes = (item: { data?: string }) =>
  item.data ? Buffer.byteLength(item.data, "utf8") : 0;

/**
 * An item's size toward `WINDOW_BYTE_CAP`: its payload as the window's envelope stores it, a JSON
 * string, so escaping counts (a payload of quotes takes about twice its bytes there).
 */
export const windowItemBytes = (item: { data?: string }) =>
  item.data ? Buffer.byteLength(JSON.stringify(item.data), "utf8") : 0;
