import type { UIMessage, UIMessageChunk } from "ai";
import { NO_STEERS, PendingSteers } from "./chat-pending-steers.js";
import { byteLength, serializeInputChunk } from "./chat-session-ports.js";
import {
  closedStream,
  linkSignals,
  subscribeToSessionStream,
  type LocatedTurnStart,
  type SessionStreamHost,
} from "./chat-session-stream.js";
import type {
  ChatActionOptions,
  ChatSessionPersistedState,
  ChatTaskWirePayload,
  ChatTransportEvent,
  ChatTransportSendSource,
} from "./chat.js";

/**
 * Internal state for tracking one chat session. Sessions are task-bound and the
 * server is the run manager — the transport only needs to know the session-scoped
 * PAT to address `.in/append`, `.out`, `end-and-continue`, etc.
 * @internal
 */
export type ChatSessionState = {
  /** Session-scoped PAT — `read:sessions:{chatId} + write:sessions:{chatId}`. */
  publicAccessToken: string;
  /** Last SSE event ID — used to resume the stream without replaying old events. */
  lastEventId?: string;
  /** `.in` append sequence used to filter stale turn boundaries after reconnecting. */
  activeInputSeq?: number;
  /**
   * Set when the stream was aborted mid-turn (stop). Skip chunks until the
   * stopped turn's trigger:turn-complete — survives a reconnect and a retry
   * send, so the stopped turn's tail never renders into the new turn.
   */
  skipToTurnComplete?: boolean;
  /** `.in` seq of the turn the gate supersedes; only its boundary (or a later one) clears the gate. */
  supersededInputSeq?: number;
  /**
   * How many sends that write a user record to `.in` (a message, an action or a
   * steering message) have begun on this session, whatever became of them. Only ever
   * goes up. Not persisted: a stop still on its way for an earlier turn compares it to
   * the count it recorded to know a newer record may have landed since, and gives up.
   */
  turnSends?: number;
  /** Whether the agent is currently streaming a response. Set on first chunk, cleared on turn-complete. */
  isStreaming?: boolean;
  /**
   * The resume cursor from before the current turn's first record. Persisted
   * in place of `lastEventId` until the turn ends, so a reload replays the
   * whole turn: a cursor from the middle of a turn resumes past chunks the
   * client needs to rebuild the message. Set when a turn is sent or its first
   * record arrives (which covers reconnects and sessions hydrated without
   * `isStreaming`), cleared wherever streaming ends.
   */
  turnStart?: { lastEventId: string | undefined };
  /** Set once the outstanding turn is declared dead: a later stop must not gate the next turn on it. */
  outstandingTurnAbandoned?: boolean;
  /** Set once the session is closed. Terminal — sends and reconnects stop. */
  closed?: boolean;
  /** The reason the session was closed, when one was given. */
  closedReason?: string;
};

/** A cursor from a loaded transcript, to seed into a session (`seedCursor`). */
export type TranscriptCursor = { lastEventId: string; lastInEventId: string | undefined };

/**
 * What a view bound to a session reads. Replaced only where the transport reports
 * a session change, and when a steering message is sent or settles; never per chunk:
 * the cursor advances on every record, and a snapshot that followed it would
 * re-render every bound view once per chunk.
 */
export type ChatSessionSnapshot = {
  readonly chatId: string;
  readonly persisted: ChatSessionPersistedState;
  /**
   * The ids of the steering messages sent and not yet taken by the agent, oldest first:
   * one that was injected into the running turn, folded into it, or answered by a turn
   * of its own has left. Not persisted: a reloaded session starts with none, and so does a
   * session replaced through `setSession` or closed.
   */
  readonly pendingSteerIds: readonly string[];
};

/**
 * The record a host saves for a session. A mid-turn session persists the turn's
 * start in place of its cursor, so a reload replays the whole turn.
 */
export function persistedStateOf(state: ChatSessionState): ChatSessionPersistedState {
  return {
    publicAccessToken: state.publicAccessToken,
    lastEventId: state.turnStart ? state.turnStart.lastEventId : state.lastEventId,
    activeInputSeq: state.activeInputSeq,
    isStreaming: state.isStreaming,
    closed: state.closed,
    closedReason: state.closedReason,
  };
}

/**
 * Whether a loaded transcript's `.out` cursor becomes the session's. Only into
 * an empty cursor, and with a sent turn outstanding only when the transcript was
 * saved after that send was answered: its `.in` cursor is the highest `.in` seq
 * the agent had handled. One saved before ends at an earlier boundary, and the
 * records after it can hold an earlier reply still running ahead of the send (a
 * send that replaces it persists no cursor), which an agent that writes no turn
 * markers gives nothing to tell apart. The turn-start lookup places the turn
 * then. A transcript with no `.in` cursor can't say, and is taken as before.
 * Deliberately conservative: a send still queued holds that floor below its
 * seq, so a save whose `.out` cursor would already do is refused until the
 * agent takes the send, which costs the lookup, not correctness.
 */
function takesTranscriptCursor(
  state: ChatSessionState,
  lastInEventId: string | undefined
): boolean {
  if (state.lastEventId !== undefined) return false;
  if (state.activeInputSeq === undefined || lastInEventId === undefined) return true;
  const handledThrough = Number.parseInt(lastInEventId, 10);
  return Number.isNaN(handledThrough) || handledThrough >= state.activeInputSeq;
}

/**
 * A session's state from a persisted record. `cursor`, a transcript's cursor held
 * until the session existed, goes in before the turn start is taken from it.
 */
function stateFromRecord(
  record: ChatSessionPersistedState,
  cursor: TranscriptCursor | undefined
): ChatSessionState {
  const state: ChatSessionState = {
    publicAccessToken: record.publicAccessToken,
    lastEventId: record.lastEventId,
    activeInputSeq: record.activeInputSeq,
    isStreaming: record.isStreaming,
    closed: record.closed,
    closedReason: record.closedReason,
  };
  if (cursor && takesTranscriptCursor(state, cursor.lastInEventId)) {
    state.lastEventId = cursor.lastEventId;
  }
  if (state.isStreaming) state.turnStart = { lastEventId: state.lastEventId };
  return state;
}

/**
 * Counts a send that writes a user record to `.in` (a message, an action or a steering
 * message; `ChatSessionState.turnSends`) before its append goes out: a stop's renewal
 * that finishes between the append landing and the count would otherwise still see the
 * older turn and fire into the new one (or into the steered one).
 * The count never goes back, whatever becomes of the send: a failure status can
 * follow an attempt that landed (the app's `fetch` may have retried after losing a
 * response, and the append route answers 413 for a request with no length as well
 * as for a body over its limit), so no status proves that no turn started.
 */
export function countTurnSend(state: ChatSessionState): void {
  state.turnSends = (state.turnSends ?? 0) + 1;
}

/**
 * Whether a send now replaces a turn that is still outstanding and was not
 * stopped: a resumed reply the user stopped reading (which writes no stop), or
 * a reader the send itself supersedes. That turn keeps writing to `.out`, and
 * the session's cursor sits partway into it, past its `turn-start` marker, so
 * its remaining chunks would reach the send's answer. The send's stream holds
 * them until that turn's boundary instead (`holdUntilBoundary`). A stream error
 * leaves the turn's `.in` seq set (it may still be running), so a send after
 * one is held too. A stop arms the gate, which skips them already, and an
 * abandoned turn is not coming back. With no cursor the send's own lookup
 * decides (`findTurnStart`), so this is for a send that reads on from one.
 * Without the send's `.in` seq (an older webapp reports none) a stream can't
 * tell the turns apart, so holding would only delay the answer. Call before the
 * send overwrites `activeInputSeq`.
 */
export function replacesUnfinishedTurn(
  state: ChatSessionState,
  inSeq: number | undefined
): boolean {
  return (
    inSeq !== undefined &&
    state.lastEventId !== undefined &&
    !state.skipToTurnComplete &&
    !state.outstandingTurnAbandoned &&
    (state.isStreaming === true || state.activeInputSeq !== undefined)
  );
}

/**
 * The resume point persisted for a send's turn. A send that replaces an
 * unfinished turn reads from partway into it, which a reload must not resume
 * from: with no cursor it finds where the turn starts the way a cursorless send
 * does, and drops the earlier turn's records.
 */
export function sendTurnStart(
  state: ChatSessionState,
  replacesUnfinished: boolean
): { lastEventId: string | undefined } {
  return { lastEventId: replacesUnfinished ? undefined : state.lastEventId };
}

/**
 * What the session's commands read from the transport that owns the client, on top
 * of what its `.out` read loop does. Read live on each call.
 */
export type SessionCommandHost = SessionStreamHost & {
  /** The transport's `clientData`, merged under a send's own metadata. */
  clientData(): Record<string, unknown> | undefined;
  /** Runs a send op, emitting its terminal `message-sent` / `message-send-failed` event. */
  sendWithEvents<T>(
    chatId: string,
    source: ChatTransportSendSource,
    extras: { messageId?: string; partId?: string; bodyBytes?: number },
    op: () => Promise<T>
  ): Promise<T>;
  /** Finds where the turn a send opened starts on `.out`, when the session has no cursor. */
  locateTurnStart(
    chatId: string,
    state: ChatSessionState,
    inSeq: number | undefined,
    abortSignal: AbortSignal | undefined
  ): Promise<LocatedTurnStart>;
};

/**
 * What the client's own commands (`steer`, `stop`) read from the host that owns it: a
 * server client is built on this much, a transport's `SessionCommandHost` is more.
 */
export type ClientCommandHost = Pick<
  SessionCommandHost,
  "clientData" | "sendWithEvents" | "callWithAuthRetry" | "streams"
> & {
  ports: {
    endpoint: SessionCommandHost["ports"]["endpoint"];
    tabs: Pick<SessionCommandHost["ports"]["tabs"], "release">;
  };
};

/**
 * Flips a session's state to closed, terminally: nothing streams, and no stop gate or
 * turn is outstanding. False when it was closed already, and nothing changed.
 */
export function applySessionClosed(state: ChatSessionState, reason: string | undefined): boolean {
  if (state.closed) return false;
  state.closed = true;
  if (reason) state.closedReason = reason;
  state.isStreaming = false;
  state.turnStart = undefined;
  state.activeInputSeq = undefined;
  state.skipToTurnComplete = false;
  state.supersededInputSeq = undefined;
  return true;
}

/**
 * Runs a send op and emits its terminal `message-sent` / `message-send-failed` event.
 * `onSent` runs once the op has landed, before the event. `async` with the op's own
 * await, so a wrapper that returns this promise keeps the caller's microtask turns.
 */
export async function sendWithEvents<T>(
  emit: (event: ChatTransportEvent) => void,
  chatId: string,
  source: ChatTransportSendSource,
  extras: { messageId?: string; partId?: string; bodyBytes?: number },
  op: () => Promise<T>,
  onSent?: () => void
): Promise<T> {
  const startedAt = Date.now();
  try {
    const result = await op();
    onSent?.();
    emit({
      type: "message-sent",
      chatId,
      timestamp: Date.now(),
      source,
      durationMs: Date.now() - startedAt,
      ...extras,
    });
    return result;
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    emit({
      type: "message-send-failed",
      chatId,
      timestamp: Date.now(),
      source,
      error: error instanceof Error ? error : new Error(String(error)),
      status: typeof status === "number" ? status : undefined,
      durationMs: Date.now() - startedAt,
      ...extras,
    });
    throw error;
  }
}

/**
 * One chat's session state: the live internal record the transport reads and
 * writes as records arrive, and a snapshot of it that changes only on `commit`
 * and when a steering message is sent or settles.
 */
export class ChatSessionClient {
  private current: ChatSessionState;
  private snapshot: ChatSessionSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly steers = new PendingSteers((ids) => this.pendingSteersChanged(ids));

  constructor(
    readonly chatId: string,
    private readonly host: ClientCommandHost,
    record: ChatSessionPersistedState,
    cursor?: TranscriptCursor
  ) {
    this.current = stateFromRecord(record, cursor);
    this.snapshot = {
      chatId,
      persisted: persistedStateOf(this.current),
      pendingSteerIds: NO_STEERS,
    };
  }

  /** The live record. Mutated in place as records arrive, with no snapshot change until `commit`. */
  get state(): ChatSessionState {
    return this.current;
  }

  /**
   * The `.out` resume cursor as read so far. The snapshot's `persisted.lastEventId`
   * trails it until the next commit, and holds the turn's start while one streams.
   * Kept for the private read in `v3/chat.test.ts`; production reads `state.lastEventId`.
   */
  get lastEventId(): string | undefined {
    return this.current.lastEventId;
  }

  getSnapshot(): ChatSessionSnapshot {
    return this.snapshot;
  }

  /**
   * Calls `onChange` each time the snapshot is replaced: at each `commit`, and when
   * `pendingSteerIds` changes (which keeps the same `persisted` object, so a subscriber
   * that saves the record can tell the two apart). Returns the unsubscribe.
   */
  subscribe(onChange: () => void): () => void {
    this.listeners.add(onChange);
    return () => {
      this.listeners.delete(onChange);
    };
  }

  /**
   * Replaces the session with one built from `record`, and commits. Returns the state
   * it built, not `state` read back: a subscriber can replace the session while it is
   * told of this one, and the caller's answer is still the session it installed.
   */
  hydrate(record: ChatSessionPersistedState, cursor?: TranscriptCursor): ChatSessionState {
    const hydrated = stateFromRecord(record, cursor);
    // The steers sent on the replaced session belong to a stream no one follows now, as
    // after a reload. Dropped with the same commit, so the subscribers hear of one change.
    this.dropPendingSteers();
    this.current = hydrated;
    this.commit();
    return hydrated;
  }

  /**
   * Whatever `state`, the session just closed, was waiting on will not come: its steers
   * are dropped, ahead of the commit the caller makes for the close. Only for the live
   * state: a close that reaches a state the app has replaced says nothing about this one.
   */
  sessionClosed(state: ChatSessionState): void {
    if (state === this.current) this.dropPendingSteers();
  }

  /**
   * Makes `state` the live record again, without a commit. A stream or a token
   * renewal that began before a `hydrate` still holds its own state, and
   * re-registers it when it recreates the session.
   */
  adopt(state: ChatSessionState): void {
    this.current = state;
  }

  /**
   * Seeds the resume cursor from a loaded transcript. Never moves an existing cursor
   * backward: the transcript load is async, so a live `.out` record can already
   * have advanced the session past the snapshot, and overwriting it would replay
   * those records. With a sent turn outstanding, the transcript's `.in` cursor
   * decides (`takesTranscriptCursor`). Commits only when the cursor is taken.
   */
  seedCursor(lastOutEventId: string, lastInEventId?: string): void {
    const state = this.current;
    if (!takesTranscriptCursor(state, lastInEventId)) return;
    state.lastEventId = lastOutEventId;
    if (state.turnStart?.lastEventId === undefined && state.isStreaming) {
      state.turnStart = { lastEventId: lastOutEventId };
    }
    this.commit();
  }

  /**
   * Replaces the snapshot with one of `state` and calls the subscribers. `state`
   * is the caller's own: a stream or a stop that outlives a `hydrate` or
   * `setSession` publishes the state it holds, even when that state has since
   * been replaced, matching the transport's `onSessionChange` today. Settle this
   * before any view subscribes to `getSnapshot`: such a commit would show it a
   * state that is no longer the live one.
   */
  commit(state: ChatSessionState = this.current): void {
    this.replaceSnapshot({ ...this.snapshot, persisted: persistedStateOf(state) });
  }

  private replaceSnapshot(next: ChatSessionSnapshot): void {
    this.snapshot = next;
    for (const listener of [...this.listeners]) listener();
  }

  /** Forgets every pending steer, and sets the snapshot's list without telling the subscribers. */
  private dropPendingSteers(): void {
    this.steers.drop();
    if (this.snapshot.pendingSteerIds.length > 0) {
      this.snapshot = { ...this.snapshot, pendingSteerIds: NO_STEERS };
    }
  }

  /** The pending steers' ids changed: the snapshot is replaced, its `persisted` untouched. */
  private pendingSteersChanged(ids: readonly string[]): void {
    this.replaceSnapshot({ ...this.snapshot, pendingSteerIds: ids });
  }

  /**
   * The agent injected these messages into the running turn (`PendingSteers.injected`).
   * `state` is the reading stream's own: one that outlived a `setSession` reads the
   * replaced session, whose markers say nothing about this one's steers.
   */
  steersInjected(state: ChatSessionState, messageIds: readonly string[]): void {
    if (this.readsCurrentSession(state)) this.steers.injected(messageIds);
  }

  /**
   * A turn started for the messages appended at these `.in` seqs, or a `turn-join` folded
   * them into the running turn (`PendingSteers.taken`). Ignored from a replaced session's
   * stream, as in `steersInjected`: its seqs number another session's `.in`.
   */
  steersTaken(state: ChatSessionState, inSeqs: readonly number[]): void {
    if (this.readsCurrentSession(state)) this.steers.taken(inSeqs);
  }

  /**
   * Whether a stream holding `state` reads the live session. The state has no session
   * id, so the token stands for it: another session has another token, while `setSession`
   * installing the same session again builds a new state with the same one.
   */
  private readsCurrentSession(state: ChatSessionState): boolean {
    return state === this.current || state.publicAccessToken === this.current.publicAccessToken;
  }

  /**
   * Send a steering message during an active stream without disrupting
   * it. The agent's `pendingMessages` config decides whether to inject
   * between tool-call steps or buffer for the next turn. Appends only: never
   * starts a session, and resolves to whether the append landed. Rejects when the
   * message body can't be serialised (a `BigInt` in `metadata`, say), appending nothing.
   */
  async steer(message: UIMessage, metadata?: Record<string, unknown>): Promise<boolean> {
    const state = this.current;
    const chatId = this.chatId;
    countTurnSend(state);

    const clientData = this.host.clientData();
    const mergedMetadata =
      clientData || metadata ? { ...(clientData ?? {}), ...(metadata ?? {}) } : undefined;

    const wirePayload: ChatTaskWirePayload = {
      message,
      chatId,
      trigger: "submit-message" as const,
      metadata: mergedMetadata,
    };

    const partId = crypto.randomUUID();
    const serializedBody = serializeInputChunk({ kind: "message", payload: wirePayload });
    // Awaited inside an async function, as before steers were tracked: returning the
    // append's promise directly would resolve the send, and fire `message-sent`, a
    // microtask turn earlier.
    const send = async (token: string) => {
      const inSeq = await this.host.ports.endpoint.appendInput({
        chatId,
        token,
        body: serializedBody,
        partId,
      });
      return inSeq;
    };

    // Listed from the send, not the acknowledgement: the agent can inject it before
    // the append's response is back, and that injection must find it to clear it. After
    // the body is built, since a body that cannot be serialised throws and never sends.
    const pending = this.steers.track(message.id);
    try {
      const inSeq = await this.host.sendWithEvents(
        chatId,
        "steer",
        { messageId: message.id, partId, bodyBytes: byteLength(serializedBody) },
        () => this.host.callWithAuthRetry(chatId, state, send)
      );
      this.steers.acknowledge(pending, inSeq);
      return true;
    } catch {
      this.steers.fail(pending);
      return false;
    }
  }

  /**
   * Stop the current generation. Sends `{kind:"stop"}` on `.in`; the
   * agent aborts its `streamText` call but stays alive for the next
   * message. Stops reading the stream at once.
   */
  async stop(): Promise<boolean> {
    const state = this.current;
    const chatId = this.chatId;

    const partId = crypto.randomUUID();
    const serializedBody = serializeInputChunk({ kind: "stop" });
    const send = async (token: string) => {
      await this.host.ports.endpoint.appendInput({ chatId, token, body: serializedBody, partId });
    };

    try {
      await this.host.sendWithEvents(
        chatId,
        "stop",
        { partId, bodyBytes: byteLength(serializedBody) },
        () => this.host.callWithAuthRetry(chatId, state, send)
      );
    } catch {
      return false;
    }

    // Only gate when a sent turn is still outstanding. A stop at a boundary has
    // nothing to supersede, and gating it would swallow the next turn.
    if (
      !state.outstandingTurnAbandoned &&
      (state.isStreaming || state.activeInputSeq !== undefined)
    ) {
      state.skipToTurnComplete = true;
      state.supersededInputSeq = state.activeInputSeq;
    }

    this.host.streams.abortAndForget(chatId);
    // Release here, not in the stream teardown: that only releases while it
    // still owns the map entry, and we just deleted it. Unlike a supersede,
    // no successor stream follows a stop, so the claim would never be freed
    // and other tabs would stay read-only until this one closes.
    this.host.ports.tabs.release(chatId);

    // The turn won't reach its turn-complete on this client (we just
    // aborted the reader), so clear the streaming flag here and persist —
    // otherwise a reload resumes mid-turn and replays the chunks the user
    // explicitly stopped.
    state.isStreaming = false;
    state.turnStart = undefined;
    this.commit(state);
    return true;
  }

  /**
   * Clear the supersede gate armed by a stop. Call this when the stopped
   * turn died without ever writing its `trigger:turn-complete` boundary,
   * otherwise the next turn stays gated forever.
   */
  clearStopGate(): void {
    const state = this.current;
    state.skipToTurnComplete = false;
    state.supersededInputSeq = undefined;
    state.outstandingTurnAbandoned = true;
  }
}

/**
 * Send a custom action chunk (for `chat.agent`'s `actionSchema` /
 * `onAction` hook). An action is an edit: only `hydrateMessages` and
 * `onAction` fire on the agent side, and the returned stream completes
 * with `trigger:turn-complete` once the edit is persisted. When `onAction`
 * returns `chat.turn()` the turn's response follows on the same stream.
 * Per-action `metadata` is merged over the client's `clientData`.
 *
 * Acts on the state `statePromise` resolves to, not on the client's live one: the
 * transport starts the session and hands that start in, so a `setSession` that
 * lands while it resolves does not move the action onto the new session. One async
 * function holds all three awaits, so the action settles on the same microtask
 * turns as the transport's `sendAction` did when it ran them itself. A function,
 * not a client method, because a first send has no session client until the
 * start registers one.
 */
export async function runAction(
  host: SessionCommandHost,
  chatId: string,
  statePromise: Promise<ChatSessionState>,
  action: unknown,
  options?: ChatActionOptions
): Promise<ReadableStream<UIMessageChunk>> {
  const state = await statePromise;
  countTurnSend(state);

  const clientData = host.clientData();
  const wirePayload: ChatTaskWirePayload = {
    chatId,
    trigger: "action" as const,
    action,
    metadata:
      clientData || options?.metadata
        ? { ...(clientData ?? {}), ...(options?.metadata ?? {}) }
        : undefined,
  };

  const body = serializeInputChunk({ kind: "message", payload: wirePayload });
  const partId = crypto.randomUUID();
  const send = (token: string) => host.ports.endpoint.appendInput({ chatId, token, body, partId });

  const inSeq = await host.sendWithEvents(
    chatId,
    "action",
    { partId, bodyBytes: byteLength(body) },
    () => host.callWithAuthRetry(chatId, state, send)
  );

  // Supersede any in-flight reader before subscribing, as `sendMessages` does.
  // Two concurrent readers both write `state.lastEventId` and the slower one can
  // regress the cursor, replaying records on the next reconnect.
  // Registered before the lookup below, so a stop or reconnect in that window
  // finds this action's stream.
  const turnAbort = host.streams.supersede(chatId);

  // Mark streaming + persist so a reload mid-action resumes (reconnectToStream
  // no-ops when the persisted session says isStreaming: false).
  const replacesUnfinished = replacesUnfinishedTurn(state, inSeq);
  state.activeInputSeq = inSeq;
  state.isStreaming = true;
  state.turnStart = sendTurnStart(state, replacesUnfinished);
  state.outstandingTurnAbandoned = false;
  host.notifySessionChange(chatId, state);

  const lookup = linkSignals(options?.abortSignal, turnAbort.signal);
  let located: LocatedTurnStart;
  try {
    located = await host.locateTurnStart(chatId, state, inSeq, lookup.signal);
  } finally {
    lookup.dispose();
  }
  // Same as `sendMessages`: a stop or a newer send already ended this stream.
  if (turnAbort.signal.aborted) return closedStream();

  // Owning action: aborting this send stops the turn the user drives.
  return subscribeToSessionStream(host, state, options?.abortSignal, chatId, {
    streamAbort: turnAbort,
    sinceInSeq: inSeq,
    sendStopOnAbort: true,
    onSettled: options?.onSettled,
    ...located,
    holdUntilBoundary: located.holdUntilBoundary || replacesUnfinished,
  });
}
