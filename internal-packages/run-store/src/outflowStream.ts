import type { RedisClient } from "@internal/redis";
import { Logger } from "@trigger.dev/core/logger";
import {
  OUTFLOW_CONSUMER_GROUP,
  OUTFLOW_MARK_LUA,
  outflowMarkKey,
  outflowStreamKey,
} from "./outflowMark.js";
import { runToPartition } from "./snapshotKeys.js";

/** One claimed entry of a partition's outflow stream: the run it lists and that run's organisation. */
export type OutflowEntry = {
  entryId: string;
  partition: number;
  runId: string;
  organizationId: string;
};

/** An entry that broke the mark's contract. It was settled when claimed. */
export type OutflowMalformedEntry = { entryId: string; partition: number; streamKey: string };

export type OutflowClaim = { entries: OutflowEntry[]; malformed: OutflowMalformedEntry[] };

const CLEAR_AND_SETTLE = `${OUTFLOW_MARK_LUA}
outflowClearMark(KEYS[1], KEYS[2], ARGV[1])
return 1`;

const REMOVE_CONSUMER_IF_EMPTY = `if #redis.call('XPENDING', KEYS[1], ARGV[1], '-', '+', 1, ARGV[2]) > 0 then return 0 end
redis.call('XGROUP', 'DELCONSUMER', KEYS[1], ARGV[1], ARGV[2])
return 1`;

/**
 * The outflow's side of the partitions' outflow streams: it creates the consumer group, claims entries
 * and settles them. The active run record adds the entries (`outflowMark.ts`). Every command and
 * script touches one partition's slot; nothing scans or lists keys.
 */
export class OutflowStream {
  readonly #redis: RedisClient;
  readonly #logger: Logger;

  constructor(redis: RedisClient, options: { logger?: Logger } = {}) {
    this.#redis = redis;
    this.#logger = options.logger ?? new Logger("OutflowStream", "debug");
  }

  /** Idempotent. At `0`, so entries listed before the outflow first ran are delivered. */
  async ensureGroup(partition: number): Promise<void> {
    try {
      await this.#redis.xgroup(
        "CREATE",
        outflowStreamKey(partition),
        OUTFLOW_CONSUMER_GROUP,
        "0",
        "MKSTREAM"
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes("BUSYGROUP")) return;
      throw error;
    }
  }

  /**
   * Up to `count` entries never delivered before, in one `XREADGROUP`; they stay pending to `consumer`
   * until settled. Rejects when the group is missing.
   *
   * An entry with no `runId`, no `organizationId` (empty counts as absent) or a `runId` of another
   * partition breaks the mark's contract and names no run the outflow can move. It is settled at once,
   * logged and returned in `malformed`, never in `entries`. With a `runId` of this partition it may be
   * the entry the run's mark names, so it goes through {@link clearAndSettle}, which removes the mark
   * and lets the run's next change list it again. Otherwise it is settled in its own stream only:
   * `outflowSetMark` did not write it, and the mark key of another partition is in another slot.
   */
  async claim(partition: number, consumer: string, count: number): Promise<OutflowClaim> {
    const streamKey = outflowStreamKey(partition);
    const reply = (await this.#redis.xreadgroup(
      "GROUP",
      OUTFLOW_CONSUMER_GROUP,
      consumer,
      "COUNT",
      count,
      "STREAMS",
      streamKey,
      ">"
    )) as Array<[string, Array<[string, string[] | null]>]> | null;
    return this.#settleMalformed(partition, reply?.find(([key]) => key === streamKey)?.[1] ?? []);
  }

  /**
   * Up to `count` entries pending to any consumer for longer than `minIdleMs`, from `cursor` on, in one
   * `XAUTOCLAIM`; they are then pending to `consumer`. Pass the returned cursor to the next call; `0-0`
   * means the pending list was walked to its end. Malformed entries are settled as {@link claim}
   * settles them. Rejects when the group is missing.
   */
  async reclaim(
    partition: number,
    consumer: string,
    minIdleMs: number,
    cursor: string,
    count: number
  ): Promise<{ cursor: string } & OutflowClaim> {
    const reply = (await this.#redis.xautoclaim(
      outflowStreamKey(partition),
      OUTFLOW_CONSUMER_GROUP,
      consumer,
      minIdleMs,
      cursor,
      "COUNT",
      count
    )) as unknown[];
    const nextCursor = typeof reply[0] === "string" ? reply[0] : "0-0";
    const rows = (reply[1] ?? []) as Array<[string, string[] | null]>;
    return { cursor: nextCursor, ...(await this.#settleMalformed(partition, rows)) };
  }

  /**
   * Removes `consumer` from the group only when it holds no pending entry, checked and removed in one
   * script, so no entry can be handed to it in between. `true` when it ran the removal (also for a
   * consumer that did not exist), `false` when the consumer holds an entry; then nothing changes.
   */
  async removeConsumerIfEmpty(partition: number, consumer: string): Promise<boolean> {
    const removed = await this.#redis.eval(
      REMOVE_CONSUMER_IF_EMPTY,
      1,
      outflowStreamKey(partition),
      OUTFLOW_CONSUMER_GROUP,
      consumer
    );
    return removed === 1;
  }

  /**
   * Removes every consumer of the partition that holds no pending entry and has been idle longer than
   * `minIdleMs`, each through {@link removeConsumerIfEmpty}; the consumer list only picks candidates.
   * A live consumer removed this way is made again by its next read. Answers how many were removed.
   */
  async removeIdleEmptyConsumers(partition: number, minIdleMs: number): Promise<number> {
    const consumers = (await this.#redis.xinfo(
      "CONSUMERS",
      outflowStreamKey(partition),
      OUTFLOW_CONSUMER_GROUP
    )) as Array<Array<string | number>>;
    let removed = 0;
    for (const flat of consumers) {
      const info = new Map<string, string | number>();
      for (let i = 0; i + 1 < flat.length; i += 2) info.set(String(flat[i]), flat[i + 1]);
      if (Number(info.get("pending")) !== 0 || Number(info.get("idle")) <= minIdleMs) continue;
      if (await this.removeConsumerIfEmpty(partition, String(info.get("name")))) removed++;
    }
    return removed;
  }

  /** The entry count (pending entries included) and the oldest entry's time. Never a full scan. */
  async summary(partition: number): Promise<{ count: number; oldestMs?: number }> {
    const key = outflowStreamKey(partition);
    const [len, first] = await Promise.all([
      this.#redis.xlen(key),
      this.#redis.xrange(key, "-", "+", "COUNT", 1) as Promise<Array<[string, string[]]>>,
    ]);
    const oldestId = first[0]?.[0];
    const oldestMs = oldestId ? Number(oldestId.split("-")[0]) : undefined;
    return { count: len as number, oldestMs };
  }

  /** The rows of one read as entries; malformed rows are settled and logged as {@link claim} says. */
  async #settleMalformed(
    partition: number,
    rows: Array<[string, string[] | null]>
  ): Promise<OutflowClaim> {
    const streamKey = outflowStreamKey(partition);
    const claim: OutflowClaim = { entries: [], malformed: [] };
    for (const [entryId, flat] of rows) {
      const fields = new Map<string, string>();
      const pairs = flat ?? [];
      for (let i = 0; i + 1 < pairs.length; i += 2) fields.set(pairs[i], pairs[i + 1]);
      const runId = fields.get("runId");
      const organizationId = fields.get("organizationId");
      const ownRunId = runId && runToPartition(runId) === partition ? runId : undefined;
      if (ownRunId && organizationId) {
        claim.entries.push({ entryId, partition, runId: ownRunId, organizationId });
        continue;
      }

      if (ownRunId) {
        await this.clearAndSettle({ entryId, partition, runId: ownRunId, organizationId: "" });
      } else {
        await this.#redis.eval(
          "redis.call('XACK', KEYS[1], ARGV[1], ARGV[2]); redis.call('XDEL', KEYS[1], ARGV[2]); return 1",
          1,
          streamKey,
          OUTFLOW_CONSUMER_GROUP,
          entryId
        );
      }
      this.#logger.warn("Settled a malformed outflow stream entry", { streamKey, entryId });
      claim.malformed.push({ entryId, partition, streamKey });
    }
    return claim;
  }

  /**
   * For a run the active run record answers "not held": removes its mark and settles the entry, and
   * the entry the mark names, in one script in the run's slot, whichever consumer holds it. Safe to
   * repeat.
   */
  async clearAndSettle(entry: OutflowEntry): Promise<void> {
    await this.#redis.eval(
      CLEAR_AND_SETTLE,
      2,
      outflowMarkKey(entry.runId),
      outflowStreamKey(entry.partition),
      entry.entryId
    );
  }
}
