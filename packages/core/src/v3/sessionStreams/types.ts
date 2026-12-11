import type { InputStreamOnceOptions } from "../realtimeStreams/types.js";
import type { InputStreamOnceResult } from "../inputStreams/types.js";
import { InputStreamOncePromise, InputStreamTimeoutError } from "../inputStreams/types.js";
import type { SessionRecordRef } from "./recordOutput.js";

/**
 * Re-export the run-scoped input stream once-promise machinery so callers
 * depending on sessionStreams don't also need to import from inputStreams.
 * Both APIs return the same shape.
 */
export { InputStreamOncePromise, InputStreamTimeoutError };
export type { InputStreamOnceResult };

export type SessionChannelIO = "out" | "in";

/**
 * One durable Session channel record.
 *
 * `id` is the append's stable idempotency key. `seqNum` is the record's
 * monotonic S2 sequence within the Session channel. Both stay stable when
 * the same record is delivered again after a reconnect.
 */
export type SessionStreamRecord<T = unknown> = Readonly<{
  id: string;
  seqNum: number;
  data: T;
}>;

export type SessionStreamRecordPredicate = (record: SessionStreamRecord) => boolean;

/**
 * A data record that reached the run outside the channel's tail (a wake's
 * waitpoint carried it), in its appended form: `body` is the part string
 * exactly as appended, which the manager parses as it parses a tailed one.
 */
export type SessionStreamHandoverRecord = Readonly<SessionRecordRef & { body: string }>;

/**
 * Manager for Session channel reads: a session-scoped parallel to
 * {@link InputStreamManager} keyed on `(sessionId, io)` instead of
 * `(runId, streamId)`. Used by {@link SessionChannel} to implement
 * `.on` / `.once` / `.peek` / `.wait` / `.waitWithIdleTimeout`.
 */
export interface SessionStreamManager {
  /**
   * Register a handler that fires every time data arrives on the given channel.
   *
   * A handler that synchronously returns `true` CONSUMES the record: it is
   * not buffered for a later `once()` and the committed-consume cursor
   * advances past it. Any other return value (including a Promise) leaves
   * the record available to other consumers. Kind-filtering facades return
   * `true` for the kinds they own so the same record is never delivered
   * twice — once to the handler and again via a buffer drain.
   */
  on(
    sessionId: string,
    io: SessionChannelIO,
    handler: (data: unknown) => void | boolean | Promise<void>,
    channel?: string
  ): { off: () => void };

  /**
   * Register a handler that receives the full record, including its sequence
   * number. Same consume semantics as {@link on}.
   */
  onRecord?(
    sessionId: string,
    io: SessionChannelIO,
    handler: (record: SessionStreamRecord) => void | boolean | Promise<void>,
    channel?: string
  ): { off: () => void };

  /** Wait for the next record on the given channel (buffered or live). */
  once(
    sessionId: string,
    io: SessionChannelIO,
    options?: InputStreamOnceOptions,
    channel?: string
  ): InputStreamOncePromise<unknown>;

  /** Wait for and consume the next record, including its durable metadata. */
  onceRecord?(
    sessionId: string,
    io: SessionChannelIO,
    options?: InputStreamOnceOptions,
    channel?: string
  ): InputStreamOncePromise<SessionStreamRecord>;

  /**
   * Wait for and consume the next record accepted by `predicate`.
   * Earlier unmatched records stay buffered and block consumption so the
   * committed cursor never advances past them.
   */
  onceRecordWhere?(
    sessionId: string,
    io: SessionChannelIO,
    predicate: SessionStreamRecordPredicate,
    options?: InputStreamOnceOptions,
    channel?: string
  ): InputStreamOncePromise<SessionStreamRecord>;

  /** Non-blocking peek at the head of the channel buffer. */
  peek(sessionId: string, io: SessionChannelIO, channel?: string): unknown | undefined;

  /** Non-blocking peek at the head record, including its durable metadata. */
  peekRecord?(
    sessionId: string,
    io: SessionChannelIO,
    channel?: string
  ): SessionStreamRecord | undefined;

  /** Last S2 sequence number seen on the given channel. */
  lastSeqNum(sessionId: string, io: SessionChannelIO, channel?: string): number | undefined;

  /** Advance the last-seen sequence number (prevents SSE replay after `.wait` resume). */
  setLastSeqNum(sessionId: string, io: SessionChannelIO, seqNum: number, channel?: string): void;

  /** Consume one exact record delivered through the waitpoint path. */
  consumeRecord?(sessionId: string, io: SessionChannelIO, seqNum: number, channel?: string): void;

  /**
   * Highest sequence number that is safe to persist as consumed. When a later
   * record is handled while an earlier record remains unconsumed, this stays
   * behind the earliest unconsumed record. Distinct from {@link lastSeqNum},
   * which advances on every received record regardless of whether anything
   * consumed it. Used by
   * `chat.agent` to persist the `.in` resume cursor on each
   * `turn-complete` control record so the next worker boot can resume
   * the channel from this point without replaying processed messages.
   */
  lastDispatchedSeqNum(
    sessionId: string,
    io: SessionChannelIO,
    channel?: string
  ): number | undefined;

  /**
   * Seed the committed-consume cursor at worker boot — e.g. from the
   * `session-in-event-id` header on the latest `turn-complete` on
   * `.out`. Monotonic: only ever advances forward, never backwards. Existing
   * unconsumed records still constrain {@link lastDispatchedSeqNum}.
   */
  setLastDispatchedSeqNum(
    sessionId: string,
    io: SessionChannelIO,
    seqNum: number,
    channel?: string
  ): void;

  /**
   * Set a per-stream lower-bound SSE timestamp. Records whose timestamp
   * is `<= minTimestamp` are dropped before dispatch. Used by chat.agent
   * on OOM-retry boot to skip session.in records belonging to turns
   * that already completed on the prior attempt.
   *
   * Pass `undefined` to clear the filter.
   */
  setMinTimestamp(
    sessionId: string,
    io: SessionChannelIO,
    minTimestamp: number | undefined,
    channel?: string
  ): void;

  /** Remove and discard the first buffered record. Returns true if one was removed. */
  shiftBuffer(sessionId: string, io: SessionChannelIO, channel?: string): boolean;

  /** Abort the SSE tail while preserving buffered records. Called before `.wait` suspends. */
  disconnectStream(sessionId: string, io: SessionChannelIO, channel?: string): void;

  /** Re-open a channel closed by {@link disconnectStream}, registering nothing. */
  reconnectStream?(sessionId: string, io: SessionChannelIO, channel?: string): void;

  /**
   * Deliver a record the tail did not read, exactly where the tail would have
   * put it, and move {@link lastSeqNum} to it so a later tail starts after it.
   * Returns false, changing nothing, when the tail could deliver it too: its
   * sequence is at or below {@link lastSeqNum}, a tail is live on the channel,
   * or a min-timestamp filter is set (a hand-over has no timestamp to check).
   * The caller then reads the record from the channel instead.
   */
  ingest?(
    sessionId: string,
    io: SessionChannelIO,
    record: SessionStreamHandoverRecord,
    channel?: string
  ): boolean;

  /**
   * The next record after a wake, for a waiter that reads it itself: its reader is registered
   * before the hand-over is {@link ingest}ed, so it takes the record ahead of any handler that
   * would consume it, as from a tail. Leaves the channel closed for the caller to
   * {@link reconnectStream}; a declined or absent hand-over reaches the reader from the tail.
   */
  onceRecordAfterWake?(
    sessionId: string,
    io: SessionChannelIO,
    handover: SessionStreamHandoverRecord | undefined,
    channel?: string
  ): InputStreamOncePromise<SessionStreamRecord>;

  /** Clear all `.on` handlers; abort tails without pending once-waiters. */
  clearHandlers(): void;

  /** Reset state between task executions. */
  reset(): void;

  /** Disconnect every tail. */
  disconnect(): void;
}
