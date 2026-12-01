import { generateFriendlyId } from "@trigger.dev/core/v3/isomorphic";
import { shutdownManager } from "@trigger.dev/core/v3/serverOnly";
import { setTimeout as sleep } from "node:timers/promises";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { signalsEmitter } from "~/services/signals.server";
import { singleton } from "~/utils/singleton";
import { conditionalWriteSupport } from "./bufferStoreCheck.server";
import { logRepeated } from "./bufferLog.server";
import { bufferMetrics } from "./bufferMetrics.server";
import { itemBytes, type BufferItem, type WalObject } from "./bufferItem.server";
import {
  bufferPaths,
  bufferUnavailableError,
  getBufferStore,
  writeOnce,
  type BufferStore,
} from "./bufferStore.server";

const MAX_BATCH_ITEMS = 1_000;
const MAX_BATCH_BYTES = 4 * 1024 * 1024;
const RETRY_BUDGET_MS = 2_000;
/**
 * A batch's write is abandoned (and its callers get a 503) this long after its oldest item was
 * accepted. Well under the 10s a resharding handoff waits on a quiet writer, so no item stamped
 * before an epoch can land after the old shard has handed its keys off.
 */
const WRITE_LIMIT_MS = 6_000;
/**
 * Queued bytes past which items are refused with a 503. Each batch's PUT is retried for up to
 * `RETRY_BUDGET_MS`, so a slow store writes about `WRITE_LIMIT_MS / RETRY_BUDGET_MS` batches
 * before queued items reach the write limit: anything queued past that many full batches would be
 * refused there anyway, after holding its payload in memory.
 */
const MAX_PENDING_BYTES = MAX_BATCH_BYTES * Math.ceil(WRITE_LIMIT_MS / RETRY_BUDGET_MS);
const HEARTBEAT_MS = 30_000;
/**
 * An instance id whose last heartbeat is older than this is never written to again: consumers
 * retire a writer silent for 10 minutes and the sweeper later deletes its prefix, so a write there
 * could be lost. The next batch starts a new id instead.
 */
const STALE_INSTANCE_MS = 5 * 60 * 1000;
/** On shutdown, items stop arriving once the HTTP server has closed its connections. */
const DRAIN_QUIET_MS = 300;
const DRAIN_MAX_MS = 5_000;

type Pending = {
  item: BufferItem;
  bytes: number;
  resolve: () => void;
  reject: (error: unknown) => void;
};

/**
 * Group-commits buffered items from this process into its own dense sequence of objects,
 * `wal/<instance>/1, 2, ...`, each written with `If-None-Match: *`, one at a time. A caller's
 * item is acknowledged only after the object holding it is written.
 */
export class BufferIngest {
  private instance = BufferIngest.newInstanceId();
  private seq = 1;
  private pending: Pending[] = [];
  private pendingBytes = 0;
  private flushing = false;
  /** Set once close() starts: nothing is written after the tombstone, so later items are refused. */
  private closed = false;
  private lastAppendAt = 0;
  /** The latest `at` appended: stamps never go backwards in a writer's objects, even if the clock does. */
  private lastAt = 0;
  private registeredAt = 0;
  private readonly timer: NodeJS.Timeout;
  private readonly heartbeat: NodeJS.Timeout;

  constructor(
    private readonly store: BufferStore,
    intervalMs: number
  ) {
    this.timer = setInterval(() => void this.flush(), intervalMs);
    this.heartbeat = setInterval(() => void this.register(), HEARTBEAT_MS);
    void this.register();
  }

  get pendingItems() {
    return this.pending.length;
  }

  private static newInstanceId() {
    return generateFriendlyId("ingest");
  }

  /** `signal`: a batch's write limit, so a registration for it can't outlast its callers. */
  private async register(signal?: AbortSignal): Promise<boolean> {
    const instance = this.instance;
    const at = Date.now();
    // A writer silent this long may be retired and swept already; the next batch starts a new one.
    if (this.registeredAt !== 0 && at - this.registeredAt > STALE_INSTANCE_MS) return false;
    try {
      await this.store.client.putObject(
        this.store.key(bufferPaths.registration(instance)),
        JSON.stringify({ instance, heartbeatAt: at }),
        "application/json",
        signal
      );
      if (instance === this.instance) this.registeredAt = at;
      return true;
    } catch (error) {
      logger.error("Buffer ingest heartbeat failed", { instance, error });
      return false;
    }
  }

  /** Starts writing under a new writer id and registers it; consumers only read registered writers. */
  private async startNewInstance(reason: string, signal: AbortSignal) {
    const previous = this.instance;
    this.instance = BufferIngest.newInstanceId();
    this.seq = 1;
    this.registeredAt = 0;
    logger.warn("Buffer ingest starting a new writer", {
      previous,
      instance: this.instance,
      reason,
    });
    if (!(await this.register(signal))) throw new Error("Buffer ingest could not register");
  }

  append(item: BufferItem): Promise<void> {
    if (this.closed) return Promise.reject(bufferUnavailableError());
    this.lastAppendAt = Date.now();
    this.lastAt = Math.max(this.lastAt, item.at);
    item = { ...item, at: this.lastAt };
    const bytes = itemBytes(item);
    if (this.pendingBytes + bytes > MAX_PENDING_BYTES) {
      bufferMetrics.itemsRefused.add(1, { reason: "store" });
      return Promise.reject(bufferUnavailableError());
    }
    return new Promise((resolve, reject) => {
      this.pending.push({ item, bytes, resolve, reject });
      this.pendingBytes += bytes;
      if (this.pending.length >= MAX_BATCH_ITEMS || this.pendingBytes >= MAX_BATCH_BYTES) {
        void this.flush();
      }
    });
  }

  /** Writes everything still pending once appends have stopped, then stops the timers. */
  async drain() {
    const deadline = Date.now() + DRAIN_MAX_MS;
    while (Date.now() < deadline) {
      const quiet = Date.now() - this.lastAppendAt >= DRAIN_QUIET_MS;
      if (quiet && this.pending.length === 0 && !this.flushing) break;
      void this.flush();
      await sleep(25);
    }
    clearInterval(this.timer);
    clearInterval(this.heartbeat);
    logger.info("Buffer ingest drained", { instance: this.instance, seq: this.seq - 1 });
    await this.close();
  }

  /**
   * Ends this instance's sequence with a tombstone, so consumers retire it at once instead of
   * after 10 minutes of silence (a shard handing keys to a new shard waits on every writer that
   * isn't retired).
   * If this fails, consumers retire it later as usual.
   */
  private async close() {
    this.closed = true;
    // A write still in flight would land after the tombstone, where consumers never read it.
    const deadline = Date.now() + WRITE_LIMIT_MS + 1_000;
    while (this.flushing && Date.now() < deadline) await sleep(25);
    this.refusePending();
    if (this.flushing) {
      logger.warn("Buffer ingest closed without a tombstone: a write is still in flight", {
        instance: this.instance,
      });
      return;
    }
    if (this.registeredAt === 0) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      const path = bufferPaths.wal(this.instance, this.seq);
      try {
        const result = await writeOnce<WalObject>(
          this.store,
          path,
          { retired: true },
          (existing) => "retired" in existing
        );
        if (result !== "taken") {
          logger.info("Buffer ingest closed its sequence", { path });
          return;
        }
        // A batch we gave up on landed here after all: close after it.
        this.seq++;
      } catch (error) {
        logger.warn("Buffer ingest could not close its sequence", { path, error });
        return;
      }
    }
  }

  private refusePending() {
    const failure = bufferUnavailableError();
    for (const p of this.pending.splice(0)) p.reject(failure);
    this.pendingBytes = 0;
  }

  /**
   * Refuses queued items past the write limit while an earlier batch is still being written, so a
   * slow store fails each caller about 6s after its accept instead of once every batch ahead is done.
   * Stamps never go backwards, so the expired items are a prefix.
   */
  private expirePending() {
    const limit = Date.now() - WRITE_LIMIT_MS;
    let take = 0;
    while (take < this.pending.length && this.pending[take]!.item.at <= limit) take++;
    if (take === 0) return;
    const failure = bufferUnavailableError();
    bufferMetrics.itemsRefused.add(take, { reason: "store" });
    for (const p of this.pending.splice(0, take)) {
      this.pendingBytes -= p.bytes;
      p.reject(failure);
    }
  }

  private async flush() {
    if (this.closed) return this.refusePending();
    if (this.flushing) return this.expirePending();
    if (this.pending.length === 0) return;
    this.flushing = true;

    // Up to MAX_BATCH_ITEMS items and MAX_BATCH_BYTES, always at least one item.
    let take = 0;
    let bytes = 0;
    while (
      take < this.pending.length &&
      take < MAX_BATCH_ITEMS &&
      (take === 0 || bytes + this.pending[take]!.bytes <= MAX_BATCH_BYTES)
    ) {
      bytes += this.pending[take]!.bytes;
      take++;
    }
    const batch = this.pending.splice(0, take);
    this.pendingBytes -= bytes;

    const started = performance.now();
    try {
      await this.writeBatch(batch.map((p) => p.item));
      bufferMetrics.walWrite.record(performance.now() - started, { outcome: "ok" });
      bufferMetrics.walObjectItems.record(batch.length);
      for (const p of batch) p.resolve();
    } catch (error) {
      bufferMetrics.walWrite.record(performance.now() - started, { outcome: "error" });
      bufferMetrics.itemsRefused.add(batch.length, { reason: "store" });
      logRepeated("error", "Buffer ingest write failed, callers get a 503", {
        instance: this.instance,
        seq: this.seq,
        items: batch.length,
        error,
      });
      const failure = bufferUnavailableError();
      for (const p of batch) p.reject(failure);
    } finally {
      this.flushing = false;
    }

    if (this.pending.length >= MAX_BATCH_ITEMS || this.pendingBytes >= MAX_BATCH_BYTES) {
      void this.flush();
    }
  }

  /**
   * Writes the batch at the next free number. A failed PUT is retried at the same number for
   * about 2s; an object already there is either our own earlier attempt (done), an earlier
   * batch whose PUT landed after we gave up on it (skip past it), or a tombstone (this writer
   * was retired, so start a new one).
   */
  private async writeBatch(items: BufferItem[]) {
    const oldestAt = Math.min(...items.map((item) => item.at));
    const deadline = Math.min(Date.now() + RETRY_BUDGET_MS, oldestAt + WRITE_LIMIT_MS);
    const signal = AbortSignal.timeout(Math.max(0, oldestAt + WRITE_LIMIT_MS - Date.now()));
    const batchId = generateFriendlyId("batch");

    for (let attempt = 0; ; attempt++) {
      try {
        if (this.registeredAt === 0 && this.seq === 1) {
          // First write under this id: its registration must land first.
          if (!(await this.register(signal))) throw new Error("Buffer ingest could not register");
        } else if (Date.now() - this.registeredAt > STALE_INSTANCE_MS) {
          await this.startNewInstance("heartbeat stale", signal);
        }
      } catch (error) {
        if (Date.now() >= deadline) throw error;
        await sleep(Math.min(100 * (attempt + 1), 500));
        continue;
      }

      const path = bufferPaths.wal(this.instance, this.seq);
      const object: WalObject = { instance: this.instance, seq: this.seq, batch: batchId, items };

      try {
        let retired = false;
        const result = await writeOnce<WalObject>(
          this.store,
          path,
          object,
          (existing) => {
            if ("retired" in existing) {
              retired = true;
              return false;
            }
            return existing.batch === batchId;
          },
          signal
        );

        if (result !== "taken") {
          this.seq++;
          return;
        }

        if (retired) {
          await this.startNewInstance("retired", signal);
        } else {
          this.seq++;
        }
        continue;
      } catch (error) {
        if (Date.now() >= deadline || signal.aborted) throw error;
        logRepeated("warn", "Buffer ingest PUT failed, retrying", { path, attempt, error });
        await sleep(Math.min(100 * (attempt + 1), 500));
      }
    }
  }
}

let created: BufferIngest | undefined;

export function getBufferIngest(): BufferIngest {
  return singleton("BufferIngest", () => {
    created = new BufferIngest(getBufferStore(), env.BUFFERED_TASKS_INGEST_INTERVAL_MS);
    return created;
  });
}

/** The ingest service flushes what it accepted on SIGTERM; server.ts then exits the process. */
export function initBufferIngestShutdown() {
  if (env.BUFFERED_TASKS_ROLE !== "ingest") return;
  // Probe the store at boot, so the first buffered trigger doesn't wait for it.
  void conditionalWriteSupport();
  let drained: Promise<void> | undefined;
  const drain = () => (drained ??= created?.drain() ?? Promise.resolve());
  // The shutdown manager awaits this before it exits the process, so the closing write lands. The
  // signal listeners start the drain at once, and cover cluster workers.
  shutdownManager.register("buffer-ingest", drain);
  const stop = () => void drain();
  signalsEmitter.on("SIGTERM", stop);
  signalsEmitter.on("SIGINT", stop);
}
