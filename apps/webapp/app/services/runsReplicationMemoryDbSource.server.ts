import { composeTaskRunVersion } from "@internal/clickhouse";
import { PENDING_PARTITION_COUNT, type PendingChange } from "@internal/run-store";
import type { Logger } from "@trigger.dev/core/logger";
import type { TaskRun } from "@trigger.dev/database";
import type {
  RunsReplicationMemoryDbSource,
  RunsReplicationServiceEvents,
  TaskRunInsert,
} from "./runsReplicationService.server";

type Settlement = RunsReplicationServiceEvents["flushSettled"][0];

/**
 * Reads a MemoryDB source's pending changes for the runs replication service. Each tick, under the
 * one fleet-wide lease, it reads every partition's pending-change index from its kept offset, reads
 * each run named there once, and presents it as today's run row. After the flush settles it clears
 * the pending change only if its rows landed (`FlushedRunOutcome`'s rules); a change that did not
 * land stays pending and is read again. A run is not presented again while its last presentation is
 * in a flush.
 */
export class MemoryDbSourceReader {
  readonly #offsets: number[] = new Array<number>(PENDING_PARTITION_COUNT).fill(0);
  readonly #inFlight = new Map<string, { item: TaskRunInsert; changeSequence: bigint }>();
  /** Where the next tick's walk starts: the partition a tick stopped at for the in-flight cap. */
  #nextPartition = 0;
  #timer: NodeJS.Timeout | undefined;
  #sampleTimer: NodeJS.Timeout | undefined;
  #stopped = true;
  #currentTick: Promise<void> | undefined;
  /** When the last confirmed lease ends: a renewal that throws does not extend it. */
  #leaseUntil = 0;
  #sampling = false;

  constructor(
    private readonly opts: {
      source: RunsReplicationMemoryDbSource;
      leaseOwner: string;
      pollIntervalMs: number;
      readLimit: number;
      /** No partition is read while this many runs are in flight, and no read takes more. */
      maxInFlight: number;
      leaseTtlMs: number;
      present: (item: TaskRunInsert, committedAtMs: number) => void;
      onError: (error: unknown) => void;
      logger: Logger;
      /**
       * Samples the backlog every `intervalMs` while this reader holds the lease, apart from the walk
       * so the gauges cost no poll its reads. Records (0, 0) on losing the lease, once the last
       * confirmed lease has expired, and after stop; a failed sample records nothing.
       */
      pending?: { intervalMs: number; record: (oldestAgeMs: number, count: number) => void };
    }
  ) {}

  /** Whether the last confirmed lease is still in force: false from the moment it expires. */
  get leaseHeld(): boolean {
    return Date.now() < this.#leaseUntil;
  }

  /** Starts ticking every `pollIntervalMs`. Issues no MemoryDB command itself. */
  start(): void {
    this.#stopped = false;
    if (this.#timer) return;
    this.#timer = setInterval(() => void this.tick(), this.opts.pollIntervalMs);
    this.#timer.unref?.();
    if (this.opts.pending) {
      this.#sampleTimer = setInterval(
        () => void this.#samplePending(),
        this.opts.pending.intervalMs
      );
      this.#sampleTimer.unref?.();
    }
  }

  /**
   * Stops ticking, waits for a running tick, then releases the lease (waiting first, so a tick still
   * in its renewal cannot take the lease again after the release). Never rejects. Offsets and the
   * in-flight runs are kept for a later `start()`.
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    clearInterval(this.#sampleTimer);
    this.#sampleTimer = undefined;
    await this.#currentTick?.catch(() => {});
    await this.opts.source.feedStore.releaseLease(this.opts.leaseOwner).catch(() => {});
    this.#leaseUntil = 0;
    this.opts.pending?.record(0, 0);
  }

  tick(): Promise<void> {
    if (this.#currentTick || this.#stopped) return Promise.resolve();
    this.#currentTick = this.#walk()
      .catch((error) => {
        this.opts.logger.error("MemoryDB source tick failed", {
          sourceId: this.opts.source.id,
          error,
        });
        this.opts.onError(error);
      })
      .finally(() => {
        this.#currentTick = undefined;
      });
    return this.#currentTick;
  }

  async #walk(): Promise<void> {
    const { feedStore, reader } = this.opts.source;
    let renewedAt = 0;
    for (let n = 0; n < PENDING_PARTITION_COUNT && !this.#stopped; n++) {
      if (n === 0 || Date.now() - renewedAt > this.opts.leaseTtlMs / 4) {
        // Stamped before the call: the lease lifetime starts no earlier than this.
        const at = Date.now();
        if (!(await feedStore.acquireOrRenewLease(this.opts.leaseOwner, this.opts.leaseTtlMs))) {
          this.#leaseUntil = 0;
          this.opts.pending?.record(0, 0);
          return;
        }
        this.#leaseUntil = at + this.opts.leaseTtlMs;
        renewedAt = at;
      }
      const room = this.opts.maxInFlight - this.#inFlight.size;
      if (room <= 0) return;
      const p = this.#nextPartition;
      const page = await feedStore.readIndex(
        p,
        this.#offsets[p],
        Math.min(this.opts.readLimit, room)
      );
      this.#offsets[p] = page.nextOffset;
      this.#nextPartition = (p + 1) % PENDING_PARTITION_COUNT;
      const ids = page.runIds.filter((id) => !this.#inFlight.has(id));
      const reads = await Promise.all(
        ids.map((runId) =>
          reader.readRunForFeed(runId).catch((error) => {
            this.opts.logger.error("MemoryDB source read failed", {
              sourceId: this.opts.source.id,
              runId,
              error,
            });
            return undefined;
          })
        )
      );
      for (let i = 0; i < ids.length && !this.#stopped; i++) {
        const read = reads[i];
        if (read?.kind === "pending") {
          this.#present(ids[i], read.run, read.pending);
        } else if (read?.kind === "noPendingChange") {
          // Removes an index entry left without its hash; changes nothing else.
          await feedStore.clearPendingChange(ids[i], {
            changeSequence: 0n,
            rowLanded: false,
            creationLanded: false,
          });
        } else if (read?.kind === "noRun") {
          this.opts.logger.error("MemoryDB source found a pending change without its run", {
            sourceId: this.opts.source.id,
            runId: ids[i],
          });
        }
      }
    }
  }

  /** Every partition's backlog, or nothing if any read fails: a partial sum is not the backlog. */
  async #samplePending(): Promise<void> {
    if (this.#sampling) return;
    if (Date.now() >= this.#leaseUntil) {
      this.opts.pending?.record(0, 0);
      return;
    }
    this.#sampling = true;
    try {
      const now = Date.now();
      const { feedStore } = this.opts.source;
      const summaries = await Promise.all(
        Array.from({ length: PENDING_PARTITION_COUNT }, (_, p) => feedStore.summary(p))
      );
      if (this.#stopped || Date.now() >= this.#leaseUntil) {
        this.opts.pending?.record(0, 0);
        return;
      }
      let count = 0;
      let oldestAgeMs = 0;
      for (const summary of summaries) {
        count += summary.count;
        if (summary.oldestMs !== undefined) {
          oldestAgeMs = Math.max(oldestAgeMs, now - summary.oldestMs);
        }
      }
      this.opts.pending?.record(oldestAgeMs, count);
    } catch (error) {
      this.opts.logger.warn("MemoryDB source backlog sample failed", {
        sourceId: this.opts.source.id,
        error,
      });
    } finally {
      this.#sampling = false;
    }
  }

  #present(runId: string, run: TaskRun, pending: PendingChange) {
    const item: TaskRunInsert = {
      _version: composeTaskRunVersion({
        originGeneration: this.opts.source.originGeneration,
        lsnVersion: pending.changeSequence,
      }),
      run: { ...run, masterQueue: run.workerQueue },
      event: pending.includesCreation ? "insert" : "update",
    };
    this.#inFlight.set(runId, { item, changeSequence: pending.changeSequence });
    this.opts.present(item, pending.committedAtMs);
  }

  /** The service's `flushSettled` listener. Never throws. */
  onFlushSettled(settlement: Settlement): void {
    try {
      settlement.batch.forEach((item, i) => {
        const entry = this.#inFlight.get(item.run.id);
        if (entry?.item !== item) return;
        const outcome = "outcomes" in settlement ? settlement.outcomes[i] : undefined;
        const sent = outcome?.kind === "sent" ? outcome : undefined;
        const rowLanded = !!sent && sent.taskRun === "returned" && sent.payload !== "failed";
        const creationLanded = item.event === "insert" && !!sent && sent.payload !== "failed";
        if (!rowLanded && !creationLanded) {
          this.#inFlight.delete(item.run.id);
          return;
        }
        this.opts.source.feedStore
          .clearPendingChange(item.run.id, {
            changeSequence: entry.changeSequence,
            rowLanded,
            creationLanded,
          })
          .catch((error) =>
            this.opts.logger.error("MemoryDB source clear failed", {
              sourceId: this.opts.source.id,
              runId: item.run.id,
              error,
            })
          )
          .finally(() => this.#inFlight.delete(item.run.id));
      });
    } catch (error) {
      this.opts.logger.error("MemoryDB source settlement failed", {
        sourceId: this.opts.source.id,
        error,
      });
    }
  }
}
