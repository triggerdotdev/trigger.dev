import { generateFriendlyId } from "@trigger.dev/core/v3/isomorphic";
import { setTimeout as sleep } from "node:timers/promises";
import { logger } from "~/services/logger.server";
import { windowItemBytes, WINDOW_BYTE_CAP, type BufferItem } from "./bufferItem.server";
import {
  dedupeEntries,
  packDedupe,
  packDedupeJson,
  unpackDedupe,
  type PackedDedupe,
} from "./bufferDedupe.server";
import { bufferPaths, readJson, writeOnce, type BufferStore } from "./bufferStore.server";
import { logRepeated } from "./bufferLog.server";
import { shardOf, type ShardMap } from "./bufferShardMap.server";
import { bufferMetrics } from "./bufferMetrics.server";

/** Where an item sits in the WAL: (instance, seq, index in that object). */
type Ref = [instance: string, seq: number, index: number];
type WindowItem = { ref: Ref; item: BufferItem };
type CloseReason = "count" | "time" | "size";

type OpenWindow = {
  envId: string;
  task: string;
  bufferKey: string;
  /** The items' region; windows split by it inside a shard. Empty means the project default. */
  region?: string;
  items: WindowItem[];
  bytes: number;
  firstAt: number;
  deadline: number;
  maxItems: number;
};

type SealedWindow = OpenWindow & { closedAt: number; closeReason: CloseReason };
export type LoggedWindow = SealedWindow & { id: string };

/**
 * Windows to trigger across `shards`, one at a time: each next one is from the environment with
 * the fewest triggers in flight (`inFlight`: window id to environment, plus what this yielded) that
 * has a window ready, wherever its windows sit. So one environment's backlog can't hold a
 * consumer's trigger pool while another environment has a window waiting. Windows in flight are
 * skipped; the caller stops when its pool is full.
 *
 * Ties take turns: the scan starts at shard `turn` (the caller counts up), and an environment just
 * served moves behind the others in its shard. Each pick stops at the first environment with
 * nothing in flight, so a pick doesn't walk every environment of every shard.
 */
export function* takeTurnsByEnv(
  shards: Iterable<BufferShard>,
  inFlight: ReadonlyMap<string, string>,
  now = Date.now(),
  turn = 0
): Generator<[BufferShard, LoggedWindow]> {
  const list = [...shards];
  const counts = new Map<string, number>();
  for (const envId of inFlight.values()) counts.set(envId, (counts.get(envId) ?? 0) + 1);
  const taken = new Set<string>();

  for (; list.length > 0; turn++) {
    let best: [BufferShard, LoggedWindow] | undefined;
    let fewest = Infinity;
    scan: for (let i = 0; i < list.length; i++) {
      const shard = list[(turn + i) % list.length]!;
      for (const [envId, windows] of shard.triggerableByEnv(now)) {
        const n = counts.get(envId) ?? 0;
        if (n >= fewest) continue;
        for (const window of windows) {
          if (inFlight.has(window.id) || taken.has(window.id)) continue;
          best = [shard, window];
          fewest = n;
          if (n === 0) break scan;
          break;
        }
      }
    }
    if (!best) return;
    const [shard, window] = best;
    counts.set(window.envId, fewest + 1);
    taken.add(window.id);
    shard.untriggered.toBack(window.envId);
    yield best;
  }
}

/**
 * Untriggered windows in arrival order, also kept per environment, so the trigger pool can take
 * turns by environment without walking past another environment's backlog. Map-like on purpose.
 */
class UntriggeredWindows {
  private all = new Map<string, LoggedWindow>();
  readonly byEnv = new Map<string, Map<string, LoggedWindow>>();

  get size() {
    return this.all.size;
  }
  get(id: string) {
    return this.all.get(id);
  }
  values() {
    return this.all.values();
  }
  set(id: string, window: LoggedWindow) {
    const previous = this.all.get(id);
    if (previous && previous.envId !== window.envId) this.delete(id);
    this.all.set(id, window);
    let env = this.byEnv.get(window.envId);
    if (!env) this.byEnv.set(window.envId, (env = new Map()));
    env.set(id, window);
    return this;
  }
  /** Moves `envId` behind the other environments, so those tied with it go first next time. */
  toBack(envId: string) {
    const env = this.byEnv.get(envId);
    if (!env) return;
    this.byEnv.delete(envId);
    this.byEnv.set(envId, env);
  }
  delete(id: string) {
    const window = this.all.get(id);
    if (!window) return false;
    this.all.delete(id);
    const env = this.byEnv.get(window.envId)!;
    env.delete(id);
    if (env.size === 0) this.byEnv.delete(window.envId);
    return true;
  }
}

type SealRecord = {
  id: string;
  envId: string;
  task: string;
  bufferKey: string;
  region?: string;
  refs: Ref[];
  firstAt: number;
  deadline: number;
  closedAt: number;
  closeReason: CloseReason;
  /** The items' dedupe entries as [hash, acceptedAt, expiresAt]; absent in records written before it. */
  dedupe?: [string, number, number][];
};

/**
 * `shard/<s>/log/<n>`: the owner's decisions in order. `gen` (entry 1 only) makes window ids
 * unique across a wiped prefix. A takeover entry is how a new owner fences the old one: the old
 * owner's next write at that number gets 412.
 */
type LogEntry = {
  epoch: number;
  owner: string;
  gen?: string;
  takeover?: true;
  sealed: SealRecord[];
  triggered: string[];
  /** This shard gave the keys moving at a new shard-map epoch to their new shards. */
  handoff?: Handoff;
};

/**
 * What a shard hands to the shards born at a shard-map epoch, once no item from before the epoch
 * can still arrive: the open windows of keys that move (items inline), so a window open across
 * the change still runs once with all its items, and its dedupe set, so a retry across the change
 * is still dropped. Committed in the source's log (fenced like any entry), then published at
 * `shard/<source>/handoff/<epoch>` for the new shards to start from.
 */
type Handoff = {
  epoch: number;
  source: number;
  at: number;
  windows: OpenWindow[];
  dedupe: PackedDedupe;
  /** Per writer, where the new shards start reading: before its first item of the epoch. */
  cursors: Record<string, number>;
  retired: string[];
};

/**
 * `shard/<s>/snap/<n>`: the shard's state at log position `n`, so recovery reads only the log
 * after `n` and the WAL after `cursors`. Window items are stored inline.
 */
type ShardSnapshot = {
  n: number;
  gen: string;
  epoch: number;
  at: number;
  cursors: Record<string, number>;
  retired: string[];
  open: OpenWindow[];
  /** Sealed in memory but not yet in the log; resealed (with new ids) on restore. */
  pending: SealedWindow[];
  untriggered: LoggedWindow[];
  /** Idempotency keys seen within the horizon; see `packDedupe`. */
  dedupe?: PackedDedupe;
  /** Shard-map epochs this shard has handed off at. */
  handedOff?: number[];
  /** Per pending handoff epoch, per writer, its first object holding an item of that epoch. */
  crossed?: Record<string, Record<string, number>>;
};

/**
 * A restore that takes longer gives up before writing its takeover entry, unless no newer snapshot
 * has appeared. The sweeper keeps a replaced snapshot and the log after it for 5 minutes, so a
 * restore inside this limit never reads a log number the sweeper deleted (and would otherwise
 * write there, past the real end).
 */
const RESTORE_MAX_MS = 60_000;
/** A log entry that only marks windows triggered waits this long for a seal to share it. */
const TRIGGERED_FLUSH_MS = 5_000;
/**
 * A handoff waits until every writer has written an item stamped this long after the epoch began.
 * Items reach a writer's objects roughly in `at` order (stamped by API servers, batched by ingest),
 * so after that no item from before the epoch should follow.
 */
const HANDOFF_SETTLE_MS = 2_000;
/**
 * A writer with nothing new is settled once read to its end this long after the epoch began
 * (ingest gives up on a write in about 7s). The moved keys' new windows wait for the handoff, so
 * this bounds their lateness after a reshard. An item stamped before the epoch that still lands
 * later runs in a window of its own in the old shard (logged), not lost or doubled.
 */
const HANDOFF_IDLE_MS = 10_000;
/** A new shard checks for its source's handoff this often. */
const HANDOFF_POLL_MS = 250;

const refKey = (ref: Ref) => ref.join(":");
const windowKey = (w: { envId: string; task: string; bufferKey: string; region?: string }) =>
  JSON.stringify([w.envId, w.task, w.bufferKey, w.region ?? ""]);

/**
 * One shard's windows, owned by one consumer at a time. The consumer reads the WAL and hands
 * this shard its items (`receive`); the shard assigns them to windows, records closed windows in
 * its log before they are triggered, and snapshots itself so a new owner replays only the tail.
 */
export class BufferShard {
  private gen = "";
  private logSeq = 0;
  private lastLogAt = 0;
  readonly cursors = new Map<string, number>();
  readonly retired = new Set<string>();
  private open = new Map<string, OpenWindow>();
  private toLog: SealedWindow[] = [];
  /** An entry whose write failed: retried as-is so an ambiguous write is recognised as ours. */
  private unwritten?: { n: number; entry: LogEntry; windows: LoggedWindow[] };
  readonly untriggered = new UntriggeredWindows();
  /**
   * Environments whose last trigger failed here: when to try again, and the backoff that set it.
   * A transient failure (a full queue, the database) is almost always the environment's, not the
   * window's, so the environment's other windows wait it out too and can't take every trigger slot.
   */
  private envRetries = new Map<string, { at: number; backoffMs: number; since: number }>();
  /** Windows this owner sealed and hasn't tried to trigger yet: no run can exist for them. */
  private fresh = new Set<string>();
  private triggeredSinceLog: string[] = [];
  /** Idempotency key hash to expiry (ms). */
  private seenIdem = new Map<string, number>();
  /**
   * Per writer, the latest item `at` read from it, or when it was last read to its end. Every
   * unread item is stamped at or after the lowest of these, so dedupe entries that expire before
   * it can't match anything still to come.
   */
  private readAt = new Map<string, number>();
  /** Writers in the consumer's latest listing (from `writeLog`), read by this shard or not. */
  private listed: string[] = [];

  /** Instances not yet read to their end since this owner took the shard; no time closes until empty. */
  private waitingFor = new Set<string>();
  /** Refs sealed and triggered after the snapshot: skipped when read again. */
  private skipRefs = new Set<string>();
  /** Until catch-up, each logged item's dedupe uses as [acceptedAt, expiresAt] (see `isRepeat`). */
  private loggedUses = new Map<string, [number, number][]>();
  /** Refs of windows sealed (not triggered) after the snapshot, still to be read from the WAL. */
  private missing = new Map<string, { window: LoggedWindow; slot: number; left: { n: number } }>();

  /** Shard-map epochs this shard has handed off at (and published). */
  private handedOff = new Set<number>();
  /**
   * Per pending handoff epoch, per writer, its first object holding an item of that epoch. Kept
   * per epoch: a shard catching up across two epochs crosses both before it hands off the first.
   */
  private crossed = new Map<number, Map<string, number>>();
  /** Per pending epoch, writers read far enough past its start; see `HANDOFF_SETTLE_MS`. */
  private settled = new Map<number, Set<string>>();
  /** A handoff in the log, not yet published for the new shards. No snapshot until it is. */
  private unpublished?: Handoff;

  private lastSnapAt = 0;
  private snapDirty = false;
  /** The snapshot PUT in flight: one at a time, and a forced one lands after it. */
  private snapshotting?: Promise<void>;
  stopped = false;
  /**
   * The lease's expiry as of its last renewal. Past it, this owner writes nothing: another
   * consumer may own the shard, and a sweeper may have deleted the numbers this owner would write.
   */
  leaseExpiresAt = 0;
  readonly acquiredAt = Date.now();
  caughtUpAt?: number;

  constructor(
    readonly id: number,
    private readonly store: BufferStore,
    private readonly owner: string,
    readonly epoch: number,
    /** The current shard map; none means one fixed layout (no handoffs). */
    private readonly map?: () => ShardMap
  ) {}

  /** The last log number this owner wrote or adopted. */
  get logged() {
    return this.logSeq;
  }

  get caughtUp() {
    return this.waitingFor.size === 0;
  }

  cursor(instance: string) {
    return this.cursors.get(instance) ?? 0;
  }

  /**
   * Loads the latest snapshot, reads the log after it, and writes a takeover entry at the next
   * number. Once that lands, the previous owner can't write another entry. Items sealed after the
   * snapshot are matched up as the WAL is read again from the snapshot's cursors.
   */
  async restore(instances: string[]) {
    let started = Date.now();
    let snap = await this.loadSnapshot();
    if (!snap) {
      snap = await this.snapshotFromHandoff();
      // Waiting for the source isn't reading the log: the sweeper deletes none of a shard's log
      // entries while it has no snapshot.
      if (snap) started = Date.now();
    }
    const snapMs = Date.now() - started;

    let pending: SealedWindow[] = [];
    if (snap) {
      this.gen = snap.gen;
      this.logSeq = snap.n;
      for (const [instance, seq] of Object.entries(snap.cursors)) this.cursors.set(instance, seq);
      for (const instance of snap.retired) this.retired.add(instance);
      for (const window of snap.open) this.open.set(windowKey(window), window);
      pending = snap.pending;
      for (const window of snap.untriggered) this.untriggered.set(window.id, window);
      if (snap.dedupe) unpackDedupe(snap.dedupe, snap.at, this.seenIdem);
      for (const epoch of snap.handedOff ?? []) this.handedOff.add(epoch);
      for (const [epoch, seqs] of Object.entries(snap.crossed ?? {})) {
        this.crossed.set(Number(epoch), new Map(Object.entries(seqs)));
      }
    }

    const after: LogEntry[] = [];
    for (;;) {
      const entry = await readJson<LogEntry>(this.store, this.logPath(this.logSeq + 1));
      if (!entry) break;
      after.push(entry);
      this.logSeq++;
      if (entry.gen) this.gen = entry.gen;
    }

    // The sweeper deletes log entries only behind a newer snapshot, so a slow read is still whole
    // when there's none; otherwise a tail too long to read in time could never be restored.
    if (
      Date.now() - started > RESTORE_MAX_MS &&
      (await latestSnapshotNumber(this.store, this.id)) > (snap?.n ?? -1)
    ) {
      throw new Error(`Buffer shard ${this.id} restore took over ${RESTORE_MAX_MS}ms`);
    }

    for (;;) {
      const n = this.logSeq + 1;
      const entry: LogEntry = {
        epoch: this.epoch,
        owner: this.owner,
        takeover: true,
        sealed: [],
        triggered: [],
        ...(n === 1 ? { gen: generateFriendlyId("gen", 12) } : {}),
      };
      const result = await writeOnce<LogEntry>(
        this.store,
        this.logPath(n),
        entry,
        (existing) => existing.owner === this.owner && existing.epoch === this.epoch
      );
      this.logSeq = n;
      if (result !== "taken") {
        if (entry.gen) this.gen = entry.gen;
        break;
      }
      // The previous owner wrote this number first: adopt its entry and try the next one.
      const existing = (await readJson<LogEntry>(this.store, this.logPath(n)))!;
      after.push(existing);
      if (existing.gen) this.gen = existing.gen;
    }
    this.lastLogAt = Date.now();

    const sealedWriters = this.applyLogTail(after, pending);
    // The previous owner committed a handoff and may have died before publishing it.
    await this.publishHandoff();
    // Writers the previous owner sealed items from count even if this consumer hasn't listed
    // them yet: otherwise the known writers reach their end and a window triggers without them.
    for (const instance of new Set([...instances, ...sealedWriters])) {
      if (!this.retired.has(instance)) this.waitingFor.add(instance);
    }
    if (this.caughtUp) {
      this.caughtUpAt = Date.now();
      this.settleLogged();
    }
    this.snapDirty = true;

    logger.info("Buffer shard restored", {
      shard: this.id,
      epoch: this.epoch,
      snapshotN: snap?.n,
      snapshotMs: snapMs,
      logEntriesAfterSnapshot: after.length,
      restoreMs: Date.now() - started,
      openWindows: this.open.size,
      untriggered: this.untriggered.size,
      itemsToRead: this.missing.size,
    });
  }

  /**
   * A shard born at a shard-map epoch starts from its source's handoff: the moving keys' open
   * windows, the source's dedupe set, and where to read each writer from. Waits for it to be
   * published (the source hands off a couple of seconds after the epoch begins).
   */
  private async snapshotFromHandoff(): Promise<ShardSnapshot | undefined> {
    const map = this.map?.();
    const born = map?.bornAt(this.id) ?? 0;
    if (!map || born <= 0) return undefined;
    const source = map.sourceOf(this.id, born);
    const count = map.epochs[born]!.count;
    const waitStarted = Date.now();
    for (;;) {
      if (this.stopped) throw new Error(`Buffer shard ${this.id} stopped waiting for its handoff`);
      const handoff = await readJson<Handoff>(this.store, bufferPaths.handoff(source, born));
      if (handoff) {
        const open = handoff.windows.filter((w) => shardOf(w, count) === this.id);
        logger.info("Buffer shard starting from handoff", {
          shard: this.id,
          source,
          epoch: born,
          waitedMs: Date.now() - waitStarted,
          openWindows: open.length,
          items: open.reduce((n, w) => n + w.items.length, 0),
        });
        return {
          n: 0,
          gen: "",
          epoch: this.epoch,
          at: handoff.at,
          cursors: handoff.cursors,
          retired: handoff.retired,
          open,
          pending: [],
          untriggered: [],
          dedupe: handoff.dedupe,
        };
      }
      // Nothing can be published before the epoch begins.
      const wait = Math.max(HANDOFF_POLL_MS, Math.min(5_000, map.epochs[born]!.from - Date.now()));
      await sleep(wait);
    }
  }

  private loadSnapshot() {
    return readLatestSnapshot(this.store, this.id);
  }

  /**
   * Applies log entries written after the snapshot. Every window they seal takes its items out of
   * the snapshot's open and pending windows; items the snapshot didn't hold are read from the
   * WAL later (`receive`).
   */
  private applyLogTail(after: LogEntry[], pending: SealedWindow[]): Set<string> {
    const missingWriters = new Set<string>();
    const holders = new Map<string, { window: OpenWindow; index: number }>();
    for (const window of [...this.open.values(), ...pending]) {
      window.items.forEach((wi, index) => holders.set(refKey(wi.ref), { window, index }));
    }
    const taken = new Set<string>();
    const triggered = new Set(after.flatMap((e) => e.triggered));

    // Handed off: those items are the new shards' now. Read again from the WAL, they're skipped.
    for (const entry of after) {
      if (!entry.handoff) continue;
      for (const window of entry.handoff.windows) {
        for (const { ref } of window.items) {
          const key = refKey(ref);
          if (holders.has(key)) taken.add(key);
          else this.skipRefs.add(key);
        }
      }
      // writeLog takes a handoff only once the one before it is published.
      if (this.unpublished) this.handedOff.add(this.unpublished.epoch);
      this.unpublished = entry.handoff;
      this.crossed.delete(entry.handoff.epoch);
    }

    for (const record of after.flatMap((e) => e.sealed)) {
      for (const [hash, at, expiresAt] of record.dedupe ?? []) this.noteLogged(hash, at, expiresAt);
      const window: LoggedWindow = {
        id: record.id,
        envId: record.envId,
        task: record.task,
        bufferKey: record.bufferKey,
        region: record.region,
        items: new Array(record.refs.length),
        bytes: 0,
        firstAt: record.firstAt,
        deadline: record.deadline,
        maxItems: record.refs.length,
        closedAt: record.closedAt,
        closeReason: record.closeReason,
      };
      const left = { n: 0 };
      record.refs.forEach((ref, slot) => {
        const key = refKey(ref);
        const holder = holders.get(key);
        if (holder) {
          window.items[slot] = holder.window.items[holder.index]!;
          taken.add(key);
        } else if (triggered.has(record.id)) {
          this.skipRefs.add(key);
          // Its writer must be read before catch-up clears skipRefs, or these items run again.
          missingWriters.add(ref[0]);
        } else {
          this.missing.set(key, { window, slot, left });
          missingWriters.add(ref[0]);
          left.n++;
        }
      });
      if (!triggered.has(record.id) && left.n === 0) this.untriggered.set(window.id, window);
    }
    for (const id of triggered) this.untriggered.delete(id);

    const keep = (window: OpenWindow) => {
      window.items = window.items.filter((wi) => !taken.has(refKey(wi.ref)));
      window.bytes = window.items.reduce((n, wi) => n + windowItemBytes(wi.item), 0);
      return window.items.length > 0;
    };
    for (const [key, window] of this.open) if (!keep(window)) this.open.delete(key);
    // Never logged, so never triggered: they get new ids in this owner's log.
    this.toLog.push(...pending.filter(keep));
    return missingWriters;
  }

  /** An item from the WAL for this shard, read at `ref`. */
  receive(item: BufferItem, ref: Ref) {
    this.snapDirty = true;
    const key = refKey(ref);
    if (this.skipRefs.delete(key)) {
      this.remember(item);
      return;
    }
    const waiting = this.missing.get(key);
    if (waiting) {
      this.missing.delete(key);
      this.remember(item);
      waiting.window.items[waiting.slot] = { ref, item };
      if (--waiting.left.n === 0) this.untriggered.set(waiting.window.id, waiting.window);
      return;
    }
    this.assign(item, ref);
  }

  /**
   * Called for each WAL object this shard reads, before its items, with the latest `at` in it:
   * records where each writer crossed into the epoch of the next handoff.
   */
  observe(instance: string, seq: number, maxAt: number) {
    this.readAt.set(instance, Math.max(this.readAt.get(instance) ?? 0, maxAt));
    for (const pending of this.pendingHandoffs()) {
      if (maxAt < pending.from) break;
      const seqs = this.crossed.get(pending.epoch) ?? new Map<string, number>();
      if (!seqs.has(instance)) {
        this.crossed.set(pending.epoch, seqs.set(instance, seq));
        this.snapDirty = true;
      }
      if (maxAt >= pending.from + HANDOFF_SETTLE_MS) this.settle(pending.epoch, instance);
    }
  }

  private settle(epoch: number, instance: string) {
    const settled = this.settled.get(epoch) ?? new Set<string>();
    this.settled.set(epoch, settled.add(instance));
  }

  /** This shard has read `instance`'s object `seq` (items, if any, went to `receive`). */
  advance(instance: string, seq: number) {
    this.cursors.set(instance, seq);
    this.snapDirty = true;
  }

  /** A 404 at `cursor + 1`: this shard has read everything `instance` has written so far. */
  readEnd(instance: string) {
    // An item stamped up to HANDOFF_IDLE_MS ago can still land (ingest gives up on a write in
    // about 7s), so a writer read to its end may still hold items that old.
    this.readAt.set(instance, Date.now() - HANDOFF_IDLE_MS);
    for (const pending of this.pendingHandoffs()) {
      if (Date.now() >= pending.from + HANDOFF_IDLE_MS) this.settle(pending.epoch, instance);
    }
    if (!this.waitingFor.delete(instance)) return;
    if (this.caughtUp) this.onCaughtUp();
  }

  /** A retired writer whose objects the sweeper deleted: drop it from the cursors. */
  forget(instance: string) {
    if (!this.retired.delete(instance)) return;
    this.cursors.delete(instance);
    this.readAt.delete(instance);
    this.snapDirty = true;
  }

  /** A tombstone at `seq`: `instance` will never write again. */
  retire(instance: string, seq: number) {
    this.cursors.set(instance, seq);
    this.retired.add(instance);
    this.snapDirty = true;
    this.readEnd(instance);
  }

  private onCaughtUp() {
    this.caughtUpAt = Date.now();
    // Anything still missing was sealed but can't be found in the WAL: trigger what we have.
    const incomplete = new Set([...this.missing.values()].map((m) => m.window));
    for (const window of incomplete) {
      logger.error("Buffer shard: sealed items missing from the WAL, triggering the rest", {
        shard: this.id,
        envId: window.envId,
        windowId: window.id,
        missing: window.items.length - window.items.filter(Boolean).length,
      });
      window.items = window.items.filter(Boolean);
      this.untriggered.set(window.id, window);
    }
    this.missing.clear();
    this.skipRefs.clear();
    this.settleLogged();
    logger.info("Buffer shard caught up", {
      shard: this.id,
      epoch: this.epoch,
      catchUpMs: this.caughtUpAt - this.acquiredAt,
      openWindows: this.open.size,
      untriggered: this.untriggered.size,
    });
  }

  /** An item the log already holds, read again from the WAL before catch-up. */
  private remember(item: BufferItem) {
    for (const entry of dedupeEntries(item)) this.noteLogged(entry.hash, item.at, entry.expiresAt);
  }

  private noteLogged(hash: string, at: number, expiresAt: number) {
    const uses = this.loggedUses.get(hash);
    if (uses) uses.push([at, expiresAt]);
    else this.loggedUses.set(hash, [[at, expiresAt]]);
  }

  /** Once replay is done, logged uses count like any other: only the latest expiry matters. */
  private settleLogged() {
    for (const [hash, uses] of this.loggedUses) {
      for (const [, expiresAt] of uses) {
        this.seenIdem.set(hash, Math.max(this.seenIdem.get(hash) ?? 0, expiresAt));
      }
    }
    this.loggedUses.clear();
  }

  /**
   * Read in order, an item is a repeat of a key seen before it expires. A logged use can come later
   * than an item replay hasn't reached (another region's window sealed first, another writer read
   * first), so against those two uses are one only when either falls within the other's TTL.
   */
  private isRepeat(item: BufferItem, entry: { hash: string; expiresAt: number }) {
    if ((this.seenIdem.get(entry.hash) ?? 0) > item.at) return true;
    return (this.loggedUses.get(entry.hash) ?? []).some(([at, expiresAt]) =>
      at <= item.at ? item.at < expiresAt : at < entry.expiresAt
    );
  }

  private assign(item: BufferItem, ref: Ref) {
    if (this.handedOff.size > 0) this.warnIfMoved(item);
    const entries = dedupeEntries(item);
    if (entries.some((entry) => this.isRepeat(item, entry))) return;
    for (const entry of entries) this.seenIdem.set(entry.hash, entry.expiresAt);

    const key = windowKey(item);
    const size = windowItemBytes(item);
    let window = this.open.get(key);

    if (window && window.bytes + size > WINDOW_BYTE_CAP) {
      this.seal(key, window, "size");
      window = undefined;
    }

    // Read late (recovery, a backlog): an item stored after the window's deadline starts the next
    // window instead of stretching this one past maxDelay.
    if (window && item.at >= window.deadline) {
      this.seal(key, window, "time");
      window = undefined;
    }

    if (!window) {
      window = {
        envId: item.envId,
        task: item.task,
        bufferKey: item.bufferKey,
        region: item.region,
        items: [],
        bytes: 0,
        firstAt: item.at,
        deadline: item.at + item.maxDelayMs,
        maxItems: item.maxItems,
      };
      this.open.set(key, window);
    }

    window.items.push({ ref, item });
    window.bytes += size;

    if (window.items.length >= window.maxItems) this.seal(key, window, "count");
  }

  /** An item from before an epoch this shard already handed off, for a key that moved. */
  private warnIfMoved(item: BufferItem) {
    const map = this.map?.();
    if (!map) return;
    const next = map.epochAt(item.at) + 1;
    if (!this.handedOff.has(next) || shardOf(item, map.epochs[next]!.count) === this.id) return;
    logger.warn(
      "Buffer shard: item for a moved key arrived after its handoff, it runs in a window of its own",
      {
        shard: this.id,
        envId: item.envId,
        epoch: next,
        lateByMs: Date.now() - map.epochs[next]!.from,
      }
    );
  }

  /** Shard-map epochs this shard still has to hand keys off at, in order; the first is next. */
  private pendingHandoffs() {
    const map = this.map?.();
    if (!map) return [];
    return map
      .handoffEpochs(this.id)
      .filter((e) => !this.handedOff.has(e) && this.unpublished?.epoch !== e)
      .map((epoch) => ({ epoch, ...map.epochs[epoch]! }));
  }

  /**
   * Takes the moving keys' open windows out of this shard once every writer is settled past the
   * epoch's start, so nothing older can still come. They go in the next log entry.
   */
  private takeHandoff(now: number, writers: string[]): Handoff | undefined {
    const pending = this.pendingHandoffs()[0];
    if (!pending || !this.caughtUp || now < pending.from + HANDOFF_SETTLE_MS) return undefined;
    const settled = this.settled.get(pending.epoch);
    for (const instance of writers) {
      if (!this.retired.has(instance) && !settled?.has(instance)) return undefined;
    }
    const crossings = this.crossed.get(pending.epoch);
    const windows: OpenWindow[] = [];
    for (const [key, window] of this.open) {
      if (shardOf(window, pending.count) === this.id) continue;
      this.open.delete(key);
      windows.push(window);
    }
    const cursors: Record<string, number> = {};
    const rewound = new Set<string>();
    for (const [instance, seq] of this.cursors) {
      const crossed = crossings?.get(instance);
      cursors[instance] = crossed === undefined ? seq : crossed - 1;
      if (crossed !== undefined) rewound.add(instance);
    }
    return {
      epoch: pending.epoch,
      source: this.id,
      at: now,
      windows,
      dedupe: packDedupe(this.seenIdem, now),
      cursors,
      // A retired writer read again from before the epoch isn't retired for the new shards: they
      // read its post-epoch items through to its tombstone themselves.
      retired: [...this.retired].filter((instance) => !rewound.has(instance)),
    };
  }

  /** Publishes a committed handoff for the new shards. Snapshots wait for it. */
  async publishHandoff() {
    const handoff = this.unpublished;
    if (!handoff) return;
    await this.store.client.putObject(
      this.store.key(bufferPaths.handoff(this.id, handoff.epoch)),
      JSON.stringify(handoff),
      "application/json"
    );
    this.unpublished = undefined;
    this.handedOff.add(handoff.epoch);
    this.crossed.delete(handoff.epoch);
    this.settled.delete(handoff.epoch);
    this.snapDirty = true;
    logger.info("Buffer shard handed off", {
      shard: this.id,
      epoch: handoff.epoch,
      openWindows: handoff.windows.length,
      items: handoff.windows.reduce((n, w) => n + w.items.length, 0),
      afterEpochMs: handoff.at - (this.map?.().epochs[handoff.epoch]?.from ?? handoff.at),
    });
  }

  private seal(key: string, window: OpenWindow, closeReason: CloseReason) {
    this.open.delete(key);
    this.toLog.push({ ...window, closedAt: Date.now(), closeReason });
  }

  /** Seals windows past their deadline. Held until the shard has read the WAL to its end. */
  closeDue(now: number) {
    if (!this.caughtUp) return;
    for (const [key, window] of this.open) {
      if (now >= window.deadline) this.seal(key, window, "time");
    }
  }

  /**
   * Records sealed windows (and windows triggered since the last entry) at the next number.
   * Returns false when another owner holds the log (412 on a number we hadn't written).
   */
  async writeLog(now: number, sealIntervalMs: number, writers: string[] = []): Promise<boolean> {
    if (this.stopped) return false;
    this.listed = writers;
    if (this.leaseLost()) {
      logger.warn("Buffer shard lease expired before its log write, stopping", {
        shard: this.id,
        epoch: this.epoch,
      });
      this.stopped = true;
      return false;
    }
    if (!this.unwritten) {
      if (now - this.lastLogAt < sealIntervalMs) return true;
      const flushTriggered =
        this.triggeredSinceLog.length > 0 && now - this.lastLogAt >= TRIGGERED_FLUSH_MS;
      const handoff = this.unpublished ? undefined : this.takeHandoff(now, writers);
      if (this.toLog.length === 0 && !flushTriggered && !handoff) return true;
      const n = this.logSeq + 1;
      const windows = this.toLog
        .splice(0)
        .map((w, i): LoggedWindow => ({ ...w, id: `${this.gen}:${this.id}:${n}:${i}` }));
      const entry: LogEntry = {
        epoch: this.epoch,
        owner: this.owner,
        sealed: windows.map(toRecord),
        triggered: this.triggeredSinceLog.splice(0),
        ...(handoff ? { handoff } : {}),
      };
      this.unwritten = { n, entry, windows };
    }

    const { n, entry, windows } = this.unwritten;
    const result = await writeOnce<LogEntry>(
      this.store,
      this.logPath(n),
      entry,
      (existing) => existing.owner === this.owner && existing.epoch === this.epoch
    );

    if (result === "taken") {
      logger.warn("Buffer shard log taken over, stopping", {
        shard: this.id,
        n,
        epoch: this.epoch,
      });
      this.stopped = true;
      return false;
    }

    this.unwritten = undefined;
    if (this.leaseLost()) {
      // Frozen past the lease while the PUT was in flight: the sweeper may have deleted this
      // number and a new owner may hold these items in windows of its own. Trigger nothing here.
      // Stopped by the consumer instead (released in a rebalance, or a lost lease it logged), the
      // entry is in the log for the next owner; that is no expiry.
      if (!this.stopped) {
        logger.warn("Buffer shard lease expired during its log write, stopping", {
          shard: this.id,
          n,
          epoch: this.epoch,
        });
      }
      this.stopped = true;
      return false;
    }
    if (entry.handoff) this.unpublished = entry.handoff;
    this.logSeq = n;
    // From the write's start, so writes land every sealIntervalMs rather than that plus a write.
    this.lastLogAt = now;
    this.snapDirty = true;
    for (const window of windows) {
      this.untriggered.set(window.id, window);
      this.fresh.add(window.id);
    }
    return true;
  }

  /** Past the lease's last renewal, or stopped: this owner may no longer write or trigger. */
  leaseLost() {
    return this.stopped || Date.now() > this.leaseExpiresAt;
  }

  /** True the first time it's asked about a window this owner sealed. */
  takeFirstAttempt(id: string) {
    return this.fresh.delete(id);
  }

  markTriggered(id: string) {
    const window = this.untriggered.get(id);
    if (window) this.envRetries.delete(window.envId);
    if (this.untriggered.delete(id)) this.triggeredSinceLog.push(id);
  }

  /**
   * A window whose trigger failed: its environment backs off (1s, doubling to 30s) and the window
   * moves behind the shard's other windows, so failing windows can't hold the ones after them.
   */
  triggerFailed(id: string, now = Date.now()) {
    const window = this.untriggered.get(id);
    if (!window) return;
    const previous = this.envRetries.get(window.envId);
    const backoffMs = Math.min(30_000, (previous?.backoffMs ?? 500) * 2);
    this.envRetries.set(window.envId, {
      at: now + backoffMs,
      backoffMs,
      since: previous?.since ?? now,
    });
    this.untriggered.delete(id);
    this.untriggered.set(id, window);
  }

  /**
   * Untriggered windows by environment, each in order, skipping environments still backing off. Once an environment's
   * backoff passes, only its first window is offered until one of its triggers succeeds.
   */
  *triggerable(now = Date.now()) {
    const envs = [...this.triggerableByEnv(now)].map(([, windows]) => windows);
    for (const windows of envs) yield* windows;
  }

  /**
   * The same windows as `triggerable`, one lazy queue per environment that may trigger now, so a
   * caller can take turns by environment.
   */
  *triggerableByEnv(now = Date.now()): Generator<[string, Generator<LoggedWindow>]> {
    for (const [envId, windows] of this.untriggered.byEnv) {
      const retry = this.envRetries.get(envId);
      if (retry && retry.at > now) continue;
      yield [envId, this.envWindows(windows, retry ? 1 : Infinity)];
    }
  }

  private *envWindows(windows: Map<string, LoggedWindow>, limit: number) {
    for (const window of windows.values()) {
      // Checked as each window is taken: past the lease, a new owner may trigger it too.
      if (this.leaseLost() || limit-- <= 0) return;
      yield window;
    }
  }

  /**
   * Adds this shard's windows and items not yet in a run, per environment, to `into`, with the
   * oldest such window's first item time.
   */
  addHeld(into: Map<string, [number, number, number]>) {
    const add = (window: { envId: string; items: unknown[]; firstAt: number }) => {
      const held = into.get(window.envId) ?? [0, 0, window.firstAt];
      held[0]++;
      held[1] += window.items.length;
      held[2] = Math.min(held[2], window.firstAt);
      into.set(window.envId, held);
    };
    for (const window of this.open.values()) add(window);
    for (const window of this.toLog) add(window);
    for (const window of this.unwritten?.windows ?? []) add(window);
    for (const window of this.unwritten?.entry.handoff?.windows ?? []) add(window);
    for (const window of this.untriggered.values()) add(window);
  }

  /** For metrics: the oldest overdue window, dedupe size and trigger backoff, as of `now`. */
  stats(now: number) {
    // Open windows are due at their deadline; sealed ones when they closed (full) or at it.
    let overdueMs = 0;
    for (const window of this.open.values()) overdueMs = Math.max(overdueMs, now - window.deadline);
    const sealed = [
      ...this.toLog,
      ...(this.unwritten?.windows ?? []),
      ...this.untriggered.values(),
    ];
    for (const window of sealed) {
      overdueMs = Math.max(overdueMs, now - Math.min(window.closedAt, window.deadline));
    }
    let backoffMs = 0;
    for (const retry of this.envRetries.values())
      backoffMs = Math.max(backoffMs, now - retry.since);
    return {
      overdueMs,
      dedupeEntries: this.seenIdem.size,
      envsBackingOff: [...this.envRetries.keys()],
      backoffMs,
    };
  }

  /** Writes `snap/<logSeq>` every `everyMs` when anything changed (or now, with `force`). */
  async maybeSnapshot(now: number, everyMs: number, force = false) {
    if (this.snapshotting) {
      if (!force) return;
      await this.snapshotting;
    }
    if (!this.snapDirty || !this.caughtUp || this.unpublished) return;
    if (!force && now - this.lastSnapAt < everyMs) return;
    // Past the lease, a successor may have restored from this number: a late PUT would replace
    // its starting point with cursors it hasn't read to. Checked here, after the waits, just before
    // the PUT. (A release snapshots after `stopped` but inside the lease, so not `leaseLost`.)
    if (Date.now() > this.leaseExpiresAt) return;

    const packStarted = performance.now();
    const triggered = new Set(this.triggeredSinceLog);
    const snap: Omit<ShardSnapshot, "dedupe"> = {
      n: this.logSeq,
      gen: this.gen,
      epoch: this.epoch,
      at: now,
      cursors: Object.fromEntries(this.cursors),
      retired: [...this.retired],
      // A handoff not yet in the log is still this shard's.
      open: [...this.open.values(), ...(this.unwritten?.entry.handoff?.windows ?? [])],
      pending: [...this.toLog, ...(this.unwritten?.windows ?? [])],
      untriggered: [...this.untriggered.values()].filter((w) => !triggered.has(w.id)),
      handedOff: [...this.handedOff],
      ...(this.crossed.size > 0
        ? {
            crossed: Object.fromEntries(
              [...this.crossed].map(([epoch, seqs]) => [epoch, Object.fromEntries(seqs)])
            ),
          }
        : {}),
    };
    // Written as text: encoding it to bytes here and decoding it for the PUT cost two more passes.
    let body: string;
    try {
      const dedupe = packDedupeJson(this.seenIdem, now, this.dedupeHorizon(now));
      body = `${JSON.stringify(snap).slice(0, -1)},"dedupe":${dedupe}}`;
    } catch (error) {
      // shortcut: a backlog past the string limit isn't checkpointed (restores replay a longer log
      // tail, the sweeper keeps that WAL) and is retried each interval; split the snapshot if this
      // is ever logged.
      this.lastSnapAt = now;
      logger.error("Buffer shard snapshot too large to write", { shard: this.id, error });
      return;
    }
    const bytes = Buffer.byteLength(body);
    bufferMetrics.snapshotPack.record(performance.now() - packStarted);
    bufferMetrics.snapshotBytes.record(bytes);
    this.snapDirty = false;
    this.lastSnapAt = now;
    this.snapshotting = this.putSnapshot(snap, body, bytes).finally(() => {
      this.snapshotting = undefined;
    });
    await this.snapshotting;
  }

  /**
   * The oldest `at` an unread item can have: the lowest read position across writers this shard
   * still reads. A writer not read since this owner took the shard holds it at 0 (nothing pruned),
   * also one listed after the restore that this shard has no cursor for yet.
   */
  private dedupeHorizon(now: number) {
    let horizon = now;
    for (const instance of new Set([...this.cursors.keys(), ...this.listed])) {
      if (this.retired.has(instance)) continue;
      horizon = Math.min(horizon, this.readAt.get(instance) ?? 0);
    }
    return horizon;
  }

  private async putSnapshot(snap: Omit<ShardSnapshot, "dedupe">, body: string, bytes: number) {
    try {
      // A plain PUT: any owner's snapshot at its own confirmed log position is a valid start.
      await this.store.client.putObject(
        this.store.key(bufferPaths.snapshot(this.id, snap.n)),
        body,
        "application/json"
      );
      logger.debug("Buffer shard snapshot", {
        shard: this.id,
        n: snap.n,
        bytes,
        openWindows: snap.open.length,
        untriggered: snap.untriggered.length,
        dedupe: this.seenIdem.size,
      });
    } catch (error) {
      this.snapDirty = true;
      logRepeated("error", "Buffer shard snapshot failed, retrying next pass", {
        shard: this.id,
        n: snap.n,
        error,
      });
    }
  }

  private logPath(n: number) {
    return bufferPaths.log(this.id, n);
  }
}

/** The newest snapshot's number, -1 with none. */
async function latestSnapshotNumber(store: BufferStore, shard: number): Promise<number> {
  const objects = await store.client.listObjects(store.key(bufferPaths.snapshotPrefix(shard)));
  let latest = -1;
  for (const o of objects) {
    const n = Number(store.pathOf(o.key).split("/").pop());
    if (Number.isSafeInteger(n)) latest = Math.max(latest, n);
  }
  return latest;
}

async function readLatestSnapshot(
  store: BufferStore,
  shard: number
): Promise<ShardSnapshot | undefined> {
  const n = await latestSnapshotNumber(store, shard);
  return n < 0 ? undefined : readJson<ShardSnapshot>(store, bufferPaths.snapshot(shard, n));
}

function toRecord(window: LoggedWindow): SealRecord {
  const dedupe = window.items.flatMap(({ item }) =>
    dedupeEntries(item).map((e): [string, number, number] => [e.hash, item.at, e.expiresAt])
  );
  return {
    id: window.id,
    envId: window.envId,
    task: window.task,
    bufferKey: window.bufferKey,
    ...(window.region ? { region: window.region } : {}),
    refs: window.items.map(({ ref }) => ref),
    firstAt: window.firstAt,
    deadline: window.deadline,
    closedAt: window.closedAt,
    closeReason: window.closeReason,
    ...(dedupe.length > 0 ? { dedupe } : {}),
  };
}
