import {
  ApiClient,
  apiClientManager,
  SDK_CREDENTIAL_OPERATION_HEADER,
  SDK_CREDENTIAL_REASON_HEADER,
  type ApiClientConfiguration,
} from "@trigger.dev/core/v3";
import { chatSessionTriggerConfig } from "./ai-shared.js";
import {
  applySessionClosed,
  ChatSessionClient,
  sendWithEvents,
  type ChatSessionState,
  type ClientCommandHost,
} from "./chat-session.js";
import {
  appendToSession,
  isSessionClosedError,
  sessionClosedError,
  sessionClosedReasonOf,
  type AppendRoute,
  type SessionPorts,
} from "./chat-session-ports.js";
import { ActiveStreams } from "./chat-session-stream.js";
import { drainOutRecordsPage, sessionOutUrl } from "./chat-turn-reader.js";
import { withResolvedExternalDeploymentId } from "./externalDeploymentId.js";
import type { SessionTriggerConfigInput } from "./sessions.js";
import type {
  ChatBaseURLResolver,
  ChatFetchOverride,
  ChatSessionPersistedState,
  ChatTransportEndpointContext,
  ChatTransportEvent,
  StartSessionResult,
} from "./chat.js";

const DEFAULT_BASE_URL = "https://api.trigger.dev";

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

/**
 * A client for server code that drives a chat's session with a credential of its
 * own, independent of the process-wide SDK configuration. Its credential and branch
 * come only from the options, and so does its base URL when one is given; without one
 * the base URL is what `AgentChat` resolves (`apiClientManager.baseURL`: `TRIGGER_API_URL` or
 * `configure()`, else the cloud host), read once when the client is built so the key and the
 * host always agree. It holds no state another client reads, and it renews nothing: a 401 is an error
 * for the caller. The session create goes through `ApiClient`, whose `getHeaders`
 * reads `TRIGGER_V2_REALTIME_STREAMS` and, inside a run, adds the worker's headers,
 * and it uses the global `fetch` (not `options.fetch`), as `AgentChat` does.
 *
 * It does no ownership check. A secret key can read, append to, start and close any session
 * in its environment, so the caller, which knows its user, checks that the user owns the chat
 * before calling, as with `AgentChat`.
 * @internal
 */
export function createChatSessionClient(options: ChatSessionClientOptions): ChatSessionClient {
  const { chatId, onEvent } = options;
  const clientData = options.clientData;
  // Fixed with the key, so every request of this client goes to the host it was built for,
  // whatever scope a later call runs in.
  const baseURLOption = options.baseURL ?? apiClientManager.baseURL ?? DEFAULT_BASE_URL;
  const emitEvent = (event: ChatTransportEvent) => {
    try {
      onEvent?.(event);
    } catch {
      // observability must never break the chat
    }
  };
  const ports = serverSessionPorts({
    taskId: options.task,
    accessToken: options.accessToken,
    previewBranch: options.previewBranch,
    resolveBaseURL: (ctx) =>
      typeof baseURLOption === "function" ? baseURLOption(ctx) : baseURLOption,
    fetchOverride: options.fetch,
    clientData: () => clientData,
    triggerConfig: options.triggerConfig,
    emitEvent,
  });

  const closeSession = (state: ChatSessionState, reason: string | undefined) => {
    if (!applySessionClosed(state, reason)) return;
    // A state the caller has replaced (`hydrate`) is the same server session, since the chat id
    // and credential are fixed, so its close is true of the live state too. It is still neither
    // published nor announced here: that costs one more request, whose own 409 closes the live state.
    if (state !== client.state) return;
    // Before the commit below, so the subscribers hear of the close and the dropped steers once.
    client.sessionClosed(state);
    emitEvent({
      type: "session-closed",
      chatId,
      timestamp: Date.now(),
      ...(reason ? { reason } : {}),
      source: "append",
    });
    client.commit(state);
  };

  const host: ClientCommandHost = {
    ports,
    streams: new ActiveStreams(ports.tabs),
    clientData: () => clientData,
    sendWithEvents: (id, source, extras, op) => sendWithEvents(emitEvent, id, source, extras, op),
    // No renewal and no recreate: the first refusal is the caller's.
    async callWithAuthRetry(id, state, op) {
      if (state.closed) throw sessionClosedError(id, state.closedReason);
      try {
        return await op(state.publicAccessToken);
      } catch (err) {
        if (isSessionClosedError(err)) closeSession(state, sessionClosedReasonOf(err));
        throw err;
      }
    },
  };
  const client = new ChatSessionClient(chatId, host, options.session ?? { publicAccessToken: "" });
  return client;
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
  resolveBaseURL(ctx: ChatTransportEndpointContext): string;
  fetchOverride: ChatFetchOverride | undefined;
  clientData(): Record<string, unknown> | undefined;
  /** What the caller configured for the chat's runs, sent with every session create. */
  triggerConfig?: SessionTriggerConfigInput;
  emitEvent(event: ChatTransportEvent): void;
};

/**
 * The server ports, and the `fetch` a `.out` read goes through. They hold only what a
 * server client's commands and a start reach: no `auth` (nothing renews a fixed
 * credential), no `wake` and no tab broadcast (nothing subscribes to `.out` yet).
 */
export type ServerSessionPorts = Pick<SessionPorts, "endpoint" | "starter"> & {
  tabs: Pick<SessionPorts["tabs"], "release">;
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
  // Without its trailing slash, as `AgentChat` resolves it: every path below starts with
  // one, and the realtime routes answer `//realtime/…` with a 404.
  const resolveBaseURL = (ctx: ChatTransportEndpointContext) =>
    host.resolveBaseURL(ctx).replace(/\/$/, "");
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

  // One session create per client: it is the request that refreshes the stored
  // deployment pin, so it goes out on the first start and never per send. A failed
  // start is not kept, so the next one tries again.
  const starts = new Map<string, Promise<StartSessionResult>>();
  const startSession = (chatId: string): Promise<StartSessionResult> => {
    const existing = starts.get(chatId);
    if (existing) return existing;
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
    const started = new ApiClient(
      resolveBaseURL({ endpoint: "in", chatId }),
      accessToken,
      previewBranch
    )
      .createSession(body)
      // The session token stays behind: every request goes as the captured credential, and a
      // start installs this result in the state whose `persisted` snapshot an app may save,
      // where a live read+write token for the chat that nothing sends has no place.
      .then(({ pendingVersion }) => ({ publicAccessToken: "", pendingVersion }))
      .catch((error: unknown) => {
        starts.delete(chatId);
        throw error;
      });
    starts.set(chatId, started);
    return started;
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
    tabs: { release: () => {} },
    fetchClient,
  };
}
