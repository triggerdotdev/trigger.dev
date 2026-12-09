import {
  ApiClient,
  apiClientManager,
  SDK_CREDENTIAL_OPERATION_HEADER,
  SDK_CREDENTIAL_REASON_HEADER,
  type ApiClientConfiguration,
} from "@trigger.dev/core/v3";
import { chatSessionTriggerConfig, DEFAULT_BASE_URL } from "./ai-shared.js";
import {
  applySessionClosed,
  ChatSessionClient,
  DEFAULT_STREAM_TIMEOUT_SECONDS,
  isTurnProducingSource,
  locateTurnStart,
  mergeClientMetadata,
  sendWithEvents,
  stopIsCurrentFor,
  turnAttributionOf,
  type ChatSessionState,
  type SendTurnRequest,
  type SessionCommandHost,
  type StartableHost,
  type TranscriptCursor,
  type TurnStartRule,
} from "./chat-session.js";
import {
  appendToSession,
  isSessionClosedError,
  serializeInputChunk,
  sessionClosedError,
  sessionClosedReasonOf,
  type AppendRoute,
  type SessionPorts,
  type StartedSession,
} from "./chat-session-ports.js";
import {
  inEventSeq,
  linkSignals,
  sendCursor,
  type TurnFields,
  type StreamSlots,
} from "./chat-session-stream.js";
import {
  AGENTCHAT_CURSORLESS_TAIL,
  boundaryProofAt,
  drainOutRecordsPage,
  OutRecordsUnsupportedWarning,
  provesTurnStart,
  sessionOutUrl,
  type BoundaryProof,
} from "./chat-turn-reader.js";
import { withResolvedExternalDeploymentId } from "./externalDeploymentId.js";
import type { SessionTriggerConfigInput } from "./sessions.js";
import type { UIMessageChunk } from "ai";
import type {
  ChatBaseURLResolver,
  ChatFetchOverride,
  ChatSessionPersistedState,
  ChatTaskWirePayload,
  ChatTransportEndpointContext,
  ChatTransportEvent,
} from "./chat.js";

/**
 * A server-side session client: credentials captured when it is built, either a
 * secret key or an access token the caller forwards. `accessToken`, `baseURL` and
 * `previewBranch` are named as in core's `ApiClientConfiguration`. Internal until it is exported.
 * @internal
 */
export type ChatSessionClientOptions = {
  chatId: string;
  /** The chat.agent task id. */
  task: string;
  /**
   * A secret key, or a token the caller forwards. Never renewed; nothing falls back to the process-wide key.
   * A secret key can address every session in its environment, so check that your user owns
   * `chatId` before you build a client for it, as with `AgentChat`.
   *
   * `send` and `start` create the session (once per client, as `AgentChat`'s first send does,
   * even for a saved one, unless it is closed), so they need a credential allowed to trigger
   * `task`: a secret key, or a token with trigger access to the task. A session-scoped token
   * (read and write on this chat's session only) is refused at the create, and the send appends
   * nothing. It is enough for `steer` and `stop` on a session that already exists, and for
   * `close` on a client built from, or hydrated with, that session: a fresh client's `close()`
   * returns false without a request.
   */
  accessToken: NonNullable<ApiClientConfiguration["accessToken"]>;
  /** Default: `TRIGGER_API_URL`, else "https://api.trigger.dev", as `AgentChat` resolves it. */
  baseURL?: string | ChatBaseURLResolver;
  fetch?: ChatFetchOverride;
  /** Sent as `x-trigger-branch` on preview environments. */
  previewBranch?: ApiClientConfiguration["previewBranch"];
  clientData?: Record<string, unknown>;
  /**
   * What the chat's runs are triggered with (machine, max duration, idle timeout, pins, ...),
   * as `AgentChat`'s `triggerConfig`. Every session create sends it, and the webapp replaces
   * an existing session's stored config with it, so a client that starts a chat another
   * client created has to carry the same config. The deployment pin is resolved as
   * `sessions.start` resolves it when not given here; `externalDeploymentId: null` opts out.
   */
  triggerConfig?: SessionTriggerConfigInput;
  /** A session saved by an earlier client, to carry on from. */
  session?: ChatSessionPersistedState;
  onEvent?: (event: ChatTransportEvent) => void;
};

/** The latest stream a newer one displaced, with its turn fields as that send found them. */
type Displaced = { stream: AbortController; turn: TurnFields | undefined };

/**
 * The `.out` streams a server client has open, several per chat: a newer send leaves the
 * earlier ones reading their own replies, as `AgentChat` does. The transport's
 * `ActiveStreams` (one per chat) is untouched.
 *
 * Design. Each stream keeps what is its own: its read position, its turn's ownership state
 * and the stop gate it began under (`subscribeToSessionStream`, `parallel`), so a stop
 * armed for one turn never gates another stream, as `AgentChat`'s `stoppedStreamId` and
 * `skipStaleBoundary` keep it. What the session shares (`lastEventId`, `turnStart`,
 * `isStreaming`, `activeInputSeq` and the armed stop) is written by one stream only: the
 * latest registered one (`owns`). A stream reads that once per record, before it calls
 * into app code, and again after the one await in a record (the read-back), so a send that
 * lands during the read-back cannot change who wrote what (a close or a stop aborts the
 * stream first). When the latest
 * ends, no stream owns the session until the next send, so an earlier one never moves the
 * cursor back. A send that registers and then gives way before it reads (`withdraw`) hands
 * the latest place back to the stream it took it from, when that one is still reading, with
 * the turn fields that send wrote over; `sendTurn` puts them back only over its own write.
 * A stop or a close aborts every open stream. A stream is dropped from the set when it
 * ends, and a stop clears the chat's set, so the set holds only open streams.
 */
export class ParallelStreams implements StreamSlots {
  readonly parallel = true as const;
  /**
   * Per chat: its latest stream, and each open stream with the latest one it displaced and
   * that one's turn fields (`supersede`'s `displacedTurn`), which only `withdraw` hands back.
   */
  private readonly chats = new Map<
    string,
    {
      latest: AbortController | undefined;
      open: Map<AbortController, Displaced | undefined>;
    }
  >();
  /** The number `startSend` gave the send a controller was registered for (`supersede`). */
  private readonly sendNumbers = new WeakMap<AbortController, number>();
  private sendsStarted = 0;
  private readonly tabs: Pick<SessionPorts["tabs"], "release">;

  constructor(tabs: Pick<SessionPorts["tabs"], "release">) {
    this.tabs = tabs;
  }

  /**
   * Whether the chat has a stream open. It exists so a test can observe the open set (the
   * leak test): nothing in the client reads it.
   */
  has(chatId: string): boolean {
    return this.chats.has(chatId);
  }

  owns(chatId: string, controller: AbortController): boolean {
    return this.chats.get(chatId)?.latest === controller;
  }

  /** Numbers a turn send as it starts, before its append: a later send gets a higher number. */
  startSend(): number {
    return ++this.sendsStarted;
  }

  /**
   * Whether one of the chat's open streams is a send's numbered after `sendNumber`, the
   * latest or not: an earlier send can take the latest place after a newer send's stream
   * opened, and that stream still reads its turn. A scan of the open set, which holds the
   * chat's concurrent sends.
   */
  heldByLaterSend(chatId: string, sendNumber: number): boolean {
    const open = this.chats.get(chatId)?.open.keys() ?? [];
    for (const controller of open) {
      if ((this.sendNumbers.get(controller) ?? 0) > sendNumber) return true;
    }
    return false;
  }

  /**
   * Makes a new controller the chat's latest stream, for the send `startSend` numbered
   * `sendNumber`, leaving the earlier ones open. `displacedTurn` is kept for the stream it
   * displaces, unread.
   */
  supersede(chatId: string, sendNumber: number, displacedTurn?: TurnFields): AbortController {
    const controller = new AbortController();
    this.sendNumbers.set(controller, sendNumber);
    const chat = this.chats.get(chatId);
    if (chat) {
      chat.open.set(controller, chat.latest && { stream: chat.latest, turn: displacedTurn });
      chat.latest = controller;
    } else {
      this.chats.set(chatId, { latest: controller, open: new Map([[controller, undefined]]) });
    }
    return controller;
  }

  /**
   * Takes out a send's stream that gave way before it read anything, as though it had never
   * registered: the stream it displaced is the latest again while it is still reading, and
   * the method returns that stream's turn fields, which the send wrote over. Otherwise it is
   * `releaseIfOwner`. A stream that ends after reading never hands its place back: its turn
   * came after the displaced one's, so that one would move the cursor back.
   */
  withdraw(chatId: string, controller: AbortController): TurnFields | undefined {
    const chat = this.chats.get(chatId);
    if (!chat) return undefined;
    const displaced = chat.open.get(controller);
    // A stream that displaced this one displaced what this one did, so a later withdraw finds
    // the stream still reading, with its own turn: the turn this one kept is that stream's,
    // not the one it wrote over. A scan of the open set, on a withdraw only.
    for (const [open, before] of chat.open) {
      if (before?.stream === controller) chat.open.set(open, displaced);
    }
    const handsBack =
      chat.latest === controller &&
      displaced !== undefined &&
      chat.open.has(displaced.stream) &&
      !displaced.stream.signal.aborted;
    if (!handsBack) {
      this.releaseIfOwner(chatId, controller);
      return undefined;
    }
    chat.open.delete(controller);
    chat.latest = displaced.stream;
    return displaced.turn;
  }

  /** Takes an ended stream out of the set, and frees the tab claim when it was the latest. */
  releaseIfOwner(chatId: string, controller: AbortController): void {
    const chat = this.chats.get(chatId);
    if (!chat) return;
    chat.open.delete(controller);
    if (chat.latest === controller) {
      chat.latest = undefined;
      this.tabs.release(chatId);
    }
    if (chat.open.size === 0) this.chats.delete(chatId);
  }

  /** Aborts every stream of the chat and forgets them, leaving the tab claim to the caller. */
  abortAndForget(chatId: string): void {
    const chat = this.chats.get(chatId);
    if (!chat) return;
    this.chats.delete(chatId);
    for (const controller of chat.open.keys()) controller.abort();
  }

  abortAll(): void {
    const chats = [...this.chats.values()];
    this.chats.clear();
    for (const chat of chats) for (const controller of chat.open.keys()) controller.abort();
  }
}

/** What a server client's commands, start, sends and `.out` reads ask of its host. */
type ServerCommandHost = SessionCommandHost & StartableHost;

/** The proof a `turn-completed` event gives, its `.in` cursor read strictly (`inEventSeq`). */
function boundaryProofOf(
  event: Extract<ChatTransportEvent, { type: "turn-completed" }>
): BoundaryProof | undefined {
  const inCursor = inEventSeq(event.sessionInEventId);
  return boundaryProofAt(event.lastEventId, Number.isSafeInteger(inCursor) ? inCursor : undefined);
}

/**
 * A client for server code that drives a chat's session with a credential of its
 * own, independent of the process-wide SDK configuration. Its credential and branch
 * come only from the options, and so does its base URL when one is given; without one
 * the base URL is what `AgentChat` resolves (`apiClientManager.baseURL`: `TRIGGER_API_URL` or
 * `configure()`, else the cloud host), read once when the client is built so the key and the
 * host always agree. It holds no state another client reads, and it renews nothing: a 401
 * or 403 is an error for the caller, from the request that was refused. Sends run in
 * parallel, each reading its own reply from its own stream (`ParallelStreams`); `stop` and
 * `close` end them all. The session create goes through `ApiClient`, whose `getHeaders` reads
 * `TRIGGER_V2_REALTIME_STREAMS` and, inside a run, adds the worker's headers, and it
 * uses the global `fetch` (not `options.fetch`), as `AgentChat` does.
 *
 * It does no ownership check. A secret key can read, append to, start and close any session
 * in its environment, so the caller, which knows its user, checks that the user owns the chat
 * before calling, as with `AgentChat`.
 * @internal
 */
export function createChatSessionClient(
  options: ChatSessionClientOptions
): ServerChatSessionClient {
  const { chatId, onEvent } = options;
  const clientData = options.clientData;
  // Fixed with the key, so every request of this client goes to the host it was built for,
  // whatever scope a later call runs in.
  const baseURLOption = options.baseURL ?? apiClientManager.baseURL ?? DEFAULT_BASE_URL;
  // The last turn boundary this client read, with the `.in` cursor it carried: proof of where
  // the agent stood, for the send that follows (`AgentChat`'s `boundaryProof`). Kept per client,
  // not per state: every state is the one server session (fixed chat id and credential).
  let boundaryProof: BoundaryProof | undefined;
  const recordBoundary = (event: ChatTransportEvent) => {
    if (event.type === "turn-completed") boundaryProof = boundaryProofOf(event);
  };
  const emitEvent = (event: ChatTransportEvent) => {
    try {
      onEvent?.(event);
    } catch {
      // observability must never break the chat
    }
  };
  // The path of every event the client emits: its boundary is recorded before `onEvent` runs.
  const handleEvent = (event: ChatTransportEvent) => {
    recordBoundary(event);
    emitEvent(event);
  };
  // Without its trailing slash, as `AgentChat` resolves it: every path the ports and the host
  // build starts with one, and the realtime routes answer `//realtime/…` with a 404. One
  // resolver for both, so no request of this client builds its URL from the untrimmed host.
  const resolveBaseURL: ServerCommandHost["resolveBaseURL"] = (ctx) =>
    (typeof baseURLOption === "function" ? baseURLOption(ctx) : baseURLOption).replace(/\/$/, "");
  const ports = serverSessionPorts({
    taskId: options.task,
    accessToken: options.accessToken,
    previewBranch: options.previewBranch,
    resolveBaseURL,
    fetchOverride: options.fetch,
    clientData: () => clientData,
    triggerConfig: options.triggerConfig,
    emitEvent: handleEvent,
  });
  // `AgentChat`'s reading of a window's unexplained last boundary: an earlier turn's. The
  // lookup itself runs through the app's `fetch` when one is given, as the transport's does:
  // read from the oldest retained record instead, a send can take a trimmed earlier turn's
  // boundary, which carries no cursor, as its own.
  const turnStartRule: TurnStartRule = { cursorlessTail: AGENTCHAT_CURSORLESS_TAIL };
  const outRecordsUnsupported = new OutRecordsUnsupportedWarning(
    "ChatSessionClient",
    "a send without a saved `lastEventId`",
    "Pass the session's `lastEventId` as `session`"
  );
  let lastTurnSend: { messageId?: string; at: number } | undefined;
  // A close the server reports, from a refused append or from a stream. A state the caller has
  // replaced (`hydrate`) is the same server session, since the chat id and credential are fixed,
  // so its close is true of the live state too. It is still neither published nor announced, not
  // when it lands and not by a later commit of that state: that costs one more request, whose own
  // 409 (or the live stream's close) closes the live state.
  const isReplaced = (state: ChatSessionState) => state !== client.state;
  const sessionClosed = (
    state: ChatSessionState,
    reason: string | undefined,
    source: "stream" | "append"
  ) => {
    if (isReplaced(state)) applySessionClosed(state, reason);
    else client.markClosed(reason, source, state);
  };
  const sessionChanged = (state: ChatSessionState) => {
    if (!(state.closed && isReplaced(state))) client.commit(state);
  };

  const host: ServerCommandHost = {
    ports,
    streams: new ParallelStreams(ports.tabs),
    extraHeaders: {},
    streamTimeoutSeconds: DEFAULT_STREAM_TIMEOUT_SECONDS,
    watchMode: false,
    resolveBaseURL,
    fetchClient: (ctx) => ports.fetchClient(ctx),
    sessionState: () => client.state,
    emitEvent: handleEvent,
    turnAttribution: () => turnAttributionOf(lastTurnSend),
    lastSentMessageId: () => lastTurnSend?.messageId,
    notifySessionChange: (_chatId, state) => sessionChanged(state),
    markSessionClosed: (_chatId, state, reason, source) => sessionClosed(state, reason, source),
    steersInjected: (_chatId, state, messageIds) => client.steersInjected(state, messageIds),
    steersTaken: (_chatId, state, inSeqs) => client.steersTaken(state, inSeqs),
    clientData: () => clientData,
    sendWithEvents: (id, source, extras, op, overtaking) =>
      sendWithEvents(
        handleEvent,
        id,
        source,
        extras,
        op,
        isTurnProducingSource(source)
          ? () => {
              if (overtaking?.isOvertaken()) return;
              const previous = lastTurnSend;
              const sent = { messageId: extras.messageId, at: Date.now() };
              lastTurnSend = sent;
              // A send since names its own message; that one stays.
              overtaking?.attributed(() => {
                if (lastTurnSend === sent) lastTurnSend = previous;
              });
            }
          : undefined
      ),
    // No renewal and no recreate: the first refusal is the caller's. A stop written for
    // an aborted send closes the session only while it is still the stop for it.
    async callWithAuthRetry(id, state, op, abortStop) {
      if (state.closed) throw sessionClosedError(id, state.closedReason);
      try {
        return await op(state.publicAccessToken);
      } catch (err) {
        // The server's refusal, not the caller's close: a turn that is running still
        // finishes, so its stream stays open.
        if (isSessionClosedError(err) && (abortStop?.isCurrent() ?? true)) {
          sessionClosed(state, sessionClosedReasonOf(err), "append");
        }
        throw err;
      }
    },
    stopIsCurrent: (id, state) => stopIsCurrentFor(host.sessionState, id, state),
    // Nothing renews a fixed credential: a refused `.out` connection fails with the
    // refusal it got, so its status reaches the caller as it was sent.
    renewSessionToken: (_id, _state, _isCurrent, cause) => Promise.reject(cause),
    // The turn-start lookup and the read-back of a turn a stream dropped, built as the
    // transport's host builds them. The server reader sends the captured credential: it
    // ignores `token` and `renewToken`, so nothing here renews.
    outRecordsPages: (id, state, renewToken) => {
      const readPage = ports.endpoint.outRecordsReader(id);
      return (afterEventId, signal) =>
        readPage({ afterEventId, token: state.publicAccessToken, signal, renewToken });
    },
    // Three rules on top of the transport's lookup, all `AgentChat`'s. A saved cursor says where
    // a reader stopped, not whose turn comes next (a replacement run can answer other messages
    // after it), so unmarked records are held until a boundary says whose they are, unless this
    // client read its own last boundary there, closing the message before this one. A send made
    // while an earlier one of this client is unread is held the same way, whatever the lookup
    // found: that send's reply can still be ahead of this one. And any abort that came before
    // the stream listens is acted on, one during the append included: the record is on `.in`
    // either way, so the stream writes its stop.
    async locateTurnStart(id, state, inSeq, abortSignal, earlierSendUnread, send) {
      // Read before the lookup, which can place a cursor on a state that had none. A send's
      // cursor is the one it registered with (`SendSnapshot`).
      const cursor = sendCursor(state, send?.snapshot);
      const unproven =
        inSeq !== undefined &&
        cursor !== undefined &&
        !provesTurnStart(boundaryProof, cursor, inSeq);
      const located = await locateTurnStart(
        host,
        turnStartRule,
        outRecordsUnsupported,
        id,
        state,
        inSeq,
        abortSignal,
        send
      );
      return {
        ...located,
        holdUntilBoundary: located.holdUntilBoundary || unproven || earlierSendUnread,
        abortedWhileLocating: abortSignal?.aborted === true,
      };
    },
    stopsEarlyAbort: true,
    deliversHeldAtBudget: true,
  };
  const client = new ServerChatSessionClient(chatId, host, options.session);
  return client;
}

/**
 * The client `createChatSessionClient` builds. Its first send starts the session unless it is
 * closed (a send on a closed session is refused locally), and its
 * `close` asks the agent to leave its loop, as `AgentChat`'s `sendMessage` and `close` do. So a
 * send needs a credential allowed to trigger the task, where `steer`, `stop` and `close` need
 * only the session's (`ChatSessionClientOptions.accessToken`).
 * @internal
 */
export class ServerChatSessionClient extends ChatSessionClient<ServerCommandHost> {
  /**
   * Whether this client has a session to close: built from a saved one, or started since it
   * was built or last closed. `AgentChat.close` reads its `started` the same way.
   */
  private started: boolean;
  /** This client's start since it was built or last closed, shared by every caller until it fails. */
  private starting: Promise<ChatSessionState> | undefined;

  constructor(chatId: string, host: ServerCommandHost, session?: ChatSessionPersistedState) {
    super(chatId, host, session ?? { publicAccessToken: "" });
    this.started = session !== undefined;
  }

  /**
   * Starts the session once per client, even one built from a saved session: the create
   * refreshes the stored deployment pin (`sessions.start` is idempotent on the chat id), as
   * `AgentChat`'s first send does. Concurrent callers share it; a failed one is dropped, so
   * the next call tries again. Callable before a send, to preload. Any start that succeeds
   * leaves the client closable, even one that lands after a close: its send still appends,
   * and a new run answers it. On a session the server has closed, it fails with the server's
   * 409, as `AgentChat`'s start does.
   */
  override start(): Promise<ChatSessionState> {
    if (this.starting) return this.starting;
    const starting: Promise<ChatSessionState> = super.start().then(
      (state) => {
        this.started = true;
        return state;
      },
      (error: unknown) => {
        if (this.starting === starting) this.starting = undefined;
        throw error;
      }
    );
    this.starting = starting;
    return starting;
  }

  /** Every state is the one server session (fixed chat id and credential), whatever token it holds. */
  protected override readsCurrentSession(_state: ChatSessionState): boolean {
    return true;
  }

  /**
   * Starts the session first, once per client (`start`), unless it is closed, which the send
   * is refused for without a request. Then sends the turn with the
   * configured `clientData` under its metadata, which the turn's own overrides, as `AgentChat`
   * and the transport send it. The caller's signal reaches the send through a link of its own,
   * undone when the send is over (`onSendEnd`: its stream ended, failed or was cancelled, or
   * the send failed), so a signal reused across sends keeps no listener per send. The
   * listener is kept only while the turn hasn't ended: a stream dropped mid-turn keeps it
   * until the turn ends or the signal aborts.
   */
  override async send(request: SendTurnRequest): Promise<ReadableStream<UIMessageChunk>> {
    // A closed session (a saved one, or a close the server reported) is refused at the
    // append, locally (`callWithAuthRetry`), as every command is: a start would ask the server
    // to create it, and get the create's own 409.
    if (!this.state.closed) await this.start();
    const callerSignal = request.abortSignal;
    const link = callerSignal && linkSignals(callerSignal, new AbortController().signal);
    return super.send({
      ...request,
      content: () => contentWithClientData(request.content(), this.host.clientData()),
      abortSignal: link?.signal,
      onSendEnd: link?.dispose,
    });
  }

  /**
   * Asks the agent to leave its loop: appends a `close` record to `.in`, as `AgentChat.close`
   * does, then ends every stream this client has open (`endForCallerClose`), each parallel
   * send's included, and a send whose append is in flight. The session stays open on the
   * server, and the next send starts it again, answered by a new run. Resolves to false,
   * changing nothing, before the client has a session or when the append fails; closing the
   * session itself is `sessions.close`.
   */
  async close(): Promise<boolean> {
    if (!this.started) return false;
    const state = this.state;
    const chatId = this.chatId;
    const body = serializeInputChunk({
      kind: "message",
      payload: { chatId, trigger: "close" } satisfies ChatTaskWirePayload,
    });
    // One part id for the append, so the server's dedupe sees one close whatever retries it.
    const partId = crypto.randomUUID();
    try {
      await this.host.callWithAuthRetry(chatId, state, (token) =>
        this.host.ports.endpoint.appendInput({ chatId, token, body, partId })
      );
    } catch {
      return false;
    }
    this.started = false;
    this.starting = undefined;
    this.endForCallerClose(state);
    return true;
  }

  /**
   * Restores a saved session, as the constructor does: it leaves the client closable, since
   * the saved session's run may still be in its loop.
   */
  override hydrate(record: ChatSessionPersistedState, cursor?: TranscriptCursor): ChatSessionState {
    // Before the commit `hydrate` makes, so a subscriber that closes on it finds the session.
    this.started = true;
    return super.hydrate(record, cursor);
  }
}

/**
 * What the server ports are built from. The credential and branch come only from
 * here. The default base URL is resolved when the client is built, and the deployment
 * pin follows the process config at create time, as `AgentChat`'s does. Two things
 * outside it stay: the session create goes through
 * `ApiClient`, whose `getHeaders` reads `TRIGGER_V2_REALTIME_STREAMS` and, inside a
 * run, adds the worker's headers; and it uses the global `fetch` (not
 * `fetchOverride`), as `AgentChat`'s `sessions.start` does.
 */
export type ServerSessionHost = {
  taskId: string;
  /**
   * The credential every request carries: a secret key, or a token its caller forwards. A secret
   * key reaches every session in its environment; the ports check no ownership, the caller does.
   */
  accessToken: string;
  /** Sent as `x-trigger-branch` on every request, for a branchable environment. */
  previewBranch: string | undefined;
  /** The host without its trailing slash: every path the ports build starts with one. */
  resolveBaseURL(ctx: ChatTransportEndpointContext): string;
  fetchOverride: ChatFetchOverride | undefined;
  clientData(): Record<string, unknown> | undefined;
  /** What the caller configured for the chat's runs, sent with every session create. */
  triggerConfig?: SessionTriggerConfigInput;
  emitEvent(event: ChatTransportEvent): void;
};

/**
 * The server ports, and the `fetch` a `.out` read goes through. They hold only what a
 * server client's commands, a start and a send's `.out` read reach: no `auth` (nothing
 * renews a fixed credential), and a `wake` and `tabs` with nothing to hear or tell (a
 * server has no page to hide, network event to wake on or other tab).
 */
export type ServerSessionPorts = Pick<SessionPorts, "endpoint" | "starter" | "wake"> & {
  tabs: SessionPorts["tabs"];
  /** A `fetch` for `.out`: each connection takes the captured credential, never a label or a token a stream carried in. */
  fetchClient(ctx: ChatTransportEndpointContext): typeof fetch;
};

/**
 * The ports for server code that drives a chat with a credential of its own. The
 * credential is fixed for the client's life: there is no renewal, so a 401 is an
 * error for the caller, and the session token the client's state carries is never
 * sent. Every request is headed from the captured credential with no network call.
 * Kept in this module, not with the browser ports, so nothing the `/chat` entry
 * imports reaches `ApiClient` or a captured key.
 * @internal
 */
export function serverSessionPorts(host: ServerSessionHost): ServerSessionPorts {
  const { taskId, accessToken, previewBranch, fetchOverride } = host;
  const resolveBaseURL = (ctx: ChatTransportEndpointContext) => host.resolveBaseURL(ctx);
  const credentialHeaders = (): Record<string, string> => ({
    Authorization: `Bearer ${accessToken}`,
    // Without a branch, a caller's own `x-trigger-branch` passes through on `.out`, as it does in `AgentChat`.
    ...(previewBranch ? { "x-trigger-branch": previewBranch } : {}),
  });

  const fetchClient = (ctx: ChatTransportEndpointContext): typeof fetch =>
    ((input, init) => {
      // Re-resolved on every connection, so a label the caller's headers carried
      // (`SDK_CREDENTIAL_*`, from a run's own client) and a token that came in on
      // the stream never reach the server.
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined)
      );
      headers.delete(SDK_CREDENTIAL_OPERATION_HEADER);
      headers.delete(SDK_CREDENTIAL_REASON_HEADER);
      for (const [key, value] of Object.entries(credentialHeaders())) headers.set(key, value);
      const withCredential = { ...init, headers };
      if (!fetchOverride) return fetch(input, withCredential);
      if (typeof input === "string") return fetchOverride(input, withCredential, ctx);
      if (input instanceof URL) return fetchOverride(input.toString(), withCredential, ctx);
      // Request: its url and intrinsic init, with what was given laid over them.
      return fetchOverride(
        input.url,
        { method: input.method, signal: input.signal, ...withCredential },
        ctx
      );
    }) as typeof fetch;

  const appendRoute: AppendRoute = {
    resolveBaseURL,
    fetch: (ctx, url, init) => (fetchOverride ? fetchOverride(url, init, ctx) : fetch(url, init)),
    emitEvent: (event) => host.emitEvent(event),
    headers: (_sessionToken, partId) => ({
      "Content-Type": "application/json",
      ...credentialHeaders(),
      "x-trigger-source": "sdk",
      "X-Part-Id": partId,
    }),
  };

  // One session create per call: the client decides how often it starts
  // (`ServerChatSessionClient.start`).
  const startSession = (chatId: string): Promise<StartedSession> => {
    // The same body `AgentChat` sends through `sessions.start`, pin included: the webapp
    // replaces an existing session's stored config with this one, so leaving a field out
    // would clear it.
    const body = withResolvedExternalDeploymentId({
      type: "chat.agent" as const,
      externalId: chatId,
      taskIdentifier: taskId,
      triggerConfig: chatSessionTriggerConfig({
        chatId,
        clientData: host.clientData(),
        defaults: host.triggerConfig,
      }),
    });
    // Not `apiClientManager.clientOrThrow(config)`: it falls back to the process-wide
    // branch, request options and token refresher for whatever the config leaves out.
    return (
      new ApiClient(resolveBaseURL({ endpoint: "in", chatId }), accessToken, previewBranch)
        .createSession(body)
        // The session token stays behind: every request goes as the captured credential, and a
        // start installs this result in the state whose `persisted` snapshot an app may save,
        // where a live read+write token for the chat that nothing sends has no place.
        .then(({ pendingVersion, isCached }) => ({
          publicAccessToken: "",
          pendingVersion,
          isCached,
        }))
    );
  };

  return {
    endpoint: {
      appendInput: (request) => appendToSession(appendRoute, request),
      outRecordsReader(chatId) {
        const ctx: ChatTransportEndpointContext = { endpoint: "out", chatId };
        const outUrl = sessionOutUrl(resolveBaseURL(ctx), chatId);
        const readThrough = fetchClient(ctx);
        // No `renewHeaders`: a refused page fails like any other refusal.
        return ({ afterEventId, signal }) =>
          drainOutRecordsPage({
            outUrl,
            afterEventId,
            headers: { ...credentialHeaders(), "x-trigger-source": "sdk" },
            signal,
            fetchClient: readThrough,
          });
      },
    },
    starter: { start: startSession },
    wake: { listen: () => () => {} },
    tabs: { release: () => {}, broadcastSession: () => {} },
    fetchClient,
  };
}

/** The turn's content with its metadata merged over `clientData` (`mergeClientMetadata`). */
function contentWithClientData(
  content: ReturnType<SendTurnRequest["content"]>,
  clientData: Record<string, unknown> | undefined
): ReturnType<SendTurnRequest["content"]> {
  const metadata = mergeClientMetadata(
    clientData,
    content.wirePayload.metadata as Record<string, unknown> | undefined
  );
  return metadata ? { ...content, wirePayload: { ...content.wirePayload, metadata } } : content;
}
