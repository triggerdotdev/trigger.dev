import { logger } from "~/services/logger.server";
import type { ListedObject } from "./bufferObjectStoreClient.server";
import { bufferPaths, readJson, type BufferStore } from "./bufferStore.server";

/**
 * A snapshot stays a restore point for this long after a newer one replaces it. A consumer that
 * listed the snapshots just before the newer one landed is still restoring from it (restores give
 * up after `RESTORE_MAX_MS` in the shard), so neither it nor the log after it may go yet.
 */
const SUPERSEDED_GRACE_MS = 5 * 60 * 1000;
/** A retired writer's objects go once it has been silent this long and every shard retired it. */
const RETIRED_WRITER_GRACE_MS = 15 * 60 * 1000;
/** Membership objects of consumers that died without deleting theirs. */
const STALE_CONSUMER_MS = 60 * 60 * 1000;
const DELETE_CONCURRENCY = 32;

/** The fields of `shard/<s>/snap/<n>` the sweeper needs. */
type SnapshotCursors = {
  n: number;
  epoch: number;
  cursors: Record<string, number>;
  retired: string[];
  handedOff?: number[];
};

type Counts = {
  wal: number;
  log: number;
  snap: number;
  reg: number;
  consumers: number;
  handoff: number;
};
type SweepResult = { listed: Counts; deleted: Counts; walSwept: boolean; ms: number };

const lastSegment = (key: string) => Number(key.slice(key.lastIndexOf("/") + 1));

/**
 * Deletes buffer objects no reader can need. Run by one consumer at a time (the owner of shard 0).
 *
 * For each shard, the kept snapshots are the newest plus any replaced less than
 * `SUPERSEDED_GRACE_MS` ago; a restore starts from the newest, or from one it listed just before a
 * newer one was written. Older snapshots go, and so do log
 * entries at or below the oldest kept snapshot (a restore reads the log after its snapshot).
 *
 * A writer's WAL objects go up to the lowest cursor any kept snapshot of any shard has for it: a
 * restore reads the WAL after its snapshot's cursors, and a live owner's cursors are past them.
 * No WAL is deleted while any shard has no snapshot, since its restore would read from the start,
 * or while its newest snapshot is from before its current lease. A source's handoff goes with the
 * WAL once every kept snapshot of the source has handed off at its epoch.
 *
 * A retired writer (tombstoned in every kept snapshot, silent for `RETIRED_WRITER_GRACE_MS`) loses
 * its WAL, tombstone and registration. Ingest never writes under an instance id whose heartbeat is
 * older than 5 minutes, and retiring takes 10, so nothing writes as that writer again.
 */
export class BufferSweeper {
  constructor(
    private readonly store: BufferStore,
    /** The shards in use; read at each sweep, since resharding adds some. */
    private readonly shardCount: number | (() => number)
  ) {}

  async sweep(now = Date.now()): Promise<SweepResult> {
    const started = Date.now();
    const deletes: string[] = [];
    const listed: Counts = { wal: 0, log: 0, snap: 0, reg: 0, consumers: 0, handoff: 0 };
    const deleted: Counts = { wal: 0, log: 0, snap: 0, reg: 0, consumers: 0, handoff: 0 };

    const shards = await Promise.all(
      Array.from(
        { length: typeof this.shardCount === "number" ? this.shardCount : this.shardCount() },
        (_, s) => this.sweepShard(s, now)
      )
    );
    for (const shard of shards) {
      listed.snap += shard.snapCount;
      listed.log += shard.logCount;
      listed.handoff += shard.handoffs.length;
      deletes.push(...shard.deletes);
      deleted.snap += shard.deletedSnaps;
      deleted.log += shard.deletedLogs;
    }

    const kept = shards.map((s) => s.kept);
    const walSwept = kept.every((snaps) => snaps !== undefined && snaps.length > 0);

    const [wal, reg, consumers] = await Promise.all([
      this.list(bufferPaths.walPrefix),
      this.list(bufferPaths.registrationPrefix),
      this.list(bufferPaths.consumerPrefix),
    ]);
    listed.wal = wal.length;
    listed.reg = reg.length;
    listed.consumers = consumers.length;

    if (walSwept) {
      // A handoff holds item payloads. Every shard has a snapshot, so the new shards no longer
      // start from it, and once every kept snapshot of its source has handed off at its epoch, no
      // restore of the source publishes it again.
      shards.forEach((shard, s) => {
        for (const handoff of shard.handoffs) {
          if (kept[s]!.every((snap) => snap.handedOff?.includes(handoff.epoch))) {
            deletes.push(handoff.key);
            deleted.handoff++;
          }
        }
      });

      const snapshots = kept.flat() as SnapshotCursors[];
      const byWriter = new Map<string, ListedObject[]>();
      for (const object of wal) {
        const [, instance] = this.store.pathOf(object.key).split("/");
        if (!instance) continue;
        const objects = byWriter.get(instance);
        if (objects) objects.push(object);
        else byWriter.set(instance, [object]);
      }
      const registered = new Map(
        reg.map(
          (o) => [this.store.pathOf(o.key).slice(bufferPaths.registrationPrefix.length), o] as const
        )
      );

      for (const instance of new Set([...byWriter.keys(), ...registered.keys()])) {
        const objects = byWriter.get(instance) ?? [];
        const registration = registered.get(instance);
        // A loop, not a spread: a writer's backlog can outgrow the call stack's argument limit.
        let lastSeen = registration?.lastModified ?? 0;
        for (const o of objects) lastSeen = Math.max(lastSeen, o.lastModified);
        const silent = now - lastSeen >= RETIRED_WRITER_GRACE_MS;
        const retiredEverywhere = snapshots.every((snap) => snap.retired.includes(instance));
        const unknownEverywhere = snapshots.every((snap) => snap.cursors[instance] === undefined);

        // Retired in every shard, or forgotten by every shard after its registration went (a
        // leftover of an earlier sweep): nothing reads it again.
        if (silent && (retiredEverywhere || (unknownEverywhere && !registration))) {
          deletes.push(...objects.map((o) => o.key));
          deleted.wal += objects.length;
          if (registration) {
            deletes.push(registration.key);
            deleted.reg++;
          }
          continue;
        }

        const cutoff = Math.min(...snapshots.map((snap) => snap.cursors[instance] ?? 0));
        for (const object of objects) {
          if (lastSegment(object.key) <= cutoff) {
            deletes.push(object.key);
            deleted.wal++;
          }
        }
      }
    }

    for (const consumer of consumers) {
      if (now - consumer.lastModified >= STALE_CONSUMER_MS) {
        deletes.push(consumer.key);
        deleted.consumers++;
      }
    }

    await this.deleteAll(deletes);
    const result = { listed, deleted, walSwept, ms: Date.now() - started };
    logger.info("Buffer sweep", result);
    return result;
  }

  private async sweepShard(s: number, now: number) {
    const [snapObjects, logObjects, handoffObjects, lease] = await Promise.all([
      this.list(bufferPaths.snapshotPrefix(s)),
      this.list(bufferPaths.logPrefix(s)),
      this.list(bufferPaths.handoffPrefix(s)),
      readJson<{ epoch: number }>(this.store, bufferPaths.lease(s)),
    ]);
    const snaps = snapObjects
      .map((o) => ({ key: o.key, n: lastSegment(o.key), lastModified: o.lastModified }))
      .filter((o) => Number.isSafeInteger(o.n))
      .sort((a, b) => a.n - b.n);
    const empty = {
      snapCount: snaps.length,
      logCount: logObjects.length,
      handoffs: handoffObjects.map((o) => ({ key: o.key, epoch: lastSegment(o.key) })),
      deletes: [] as string[],
      deletedSnaps: 0,
      deletedLogs: 0,
    };
    if (snaps.length === 0) return { ...empty, kept: [] as SnapshotCursors[] };

    const keep = snaps.filter(
      (snap, i) => i === snaps.length - 1 || snaps[i + 1]!.lastModified > now - SUPERSEDED_GRACE_MS
    );
    const kept = await Promise.all(
      keep.map((snap) => readJson<SnapshotCursors>(this.store, this.store.pathOf(snap.key)))
    );
    // A kept snapshot vanished under us (another sweeper?): sweep nothing this round.
    if (kept.some((snap) => !snap)) return { ...empty, kept: undefined };

    // The newest snapshot is from an earlier lease: the owner since may have restored from an
    // older version of it (a late PUT replaces one at the same number), so its cursors can be past
    // what that owner has read. No WAL goes until the current owner snapshots.
    const trusted = kept[kept.length - 1]!.epoch >= (lease?.epoch ?? 0);

    const base = keep[0]!.n;
    const oldSnaps = snaps.filter((snap) => snap.n < base).map((snap) => snap.key);
    const oldLogs = logObjects
      .filter((o) => {
        const n = lastSegment(o.key);
        return Number.isSafeInteger(n) && n <= base;
      })
      .map((o) => o.key);

    return {
      ...empty,
      kept: trusted ? (kept as SnapshotCursors[]) : [],
      deletes: [...oldSnaps, ...oldLogs],
      deletedSnaps: oldSnaps.length,
      deletedLogs: oldLogs.length,
    };
  }

  private list(path: string) {
    return this.store.client.listObjects(this.store.key(path));
  }

  private async deleteAll(keys: string[]) {
    let next = 0;
    const worker = async () => {
      while (next < keys.length) {
        const key = keys[next++]!;
        try {
          await this.store.client.deleteObject(key);
        } catch (error) {
          logger.warn("Buffer sweep delete failed", { key, error });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DELETE_CONCURRENCY, keys.length) }, worker));
  }
}
