/**
 * @module @trigger.dev/sdk/chat
 *
 * Browser-safe module for AI SDK chat transport integration.
 * Use this on the frontend with the AI SDK's `useChat` hook.
 *
 * For backend helpers (`chatAgent`, `pipeChat`), use `@trigger.dev/sdk/ai` instead.
 *
 * @example
 * ```tsx
 * import { useChat } from "@ai-sdk/react";
 * import { TriggerChatTransport } from "@trigger.dev/sdk/chat";
 *
 * function Chat() {
 *   const { messages, sendMessage, status } = useChat({
 *     transport: new TriggerChatTransport({
 *       task: "my-chat-task",
 *       accessToken: async ({ chatId }) => fetchSessionToken(chatId),
 *       startSession: async ({ chatId, taskId }) => createChatSession({ chatId, taskId }),
 *     }),
 *   });
 * }
 * ```
 */

import type {
  ChatTransport,
  ModelMessage,
  UIMessage,
  UIMessageChunk,
  ChatRequestOptions,
} from "ai";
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

function byteLength(body: string): number {
  return new TextEncoder().encode(body).byteLength;
}
import { ChatTabCoordinator } from "./chat-tab-coordinator.js";
import {
  drainOutRecordsPage,
  OutRecordsUnsupportedWarning,
  readTurnBack,
  searchTurnStart,
  sessionOutUrl,
  TurnOwnership,
} from "./chat-turn-reader.js";
import {
  appendedInSeq,
  boundaryInCursor,
  isBoundaryBeforeSend,
  MAX_EOF_RESUBSCRIBES,
  slimSubmitMessageForWire,
  waitBeforeEofResubscribe,
} from "./ai-shared.js";

const DEFAULT_BASE_URL = "https://api.trigger.dev";

/**
 * The wire payload shape sent by `TriggerChatTransport`.
 * Uses `metadata` to match the AI SDK's `ChatRequestOptions` field name.
 *
 * Slim wire: at most ONE message per record. The agent runtime
 * reconstructs prior history at run boot from a durable S3 snapshot +
 * `session.out` replay (or `hydrateMessages` if registered).
 *
 * Declared here (rather than the internal shared module) so `declaration:
 * true` consumers can name inferred agent types via this public subpath.
 */
export type ChatTaskWirePayload<TMessage extends UIMessage = UIMessage, TMetadata = unknown> = {
  /**
   * The single message being delivered on this trigger. Set for:
   *   - `submit-message`: the new user message OR a tool-approval-responded
   *     assistant message (with `state: "approval-responded"` tool parts).
   *   - `regenerate-message`: omitted (the agent slices its own history).
   *   - `preload` / `close` / `action`: omitted.
   *   - `handover-prepare`: omitted (use `headStartMessages` instead).
   */
  message?: TMessage;
  /**
   * Bespoke escape hatch for `chat.headStart`. The customer's HTTP route
   * handler ships full `UIMessage[]` history at the very first turn — before
   * any snapshot exists. The route handler isn't subject to the
   * `MAX_APPEND_BODY_BYTES` cap on `/in/append` because it goes through the
   * customer's own HTTP endpoint. Used ONLY by `trigger: "handover-prepare"`.
   * Ignored on every other trigger.
   */
  headStartMessages?: TMessage[];
  chatId: string;
  trigger:
    | "submit-message"
    | "regenerate-message"
    | "preload"
    | "close"
    | "action"
    /**
     * The customer's `chat.handover` route handler kicked us off in
     * parallel with the first-turn `streamText` running in the warm
     * Next.js process. The run sits idle on `session.in` waiting for
     * a `kind: "handover"` (continue from tool execution) or
     * `kind: "handover-skip"` (handler finished pure-text, exit
     * cleanly). See `chat.handover` in `@trigger.dev/sdk/chat-server`.
     */
    | "handover-prepare";
  messageId?: string;
  metadata?: TMetadata;
  /**
   * Custom action payload when `trigger` is `"action"`. Managed agents validate
   * this against `actionSchema`; raw custom agents must validate it themselves.
   */
  action?: unknown;
  /**
   * Origin of an `"action"` trigger. `"webhook"` actions (delivered by the hosted webhook ingress)
   * carry a fixed envelope typed via `ChatEventActions`, so they bypass `actionSchema` validation;
   * omitted / `"client"` actions (frontend or server) are validated against `actionSchema`, and so
   * are `"channel"` actions (a click on a button the agent posted to a channel, mapped by the
   * connector's `toAction()`).
   */
  actionSource?: "client" | "webhook" | "channel";
  /**
   * A channel-delivered turn (hosted webhook ingress -> a chat frontend like Slack). Carries the raw
   * verified provider event; the run resolves the connector by `connectorId` from `chat.agent({ channels })`
   * and applies its `inbound()` mapper to produce the turn's message. Present instead of `message`.
   */
  channelEvent?: {
    connectorId: string;
    event: unknown;
    source: string;
    headers: Record<string, string>;
    /** The delivery's id (`whd_...`): new on a replay, the same across retries of one delivery. */
    deliveryId: string;
    /** The provider's id for the delivery, the same across replays. */
    externalDeliveryId?: string;
  };
  /** Whether this run is continuing an existing chat whose previous run ended. */
  continuation?: boolean;
  /** The run ID of the previous run (only set when `continuation` is true). */
  previousRunId?: string;
  /** Override idle timeout for this run (seconds). Set by transport.preload(). */
  idleTimeoutInSeconds?: number;
  /**
   * The friendlyId of the Session primitive backing this chat. The
   * transport opens (or lazy-creates) the session with
   * `externalId = chatId` on first message, then sends this friendlyId
   * through to the run so the agent can attach to `.in` / `.out`
   * without needing to round-trip through the control plane again.
   * Optional for backward-compat while the migration is in flight;
   * required once the legacy run-scoped stream path is removed.
   */
  sessionId?: string;
};

/**
 * One chunk on the chat input stream. `kind` discriminates the variants —
 * a single ordered stream carries all the signals (`message`, `stop`,
 * `handover`, `handover-skip`).
 */
export type ChatInputChunk<TMessage extends UIMessage = UIMessage, TMetadata = unknown> =
  | {
      kind: "message";
      /** Full wire payload for a new user message or regeneration. */
      payload: ChatTaskWirePayload<TMessage, TMetadata>;
    }
  | {
      kind: "stop";
      /** Optional human-readable reason. */
      message?: string;
    }
  | {
      /**
       * Sent by `chat.headStart` when the customer's first-turn
       * `streamText` finishes. The agent run (parked in
       * `handover-prepare`) wakes, seeds its accumulators with
       * `partialAssistantMessage`, and runs the normal turn loop.
       * `isFinal: false` means step 1 ended in tool-calls (the agent
       * executes them and continues); `isFinal: true` means step 1 was
       * the complete response (the agent skips the LLM call).
       */
      kind: "handover";
      /** Customer's step-1 response messages (ModelMessage form). */
      partialAssistantMessage: ModelMessage[];
      /**
       * The UI messageId the customer's handler used for its step-1
       * assistant message, reused so post-handover chunks merge into
       * the SAME assistant message on the browser side.
       */
      messageId?: string;
      isFinal: boolean;
    }
  | {
      /**
       * Sent by `chat.headStart` only when the customer's handler
       * ABORTS before producing a finishReason. The agent run exits
       * cleanly without firing turn hooks.
       */
      kind: "handover-skip";
    };
const DEFAULT_STREAM_TIMEOUT_SECONDS = 120;

/**
 * Discriminator passed to per-endpoint `baseURL` and `fetch` callbacks.
 *
 * - `"in"` — `POST /realtime/v1/sessions/{chatId}/in/append` (user messages,
 *   stops, actions).
 * - `"out"` — `GET /realtime/v1/sessions/{chatId}/out` (SSE response stream).
 *
 * Other endpoints (`/api/v1/sessions`, `/api/v1/auth/public-tokens`) are reached
 * from the server-side `chat.createStartSessionAction` and `accessToken`
 * callback, not the transport — they accept the same callback shape on their
 * own option objects.
 */
export type ChatTransportEndpoint = "in" | "out";

/** Context passed to `baseURL` and `fetch` callbacks. */
export type ChatTransportEndpointContext = {
  endpoint: ChatTransportEndpoint;
  chatId: string;
};

/** Resolver form of `baseURL` — return the base for the given endpoint. */
export type ChatBaseURLResolver = (ctx: ChatTransportEndpointContext) => string;

/**
 * Per-request fetch override. Receives the fully-resolved URL and the
 * RequestInit the transport would have used, plus endpoint context for
 * routing decisions. Customers can rewrite the URL, inject headers, or
 * delegate to a custom transport (e.g. a Cloudflare worker fronting
 * `api.trigger.dev`). Must return a `Response` semantically equivalent to
 * what `globalThis.fetch(url, init)` would have returned.
 */
export type ChatFetchOverride = (
  url: string,
  init: RequestInit,
  ctx: ChatTransportEndpointContext
) => Promise<Response>;

/**
 * Which transport path produced a send-lifecycle event: `useChat` sends,
 * steering (`sendPendingMessage`), actions, stops, or the first-turn
 * `headStart` POST.
 */
export type ChatTransportSendSource =
  | "submit-message"
  | "regenerate-message"
  | "steer"
  | "action"
  | "stop"
  | "head-start";

/** The input boundary that settled a particular `sendAction` call. */
export type ChatActionSettlement = {
  /** Sequence returned by this action's input append. */
  inputSeq: number;
  /** Committed input cursor from the turn-complete record, at or after `inputSeq`. */
  sessionInEventId: string;
  /** Output cursor of the turn-complete record. */
  lastEventId?: string;
};

export type ChatActionOptions = {
  abortSignal?: AbortSignal;
  /** Per-action metadata merged over the transport's clientData. */
  metadata?: Record<string, unknown>;
  /**
   * Called at most once when the subscription accepts a turn-complete record
   * confirming this action's input was processed, before the returned stream
   * closes (or continues in watch mode). Not called after cancellation, stream
   * closure without a matching record, missing/invalid cursors, or a stream
   * error because the stop/supersede gate discarded this action's output.
   * The action may have been processed even if this callback never runs:
   * reconcile persisted state or use idempotent actions before retrying.
   * Settlement does not imply application-level success: inspect the response
   * chunks for the action's result. Synchronous callback exceptions are ignored
   * so they do not interrupt the stream.
   */
  onSettled?: (settlement: ChatActionSettlement) => void;
};

/**
 * Lifecycle events emitted through the transport's `onEvent` callback.
 *
 * Send events are terminal: `message-sent` fires when the append is
 * durably acknowledged (2xx from the session input stream, after any
 * internal token-refresh retries), `message-send-failed` when the send
 * definitively failed. Response events follow the output stream:
 * `stream-connected` when the SSE subscription opens, `first-chunk` on
 * the first response chunk of a turn, `turn-completed` when the agent's
 * turn-complete control record arrives, and `stream-error` when the
 * stream fails unrecoverably.
 */
export type ChatTransportEvent =
  | {
      /**
       * The chat's run is parked waiting for its deployment (version skew protection). Messages
       * sent meanwhile are durable and drain when it lands, but nothing answers until then.
       * Re-emitted on every send while parked; clear the notice on `first-chunk`.
       */
      type: "run-pending-version";
      chatId: string;
      timestamp: number;
      /**
       * Where we learned it: creating the session, a send, the `headStart` POST, or an
       * upgrade handing over to a deployment that has not landed yet.
       */
      source: "start" | "send" | "head-start" | "upgrade";
    }
  | {
      type: "message-sent";
      chatId: string;
      timestamp: number;
      messageId?: string;
      source: ChatTransportSendSource;
      durationMs: number;
      /** The append's idempotency key — also stored on the server-side record. */
      partId?: string;
      /** Serialized request body size in bytes. */
      bodyBytes?: number;
    }
  | {
      type: "message-send-failed";
      chatId: string;
      timestamp: number;
      messageId?: string;
      source: ChatTransportSendSource;
      error: Error;
      status?: number;
      durationMs: number;
      partId?: string;
      bodyBytes?: number;
    }
  | {
      type: "stream-connected";
      chatId: string;
      timestamp: number;
      resumed: boolean;
      /** The resume cursor the subscription connected from, if any. */
      lastEventId?: string;
      /** The last turn-producing send on this chat (client-side attribution). */
      messageId?: string;
    }
  | { type: "stream-error"; chatId: string; timestamp: number; error: Error; status?: number }
  | {
      type: "session-closed";
      chatId: string;
      timestamp: number;
      /** The reason supplied to `chat.close()` / `sessions.close()`, if any. */
      reason?: string;
      /** How the transport learned: the terminal record, or a refused send. */
      source: "stream" | "append";
    }
  | {
      type: "first-chunk";
      chatId: string;
      timestamp: number;
      chunkType?: string;
      lastEventId?: string;
      messageId?: string;
      /** Milliseconds since the last turn-producing send on this chat (time to first token). */
      sinceSendMs?: number;
    }
  | {
      type: "turn-completed";
      chatId: string;
      timestamp: number;
      lastEventId?: string;
      /** The agent's committed input-stream cursor from the turn-complete record. */
      sessionInEventId?: string;
      messageId?: string;
      /** Milliseconds since the last turn-producing send on this chat (full turn latency). */
      sinceSendMs?: number;
    };

/**
 * Detect 401/403 from realtime/input-stream calls without relying on `instanceof`
 * (Vitest can load duplicate `@trigger.dev/core` copies, which breaks subclass checks).
 */
function isAuthError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const e = error as { name?: string; status?: number };
  return e.name === "TriggerApiError" && (e.status === 401 || e.status === 403);
}

/**
 * Detect the closed-session refusal from `.in/append`: HTTP 409 with the
 * stable `session_closed` code. Terminal — never retried.
 */
function isSessionClosedError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const e = error as { name?: string; status?: number; code?: string };
  return e.name === "TriggerApiError" && e.status === 409 && e.code === "session_closed";
}

function sessionClosedReasonOf(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const reason = (error as { closedReason?: unknown }).closedReason;
  return typeof reason === "string" ? reason : undefined;
}

/** The local form of the refusal, for sends the transport rejects itself. */
function sessionClosedError(chatId: string, reason?: string): Error {
  const err = new Error(
    reason ? `Chat session ${chatId} is closed: ${reason}` : `Chat session ${chatId} is closed`
  ) as Error & { name: string; status: number; code: string; closedReason?: string };
  err.name = "TriggerApiError";
  err.status = 409;
  err.code = "session_closed";
  if (reason) err.closedReason = reason;
  return err;
}

/**
 * Detect a 404 from a session-PAT-authed call — i.e. the session doesn't
 * exist in the current environment. Happens when hydrated session state
 * (the `sessions` option / a customer's persisted record) was created in a
 * different trigger environment, or predates the upgrade to the sessions
 * model, so there's no real Session row behind the cached PAT.
 */
function isSessionNotFoundError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const e = error as { name?: string; status?: number };
  return e.name === "TriggerApiError" && e.status === 404;
}

/**
 * Parses an SSE byte/text stream of `data: <UIMessageChunk JSON>\n\n`
 * frames back into `UIMessageChunk` objects. Used by the handover
 * first-turn path to convert the customer's route handler response
 * (which is AI-SDK-shaped SSE text) into the chunk form the AI SDK's
 * `useChat` consumes from a transport.
 *
 * Spec-light parser — assumes well-formed `data:` events from our own
 * `chat.handover` SSE writer. Lines starting with `:` (comments) and
 * other event types are ignored.
 */
function parseUIMessageSseTransform(): TransformStream<string, UIMessageChunk> {
  let buffer = "";
  return new TransformStream<string, UIMessageChunk>({
    transform(chunk, controller) {
      buffer += chunk;
      // Frames are separated by blank lines.
      let idx = buffer.indexOf("\n\n");
      while (idx !== -1) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of frame.split("\n")) {
          if (line.startsWith("data: ")) {
            const data = line.slice(6).trim();
            if (!data) continue;
            try {
              controller.enqueue(JSON.parse(data) as UIMessageChunk);
            } catch {
              /* drop malformed chunk; the response source is our own writer */
            }
          }
        }
        idx = buffer.indexOf("\n\n");
      }
    },
    flush(controller) {
      // Trailing data without a closing blank line — treat as a final frame.
      if (buffer.trim().length === 0) return;
      for (const line of buffer.split("\n")) {
        if (line.startsWith("data: ")) {
          const data = line.slice(6).trim();
          if (!data) continue;
          try {
            controller.enqueue(JSON.parse(data) as UIMessageChunk);
          } catch {
            /* drop */
          }
        }
      }
      buffer = "";
    },
  });
}

/**
 * Arguments for the `accessToken` callback. The transport invokes this
 * whenever it needs a fresh session-scoped PAT — initial use, and
 * after a 401 from any session-PAT-authed request.
 *
 * The callback's job is to return a token, not to start a run.
 * Customers whose implementation also creates the session (typical for
 * `chat.createStartSessionAction` server actions) own the trigger
 * payload server-side — they know their own user/context and don't
 * need anything from the browser to populate `basePayload.metadata`.
 */
export type AccessTokenParams = {
  /** Conversation id — same value passed to `sendMessage` / `useChat`. */
  chatId: string;
};

/**
 * Arguments for the `startSession` callback. The transport invokes this
 * when it needs a session for a chatId — on `transport.preload(chatId)`,
 * on `transport.start(chatId)`, and lazily on the first `sendMessage`
 * for any chatId without a cached session.
 *
 * The callback typically wraps a server action that calls
 * `chat.createStartSessionAction(taskId)({ chatId, clientData })`. That
 * action is idempotent on `(env, externalId)`, so concurrent / repeat
 * calls converge on the same session.
 *
 * The `clientData` field carries the transport's current `clientData`
 * option — same value the transport merges into per-turn `metadata` on
 * each `.in` chunk. Passing it through `startSession` makes the first
 * run's `payload.metadata` (visible in `onPreload` / `onChatStart`)
 * match what subsequent turns see.
 *
 * @typeParam TClientData – Type of the agent's `clientDataSchema` (when
 * the transport is parameterised with `useTriggerChatTransport<typeof agent>`).
 */
export type StartSessionParams<TClientData = unknown> = {
  /** The Trigger.dev task ID associated with this transport. */
  taskId: string;
  /** Conversation id — same value passed to `sendMessage` / `useChat`. */
  chatId: string;
  /**
   * The transport's current `clientData`. Pass through to the server
   * action's `basePayload.metadata` so the first run's `payload.metadata`
   * matches per-turn `metadata`.
   */
  clientData: TClientData;
};

/**
 * Result returned from the `startSession` callback. Carries the
 * session-scoped PAT the transport caches and uses for every
 * `.in/append`, `.out` SSE, and `end-and-continue` call afterward.
 */
export type StartSessionResult = {
  /** Session-scoped PAT — `read:sessions:{chatId} + write:sessions:{chatId}`. */
  publicAccessToken: string;
  /**
   * Pass through `pendingVersion` from `chat.createStartSessionAction` (or `POST
   * /api/v1/sessions`) and the transport emits `run-pending-version`.
   */
  pendingVersion?: boolean;
};

/**
 * Public surface of {@link TriggerChatTransport}'s session state. Everything
 * the customer should persist for resumption across page reloads. The
 * transport addresses by `chatId` everywhere, so this is light: just a PAT,
 * resume cursors, and a couple of UX-state flags.
 */
export type ChatSessionPersistedState = {
  publicAccessToken: string;
  lastEventId?: string;
  /** The `.in` append sequence of the last send this client owned; reused as `sinceInSeq` on reconnect. */
  activeInputSeq?: number;
  isStreaming?: boolean;
  /** Set once the session is closed. Persisted so a reload doesn't retry a dead session. */
  closed?: boolean;
  /** The reason the session was closed, when one was given. */
  closedReason?: string;
};

/**
 * Common options for the {@link TriggerChatTransport}.
 *
 * @typeParam TClientData – Type of the per-call client data merged into
 * the wire payload via `metadata`. When the task uses `clientDataSchema`,
 * pin this to the schema's input type for end-to-end type safety.
 */
export type TriggerChatTransportOptions<TClientData = unknown> = {
  /**
   * The Trigger.dev task ID this transport drives. Sessions created by
   * `transport.start(chatId)` are bound to this task — every run the
   * Session schedules invokes it. Threaded into `startSession` so the
   * customer's server action knows which task to bind.
   */
  task: string;

  /**
   * Returns a fresh session-scoped PAT for an existing chat session.
   * The transport invokes this on a 401/403 from any session-PAT-authed
   * request, and when a long-running subscription reconnects on an
   * expired token. Pure refresh, never creates a session. This is the
   * only way the transport renews its token: it never takes one from the
   * stream.
   *
   * Customer implementation typically does
   * `auth.createPublicToken({ scopes: { read: { sessions: chatId },
   * write: { sessions: chatId } } })` server-side and returns the token.
   *
   * Required so the transport can recover from PAT expiry — never
   * leaves the consumer in an unrecoverable state. Mint a fresh token on
   * your server, after your own check, every time: a callback that
   * returns a fixed token stops working once that token expires (a
   * `watch` viewer included).
   */
  accessToken: (params: AccessTokenParams) => string | Promise<string>;

  /**
   * Creates (or no-ops on existing) a session for the given chatId, and
   * returns the session-scoped PAT the transport will use afterward.
   *
   * Wraps a server action that calls
   * `chat.createStartSessionAction(taskId)({ chatId, clientData })`.
   * Customer's server controls authorization, the rest of the
   * triggerConfig, and any atomic DB writes paired with session creation.
   *
   * The transport invokes this:
   *   - when `transport.start(chatId)` / `transport.preload(chatId)` is called
   *   - lazily on the first `sendMessage` for a chatId with no cached PAT
   *
   * Concurrent and repeat calls dedupe via an in-flight promise + the
   * customer-side idempotency on `(env, externalId)`.
   *
   * Optional only when the customer fully manages session lifecycle
   * externally (hydrating `sessions: { ... }` and never calling
   * `start` / `preload`). Most customers should provide it.
   */
  startSession?: (
    params: StartSessionParams<
      TClientData extends Record<string, unknown> ? TClientData : Record<string, unknown>
    >
  ) => Promise<StartSessionResult>;

  /**
   * Base URL for the Trigger.dev API. Either a single string applied to every
   * endpoint, or a function called per request that picks a base URL from the
   * endpoint discriminator and chat ID. @default "https://api.trigger.dev"
   *
   * @example Route appends through a proxy, SSE direct:
   * ```ts
   * baseURL: ({ endpoint }) =>
   *   endpoint === "out" ? "https://api.trigger.dev" : "https://proxy.example.com",
   * ```
   */
  baseURL?: string | ChatBaseURLResolver;

  /**
   * Base URL for the SSE stream subscription only (`GET .../sessions/{chatId}/out`).
   * @deprecated Pass a function for `baseURL` instead and branch on
   * `endpoint === "out"`. `streamBaseURL` continues to work for backwards
   * compatibility and wins over `baseURL` for the SSE endpoint when both
   * are set.
   */
  streamBaseURL?: string;

  /**
   * Optional per-request fetch override. Called with the resolved URL and the
   * RequestInit the transport built, plus endpoint context. Use this to
   * inject custom headers (e.g. distributed tracing), redirect via a proxy,
   * or wrap fetch with retries/logging.
   *
   * @example Add a tracing header to every chat request:
   * ```ts
   * fetch: (url, init, ctx) => {
   *   init.headers = new Headers(init.headers);
   *   init.headers.set("traceparent", currentTraceparent());
   *   return globalThis.fetch(url, init);
   * },
   * ```
   */
  fetch?: ChatFetchOverride;

  /**
   * Observability callback for transport lifecycle events (sends,
   * stream connects, first chunk, turn completion). See
   * {@link ChatTransportEvent} for the event catalog and semantics.
   * Exceptions thrown by the callback are swallowed.
   *
   * @example Record send metrics:
   * ```ts
   * onEvent: (event) => {
   *   if (event.type === "message-sent") {
   *     metrics.timing("chat.send", event.durationMs);
   *   }
   * },
   * ```
   */
  onEvent?: (event: ChatTransportEvent) => void;

  /** Additional headers included in every API request. */
  headers?: Record<string, string>;

  /**
   * Seconds to wait for the realtime stream to produce data before timing
   * out. @default 120
   */
  streamTimeoutSeconds?: number;

  /**
   * Default client data merged into every wire `metadata`. Per-call
   * `metadata` overrides transport-level defaults.
   */
  clientData?: TClientData extends Record<string, unknown> ? TClientData : Record<string, unknown>;

  /**
   * Restore active session state from external storage (e.g. localStorage)
   * after a page refresh. Hydrated entries skip the start round-trip and
   * use their `publicAccessToken` directly. On 401 or 403, the transport
   * invokes `accessToken` to refresh.
   */
  sessions?: Record<string, ChatSessionPersistedState>;

  /**
   * Called whenever a chat session's state changes. Use this to persist
   * state for reconnection after a page refresh — `null` is passed when
   * the session is removed.
   */
  onSessionChange?: (chatId: string, session: ChatSessionPersistedState | null) => void;

  /**
   * Enable multi-tab coordination. When `true`, only one tab at a time
   * can send messages to a given chatId; other tabs go read-only.
   *
   * No-op when `BroadcastChannel` is unavailable. @default false
   */
  multiTab?: boolean;

  /**
   * Read-only "watch" mode for observing an existing chat run from the
   * outside (e.g. a dashboard viewer). When `true`, the SSE subscription
   * stays open across `trigger:turn-complete` so consumers see turn 2,
   * 3, … through one long-lived stream. Pair with `sessions` hydration
   * and `reconnectToStream` for the typical viewer flow. A viewer's token
   * is renewed only through `accessToken`, so have that callback mint a
   * fresh watch token on your server when it is called. @default false
   */
  watch?: boolean;

  /**
   * Opt-in URL that gives a brand-new chat a head start: instead of
   * waiting for the trigger.dev agent run to dequeue + boot before
   * the first LLM call, the transport POSTs the first user message
   * to a route handler in your warm process (Next.js, etc.) that
   * exports `chat.handover({ agentId, run })` from
   * `@trigger.dev/sdk/chat-server`. That handler runs `streamText`
   * step 1 right away while the agent boots in parallel, then hands
   * off mid-turn for tool execution (or exits clean for pure-text
   * turns).
   *
   * First turn only. Subsequent turns on the same chat bypass this
   * URL and write directly to `session.in` — the same direct-trigger
   * path used when `headStart` is unset. Customers using `headStart`
   * still need `accessToken` and (optionally) `startSession` for
   * those subsequent turns.
   *
   * NOT a stock `useChat` "endpoint" — this is not the canonical
   * request URL for every turn, just the warm first-turn shortcut.
   *
   * In benchmarks, head-starting drops first-turn TTFC roughly in
   * half versus the direct-trigger flow (cold-start agent boot +
   * onTurnStart hook overlap with the LLM TTFB instead of stacking
   * before it).
   *
   * @default undefined (direct-trigger flow on every turn)
   */
  headStart?: string;
};

/**
 * Internal state for tracking active chat sessions. Sessions are
 * task-bound and the server is the run manager — the transport only
 * needs to know the session-scoped PAT to address `.in/append`, `.out`,
 * `end-and-continue`, etc.
 * @internal
 */
type ChatSessionState = {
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

/**
 * A custom AI SDK `ChatTransport` that runs chat completions as durable
 * Trigger.dev tasks via the Sessions primitive.
 *
 * Lifecycle:
 *   1. Customer pre-creates the session server-side OR calls
 *      `transport.start(chatId)` to mint a one-shot start token and
 *      `POST /api/v1/sessions` from the browser.
 *   2. The server triggers the first run as part of session create and
 *      returns a session-scoped PAT.
 *   3. `sendMessages` appends to `.in` and subscribes to `.out`. When a
 *      run dies (idle, cancel, end-and-continue), the server's
 *      append-time probe triggers a fresh run for the same session —
 *      transport keeps streaming.
 *   4. `stop()` posts a `{kind:"stop"}` chunk; the agent's turn aborts
 *      but the run keeps reading `.in` for the next message.
 *   5. PAT expiry: transport invokes `accessToken` to refresh and
 *      retries the failing request once.
 */
export class TriggerChatTransport implements ChatTransport<UIMessage> {
  private readonly taskId: string;
  private resolveAccessToken: (params: AccessTokenParams) => string | Promise<string>;
  private resolveStartSession:
    | ((params: StartSessionParams<Record<string, unknown>>) => Promise<StartSessionResult>)
    | undefined;
  private readonly resolveBaseURLFn: ChatBaseURLResolver;
  private fetchOverride: ChatFetchOverride | undefined;
  private readonly extraHeaders: Record<string, string>;
  /** The "no `.out/records` on this path" warning is given once per transport. */
  private readonly outRecordsUnsupported = new OutRecordsUnsupportedWarning(
    "TriggerChatTransport",
    "a send or reconnect without a saved `lastEventId`",
    "Persist the session's `lastEventId`"
  );
  private readonly streamTimeoutSeconds: number;
  private defaultMetadata: Record<string, unknown> | undefined;
  private readonly watchMode: boolean;
  private readonly headStart: string | undefined;
  private coordinator: ChatTabCoordinator | null = null;
  private _onSessionChange:
    | ((chatId: string, session: ChatSessionPersistedState | null) => void)
    | undefined;
  private _onEvent: ((event: ChatTransportEvent) => void) | undefined;

  private sessions: Map<string, ChatSessionState> = new Map();
  private pendingResumeCursors: Map<
    string,
    { lastEventId: string; lastInEventId: string | undefined }
  > = new Map();
  private activeStreams: Map<string, AbortController> = new Map();
  private pendingStarts: Map<string, Promise<ChatSessionState>> = new Map();
  // Last turn-producing send per chat — attribution source for the
  // response-side events' `messageId` / `sinceSendMs`.
  private lastTurnSends: Map<string, { messageId?: string; at: number }> = new Map();

  constructor(options: TriggerChatTransportOptions) {
    this.taskId = options.task;
    this.resolveAccessToken = options.accessToken;
    this.resolveStartSession = options.startSession as
      | ((params: StartSessionParams<Record<string, unknown>>) => Promise<StartSessionResult>)
      | undefined;
    const baseURLOption = options.baseURL ?? DEFAULT_BASE_URL;
    const streamOverride = options.streamBaseURL;
    this.resolveBaseURLFn =
      typeof baseURLOption === "function"
        ? (ctx) => (ctx.endpoint === "out" && streamOverride ? streamOverride : baseURLOption(ctx))
        : (ctx) => (ctx.endpoint === "out" && streamOverride ? streamOverride : baseURLOption);
    this.fetchOverride = options.fetch;
    this.extraHeaders = options.headers ?? {};
    this.streamTimeoutSeconds = options.streamTimeoutSeconds ?? DEFAULT_STREAM_TIMEOUT_SECONDS;
    this.defaultMetadata = options.clientData;
    this._onSessionChange = options.onSessionChange;
    this._onEvent = options.onEvent;
    this.watchMode = options.watch ?? false;
    this.headStart = options.headStart;

    if (options.multiTab && !this.watchMode) {
      this.coordinator = new ChatTabCoordinator();
      this.coordinator.addSessionListener((chatId, sessionUpdate) => {
        const session = this.sessions.get(chatId);
        if (session && sessionUpdate.lastEventId) {
          session.lastEventId = sessionUpdate.lastEventId;
        }
      });
    }

    if (options.sessions) {
      for (const [chatId, session] of Object.entries(options.sessions)) {
        this.sessions.set(chatId, {
          publicAccessToken: session.publicAccessToken,
          lastEventId: session.lastEventId,
          activeInputSeq: session.activeInputSeq,
          isStreaming: session.isStreaming,
          ...(session.isStreaming ? { turnStart: { lastEventId: session.lastEventId } } : {}),
          closed: session.closed,
          closedReason: session.closedReason,
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Public lifecycle
  // -------------------------------------------------------------------------

  /**
   * Eagerly create a Session and trigger its first run. Useful as a
   * "the user might be about to send a message — boot the agent now"
   * preload, or to take ownership of the session before any sendMessage.
   *
   * Idempotent: calling `start(chatId)` twice converges to the same
   * session via the `(env, externalId)` upsert. Concurrent calls
   * deduplicate via an in-flight promise.
   *
   * Requires `getStartToken` to be configured. Customers who pre-create
   * sessions server-side don't need to call this.
   */
  async start(chatId: string): Promise<ChatSessionPersistedState> {
    const existing = this.sessions.get(chatId);
    if (existing?.publicAccessToken) {
      return this.toPersisted(existing);
    }

    const inflight = this.pendingStarts.get(chatId);
    if (inflight) return inflight.then(this.toPersisted);

    const promise = this.doStart(chatId).finally(() => {
      this.pendingStarts.delete(chatId);
    });
    this.pendingStarts.set(chatId, promise);
    return promise.then(this.toPersisted);
  }

  /**
   * Eagerly create the session before the user types. Same semantics as
   * {@link start} — kept as a separate name for the AI SDK Chat hook,
   * which calls `preload` rather than `start`.
   */
  async preload(chatId: string): Promise<void> {
    await this.start(chatId);
  }

  /**
   * Send a user message via the session's `.in` channel. The server
   * probes `currentRunId`; if terminal/null it triggers a fresh run on
   * the same session before the append lands. The returned
   * `ReadableStream` carries the agent's response chunks via `.out` SSE.
   */
  sendMessages = async (
    options: {
      trigger: "submit-message" | "regenerate-message";
      chatId: string;
      messageId: string | undefined;
      messages: UIMessage[];
      abortSignal: AbortSignal | undefined;
    } & ChatRequestOptions
  ): Promise<ReadableStream<UIMessageChunk>> => {
    const { trigger, chatId, messageId, messages, abortSignal, body, metadata } = options;

    const closedState = this.sessions.get(chatId);
    if (closedState?.closed) {
      throw sessionClosedError(chatId, closedState.closedReason);
    }

    if (this.coordinator) {
      if (this.coordinator.isReadOnly(chatId)) {
        throw new Error("This chat is active in another tab");
      }
      this.coordinator.claim(chatId);
    }

    const mergedMetadata =
      this.defaultMetadata || metadata
        ? { ...(this.defaultMetadata ?? {}), ...((metadata as Record<string, unknown>) ?? {}) }
        : undefined;

    // An action sent through `useChat`. `useChatActions` (or any caller) puts
    // it in `body.action`; sending it here rather than through
    // `transport.sendAction` means `useChat` owns the response stream, so an
    // action that becomes a turn renders the way a message turn does.
    const actionInBody = (body as { action?: unknown } | undefined)?.action;
    if (actionInBody !== undefined) {
      return this.sendAction(chatId, actionInBody, { abortSignal, metadata: mergedMetadata });
    }

    // First-turn handover routing — when `headStart` is set AND no
    // session state exists yet for this chatId, POST the wire payload
    // to the customer's `chat.handover` route handler. The handler
    // creates the session, triggers the agent run with
    // `handover-prepare`, runs `streamText` step 1 in its warm
    // process, and tees the output back as the SSE response. We
    // hydrate session state from the response headers so subsequent
    // turns bypass the handler and use direct `session.in` writes.
    if (this.headStart && !this.sessions.has(chatId)) {
      return this.sendMessagesViaHandover({
        trigger,
        chatId,
        messageId,
        messages,
        abortSignal,
        body,
        metadata: mergedMetadata,
      });
    }

    // Slim wire — at most ONE message per record. The agent rebuilds prior
    // history from its durable S3 snapshot + session.out replay at run boot
    // (or `hydrateMessages`, if registered).
    //
    //   - "submit-message": ship the latest message (new user message OR a
    //     tool-approval-responded assistant message). Throw if absent.
    //     Assistant messages with already-resolved tool parts are slimmed
    //     to just their resolution payload — reasoning blobs, prior text,
    //     and tool `input` stay on the agent side (rebuilt from snapshot
    //     or `hydrateMessages`). Keeps continuation payloads under the
    //     `.in/append` cap on reasoning-heavy turns.
    //   - "regenerate-message": omit `message`; the agent slices its own
    //     history (drops the trailing assistant) and re-runs.
    if (trigger === "submit-message" && messages.length === 0) {
      throw new Error(
        "TriggerChatTransport.sendMessages: 'submit-message' trigger requires at least one message"
      );
    }
    const wirePayload: ChatTaskWirePayload = {
      ...((body as Record<string, unknown>) ?? {}),
      ...(trigger === "submit-message"
        ? { message: slimSubmitMessageForWire(messages.at(-1)) }
        : {}),
      chatId,
      trigger,
      messageId,
      metadata: mergedMetadata,
    };

    const state = await this.ensureSessionState(chatId);
    this.countTurnSend(state);

    // Generated outside the closure so auth-retries reuse the same part id
    // and the server-side dedupe sees one logical append.
    const partId = crypto.randomUUID();
    const serializedBody = this.serializeInputChunk({ kind: "message", payload: wirePayload });
    const sendChatMessage = (token: string) =>
      this.appendInputChunk(chatId, token, serializedBody, partId);

    const inSeq = await this.sendWithEvents(
      chatId,
      trigger,
      {
        messageId: messageId ?? messages.at(-1)?.id,
        partId,
        bodyBytes: byteLength(serializedBody),
      },
      () => this.callWithAuthRetry(chatId, state, sendChatMessage)
    );

    // The new turn supersedes any in-flight stream, and registers its own
    // controller now: the lookup below can take seconds, and a stop or a reconnect
    // in that window must find this turn, not an empty slot.
    const turnAbort = this.supersedeActiveStream(chatId);

    // Read before `activeInputSeq` is overwritten below.
    const replacesUnfinishedTurn = this.replacesUnfinishedTurn(state, inSeq);
    state.activeInputSeq = inSeq;
    state.isStreaming = true;
    state.turnStart = this.sendTurnStart(state, replacesUnfinishedTurn);
    state.outstandingTurnAbandoned = false;
    this.notifySessionChange(chatId, state);

    const lookup = linkSignals(abortSignal, turnAbort.signal);
    let located: Awaited<ReturnType<typeof this.locateTurnStart>>;
    try {
      located = await this.locateTurnStart(chatId, state, inSeq, lookup.signal);
    } finally {
      lookup.dispose();
    }
    // A stop, or a newer send, ended this turn's stream during the lookup. The
    // stream was unregistered then, and the new owner holds the entry and the tab
    // claim: subscribing would take them back.
    if (turnAbort.signal.aborted) return closedStream();

    // Owning turn: aborting this live send stops the turn the user drives.
    return this.subscribeToSessionStream(state, abortSignal, chatId, {
      streamAbort: turnAbort,
      sinceInSeq: inSeq,
      sendStopOnAbort: true,
      ...located,
      holdUntilBoundary: located.holdUntilBoundary || replacesUnfinishedTurn,
    });
  };

  /**
   * First-turn-only path used when `headStart` is configured. POSTs the
   * wire payload to the customer's `chat.handover` route handler and
   * pipes its SSE response back as a UIMessageChunk stream. Hydrates
   * session state from response headers so subsequent turns bypass
   * the endpoint and use the direct `session.in` path.
   */
  private async sendMessagesViaHandover(args: {
    trigger: "submit-message" | "regenerate-message";
    chatId: string;
    messageId: string | undefined;
    messages: UIMessage[];
    abortSignal: AbortSignal | undefined;
    body: ChatRequestOptions["body"];
    metadata: Record<string, unknown> | undefined;
  }): Promise<ReadableStream<UIMessageChunk>> {
    if (!this.headStart) {
      throw new Error("sendMessagesViaHandover called without headStart configured");
    }

    // Head-start ships full UIMessage history via `headStartMessages`. The
    // route handler runs on the customer's own HTTP endpoint (NOT
    // `/realtime/v1/sessions/{id}/in/append`), so the 512 KiB body cap
    // doesn't apply. The agent's run boot consumes `headStartMessages` ONLY
    // when no snapshot exists yet (very first turn) — see plan section B.3.
    const wirePayload: ChatTaskWirePayload = {
      ...((args.body as Record<string, unknown>) ?? {}),
      headStartMessages: args.messages,
      chatId: args.chatId,
      trigger: args.trigger,
      messageId: args.messageId,
      metadata: args.metadata,
    };

    let response!: Response;
    const serializedBody = JSON.stringify(wirePayload);
    await this.sendWithEvents(
      args.chatId,
      "head-start",
      {
        messageId: args.messageId ?? args.messages.at(-1)?.id,
        bodyBytes: byteLength(serializedBody),
      },
      async () => {
        response = await fetch(this.headStart!, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...this.extraHeaders,
          },
          body: serializedBody,
          signal: args.abortSignal,
        });

        if (!response.ok) {
          const err = new Error(
            `chat.handover endpoint returned ${response.status} ${response.statusText}`
          ) as Error & { status: number };
          err.status = response.status;
          throw err;
        }
      }
    );
    if (!response.body) {
      throw new Error("chat.handover endpoint returned no response body");
    }

    // Hydrate session state from response headers so subsequent turns
    // skip the endpoint and write directly to session.in. Failing fast
    // when the header is missing avoids a quiet degraded state where
    // every later turn re-runs the handover route instead of taking
    // the slim-wire path.
    const accessToken = response.headers.get("X-Trigger-Chat-Access-Token");
    const chatId = args.chatId;
    if (!accessToken) {
      throw new Error(
        "chat.handover response is missing the X-Trigger-Chat-Access-Token header. chat.agent's handover endpoint must echo the session PAT so the transport can hydrate."
      );
    }
    const state: ChatSessionState = {
      publicAccessToken: accessToken,
      isStreaming: true,
      turnStart: { lastEventId: undefined },
    };
    this.sessions.set(chatId, state);
    this.notifySessionChange(chatId, state);

    // Step 1 streams from the warm server either way; this says the agent run that owes step 2
    // is parked on an undeployed external deployment id.
    if (response.headers.get("X-Trigger-Chat-Pending-Version") === "1") {
      this.emitEvent({
        type: "run-pending-version",
        chatId,
        timestamp: Date.now(),
        source: "head-start",
      });
    }

    // Filter the parsed UIMessage stream:
    //   - Drop control chunks (`trigger:turn-complete`,
    //     `trigger:session-state`) before they reach AI SDK — they
    //     aren't valid UIMessageChunks and the AI SDK chunk parser
    //     would reject them.
    //   - On `trigger:turn-complete`, clear `isStreaming` so the
    //     useChat resume / reconnectToStream path doesn't open a
    //     second `session.out` subscription on top of our stitched
    //     response.
    //   - On `trigger:session-state`, hydrate `state.lastEventId`
    //     with the agent's final S2 event id. Without this, turn 2's
    //     `session.out` subscribe reads from the start and replays
    //     turn 1's chunks back into the UI.
    //   - On stream end (handover-skip case — no
    //     `trigger:turn-complete` arrives, customer's stream just
    //     ends), also clear `isStreaming` for the same reason.
    const sessions = this.sessions;
    const notifyChange = (id: string, state: ChatSessionState) =>
      this.notifySessionChange(id, state);
    const TRIGGER_TURN_COMPLETE = "trigger:turn-complete";
    const TRIGGER_SESSION_STATE = "trigger:session-state";
    const clearStreaming = () => {
      const state = sessions.get(chatId);
      if (state && state.isStreaming) {
        state.isStreaming = false;
        state.turnStart = undefined;
        notifyChange(chatId, state);
      }
    };
    const setLastEventId = (lastEventId: string) => {
      const state = sessions.get(chatId);
      if (state) {
        state.lastEventId = lastEventId;
        notifyChange(chatId, state);
      }
    };
    const emit = (event: ChatTransportEvent) => this.emitEvent(event);
    const attribution = () => this.turnAttribution(chatId);
    let sawFirstChunk = false;

    emit({
      type: "stream-connected",
      chatId,
      timestamp: Date.now(),
      resumed: false,
      messageId: this.lastTurnSends.get(chatId)?.messageId,
    });

    const piped = response.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(parseUIMessageSseTransform())
      .pipeThrough(
        new TransformStream<UIMessageChunk, UIMessageChunk>({
          transform(chunk, controller) {
            if (chunk && typeof chunk === "object") {
              const type = (chunk as { type?: unknown }).type;
              if (type === TRIGGER_TURN_COMPLETE) {
                clearStreaming();
                emit({
                  type: "turn-completed",
                  chatId,
                  timestamp: Date.now(),
                  lastEventId: sessions.get(chatId)?.lastEventId,
                  ...attribution(),
                });
                return; // drop — not a real UIMessageChunk
              }
              if (type === TRIGGER_SESSION_STATE) {
                const lastEventId = (chunk as { lastEventId?: unknown }).lastEventId;
                if (typeof lastEventId === "string") {
                  setLastEventId(lastEventId);
                }
                return; // drop
              }
            }
            if (!sawFirstChunk) {
              sawFirstChunk = true;
              emit({
                type: "first-chunk",
                chatId,
                timestamp: Date.now(),
                chunkType: (chunk as { type?: string } | undefined)?.type,
                ...attribution(),
              });
            }
            controller.enqueue(chunk);
          },
          flush() {
            clearStreaming();
          },
        })
      );

    // Pump wrapper: a TransformStream can't observe upstream errors, so
    // read here to emit stream-error (aborts close cleanly, matching the
    // session subscribe path).
    const pipedReader = piped.getReader();
    return new ReadableStream<UIMessageChunk>({
      async pull(controller) {
        try {
          const next = await pipedReader.read();
          if (next.done) {
            controller.close();
            return;
          }
          controller.enqueue(next.value);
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
          emit({
            type: "stream-error",
            chatId,
            timestamp: Date.now(),
            error: error instanceof Error ? error : new Error(String(error)),
            status: typeof errorStatus === "number" ? errorStatus : undefined,
          });
          controller.error(error);
        }
      },
      cancel(reason) {
        return pipedReader.cancel(reason);
      },
    });
  }

  /**
   * Send a steering message during an active stream without disrupting
   * it. The agent's `pendingMessages` config decides whether to inject
   * between tool-call steps or buffer for the next turn.
   */
  sendPendingMessage = async (
    chatId: string,
    message: UIMessage,
    metadata?: Record<string, unknown>
  ): Promise<boolean> => {
    const state = this.sessions.get(chatId);
    if (!state) return false;
    this.countTurnSend(state);

    const mergedMetadata =
      this.defaultMetadata || metadata
        ? { ...(this.defaultMetadata ?? {}), ...(metadata ?? {}) }
        : undefined;

    const wirePayload: ChatTaskWirePayload = {
      message,
      chatId,
      trigger: "submit-message" as const,
      metadata: mergedMetadata,
    };

    const partId = crypto.randomUUID();
    const serializedBody = this.serializeInputChunk({ kind: "message", payload: wirePayload });
    const send = async (token: string) => {
      await this.appendInputChunk(chatId, token, serializedBody, partId);
    };

    try {
      await this.sendWithEvents(
        chatId,
        "steer",
        { messageId: message.id, partId, bodyBytes: byteLength(serializedBody) },
        () => this.callWithAuthRetry(chatId, state, send)
      );
      return true;
    } catch {
      return false;
    }
  };

  /**
   * Re-establish an SSE subscription to a known session. Used after a
   * page refresh: the customer hydrates `sessions` in the constructor,
   * the AI SDK calls `reconnectToStream` to resume the stream.
   */
  reconnectToStream = async (
    options: {
      chatId: string;
      abortSignal?: AbortSignal | undefined;
      /**
       * Whether aborting this subscription sends `{kind:"stop"}` on `.in`.
       * A subscription ending is not session ownership — a passive/watch
       * reader unmounting must never stop a turn it doesn't drive. Only
       * pass `true` from a caller that owns the live turn. @default false
       */
      stopOnAbort?: boolean;
    } & ChatRequestOptions
  ): Promise<ReadableStream<UIMessageChunk> | null> => {
    const state = this.sessions.get(options.chatId);
    if (!state) return null;
    // A closed session has no further turns to resume.
    if (state.closed) return null;

    // Watch is a standing subscription: a settled session is exactly the
    // state it waits in, so a completed last turn must not block the resume.
    if (state.isStreaming === false && !this.watchMode) return null;
    if (this.activeStreams.has(options.chatId)) return null;

    const abortController = new AbortController();
    this.activeStreams.set(options.chatId, abortController);

    const abortSignal = options.abortSignal
      ? AbortSignal.any([options.abortSignal, abortController.signal])
      : abortController.signal;

    // A resume is a fresh consumer: replay the in-flight turn from its first
    // record, as a reload does (`toPersisted`), not from the last one a
    // previous reader consumed.
    if (state.turnStart) state.lastEventId = state.turnStart.lastEventId;

    // A reload with no persisted cursor would read from the oldest retained
    // record and replay the previous turn ahead of the one it resumes. The turn's
    // `.in` seq is persisted, so find where it starts the way a send does.
    const inSeq = state.activeInputSeq;
    // The stream's own abort listener doesn't exist until the subscription does,
    // and the lookup yields even with a cursor. A resume that writes no stop on
    // abort lets go of its slot and claim the moment its consumer aborts (a
    // remount's resume follows at once); an owning one is stopped by that
    // listener once the stream exists, as a send is.
    const consumerSignal = options.abortSignal;
    const freeOnAbort = () => {
      abortController.abort();
      this.releaseIfOwner(options.chatId, abortController);
    };
    const watchConsumer = consumerSignal && !consumerSignal.aborted && !options.stopOnAbort;
    if (watchConsumer) consumerSignal.addEventListener("abort", freeOnAbort, { once: true });
    let located: Awaited<ReturnType<typeof this.locateTurnStart>>;
    try {
      located = await this.locateTurnStart(options.chatId, state, inSeq, abortSignal);
    } finally {
      if (watchConsumer) consumerSignal.removeEventListener("abort", freeOnAbort);
    }
    // A send that arrived during the lookup superseded this reader and owns the
    // stream now, and a consumer that aborted it let go of the slot: subscribing
    // would take both back.
    if (abortController.signal.aborted) return null;

    return this.subscribeToSessionStream(state, abortSignal, options.chatId, {
      streamAbort: abortController,
      resumed: true,
      sendStopOnAbort: options.stopOnAbort ?? false,
      sinceInSeq: inSeq,
      ...located,
      // Reconnect-on-reload opts into the server's settled-peek shortcut
      // so the SSE doesn't hang for 60s when no turn is in flight. A known
      // active input must not peek because the previous turn's completion
      // can remain at the tail until the current turn writes its first chunk.
      // Watch mode must NOT peek: a settled peek between turns closes the
      // standing subscription, so the viewer never sees the next turn.
      peekSettled: !this.watchMode && inSeq === undefined,
    });
  };

  /**
   * Stop the current generation. Sends `{kind:"stop"}` on `.in`; the
   * agent aborts its `streamText` call but stays alive for the next
   * message.
   */
  stopGeneration = async (chatId: string): Promise<boolean> => {
    const state = this.sessions.get(chatId);
    if (!state) return false;

    const partId = crypto.randomUUID();
    const serializedBody = this.serializeInputChunk({ kind: "stop" });
    const send = async (token: string) => {
      await this.appendInputChunk(chatId, token, serializedBody, partId);
    };

    try {
      await this.sendWithEvents(
        chatId,
        "stop",
        { partId, bodyBytes: byteLength(serializedBody) },
        () => this.callWithAuthRetry(chatId, state, send)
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

    const activeStream = this.activeStreams.get(chatId);
    if (activeStream) {
      activeStream.abort();
      this.activeStreams.delete(chatId);
    }
    // Release here, not in the stream teardown: that only releases while it
    // still owns the map entry, and we just deleted it. Unlike a supersede,
    // no successor stream follows a stop, so the claim would never be freed
    // and other tabs would stay read-only until this one closes.
    this.coordinator?.release(chatId);

    // The turn won't reach its turn-complete on this client (we just
    // aborted the reader), so clear the streaming flag here and persist —
    // otherwise a reload resumes mid-turn and replays the chunks the user
    // explicitly stopped.
    state.isStreaming = false;
    state.turnStart = undefined;
    this.notifySessionChange(chatId, state);
    return true;
  };

  /**
   * Clear the supersede gate armed by a stop. Call this when the stopped
   * turn died without ever writing its `trigger:turn-complete` boundary,
   * otherwise the next turn stays gated forever.
   */
  clearSupersedeGate = (chatId: string): void => {
    const state = this.sessions.get(chatId);
    if (!state) return;
    state.skipToTurnComplete = false;
    state.supersededInputSeq = undefined;
    state.outstandingTurnAbandoned = true;
  };

  /**
   * Send a custom action chunk (for `chat.agent`'s `actionSchema` /
   * `onAction` hook). An action is an edit: only `hydrateMessages` and
   * `onAction` fire on the agent side, and the returned stream completes
   * with `trigger:turn-complete` once the edit is persisted. When `onAction`
   * returns `chat.turn()` the turn's response follows on the same stream.
   * Per-action `metadata` is merged over the transport's `clientData`.
   */
  sendAction = async (
    chatId: string,
    action: unknown,
    options?: ChatActionOptions
  ): Promise<ReadableStream<UIMessageChunk>> => {
    if (this.coordinator) {
      if (this.coordinator.isReadOnly(chatId)) {
        throw new Error("This chat is active in another tab");
      }
      this.coordinator.claim(chatId);
    }

    const state = await this.ensureSessionState(chatId);
    this.countTurnSend(state);

    const wirePayload: ChatTaskWirePayload = {
      chatId,
      trigger: "action" as const,
      action,
      metadata:
        this.defaultMetadata || options?.metadata
          ? { ...(this.defaultMetadata ?? {}), ...(options?.metadata ?? {}) }
          : undefined,
    };

    const body = this.serializeInputChunk({ kind: "message", payload: wirePayload });
    const partId = crypto.randomUUID();
    const send = (token: string) => this.appendInputChunk(chatId, token, body, partId);

    const inSeq = await this.sendWithEvents(
      chatId,
      "action",
      { partId, bodyBytes: byteLength(body) },
      () => this.callWithAuthRetry(chatId, state, send)
    );

    // Supersede any in-flight reader before subscribing — same as
    // `sendMessages`. Two concurrent readers both write `state.lastEventId`
    // and the slower one can regress the cursor, replaying records on the
    // next reconnect.
    // Registered before the lookup below, so a stop or reconnect in that window
    // finds this action's stream.
    const turnAbort = this.supersedeActiveStream(chatId);

    // Mark streaming + persist so a reload mid-action resumes (reconnectToStream
    // no-ops when the persisted session says isStreaming: false).
    const replacesUnfinishedTurn = this.replacesUnfinishedTurn(state, inSeq);
    state.activeInputSeq = inSeq;
    state.isStreaming = true;
    state.turnStart = this.sendTurnStart(state, replacesUnfinishedTurn);
    state.outstandingTurnAbandoned = false;
    this.notifySessionChange(chatId, state);

    const lookup = linkSignals(options?.abortSignal, turnAbort.signal);
    let located: Awaited<ReturnType<typeof this.locateTurnStart>>;
    try {
      located = await this.locateTurnStart(chatId, state, inSeq, lookup.signal);
    } finally {
      lookup.dispose();
    }
    // Same as `sendMessages`: a stop or a newer send already ended this stream.
    if (turnAbort.signal.aborted) return closedStream();

    // Owning action: aborting this send stops the turn the user drives.
    return this.subscribeToSessionStream(state, options?.abortSignal, chatId, {
      streamAbort: turnAbort,
      sinceInSeq: inSeq,
      sendStopOnAbort: true,
      onSettled: options?.onSettled,
      ...located,
      holdUntilBoundary: located.holdUntilBoundary || replacesUnfinishedTurn,
    });
  };

  // -------------------------------------------------------------------------
  // External-state surface
  // -------------------------------------------------------------------------

  getSession = (chatId: string): ChatSessionPersistedState | undefined => {
    const state = this.sessions.get(chatId);
    if (!state) return undefined;
    return this.toPersisted(state);
  };

  setSession(chatId: string, session: ChatSessionPersistedState): void {
    const state = this.applyPendingResumeCursor(chatId, {
      publicAccessToken: session.publicAccessToken,
      lastEventId: session.lastEventId,
      activeInputSeq: session.activeInputSeq,
      isStreaming: session.isStreaming,
    });
    if (state.isStreaming) state.turnStart = { lastEventId: state.lastEventId };
    this.sessions.set(chatId, state);
    this.notifySessionChange(chatId, state);
  }

  /**
   * Seed the `.out` resume cursor from a loaded transcript. Applied to the
   * session now if it exists, otherwise held until the session is created so
   * the first live subscription opens past the persisted history instead of
   * replaying it. Never moves an existing cursor backward: the transcript load
   * is async, so a live `.out` record can already have advanced the session
   * past the snapshot, and overwriting it would replay those records. With a
   * sent turn outstanding, the transcript's `.in` cursor (`lastInEventId`)
   * decides (`takesTranscriptCursor`).
   */
  seedResumeCursor = (chatId: string, lastEventId: string, lastInEventId?: string): void => {
    const existing = this.sessions.get(chatId);
    if (existing?.publicAccessToken) {
      if (this.takesTranscriptCursor(existing, lastInEventId)) {
        existing.lastEventId = lastEventId;
        if (existing.turnStart?.lastEventId === undefined && existing.isStreaming) {
          existing.turnStart = { lastEventId };
        }
        this.notifySessionChange(chatId, existing);
      }
      this.pendingResumeCursors.delete(chatId);
      return;
    }
    this.pendingResumeCursors.set(chatId, { lastEventId, lastInEventId });
  };

  private applyPendingResumeCursor(chatId: string, state: ChatSessionState): ChatSessionState {
    const pending = this.pendingResumeCursors.get(chatId);
    if (pending !== undefined && this.takesTranscriptCursor(state, pending.lastInEventId)) {
      state.lastEventId = pending.lastEventId;
    }
    this.pendingResumeCursors.delete(chatId);
    return state;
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
  private takesTranscriptCursor(
    state: ChatSessionState,
    lastInEventId: string | undefined
  ): boolean {
    if (state.lastEventId !== undefined) return false;
    if (state.activeInputSeq === undefined || lastInEventId === undefined) return true;
    const handledThrough = Number.parseInt(lastInEventId, 10);
    return Number.isNaN(handledThrough) || handledThrough >= state.activeInputSeq;
  }

  setOnSessionChange(
    callback: ((chatId: string, session: ChatSessionPersistedState | null) => void) | undefined
  ): void {
    this._onSessionChange = callback;
  }

  /** Update the `onEvent` callback without recreating the transport. */
  setOnEvent(callback: ((event: ChatTransportEvent) => void) | undefined): void {
    this._onEvent = callback;
  }

  private emitEvent(event: ChatTransportEvent): void {
    const cb = this._onEvent;
    if (!cb) return;
    try {
      cb(event);
    } catch {
      // observability must never break the chat
    }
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
  private countTurnSend(state: ChatSessionState): void {
    state.turnSends = (state.turnSends ?? 0) + 1;
  }

  /**
   * For a stop written now, which waits on a token renewal that nobody waits for
   * and so must not fire into a later turn. Returns `isCurrent`: whether the
   * session is still the one it was written for and no send has begun since,
   * whatever that send's outcome. A stop that gives up when it should not is the
   * safe side; one that goes out after a send that landed cancels that turn's reply.
   */
  private stopIsCurrent(chatId: string, state: ChatSessionState): () => boolean {
    const recorded = state.turnSends ?? 0;
    return () => this.sessions.get(chatId) === state && (state.turnSends ?? 0) === recorded;
  }

  /** Run a send op, emitting the terminal message-sent / message-send-failed event. */
  private async sendWithEvents<T>(
    chatId: string,
    source: ChatTransportSendSource,
    extras: { messageId?: string; partId?: string; bodyBytes?: number },
    op: () => Promise<T>
  ): Promise<T> {
    const startedAt = Date.now();
    try {
      const result = await op();
      const turnProducing =
        source === "submit-message" || source === "regenerate-message" || source === "head-start";
      if (turnProducing) {
        this.lastTurnSends.set(chatId, { messageId: extras.messageId, at: Date.now() });
      }
      this.emitEvent({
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
      this.emitEvent({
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

  /** Attribution fields for response-side events. */
  private turnAttribution(chatId: string): { messageId?: string; sinceSendMs?: number } {
    const lastSend = this.lastTurnSends.get(chatId);
    if (!lastSend) return {};
    return { messageId: lastSend.messageId, sinceSendMs: Date.now() - lastSend.at };
  }

  /**
   * Update the transport's `clientData`. Used by `useTriggerChatTransport`
   * to keep the latest value reachable from inside `startSession` and
   * the per-turn `metadata` merge without recreating the transport.
   *
   * Reads always go through the live field — closures around the
   * transport see the latest value the next time they fire.
   */
  setClientData(clientData: Record<string, unknown> | undefined): void {
    this.defaultMetadata = clientData;
  }

  /**
   * Update the request-time callbacks. Same reason as `setClientData`:
   * a host that rebuilds these per render (a dashboard navigating between
   * projects) would otherwise keep hitting the endpoint captured at
   * construction. Every read goes through the live field, so the next
   * request uses the latest callback.
   */
  setAccessToken(accessToken: (params: AccessTokenParams) => string | Promise<string>): void {
    this.resolveAccessToken = accessToken;
  }

  setStartSession(
    startSession:
      | ((params: StartSessionParams<Record<string, unknown>>) => Promise<StartSessionResult>)
      | undefined
  ): void {
    this.resolveStartSession = startSession;
  }

  setFetch(fetchOverride: ChatFetchOverride | undefined): void {
    this.fetchOverride = fetchOverride;
  }

  // -------------------------------------------------------------------------
  // Multi-tab coordination passthrough
  // -------------------------------------------------------------------------

  isReadOnly(chatId: string): boolean {
    return this.coordinator?.isReadOnly(chatId) ?? false;
  }
  hasClaim(chatId: string): boolean {
    return this.coordinator?.hasClaim(chatId) ?? false;
  }
  addReadOnlyListener(fn: (chatId: string, isReadOnly: boolean) => void): void {
    this.coordinator?.addListener(fn);
  }
  removeReadOnlyListener(fn: (chatId: string, isReadOnly: boolean) => void): void {
    this.coordinator?.removeListener(fn);
  }
  broadcastMessages(chatId: string, messages: unknown[]): void {
    this.coordinator?.broadcastMessages(chatId, messages);
  }
  addMessagesListener(fn: (chatId: string, messages: unknown[]) => void): void {
    this.coordinator?.addMessagesListener(fn);
  }
  removeMessagesListener(fn: (chatId: string, messages: unknown[]) => void): void {
    this.coordinator?.removeMessagesListener(fn);
  }
  dispose(): void {
    // Tear down any open session.out subscriptions before the coordinator
    // goes away. Otherwise controllers in `activeStreams` keep reading
    // until they time out, leaking network and memory on every
    // unmount/navigation.
    for (const controller of this.activeStreams.values()) {
      controller.abort();
    }
    this.activeStreams.clear();
    this.coordinator?.dispose();
    this.coordinator = null;
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  private serializeInputChunk(chunk: ChatInputChunk): string {
    return JSON.stringify(chunk);
  }

  private toPersisted = (state: ChatSessionState): ChatSessionPersistedState => ({
    publicAccessToken: state.publicAccessToken,
    lastEventId: state.turnStart ? state.turnStart.lastEventId : state.lastEventId,
    activeInputSeq: state.activeInputSeq,
    isStreaming: state.isStreaming,
    closed: state.closed,
    closedReason: state.closedReason,
  });

  /**
   * Flip a session to closed and tell listeners once. Terminal: sends and
   * reconnects stop from here on, and there is no reopening.
   */
  private markSessionClosed(
    chatId: string,
    state: ChatSessionState,
    reason: string | undefined,
    source: "stream" | "append"
  ): void {
    if (state.closed) return;

    state.closed = true;
    if (reason) state.closedReason = reason;
    state.isStreaming = false;
    state.turnStart = undefined;
    state.activeInputSeq = undefined;
    state.skipToTurnComplete = false;
    state.supersededInputSeq = undefined;

    this.emitEvent({
      type: "session-closed",
      chatId,
      timestamp: Date.now(),
      ...(reason ? { reason } : {}),
      source,
    });
    this.notifySessionChange(chatId, state);
    this.coordinator?.release(chatId);
  }

  /**
   * Whether the conversation has been closed — by the agent via
   * `chat.close()`, or from outside via `sessions.close()`. Closed is
   * one-way: the transport refuses further sends and reconnects, and the
   * transcript stays readable.
   */
  sessionStatus = (chatId: string): "open" | "closed" =>
    this.sessions.get(chatId)?.closed ? "closed" : "open";

  /** The reason the session was closed, when one was given. */
  sessionClosedReason = (chatId: string): string | undefined =>
    this.sessions.get(chatId)?.closedReason;

  private notifySessionChange(chatId: string, session: ChatSessionState | null): void {
    if (!this._onSessionChange) return;
    this._onSessionChange(chatId, session ? this.toPersisted(session) : null);
  }

  /**
   * Resolves the session state for a chatId, starting the session if
   * needed (and `getStartToken` is configured). Customers who provide
   * `accessToken` but no `getStartToken` are expected to have created
   * the session server-side; in that case the first `accessToken` call
   * returns a fresh session PAT.
   */
  private async ensureSessionState(chatId: string): Promise<ChatSessionState> {
    const existing = this.sessions.get(chatId);
    if (existing?.publicAccessToken) return existing;

    if (this.resolveStartSession) {
      // Lazily start: customer's server action creates the session and
      // returns a PAT. Idempotent on `(env, externalId)` so concurrent
      // tabs / repeat calls converge to the same session.
      const inflight = this.pendingStarts.get(chatId);
      if (inflight) return inflight;
      const promise = this.doStart(chatId).finally(() => {
        this.pendingStarts.delete(chatId);
      });
      this.pendingStarts.set(chatId, promise);
      return promise;
    }

    // No `startSession` configured. Customer fully manages session
    // lifecycle externally — they're expected to have hydrated
    // `sessions: { ... }` already, or the very first `accessToken` call
    // returns a PAT for an out-of-band-created session.
    const token = await this.resolveAccessToken({ chatId });
    const state = this.applyPendingResumeCursor(chatId, { publicAccessToken: token });
    this.sessions.set(chatId, state);
    this.notifySessionChange(chatId, state);
    return state;
  }

  private async doStart(chatId: string): Promise<ChatSessionState> {
    if (!this.resolveStartSession) {
      throw new Error(
        "TriggerChatTransport: `startSession` is required to call `start()` / `preload()`. Either provide it or pre-hydrate the session via `sessions: { ... }`."
      );
    }

    const { publicAccessToken, pendingVersion } = await this.resolveStartSession({
      taskId: this.taskId,
      chatId,
      clientData: (this.defaultMetadata ?? {}) as Record<string, unknown>,
    });

    if (pendingVersion) {
      this.emitEvent({
        type: "run-pending-version",
        chatId,
        timestamp: Date.now(),
        source: "start",
      });
    }

    const state = this.applyPendingResumeCursor(chatId, {
      publicAccessToken,
      isStreaming: false,
    });
    this.sessions.set(chatId, state);
    this.notifySessionChange(chatId, state);
    return state;
  }

  /**
   * Run `op` with the session's stored PAT. On 401/403, refresh the PAT
   * via `accessToken` and retry once. Surfaces non-auth errors as-is.
   */
  private resolveBaseURL(ctx: ChatTransportEndpointContext): string {
    const raw = this.resolveBaseURLFn(ctx);
    return raw.replace(/\/$/, "");
  }

  /**
   * `fetchClient` for an `out` subscription. Reads `this.fetchOverride` on
   * every call, not once per subscription: a watch-mode subscription
   * reconnects for the lifetime of the page, and `setFetch` may have swapped
   * the override in between.
   */
  private sseFetchClient(ctx: ChatTransportEndpointContext): typeof fetch {
    return ((input, init) => {
      const override = this.fetchOverride;
      if (!override) return fetch(input, init);
      if (typeof input === "string") {
        return override(input, init ?? {}, ctx);
      }
      if (input instanceof URL) {
        return override(input.toString(), init ?? {}, ctx);
      }
      // Request — preserve its url + intrinsic init, let any provided init
      // override on top (matches fetch(Request, init) semantics).
      return override(
        input.url,
        {
          method: input.method,
          headers: input.headers,
          signal: input.signal,
          ...(init ?? {}),
        },
        ctx
      );
    }) as typeof fetch;
  }

  private async doFetch(
    ctx: ChatTransportEndpointContext,
    url: string,
    init: RequestInit
  ): Promise<Response> {
    return this.fetchOverride ? this.fetchOverride(url, init, ctx) : fetch(url, init);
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
  private replacesUnfinishedTurn(state: ChatSessionState, inSeq: number | undefined): boolean {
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
  private sendTurnStart(
    state: ChatSessionState,
    replacesUnfinishedTurn: boolean
  ): { lastEventId: string | undefined } {
    return { lastEventId: replacesUnfinishedTurn ? undefined : state.lastEventId };
  }

  /**
   * Free the chat's `activeStreams` slot and tab claim, but only while `controller`
   * still owns the slot: a stop or a newer send took it over, and the claim with it.
   */
  private releaseIfOwner(chatId: string, controller: AbortController): void {
    if (this.activeStreams.get(chatId) !== controller) return;
    this.activeStreams.delete(chatId);
    this.coordinator?.release(chatId);
  }

  /**
   * Abort the chat's in-flight stream, if any, and register a fresh controller as
   * the active one. The caller hands it to `subscribeToSessionStream`, which then
   * owns it; until then it stands for a stream still being set up.
   */
  private supersedeActiveStream(chatId: string): AbortController {
    const previous = this.activeStreams.get(chatId);
    const controller = new AbortController();
    // Take the entry before aborting the old stream: its abort listener frees the
    // entry (and the tab claim) it still owns, and must find ours here instead.
    this.activeStreams.set(chatId, controller);
    previous?.abort();
    return controller;
  }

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
   * session's own token and `fetch` override, and never per chunk.
   */
  private async locateTurnStart(
    chatId: string,
    state: ChatSessionState,
    inSeq: number | undefined,
    abortSignal: AbortSignal | undefined
  ): Promise<{
    holdUntilBoundary: boolean;
    startCursor: string | undefined;
    abortedWhileLocating: boolean;
  }> {
    // A function, so the check after the lookup isn't narrowed by the one before it.
    const isAborted = () => abortSignal?.aborted === true;
    const abortedBefore = isAborted();
    const found = await this.findTurnStart(chatId, state, inSeq, abortSignal);
    return { ...found, abortedWhileLocating: !abortedBefore && isAborted() };
  }

  /**
   * Reads pages of a chat's `.out/records` with the session's own token and
   * `fetch` override: the turn-start lookup, and the read-back of a turn a
   * stream dropped as another's.
   */
  private outRecordsPages(
    chatId: string,
    state: ChatSessionState,
    /**
     * Renews the session token, once per page, when a read is refused for it:
     * the fresh token, or undefined when the caller is no longer current.
     */
    renewToken: () => Promise<string | undefined>
  ) {
    const ctx: ChatTransportEndpointContext = { endpoint: "out", chatId };
    const outUrl = sessionOutUrl(this.resolveBaseURL(ctx), chatId);
    const fetchClient = this.sseFetchClient(ctx);
    const headersFor = (token: string) => ({
      ...this.extraHeaders,
      Authorization: `Bearer ${token}`,
      "x-trigger-source": "sdk",
    });
    return (afterEventId: string | undefined, signal: AbortSignal) =>
      drainOutRecordsPage({
        outUrl,
        afterEventId,
        headers: headersFor(state.publicAccessToken),
        renewHeaders: async () => {
          const fresh = await renewToken();
          return fresh === undefined ? undefined : headersFor(fresh);
        },
        signal,
        fetchClient,
      });
  }

  /**
   * Renew the session token through `accessToken`. It is async, so the caller
   * (a stream, or a turn-start lookup) may have been cancelled, or the chat's
   * session replaced, by the time it resolves: `isCurrent` says whether the
   * result is still its to publish. Returns the fresh token, or undefined when
   * it is not, leaving the newer state alone.
   */
  private async renewSessionToken(
    chatId: string,
    state: ChatSessionState,
    isCurrent: () => boolean
  ): Promise<string | undefined> {
    const fresh = await this.resolveAccessToken({ chatId });
    if (!isCurrent()) return undefined;
    state.publicAccessToken = fresh;
    this.notifySessionChange(chatId, state);
    return fresh;
  }

  /**
   * `startCursor` is where a stream that holds starts reading. It is not the
   * session's cursor: that is persisted, and a reload restoring a cursor skips
   * the lookup and so the hold, delivering an earlier message's unmarked answer.
   * The state catches up once the held chunks are placed.
   */
  private async findTurnStart(
    chatId: string,
    state: ChatSessionState,
    inSeq: number | undefined,
    abortSignal: AbortSignal | undefined
  ): Promise<{ holdUntilBoundary: boolean; startCursor: string | undefined }> {
    const noCursor = (holdUntilBoundary: boolean) => ({
      holdUntilBoundary,
      startCursor: undefined,
    });
    if (inSeq === undefined || state.lastEventId !== undefined) return noCursor(false);
    // A stop is outstanding: the stream skips records up to the stopped turn's
    // boundary, which is only right when it reads from before that boundary. A
    // cursor past it would have the gate swallow this turn instead.
    if (state.skipToTurnComplete) return noCursor(true);

    // A window ending on a boundary no cursor or marker places is taken as the
    // turn's own: a reconnect resumes a turn sent before the page closed, which
    // may have ended since, and a send's reply may already be on `.out`.
    const found = await searchTurnStart(
      inSeq,
      abortSignal,
      this.outRecordsPages(chatId, state, () =>
        this.renewSessionToken(
          chatId,
          state,
          () => abortSignal?.aborted !== true && this.sessions.get(chatId) === state
        )
      ),
      "own"
    );
    // A stop can land while the lookup is in flight; a caller abort is the same,
    // the stream posts the stop for it.
    if (state.skipToTurnComplete || abortSignal?.aborted) return noCursor(true);
    if (found.kind === "unsupported") {
      this.outRecordsUnsupported.warnOnce();
      return noCursor(true);
    }
    if (found.kind === "failed") return noCursor(true);
    if (found.hold) {
      return { holdUntilBoundary: true, startCursor: found.cursor?.toString() };
    }
    if (found.cursor !== undefined) {
      state.lastEventId = String(found.cursor);
      // The turn's resume point moves with it: a reload mid-turn starts here, not
      // from the window start.
      if (state.turnStart) state.turnStart = { lastEventId: state.lastEventId };
      this.notifySessionChange(chatId, state);
    }
    return noCursor(false);
  }

  private async appendInputChunk(
    chatId: string,
    token: string,
    body: string,
    partId?: string
  ): Promise<number | undefined> {
    const ctx: ChatTransportEndpointContext = { endpoint: "in", chatId };
    const url = `${this.resolveBaseURL(ctx)}/realtime/v1/sessions/${encodeURIComponent(chatId)}/in/append`;
    // extraHeaders first so the fixed headers below win — a transport-wide
    // X-Part-Id must not override the per-append idempotency key.
    const headers: Record<string, string> = {
      ...this.extraHeaders,
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      "x-trigger-source": "sdk",
      "X-Part-Id": partId ?? crypto.randomUUID(),
    };
    const response = await this.doFetch(ctx, url, { method: "POST", headers, body });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const err = new Error(`appendToSessionStream failed: ${response.status} ${text}`) as Error & {
        name: string;
        status: number;
        code?: string;
        closedReason?: string;
      };
      err.name = "TriggerApiError";
      err.status = response.status;
      let parsed: { code?: unknown; closedReason?: unknown } | undefined;
      try {
        parsed = JSON.parse(text) as { code?: unknown; closedReason?: unknown };
      } catch {
        parsed = undefined;
      }
      if (typeof parsed?.code === "string") err.code = parsed.code;
      if (typeof parsed?.closedReason === "string") err.closedReason = parsed.closedReason;
      throw err;
    }
    // The appended record's `.in` seq, for correlating the response stream to
    // this send. Omitted by older webapps / a lost idempotency claim.
    const data = (await response.json().catch(() => undefined)) as
      | { seq?: unknown; pendingVersion?: unknown }
      | undefined;

    if (data?.pendingVersion === true) {
      this.emitEvent({
        type: "run-pending-version",
        chatId,
        timestamp: Date.now(),
        source: "send",
      });
    }

    return appendedInSeq(data);
  }

  private async callWithAuthRetry<T>(
    chatId: string,
    state: ChatSessionState,
    op: (token: string) => Promise<T>,
    /**
     * Set for the stop written when a send is aborted, which nobody waits on and
     * which is not worth a fresh agent: a 404 is final for it (no recreate), and
     * `isCurrent` says whether it is still its to send when a renewal resolves,
     * so a renewed token is not stored or published, nor the stop retried, nor
     * a 409 taken as the session closing, for a session the app replaced or
     * after a newer turn began.
     */
    abortStop?: { isCurrent: () => boolean }
  ): Promise<T> {
    if (state.closed) {
      throw sessionClosedError(chatId, state.closedReason);
    }

    // Every attempt goes through here, so a closed-session refusal is terminal
    // on whichever one hits it. Reaching a 409 from a later attempt and not
    // marking it would leave local status open on a conversation the server
    // has already ended.
    const attempt = async (token: string): Promise<T> => {
      try {
        return await op(token);
      } catch (err) {
        // A stop that is no longer current (the app replaced its session, or a
        // newer send began) says nothing about the session now in place:
        // closing `state` would emit and publish the old one as closed over it.
        if (isSessionClosedError(err) && (abortStop?.isCurrent() ?? true)) {
          // Terminal. Retrying, refreshing the PAT, or recreating the session
          // would all be wrong: the conversation is over.
          this.markSessionClosed(chatId, state, sessionClosedReasonOf(err), "append");
        }
        throw err;
      }
    };

    // 1) Try with the current PAT.
    let authError: unknown;
    try {
      return await attempt(state.publicAccessToken);
    } catch (err) {
      if (isSessionClosedError(err)) throw err;
      if (isSessionNotFoundError(err)) {
        // The cached PAT authenticated but the session doesn't exist here —
        // recreate it and retry.
        if (abortStop) throw err;
        await this.recreateSession(chatId, state);
        return await attempt(state.publicAccessToken);
      }
      if (!isAuthError(err)) throw err;
      authError = err;
    }

    // 2) Auth error — refresh the PAT and retry. (A cross-environment cached
    //    PAT fails auth here because it was signed by another env's keys.)
    const fresh = await this.renewSessionToken(chatId, state, abortStop?.isCurrent ?? (() => true));
    // The stop is no longer current (the session was replaced, or a newer turn
    // began) while the token was being renewed: there is nothing to retry.
    if (fresh === undefined) throw authError;
    // Publishing the token runs the app's `onSessionChange`, which may have started
    // a send of its own: the check inside the renewal ran before it.
    if (abortStop && !abortStop.isCurrent()) throw authError;
    try {
      return await attempt(fresh);
    } catch (err) {
      if (!isSessionNotFoundError(err) || abortStop) throw err;
    }

    // 3) PAT is now valid but the session still 404s — the hydrated session
    //    state is stale (created in a different environment, or before the
    //    sessions upgrade). Recreate the session and retry once.
    await this.recreateSession(chatId, state);
    return await attempt(state.publicAccessToken);
  }

  /**
   * Repair a stale/phantom hydrated session. The cached state pointed at a
   * session that doesn't exist in the current environment (404) — typically
   * because it was persisted against a different trigger environment, or
   * predates the upgrade to the sessions model. Recreate the session via
   * `startSession` and overwrite the cached state **in place** so callers
   * holding a reference (e.g. `sendMessages` before it opens the SSE) pick
   * up the new PAT. The stale `lastEventId` resume cursor is dropped — it
   * pointed at a different environment's stream.
   */
  private async recreateSession(chatId: string, state: ChatSessionState): Promise<void> {
    if (!this.resolveStartSession) {
      throw new Error(
        "TriggerChatTransport: session not found and no `startSession` configured to recreate it. The stored session state for this chat may be stale (e.g. created in a different environment) — provide `startSession` or clear the stored session so a fresh one can be created."
      );
    }
    const { publicAccessToken, pendingVersion } = await this.resolveStartSession({
      taskId: this.taskId,
      chatId,
      clientData: (this.defaultMetadata ?? {}) as Record<string, unknown>,
    });
    if (pendingVersion) {
      this.emitEvent({
        type: "run-pending-version",
        chatId,
        timestamp: Date.now(),
        source: "start",
      });
    }
    state.publicAccessToken = publicAccessToken;
    state.lastEventId = undefined;
    state.isStreaming = false;
    state.turnStart = undefined;
    this.sessions.set(chatId, state);
    this.notifySessionChange(chatId, state);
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
  private subscribeToSessionStream(
    state: ChatSessionState,
    abortSignal: AbortSignal | undefined,
    chatId: string,
    options: {
      /**
       * The controller the caller registered in `activeStreams` for this stream
       * before the lookup that precedes the subscription. The stream only runs
       * while it still owns that entry.
       */
      streamAbort: AbortController;
      sendStopOnAbort?: boolean;
      peekSettled?: boolean;
      resumed?: boolean;
      /** `.in` seq of the send that opened this stream; skip turn-completes below it (earlier turns). */
      sinceInSeq?: number;
      onSettled?: ChatActionOptions["onSettled"];
      /**
       * Hold chunks until a turn-complete says whose they are (see
       * `locateTurnStart`): an earlier turn's are dropped, this turn's released at
       * its own boundary. The persisted cursor only moves past chunks once they
       * are delivered or dropped.
       */
      holdUntilBoundary?: boolean;
      /** Where a holding stream starts reading, in place of the session's cursor. */
      startCursor?: string;
      /**
       * `abortSignal` may have fired while the turn's start was being located,
       * before this listener existed; the turn is already on `.in`, so act on it.
       */
      abortedWhileLocating?: boolean;
    }
  ): ReadableStream<UIMessageChunk> {
    const internalAbort = options.streamAbort;
    // Never register, replace or release what isn't ours: a stop or a newer send
    // took the entry (and the tab claim) while this stream was being set up.
    if (this.activeStreams.get(chatId) !== internalAbort) return closedStream();
    let didSettle = false;
    let stoppedTurn = false;
    const combinedSignal = abortSignal
      ? AbortSignal.any([abortSignal, internalAbort.signal])
      : internalAbort.signal;

    if (abortSignal) {
      const onAbort = () => {
        // A late abort (unmount, or the consumer dropping a drained stream)
        // has no turn to stop: don't gate the next one, don't write a stop.
        const outstanding =
          !state.outstandingTurnAbandoned &&
          (state.isStreaming || state.activeInputSeq !== undefined);
        if (options?.sendStopOnAbort !== false && outstanding && !internalAbort.signal.aborted) {
          stoppedTurn = true;
          state.skipToTurnComplete = true;
          state.supersededInputSeq = state.activeInputSeq;
          // Through the auth retry, as `stopGeneration` sends it, so an expired
          // token doesn't lose it. One part id for every attempt: a refused
          // append writes nothing, so a retry can't write the stop twice.
          const partId = crypto.randomUUID();
          const serializedStop = this.serializeInputChunk({ kind: "stop" });
          this.callWithAuthRetry(
            chatId,
            state,
            async (token) => {
              await this.appendInputChunk(chatId, token, serializedStop, partId);
            },
            // The stop is for the turn being aborted. The agent's stop listener
            // aborts whatever turn is running (a stop carries no turn id), so one
            // that waits out its renewal and lands after the user's next send would
            // cancel that reply: give up once a newer turn may have begun, or once the
            // app replaced the session (its renewal is then dropped, not stored on
            // the old state and published, and the stop is not retried with the new
            // session's token). A 404 is final: a stop must not start an agent.
            { isCurrent: this.stopIsCurrent(chatId, state) }
          ).catch(() => {});
        }
        internalAbort.abort();
        // An abort that wrote no stop means "stop reading", not "the turn
        // ended". Free the slot now so a remount's resume gets a stream
        // instead of null, and so this stream's unwinding end-of-stream
        // block, which only settles the turn for the entry's owner, leaves
        // a turn that is still running alone. A stop keeps the entry: that
        // block then ends the turn.
        if (!stoppedTurn) this.releaseIfOwner(chatId, internalAbort);
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });
      if (options?.abortedWhileLocating && abortSignal.aborted) onAbort();
    }

    const streamUrl = sessionOutUrl(this.resolveBaseURL({ endpoint: "out", chatId }), chatId);

    return new ReadableStream<UIMessageChunk>({
      start: async (controller) => {
        // Track the live subscription so browser wake events can act
        // on it. Three classes of wake:
        //   - `online`: network came back. Existing connection might
        //     be silently dead; force a fresh one.
        //   - `visibilitychange` → visible after long hidden: tab
        //     was backgrounded long enough that the OS likely killed
        //     the TCP socket. Force reconnect.
        //   - `visibilitychange` → visible after short hidden: cheap
        //     wake of any in-flight backoff.
        //   - `pageshow` with `event.persisted`: bfcache restore
        //     (mobile Safari back/forward, app-switcher resume). The
        //     socket is definitely dead. Force reconnect.
        let currentSubscription: SSEStreamSubscription | null = null;
        let hiddenSince: number | null = null;
        const FORCE_RECONNECT_AFTER_HIDDEN_MS = 30_000;

        const onVisibilityChange = () => {
          if (typeof document === "undefined") return;
          if (document.visibilityState === "hidden") {
            hiddenSince = Date.now();
            return;
          }
          const wasHiddenForMs = hiddenSince ? Date.now() - hiddenSince : 0;
          hiddenSince = null;
          if (wasHiddenForMs >= FORCE_RECONNECT_AFTER_HIDDEN_MS) {
            currentSubscription?.forceReconnect();
          } else {
            currentSubscription?.retryNow();
          }
        };

        const onPageShow = (event: Event) => {
          // PageTransitionEvent in browsers; type guard via `persisted`.
          if ((event as PageTransitionEvent).persisted) {
            currentSubscription?.forceReconnect();
          }
        };

        const onOnline = () => currentSubscription?.forceReconnect();

        const teardownWakeListeners =
          typeof document !== "undefined" && typeof window !== "undefined"
            ? (() => {
                document.addEventListener("visibilitychange", onVisibilityChange);
                window.addEventListener("online", onOnline);
                window.addEventListener("pageshow", onPageShow);
                return () => {
                  document.removeEventListener("visibilitychange", onVisibilityChange);
                  window.removeEventListener("online", onOnline);
                  window.removeEventListener("pageshow", onPageShow);
                };
              })()
            : () => {};

        const sseCtx: ChatTransportEndpointContext = { endpoint: "out", chatId };
        const sseFetchClient = this.sseFetchClient(sseCtx);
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
        let readCursor = options.startCursor ?? state.lastEventId;

        const deliverChunk = (chunk: UIMessageChunk, id: string | undefined) => {
          if (!sawFirstChunk) {
            sawFirstChunk = true;
            this.emitEvent({
              type: "first-chunk",
              chatId,
              timestamp: Date.now(),
              chunkType: (chunk as { type?: string }).type,
              lastEventId: id,
              ...this.turnAttribution(chatId),
            });
          }
          controller.enqueue(chunk);
        };

        // Release (`deliver`) or discard what was held, and catch the state's
        // cursor up to everything read.
        const settleHeld = (deliver: boolean) => {
          if (!holdUntilBoundary) return;
          const held = ownership.takeHeld();
          if (deliver) for (const { chunk, id } of held) deliverChunk(chunk, id);
          state.lastEventId = readCursor;
        };

        // This stream ends without its turn's boundary (stopped, or the turn is
        // gone): clear what the saved session says is streaming, but only for the
        // entry's owner. A superseded stream's turn is the replacement's now.
        // `setSession` replaces the cached state without releasing the slot, so the
        // state this stream captured must still be the cached one too.
        const ownsSession = () =>
          this.activeStreams.get(chatId) === internalAbort && this.sessions.get(chatId) === state;

        const endTurnIfOwner = () => {
          if (state.isStreaming && ownsSession()) {
            state.isStreaming = false;
            state.turnStart = undefined;
            this.notifySessionChange(chatId, state);
          }
        };

        // Renew the session token through `accessToken`. The renewal is async, so
        // this stream may have been cancelled, or a newer send may have taken the
        // chat's slot and session, by the time it resolves: that late result must
        // not overwrite the newer state or be published. Returns the fresh token,
        // or undefined when this stream is no longer current, which also ends it.
        const renewSessionToken = async (): Promise<string | undefined> => {
          const fresh = await this.renewSessionToken(
            chatId,
            state,
            () => !combinedSignal.aborted && ownsSession()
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
              ...this.extraHeaders,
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
                ...this.extraHeaders,
                ...(options?.peekSettled ? { "X-Peek-Settled": "1" } : {}),
              };
            },
            signal: combinedSignal,
            timeoutInSeconds: this.streamTimeoutSeconds,
            lastEventId: holdUntilBoundary ? readCursor : state.lastEventId,
            // Reconnect if no decoded record arrives for 60 seconds.
            stallTimeoutMs: 60_000,
            // Bound connected silence while preserving recovery from network failures.
            ...(!this.watchMode && {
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
            const fresh = await renewSessionToken();
            // Cancelled or taken over while the renewal was pending: there is
            // nothing to reconnect.
            if (fresh === undefined) return null;
            return await connectSseOnce(fresh);
          }
        };

        let eofResubscribes = 0;

        const resumeAfterEof = async () => {
          // Watch mode is a standing subscription: it outlives turn-complete
          // (which clears `isStreaming`) and idle windows EOF by design, so the
          // give-up budget doesn't apply. Only abort or a settled session ends it.
          while (
            (this.watchMode || (state.isStreaming && eofResubscribes < MAX_EOF_RESUBSCRIBES)) &&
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
          if (
            state.isStreaming &&
            !currentSubscription?.sessionSettled &&
            !combinedSignal.aborted
          ) {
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

          this.emitEvent({
            type: "stream-connected",
            chatId,
            timestamp: Date.now(),
            resumed: options?.resumed ?? false,
            lastEventId: state.lastEventId,
            messageId: this.lastTurnSends.get(chatId)?.messageId,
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
                  if (!combinedSignal.aborted) settleHeld(true);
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
            if (value.id) {
              state.turnStart ??= { lastEventId: state.lastEventId };
              readCursor = value.id;
              if (!holdUntilBoundary) state.lastEventId = value.id;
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

            if (
              state.skipToTurnComplete &&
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
              if (isBoundaryBeforeSend(value.headers, state.supersededInputSeq)) {
                continue;
              }
              state.skipToTurnComplete = false;
              state.supersededInputSeq = undefined;
              // The stopped turn ends here: start the turn after its boundary so
              // a rewind or reload doesn't replay the tail the gate dropped. The
              // read position, not the state's cursor: a hold-mode reader's lags it.
              if (value.id) {
                state.turnStart = { lastEventId: readCursor };
                this.notifySessionChange(chatId, state);
              }
              // This boundary is the new turn's own, so the gate swallowed its
              // output: fail the turn instead of completing an empty answer, and
              // leave nothing armed for the retry.
              if (
                sinceInSeq !== undefined &&
                gateCursor !== undefined &&
                gateCursor >= sinceInSeq
              ) {
                // The lost boundary may also carry the session close.
                if (headerValue(value.headers, SESSION_CLOSED_HEADER) === "true") {
                  this.markSessionClosed(
                    chatId,
                    state,
                    headerValue(value.headers, SESSION_CLOSED_REASON_HEADER),
                    "stream"
                  );
                }
                // Whatever a hold-mode reader holds is not this turn's: drop it and
                // let the saved cursor pass the records already read.
                settleHeld(false);
                state.activeInputSeq = undefined;
                state.isStreaming = false;
                state.turnStart = undefined;
                this.notifySessionChange(chatId, state);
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
              this.markSessionClosed(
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
              this.emitEvent({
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
                state.lastEventId = cursorBeforeRecord;
                const readBack = await readTurnBack(
                  readBackFrom,
                  Number(value.id),
                  combinedSignal,
                  this.outRecordsPages(chatId, state, renewSessionToken)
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
                for (const chunk of readBack) deliverChunk(chunk, undefined);
                state.lastEventId = readCursor;
              }
              // Later turns on a standing (watch) subscription stream live.
              holdUntilBoundary = false;
              // A close decided during this turn rides out on turn-complete —
              // the last record a reader sees before it ends the stream.
              if (headerValue(value.headers, SESSION_CLOSED_HEADER) === "true") {
                this.markSessionClosed(
                  chatId,
                  state,
                  headerValue(value.headers, SESSION_CLOSED_REASON_HEADER),
                  "stream"
                );
              }

              this.emitEvent({
                type: "turn-completed",
                chatId,
                timestamp: Date.now(),
                lastEventId: state.lastEventId,
                sessionInEventId: headerValue(value.headers, SESSION_IN_EVENT_ID_HEADER),
                ...this.turnAttribution(chatId),
              });
              state.activeInputSeq = undefined;
              sinceInSeq = undefined;
              ownership = new TurnOwnership(undefined, false);
              state.isStreaming = false;
              state.turnStart = undefined;
              this.notifySessionChange(chatId, state);
              this.coordinator?.release(chatId);
              this.coordinator?.broadcastSession(chatId, {
                lastEventId: state.lastEventId,
              });

              // Use this subscription's original append, never mutable session state.
              const inputSeq = options?.sinceInSeq;
              const settledSeq =
                sessionInEventId !== undefined &&
                sessionInEventId.length > 0 &&
                !/\D/.test(sessionInEventId)
                  ? Number(sessionInEventId)
                  : NaN;
              if (
                !didSettle &&
                !combinedSignal.aborted &&
                this.activeStreams.get(chatId) === internalAbort &&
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
              if (this.watchMode) continue;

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
              if (holdUntilBoundary) state.lastEventId = readCursor;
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
            this.notifySessionChange(chatId, state);
          }
          this.emitEvent({
            type: "stream-error",
            chatId,
            timestamp: Date.now(),
            error: error instanceof Error ? error : new Error(String(error)),
            status: typeof errorStatus === "number" ? errorStatus : undefined,
          });
          controller.error(error);
        } finally {
          teardownWakeListeners();
          // Only clear the entry (and drop the tab claim) if it is still
          // ours — a superseding send registers its controller before this
          // teardown runs, and owns the claim from then on.
          this.releaseIfOwner(chatId, internalAbort);
        }
      },
      // A consumer that stops reading without aborting (drops the reader)
      // would otherwise leave the resubscribe loop running forever.
      cancel() {
        internalAbort.abort();
      },
    });
  }
}

/** A stream that is already done: what a superseded or stopped send hands back. */
function closedStream(): ReadableStream<UIMessageChunk> {
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      controller.close();
    },
  });
}

/**
 * One signal that aborts when either input does, without `AbortSignal.any`, which
 * keeps a listener on the caller's long-lived signal for as long as that lives.
 * `dispose` removes ours once the work it covered has settled.
 */
function linkSignals(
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
 * Convenience constructor matching {@link TriggerChatTransport}.
 */
export function createChatTransport(options: TriggerChatTransportOptions): TriggerChatTransport {
  return new TriggerChatTransport(options);
}

export {
  SUB_AGENT_DATA_TYPE,
  createSubAgentMessages,
  type SubAgentChunkBatch,
  type SubAgentDataChunk,
  type SubAgentMessages,
  type SubAgentMessagesOptions,
} from "./subAgentStream.js";

// Server-side agent chat re-exports.
export {
  AgentChat,
  ChatStream,
  type AgentChatOptions,
  type ChatSession,
  type ChatStreamResult,
  type ChatToolCall,
  type ChatToolResult,
  type InferChatClientData,
  type InferChatUIMessage,
} from "./chat-client.js";
