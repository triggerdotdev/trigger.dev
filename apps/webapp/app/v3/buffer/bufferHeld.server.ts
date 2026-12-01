import { env } from "~/env.server";
import { logger } from "~/services/logger.server";
import { readShardEpochs, ShardMap } from "./bufferShardMap.server";
import { bufferPaths, type BufferStore } from "./bufferStore.server";

/** Windows and items an environment has waiting for a run, and the oldest such window's first item time. */
export type Held = [windows: number, items: number, oldestAt: number];

/** How often ingest re-reads the consumers' reports. */
const REFRESH_MS = 2_000;
function heldCaps() {
  return {
    windows: env.BUFFERED_TASKS_MAX_HELD_WINDOWS_PER_ENV,
    items: env.BUFFERED_TASKS_MAX_HELD_ITEMS_PER_ENV,
  };
}

/** `consumers/<id>`: a consumer's heartbeat, with every environment it holds anything for. */
export type ConsumerReport = {
  id: string;
  at: number;
  /** Per shard it reports, every environment the shard holds anything for. */
  held?: Record<number, Record<string, Held>>;
  /** Shards it owns and has restored. */
  shards: number[];
  /** See `ConsumerGauges.lagMs`. */
  lagMs: number;
};

/** One shard's part of the newest report that lists it. */
type ShardReport = { at: number; lagMs: number; held: Record<string, Held> };

/** Accepted-item counts are kept per refresh period; past this many, the oldest two merge. */
const MAX_ACCEPTED_PERIODS = 64;

/**
 * Totals of what consumers hold per environment, read from their heartbeat objects every 2s by
 * the process that stores items, plus the items this process accepted since the newest report
 * (which no report counts yet). Each shard counts once, from the newest report in the store that
 * lists it, a stopped consumer's too: its shards still hold those windows until the next owner
 * reports them. Shards past the shard map's count are ignored. With consumers down, the accepted
 * count keeps growing, so the caps still hold. Lazy: the first item starts the refresh loop.
 */
export class BufferHeldTotals {
  private totals = new Map<string, Held>();
  private started = false;
  /** Items accepted per environment, per refresh period starting at `from`, oldest first. */
  private periods: { from: number; counts: Map<string, number> }[] = [
    { from: Date.now(), counts: new Map() },
  ];

  constructor(private readonly store: BufferStore) {}

  /** Counts an item this process stored for `envId`. */
  accepted(envId: string, count = 1) {
    const { counts } = this.periods[this.periods.length - 1]!;
    counts.set(envId, (counts.get(envId) ?? 0) + count);
  }

  private acceptedFor(envId: string) {
    let total = 0;
    for (const { counts } of this.periods) total += counts.get(envId) ?? 0;
    return total;
  }

  /** The highest fraction of a cap any environment uses, reported items included (for metrics). */
  capRatio() {
    const caps = heldCaps();
    let ratio = 0;
    const envs = new Set([
      ...this.totals.keys(),
      ...this.periods.flatMap((p) => [...p.counts.keys()]),
    ]);
    for (const envId of envs) {
      const [windows, items] = this.totals.get(envId) ?? [0, 0, 0];
      const accepted = this.acceptedFor(envId);
      ratio = Math.max(ratio, (windows + accepted) / caps.windows, (items + accepted) / caps.items);
    }
    return ratio;
  }

  /** The cap `envId` has reached, if any. */
  over(envId: string): { cap: "windows" | "items"; limit: number } | undefined {
    if (!this.started) {
      this.started = true;
      void this.loop();
    }
    const [windows, items] = this.totals.get(envId) ?? [0, 0, 0];
    // Each item not yet in a report may have opened a window of its own.
    const accepted = this.acceptedFor(envId);
    const caps = heldCaps();
    if (windows + accepted >= caps.windows) return { cap: "windows", limit: caps.windows };
    if (items + accepted >= caps.items) return { cap: "items", limit: caps.items };
    return undefined;
  }

  private async loop() {
    for (;;) {
      try {
        await this.refresh();
      } catch (error) {
        logger.warn("Buffer held totals refresh failed", { error });
      }
      await new Promise((resolve) => setTimeout(resolve, REFRESH_MS).unref());
    }
  }

  private async refresh() {
    const now = Date.now();
    const { totals, readThrough } = await readHeldTotals(this.store, now);
    this.totals = totals;
    this.rotate(now, readThrough);
  }

  /**
   * Starts a new period and drops periods that ended before every consumer had read up to
   * `readThrough`: their items are in the reports (or already ran).
   */
  rotate(now: number, readThrough: number) {
    this.periods.push({ from: now, counts: new Map() });
    while (this.periods.length > 1 && this.periods[1]!.from < readThrough) {
      this.periods.shift();
    }
    if (this.periods.length > MAX_ACCEPTED_PERIODS) {
      const [first, second] = this.periods.splice(0, 2) as [
        (typeof this.periods)[number],
        (typeof this.periods)[number],
      ];
      for (const [envId, n] of first.counts) {
        second.counts.set(envId, (second.counts.get(envId) ?? 0) + n);
      }
      this.periods.unshift({ from: first.from, counts: second.counts });
    }
  }
}

/**
 * Each shard's part of the newest consumer report that lists it, among every consumer's heartbeat
 * object (stopped consumers' too, until the sweeper deletes them), for the shards in the map: one
 * listing, one small read per consumer and the shard map.
 */
async function readShardReports(store: BufferStore, now = Date.now()) {
  const [members, epochs] = await Promise.all([
    store.client.listObjects(store.key(bufferPaths.consumerPrefix)),
    readShardEpochs(store),
  ]);
  const shardCount = epochs ? new ShardMap(epochs, now).count : 0;
  const read = await Promise.all(
    members.map((m) =>
      store.client
        .getObjectIfExists(m.key)
        .then((body) => (body ? (JSON.parse(body) as ConsumerReport) : undefined))
    )
  );
  const byShard = new Map<number, ShardReport>();
  for (const report of read) {
    if (!report) continue;
    for (const s of report.shards) {
      if (s >= shardCount || report.at <= (byShard.get(s)?.at ?? -1)) continue;
      byShard.set(s, { at: report.at, lagMs: report.lagMs ?? 0, held: report.held?.[s] ?? {} });
    }
  }
  return byShard;
}

/**
 * What the shards hold per environment. `readThrough` is the time every shard's reporting
 * consumer had read the WAL up to, by its report's time less its lag (0 with none): a newer
 * heartbeat alone doesn't mean the items were read.
 */
function sumShards(byShard: Map<number, ShardReport>) {
  const totals = new Map<string, Held>();
  let readThrough = Number.POSITIVE_INFINITY;
  for (const report of byShard.values()) {
    readThrough = Math.min(readThrough, report.at - report.lagMs);
    for (const [envId, [windows, items, oldestAt]] of Object.entries(report.held)) {
      const total = totals.get(envId) ?? [0, 0, oldestAt];
      totals.set(envId, [total[0] + windows, total[1] + items, Math.min(total[2], oldestAt)]);
    }
  }
  if (readThrough === Number.POSITIVE_INFINITY) readThrough = 0;
  return { totals, readThrough };
}

async function readHeldTotals(store: BufferStore, now = Date.now()) {
  return sumShards(await readShardReports(store, now));
}
