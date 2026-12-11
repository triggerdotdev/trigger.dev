import { generateFriendlyId } from "@trigger.dev/core/v3/isomorphic";
import { setTimeout as sleep } from "node:timers/promises";
import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { signalsEmitter } from "~/services/signals.server";
import { shutdownManager } from "@trigger.dev/core/v3/serverOnly";
import {
  bufferPaths,
  getBufferStore,
  jsonBody,
  readJson,
  writeOnce,
  type BufferStore,
} from "./bufferStore.server";
import { type WalObject } from "./bufferItem.server";
import { BufferShard, takeTurnsByEnv, type LoggedWindow } from "./bufferShard.server";
import { BufferSweeper } from "./bufferSweeper.server";
import { type ConsumerReport, type Held } from "./bufferHeld.server";
import { BufferWindowTrigger } from "./bufferWindowTrigger.server";
import { bufferMetrics, observeBufferConsumer } from "./bufferMetrics.server";
import { newBufferTickMemo, type BufferTickMemo } from "./bufferTickMemo.server";
import { conditionalWriteSupport } from "./bufferStoreCheck.server";
import { bufferedTasksOff } from "./bufferedTasksOff.server";
import { logRepeated } from "./bufferLog.server";
import {
  adoptShardLayout,
  readShardEpochs,
  shardOf,
  ShardMap,
  SHARD_MAP_REFRESH_MS,
} from "./bufferShardMap.server";

/** `shard/<s>/lease`: who may write the shard's log, until `expiresAt`. `owner: ""` is released. */
type Lease = { owner: string; epoch: number; expiresAt: number };

/** How often a consumer reads the WAL, and seals due windows and writes shard logs. */
const INTERVAL_MS = 250;
/** A shard writes its log at most this often; windows sealed in between share one entry. */
const SEAL_INTERVAL_MS = 500;
/** Window runs being created at once, across a consumer's shards. */
const TRIGGER_CONCURRENCY = 32;
const LIST_EVERY_MS = 2_000;
const LEASE_TICK_MS = 2_000;
const LEASE_TTL_MS = 10_000;
/** A consumer whose heartbeat is older than this no longer counts when spreading shards. */
const MEMBER_TTL_MS = 10_000;
const SNAPSHOT_EVERY_MS = 30_000;
/**
 * A shard with no log writes still snapshots this often once its cursors moved, so the sweeper
 * (which deletes WAL only up to every shard's snapshot) isn't held by a quiet shard.
 */
const IDLE_SNAPSHOT_EVERY_MS = 3 * 60_000;
/** Writers whose heartbeat is older than this are retired once their next number is a 404. */
const RETIRE_WRITER_AFTER_MS = 10 * 60 * 1000;
const SWEEP_EVERY_MS = 60_000;
/** The sweeper runs in whichever consumer holds this shard's lease. */
const SWEEPER_SHARD = 0;
const PREFETCH = 8;
const MAX_OBJECTS_PER_INSTANCE_PER_TICK = 400;

/** A writer caught up on every number it read reads this many ahead in its next round, doubling to the max. */
const MAX_PREFETCH = 32;

type Writer = {
  heartbeatAt: number;
  nextReadAt: number;
  backoffMs: number;
  /** Numbers to read in parallel next round: 1 after a miss, then PREFETCH, doubling while every one exists. */
  prefetch: number;
  /** When a read of this writer last got an answer (an object, or the end). */
  readOkAt: number;
  /** Newest item time in the object read last, while behind; undefined once read to the end. */
  itemsAt: number | undefined;
};
type Owned = { etag: string; lease: Lease; shard: BufferShard; ready: boolean };

/**
 * Turns buffered items into window runs. Each consumer process owns some of the shards (a lease
 * per shard, renewed with `If-Match`), spread evenly over the live consumers. It reads every
 * writer's WAL once, hands each item to its shard, and keeps a pool of window triggers in flight
 * across its shards. A shard records each window's items in its log before triggering it with
 * idempotency key `buffer:<windowId>`, so a new owner re-triggering it gets the existing run.
 */
export class BufferConsumer {
  readonly id = generateFriendlyId("consumer");
  private owned = new Map<number, Owned>();
  private writers = new Map<string, Writer>();
  /** Window id to its environment, for triggers in flight. */
  private triggering = new Map<string, string>();
  /** Replaced at the start of every tick; see `BufferTickMemo`. */
  private memo: BufferTickMemo = newBufferTickMemo();
  private lastList = 0;
  private lastMapRead = 0;
  private live = 1;
  private stopping = false;
  private stopped: Promise<void> | undefined;
  private readonly trigger: BufferWindowTrigger;
  private readonly sweeper: BufferSweeper;
  private lastSweepAt = 0;
  private sweeping = false;
  private renewing: Promise<void> | undefined;
  private listing: Promise<void> | undefined;
  /** Shards with a log write in flight. */
  private logging = new Set<number>();
  /** Which shard the next trigger pick starts from; see `takeTurnsByEnv`. */
  private turn = 0;

  constructor(
    private readonly store: BufferStore,
    /** Which shard each item belongs to; re-read from `shards.json`, since resharding adds epochs. */
    private map: ShardMap,
    /** WAL reads only, on their own connections. */
    private readonly walStore: BufferStore = store
  ) {
    this.trigger = new BufferWindowTrigger();
    this.sweeper = new BufferSweeper(store, () => this.map.count);
    observeBufferConsumer(() => this.gauges());
  }

  private lagMs() {
    let lag = 0;
    const now = Date.now();
    // A consumer that can't read at all is as far behind as the time since its last answer.
    for (const writer of this.writers.values()) {
      lag = Math.max(lag, now - writer.readOkAt, writer.itemsAt ? now - writer.itemsAt : 0);
    }
    return lag;
  }

  private gauges() {
    const now = Date.now();
    const held = new Map<string, Held>();
    const backingOff = new Set<string>();
    let overdueMs = 0;
    let dedupeEntries = 0;
    let backoffMs = 0;
    const shards = this.shards();
    for (const shard of shards.values()) {
      shard.addHeld(held);
      const stats = shard.stats(now);
      overdueMs = Math.max(overdueMs, stats.overdueMs);
      dedupeEntries += stats.dedupeEntries;
      backoffMs = Math.max(backoffMs, stats.backoffMs);
      for (const envId of stats.envsBackingOff) backingOff.add(envId);
    }
    let heldWindows = 0;
    let heldItems = 0;
    for (const [windows, items] of held.values()) {
      heldWindows += windows;
      heldItems += items;
    }
    return {
      shards: shards.size,
      shardMap: this.map.count,
      lagMs: this.lagMs(),
      heldWindows,
      heldItems,
      overdueMs,
      dedupeEntries,
      envsBackingOff: backingOff.size,
      backoffMs,
    };
  }

  async start() {
    logger.info("Buffer consumer starting", { consumer: this.id, shards: this.map.count });
    void this.renewLoop();
    void this.leaseLoop();
    void this.sealLoop();

    while (!this.stopping) {
      const started = performance.now();
      try {
        await this.tick();
      } catch (error) {
        logRepeated("error", "Buffer consumer tick failed", { consumer: this.id, error });
      }
      bufferMetrics.tick.record(performance.now() - started, { loop: "read" });
      await sleep(INTERVAL_MS);
    }
  }

  // --- Ownership ---

  /**
   * Hands every owned shard over on SIGTERM: a final snapshot, then an empty lease, so the
   * other consumers take them on their next lease tick instead of waiting for the TTL.
   */
  shutdown(): Promise<void> {
    this.stopped ??= this.handOver();
    return this.stopped;
  }

  private async handOver() {
    this.stopping = true;
    const started = Date.now();
    const shards = [...this.owned];
    await Promise.all(shards.map(([s, owned]) => this.release(s, owned)));
    await this.store.client
      .deleteObject(this.store.key(bufferPaths.consumer(this.id)))
      .catch((error) => logger.warn("Buffer consumer membership delete failed", { error }));
    logger.info("Buffer consumer stopped", {
      consumer: this.id,
      released: shards.length,
      ms: Date.now() - started,
    });
  }

  /**
   * Renewals run on their own loop, every LEASE_TICK_MS from the start of the last one, so slow
   * membership and acquisition requests (a slow object store) can't let a held lease expire.
   */
  private async renewLoop() {
    while (!this.stopping) {
      const started = Date.now();
      this.renewing = this.renewLeases().catch((error) => {
        logRepeated("error", "Buffer consumer lease renewal tick failed", {
          consumer: this.id,
          error,
        });
      });
      await this.renewing;
      await sleep(Math.max(0, LEASE_TICK_MS - (Date.now() - started)));
    }
  }

  private async leaseLoop() {
    while (!this.stopping) {
      try {
        await this.heartbeat();
        await this.readMap();
        await this.rebalance();
        this.maybeSweep();
      } catch (error) {
        logRepeated("error", "Buffer consumer lease tick failed", { consumer: this.id, error });
      }
      await sleep(LEASE_TICK_MS);
    }
  }

  private async heartbeat() {
    if (this.stopping) return;
    const shards = this.shards();
    const held: Record<number, Record<string, Held>> = {};
    for (const [s, shard] of shards) {
      const shardHeld = new Map<string, Held>();
      shard.addHeld(shardHeld);
      held[s] = Object.fromEntries(shardHeld);
    }
    const report: ConsumerReport = {
      id: this.id,
      at: Date.now(),
      held,
      shards: [...shards.keys()],
      lagMs: this.lagMs(),
    };
    await this.store.client.putObject(
      this.store.key(bufferPaths.consumer(this.id)),
      JSON.stringify(report),
      "application/json"
    );
    const now = Date.now();
    const members = await this.store.client.listObjects(this.store.key(bufferPaths.consumerPrefix));
    // LastModified has 1s resolution.
    const live = members.filter((m) => now - m.lastModified < MEMBER_TTL_MS + 1_000);
    this.live = Math.max(1, live.length);
  }

  /** Re-reads `shards.json`. A failure leaves the old map, which stops routing items in time. */
  private async readMap(force = false) {
    if (!force && Date.now() - this.lastMapRead < SHARD_MAP_REFRESH_MS) return;
    const checkedAt = Date.now();
    try {
      const epochs = await readShardEpochs(this.store);
      if (!epochs) return;
      if (epochs.length !== this.map.epochs.length) {
        logger.info("Buffer shard map changed", { consumer: this.id, epochs });
      }
      this.map = new ShardMap(epochs, checkedAt);
      this.lastMapRead = checkedAt;
    } catch (error) {
      logger.warn("Buffer consumer could not read the shard map", { error });
    }
  }

  private async renewLeases() {
    await Promise.all(
      [...this.owned].map(async ([s, owned]) => {
        const lease: Lease = { ...owned.lease, expiresAt: Date.now() + LEASE_TTL_MS };
        try {
          const result = await this.store.client.putObjectConditional(
            this.leaseKey(s),
            jsonBody(lease),
            "application/json",
            owned.etag
          );
          if (result === "conflict") {
            logger.warn("Buffer shard lease lost", { shard: s, consumer: this.id });
            this.drop(s);
            return;
          }
          owned.etag = result.etag;
          owned.lease = lease;
          owned.shard.leaseExpiresAt = lease.expiresAt;
        } catch (error) {
          logRepeated("error", "Buffer shard lease renewal failed", {
            shard: s,
            consumer: this.id,
            error,
          });
          // Assume another consumer takes it once it expires.
          if (Date.now() > owned.lease.expiresAt - 1_000) this.drop(s);
        }
      })
    );
  }

  private drop(s: number) {
    const owned = this.owned.get(s);
    if (!owned) return;
    owned.shard.stopped = true;
    // Lost, not released: no final snapshot either.
    owned.shard.leaseExpiresAt = 0;
    this.owned.delete(s);
  }

  /** Each consumer holds up to `ceil(shards / live consumers)`: releases extras, takes free ones. */
  private async rebalance() {
    const count = this.map.count;
    const target = Math.ceil(count / this.live);

    if (this.owned.size > target) {
      const extra = [...this.owned.entries()]
        .filter(([, o]) => o.ready)
        .sort(([, a], [, b]) => b.shard.acquiredAt - a.shard.acquiredAt)
        .slice(0, this.owned.size - target);
      for (const [s, owned] of extra) await this.release(s, owned);
      return;
    }

    if (this.owned.size >= target) return;

    const offset = shardOf({ envId: this.id, task: "", bufferKey: "" }, count);
    for (let i = 0; i < count && this.owned.size < target; i++) {
      const s = (offset + i) % count;
      if (!this.owned.has(s)) await this.tryAcquire(s);
    }
  }

  private async tryAcquire(s: number) {
    // A restore needs every writer: one it doesn't know of is read late, after its dedupe and
    // triggered refs are gone.
    if (this.stopping || this.lastList === 0) return;
    const current = await this.store.client.getObjectWithEtag(this.leaseKey(s));
    const previous = current ? (JSON.parse(current.body) as Lease) : undefined;
    if (previous && previous.owner !== "" && previous.expiresAt > Date.now()) return;

    const lease: Lease = {
      owner: this.id,
      epoch: (previous?.epoch ?? 0) + 1,
      expiresAt: Date.now() + LEASE_TTL_MS,
    };
    const result = await this.store.client.putObjectConditional(
      this.leaseKey(s),
      jsonBody(lease),
      "application/json",
      current?.etag
    );
    if (result === "conflict") return;

    const shard = new BufferShard(s, this.store, this.id, lease.epoch, () => this.map);
    shard.leaseExpiresAt = lease.expiresAt;
    const owned: Owned = { etag: result.etag, lease, shard, ready: false };
    // Shutdown started while acquiring: hand it straight back.
    if (this.stopping) return this.release(s, owned);
    this.owned.set(s, owned);
    logger.info("Buffer shard acquired", {
      shard: s,
      epoch: lease.epoch,
      consumer: this.id,
      previousOwner: previous?.owner || undefined,
      expiredForMs: previous && previous.owner ? Date.now() - previous.expiresAt : undefined,
    });

    void shard
      .restore(this.listedWriters())
      .then(() => {
        owned.ready = true;
      })
      .catch(async (error) => {
        logger.error("Buffer shard restore failed, releasing", { shard: s, error });
        await this.release(s, owned);
      });
  }

  /** Hands a shard back: final snapshot, then a lease anyone can take right away. */
  private async release(s: number, owned: Owned) {
    this.owned.delete(s);
    owned.shard.stopped = true;
    // A renewal in flight changes the lease's ETag; release with the one it leaves.
    await this.renewing;
    if (owned.ready) await owned.shard.maybeSnapshot(Date.now(), 0, true);
    try {
      const result = await this.store.client.putObjectConditional(
        this.leaseKey(s),
        jsonBody({ owner: "", epoch: owned.lease.epoch, expiresAt: 0 } satisfies Lease),
        "application/json",
        owned.etag
      );
      // A conflict means another consumer already holds the lease: nothing left to release.
      logger.info("Buffer shard released", {
        shard: s,
        consumer: this.id,
        alreadyTaken: result === "conflict",
      });
    } catch (error) {
      logger.error("Buffer shard release failed", { shard: s, error });
    }
  }

  private maybeSweep() {
    if (this.sweeping || this.stopping) return;
    if (!this.owned.get(SWEEPER_SHARD)?.ready) return;
    if (Date.now() - this.lastSweepAt < SWEEP_EVERY_MS) return;
    this.sweeping = true;
    this.lastSweepAt = Date.now();
    void this.sweeper
      .sweep()
      .catch((error) => logger.error("Buffer sweep failed, retrying in a minute", { error }))
      .finally(() => {
        this.sweeping = false;
      });
  }

  private leaseKey(s: number) {
    return this.store.key(bufferPaths.lease(s));
  }

  private shards() {
    const shards = new Map<number, BufferShard>();
    for (const [s, owned] of this.owned) {
      if (owned.ready && !owned.shard.stopped) shards.set(s, owned.shard);
    }
    return shards;
  }

  // --- Reading ---

  /**
   * One read pass over every writer's WAL. Listing writers runs beside it, so a slow store costs a
   * pass one request round, not two.
   */
  private async tick() {
    if (!this.listing && Date.now() - this.lastList >= LIST_EVERY_MS) {
      this.listing = this.discoverWriters()
        .catch((error) =>
          logRepeated("error", "Buffer consumer writer listing failed", {
            consumer: this.id,
            error,
          })
        )
        .finally(() => {
          this.listing = undefined;
        });
    }
    // The first pass needs the writers before it can read anything.
    if (this.lastList === 0) await this.listing;

    await Promise.all([...this.writers.keys()].map((w) => this.readWriter(w)));
  }

  /**
   * Seals due windows and writes each shard's log on its own loop, so a slow read pass doesn't
   * hold a window that's already due, and a slow log write in one shard doesn't hold the others.
   * A shard has at most one log write in flight; windows sealed meanwhile go in its next entry.
   */
  private async sealLoop() {
    while (!this.stopping) {
      this.memo = newBufferTickMemo();
      for (const [s, shard] of this.shards()) {
        if (this.logging.has(s)) continue;
        this.logging.add(s);
        void this.sealShard(s, shard).finally(() => this.logging.delete(s));
      }
      // Also retries windows whose trigger failed, at most once per interval.
      this.triggerReady();
      await sleep(INTERVAL_MS);
    }
  }

  private async sealShard(s: number, shard: BufferShard) {
    const started = Date.now();
    const timer = performance.now();
    try {
      shard.closeDue(started);
      const before = shard.logged;
      const ok = await shard.writeLog(started, SEAL_INTERVAL_MS, this.listedWriters());
      if (!ok) {
        this.drop(s);
        return;
      }
      await shard.publishHandoff();
      if (shard.logged === before) {
        void shard.maybeSnapshot(Date.now(), IDLE_SNAPSHOT_EVERY_MS);
        return;
      }
      // The snapshot's state is taken before its PUT; it doesn't need to hold the next write.
      void shard.maybeSnapshot(Date.now(), SNAPSHOT_EVERY_MS);
      this.triggerReady();
    } catch (error) {
      logRepeated("error", "Buffer shard log write failed, retrying next pass", {
        shard: s,
        error,
      });
    } finally {
      bufferMetrics.tick.record(performance.now() - timer, { loop: "seal" });
    }
  }

  private async discoverWriters() {
    const objects = await this.store.client.listObjects(
      this.store.key(bufferPaths.registrationPrefix)
    );
    const listed = new Set<string>();
    for (const object of objects) {
      const instance = this.store.pathOf(object.key).slice(bufferPaths.registrationPrefix.length);
      if (!instance) continue;
      listed.add(instance);
      const writer = this.writers.get(instance);
      if (writer) writer.heartbeatAt = object.lastModified;
      else {
        this.writers.set(instance, {
          heartbeatAt: object.lastModified,
          nextReadAt: 0,
          backoffMs: 0,
          prefetch: 1,
          readOkAt: Date.now(),
          itemsAt: undefined,
        });
      }
    }
    // The sweeper deletes a retired writer's registration last, after its objects.
    for (const instance of this.writers.keys()) {
      if (listed.has(instance)) continue;
      this.writers.delete(instance);
      for (const owned of this.owned.values()) owned.shard.forget(instance);
    }
    this.lastList = Date.now();
  }

  /** Every writer the last listing found, retired ones included: each shard skips its own retired writers. */
  private listedWriters() {
    return [...this.writers.keys()];
  }

  /**
   * Reads `wal/<instance>/<seq>` from the lowest cursor among this consumer's shards, so each
   * object is fetched once and handed to every shard that hasn't seen it. A shard just taken over
   * starts behind the others and catches up first.
   */
  private async readWriter(instance: string) {
    const writer = this.writers.get(instance)!;
    if (Date.now() < writer.nextReadAt) return;

    let budget = MAX_OBJECTS_PER_INSTANCE_PER_TICK;
    while (budget > 0) {
      const shards = [...this.shards().values()].filter((s) => !s.retired.has(instance));
      if (shards.length === 0) {
        writer.readOkAt = Date.now();
        return;
      }
      const base = Math.min(...shards.map((s) => s.cursor(instance))) + 1;
      const count = writer.prefetch;
      const objects = await Promise.all(
        Array.from({ length: count }, (_, i) =>
          readJson<WalObject>(this.walStore, bufferPaths.wal(instance, base + i))
        )
      );

      for (let i = 0; i < count; i++) {
        const seq = base + i;
        const at = shards.filter((s) => !s.stopped && s.cursor(instance) === seq - 1);
        const object = objects[i] ?? (await this.maybeRetire(instance, writer, seq));

        // Discovery dropped this writer while the round was in flight: its shards forgot it.
        if (this.writers.get(instance) !== writer) return;
        writer.readOkAt = Date.now();

        if (!object) {
          for (const shard of at) shard.readEnd(instance);
          writer.itemsAt = undefined;
          writer.prefetch = 1;
          writer.backoffMs = writer.backoffMs ? Math.min(1_000, writer.backoffMs * 2) : 250;
          writer.nextReadAt = Date.now() + writer.backoffMs;
          return;
        }

        if ("retired" in object) {
          for (const shard of at) shard.retire(instance, seq);
          writer.itemsAt = undefined;
          return;
        }

        // An item past what this map is known to cover may belong to an epoch added since.
        const maxAt = object.items.reduce((max, item) => Math.max(max, item.at), 0);
        writer.itemsAt = maxAt;
        if (maxAt >= this.map.routableUntil) {
          logger.warn("Buffer consumer waiting for a fresh shard map", { instance, seq });
          void this.readMap(true);
          writer.nextReadAt = Date.now() + 1_000;
          return;
        }

        const byShard = new Map(at.map((s) => [s.id, s]));
        for (const shard of at) shard.observe(instance, seq, maxAt);
        object.items.forEach((item, index) => {
          byShard.get(this.map.shardOf(item))?.receive(item, [instance, seq, index]);
        });
        for (const shard of at) shard.advance(instance, seq);
        writer.backoffMs = 0;
        budget--;
      }
      // Every number existed: the writer is ahead of us, so read further ahead next round. A slow
      // store makes each round slow, and a fixed batch would fall behind a steady writer.
      writer.prefetch = Math.min(MAX_PREFETCH, Math.max(PREFETCH, writer.prefetch * 2));
    }
  }

  /**
   * A writer silent for 10 minutes whose next number is a 404 is retired with a tombstone at that
   * number. A late PUT either landed first (and is read) or gets 412 and was never acknowledged.
   */
  private async maybeRetire(
    instance: string,
    writer: Writer,
    seq: number
  ): Promise<WalObject | undefined> {
    if (Date.now() - writer.heartbeatAt < RETIRE_WRITER_AFTER_MS) return undefined;
    const result = await writeOnce<WalObject>(
      this.store,
      bufferPaths.wal(instance, seq),
      { retired: true },
      (existing) => "retired" in existing
    );
    if (result === "taken") return readJson<WalObject>(this.store, bufferPaths.wal(instance, seq));
    logger.info("Buffer writer retired", { instance, seq });
    return { retired: true };
  }

  // --- Triggering ---

  /**
   * Keeps up to `TRIGGER_CONCURRENCY` triggers in flight across shards; each one that finishes
   * starts the next. Each free slot goes to the environment with the fewest triggers in flight that
   * has a window ready, wherever its windows sit, so one environment's backlog can't hold the pool.
   */
  private triggerReady() {
    // Saturated or busy isn't a failure: those windows are tried next pass, without a backoff.
    if (this.triggering.size >= TRIGGER_CONCURRENCY || this.trigger.saturated) return;
    const turns = takeTurnsByEnv(this.shards().values(), this.triggering, Date.now(), this.turn++);
    for (const [shard, window] of turns) {
      if (this.trigger.busy(window.id)) continue;
      this.startTrigger(shard, window);
      if (this.triggering.size >= TRIGGER_CONCURRENCY) return;
    }
  }

  private startTrigger(shard: BufferShard, window: LoggedWindow) {
    this.triggering.set(window.id, window.envId);
    void this.trigger.trigger(window, shard.takeFirstAttempt(window.id), this.memo).then((ok) => {
      this.triggering.delete(window.id);
      if (ok) {
        shard.markTriggered(window.id);
        this.triggerReady();
      } else {
        // Its environment backs off and the window goes behind that environment's others.
        shard.triggerFailed(window.id);
        this.triggerReady();
      }
    });
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __bufferConsumerStarted__: boolean | undefined;
}

export function initBufferConsumer() {
  if (env.BUFFERED_TASKS_ROLE !== "all" && env.BUFFERED_TASKS_ROLE !== "consumer") return;
  if (bufferedTasksOff()) {
    logger.info("Buffered tasks are off (BUFFERED_TASKS_ENABLED is not 1); no buffer consumer");
    return;
  }
  if (global.__bufferConsumerStarted__) return;
  global.__bufferConsumerStarted__ = true;
  void startWhenStoreSupported();
}

/**
 * Consumers rely on create-only writes and leases by compare-and-swap. Without them, or without
 * an object store, buffered triggers are refused and no consumer runs (the check repeats every
 * minute); the rest of the webapp works as usual.
 */
async function startWhenStoreSupported() {
  let logged = false;
  for (;;) {
    const support = await conditionalWriteSupport();
    if (support?.ok) break;
    if (support && !logged) {
      logger.error("Buffer consumer waiting for an object store with conditional writes", {
        reason: support.reason,
      });
      logged = true;
    }
    await sleep(support ? 60_000 : 10_000);
  }

  // One shard when one process does everything (self-hosted); 16 for separate consumers.
  const shardCount = env.BUFFERED_TASKS_SHARD_COUNT ?? (env.BUFFERED_TASKS_ROLE === "all" ? 1 : 16);
  const store = getBufferStore();
  let map: ShardMap;
  for (;;) {
    try {
      map = await adoptShardLayout(store, shardCount);
      break;
    } catch (error) {
      logger.warn("Buffer consumer could not read the shard map; retrying", { error });
      await sleep(10_000);
    }
  }

  const consumer = new BufferConsumer(store, map, getBufferStore("wal-reads"));
  // The shutdown manager awaits this before it exits the process. The signal listeners start the
  // hand-over at once, and cover cluster workers, where server.ts doesn't run the manager.
  shutdownManager.register("buffer-consumer", () => consumer.shutdown());
  const stop = () => void consumer.shutdown();
  signalsEmitter.on("SIGTERM", stop);
  signalsEmitter.on("SIGINT", stop);
  void consumer.start();
}
