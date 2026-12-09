import type { UIMessage, UIMessageChunk } from "ai";
import { NO_STEERS, PendingSteers } from "./chat-pending-steers.js";
import { byteLength, serializeInputChunk, type SessionPorts } from "./chat-session-ports.js";
import {
  closedStream,
  isSendStopArmed,
  linkSignals,
  once,
  sendCursor,
  sendSnapshotOf,
  subscribeToSessionStream,
  type LocatedTurnStart,
  type SendSnapshot,
  type SessionStreamHost,
  type TurnFields,
} from "./chat-session-stream.js";
import { hasUnreadSend, searchTurnStart, type CursorlessTailBoundary } from "./chat-turn-reader.js";
import type {
  ChatActionOptions,
  ChatSessionPersistedState,
  ChatTaskWirePayload,
  ChatTransportEvent,
  ChatTransportSendSource,
} from "./chat.js";

/** How long a `.out` subscription may stay connected, in seconds, unless the client says otherwise. */
export const DEFAULT_STREAM_TIMEOUT_SECONDS = 120;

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
  /**
   * Set when this client's own start created the session, so nothing was on `.out`
   * before its first send. Not persisted, and only a server client's start sets it.
   */
  outStartedEmpty?: boolean;
  /** Set once the outstanding turn is declared dead: a later stop must not gate the next turn on it. */
  outstandingTurnAbandoned?: boolean;
  /**
   * How many of the caller's own closes (a server client's `close`) have landed on this
   * session. Only ever goes up, and not persisted: a send compares it across its append to
   * know whether the caller closed the session under it. A close the client only learned of
   * (a refused append, the stream's boundary) is `closed`, and does not count here.
   */
  callerCloses?: number;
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
function countTurnSend(state: ChatSessionState): void {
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
function replacesUnfinishedTurn(state: ChatSessionState, inSeq: number | undefined): boolean {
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
function sendTurnStart(
  state: ChatSessionState,
  replacesUnfinished: boolean
): { lastEventId: string | undefined } {
  return { lastEventId: replacesUnfinished ? undefined : state.lastEventId };
}

/** Whether a send's source starts a turn the agent answers (a steer or a stop does not). */
export function isTurnProducingSource(source: ChatTransportSendSource): boolean {
  return source === "submit-message" || source === "regenerate-message" || source === "head-start";
}

/** Attribution fields for response-side events, from the chat's last turn-producing send. */
export function turnAttributionOf(lastSend: { messageId?: string; at: number } | undefined): {
  messageId?: string;
  sinceSendMs?: number;
} {
  if (!lastSend) return {};
  return { messageId: lastSend.messageId, sinceSendMs: Date.now() - lastSend.at };
}

/**
 * For a stop written now, which waits on a token renewal that nobody waits for
 * and so must not fire into a later turn. Returns `isCurrent`: whether the
 * session is still the one it was written for and no send has begun since,
 * whatever that send's outcome. A stop that gives up when it should not is the
 * safe side; one that goes out after a send that landed cancels that turn's reply.
 */
export function stopIsCurrentFor(
  sessionState: (chatId: string) => ChatSessionState | undefined,
  chatId: string,
  state: ChatSessionState
): () => boolean {
  const recorded = state.turnSends ?? 0;
  return () => sessionState(chatId) === state && (state.turnSends ?? 0) === recorded;
}

/** What the turn-start lookup reads from the client that runs it. */
type TurnStartLookupHost = Pick<
  SessionStreamHost,
  "outRecordsPages" | "renewSessionToken" | "sessionState" | "notifySessionChange" | "streams"
>;

/** The rule a client's turn-start lookup follows, where the transport and `AgentChat` differ. */
export type TurnStartRule = {
  /** Whose a window's unexplained last boundary is (`searchTurnStart`). */
  cursorlessTail: CursorlessTailBoundary;
};

/** The transport's: a window's unexplained last boundary is the send's own. */
export const TRANSPORT_TURN_START: TurnStartRule = { cursorlessTail: "own" };

/**
 * The send a turn-start lookup runs for, where streams run in parallel: its stream, the turn
 * fields it wrote, and the cursor and stop gate it registered with (`sendTurn`). The transport
 * passes none.
 */
type LookupSend = { stream: AbortController; turn: TurnFields; snapshot: SendSnapshot };

/**
 * A send, action or reconnect with no `.out` cursor reads from the oldest
 * retained record, so the previous turn's chunks would reach the UI ahead of
 * the turn it asked for. Find where that turn starts (`searchTurnStart` in
 * `chat-turn-reader.ts`, shared with `AgentChat`): a cursor it finds becomes
 * the session's and the turn's resume point, and `holdUntilBoundary` means the
 * stream must hold chunks no turn marker claims until a boundary says whose
 * they are.
 *
 * The lookup is one bounded `GET .../out/records` per cursorless send, with the
 * session's own token and `fetch` override, and never per chunk. `async` with the
 * search's own await, so a wrapper that returns this promise keeps the caller's
 * microtask turns. Where streams run in parallel the session's cursor and resume point are
 * the latest stream's (`StreamSlots.owns`): a cursor found for a `send` another has displaced
 * is its stream's alone (`startCursor`), and one it writes is the send's own write.
 */
export async function locateTurnStart(
  host: TurnStartLookupHost,
  rule: TurnStartRule,
  outRecordsUnsupported: { warnOnce(): void },
  chatId: string,
  state: ChatSessionState,
  inSeq: number | undefined,
  abortSignal: AbortSignal | undefined,
  send?: LookupSend
): Promise<LocatedTurnStart> {
  // A function, so the check after the lookup isn't narrowed by the one before it.
  const isAborted = () => abortSignal?.aborted === true;
  const abortedBefore = isAborted();
  const found = await findTurnStart(
    host,
    rule,
    outRecordsUnsupported,
    chatId,
    state,
    inSeq,
    abortSignal,
    send
  );
  return { ...found, abortedWhileLocating: !abortedBefore && isAborted() };
}

/**
 * `startCursor` is where a stream that holds starts reading. It is not the
 * session's cursor: that is persisted, and a reload restoring a cursor skips
 * the lookup and so the hold, delivering an earlier message's unmarked answer.
 * The state catches up once the held chunks are placed. It is also where the
 * stream of a send another has displaced starts (`locateTurnStart`). A `send` reads the
 * cursor and stop gate of its snapshot (`SendSnapshot`), never the session's live ones, and
 * a cursor its lookup writes is its stream's `startCursor` too.
 */
async function findTurnStart(
  host: TurnStartLookupHost,
  rule: TurnStartRule,
  outRecordsUnsupported: { warnOnce(): void },
  chatId: string,
  state: ChatSessionState,
  inSeq: number | undefined,
  abortSignal: AbortSignal | undefined,
  send: LookupSend | undefined
): Promise<{ holdUntilBoundary: boolean; startCursor: string | undefined }> {
  const noCursor = (holdUntilBoundary: boolean) => ({
    holdUntilBoundary,
    startCursor: undefined,
  });
  const cursor = sendCursor(state, send?.snapshot);
  const isStopOutstanding = () => isSendStopArmed(state, send?.snapshot);
  if (inSeq === undefined || cursor !== undefined) return noCursor(false);
  // The session was created by this client's own start and this is its first send: nothing
  // earlier exists. A later send with no cursor (made before the first reply was read)
  // cannot tell the first turn's unmarked reply from its own, so it looks.
  if (state.outStartedEmpty && state.turnSends === 1) return noCursor(false);
  // A stop is outstanding: the stream skips records up to the stopped turn's
  // boundary, which is only right when it reads from before that boundary. A
  // cursor past it would have the gate swallow this turn instead.
  if (isStopOutstanding()) return noCursor(true);

  // The client's rule (`TurnStartRule.cursorlessTail`) says whose a window ending on a
  // boundary no cursor or marker places is. The transport takes it as the turn's own: a
  // reconnect resumes a turn sent before the page closed, which may have ended since, and
  // a send's reply may already be on `.out`. `AgentChat` takes it as an earlier turn's.
  const found = await searchTurnStart(
    inSeq,
    abortSignal,
    host.outRecordsPages(chatId, state, () =>
      host.renewSessionToken(
        chatId,
        state,
        () => abortSignal?.aborted !== true && host.sessionState(chatId) === state
      )
    ),
    rule.cursorlessTail
  );
  // A stop can land while the lookup is in flight; a caller abort is the same,
  // the stream posts the stop for it. A `send`'s stop gate is its snapshot's, so a stop a
  // newer send arms meanwhile is that send's, and only this send's own abort counts.
  if (isStopOutstanding() || abortSignal?.aborted) return noCursor(true);
  if (found.kind === "unsupported") {
    outRecordsUnsupported.warnOnce();
    return noCursor(true);
  }
  if (found.kind === "failed") return noCursor(true);
  if (found.hold) {
    return { holdUntilBoundary: true, startCursor: found.cursor?.toString() };
  }
  if (found.cursor === undefined) return noCursor(false);
  // A newer send's stream holds the session, and may have read further: this send's stream
  // starts at its turn alone.
  if (send && !host.streams.owns(chatId, send.stream)) {
    return { holdUntilBoundary: false, startCursor: String(found.cursor) };
  }
  state.lastEventId = String(found.cursor);
  // The turn's resume point moves with it: a reload mid-turn starts here, not
  // from the window start.
  if (state.turnStart) {
    state.turnStart = { lastEventId: state.lastEventId };
    if (send) send.turn.turnStart = state.turnStart;
  }
  host.notifySessionChange(chatId, state);
  // A `send`'s snapshot predates this cursor, so its stream is told to start here.
  return { holdUntilBoundary: false, startCursor: send ? state.lastEventId : undefined };
}

/**
 * A turn send's question to its host, once its append lands: has a newer send's stream
 * overtaken it? The send itself decides by asking again just before it takes the stream
 * (and, where streams run in parallel, again before it reads its reply), since an abort or a
 * newer stream can land after the host asked.
 */
type SendOvertaking = {
  /** Whether this send, aborted, ends because a newer send's stream holds the chat's. */
  isOvertaken(): boolean;
  /**
   * Called by a host that named this send's message on the reply's events, with how to
   * name the one it named before again, for a send overtaken after the host asked.
   */
  attributed(undo: () => void): void;
};

/**
 * What the session's commands read from the transport that owns the client, on top
 * of what its `.out` read loop does. Read live on each call.
 */
export type SessionCommandHost = SessionStreamHost & {
  /** The transport's `clientData`, merged under a send's own metadata. */
  clientData(): Record<string, unknown> | undefined;
  /**
   * Runs a send op, emitting its terminal `message-sent` / `message-send-failed` event.
   * Once a turn send's op lands, its message becomes the one the reply's events name, unless
   * `overtaking` says a newer send's stream holds the chat's: that send ends there, and the
   * reply on that stream is the newer send's. Only a host with `stopsEarlyAbort` ends a send
   * that way, so a host without it can ignore `overtaking`.
   */
  sendWithEvents<T>(
    chatId: string,
    source: ChatTransportSendSource,
    extras: { messageId?: string; partId?: string; bodyBytes?: number },
    op: () => Promise<T>,
    overtaking?: SendOvertaking
  ): Promise<T>;
  /**
   * Finds where the turn a send opened starts on `.out`, when the session has no cursor.
   * `earlierSendUnread` is `hasUnreadSend`, read before the send recorded its own `.in` seq;
   * `send` as `locateTurnStart`'s.
   */
  locateTurnStart(
    chatId: string,
    state: ChatSessionState,
    inSeq: number | undefined,
    abortSignal: AbortSignal | undefined,
    earlierSendUnread: boolean,
    send?: LookupSend
  ): Promise<LocatedTurnStart>;
  /**
   * Whether a send aborted before its stream listens, during its append included, writes its
   * stop (the server host's `locateTurnStart` reports any such abort). The transport writes
   * none for an abort before its lookup, and leaves this unset.
   */
  stopsEarlyAbort?: boolean;
};

/**
 * What the client's own commands (`steer`, `stop`, a close) read from the
 * host that owns it: a server client is built on this much, a transport's
 * `SessionCommandHost` is more.
 */
export type ClientCommandHost = Pick<
  SessionCommandHost,
  "clientData" | "sendWithEvents" | "callWithAuthRetry" | "streams" | "emitEvent"
> & {
  ports: {
    endpoint: SessionCommandHost["ports"]["endpoint"];
    tabs: Pick<SessionCommandHost["ports"]["tabs"], "release">;
  };
};

/** A host that can also start the session: what `start` reads on top of the commands. */
export type StartableHost = ClientCommandHost & { ports: { starter: SessionPorts["starter"] } };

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
export class ChatSessionClient<H extends ClientCommandHost = ClientCommandHost> {
  private current: ChatSessionState;
  private snapshot: ChatSessionSnapshot;
  private readonly listeners = new Set<() => void>();
  private readonly steers = new PendingSteers((ids) => this.pendingSteersChanged(ids));

  constructor(
    readonly chatId: string,
    protected readonly host: H,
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
  private sessionClosed(state: ChatSessionState): void {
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
  protected readsCurrentSession(state: ChatSessionState): boolean {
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

    const wirePayload: ChatTaskWirePayload = {
      message,
      chatId,
      trigger: "submit-message" as const,
      metadata: mergeClientMetadata(this.host.clientData(), metadata),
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
   *
   * Where streams run in parallel each keeps the gate it began under, so this frees only
   * the streams that start after it.
   */
  clearStopGate(): void {
    const state = this.current;
    state.skipToTurnComplete = false;
    state.supersededInputSeq = undefined;
    state.outstandingTurnAbandoned = true;
  }

  /**
   * Sends a turn on the state the client holds now: appends it to `.in`, then supersedes
   * any reader, marks the session streaming and subscribes to the reply. Only on a client
   * whose host reads the `.out` stream (a transport's, or a server client's), as
   * `sendTurn` does for a first send.
   */
  send(
    this: ChatSessionClient<SessionCommandHost>,
    request: SendTurnRequest
  ): Promise<ReadableStream<UIMessageChunk>> {
    return sendTurn(this.host, this.chatId, Promise.resolve(this.current), request);
  }

  /**
   * Starts the chat's session through the host's starter and keeps the token it
   * returns on the state the client holds, which keeps its cursor: a client built from
   * a saved session carries on from it. This method does not memoise the create: for a
   * transport, its starter port shares one create between concurrent callers and keeps it;
   * for a server client, `ServerChatSessionClient.start` does, until the client's close (a
   * failed one is kept by neither). A call that gets the token the state already has changes
   * nothing and tells no subscriber.
   */
  start(this: ChatSessionClient<StartableHost>): Promise<ChatSessionState> {
    return startSession(this.host, this.chatId, (record, createdHere) =>
      this.installStarted(record, createdHere)
    );
  }

  private installStarted(
    record: ChatSessionPersistedState,
    createdHere: boolean
  ): ChatSessionState {
    const state = this.current;
    if (createdHere) state.outStartedEmpty = true;
    if (state.publicAccessToken !== record.publicAccessToken) {
      state.publicAccessToken = record.publicAccessToken;
      this.commit(state);
    }
    return state;
  }

  /**
   * What the caller's own close does to the client once its record has landed on `state`:
   * the agent leaves its loop, so every stream open now ends, and so does a send whose
   * append is in flight (`callerCloses`); nothing is streaming, and no steer stays listed
   * for a turn that will not come. The session is not marked closed: the server keeps it
   * open, and a later send carries on. (A close the session learns of, from a refused
   * append or from the stream, is `markClosed`, which leaves the stream alone: a turn
   * running when the server decides the close still finishes.)
   */
  protected endForCallerClose(state: ChatSessionState): void {
    state.callerCloses = (state.callerCloses ?? 0) + 1;
    this.host.streams.abortAndForget(this.chatId);
    this.host.ports.tabs.release(this.chatId);
    state.isStreaming = false;
    state.turnStart = undefined;
    this.sessionClosed(state);
    this.commit(state);
  }

  /**
   * Flips a session to closed, terminally, and tells the subscribers and the tab
   * coordinator once; a session closed already changes nothing. It aborts no stream.
   * Outside watch mode, the transport's one stream stops reconnecting, since
   * `applySessionClosed` clears its streaming flag. A parallel stream with its own turn open reconnects to read that
   * turn's tail and end, which is where the close settles. `state` is the caller's own,
   * so a send or a stream that outlives a `hydrate` closes the one it was using.
   * @internal
   */
  markClosed(
    reason: string | undefined,
    source: "stream" | "append",
    state: ChatSessionState = this.current
  ): void {
    if (!applySessionClosed(state, reason)) return;

    // Before the commit below, so the subscribers hear of the close and the dropped steers once.
    this.sessionClosed(state);
    this.host.emitEvent({
      type: "session-closed",
      chatId: this.chatId,
      timestamp: Date.now(),
      ...(reason ? { reason } : {}),
      source,
    });
    this.commit(state);
    this.host.ports.tabs.release(this.chatId);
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
 * Not `async`: `sendTurn` holds the awaits, and this returns its promise as it is.
 */
export function runAction(
  host: SessionCommandHost,
  chatId: string,
  statePromise: Promise<ChatSessionState>,
  action: unknown,
  options?: ChatActionOptions
): Promise<ReadableStream<UIMessageChunk>> {
  return sendTurn(host, chatId, statePromise, {
    source: "action",
    content: () => ({
      wirePayload: {
        chatId,
        trigger: "action" as const,
        action,
        metadata: mergeClientMetadata(host.clientData(), options?.metadata),
      },
      eventExtras: {},
    }),
    abortSignal: options?.abortSignal,
    onSettled: options?.onSettled,
  });
}

/** What a turn send (a message, a regeneration or an action) puts in its `.in` record and its events. */
export type SendTurnRequest = {
  /** The `message-sent` / `message-send-failed` event's source. */
  source: ChatTransportSendSource;
  /**
   * The record's payload and the event fields beyond the part id and size (a
   * message's id), read once the session state is known and the send is counted. A
   * function so a value read live (`clientData`, the caller's messages) is read at that
   * point, as the sends always did; one built earlier is just returned.
   */
  content: () => { wirePayload: ChatTaskWirePayload; eventExtras: { messageId?: string } };
  abortSignal: AbortSignal | undefined;
  onSettled?: ChatActionOptions["onSettled"];
  /**
   * Called once when the send is over: its stream ended, failed or was cancelled, or the
   * send handed back a closed stream or threw. Called inline, so a send without it runs as
   * if there were none. The stream reads `.out` whether or not its consumer does, so one
   * dropped mid-turn ends, and calls this, when the turn ends or the signal aborts.
   */
  onSendEnd?: () => void;
};

/**
 * The steps every turn send shares: append the record to `.in`, supersede any
 * in-flight reader, mark the session streaming, find where the turn starts on `.out`
 * and subscribe to the reply.
 *
 * Acts on the state `statePromise` resolves to, not on the client's live one: the
 * transport starts the session and hands that start in, so a `setSession` that
 * lands while it resolves does not move the send onto the new session. One async
 * function holds all three awaits, so a send settles on the same microtask turns
 * as when the transport ran them itself. A function beside the client's `send`
 * because a first send has no session client until the start registers one.
 */
export async function sendTurn(
  host: SessionCommandHost,
  chatId: string,
  statePromise: Promise<ChatSessionState>,
  request: SendTurnRequest
): Promise<ReadableStream<UIMessageChunk>> {
  // `onSendEnd` runs here for a send that ends without a stream, else when the stream that
  // `subscribeToSessionStream` hands back ends. `once` keeps any end hook to one call on every
  // exit path.
  const onSendEnd = once(request.onSendEnd);
  const endedWithoutStream = () => {
    onSendEnd?.();
    return closedStream();
  };
  try {
    const state = await statePromise;
    countTurnSend(state);
    const sendNumber = host.streams.startSend();

    const { wirePayload, eventExtras } = request.content();
    const body = serializeInputChunk({ kind: "message", payload: wirePayload });
    // Generated outside the closure so auth-retries reuse the same part id
    // and the server-side dedupe sees one logical append.
    const partId = crypto.randomUUID();
    const send = (token: string) =>
      host.ports.endpoint.appendInput({ chatId, token, body, partId });
    const callerClosesAtSend = state.callerCloses ?? 0;
    // Read live each time: the host asks when the append lands, to know whose message the
    // reply's events name, and the guards below ask again at their own points.
    const isOvertaken = () =>
      Boolean(
        host.stopsEarlyAbort &&
        request.abortSignal?.aborted &&
        host.streams.heldByLaterSend(chatId, sendNumber)
      );
    let undoAttribution: (() => void) | undefined;

    const inSeq = await host.sendWithEvents(
      chatId,
      request.source,
      { ...eventExtras, partId, bodyBytes: byteLength(body) },
      () => host.callWithAuthRetry(chatId, state, send),
      { isOvertaken, attributed: (undo) => (undoAttribution = undo) }
    );

    // The caller's close landed while the append was in flight: it ended the streams open
    // then, and this send had none yet, so it registers none and marks nothing streaming. A
    // close the client only learned of leaves it alone: the record landed, so the agent
    // answers it, as it does for a turn already running. A transport never counts one.
    if ((state.callerCloses ?? 0) !== callerClosesAtSend) return endedWithoutStream();

    // Where streams run in parallel this send's events are credited to this send, not to the
    // latest one by the time they fire. Taken before anything else can run: a newer send's
    // append can land while this one resumes. An action produces no turn of its own to credit.
    const ownSend =
      host.streams.parallel && isTurnProducingSource(request.source)
        ? { messageId: eventExtras.messageId, at: Date.now() }
        : undefined;

    // Aborted during the append, and a newer send's stream already holds the chat's stream
    // (or, where streams run in parallel, has one open): this spares the newer send's reader
    // and turn. Taking the stream would end its reader, and this send's stop
    // (`stopsEarlyAbort`) would cancel whichever turn is running, which can be the newer one;
    // a parallel stream's stop reaches that turn too. The cost: when this send's record
    // landed first, its own turn now runs to its end unstopped. This send ends with neither.
    // A newer send that has only started, failed, or is a steer holds no stream, so this
    // send's turn is still the one running and its stop is still owed. The streams are the
    // host's, so a `hydrate` since does not hide the newer send. An abort, or the newer
    // send's stream, can land after the host named this send's message on the reply's events
    // (from a `message-sent` handler, say): the reply is the newer send's, so its message is
    // named again.
    if (isOvertaken()) {
      undoAttribution?.();
      return endedWithoutStream();
    }

    // The new turn supersedes any in-flight reader, and registers its own controller
    // now: two concurrent readers both write `state.lastEventId` and the slower one can
    // regress the cursor, and the lookup below can take seconds, so a stop or a
    // reconnect in that window must find this turn, not an empty slot. Where streams run in
    // parallel the stream it displaces reads on, and keeps the turn fields written below.
    const turnAbort = host.streams.supersede(
      chatId,
      sendNumber,
      host.streams.parallel ? turnFieldsOf(state) : undefined
    );

    // Read before `activeInputSeq` is overwritten below. Mark streaming + persist so a
    // reload mid-turn resumes (reconnectToStream no-ops when the persisted session says
    // isStreaming: false). Where streams run in parallel the send keeps the fields it wrote,
    // as one object, for a withdraw to compare (`withdrawSendStream`); the transport keeps
    // none.
    const replacesUnfinished = replacesUnfinishedTurn(state, inSeq);
    const earlierSendUnread = hasUnreadSend(state);
    state.activeInputSeq = inSeq;
    state.isStreaming = true;
    state.turnStart = sendTurnStart(state, replacesUnfinished);
    state.outstandingTurnAbandoned = false;
    const ownTurn = host.streams.parallel ? turnFieldsOf(state) : undefined;
    // Taken as the send registers, before any await: its lookup and its stream read these.
    const snapshot = host.streams.parallel ? sendSnapshotOf(state) : undefined;
    try {
      host.notifySessionChange(chatId, state);

      const lookup = linkSignals(request.abortSignal, turnAbort.signal);
      let located: LocatedTurnStart;
      try {
        located = await host.locateTurnStart(
          chatId,
          state,
          inSeq,
          lookup.signal,
          earlierSendUnread,
          ownTurn && snapshot && { stream: turnAbort, turn: ownTurn, snapshot }
        );
      } finally {
        lookup.dispose();
      }
      // A stop, or a newer send, ended this turn's stream during the lookup. The
      // stream was unregistered then, and the new owner holds the entry and the tab
      // claim: subscribing would take them back.
      if (turnAbort.signal.aborted) return endedWithoutStream();
      // Where streams run in parallel a newer send leaves this one registered, so the rule
      // above is read again: a newer send's stream may have opened during the lookup, and this
      // aborted send's stop would reach its turn. On a chat's one slot that newer send ended
      // this stream, caught just above. The newer send's message stays named, as above.
      if (isOvertaken()) {
        undoAttribution?.();
        withdrawSendStream(host, chatId, state, turnAbort, ownTurn);
        return endedWithoutStream();
      }

      // Owning turn: aborting this send stops the turn the user drives.
      return subscribeToSessionStream(host, state, request.abortSignal, chatId, {
        streamAbort: turnAbort,
        sinceInSeq: inSeq,
        attribution: ownSend && (() => turnAttributionOf(ownSend)),
        sendStopOnAbort: true,
        onSettled: request.onSettled,
        onEnd: onSendEnd,
        ...located,
        holdUntilBoundary: located.holdUntilBoundary || replacesUnfinished,
        snapshot,
      });
    } catch (error) {
      // No stream will read for this send, and nothing else frees what it registered. A
      // chat's one slot is replaced by the next send; where streams run in parallel the open
      // set would hold this one until a stop or a close, once per failed send, and a stream
      // it displaced would read its turn without writing the session. A throw from the
      // hand-back's own notify still reaches the `catch` below, which ends the send.
      if (host.streams.parallel) withdrawSendStream(host, chatId, state, turnAbort, ownTurn);
      throw error;
    }
  } catch (error) {
    onSendEnd?.();
    throw error;
  }
}

/**
 * The session's turn fields as one object, every one of them (`satisfies`, so a field added
 * to `TurnFields` is a compile error here): those a send is about to write over
 * (`StreamSlots.supersede`), and those it wrote, for a withdraw to compare.
 */
function turnFieldsOf(state: ChatSessionState): TurnFields {
  return {
    activeInputSeq: state.activeInputSeq,
    isStreaming: state.isStreaming,
    turnStart: state.turnStart,
    outstandingTurnAbandoned: state.outstandingTurnAbandoned,
  } satisfies Record<keyof TurnFields, unknown>;
}

/**
 * Takes out the stream of a send that gave way before it read. Where streams run in parallel
 * the stream it displaced can be the latest again (`StreamSlots.withdraw`), and gets back its
 * turn fields, so it writes its own turn's end. Only while each of them still holds what this
 * send wrote: anything that wrote over them since (a close the client learned of, a
 * `clearStopGate`, a stop) is newer than both turns, and putting the displaced turn back
 * would undo it. That stream is the latest either way, and its own boundary ends its turn.
 * A session closed before this send wrote is not skipped: the displaced fields are the ones
 * the close cleared, where this send's would leave a closed session streaming. `ownTurn` is
 * what this send wrote (`turnFieldsOf`), a start its lookup moved included.
 */
function withdrawSendStream(
  host: SessionCommandHost,
  chatId: string,
  state: ChatSessionState,
  stream: AbortController,
  ownTurn: TurnFields | undefined
): void {
  if (!host.streams.withdraw || !ownTurn) {
    host.streams.releaseIfOwner(chatId, stream);
    return;
  }
  const displacedTurn = host.streams.withdraw(chatId, stream);
  const isOwnWrite = (Object.keys(ownTurn) as Array<keyof TurnFields>).every(
    (field) => state[field] === ownTurn[field]
  );
  if (!displacedTurn || !isOwnWrite) return;
  Object.assign(state, displacedTurn);
  host.notifySessionChange(chatId, state);
}

/**
 * A send's metadata: the client's `clientData` with the send's own `metadata` over it, which
 * wins on a shared key. `undefined` when there is neither.
 */
export function mergeClientMetadata(
  clientData: Record<string, unknown> | undefined,
  metadata: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  return clientData || metadata ? { ...clientData, ...metadata } : undefined;
}

/**
 * Starts a chat's session through the starter port and hands the record to `install`,
 * which registers it and returns the state it installed, with whether this start created
 * the session (the create said it did not find one). `async` with the start's own
 * await and `install` in the same continuation, so a wrapper that returns this promise
 * keeps the caller's microtask turns.
 */
export async function startSession(
  host: Pick<SessionCommandHost, "emitEvent"> & { ports: Pick<SessionPorts, "starter"> },
  chatId: string,
  install: (record: ChatSessionPersistedState, createdHere: boolean) => ChatSessionState
): Promise<ChatSessionState> {
  const { publicAccessToken, pendingVersion, isCached } = await host.ports.starter.start(chatId);

  if (pendingVersion) {
    host.emitEvent({
      type: "run-pending-version",
      chatId,
      timestamp: Date.now(),
      source: "start",
    });
  }

  return install({ publicAccessToken, isStreaming: false }, isCached === false);
}

/**
 * The session start in flight for each chat, so concurrent callers (a preload and a
 * first send, two tabs of one transport) share one start instead of each creating one.
 */
export class PendingStarts {
  private readonly inflight = new Map<string, Promise<ChatSessionState>>();

  /** The start in flight for `chatId`, or the one `begin` makes now and every caller joins until it settles. */
  run(chatId: string, begin: () => Promise<ChatSessionState>): Promise<ChatSessionState> {
    const inflight = this.inflight.get(chatId);
    if (inflight) return inflight;
    const promise = begin().finally(() => {
      this.inflight.delete(chatId);
    });
    this.inflight.set(chatId, promise);
    return promise;
  }
}
