/**
 * The repair reader of the active run store's entries. Every create lists its run in the
 * partition's unsettled stream in the same script as the record, and settles that stream entry once
 * the run's entries are written. An entry the create did not settle (an entry write failed, or the
 * process stopped between the record and the entries) is read here once it has been pending for
 * `minIdleMs`: the reader reads the run's record on the primary, writes the entries from it and
 * settles the stream entry. An entry is never repaired the tick it is delivered, so the reader does
 * not write or settle a run whose create may still be writing its entries.
 *
 * A copy in shape of the snapshot store's recovery sweep (`PendingIndex`,
 * `PendingRecoveryWorker.processPartition` and `RecoverySweeper`): one fleet-wide lease, a consumer
 * group per partition stream made once by the holder, `XREADGROUP` and then `XAUTOCLAIM` with a
 * per-partition cursor, and every outcome but a retry settled. Its caller drives `tick()` on an
 * interval and calls `stop()` on shutdown. It reads no flag and starts nothing on its own.
 */
import type { RedisClient } from "@internal/redis";
import { Logger } from "@trigger.dev/core/logger";
import { PENDING_PARTITION_COUNT } from "../snapshotKeys.js";
import { ACTIVE_RUN_REPAIR_GROUP, settleUnsettledRun, writeRunEntries } from "./entries.js";
import {
  activeRunRecordKey,
  activeRunRepairLeaseKey,
  activeRunUnsettledStreamKey,
} from "./keys.js";
import { decodeActiveRunRecord } from "./record.js";

// Only the lease holder reads, and delivery is per group, so one name serves every replica.
const CONSUMER = "repair";
const COUNT = 64;

const ACQUIRE_OR_RENEW_LEASE_LUA = `local cur = redis.call('GET', KEYS[1])
if cur == false then redis.call('SET', KEYS[1], ARGV[1], 'PX', tonumber(ARGV[2])); return 1
elseif cur == ARGV[1] then redis.call('PEXPIRE', KEYS[1], ARGV[2]); return 1
else return 0 end`;

const RELEASE_LEASE_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;

// XGROUP declares no key to the cluster client, which then sends it to a sampled primary. As a
// script with the stream as its key it goes to the primary that serves the stream.
const CREATE_REPAIR_GROUP_LUA = `return redis.call('XGROUP', 'CREATE', KEYS[1], ARGV[1], '0', 'MKSTREAM')`;

type StreamEntry = { id: string; fields: Record<string, string> };

export type ActiveRunRepairOutcome = { kind: "repaired" | "notHeld" | "retry"; runId: string };

export type ActiveRunRepairSweeperOptions = {
  client: RedisClient;
  /** This process's name on the lease. */
  owner: string;
  leaseTtlMs: number;
  logger?: Logger;
  /**
   * How long a delivered entry stays pending before a tick reclaims and repairs it. Only reclaimed
   * entries are repaired, so this is also how long a create has to settle its own entry.
   */
  minIdleMs?: number;
};

function toEntry(id: string, flat: string[] | null): StreamEntry {
  const fields: Record<string, string> = {};
  const pairs = flat ?? [];
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    fields[pairs[i]] = pairs[i + 1];
  }
  return { id, fields };
}

export class ActiveRunRepairSweeper {
  readonly #client: RedisClient;
  readonly #owner: string;
  readonly #leaseTtlMs: number;
  readonly #logger: Logger;
  readonly #minIdleMs: number;
  // One in-memory XAUTOCLAIM cursor per partition, so a long pending list is swept in windows.
  readonly #cursors = new Map<number, string>();
  // The partitions whose consumer group this sweeper has made (or found made).
  readonly #groupsEnsured = new Set<number>();
  // The tick in flight, which stop() waits for before it releases the lease.
  #current: Promise<{ skipped: boolean; outcomes: ActiveRunRepairOutcome[] }> | undefined;
  #stopped = false;

  constructor(options: ActiveRunRepairSweeperOptions) {
    this.#client = options.client;
    this.#owner = options.owner;
    this.#leaseTtlMs = options.leaseTtlMs;
    this.#logger = options.logger ?? new Logger("ActiveRunRepairSweeper", "debug");
    this.#minIdleMs = options.minIdleMs ?? 60_000;
  }

  /**
   * Stops ticking, waits for the partition in flight to finish, and releases the lease, so no
   * successor takes the lease while this reader still writes. Settles once the release has, and
   * never rejects.
   */
  stop(): Promise<void> {
    this.#stopped = true;
    const current = this.#current ?? Promise.resolve();
    return current
      .catch(() => {})
      .then(() => this.#releaseLease())
      .catch(() => {});
  }

  tick(): Promise<{ skipped: boolean; outcomes: ActiveRunRepairOutcome[] }> {
    if (this.#current || this.#stopped) return Promise.resolve({ skipped: true, outcomes: [] });
    const current = this.#sweep().finally(() => {
      this.#current = undefined;
    });
    this.#current = current;
    return current;
  }

  async #sweep(): Promise<{ skipped: boolean; outcomes: ActiveRunRepairOutcome[] }> {
    const outcomes: ActiveRunRepairOutcome[] = [];
    const renewIntervalMs = this.#leaseTtlMs / 4;
    let lastRenewedAt = 0;
    // Take the lease when asked to, or renew it once a quarter of its lifetime has passed since the
    // last renewal; false when another holds it.
    const holdLease = async (take: boolean): Promise<boolean> => {
      if (!take && Date.now() - lastRenewedAt <= renewIntervalMs) return true;
      const renewStartedAt = Date.now();
      if (!(await this.#acquireOrRenewLease())) return false;
      lastRenewedAt = renewStartedAt;
      return true;
    };
    for (let partition = 0; partition < PENDING_PARTITION_COUNT && !this.#stopped; partition++) {
      // Take the lease at the first partition, and check it before every partition, so a
      // partition only starts while the lease is held.
      if (!(await holdLease(partition === 0))) {
        return { skipped: partition === 0, outcomes };
      }
      if (!this.#groupsEnsured.has(partition)) {
        // Inside the partition's own handler: a shard that refuses the group creation stops only
        // its own partitions, and the next tick tries them again.
        try {
          await this.#ensureGroup(partition);
          this.#groupsEnsured.add(partition);
        } catch (error) {
          this.#partitionNotRead(partition, error);
          continue;
        }
        // Making the group can outlast the lease: check it again before reading.
        if (!(await holdLease(false))) return { skipped: partition === 0, outcomes };
      }
      try {
        outcomes.push(...(await this.#processPartition(partition)));
      } catch (error) {
        this.#partitionNotRead(partition, error);
      }
    }
    return { skipped: false, outcomes };
  }

  #partitionNotRead(partition: number, error: unknown): void {
    this.#logger.warn("ActiveRunRepairSweeper could not read a partition", {
      partition,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  async #processPartition(partition: number): Promise<ActiveRunRepairOutcome[]> {
    // Delivered now, repaired only once idle past minIdleMs: a create still writing its entries
    // settles its own entry first.
    await this.#readGroup(partition);
    const reclaimed = await this.#autoclaim(partition, this.#cursors.get(partition) ?? "0");
    this.#cursors.set(partition, reclaimed.cursor);
    const outcomes: ActiveRunRepairOutcome[] = [];
    for (const entry of reclaimed.entries) {
      const outcome = await this.#repair(entry);
      // A retry stays pending, so it is delivered again.
      if (outcome.kind !== "retry") {
        await settleUnsettledRun(
          { client: this.#client },
          partition,
          entry.id,
          entry.fields.runId ?? ""
        );
      }
      outcomes.push(outcome);
    }
    return outcomes;
  }

  async #repair(entry: StreamEntry): Promise<ActiveRunRepairOutcome> {
    const runId = entry.fields.runId ?? "";
    if (!runId) return { kind: "notHeld", runId };
    try {
      const hash = await this.#client.hgetall(activeRunRecordKey(runId));
      // Never held, or no longer held here: nothing to list.
      if (Object.keys(hash).length === 0) return { kind: "notHeld", runId };
      await writeRunEntries({ client: this.#client }, decodeActiveRunRecord(hash));
      return { kind: "repaired", runId };
    } catch (error) {
      this.#logger.warn("ActiveRunRepairSweeper left a run for the next tick", {
        runId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { kind: "retry", runId };
    }
  }

  // The group starts at `0`, so a reader that starts after runs were listed reads them all.
  async #ensureGroup(partition: number): Promise<void> {
    try {
      await this.#client.eval(
        CREATE_REPAIR_GROUP_LUA,
        1,
        activeRunUnsettledStreamKey(partition),
        ACTIVE_RUN_REPAIR_GROUP
      );
    } catch (error) {
      if (error instanceof Error && error.message.includes("BUSYGROUP")) return;
      throw error;
    }
  }

  async #readGroup(partition: number): Promise<StreamEntry[]> {
    const key = activeRunUnsettledStreamKey(partition);
    const reply = (await this.#client.xreadgroup(
      "GROUP",
      ACTIVE_RUN_REPAIR_GROUP,
      CONSUMER,
      "COUNT",
      COUNT,
      "STREAMS",
      key,
      ">"
    )) as Array<[string, Array<[string, string[]]>]> | null;
    if (!reply) return [];
    const stream = reply.find(([name]) => name === key);
    return (stream?.[1] ?? []).map(([id, flat]) => toEntry(id, flat));
  }

  async #autoclaim(
    partition: number,
    cursor: string
  ): Promise<{ cursor: string; entries: StreamEntry[] }> {
    const reply = (await this.#client.xautoclaim(
      activeRunUnsettledStreamKey(partition),
      ACTIVE_RUN_REPAIR_GROUP,
      CONSUMER,
      this.#minIdleMs,
      cursor,
      "COUNT",
      COUNT
    )) as unknown[];
    const nextCursor = typeof reply[0] === "string" ? reply[0] : "0";
    const rows = (reply[1] ?? []) as Array<[string, string[]]>;
    return { cursor: nextCursor, entries: rows.map(([id, flat]) => toEntry(id, flat)) };
  }

  // One script, so no process can renew another's lease.
  async #acquireOrRenewLease(): Promise<boolean> {
    const result = (await this.#client.eval(
      ACQUIRE_OR_RENEW_LEASE_LUA,
      1,
      activeRunRepairLeaseKey(),
      this.#owner,
      String(this.#leaseTtlMs)
    )) as number;
    return result === 1;
  }

  // Compare-owner, so a former owner cannot delete a successor's lease.
  async #releaseLease(): Promise<void> {
    await this.#client.eval(RELEASE_LEASE_LUA, 1, activeRunRepairLeaseKey(), this.#owner);
  }
}
