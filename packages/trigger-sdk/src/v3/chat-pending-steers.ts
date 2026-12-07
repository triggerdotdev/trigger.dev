/** The ids listed when no steer is pending: one shared array, so a snapshot of none compares equal. */
export const NO_STEERS: readonly string[] = [];

/**
 * One steering send not yet taken by the agent. The same message id sent twice is two
 * entries. `inSeq` is its `.in` seq once the append is acknowledged, and stays undefined
 * when the server gave none (an older webapp, a lost idempotency claim): no turn start
 * can then be matched to it, so only an injection clears it.
 */
export type PendingSteer = {
  readonly id: string;
  inSeq: number | undefined;
  /** True from the send until its append settles. */
  awaitingAck: boolean;
};

/**
 * The steering messages a session client has sent and the agent has not yet taken, as
 * the markers on `.out` and the appends' answers settle them. It owns the entries and
 * the bookkeeping that matches a marker to a send; the client owns what a change
 * means (its snapshot), through `onChange`.
 *
 * An injection chunk names message ids only, so it clears every pending send of an id it
 * names: an id sent twice can leave the list while its second send is still queued. The
 * second send is still delivered to the agent; only the list is early.
 */
export class PendingSteers {
  /** Steers sent and not yet taken; a handful at most, so removal scans it. */
  private entries: PendingSteer[] = [];
  /** The ids last handed to `onChange`, each once, oldest send first. */
  private listed: readonly string[] = NO_STEERS;
  /**
   * The `.in` seqs of the turn starts and turn-joins read while a steer's append is
   * unanswered: the turn (or join) that takes a steer can arrive before the response that
   * names its seq. Kept only while an append is in flight, so it is as small as that
   * window. That depends on the append settling: it has no client-side timeout, so while
   * one hangs this set gains the seqs of each turn start and turn-join read.
   */
  private readonly startedSeqs = new Set<number>();

  /** `onChange` hears the listed ids whenever they change (never for `drop`). */
  constructor(private readonly onChange: (ids: readonly string[]) => void) {}

  /** Lists one send as pending (its id once, however many sends of it are), and tells `onChange`. */
  track(messageId: string): PendingSteer {
    const pending: PendingSteer = { id: messageId, inSeq: undefined, awaitingAck: true };
    this.replace([...this.entries, pending]);
    return pending;
  }

  /**
   * The append returned its `.in` seq, kept for the marker that names the seq it answers.
   * If that marker was already read (it beat this response), the send is taken and leaves
   * now. The listed ids don't show the seq, so keeping it changes nothing they show.
   */
  acknowledge(pending: PendingSteer, inSeq: number | undefined): void {
    pending.awaitingAck = false;
    pending.inSeq = inSeq;
    const taken = inSeq !== undefined && this.startedSeqs.has(inSeq);
    this.replace(taken ? this.entries.filter((steer) => steer !== pending) : this.entries);
  }

  /** A send whose append failed was never made: it is not pending. */
  fail(pending: PendingSteer): void {
    this.replace(this.entries.filter((steer) => steer !== pending));
  }

  /**
   * A turn started for the messages appended at these `.in` seqs, or a `turn-join` folded
   * them into the running turn (with or without injecting anything): they are not pending
   * any more. When an append is still unanswered a seq may be one of its own, so they are
   * kept for its acknowledgement.
   */
  taken(inSeqs: readonly number[]): void {
    if (this.entries.length === 0) return;
    if (this.entries.some((steer) => steer.awaitingAck)) {
      for (const inSeq of inSeqs) this.startedSeqs.add(inSeq);
    }
    const remaining = this.entries.filter(
      (steer) => steer.inSeq === undefined || !inSeqs.includes(steer.inSeq)
    );
    if (remaining.length !== this.entries.length) this.replace(remaining);
  }

  /**
   * The agent injected these messages into the running turn: they are not pending any
   * more. A no-op for ids that were never steered here.
   */
  injected(messageIds: readonly string[]): void {
    if (this.entries.length === 0) return;
    const named = new Set(messageIds);
    const remaining = this.entries.filter((steer) => !named.has(steer.id));
    if (remaining.length !== this.entries.length) this.replace(remaining);
  }

  /** Forgets every entry, without telling `onChange`: the caller sets what it shows. */
  drop(): void {
    this.entries = [];
    this.listed = NO_STEERS;
    this.startedSeqs.clear();
  }

  /**
   * Replaces the entries, and tells `onChange` when the ids listed changed (each id once,
   * oldest send first, however many sends of it are pending). An id's first send leaving
   * can reorder the list without changing its length, so the ids are compared in order.
   */
  private replace(next: PendingSteer[]): void {
    this.entries = next;
    if (!next.some((steer) => steer.awaitingAck)) this.startedSeqs.clear();
    const ids = [...new Set(next.map((steer) => steer.id))];
    if (ids.length === this.listed.length && ids.every((id, index) => id === this.listed[index])) {
      return;
    }
    this.listed = ids.length > 0 ? ids : NO_STEERS;
    this.onChange(this.listed);
  }
}
