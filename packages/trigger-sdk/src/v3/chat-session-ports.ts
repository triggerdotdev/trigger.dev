import { appendedInSeq } from "./ai-shared.js";
import { drainOutRecordsPage, sessionOutUrl } from "./chat-turn-reader.js";
import type {
  AccessTokenParams,
  ChatInputChunk,
  ChatTransportEndpointContext,
  ChatTransportEvent,
  StartSessionParams,
  StartSessionResult,
} from "./chat.js";

/** Where a session's `.in` records go: builds and issues the append request. */
type SessionEndpointPort = {
  /**
   * Appends one serialized record and resolves to its `.in` seq, for correlating the
   * reply to this send (undefined from older webapps or a lost idempotency claim).
   * A refusal rejects with a `TriggerApiError`-shaped error carrying `status` and,
   * when the server sent them, `code` and `closedReason`. `partId` is the
   * idempotency key: the same id on a retry cannot write the record twice.
   */
  appendInput(request: {
    chatId: string;
    token: string;
    body: string;
    partId?: string;
  }): Promise<number | undefined>;
  /**
   * A reader of the chat's `.out/records` pages, for the turn-start lookup and the
   * read-back of a dropped turn. It resolves the base URL once, when called, and
   * reaches the endpoint through the host's `fetch` override as it stands on each
   * page. A page that is refused for its token renews once through `renewToken`
   * (undefined when the caller is no longer current), bounded by the read's
   * `signal` and the turn-start deadline. The token is the caller's, per page.
   */
  outRecordsReader(
    chatId: string
  ): (page: {
    afterEventId: string | undefined;
    token: string;
    signal: AbortSignal;
    renewToken: () => Promise<string | undefined>;
  }) => ReturnType<typeof drainOutRecordsPage>;
};

/**
 * What a start gives back: the host's `StartSessionResult`, and with it whether the create
 * found a session that already existed. Only the server ports say (`isCached`): a browser
 * host's `startSession` is the app's own and tells nothing of it.
 */
export type StartedSession = StartSessionResult & { isCached?: boolean };

/** Where a new session comes from: the host's `startSession`. */
type SessionStarterPort = {
  /**
   * Starts the chat's session through the host's `startSession`. Throws
   * synchronously when the host has none, so the caller's `await` sees the failure
   * on the same turn of the microtask queue as before the ports existed.
   */
  start(chatId: string): Promise<StartedSession>;
};

/** Where a session's credentials come from: the host's `accessToken` and `startSession`. */
type SessionAuthPort = {
  /** A fresh session token from the host's `accessToken`. Never stores it: the caller decides whether it is still its to use. */
  renewToken(chatId: string): Promise<string>;
  /**
   * A new session from the host's `startSession`, for a session the server no longer has.
   * Throws synchronously when the host has none, so the caller's `await` sees the
   * failure on the same turn of the microtask queue as before the ports existed.
   */
  recreate(chatId: string): Promise<StartSessionResult>;
};

/** What a `.out` subscription asks of the browser when it wakes. */
type SessionWakeKind =
  /** The tab was hidden only briefly: wake any in-flight backoff. */
  | "retry"
  /** The connection is likely dead (a long-hidden tab, a network return, a bfcache restore): reconnect. */
  | "reconnect";

/** Where a `.out` subscription hears the page wake: the browser's visibility, network and bfcache events. */
type SessionWakePort = {
  /**
   * Starts listening and returns what stops it. A page with no `document` or no
   * `window` has nothing to hear, and the returned function does nothing.
   */
  listen(onWake: (kind: SessionWakeKind) => void): () => void;
};

/** Where a chat's tab claim goes: the host's multi-tab coordinator, when it has one. */
type SessionTabsPort = {
  /** Gives up the chat's claim so another tab can take it. */
  release(chatId: string): void;
  /** Tells the other tabs where this one's `.out` cursor is. */
  broadcastSession(chatId: string, session: { lastEventId?: string }): void;
};

export type SessionPorts = {
  endpoint: SessionEndpointPort;
  auth: SessionAuthPort;
  starter: SessionStarterPort;
  wake: SessionWakePort;
  tabs: SessionTabsPort;
};

/**
 * What the browser ports read from the transport. Each callback is read per call,
 * not captured: `setAccessToken`, `setStartSession`, `setFetch` and `setClientData`
 * swap them while the transport lives.
 */
export type BrowserSessionHost = {
  taskId: string;
  extraHeaders: Record<string, string>;
  resolveBaseURL(ctx: ChatTransportEndpointContext): string;
  fetch(ctx: ChatTransportEndpointContext, url: string, init: RequestInit): Promise<Response>;
  /** The `fetch` for a read of `.out` or `.out/records`: the override, read on each call, else the global. */
  fetchClient(ctx: ChatTransportEndpointContext): typeof fetch;
  emitEvent(event: ChatTransportEvent): void;
  accessToken(params: AccessTokenParams): string | Promise<string>;
  startSession():
    | ((params: StartSessionParams<Record<string, unknown>>) => Promise<StartSessionResult>)
    | undefined;
  clientData(): Record<string, unknown> | undefined;
  /** The multi-tab coordinator, read on each call: `dispose` drops it, and a transport without `multiTab` has none. */
  coordinator(): SessionTabsPort | null;
};

/** The wire form of a record written to `.in`. */
export function serializeInputChunk(chunk: ChatInputChunk): string {
  return JSON.stringify(chunk);
}

/** The size of a serialized record's body on the wire, for the send events. */
export function byteLength(body: string): number {
  return new TextEncoder().encode(body).byteLength;
}

/** The ports a `TriggerChatTransport` gives its sessions: its `accessToken`, `startSession` and `clientData` callbacks and its `fetch`, each read live on every call. */
export function browserSessionPorts(host: BrowserSessionHost): SessionPorts {
  const appendRoute: AppendRoute = {
    resolveBaseURL: (ctx) => host.resolveBaseURL(ctx),
    fetch: (ctx, url, init) => host.fetch(ctx, url, init),
    emitEvent: (event) => host.emitEvent(event),
    // extraHeaders first so the fixed headers below win: a transport-wide
    // X-Part-Id must not override the per-append idempotency key.
    headers: (token, partId) => ({
      ...host.extraHeaders,
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "x-trigger-source": "sdk",
      "X-Part-Id": partId,
    }),
  };
  return {
    endpoint: {
      // Not `async`: the caller awaits the append's own promise, so its result arrives
      // on the same turn of the microtask queue as when the append was written here.
      appendInput: (request) => appendToSession(appendRoute, request),
      // Not `async`: the caller awaits the drain's own promise, so a page's result
      // arrives on the same turn of the microtask queue as before the ports existed.
      outRecordsReader(chatId) {
        const ctx: ChatTransportEndpointContext = { endpoint: "out", chatId };
        const outUrl = sessionOutUrl(host.resolveBaseURL(ctx), chatId);
        const fetchClient = host.fetchClient(ctx);
        const headersFor = (token: string) => ({
          ...host.extraHeaders,
          Authorization: `Bearer ${token}`,
          "x-trigger-source": "sdk",
        });
        return ({ afterEventId, token, signal, renewToken }) =>
          drainOutRecordsPage({
            outUrl,
            afterEventId,
            headers: headersFor(token),
            renewHeaders: async () => {
              const fresh = await renewToken();
              return fresh === undefined ? undefined : headersFor(fresh);
            },
            signal,
            fetchClient,
          });
      },
    },
    auth: {
      // Not `async`: the caller awaits the host's own promise, with no extra turn
      // of the microtask queue for a stop racing the renewal.
      renewToken: (chatId) => Promise.resolve(host.accessToken({ chatId })),
      recreate: (chatId) =>
        startWithHost(
          host,
          chatId,
          "TriggerChatTransport: session not found and no `startSession` configured to recreate it. The stored session state for this chat may be stale (e.g. created in a different environment) — provide `startSession` or clear the stored session so a fresh one can be created."
        ),
    },
    starter: {
      start: (chatId) =>
        startWithHost(
          host,
          chatId,
          "TriggerChatTransport: `startSession` is required to call `start()` / `preload()`. Either provide it or pre-hydrate the session via `sessions: { ... }`."
        ),
    },
    wake: { listen: listenForBrowserWake },
    tabs: {
      release: (chatId) => host.coordinator()?.release(chatId),
      broadcastSession: (chatId, session) => host.coordinator()?.broadcastSession(chatId, session),
    },
  };
}

/** How an append reaches the endpoint: the browser and server ports differ in headers, base URL and `fetch`, not in the request. */
export type AppendRoute = {
  resolveBaseURL(ctx: ChatTransportEndpointContext): string;
  fetch(ctx: ChatTransportEndpointContext, url: string, init: RequestInit): Promise<Response>;
  emitEvent(event: ChatTransportEvent): void;
  headers(token: string, partId: string): Record<string, string>;
};

/** `async`, like the append it was moved from: the caller's turns of the microtask queue are unchanged. */
export async function appendToSession(
  route: AppendRoute,
  { chatId, token, body, partId }: { chatId: string; token: string; body: string; partId?: string }
): Promise<number | undefined> {
  const ctx: ChatTransportEndpointContext = { endpoint: "in", chatId };
  const url = `${route.resolveBaseURL(ctx)}/realtime/v1/sessions/${encodeURIComponent(chatId)}/in/append`;
  const headers = route.headers(token, partId ?? crypto.randomUUID());
  const response = await route.fetch(ctx, url, { method: "POST", headers, body });
  if (!response.ok) {
    // Read the body here, not in an async helper: its extra turn of the
    // microtask queue would let a send start before a stop's renewal ends.
    const text = await response.text().catch(() => "");
    throw appendRefusal(response.status, text);
  }
  // The appended record's `.in` seq, for correlating the response stream to
  // this send. Omitted by older webapps / a lost idempotency claim.
  const data = (await response.json().catch(() => undefined)) as
    | { seq?: unknown; pendingVersion?: unknown }
    | undefined;
  if (data?.pendingVersion === true) {
    route.emitEvent({
      type: "run-pending-version",
      chatId,
      timestamp: Date.now(),
      source: "send",
    });
  }
  return appendedInSeq(data);
}

/** A tab hidden at least this long likely lost its TCP socket to the OS. */
const FORCE_RECONNECT_AFTER_HIDDEN_MS = 30_000;

/**
 * Hears the browser's wake events for a live `.out` subscription:
 *   - `online`: the network came back. The connection might be silently dead:
 *     reconnect.
 *   - `visibilitychange` to visible after a long hidden spell: reconnect.
 *   - `visibilitychange` to visible after a short one: a cheap wake of any
 *     in-flight backoff.
 *   - `pageshow` with `event.persisted`: a bfcache restore (mobile Safari
 *     back/forward, app-switcher resume). The socket is definitely dead:
 *     reconnect.
 */
function listenForBrowserWake(onWake: (kind: SessionWakeKind) => void): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") return () => {};

  let hiddenSince: number | null = null;

  const onVisibilityChange = () => {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "hidden") {
      hiddenSince = Date.now();
      return;
    }
    const wasHiddenForMs = hiddenSince ? Date.now() - hiddenSince : 0;
    hiddenSince = null;
    onWake(wasHiddenForMs >= FORCE_RECONNECT_AFTER_HIDDEN_MS ? "reconnect" : "retry");
  };

  const onPageShow = (event: Event) => {
    // PageTransitionEvent in browsers; type guard via `persisted`.
    if ((event as PageTransitionEvent).persisted) {
      onWake("reconnect");
    }
  };

  const onOnline = () => onWake("reconnect");

  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("online", onOnline);
  window.addEventListener("pageshow", onPageShow);
  return () => {
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("pageshow", onPageShow);
  };
}

/**
 * The one place a session's `startSession` params are built, for a first start and
 * a recreate alike. Not `async`: with no `startSession` it throws at once, and
 * otherwise returns the host's own promise.
 */
function startWithHost(
  host: BrowserSessionHost,
  chatId: string,
  missingMessage: string
): Promise<StartSessionResult> {
  const startSession = host.startSession();
  if (!startSession) throw new Error(missingMessage);
  return startSession({
    taskId: host.taskId,
    chatId,
    clientData: host.clientData() ?? {},
  });
}

/**
 * Detect 401/403 from realtime/input-stream calls without relying on `instanceof`
 * (Vitest can load duplicate `@trigger.dev/core` copies, which breaks subclass checks).
 */
export function isAuthError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const e = error as { name?: string; status?: number };
  return e.name === "TriggerApiError" && (e.status === 401 || e.status === 403);
}

/**
 * Detect the closed-session refusal from `.in/append`: HTTP 409 with the
 * stable `session_closed` code. Terminal — never retried.
 */
export function isSessionClosedError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const e = error as { name?: string; status?: number; code?: string };
  return e.name === "TriggerApiError" && e.status === 409 && e.code === "session_closed";
}

export function sessionClosedReasonOf(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const reason = (error as { closedReason?: unknown }).closedReason;
  return typeof reason === "string" ? reason : undefined;
}

/** The local form of the refusal, for sends a client rejects itself. */
export function sessionClosedError(chatId: string, reason?: string): Error {
  const err = new Error(
    reason ? `Chat session ${chatId} is closed: ${reason}` : `Chat session ${chatId} is closed`
  ) as Error & { name: string; status: number; code: string; closedReason?: string };
  err.name = "TriggerApiError";
  err.status = 409;
  err.code = "session_closed";
  if (reason) err.closedReason = reason;
  return err;
}

/** The refusal of an append, in the `TriggerApiError` shape callers classify by `name` and `status`. */
function appendRefusal(status: number, text: string): Error {
  const err = new Error(`appendToSessionStream failed: ${status} ${text}`) as Error & {
    name: string;
    status: number;
    code?: string;
    closedReason?: string;
  };
  err.name = "TriggerApiError";
  err.status = status;
  let parsed: { code?: unknown; closedReason?: unknown } | undefined;
  try {
    parsed = JSON.parse(text) as { code?: unknown; closedReason?: unknown };
  } catch {
    parsed = undefined;
  }
  if (typeof parsed?.code === "string") err.code = parsed.code;
  if (typeof parsed?.closedReason === "string") err.closedReason = parsed.closedReason;
  return err;
}
