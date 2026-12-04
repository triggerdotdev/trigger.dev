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

/** Where a new session comes from: the host's `startSession`. */
type SessionStarterPort = {
  /**
   * Starts the chat's session through the host's `startSession`. Throws
   * synchronously when the host has none, so the caller's `await` sees the failure
   * on the same turn of the microtask queue as before the ports existed.
   */
  start(chatId: string): Promise<StartSessionResult>;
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

export type SessionPorts = {
  endpoint: SessionEndpointPort;
  auth: SessionAuthPort;
  starter: SessionStarterPort;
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
};

/** The wire form of a record written to `.in`. */
export function serializeInputChunk(chunk: ChatInputChunk): string {
  return JSON.stringify(chunk);
}

/** The ports a `TriggerChatTransport` gives its sessions: its `accessToken`, `startSession` and `clientData` callbacks and its `fetch`, each read live on every call. */
export function browserSessionPorts(host: BrowserSessionHost): SessionPorts {
  return {
    endpoint: {
      async appendInput({ chatId, token, body, partId }) {
        const ctx: ChatTransportEndpointContext = { endpoint: "in", chatId };
        const url = `${host.resolveBaseURL(ctx)}/realtime/v1/sessions/${encodeURIComponent(chatId)}/in/append`;
        // extraHeaders first so the fixed headers below win: a transport-wide
        // X-Part-Id must not override the per-append idempotency key.
        const headers: Record<string, string> = {
          ...host.extraHeaders,
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "x-trigger-source": "sdk",
          "X-Part-Id": partId ?? crypto.randomUUID(),
        };
        const response = await host.fetch(ctx, url, { method: "POST", headers, body });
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
          host.emitEvent({
            type: "run-pending-version",
            chatId,
            timestamp: Date.now(),
            source: "send",
          });
        }
        return appendedInSeq(data);
      },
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
