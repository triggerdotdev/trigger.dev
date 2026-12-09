import type { UIMessageChunk } from "ai";
import {
  controlSubtype,
  headerValue,
  SESSION_CLOSED_HEADER,
  SESSION_CLOSED_REASON_HEADER,
  SESSION_IN_EVENT_ID_HEADER,
  SSEStreamSubscription,
  TRIGGER_CONTROL_SUBTYPE,
  TRIGGER_TURN_MARKER_SUBTYPE,
} from "@trigger.dev/core/v3";
import {
  boundaryInCursor,
  isBoundaryBeforeSend,
  injectedMessageIds,
  MAX_EOF_RESUBSCRIBES,
  turnJoinSeqs,
  turnStartInSeq,
  waitBeforeEofResubscribe,
} from "./ai-shared.js";
import type { ChatSessionState } from "./chat-session.js";
import { isAuthError, serializeInputChunk, type SessionPorts } from "./chat-session-ports.js";
import {
  readTurnBack,
  sessionOutUrl,
  TurnOwnership,
  type drainOutRecordsPage,
} from "./chat-turn-reader.js";
import type {
  ChatActionOptions,
  ChatTransportEndpointContext,
  ChatTransportEvent,
} from "./chat.js";

/**
 * The `.out` subscription each chat has open, one at a time, keyed by chat id. A
 * newer send supersedes the one before it. An entry is freed with its tab claim
 * only by its owner (`releaseIfOwner`); a stop or dispose frees it directly
 * (`abortAndForget`, `abortAll`) and leaves the claim to its caller.
 */
export class ActiveStreams {
  private readonly controllers = new Map<string, AbortController>();
  /** The number `startSend` gave the send a controller was registered for (`supersede`). */
  private readonly sendNumbers = new WeakMap<AbortController, number>();
  private sendsStarted = 0;
  private readonly tabs: Pick<SessionPorts["tabs"], "release">;

  constructor(tabs: Pick<SessionPorts["tabs"], "release">) {
    this.tabs = tabs;
  }

  has(chatId: string): boolean {
    return this.controllers.has(chatId);
  }

  /** Whether `controller` is the chat's active stream: the only one that may register, replace or release it. */
  owns(chatId: string, controller: AbortController): boolean {
    return this.controllers.get(chatId) === controller;
  }

  /** Makes `controller` the chat's active stream, for a reader that sets itself up (a reconnect). */
  register(chatId: string, controller: AbortController): void {
    this.controllers.set(chatId, controller);
  }

  /** Numbers a turn send as it starts, before its append: a later send gets a higher number. */
  startSend(): number {
    return ++this.sendsStarted;
  }

  /**
   * Whether the chat's active stream is the one a send numbered after `sendNumber`
   * registered. A reconnect's stream, or an empty slot, is not.
   */
  heldByLaterSend(chatId: string, sendNumber: number): boolean {
    const active = this.controllers.get(chatId);
    return active !== undefined && (this.sendNumbers.get(active) ?? 0) > sendNumber;
  }

  /**
   * Abort the chat's in-flight stream, if any, and register a fresh controller as
   * the active one, for the send `startSend` numbered `sendNumber`. The caller hands
   * it to `subscribeToSessionStream`, which then owns it; until then it stands for a
   * stream still being set up.
   */
  supersede(chatId: string, sendNumber: number): AbortController {
    const previous = this.controllers.get(chatId);
    const controller = new AbortController();
    this.sendNumbers.set(controller, sendNumber);
    // Take the entry before aborting the old stream: its abort listener frees the
    // entry (and the tab claim) it still owns, and must find ours here instead.
    this.controllers.set(chatId, controller);
    previous?.abort();
    return controller;
  }

  /**
   * Free the chat's slot and tab claim, but only while `controller` still owns
   * the slot: a stop or a newer send took it over, and the claim with it.
   */
  releaseIfOwner(chatId: string, controller: AbortController): void {
    if (this.controllers.get(chatId) !== controller) return;
    this.controllers.delete(chatId);
    this.tabs.release(chatId);
  }

  /** Aborts the chat's stream and forgets it, leaving its tab claim to the caller. */
  abortAndForget(chatId: string): void {
    const active = this.controllers.get(chatId);
    if (active) {
      active.abort();
      this.controllers.delete(chatId);
    }
  }

  /** Aborts every stream, so none keeps reading after the transport is gone. */
  abortAll(): void {
    for (const controller of this.controllers.values()) {
      controller.abort();
    }
    this.controllers.clear();
  }
}

/**
 * What a send, a stop and the `.out` read loop ask of a chat's stream slots: `ActiveStreams`
 * (one stream per chat, a newer send ends the one before) or a host's own, where earlier
 * streams go on reading (`parallel`). `owns` is the chat's latest stream in both: the only
 * one that writes the session's cursor and turn flags.
 */
export type StreamSlots = Pick<
  ActiveStreams,
  "owns" | "startSend" | "heldByLaterSend" | "releaseIfOwner" | "abortAndForget" | "abortAll"
> & {
  /**
   * `ActiveStreams.supersede`. Where streams run in parallel, `displacedTurn` is the session's
   * turn fields as the send found them, which belong to the stream it displaces: `withdraw`
   * hands them back with its place. `ActiveStreams` takes none.
   */
  supersede(chatId: string, sendNumber: number, displacedTurn?: TurnFields): AbortController;
  /**
   * Earlier streams outlive a newer send, so each stream keeps its own stop gate and its
   * own read position (see `subscribeToSessionStream`). Unset on `ActiveStreams`.
   */
  readonly parallel?: true;
  /**
   * Takes out the stream of a send that gave way before it read, handing the latest place
   * back to the stream it displaced when that one is still reading, and returns that stream's
   * turn fields (`supersede`'s `displacedTurn`). Where streams run in parallel only: on
   * `ActiveStreams` a newer send ends the stream it displaces.
   */
  withdraw?(chatId: string, controller: AbortController): TurnFields | undefined;
};

/**
 * The session's turn fields, which a send writes as it takes the session. Where streams run in
 * parallel the send keeps those it wrote over for the stream it displaces
 * (`StreamSlots.withdraw`), and those it wrote, to tell whether the session still holds them.
 */
export type TurnFields = Pick<
  ChatSessionState,
  "activeInputSeq" | "isStreaming" | "turnStart" | "outstandingTurnAbandoned"
>;

/**
 * What the `.out` read loop reads from the transport that owns it. The functions are
 * read live, on each call; `extraHeaders`, `streamTimeoutSeconds` and `watchMode` are
 * fixed when the transport is built.
 */
export type SessionStreamHost = {
  ports: Pick<SessionPorts, "endpoint" | "wake" | "tabs">;
  streams: StreamSlots;
  extraHeaders: Record<string, string>;
  streamTimeoutSeconds: number;
  watchMode: boolean;
  resolveBaseURL(ctx: ChatTransportEndpointContext): string;
  /** The `fetch` for a read of `.out`: the override, read on each call, else the global. */
  fetchClient(ctx: ChatTransportEndpointContext): typeof fetch;
  sessionState(chatId: string): ChatSessionState | undefined;
  emitEvent(event: ChatTransportEvent): void;
  /** Attribution fields for response-side events. */
  turnAttribution(chatId: string): { messageId?: string; sinceSendMs?: number };
  /** The message id of the chat's last turn-producing send. */
  lastSentMessageId(chatId: string): string | undefined;
  /** Commits `state`, the stream's own, so the session's subscribers hear of it. */
  notifySessionChange(chatId: string, state: ChatSessionState): void;
  /**
   * Steering messages the agent injected into the running turn are no longer pending,
   * when `state`, the stream's own, is still the chat's session.
   */
  steersInjected(chatId: string, state: ChatSessionState, messageIds: readonly string[]): void;
  /**
   * A turn started for the messages appended at these `.in` seqs, or a `turn-join` folded
   * them into the running turn: they are no longer pending, when `state` is still the chat's
   * session.
   */
  steersTaken(chatId: string, state: ChatSessionState, inSeqs: readonly number[]): void;
  markSessionClosed(
    chatId: string,
    state: ChatSessionState,
    reason: string | undefined,
    source: "stream" | "append"
  ): void;
  callWithAuthRetry<T>(
    chatId: string,
    state: ChatSessionState,
    op: (token: string) => Promise<T>,
    abortStop?: { isCurrent: () => boolean }
  ): Promise<T>;
  stopIsCurrent(chatId: string, state: ChatSessionState): () => boolean;
  /**
   * A fresh session token, or undefined when the caller is no longer current. `cause`
   * is the auth refusal that asks for it, when there is one: a host that renews nothing
   * rejects with it, so the caller sees the status it got.
   */
  renewSessionToken(
    chatId: string,
    state: ChatSessionState,
    isCurrent: () => boolean,
    cause?: unknown
  ): Promise<string | undefined>;
  outRecordsPages(
    chatId: string,
    state: ChatSessionState,
    renewToken: () => Promise<string | undefined>
  ): (
    afterEventId: string | undefined,
    signal: AbortSignal
  ) => ReturnType<typeof drainOutRecordsPage>;
  /**
   * Whether a stream that runs out of reconnects mid-turn while holding chunks delivers them,
   * then the error, once its consumer has read them (`AgentChat`'s documented rule). Unset,
   * the stream errors at once and what it held is dropped.
   */
  deliversHeldAtBudget?: boolean;
};

/**
 * The stop gate one stream reads: while it is armed the stream skips the stopped turn's
 * records, up to that turn's boundary. On a chat's one shared slot (`ActiveStreams`) it is
 * the session's own flag, read live. Where streams run in parallel it is the stop that was
 * outstanding when this stream began, kept by the stream (as `AgentChat`'s
 * `skipStaleBoundary` keeps it): a stop armed later is for the streams that begin after
 * it, and one stream passing its boundary releases no other. A `clearStopGate` frees only
 * the streams that begin after it. A send's stream begins when the send registers, before
 * its turn-start lookup (`SendSnapshot`).
 */
class StopGate {
  private captured: SendSnapshot["stopGate"];

  constructor(
    private readonly state: ChatSessionState,
    private readonly perStream: boolean,
    snapshot: SendSnapshot | undefined
  ) {
    this.captured =
      perStream && isSendStopArmed(state, snapshot)
        ? { supersededInputSeq: sendSupersededInputSeq(state, snapshot) }
        : null;
  }

  get armed(): boolean {
    return this.perStream ? this.captured !== null : this.state.skipToTurnComplete === true;
  }

  /** The `.in` seq of the turn the gate supersedes. */
  get supersededInputSeq(): number | undefined {
    return this.perStream ? this.captured?.supersededInputSeq : this.state.supersededInputSeq;
  }

  /**
   * The stream read the stopped turn's boundary. The session's record of the stop is
   * cleared by the stream that owns the session, or by the only stream there is.
   */
  pass(ownsSession: boolean): void {
    this.captured = null;
    if (this.perStream && !ownsSession) return;
    this.state.skipToTurnComplete = false;
    this.state.supersededInputSeq = undefined;
  }
}

/**
 * What a send's stream reads from where streams run in parallel, fixed when the send
 * registers: the session's cursor and the stop outstanding at that moment. Its turn-start
 * lookup and its subscription read only these, never the session's live cursor or stop gate,
 * which a newer send's stream can move past this send's reply or arm for its own turn while
 * this send's lookup is in flight. The transport's one stream per chat takes none and reads
 * the live values.
 */
export type SendSnapshot = {
  /** Where the send's stream starts unless its lookup places its turn; unset: the log's start. */
  cursor: string | undefined;
  /** The stop outstanding when the send registered, if any. */
  stopGate: { supersededInputSeq: number | undefined } | null;
};

/** The session's cursor and stop gate as they are now. */
export function sendSnapshotOf(state: ChatSessionState): SendSnapshot {
  return {
    cursor: state.lastEventId,
    stopGate: state.skipToTurnComplete ? { supersededInputSeq: state.supersededInputSeq } : null,
  };
}

/*
 * The cursor and stop gate a send reads: from its snapshot where it took one, else from the
 * session as it is at this call. Called at each read, so a reader with no snapshot (the
 * transport's) sees the live values after an await. They return values rather than a
 * snapshot-shaped object, so that reader allocates nothing per send.
 */

/** The cursor a send's stream starts from unless its lookup places its turn. */
export function sendCursor(
  state: ChatSessionState,
  snapshot: SendSnapshot | undefined
): string | undefined {
  return snapshot ? snapshot.cursor : state.lastEventId;
}

/** Whether a stop is outstanding for a send. */
export function isSendStopArmed(
  state: ChatSessionState,
  snapshot: SendSnapshot | undefined
): boolean {
  return snapshot ? snapshot.stopGate !== null : state.skipToTurnComplete === true;
}

/** The `.in` seq of the turn a send's outstanding stop supersedes. */
function sendSupersededInputSeq(
  state: ChatSessionState,
  snapshot: SendSnapshot | undefined
): number | undefined {
  return snapshot ? snapshot.stopGate?.supersededInputSeq : state.supersededInputSeq;
}

/** Where a send's turn starts on `.out`, as found by the lookup that precedes its subscription. */
export type LocatedTurnStart = {
  holdUntilBoundary: boolean;
  startCursor: string | undefined;
  abortedWhileLocating: boolean;
};

/**
 * One signal that aborts when either input does, without `AbortSignal.any`, which
 * keeps a listener on the caller's long-lived signal for as long as that lives.
 * `dispose` removes ours once the work it covered has settled.
 */
export function linkSignals(
  callerSignal: AbortSignal | undefined,
  own: AbortSignal
): { signal: AbortSignal; dispose: () => void } {
  if (!callerSignal) return { signal: own, dispose: () => {} };
  const linked = new AbortController();
  const abortFrom = (source: AbortSignal) => () => linked.abort(source.reason);
  const onCaller = abortFrom(callerSignal);
  const onOwn = abortFrom(own);
  if (callerSignal.aborted) onCaller();
  else if (own.aborted) onOwn();
  else {
    callerSignal.addEventListener("abort", onCaller, { once: true });
    own.addEventListener("abort", onOwn, { once: true });
  }
  return {
    signal: linked.signal,
    dispose: () => {
      callerSignal.removeEventListener("abort", onCaller);
      own.removeEventListener("abort", onOwn);
    },
  };
}

/**
 * A boundary's `.in` event id (`session-in-event-id`) as the seq it names, or `NaN` unless
 * it is all digits: an empty, signed or partly numeric id ("12abc") names no seq.
 */
export function inEventSeq(sessionInEventId: string | undefined): number {
  return sessionInEventId !== undefined &&
    sessionInEventId.length > 0 &&
    !/\D/.test(sessionInEventId)
    ? Number(sessionInEventId)
    : NaN;
}

/** `fn` made to run at most once, even when it throws; none when there is no `fn`. */
export function once(fn: (() => void) | undefined): (() => void) | undefined {
  if (!fn) return undefined;
  let pending: (() => void) | undefined = fn;
  return () => {
    const run = pending;
    pending = undefined;
    run?.();
  };
}

/** A stream that is already done: what a superseded or stopped send hands back. */
export function closedStream(): ReadableStream<UIMessageChunk> {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      controller.close();
    },
  });
}

/**
 * Open an SSE subscription to the session's `.out` stream and pipe
 * UIMessageChunks through to the AI SDK. Trigger control records
 * (`turn-complete`, `upgrade-required` — see `trigger-control` header
 * on `client-protocol.mdx#records-on-session-out`) are routed by
 * header and never reach the consumer. `upgrade-required` is purely
 * telemetry now since the server handles the run swap inline (see
 * `end-and-continue`).
 */
export function subscribeToSessionStream(
  host: SessionStreamHost,
  state: ChatSessionState,
  abortSignal: AbortSignal | undefined,
  chatId: string,
  options: {
    /**
     * The controller the caller registered in `host.streams` for this stream
     * before the lookup that precedes the subscription. The stream only runs
     * while it still owns that entry.
     */
    streamAbort: AbortController;
    sendStopOnAbort?: boolean;
    peekSettled?: boolean;
    resumed?: boolean;
    /** `.in` seq of the send that opened this stream; skip turn-completes below it (earlier turns). */
    sinceInSeq?: number;
    /**
     * The attribution of the send that opened this stream, fixed when it was sent. Where
     * streams run in parallel the host's live attribution is the latest send's, which is
     * not this stream's once a newer one began. Unset: the host's, read live.
     */
    attribution?: () => { messageId?: string; sinceSendMs?: number };
    onSettled?: ChatActionOptions["onSettled"];
    /**
     * Hold chunks until a turn-complete says whose they are (see
     * `locateTurnStart`): an earlier turn's are dropped, this turn's released at
     * its own boundary. The persisted cursor only moves past chunks once they
     * are delivered or dropped.
     */
    holdUntilBoundary?: boolean;
    /** Where the turn-start lookup placed this stream's start, in place of the session's cursor. */
    startCursor?: string;
    /**
     * A send's cursor and stop gate as it registered (`SendSnapshot`), read in place of the
     * session's live ones; `startCursor` still wins where the lookup placed the turn.
     */
    snapshot?: SendSnapshot;
    /**
     * `abortSignal` may have fired while the turn's start was being located,
     * before this listener existed; the turn is already on `.in`, so act on it.
     */
    abortedWhileLocating?: boolean;
    /** Called once when this stream ends, fails or is cancelled (`SendTurnRequest.onSendEnd`). */
    onEnd?: () => void;
  }
): ReadableStream<UIMessageChunk> {
  const internalAbort = options.streamAbort;
  // Never register, replace or release what isn't ours: a stop or a newer send
  // took the entry (and the tab claim) while this stream was being set up. Ended,
  // not latest: with parallel streams a newer send leaves this one reading.
  if (internalAbort.signal.aborted) {
    options.onEnd?.();
    return closedStream();
  }
  const ended = once(options.onEnd);
  const parallel = host.streams.parallel === true;
  const stopGate = new StopGate(state, parallel, options.snapshot);
  let didSettle = false;
  let stoppedTurn = false;
  // Where streams run in parallel, whether this stream's own turn is outstanding: from its
  // send until its own boundary, for the EOF resubscribe (`turnOutstanding`). The session's
  // streaming flag and `.in` seq are the latest stream's, and the latest turn's end clears
  // them while this one's tail is still to come.
  let ownTurnOpen = true;
  const combinedSignal = abortSignal
    ? AbortSignal.any([abortSignal, internalAbort.signal])
    : internalAbort.signal;

  // Kept to be removed when the turn is over but its held part is still unread (`pull`).
  let onAbort: (() => void) | undefined;
  if (abortSignal) {
    onAbort = () => {
      // A late abort (unmount, or the consumer dropping a drained stream)
      // has no turn to stop: don't gate the next one, don't write a stop. The session's
      // flags are the latest stream's turn, and only the latest stream reaches the stop
      // below where several run; a close the client learns of clears them, so an abort
      // after it arms no gate on the closed session.
      const outstanding =
        !state.outstandingTurnAbandoned &&
        (state.isStreaming || state.activeInputSeq !== undefined);
      // A stop names no turn: the agent's stop listener aborts whatever turn runs. Where
      // streams run in parallel, a stream a newer send registered after (and did not hand
      // the latest place back to) writes none, since the turn running can be the newer
      // one; its own turn then runs to its end unread, as a transport's newer send leaves it
      // (that send aborts the earlier stream, so its abort writes no stop either).
      const isLatest = host.streams.owns(chatId, internalAbort);
      if (
        options?.sendStopOnAbort !== false &&
        outstanding &&
        !internalAbort.signal.aborted &&
        (isLatest || !parallel)
      ) {
        stoppedTurn = true;
        // `activeInputSeq` is the latest turn's: only the latest stream arms the session's
        // gate with it.
        if (isLatest) {
          state.skipToTurnComplete = true;
          state.supersededInputSeq = state.activeInputSeq;
        }
        // Through the auth retry, as `stopGeneration` sends it, so an expired
        // token doesn't lose it. One part id for every attempt: a refused
        // append writes nothing, so a retry can't write the stop twice.
        const partId = crypto.randomUUID();
        const serializedStop = serializeInputChunk({ kind: "stop" });
        host
          .callWithAuthRetry(
            chatId,
            state,
            async (token) => {
              await host.ports.endpoint.appendInput({
                chatId,
                token,
                body: serializedStop,
                partId,
              });
            },
            // The stop is for the turn being aborted. The agent's stop listener
            // aborts whatever turn is running (a stop carries no turn id), so one
            // that waits out its renewal and lands after the user's next send would
            // cancel that reply: give up once a newer turn may have begun, or once the
            // app replaced the session (its renewal is then dropped, not stored on
            // the old state and published, and the stop is not retried with the new
            // session's token). A 404 is final: a stop must not start an agent.
            { isCurrent: host.stopIsCurrent(chatId, state) }
          )
          .catch(() => {});
      }
      internalAbort.abort();
      // An abort that wrote no stop means "stop reading", not "the turn
      // ended". Free the slot now so a remount's resume gets a stream
      // instead of null, and so this stream's unwinding end-of-stream
      // block, which only settles the turn for the entry's owner, leaves
      // a turn that is still running alone. A stop keeps the entry: that
      // block then ends the turn.
      if (!stoppedTurn) host.streams.releaseIfOwner(chatId, internalAbort);
    };
    abortSignal.addEventListener("abort", onAbort, { once: true });
    if (options?.abortedWhileLocating && abortSignal.aborted) onAbort();
  }

  const streamUrl = sessionOutUrl(host.resolveBaseURL({ endpoint: "out", chatId }), chatId);
  // The error a stream that delivered its held chunks at the budget raises once they are read.
  let errorOnceDrained: { error: unknown } | undefined;

  return new ReadableStream<UIMessageChunk>({
    start: async (controller) => {
      // Track the live subscription so browser wake events can act on it (see
      // `SessionWakePort`).
      let currentSubscription: SSEStreamSubscription | null = null;

      const teardownWakeListeners = host.ports.wake.listen((kind) => {
        if (kind === "reconnect") currentSubscription?.forceReconnect();
        else currentSubscription?.retryNow();
      });

      const sseCtx: ChatTransportEndpointContext = { endpoint: "out", chatId };
      const sseFetchClient = host.fetchClient(sseCtx);
      let sawFirstChunk = false;
      let sinceInSeq = options?.sinceInSeq;

      // Hold mode: chunks wait here until a boundary says whose they are.
      // `state.lastEventId` is the resume cursor the caller persists and must
      // not move past chunks that were never delivered, so while holding the
      // read position lives here and the state catches up when they are
      // flushed or dropped.
      let holdUntilBoundary = options?.holdUntilBoundary === true;
      // Whose turn the records belong to, from the agent's turn markers, and
      // what is held until a boundary says (see `TurnOwnership`).
      let ownership = new TurnOwnership<{ chunk: UIMessageChunk; id: string | undefined }>(
        sinceInSeq,
        holdUntilBoundary
      );
      let readCursor = options.startCursor ?? sendCursor(state, options.snapshot);

      const deliverChunk = (chunk: UIMessageChunk, id: string | undefined) => {
        if (!sawFirstChunk) {
          sawFirstChunk = true;
          host.emitEvent({
            type: "first-chunk",
            chatId,
            timestamp: Date.now(),
            chunkType: (chunk as { type?: string }).type,
            lastEventId: id,
            ...(options.attribution?.() ?? host.turnAttribution(chatId)),
          });
        }
        controller.enqueue(chunk);
      };

      // Whether this stream is the chat's latest: the only one that writes the session's
      // cursor and turn flags (`StreamSlots.owns`). Read before anything that calls into
      // app code, as a defensive ordering, and again after the one await a
      // record holds, never after: the writes that follow are the ones this stream owed
      // when it read the record. With one stream per chat it is always true.
      let isLatest = false;

      // Release (`deliver`) or discard what was held, and catch the state's
      // cursor up to everything read.
      const settleHeld = (deliver: boolean) => {
        if (!holdUntilBoundary) return;
        const held = ownership.takeHeld();
        if (deliver) for (const { chunk, id } of held) deliverChunk(chunk, id);
        if (isLatest) state.lastEventId = readCursor;
      };

      // This stream ends without its turn's boundary (stopped, or the turn is
      // gone): clear what the saved session says is streaming, but only for the
      // entry's owner. A superseded stream's turn is the replacement's now.
      // `setSession` replaces the cached state without releasing the slot, so the
      // state this stream captured must still be the cached one too.
      const ownsSession = () =>
        host.streams.owns(chatId, internalAbort) && host.sessionState(chatId) === state;

      const endTurnIfOwner = () => {
        if (state.isStreaming && ownsSession()) {
          state.isStreaming = false;
          state.turnStart = undefined;
          host.notifySessionChange(chatId, state);
        }
      };

      // Renew the session token through `accessToken`. The renewal is async, so
      // this stream may have been cancelled, or a newer send may have taken the
      // chat's slot and session, by the time it resolves: that late result must
      // not overwrite the newer state or be published. Returns the fresh token,
      // or undefined when this stream is no longer current, which also ends it.
      const renewSessionToken = async (cause?: unknown): Promise<string | undefined> => {
        const fresh = await host.renewSessionToken(
          chatId,
          state,
          () => !combinedSignal.aborted && ownsSession(),
          cause
        );
        if (fresh === undefined && !combinedSignal.aborted) {
          // Replaced without being aborted (the app set a new session): end this
          // stream instead of reconnecting on a token that nobody renews for it.
          internalAbort.abort();
        }
        return fresh;
      };

      const connectSseOnce = async (token: string) => {
        // The subscription renews the token itself only once it has received a
        // record, which is a reconnect of its own. Before that, the connect is
        // `openWithAuthRetry`'s to renew.
        let established = false;
        const subscription = new SSEStreamSubscription(streamUrl, {
          headers: {
            Authorization: `Bearer ${token}`,
            ...host.extraHeaders,
            ...(options?.peekSettled ? { "X-Peek-Settled": "1" } : {}),
          },
          // An internal reconnect (a stall, a dropped connection) that meets an
          // expired token renews through `accessToken`, like an append does.
          resolveHeaders: async () => {
            if (!established) throw new Error("renewed by the caller");
            const fresh = await renewSessionToken();
            if (fresh === undefined) throw new Error("stream is no longer current");
            return {
              Authorization: `Bearer ${fresh}`,
              ...host.extraHeaders,
              ...(options?.peekSettled ? { "X-Peek-Settled": "1" } : {}),
            };
          },
          signal: combinedSignal,
          timeoutInSeconds: host.streamTimeoutSeconds,
          // A stream that is not the only one resumes from its own position: the
          // session's cursor belongs to the latest.
          lastEventId: holdUntilBoundary || parallel ? readCursor : state.lastEventId,
          // Reconnect if no decoded record arrives for 60 seconds.
          stallTimeoutMs: 60_000,
          // Bound connected silence while preserving recovery from network failures.
          ...(!host.watchMode && {
            maxStallRetries: 5,
            retryDelayMs: 1_000,
            maxRetryDelayMs: 5_000,
          }),
          fetchClient: sseFetchClient,
        });
        currentSubscription = subscription;
        const sseStream = await subscription.subscribe();
        const reader = sseStream.getReader();
        try {
          const first = await reader.read();
          if (first.done) {
            reader.releaseLock();
            return null;
          }
          established = true;
          return { reader, primed: first.value, subscription };
        } catch (readErr) {
          reader.releaseLock();
          throw readErr;
        }
      };

      const openWithAuthRetry = async () => {
        try {
          return await connectSseOnce(state.publicAccessToken);
        } catch (e) {
          if (!isAuthError(e)) throw e;
          const fresh = await renewSessionToken(e);
          // Cancelled or taken over while the renewal was pending: there is
          // nothing to reconnect.
          if (fresh === undefined) return null;
          return await connectSseOnce(fresh);
        }
      };

      let eofResubscribes = 0;
      let deliveredHeldAtBudget = false;

      // Whether the turn this stream reads is still to end: the session's streaming flag on
      // a chat's one stream, this stream's own turn where several run (`ownTurnOpen`).
      const turnOutstanding = () => (parallel ? ownTurnOpen : state.isStreaming === true);

      const resumeAfterEof = async () => {
        // Watch mode is a standing subscription: it outlives turn-complete
        // (which clears `isStreaming`) and idle windows EOF by design, so the
        // give-up budget doesn't apply. Only abort or a settled session ends it.
        while (
          (host.watchMode || (turnOutstanding() && eofResubscribes < MAX_EOF_RESUBSCRIBES)) &&
          !currentSubscription?.sessionSettled &&
          !combinedSignal.aborted
        ) {
          eofResubscribes++;
          await waitBeforeEofResubscribe(eofResubscribes, combinedSignal);
          if (combinedSignal.aborted) break;
          const opened = await openWithAuthRetry();
          if (opened) return opened;
        }

        // A settled session or an abort ends the turn cleanly. Exhausting the
        // resubscribe budget while the turn is still streaming means it was cut
        // off — surface an error so the UI doesn't read a truncated reply as
        // complete. The caller's catch emits stream-error and errors the stream.
        if (turnOutstanding() && !currentSubscription?.sessionSettled && !combinedSignal.aborted) {
          // What was held is the turn's partial reply: a host that opts in delivers it
          // ahead of the error, as it would have streamed live.
          if (host.deliversHeldAtBudget && ownership.holding) {
            // Read again: a newer send can have taken the session over during the waits.
            isLatest = host.streams.owns(chatId, internalAbort);
            settleHeld(true);
            deliveredHeldAtBudget = true;
          }
          throw new Error(
            "Chat stream ended before the turn completed (reconnect budget exhausted)."
          );
        }

        // Settled close, or the turn is gone — tell the UI instead of
        // leaving it spinning on a stream nobody will finish.
        endTurnIfOwner();
        return null;
      };

      try {
        // Stopped or superseded while its turn start was being located: there is
        // nothing left to read, and reading on would hand a stopped turn's output
        // to the stop gate.
        if (internalAbort.signal.aborted) {
          // A stop written for it ended the turn: the saved session must not
          // reopen the stopped reply. A superseded or passive reader leaves
          // the state to whoever owns it now.
          if (stoppedTurn) endTurnIfOwner();
          try {
            controller.close();
          } catch {
            /* already closed by a consumer cancel */
          }
          return;
        }
        let reader: ReadableStreamDefaultReader<{
          id: string;
          chunk: unknown;
          timestamp: number;
        }>;
        let primed: { id: string; chunk: unknown; timestamp: number } | undefined;

        const opened = (await openWithAuthRetry()) ?? (await resumeAfterEof());
        if (opened === null) {
          try {
            controller.close();
          } catch {
            /* already closed by a consumer cancel */
          }
          return;
        }
        reader = opened.reader;
        primed = opened.primed;

        host.emitEvent({
          type: "stream-connected",
          chatId,
          timestamp: Date.now(),
          resumed: options?.resumed ?? false,
          // An earlier stream began from its own position: the session's cursor is the
          // latest stream's, and has moved on by the time this one's first record arrives.
          lastEventId:
            parallel && !host.streams.owns(chatId, internalAbort) ? readCursor : state.lastEventId,
          messageId: options.attribution
            ? options.attribution().messageId
            : host.lastSentMessageId(chatId),
        });

        while (true) {
          let value: {
            id: string;
            chunk: unknown;
            timestamp: number;
            headers?: ReadonlyArray<readonly [string, string]>;
          };
          if (primed !== undefined) {
            value = primed;
            primed = undefined;
          } else {
            const next = await reader.read();
            if (next.done) {
              const resumed = await resumeAfterEof();
              if (resumed === null) {
                // No boundary came to say whose they are; a consumer that is
                // still there gets them, as it would have before they were held.
                if (!combinedSignal.aborted) {
                  isLatest = host.streams.owns(chatId, internalAbort);
                  settleHeld(true);
                }
                try {
                  controller.close();
                } catch {
                  /* already closed by a consumer cancel */
                }
                return;
              }
              reader = resumed.reader;
              primed = resumed.primed;
              continue;
            }
            value = next.value;
          }

          if (combinedSignal.aborted) {
            internalAbort.abort();
            await reader.cancel();
            try {
              controller.close();
            } catch {
              /* already closed by a consumer cancel */
            }
            return;
          }

          // This stream's own read position before this record, for a boundary
          // whose read-back is still to come (see the turn's own boundary below).
          // Not the saved cursor: a holding stream's start is kept out of it.
          const cursorBeforeRecord = readCursor;
          isLatest = host.streams.owns(chatId, internalAbort);
          if (value.id) {
            if (isLatest) state.turnStart ??= { lastEventId: state.lastEventId };
            readCursor = value.id;
            if (!holdUntilBoundary && isLatest) state.lastEventId = value.id;
          }
          // Any record — including the first of a resumed connection, which
          // arrives via `primed` — re-earns the resubscribe budget, so a long
          // turn spanning many long-poll windows keeps streaming.
          eofResubscribes = 0;

          // Trigger control record (turn-complete, upgrade-required) —
          // routed by header, body is empty. Detect via the
          // `trigger-control` header on the SSE record. Data records
          // (UIMessageChunks) fall through to the chunk path below.
          //
          // Cross-version bridge: a customer who redeploys their
          // Next.js app (new browser SDK) before their next
          // `trigger deploy` (old agent SDK still writing turn-complete
          // / upgrade-required as `chunk.type` data records) would
          // otherwise hang. Fall back to the legacy chunk-type form
          // when no header is present so the deploy-skew window
          // closes turns correctly.
          let controlValue = controlSubtype(value.headers);
          if (!controlValue && value.chunk && typeof value.chunk === "object") {
            const chunk = value.chunk as { type?: unknown; publicAccessToken?: unknown };
            if (chunk.type === "trigger:turn-complete") {
              controlValue = TRIGGER_CONTROL_SUBTYPE.TURN_COMPLETE;
            } else if (chunk.type === "trigger:upgrade-required") {
              controlValue = TRIGGER_CONTROL_SUBTYPE.UPGRADE_REQUIRED;
            } else if (typeof chunk.type === "string" && chunk.type.startsWith("trigger:")) {
              // Future / unknown `trigger:*` legacy control type from
              // a pre-upgrade agent — drop so it doesn't reach the AI
              // SDK as an unrecognised UIMessageChunk.
              continue;
            }
          }

          // The steers the agent took: the one a turn opens for, those a
          // `turn-join` folds in, those an injection chunk names. Taken whatever
          // this reader does with the record, so ahead of the stop gate, which
          // drops a stopped turn's tail.
          if (controlValue === TRIGGER_TURN_MARKER_SUBTYPE.TURN_START) {
            const answers = turnStartInSeq(value.headers);
            if (answers !== undefined) host.steersTaken(chatId, state, [answers]);
          } else if (controlValue === TRIGGER_TURN_MARKER_SUBTYPE.TURN_JOIN) {
            host.steersTaken(chatId, state, turnJoinSeqs(value.headers));
          } else {
            const injected = injectedMessageIds(value.chunk);
            if (injected) host.steersInjected(chatId, state, injected);
          }

          if (
            stopGate.armed &&
            controlValue !== TRIGGER_CONTROL_SUBTYPE.SESSION_CLOSED &&
            controlValue !== TRIGGER_CONTROL_SUBTYPE.PENDING_VERSION
          ) {
            // Fall through on a boundary so the `sinceInSeq` check and the
            // turn-completed emit below still run; content records are skipped.
            // A close is terminal and a pending version is the gated turn's own
            // handover status, so neither is ever gated away.
            if (controlValue !== TRIGGER_CONTROL_SUBTYPE.TURN_COMPLETE) continue;
            // A boundary older than the superseded turn is not its boundary —
            // keep gating. A header-less boundary (legacy wire) still clears.
            const gateCursor = boundaryInCursor(value.headers);
            if (isBoundaryBeforeSend(value.headers, stopGate.supersededInputSeq)) {
              continue;
            }
            stopGate.pass(isLatest);
            // The stopped turn ends here: start the turn after its boundary so
            // a rewind or reload doesn't replay the tail the gate dropped. The
            // read position, not the state's cursor: a hold-mode reader's lags it.
            if (value.id && isLatest) {
              state.turnStart = { lastEventId: readCursor };
              host.notifySessionChange(chatId, state);
            }
            // This boundary is the new turn's own, so the gate swallowed its
            // output: fail the turn instead of completing an empty answer, and
            // leave nothing armed for the retry.
            if (sinceInSeq !== undefined && gateCursor !== undefined && gateCursor >= sinceInSeq) {
              // The lost boundary may also carry the session close.
              if (headerValue(value.headers, SESSION_CLOSED_HEADER) === "true") {
                host.markSessionClosed(
                  chatId,
                  state,
                  headerValue(value.headers, SESSION_CLOSED_REASON_HEADER),
                  "stream"
                );
              }
              // Whatever a hold-mode reader holds is not this turn's: drop it and
              // let the saved cursor pass the records already read.
              settleHeld(false);
              if (isLatest) {
                state.activeInputSeq = undefined;
                state.isStreaming = false;
                state.turnStart = undefined;
                host.notifySessionChange(chatId, state);
              }
              throw new Error("The previous turn's output was lost. Try again.");
            }
          }

          if (controlValue === TRIGGER_CONTROL_SUBTYPE.UPGRADE_REQUIRED) {
            // Server has already triggered the new run via
            // `end-and-continue`; the next chunks on this same `.out`
            // stream come from v2. Filter the marker for cleanliness
            // and keep reading.
            continue;
          }

          if (controlValue === TRIGGER_CONTROL_SUBTYPE.SESSION_CLOSED) {
            host.markSessionClosed(
              chatId,
              state,
              headerValue(value.headers, SESSION_CLOSED_REASON_HEADER),
              "stream"
            );
            internalAbort.abort();
            try {
              controller.close();
            } catch {
              /* already closed */
            }
            return;
          }

          if (controlValue === TRIGGER_CONTROL_SUBTYPE.PENDING_VERSION) {
            host.emitEvent({
              type: "run-pending-version",
              chatId,
              timestamp: Date.now(),
              source: "upgrade",
            });
            continue;
          }

          // The agent says whose turn the records that follow belong to, or
          // which messages it folded into the running one.
          if (controlValue === TRIGGER_TURN_MARKER_SUBTYPE.TURN_START) {
            ownership.turnStart(value.headers, value.id);
            continue;
          }
          if (controlValue === TRIGGER_TURN_MARKER_SUBTYPE.TURN_JOIN) {
            ownership.turnJoin(value.headers);
            continue;
          }

          if (controlValue === TRIGGER_CONTROL_SUBTYPE.TURN_COMPLETE) {
            const sessionInEventId = headerValue(value.headers, SESSION_IN_EVENT_ID_HEADER);
            const lastEventId = value.id || undefined;
            // Skip an earlier turn's turn-complete (see `closesEarlierTurn`), e.g.
            // an undo action that raced this send, or a replayed message's turn.
            if (ownership.closesEarlierTurn(value.headers)) {
              // Whatever was held before it is that turn's output. A reload
              // mid-turn starts after it only when no earlier reply can still be
              // ahead: this boundary's `.in` cursor is the send's predecessor's.
              // A lower one, or none, leaves the resume point where it was, so a
              // reload repeats the lookup (and the hold) instead of reading the
              // replies between this boundary and the send as its own.
              if (holdUntilBoundary) {
                settleHeld(false);
                const closedThrough = boundaryInCursor(value.headers);
                if (
                  isLatest &&
                  state.turnStart &&
                  sinceInSeq !== undefined &&
                  closedThrough !== undefined &&
                  closedThrough >= sinceInSeq - 1
                ) {
                  state.turnStart = { lastEventId: readCursor };
                }
              }
              continue;
            }
            // This turn's own boundary: what was held is its answer.
            const droppedFrom = ownership.droppedTurnStart();
            const readBackFrom = droppedFrom !== undefined && value.id ? droppedFrom : undefined;
            settleHeld(true);
            // The turn dropped as another's closed past this send's message, so
            // it answered it (folded in with no marker to match): read it back.
            if (readBackFrom !== undefined) {
              // The turn is not over until the read-back is: the saved cursor
              // stays before its boundary meanwhile, so a stop, a newer send or a
              // reload in that window treats the turn as still outstanding, as it
              // does for any turn, instead of reading past a boundary it never saw.
              // The turn is placed by now, so the position just before the boundary
              // is safe to save, unlike a holding lookup's start; it is also the
              // one a stopped retry must read from, so that older completions in
              // the window can't settle it.
              if (isLatest) state.lastEventId = cursorBeforeRecord;
              const readBack = await readTurnBack(
                readBackFrom,
                Number(value.id),
                combinedSignal,
                host.outRecordsPages(chatId, state, renewSessionToken)
              );
              // A stop or a newer send ended this stream during the read: its
              // result and the turn's end are not this stream's to deliver.
              // The read absorbs the abort, so it is checked here.
              if (combinedSignal.aborted) {
                endTurnIfOwner();
                try {
                  controller.close();
                } catch {
                  /* already closed by a consumer cancel */
                }
                return;
              }
              // A newer send may have taken the session during the read: decided here,
              // before the chunks reach app code, and for the turn's end below.
              isLatest = host.streams.owns(chatId, internalAbort);
              for (const chunk of readBack) deliverChunk(chunk, undefined);
              if (isLatest) state.lastEventId = readCursor;
            }
            // Later turns on a standing (watch) subscription stream live.
            holdUntilBoundary = false;
            // A close decided during this turn rides out on turn-complete —
            // the last record a reader sees before it ends the stream.
            if (headerValue(value.headers, SESSION_CLOSED_HEADER) === "true") {
              host.markSessionClosed(
                chatId,
                state,
                headerValue(value.headers, SESSION_CLOSED_REASON_HEADER),
                "stream"
              );
            }

            host.emitEvent({
              type: "turn-completed",
              chatId,
              timestamp: Date.now(),
              // The session's cursor is the latest stream's: an earlier stream reports
              // the boundary it just read.
              lastEventId: parallel && !isLatest ? readCursor : state.lastEventId,
              sessionInEventId: headerValue(value.headers, SESSION_IN_EVENT_ID_HEADER),
              ...(options.attribution?.() ?? host.turnAttribution(chatId)),
            });
            ownTurnOpen = false;
            sinceInSeq = undefined;
            ownership = new TurnOwnership(undefined, false);
            if (isLatest) {
              state.activeInputSeq = undefined;
              state.isStreaming = false;
              state.turnStart = undefined;
              host.notifySessionChange(chatId, state);
              host.ports.tabs.release(chatId);
              host.ports.tabs.broadcastSession(chatId, {
                lastEventId: state.lastEventId,
              });
            }

            // Use this subscription's original append, never mutable session state.
            const inputSeq = options?.sinceInSeq;
            const settledSeq = inEventSeq(sessionInEventId);
            if (
              !didSettle &&
              !combinedSignal.aborted &&
              inputSeq !== undefined &&
              Number.isSafeInteger(inputSeq) &&
              inputSeq >= 0 &&
              sessionInEventId !== undefined &&
              Number.isSafeInteger(settledSeq) &&
              settledSeq >= inputSeq
            ) {
              didSettle = true;
              try {
                options?.onSettled?.({ inputSeq, sessionInEventId, lastEventId });
              } catch {
                // An observer must not turn a completed action into a stream error.
              }
            }

            // Re-arm per-turn events for watch mode's next turn.
            sawFirstChunk = false;
            if (host.watchMode) continue;

            internalAbort.abort();
            try {
              controller.close();
            } catch {
              /* already closed */
            }
            return;
          }

          // Data record — `value.chunk` is the parsed UIMessageChunk
          // unwrapped from the S2 record envelope (the parser does the
          // JSON unwrap). Drop empty/malformed payloads defensively.
          if (value.chunk == null) continue;
          const route = ownership.route(value.chunk);
          if (route === "hold") {
            ownership.hold({ chunk: value.chunk as UIMessageChunk, id: value.id || undefined });
          } else if (route === "deliver") {
            deliverChunk(value.chunk as UIMessageChunk, value.id || undefined);
            // Delivered live in hold mode (a marker made the turn this send's):
            // nothing held is behind it, so the saved cursor can pass it.
            if (holdUntilBoundary && isLatest) state.lastEventId = readCursor;
          }
        }
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          try {
            controller.close();
          } catch {
            /* already closed */
          }
          return;
        }
        const errorStatus = (error as { status?: unknown }).status;
        // A superseded stream cannot settle the replacement stream, nor can one
        // whose session was replaced.
        if (ownsSession()) {
          state.isStreaming = false;
          state.turnStart = undefined;
          host.notifySessionChange(chatId, state);
        }
        host.emitEvent({
          type: "stream-error",
          chatId,
          timestamp: Date.now(),
          error: error instanceof Error ? error : new Error(String(error)),
          status: typeof errorStatus === "number" ? errorStatus : undefined,
        });
        // An error discards what is still queued: the held part is read first (`pull`).
        if (deliveredHeldAtBudget && (controller.desiredSize ?? 1) < 1) {
          errorOnceDrained = { error };
          return;
        }
        controller.error(error);
      } finally {
        teardownWakeListeners();
        // Only clear the entry (and drop the tab claim) if it is still
        // ours — a superseding send registers its controller before this
        // teardown runs, and owns the claim from then on.
        host.streams.releaseIfOwner(chatId, internalAbort);
        // A stream with its held part unread ends once it is read (`pull`): until then the
        // caller's abort still reaches it, with no turn left to stop.
        if (errorOnceDrained) {
          if (onAbort) abortSignal?.removeEventListener("abort", onAbort);
        } else {
          ended?.();
        }
      }
    },
    // Called once `start` has returned, each time the consumer has read the queue down.
    pull: host.deliversHeldAtBudget
      ? (controller) => {
          if (!errorOnceDrained) return;
          const { error } = errorOnceDrained;
          errorOnceDrained = undefined;
          // The caller went away while the chunks were unread: nothing is waiting for an error.
          if (combinedSignal.aborted) controller.close();
          else controller.error(error);
          ended?.();
        }
      : undefined,
    // A consumer that stops reading without aborting (drops the reader)
    // would otherwise leave the resubscribe loop running forever.
    cancel() {
      internalAbort.abort();
      ended?.();
    },
  });
}
