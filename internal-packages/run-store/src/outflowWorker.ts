import type { RedisClient } from "@internal/redis";
import { Logger } from "@trigger.dev/core/logger";
import { OutflowArchiveWriter, type ArchiveSetUpsert } from "./outflowArchive.js";
import {
  runOutflowPass,
  type ActiveRunOutflowStore,
  type OutflowPassAnswer,
  type OutflowPassDeps,
  type OutflowRunWaitpointRead,
  type OutflowSet,
} from "./outflowPass.js";
import { OutflowStream, type OutflowEntry } from "./outflowStream.js";
import { PENDING_PARTITION_COUNT } from "./snapshotKeys.js";

export type OutflowWorkerOptions = {
  /** The runs MemoryDB client. */
  redis: RedisClient;
  records: ActiveRunOutflowStore;
  readRunWaitpoint: OutflowRunWaitpointRead;
  /** Whether the outflow may move an organisation's runs. Never rejects. */
  decide: (organizationId: string) => Promise<boolean>;
  archive: { connectionString: string; writeTimeoutMs: number; upsert: ArchiveSetUpsert };
  /** This process's consumer name in every partition's group; a new worker takes a new name. */
  consumer: string;
  setSize: number;
  flushIntervalMs: number;
  concurrency: number;
  reclaimIdleMs: number;
  partitionCount?: number;
  onStep?: OutflowPassDeps["onStep"];
  logger?: Logger;
};

// A copy entry waiting for a set.
type Waiting = { entry: OutflowEntry; since: number };
// An overlap-only entry a pass handed back, with the sequence it carries.
type Retry = { entry: OutflowEntry; changeSequence: bigint; since: number };

const heldKey = (entry: OutflowEntry) => `${entry.partition}:${entry.entryId}`;

/**
 * The loop one outflow process runs. It has its own consumer in every partition's group and no fleet
 * lease, so several processes drain the streams at once. Each round, per partition, it claims new
 * entries and reclaims entries idle past `reclaimIdleMs`, taking turns at which goes first so that
 * neither starves the other, keeps the runs whose organisation `decide` allows, and sends them
 * through {@link runOutflowPass} in sets of at most `setSize`, each sent when full or once its oldest
 * entry has waited `flushIntervalMs`, with at most `concurrency` passes at once. The copy entries it
 * holds (waiting, or in a pass) never exceed `concurrency × setSize`. An overlap-only entry a pass
 * hands back to be copied again, because its run changed, that finds no copy place free stays held
 * as an overlap-only entry, in the place it has just freed, until a copy place frees.
 *
 * An overlap-only entry a pass hands back (its overlap answered pending) is held apart: it takes no
 * room from claims and is sent again in an overlap-only set once it has waited `flushIntervalMs`.
 * At most `concurrency × setSize` are held this way; past that, an entry stays pending and comes back
 * by reclaim. So the worker holds at most `2 × concurrency × setSize` entries. When a copy set and
 * such a set are both due, they take turns at the pass slots.
 *
 * An entry whose organisation `decide` refuses stays pending, takes no room and comes back by
 * reclaim. Entries of a failed pass, of a round that threw and of a stopped worker also stay pending
 * and come back by reclaim. A consumer is removed only when it holds no pending entry: this worker's
 * own at {@link stop}, and any consumer idle past `reclaimIdleMs` in the maintenance step.
 *
 * Constructing it issues no command, opens no connection and starts no timer; nothing runs until
 * {@link start}.
 */
export class OutflowWorker {
  readonly #options: OutflowWorkerOptions;
  readonly #partitionCount: number;
  readonly #logger: Logger;
  readonly #stream: OutflowStream;
  readonly #writer: OutflowArchiveWriter;
  readonly #cursors = new Map<number, string>();
  readonly #reclaimFirst = new Set<number>();
  readonly #held = new Set<string>();
  readonly #inFlight = new Set<Promise<void>>();
  #waiting: Waiting[] = [];
  #retrying: Retry[] = [];
  // Overlap-only entries handed back to be copied again, waiting for a copy place.
  #converted: Waiting[] = [];
  // Overlap-only entries held: retrying, converted, or in a pass in flight.
  #retryHeld = 0;
  // Copy places the partition visit in progress may still fill.
  #claiming = 0;
  #copyFirst = false;
  #state: "new" | "running" | "stopped" = "new";
  #loop?: Promise<void>;
  #stopped?: Promise<void>;
  #groupsEnsured = false;
  #lastMaintenance = 0;
  #nextPartition = 0;
  #idle = false;
  #wake?: () => void;

  constructor(options: OutflowWorkerOptions) {
    this.#options = options;
    this.#partitionCount = options.partitionCount ?? PENDING_PARTITION_COUNT;
    this.#logger = options.logger ?? new Logger("OutflowWorker", "debug");
    this.#stream = new OutflowStream(options.redis, { logger: this.#logger });
    this.#writer = new OutflowArchiveWriter({
      connectionString: options.archive.connectionString,
      poolSize: options.concurrency,
      writeTimeoutMs: options.archive.writeTimeoutMs,
      reclaimIdleMs: options.reclaimIdleMs,
      upsert: options.archive.upsert,
      logger: this.#logger,
    });
  }

  /** Starts the loop and returns. A stopped worker is not started again: make a new one. */
  start(): void {
    if (this.#state === "stopped") throw new Error("OutflowWorker is stopped");
    if (this.#state === "running") return;
    this.#state = "running";
    this.#lastMaintenance = performance.now();
    this.#loop = this.#run();
  }

  /**
   * Stops claiming, waits for the loop and the passes in flight up to `timeoutMs`, then abandons what
   * is left (its entries stay pending and are reclaimed), removes this worker's consumer where it
   * holds no entry, within what is left of the same deadline, and closes the archive writer. Never rejects; a second call returns the first's
   * promise.
   */
  stop({ timeoutMs }: { timeoutMs: number }): Promise<void> {
    this.#stopped ??= this.#stop(timeoutMs);
    return this.#stopped;
  }

  async #stop(timeoutMs: number): Promise<void> {
    const started = this.#state === "running";
    this.#state = "stopped";
    this.#wake?.();
    if (started) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<"deadline">((resolve) => {
        timer = setTimeout(() => resolve("deadline"), timeoutMs);
      });
      try {
        const settled = (async () => {
          await this.#loop;
          await Promise.all(this.#inFlight);
        })();
        if ((await Promise.race([settled, deadline])) === "deadline") {
          this.#logger.warn("OutflowWorker.stop: deadline passed; abandoning passes in flight", {
            timeoutMs,
            passesInFlight: this.#inFlight.size,
          });
        }
        this.#waiting = [];
        this.#retrying = [];
        this.#converted = [];
        // The removals get only what is left of the same deadline.
        const removals = await Promise.race([
          Promise.allSettled(
            Array.from({ length: this.#partitionCount }, (_, partition) =>
              this.#stream.removeConsumerIfEmpty(partition, this.#options.consumer)
            )
          ),
          deadline,
        ]);
        if (removals === "deadline") {
          this.#logger.warn("OutflowWorker.stop: deadline passed before the consumer removals", {
            consumer: this.#options.consumer,
            timeoutMs,
          });
        } else {
          for (const removal of removals) {
            if (removal.status === "rejected") {
              this.#logger.warn("OutflowWorker.stop: consumer removal failed", {
                consumer: this.#options.consumer,
                error: removal.reason,
              });
            }
          }
        }
      } finally {
        clearTimeout(timer);
      }
    }
    // A write in flight ends within the write timeout; the pool ends after it.
    const closed = this.#writer.close().catch((error) => {
      this.#logger.error("OutflowWorker.stop: closing the archive writer failed", { error });
    });
    if (this.#inFlight.size === 0) await closed;
  }

  async #run(): Promise<void> {
    while (this.#state === "running") {
      try {
        const busy = await this.#round();
        if (!busy) await this.#wait(this.#idleWaitMs(), true);
      } catch (error) {
        this.#logger.error("OutflowWorker round failed", { error });
        this.#groupsEnsured = false;
        this.#claiming = 0;
        await this.#wait(this.#options.flushIntervalMs, false);
      }
    }
  }

  // One round; answers whether the next round starts at once.
  async #round(): Promise<boolean> {
    const { consumer, reclaimIdleMs } = this.#options;
    const partitions = Array.from({ length: this.#partitionCount }, (_, partition) => partition);
    if (!this.#groupsEnsured) {
      await Promise.all(partitions.map((partition) => this.#stream.ensureGroup(partition)));
      this.#groupsEnsured = true;
    }
    if (performance.now() - this.#lastMaintenance >= reclaimIdleMs) {
      await Promise.all(
        partitions.map((partition) =>
          this.#stream.removeIdleEmptyConsumers(partition, reclaimIdleMs)
        )
      );
      this.#lastMaintenance = performance.now();
    }

    const roomAtStart = this.#room();
    let kept = 0;
    const first = this.#nextPartition;
    for (let visited = 0; visited < this.#partitionCount; visited++) {
      if (this.#state !== "running" || this.#room() <= 0) break;
      const partition = (first + visited) % this.#partitionCount;
      this.#nextPartition = (partition + 1) % this.#partitionCount;

      const room = this.#room();
      this.#claiming = room;
      const entries: OutflowEntry[] = [];
      // A stop during the visit's first call stops its second.
      const claim = async () => {
        if (this.#state !== "running" || entries.length >= room) return;
        entries.push(
          ...(await this.#stream.claim(partition, consumer, room - entries.length)).entries
        );
      };
      const reclaim = async () => {
        if (this.#state !== "running" || entries.length >= room) return;
        const reclaimed = await this.#stream.reclaim(
          partition,
          consumer,
          reclaimIdleMs,
          this.#cursors.get(partition) ?? "0-0",
          room - entries.length
        );
        this.#cursors.set(partition, reclaimed.cursor);
        // XAUTOCLAIM also hands back entries this worker already holds; they stay held once.
        entries.push(...reclaimed.entries.filter((entry) => !this.#held.has(heldKey(entry))));
      };
      // Turns per partition visit, so new entries that fill the room never shut reclaim out.
      if (this.#reclaimFirst.delete(partition)) {
        await reclaim();
        await claim();
      } else {
        this.#reclaimFirst.add(partition);
        await claim();
        await reclaim();
      }
      // From here the visit can take only what it holds.
      this.#claiming = entries.length;
      const allowed = await Promise.all(
        entries.map((entry) => this.#options.decide(entry.organizationId))
      );
      const keep = entries.filter((_, index) => allowed[index]);
      this.#claiming = keep.length;
      if (keep.length > 0) {
        await this.#options.onStep?.(
          "claimed",
          keep.map((entry) => entry.runId)
        );
        const since = performance.now();
        for (const entry of keep) {
          this.#held.add(heldKey(entry));
          this.#waiting.push({ entry, since });
        }
        kept += keep.length;
      }
      this.#claiming = 0;
      this.#sendDue();
    }
    this.#sendDue();
    return roomAtStart > 0 && kept > 0;
  }

  #room(): number {
    return Math.min(this.#options.setSize - this.#waiting.length, this.#copyRoom());
  }

  #copyRoom(): number {
    const { setSize, concurrency } = this.#options;
    return concurrency * setSize - (this.#held.size - this.#retryHeld) - this.#claiming;
  }

  // Converted entries take free copy places, oldest first, ahead of the next claim.
  #admitConverted(): void {
    const admitted = this.#converted.splice(0, Math.max(0, this.#copyRoom()));
    this.#retryHeld -= admitted.length;
    this.#waiting.unshift(...admitted);
  }

  // How many retries at the front have waited a flush interval, up to a set.
  #retriesDue(): number {
    const ready = performance.now() - this.#options.flushIntervalMs;
    const notReady = this.#retrying.findIndex((retry) => retry.since > ready);
    return Math.min(this.#options.setSize, notReady === -1 ? this.#retrying.length : notReady);
  }

  #oldestWait(): number {
    return Math.min(...this.#waiting.map((waiting) => waiting.since));
  }

  #due(): boolean {
    const { setSize, flushIntervalMs } = this.#options;
    if (this.#waiting.length >= setSize) return true;
    return this.#waiting.length > 0 && performance.now() - this.#oldestWait() >= flushIntervalMs;
  }

  // Until the next flush interval ends, or sooner when the waiting entries or a retry become due.
  // What is due already waits for a pass to finish, which ends the wait.
  #idleWaitMs(): number {
    const { flushIntervalMs } = this.#options;
    const now = performance.now();
    const waits = [
      this.#waiting.length > 0 && !this.#due() ? this.#oldestWait() : undefined,
      this.#retrying[0]?.since,
    ]
      .filter((since) => since !== undefined)
      .map((since) => since + flushIntervalMs - now)
      .filter((ms) => ms > 0);
    return Math.max(1, Math.min(flushIntervalMs, ...waits));
  }

  // When both are due, copy sets and retry sets take turns, so neither shuts the other out.
  #sendDue(): void {
    this.#admitConverted();
    while (this.#state === "running" && this.#inFlight.size < this.#options.concurrency) {
      const set: OutflowSet = { copy: [], overlapOnly: [] };
      const retries = this.#retriesDue();
      if (this.#due() && (retries === 0 || this.#copyFirst)) {
        set.copy = this.#waiting.splice(0, this.#options.setSize).map(({ entry }) => entry);
        this.#copyFirst = false;
      } else if (retries > 0) {
        set.overlapOnly = this.#retrying
          .splice(0, retries)
          .map(({ entry, changeSequence }) => ({ entry, changeSequence }));
        this.#copyFirst = true;
      } else {
        return;
      }
      const pass = this.#pass(set).finally(() => this.#inFlight.delete(pass));
      this.#inFlight.add(pass);
    }
  }

  async #pass(set: OutflowSet): Promise<void> {
    let answer: OutflowPassAnswer;
    try {
      answer = await runOutflowPass(
        {
          stream: this.#stream,
          records: this.#options.records,
          writer: this.#writer,
          readRunWaitpoint: this.#options.readRunWaitpoint,
          logger: this.#logger,
          onStep: this.#options.onStep,
        },
        set
      );
    } catch (error) {
      this.#logger.error("OutflowWorker pass rejected; its entries stay listed", { error });
      answer = { kind: "failed", error, set };
    }
    for (const entry of set.copy) this.#held.delete(heldKey(entry));
    for (const { entry } of set.overlapOnly) this.#held.delete(heldKey(entry));
    this.#retryHeld -= set.overlapOnly.length;
    // A failed pass's entries stay pending and come back by reclaim.
    if (answer.kind === "done" && this.#state === "running") {
      const since = performance.now();
      // A copy entry refills the place it just freed. An overlap-only entry stays counted as one, in
      // the place it just freed, until a copy place is free.
      const fromCopy = new Set(set.copy.map(heldKey));
      const back: Waiting[] = [];
      for (const entry of answer.next.copy) {
        const refill = fromCopy.has(heldKey(entry)) && this.#copyRoom() > 0;
        this.#held.add(heldKey(entry));
        if (refill) {
          back.push({ entry, since });
        } else {
          this.#retryHeld++;
          this.#converted.push({ entry, since });
        }
      }
      this.#waiting.unshift(...back);
      this.#admitConverted();
      const { setSize, concurrency } = this.#options;
      for (const { entry, changeSequence } of answer.next.overlapOnly) {
        // Past the cap the entry stays pending and comes back by reclaim.
        if (this.#retryHeld >= concurrency * setSize) break;
        this.#held.add(heldKey(entry));
        this.#retryHeld++;
        this.#retrying.push({ entry, changeSequence, since });
      }
    }
    if (this.#idle) this.#wake?.();
  }

  // Ends early on stop, and, in an idle wait, when a pass finishes.
  #wait(ms: number, idle: boolean): Promise<void> {
    if (this.#state !== "running") return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#idle = false;
        this.#wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#idle = idle;
      this.#wake = done;
    });
  }
}
