import type { ChatSessionPersistedState } from "./chat.js";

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
 * a session change, never per chunk: the cursor advances on every record, and a
 * snapshot that followed it would re-render every bound view once per chunk.
 */
export type ChatSessionSnapshot = {
  readonly chatId: string;
  readonly persisted: ChatSessionPersistedState;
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
 * One chat's session state: the live internal record the transport reads and
 * writes as records arrive, and a snapshot of it that changes only on `commit`.
 */
export class ChatSessionClient {
  private current: ChatSessionState;
  private snapshot: ChatSessionSnapshot;
  private readonly listeners = new Set<() => void>();

  constructor(
    readonly chatId: string,
    record: ChatSessionPersistedState,
    cursor?: TranscriptCursor
  ) {
    this.current = stateFromRecord(record, cursor);
    this.snapshot = { chatId, persisted: persistedStateOf(this.current) };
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

  /** Calls `onChange` at each `commit`; returns the unsubscribe. */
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
    this.current = hydrated;
    this.commit();
    return hydrated;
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
    this.snapshot = { chatId: this.chatId, persisted: persistedStateOf(state) };
    for (const listener of [...this.listeners]) listener();
  }
}
