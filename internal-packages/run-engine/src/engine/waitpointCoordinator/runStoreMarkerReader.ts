/**
 * Reads a run's waitpoint-store marker for work on store state that may already exist. Flag on: the
 * marker can change now, so read the primary. Flag off: only a run that blocks on an existing store
 * waitpoint can still be marked, and that path routes by the waitpoint id, so read the replica and
 * cache it, or read nothing for an org that was never enabled. A negative cached in another process
 * can lag such a mark by up to the TTL. The TTL must stay below the store flags' change grace, so an
 * entry cached in one off period expires before the next.
 */
export class RunStoreMarkerReader {
  readonly #cache = new Map<string, { marked: boolean; expiresAt: number }>();
  readonly #ttlMs: number;
  readonly #maxEntries: number;

  constructor(
    private readonly options: {
      isFlagOn: (organizationId: string) => boolean | Promise<boolean>;
      /** False only for an org that can hold no marked run. Read only while the flag is off. */
      mayHaveMarkedRuns?: (organizationId: string) => boolean | Promise<boolean>;
      /** Undefined when the run is missing. */
      readPrimary: (runId: string) => Promise<boolean | undefined>;
      readReplica: (runId: string) => Promise<boolean | undefined>;
      ttlMs?: number;
      maxEntries?: number;
    }
  ) {
    this.#ttlMs = options.ttlMs ?? 5_000;
    this.#maxEntries = options.maxEntries ?? 10_000;
  }

  /** `flagOn` skips the flag lookup when the caller has just read it. */
  async isMarked(runId: string, organizationId?: string, flagOn?: boolean): Promise<boolean> {
    if (organizationId !== undefined) {
      if (flagOn ?? (await this.options.isFlagOn(organizationId))) {
        // A missing run counts as marked, so delayed cleanup still reaches the store.
        return (await this.options.readPrimary(runId)) ?? true;
      }
      // A marker confirmed on the primary wins over org flags that may be read stale.
      const hit = this.#cache.get(runId);
      if (hit?.marked && hit.expiresAt > Date.now()) return true;
      if (!((await this.options.mayHaveMarkedRuns?.(organizationId)) ?? true)) return false;
    }
    // An unknown org is a job queued while its org's flag was off, so its marker is frozen too.
    const now = Date.now();
    const hit = this.#cache.get(runId);
    if (hit && hit.expiresAt > now) return hit.marked;
    const marked =
      (await this.options.readReplica(runId)) ?? (await this.options.readPrimary(runId)) ?? true;
    this.#set(runId, marked, now);
    return marked;
  }

  /**
   * Records a positive marker read on the primary. A marker is never removed, so a cached positive
   * cannot go stale. Returns true when it replaced a negative: reads made under it skipped the store.
   */
  noteMarked(runId: string): boolean {
    const replacedNegative = this.#cache.get(runId)?.marked === false;
    this.#set(runId, true, Date.now());
    return replacedNegative;
  }

  #set(runId: string, marked: boolean, now: number): void {
    this.#cache.delete(runId);
    if (this.#cache.size >= this.#maxEntries) {
      this.#cache.delete(this.#cache.keys().next().value!);
    }
    this.#cache.set(runId, { marked, expiresAt: now + this.#ttlMs });
  }
}
