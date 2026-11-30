import { meter } from "~/v3/tracer.server";

/**
 * Buffered tasks metrics. No environment, task, key or window labels: like the rest of the
 * webapp's metrics they stay a small fixed set, and per-environment detail is in the logs and the
 * window spans. The process (service, instance) comes from the resource.
 */

const ms = { unit: "ms" };

export const bufferMetrics = {
  // Ingest
  itemsAccepted: meter.createCounter("buffered_tasks.items.accepted", {
    description: "Buffered items written to the WAL and acknowledged",
  }),
  itemsRefused: meter.createCounter("buffered_tasks.items.refused", {
    description: "Buffered items refused by ingest, by reason (held_windows, held_items, store)",
  }),
  walWrite: meter.createHistogram("buffered_tasks.wal.write.duration", {
    ...ms,
    description: "Writing one WAL object, retries included, by outcome (its count is objects/s)",
  }),
  walObjectItems: meter.createHistogram("buffered_tasks.wal.object.items", {
    description: "Items per WAL object written",
  }),

  // Object store, every role
  storeRequests: meter.createCounter("buffered_tasks.store.requests", {
    description: "Buffer object store requests by kind (put, get, list, delete), area and outcome",
  }),
  storeRequestDuration: meter.createHistogram("buffered_tasks.store.request.duration", {
    ...ms,
    description: "Buffer object store request duration by kind",
  }),

  // Consumer
  windowsTriggered: meter.createCounter("buffered_tasks.windows.triggered", {
    description:
      "Windows that got their run, by close reason (count, time, size) and outcome (run, failed_run, dropped)",
  }),
  windowItems: meter.createHistogram("buffered_tasks.window.items", {
    description: "Items per window run, by close reason",
  }),
  windowCloseDelay: meter.createHistogram("buffered_tasks.window.close_delay", {
    ...ms,
    description:
      "From when a window was due (its deadline, or when it filled) to its run being created",
  }),
  windowTriggerFailures: meter.createCounter("buffered_tasks.window.trigger_failures", {
    description: "Window trigger attempts that failed and will be retried",
  }),
  snapshotBytes: meter.createHistogram("buffered_tasks.snapshot.bytes", {
    unit: "By",
    description: "Size of a shard snapshot",
  }),
  snapshotPack: meter.createHistogram("buffered_tasks.snapshot.pack.duration", {
    ...ms,
    description: "Building and serialising a shard snapshot (blocks the consumer's event loop)",
  }),
  tick: meter.createHistogram("buffered_tasks.consumer.tick.duration", {
    ...ms,
    description:
      "One consumer loop pass, by loop (read: WAL read pass, seal: one shard's seal and log write)",
  }),
};

/** What a consumer process holds right now, read when metrics are exported. */
export type ConsumerGauges = {
  shards: number;
  /** Shards in the map this consumer works from; the sum of `shards` over consumers falls short of it while some have no owner. */
  shardMap: number;
  /** Per writer, how old the items being read are while behind, or how long since a read got an answer; the max. */
  lagMs: number;
  heldWindows: number;
  heldItems: number;
  /** How far past due the oldest window without a run is (0 when none is). */
  overdueMs: number;
  dedupeEntries: number;
  /** Environments whose window triggers are backing off after failures. */
  envsBackingOff: number;
  /** How long the longest-failing environment has been backing off. */
  backoffMs: number;
};

/** Ingest's view of the held caps: the highest fraction of a cap any environment uses. */
export type IngestGauges = { pendingItems: number; heldCapRatio: number };

let consumerGauges: (() => ConsumerGauges) | undefined;
let ingestGauges: (() => IngestGauges) | undefined;

export function observeBufferConsumer(read: () => ConsumerGauges) {
  consumerGauges = read;
}

export function observeBufferIngest(read: () => IngestGauges) {
  ingestGauges = read;
}

const gauge = (name: string, description: string, unit?: string) =>
  meter.createObservableGauge(name, { description, ...(unit ? { unit } : {}) });

const consumer = {
  shards: gauge("buffered_tasks.consumer.shards", "Shards this consumer owns and has restored"),
  shardMap: gauge(
    "buffered_tasks.shard_map.shards",
    "Shards in the shard map, as each consumer sees it (sum of consumer.shards below it means some have no owner)"
  ),
  lagMs: gauge(
    "buffered_tasks.consumer.lag",
    "How far a consumer is behind its WAL writers: the age of the items it is reading, or the time since a read got an answer (max over writers)",
    "ms"
  ),
  heldWindows: gauge(
    "buffered_tasks.held.windows",
    "Windows without a run yet in this consumer's shards (sum over consumers for the total)"
  ),
  heldItems: gauge(
    "buffered_tasks.held.items",
    "Items without a run yet in this consumer's shards (sum over consumers for the total)"
  ),
  overdueMs: gauge(
    "buffered_tasks.window.overdue",
    "How far past due the oldest window without a run is, in this consumer's shards",
    "ms"
  ),
  dedupeEntries: gauge(
    "buffered_tasks.dedupe.entries",
    "Idempotency keys and request ids held for dedupe in this consumer's shards"
  ),
  envsBackingOff: gauge(
    "buffered_tasks.trigger_backoff.environments",
    "Environments whose window triggers are backing off after failures"
  ),
  backoffMs: gauge(
    "buffered_tasks.trigger_backoff.duration",
    "How long the longest-failing environment's window triggers have been backing off",
    "ms"
  ),
};
const ingest = {
  pendingItems: gauge(
    "buffered_tasks.ingest.pending",
    "Items accepted by ingest, not yet in a WAL write"
  ),
  heldCapRatio: gauge(
    "buffered_tasks.held.cap_ratio",
    "Highest fraction of a held cap (windows or items) any one environment uses"
  ),
};

meter.addBatchObservableCallback(
  (result) => {
    const c = consumerGauges?.();
    if (c)
      for (const [key, instrument] of Object.entries(consumer)) {
        result.observe(instrument, c[key as keyof ConsumerGauges]);
      }
    const i = ingestGauges?.();
    if (i)
      for (const [key, instrument] of Object.entries(ingest)) {
        result.observe(instrument, i[key as keyof IngestGauges]);
      }
  },
  [...Object.values(consumer), ...Object.values(ingest)]
);
