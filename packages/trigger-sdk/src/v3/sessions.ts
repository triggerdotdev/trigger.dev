import { SpanStatusCode } from "@opentelemetry/api";
import type {
  ApiPromise,
  ApiRequestOptions,
  AsyncIterableStream,
  CloseSessionRequestBody,
  ControlEvent,
  CreateSessionRequestBody,
  CreatedSessionResponseBody,
  InitializeSessionStreamResponseLike,
  InputStreamOnceOptions,
  InputStreamOnceResult,
  InputStreamWaitOptions,
  InputStreamWaitWithIdleTimeoutOptions,
  ListSessionsOptions,
  ListedSessionItem,
  PipeStreamOptions,
  PipeStreamResult,
  RetrieveSessionResponseBody,
  SessionTriggerConfig,
  StreamWriteResult,
  UpdateSessionRequestBody,
  WriterStreamOptions,
  CursorPagePromise,
  AnySessionChannel,
  SessionChannel,
  SessionChannelIn,
  SessionChannelName,
  SessionChannelOut,
  SessionChannelShape,
  SessionStreamHandoverRecord,
  WaitpointTokenResult,
} from "@trigger.dev/core/v3";
import {
  decodeSessionRecordOutput,
  InputStreamOncePromise,
  ManualWaitpointPromise,
  SemanticInternalAttributes,
  SessionStreamInstance,
  WaitpointTimeoutError,
  accessoryAttributes,
  apiClientManager,
  ensureReadableStream,
  mergeRequestOptions,
  runtime,
  sessionStreams,
  taskContext,
  trimSessionStream,
  writeSessionControlRecord,
} from "@trigger.dev/core/v3";
import { conditionallyImportAndParsePacket } from "@trigger.dev/core/v3/utils/ioSerialization";
import { withResolvedExternalDeploymentId } from "./externalDeploymentId.js";
import { tracer } from "./tracer.js";
import { traceSessionIdle, traceSessionWait } from "./sessionTracing.js";

export type {
  CloseSessionRequestBody,
  CreateSessionRequestBody,
  CreatedSessionResponseBody,
  ListSessionsOptions,
  ListedSessionItem,
  RetrieveSessionResponseBody,
  UpdateSessionRequestBody,
};

/**
 * `SessionTriggerConfig` as callers supply it. `externalDeploymentId` is normally discovered from
 * the environment, so passing it is optional; pass `null` to opt this chat out of version pinning.
 */
export type SessionTriggerConfigInput = Omit<SessionTriggerConfig, "externalDeploymentId"> & {
  externalDeploymentId?: string | null;
};

/** {@link CreateSessionRequestBody} with the caller-facing trigger config. */
export type CreateSessionInput = Omit<CreateSessionRequestBody, "triggerConfig"> & {
  triggerConfig: SessionTriggerConfigInput;
};

export const sessions = {
  start: startSession,
  retrieve: retrieveSession,
  update: updateSession,
  close: closeSession,
  list: listSessions,
  open,
  defineChannel,
};

// Test hook: lets `@trigger.dev/sdk/ai/test` replace `sessions.open()` with
// an in-memory handle so unit tests don't hit the network. Not part of the
// public API — only `mockChatAgent` installs it.
type SessionOpenImpl = (sessionIdOrExternalId: string) => SessionHandle;
let sessionOpenImpl: SessionOpenImpl | undefined;

export function __setSessionOpenImplForTests(impl: SessionOpenImpl | undefined): void {
  sessionOpenImpl = impl;
}

// Test hook for `sessions.start()`. Sessions are task-bound and the
// `start` call atomically creates the row + triggers the first run on
// the server; in unit tests there's no live API to hit, so a fixture
// implementation can be installed via this setter.
type SessionStartImpl = (
  body: CreateSessionRequestBody
) => Promise<CreatedSessionResponseBody> | CreatedSessionResponseBody;
let sessionStartImpl: SessionStartImpl | undefined;

export function __setSessionStartImplForTests(impl: SessionStartImpl | undefined): void {
  sessionStartImpl = impl;
}

// Test hook for `sessions.close()`. `chat.close()` calls it from inside a
// run, so unit tests need a seam that records the call instead of reaching
// the control plane.
type SessionCloseImpl = (
  sessionIdOrExternalId: string,
  body?: CloseSessionRequestBody
) => Promise<RetrieveSessionResponseBody> | RetrieveSessionResponseBody;
let sessionCloseImpl: SessionCloseImpl | undefined;

export function __setSessionCloseImplForTests(impl: SessionCloseImpl | undefined): void {
  sessionCloseImpl = impl;
}

/**
 * Start a {@link Session} — a stateful execution of an agent, with
 * two-way streaming and durable compute, that can span multiple runs.
 * The server creates the row (idempotent on `externalId`)
 * and triggers the first run from `triggerConfig` in one round-trip.
 * Returns the new run's id and a session-scoped public access token
 * for browser-side use against `.in/append`, `.out` SSE, and
 * `end-and-continue`.
 *
 * If a session with the same `(env, externalId)` already exists,
 * returns the existing row plus the live (or freshly re-triggered) run.
 * Two browser tabs of the same chat converge to one session.
 */
function startSession(
  input: CreateSessionInput,
  requestOptions?: ApiRequestOptions
): ApiPromise<CreatedSessionResponseBody> {
  // Resolved before the test hook so fixtures observe the body that would go on the wire.
  const body = withResolvedExternalDeploymentId(input);

  if (sessionStartImpl) {
    const result = sessionStartImpl(body);
    return Promise.resolve(result) as ApiPromise<CreatedSessionResponseBody>;
  }

  const apiClient = apiClientManager.clientOrThrow();

  const $requestOptions = mergeRequestOptions(
    {
      tracer,
      name: "sessions.start()",
      icon: "sessions",
      attributes: sessionAttributes(body.externalId ?? body.type, {
        type: body.type,
        ...(body.externalId ? { externalId: body.externalId } : {}),
      }),
    },
    requestOptions
  );

  return apiClient.createSession(body, $requestOptions);
}

/**
 * Retrieve a Session by `friendlyId` (`session_*`) or user-supplied
 * `externalId`. The server disambiguates via the `session_` prefix.
 */
function retrieveSession(
  sessionIdOrExternalId: string,
  requestOptions?: ApiRequestOptions
): ApiPromise<RetrieveSessionResponseBody> {
  const apiClient = apiClientManager.clientOrThrow();

  const $requestOptions = mergeRequestOptions(
    {
      tracer,
      name: "sessions.retrieve()",
      icon: "sessions",
      attributes: sessionAttributes(sessionIdOrExternalId),
    },
    requestOptions
  );

  return apiClient.retrieveSession(sessionIdOrExternalId, $requestOptions);
}

/** Update mutable fields on a Session (tags, metadata, externalId). */
function updateSession(
  sessionIdOrExternalId: string,
  body: UpdateSessionRequestBody,
  requestOptions?: ApiRequestOptions
): ApiPromise<RetrieveSessionResponseBody> {
  const apiClient = apiClientManager.clientOrThrow();

  const $requestOptions = mergeRequestOptions(
    {
      tracer,
      name: "sessions.update()",
      icon: "sessions",
      attributes: sessionAttributes(sessionIdOrExternalId),
    },
    requestOptions
  );

  return apiClient.updateSession(sessionIdOrExternalId, body, $requestOptions);
}

/** Mark a Session as closed (terminal, idempotent). */
function closeSession(
  sessionIdOrExternalId: string,
  body?: CloseSessionRequestBody,
  requestOptions?: ApiRequestOptions
): ApiPromise<RetrieveSessionResponseBody> {
  if (sessionCloseImpl) {
    return Promise.resolve(
      sessionCloseImpl(sessionIdOrExternalId, body)
    ) as ApiPromise<RetrieveSessionResponseBody>;
  }

  const apiClient = apiClientManager.clientOrThrow();

  const $requestOptions = mergeRequestOptions(
    {
      tracer,
      name: "sessions.close()",
      icon: "sessions",
      attributes: sessionAttributes(sessionIdOrExternalId, {
        ...(body?.reason ? { reason: body.reason } : {}),
      }),
    },
    requestOptions
  );

  return apiClient.closeSession(sessionIdOrExternalId, body, $requestOptions);
}

/**
 * List Sessions in the current environment with filters + cursor pagination.
 * Returns a {@link CursorPagePromise} so callers can iterate pages with
 * `for await`.
 */
function listSessions(
  options?: ListSessionsOptions,
  requestOptions?: ApiRequestOptions
): CursorPagePromise<typeof ListedSessionItem> {
  const apiClient = apiClientManager.clientOrThrow();

  const $requestOptions = mergeRequestOptions(
    {
      tracer,
      name: "sessions.list()",
      icon: "sessions",
      attributes: {
        ...(options?.type ? { type: toAttr(options.type) } : {}),
        ...(options?.tag ? { tag: toAttr(options.tag) } : {}),
        ...(options?.status ? { status: toAttr(options.status) } : {}),
        ...(options?.externalId ? { externalId: options.externalId } : {}),
      },
    },
    requestOptions
  );

  return apiClient.listSessions(options, $requestOptions);
}

/**
 * Open a lightweight handle to a Session's realtime channels. Does not
 * perform a network call on its own — each channel method hits the
 * corresponding realtime endpoint.
 */
function open(sessionIdOrExternalId: string): SessionHandle {
  if (sessionOpenImpl) return sessionOpenImpl(sessionIdOrExternalId);
  return new SessionHandle(sessionIdOrExternalId);
}

/**
 * The `.in` record a wake handed over in its waitpoint output, when it is exactly
 * the record after the cursor the wait registered with. `.in` holds data records
 * only, so its sequence numbers are contiguous and anything else (a gap, an
 * unknown cursor, a raw or offloaded output) means an earlier record may still be
 * unread: the tail reads from the cursor instead, which is always correct.
 */
function nextRecordHandedOver(
  waitResult: WaitpointTokenResult,
  cursor: number | undefined
): SessionStreamHandoverRecord | undefined {
  if (cursor === undefined) return undefined;

  const record = decodeSessionRecordOutput(waitResult.output, waitResult.outputType);
  return record?.seqNum === cursor + 1 ? record : undefined;
}

export class SessionHandle {
  /**
   * Producer-to-consumer channel: the task writes records; external
   * clients read them. Mirrors `streams.define` — `append` / `pipe` /
   * `writer` / `read`.
   */
  public readonly out: SessionOutputChannel;

  /**
   * Consumer-to-producer channel: external clients call `.send()`; the
   * task consumes via `.on` / `.once` / `.peek` / `.wait` /
   * `.waitWithIdleTimeout`. Mirrors `streams.input` but keyed on the
   * session so a conversation can survive across run boundaries.
   */
  public readonly in: SessionInputChannel;

  constructor(
    public readonly id: string,
    overrides?: { in?: SessionInputChannel; out?: SessionOutputChannel }
  ) {
    this.out = overrides?.out ?? new SessionOutputChannel(id);
    this.in = overrides?.in ?? new SessionInputChannel(id);
  }

  /**
   * Open a named side channel on this session: a durable, cross-run `.in`/`.out`
   * pair addressed by `name` rather than the reserved default pair. Writing a
   * side channel's `.in` does not wake or trigger a run; a run observes it via
   * `.in.on()` / `.in.once()`. Records outlive any single run and are bounded by
   * the org's stream retention, the same as the reserved chat streams.
   *
   * Pass a `sessions.defineChannel(...)` definition to type `.in`/`.out` records;
   * a bare name string works too, with records typed `unknown`.
   */
  channel<C extends AnySessionChannel = AnySessionChannel>(
    channel: SessionChannelName<C> | C
  ): SessionChannelHandleFor<C> {
    const name = typeof channel === "string" ? channel : channel.name;
    if (!SESSION_CHANNEL_NAME_REGEX.test(name)) {
      throw new Error(
        `Invalid session channel name "${name}": use 1-128 chars from [A-Za-z0-9._-].`
      );
    }
    return {
      name,
      out: new SessionOutputChannel(this.id, name),
      in: new SessionInputChannel(this.id, name),
    } as SessionChannelHandleFor<C>;
  }
}

export type SessionChannelHandleFor<C extends AnySessionChannel> = {
  readonly name: string;
  readonly out: SessionOutputChannel<SessionChannelOut<C>>;
  readonly in: SessionInputChannel<SessionChannelIn<C>>;
};

export type SessionChannelHandle = SessionChannelHandleFor<AnySessionChannel>;

const SESSION_CHANNEL_NAME_REGEX = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Declare a named Session channel with typed `.in` / `.out` records, inferred
 * on both the producer and the consumer. The channel analogue of a task
 * definition: pass the result to `session.channel(...)` / `chat.channel(...)`
 * and to `useSessionStreamChannel<typeof channel>` so the record types line up
 * on every side.
 */
function defineChannel<
  TShape extends SessionChannelShape = SessionChannelShape,
  const TName extends string = string,
>(name: TName): SessionChannel<TName, TShape> {
  if (!SESSION_CHANNEL_NAME_REGEX.test(name)) {
    throw new Error(`Invalid session channel name "${name}": use 1-128 chars from [A-Za-z0-9._-].`);
  }
  return { name };
}

/**
 * Options accepted by {@link SessionOutputChannel.pipe}. Session-scoped,
 * so it omits the `target` field (self/parent/root/runId) that run-scoped
 * {@link PipeStreamOptions} uses — the session is the target.
 */
export type SessionPipeStreamOptions = Omit<PipeStreamOptions, "target">;

/**
 * The `.out` side of a Session's bidirectional channel pair. Mirrors the
 * consume-side of {@link streams.define}: `pipe` / `writer` / `append`
 * for the task to produce records, `read` for external clients to
 * consume via SSE. S2 credentials for direct writes are fetched
 * internally by `pipe`/`writer` — there's no public `initialize()`.
 */
export class SessionOutputChannel<TOut = unknown> {
  // Cache of the in-flight / resolved `initializeSessionStream` PUT for
  // this channel. Every `pipe()` / `writer()` call needs the same S2
  // credentials, so we share a single promise instead of re-PUTing on
  // every chunk. Hot-loop writers (per-chunk `chat.response.write` /
  // direct `session.out.writer` calls) drop from N PUTs to 1 PUT for
  // the lifetime of the channel. The S2 access token has a 1-day TTL
  // server-side so reusing it across calls within a single run is safe.
  // Evicts on failure (so the next call retries) and on `reset()`.
  #initPromise?: Promise<InitializeSessionStreamResponseLike>;

  constructor(
    public readonly sessionId: string,
    public readonly channel?: string
  ) {}

  /**
   * Drop the cached `initializeSessionStream` response. Surfaces for
   * tests and lifecycle hooks that need the next write to re-mint S2
   * credentials. The cache also self-evicts on `initializeSession`
   * rejection, so callers don't need to invoke this on failures.
   *
   * @internal
   */
  reset(): void {
    this.#initPromise = undefined;
  }

  /** Runs a one-shot append on the shared credentials, dropping them if it fails. */
  async #withSharedInit<T>(
    apiClient: ReturnType<typeof apiClientManager.clientOrThrow>,
    use: (init: Promise<InitializeSessionStreamResponseLike>) => Promise<T>
  ): Promise<T> {
    const init = this.#sharedInit(apiClient);
    try {
      return await use(init);
    } catch (error) {
      if (this.#initPromise === init) this.#initPromise = undefined;
      throw error;
    }
  }

  /**
   * The channel's cached S2 credentials (minting them on first use), shared with
   * the streaming writers, so a one-shot control or trim append reuses them
   * instead of asking the server again. A failed initialization evicts the
   * entry, and so does a one-shot append that fails with it (see
   * `#withSharedInit`), so stale credentials are not reused.
   */
  #sharedInit(apiClient: ReturnType<typeof apiClientManager.clientOrThrow>) {
    if (!this.#initPromise) {
      const fresh = apiClient.initializeSessionStream(
        this.sessionId,
        "out",
        undefined,
        this.channel
      );
      this.#initPromise = fresh;
      fresh.catch(() => {
        if (this.#initPromise === fresh) this.#initPromise = undefined;
      });
    }
    return this.#initPromise;
  }

  /**
   * Append a single record. Routes through {@link writer} internally so
   * subscribers receive the same parsed-object shape as multi-record
   * writes — the server-side append endpoint wraps the body in a string,
   * which would give SSE consumers a JSON-string instead of an object.
   * Mirrors how `streams.define.append` delegates to `streams.writer`.
   */
  async append(value: TOut, options?: SessionPipeStreamOptions): Promise<void> {
    const { waitUntilComplete } = this.writer({
      ...options,
      spanName: "sessions.append()",
      execute: ({ write }) => {
        write(value);
      },
    });
    await waitUntilComplete();
  }

  /**
   * Pipe an `AsyncIterable` / `ReadableStream` directly to S2. Fetches
   * session S2 credentials internally and streams through
   * {@link SessionStreamInstance}. Parallel to {@link streams.pipe} but
   * session-scoped — no `target` option because the session is the target.
   */
  pipe<T = TOut>(
    value: AsyncIterable<T> | ReadableStream<T>,
    options?: SessionPipeStreamOptions
  ): PipeStreamResult<T> {
    return this.#pipeInternal(value, options, "sessions.pipe()");
  }

  /**
   * Mirror of {@link streams.writer}: runs `execute({ write, merge })`
   * against an in-memory queue whose records are piped to S2. Returns
   * `{ stream, waitUntilComplete }` so callers can observe the local
   * stream and await completion. Span is collapsible via `options.spanName`
   * / `options.collapsed`.
   */
  writer<T = TOut>(options: WriterStreamOptions<T>): PipeStreamResult<T> {
    let controller!: ReadableStreamDefaultController<T>;
    const ongoingStreamPromises: Promise<void>[] = [];

    const stream = new ReadableStream<T>({
      start(controllerArg) {
        controller = controllerArg;
      },
    });

    const safeEnqueue = (data: T) => {
      try {
        controller.enqueue(data);
      } catch {
        // Suppress errors when the stream has been closed.
      }
    };

    try {
      const result = options.execute({
        write(part) {
          safeEnqueue(part);
        },
        merge(streamArg) {
          ongoingStreamPromises.push(
            (async () => {
              const reader = streamArg.getReader();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                safeEnqueue(value);
              }
            })().catch((error) => {
              console.error(error);
            })
          );
        },
      });

      if (result) {
        ongoingStreamPromises.push(
          result.catch((error) => {
            console.error(error);
          })
        );
      }
    } catch (error) {
      console.error(error);
    }

    const waitForStreams: Promise<void> = new Promise((resolve, reject) => {
      (async () => {
        while (ongoingStreamPromises.length > 0) {
          await ongoingStreamPromises.shift();
        }
        resolve();
      })().catch(reject);
    });

    waitForStreams.finally(() => {
      try {
        controller.close();
      } catch {
        // Already closed.
      }
    });

    return this.#pipeInternal(stream, options, options.spanName ?? "sessions.writer()");
  }

  /**
   * Subscribe to SSE records on `.out`. Returns an async-iterable stream —
   * auto-retry, Last-Event-ID resume, and abort propagation come from the
   * shared {@link SSEStreamSubscription} plumbing used by run-scoped
   * realtime streams.
   */
  async read<T = TOut>(options?: SessionSubscribeOptions<T>): Promise<AsyncIterableStream<T>> {
    const apiClient = apiClientManager.clientOrThrow();

    return apiClient.subscribeToSessionStream<T>(this.sessionId, "out", {
      signal: options?.signal,
      channel: this.channel,
      timeoutInSeconds: options?.timeoutInSeconds,
      lastEventId: options?.lastEventId != null ? String(options.lastEventId) : undefined,
      onPart: options?.onPart,
      onControl: options?.onControl,
      onComplete: options?.onComplete,
      onError: options?.onError,
    });
  }

  #pipeInternal<T>(
    value: AsyncIterable<T> | ReadableStream<T>,
    options: SessionPipeStreamOptions | undefined,
    spanName: string
  ): PipeStreamResult<T> {
    const apiClient = apiClientManager.clientOrThrow();
    const collapsed = (options as WriterStreamOptions<T> | undefined)?.collapsed;

    const span = tracer.startSpan(spanName, {
      attributes: {
        session: this.sessionId,
        io: "out",
        ...(this.channel ? { channel: this.channel } : {}),
        [SemanticInternalAttributes.ENTITY_TYPE]: "session-stream",
        [SemanticInternalAttributes.ENTITY_ID]: `${this.sessionId}:${this.channel ?? ""}:out`,
        [SemanticInternalAttributes.STYLE_ICON]: "sessions",
        ...(collapsed ? { [SemanticInternalAttributes.COLLAPSED]: true } : {}),
        ...(this.channel
          ? accessoryAttributes({
              items: [
                { text: this.channel, variant: "normal" },
                { text: "out", variant: "normal" },
              ],
              style: "codepath",
            })
          : {}),
      },
    });

    const readableStreamSource = ensureReadableStream(value);

    const abortController = new AbortController();
    // `AbortSignal.any` lands in Node 20.3; the SDK still supports Node
    // 18.20+. On older runtimes fall back to wiring `options.signal` into
    // `abortController` manually so caller-driven cancellation propagates.
    let combinedSignal: AbortSignal = abortController.signal;
    // Set in the Node 18 fallback path so the caller's `signal.addEventListener`
    // registration can be cleared once the stream finishes. Without this, a
    // long-lived caller signal (e.g. one reused across many `writer()` calls)
    // accumulates listeners on every completed turn.
    let removeCallerAbortListener: (() => void) | undefined;
    if (options?.signal) {
      if (typeof AbortSignal.any === "function") {
        combinedSignal = AbortSignal.any([options.signal, abortController.signal]);
      } else {
        const callerSignal = options.signal;
        if (callerSignal.aborted) {
          abortController.abort(callerSignal.reason);
        } else {
          const onCallerAbort = () => abortController.abort(callerSignal.reason);
          callerSignal.addEventListener("abort", onCallerAbort, { once: true });
          removeCallerAbortListener = () =>
            callerSignal.removeEventListener("abort", onCallerAbort);
        }
      }
    }

    // Resolve the init promise eagerly so we can capture which one this
    // writer uses for reactive invalidation below.
    const writerInitPromise = ((): Promise<InitializeSessionStreamResponseLike> => {
      if (this.#initPromise) {
        return this.#initPromise;
      }
      const fresh = apiClient.initializeSessionStream(
        this.sessionId,
        "out",
        options?.requestOptions,
        this.channel
      );
      this.#initPromise = fresh;
      // Evict on failure so the next call retries instead of returning a
      // poisoned cache entry forever.
      fresh.catch((err) => {
        if (this.#initPromise === fresh) {
          this.#initPromise = undefined;
        }
      });
      return fresh;
    })();

    try {
      const instance = new SessionStreamInstance<T>({
        apiClient,
        baseUrl: apiClientManager.baseURL ?? "",
        sessionId: this.sessionId,
        io: "out",
        source: readableStreamSource,
        signal: combinedSignal,
        requestOptions: options?.requestOptions,
        initializeSession: () => writerInitPromise,
      });

      // Single internal chain that handles span lifecycle AND reactive
      // invalidation. On rejection we evict the cached init promise so
      // the next pipe()/writer() re-PUTs and recovers (e.g. when a
      // cached S2 access token expired mid-process). Compare by identity
      // so a concurrent caller's fresh promise isn't accidentally cleared.
      // Customer awaiters still observe the rejection via the returned
      // `waitUntilComplete()`; this chain just keeps the cleanup path
      // from surfacing as unhandled.
      instance.wait().then(
        () => {
          removeCallerAbortListener?.();
          span.end();
        },
        () => {
          removeCallerAbortListener?.();
          if (this.#initPromise === writerInitPromise) {
            this.#initPromise = undefined;
          }
          span.end();
        }
      );

      return {
        stream: instance.stream,
        waitUntilComplete: async () => {
          return instance.wait();
        },
      };
    } catch (error) {
      removeCallerAbortListener?.();
      if (error instanceof Error && error.name === "AbortError") {
        span.end();
        throw error;
      }

      if (error instanceof Error || typeof error === "string") {
        span.recordException(error);
      } else {
        span.recordException(String(error));
      }

      span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();

      throw error;
    }
  }

  /**
   * Write a single Trigger control record to `.out`. The record carries a
   * `trigger-control` header valued with `subtype` plus any sibling
   * `extraHeaders`; the body is empty. Control records are filtered out of
   * the consumer-facing chunk stream by the SDK transport — readers route
   * them via the `onControl` callback instead.
   *
   * The returned `lastEventId` is the S2 seq_num of the written record,
   * useful for trim chains (e.g. trim back to the previous turn-complete).
   */
  async writeControl(
    subtype: string,
    extraHeaders?: ReadonlyArray<readonly [string, string]>
  ): Promise<StreamWriteResult> {
    const apiClient = apiClientManager.clientOrThrow();
    return this.#withSharedInit(apiClient, (init) =>
      writeSessionControlRecord(
        apiClient,
        this.sessionId,
        "out",
        subtype,
        extraHeaders,
        this.channel,
        init
      )
    );
  }

  /**
   * Append an S2 `trim` command record to `.out`. Records with seq_num
   * less than `earliestSeqNum` are eventually removed from the stream.
   *
   * Idempotent and monotonic at S2's layer (`max(existing, min(provided,
   * current_tail))`) — backward trims are silently no-ops for deletion
   * but still consume a seq_num. Used by `chat.agent`'s turn loop to
   * keep `session.out` bounded to roughly one turn at steady state.
   */
  async trimTo(earliestSeqNum: number): Promise<void> {
    const apiClient = apiClientManager.clientOrThrow();
    await this.#withSharedInit(apiClient, (init) =>
      trimSessionStream(apiClient, this.sessionId, earliestSeqNum, this.channel, init)
    );
  }
}

/**
 * The `.in` side of a Session's bidirectional channel pair. Mirrors
 * {@link streams.input} — consumer-side primitives for the task
 * (`on`/`once`/`peek`/`wait`/`waitWithIdleTimeout`) plus `send` for
 * external clients. Keyed on the session rather than the run so a
 * conversation can survive across run boundaries.
 */
export class SessionInputChannel<TIn = unknown> {
  constructor(
    public readonly sessionId: string,
    public readonly channel?: string
  ) {}

  #assertReservedChannelForWait(method: string): void {
    if (this.channel) {
      throw new Error(
        `session.channel("${this.channel}").in.${method} is not supported: a named side channel does not wake a run. Use .in.on() / .in.once() to observe it instead.`
      );
    }
  }

  /**
   * Send a single record to the channel. Called by external clients
   * (browser, server action, another task) producing input for the run.
   * Matches {@link streams.input.send} but session-scoped — the session
   * is the address, no `runId` required.
   */
  async send(value: TIn, requestOptions?: ApiRequestOptions): Promise<void> {
    const apiClient = apiClientManager.clientOrThrow();
    const body = typeof value === "string" ? value : JSON.stringify(value);

    const spanName = this.channel
      ? `sessions.open(${this.sessionId}).channel(${this.channel}).in.send()`
      : `sessions.open(${this.sessionId}).in.send()`;

    const $requestOptions = mergeRequestOptions(
      {
        tracer,
        name: spanName,
        icon: "sessions",
        attributes: sessionAttributes(this.sessionId, {
          io: "in",
          ...(this.channel ? { channel: this.channel } : {}),
        }),
      },
      requestOptions
    );

    await apiClient.appendToSessionStream(
      this.sessionId,
      "in",
      body,
      $requestOptions,
      this.channel
    );
  }

  /**
   * Register a handler that fires for every record landing on `.in`.
   * Buffered records are offered to the handler on attach, and handlers
   * are cleaned up automatically when the task run completes. Returns
   * `{ off }` to unsubscribe early.
   *
   * A handler that synchronously returns `true` CONSUMES the record: it
   * won't be buffered for a later `once()` and won't be re-delivered on a
   * future `on()` attach. Plain observers should return nothing.
   */
  on<T = TIn>(handler: (data: T) => void | boolean | Promise<void>): { off: () => void } {
    return sessionStreams.on(
      this.sessionId,
      "in",
      handler as (data: unknown) => void | boolean | Promise<void>,
      this.channel
    );
  }

  /**
   * Wait for the next record on `.in` without suspending the run.
   * Returns `{ ok: true, output }` on arrival or `{ ok: false, error }`
   * when the timeout fires. Chain `.unwrap()` to get the data directly.
   */
  once<T = TIn>(options?: InputStreamOnceOptions): InputStreamOncePromise<T> {
    const ctx = taskContext.ctx;
    const runId = ctx?.run.id;

    const innerPromise = sessionStreams.once(this.sessionId, "in", options, this.channel);

    return new InputStreamOncePromise<T>((resolve, reject) => {
      tracer
        .startActiveSpan(
          options?.spanName ?? `sessions.open(${this.sessionId}).in.once()`,
          async () => {
            const result = await innerPromise;
            resolve(result as InputStreamOnceResult<T>);
          },
          {
            attributes: {
              [SemanticInternalAttributes.STYLE_ICON]: "sessions",
              [SemanticInternalAttributes.ENTITY_TYPE]: "session-stream",
              ...(runId
                ? {
                    [SemanticInternalAttributes.ENTITY_ID]: `${runId}:${this.sessionId}:${
                      this.channel ?? ""
                    }:in`,
                  }
                : {}),
              session: this.sessionId,
              io: "in",
              ...(this.channel ? { channel: this.channel } : {}),
              ...accessoryAttributes({
                items: this.channel
                  ? [
                      { text: this.channel, variant: "normal" },
                      { text: "in", variant: "normal" },
                    ]
                  : [{ text: `${this.sessionId}.in`, variant: "normal" }],
                style: "codepath",
              }),
            },
          }
        )
        .catch(reject);
    });
  }

  /** Non-blocking peek at the head of the `.in` buffer. */
  peek<T = TIn>(): T | undefined {
    return sessionStreams.peek(this.sessionId, "in", this.channel) as T | undefined;
  }

  /**
   * The highest S2 sequence number that is safe to persist as consumed.
   * This stays behind the earliest unconsumed record if a later record was
   * handled first. Distinct from "last received", which advances for records
   * that may still be pending.
   *
   * Used by `chat.agent` to persist the `.in` resume cursor on each
   * `turn-complete` control record, so the next worker boot can subscribe
   * past already-processed user messages.
   */
  lastDispatchedSeqNum(): number | undefined {
    return sessionStreams.lastDispatchedSeqNum(this.sessionId, "in", this.channel);
  }

  /**
   * Suspend the current run until the next record arrives on `.in`.
   * Unlike {@link once}, `wait()` frees compute while blocked — the
   * run-engine waitpoint holds the run until the session append handler
   * fires it. Only callable from inside `task.run()`.
   */
  /**
   * Suspend until the channel wakes this run, and read nothing itself.
   *
   * The append route commits the record to the channel before it drains any
   * waitpoint, so once this resolves the record is durably readable from the
   * channel itself, carrying its real sequence. When the waitpoint output hands
   * over exactly the next record, it is delivered through the stream manager as
   * the tail would deliver it, and the reconnected tail starts after it.
   * Separating the wake from the read is what lets a consumer that owns its own
   * delivery (the chat input router) reuse this without the channel also taking
   * a record out from under it.
   *
   * @internal
   */
  async awaitWake(
    options?: InputStreamWaitOptions & { lastSeqNum?: number }
  ): Promise<{ ok: true; waitpointId: string } | { ok: false; error: Error }> {
    this.#assertReservedChannelForWait("awaitWake()");
    const wake = await this.#suspendUntilWake(options);
    if (!wake.ok) return wake;

    // The stream manager declines a record its tail could still deliver; the
    // tail then reads it from the cursor as it would without a hand-over.
    if (wake.handover) sessionStreams.ingest(this.sessionId, "in", wake.handover);
    sessionStreams.reconnectStream(this.sessionId, "in");
    return { ok: true, waitpointId: wake.waitpointId };
  }

  /**
   * Suspend on a `.in` waitpoint until a record wakes the run, leaving the
   * channel closed. Returns the record the waitpoint handed over when it is
   * exactly the next one, for the caller to deliver before it reconnects.
   */
  async #suspendUntilWake(
    options?: InputStreamWaitOptions & { lastSeqNum?: number }
  ): Promise<
    | { ok: true; waitpointId: string; handover: SessionStreamHandoverRecord | undefined }
    | { ok: false; error: Error }
  > {
    const ctx = taskContext.ctx;

    if (!ctx) {
      throw new Error("session.in.wait() can only be used from inside a task.run()");
    }

    const apiClient = apiClientManager.clientOrThrow();

    const lastConsumedSeqNum =
      options?.lastSeqNum ?? sessionStreams.lastDispatchedSeqNum(this.sessionId, "in");
    // A waitpoint shared through an idempotency key can be completed for another waiter: an
    // older SDK's raw waiter reusing the key, or a wait on another channel through an
    // environment-wide key. The webapp's per-key rule can't reach those, so a wait with a key
    // stays raw, takes no record output as a hand-over, and re-reads the channel from its cursor.
    const asksForRecord = options?.idempotencyKey === undefined;
    const response = await apiClient.createSessionStreamWaitpoint(ctx.run.id, {
      session: this.sessionId,
      io: "in",
      timeout: options?.timeout,
      idempotencyKey: options?.idempotencyKey,
      idempotencyKeyTTL: options?.idempotencyKeyTTL,
      tags: options?.tags,
      lastSeqNum: lastConsumedSeqNum,
      ...(asksForRecord ? { outputFormat: "record" as const } : {}),
    });

    // Older servers and credentials with waitpoint access block separately.
    if (!response.isBlocked) {
      const waitResponse = await apiClient.waitForWaitpointToken({
        runFriendlyId: ctx.run.id,
        waitpointFriendlyId: response.waitpointId,
      });

      if (!waitResponse.success) {
        throw new Error("Failed to block on session stream waitpoint");
      }
    }

    sessionStreams.disconnectStream(this.sessionId, "in");

    let handover: SessionStreamHandoverRecord | undefined;
    // Create the waitpoint span only once setup is complete, at the boundary
    // where runtime.waitUntil pauses usage. Its identity must be present at
    // span creation so the inspector also works while the run is waiting.
    const wake = await traceSessionWait(this.sessionId, response.waitpointId, async () => {
      const waitResult = await runtime.waitUntil(response.waitpointId);

      if (!waitResult.ok) {
        const parsed =
          waitResult.output !== undefined
            ? await conditionallyImportAndParsePacket(
                {
                  data: waitResult.output,
                  dataType: waitResult.outputType ?? "application/json",
                },
                apiClient,
                { runId: ctx.run.id, waitpointId: response.waitpointId }
              )
            : undefined;
        const error = new WaitpointTimeoutError(parsed?.message ?? "Timed out");
        return { ok: false as const, error };
      }

      if (asksForRecord) handover = nextRecordHandedOver(waitResult, lastConsumedSeqNum);
      return { ok: true as const, waitpointId: response.waitpointId };
    });

    return wake.ok ? { ...wake, handover } : wake;
  }

  wait<T = unknown>(options?: InputStreamWaitOptions): ManualWaitpointPromise<T> {
    return new ManualWaitpointPromise<T>(async (resolve, reject) => {
      try {
        this.#assertReservedChannelForWait("wait()");
        const apiClient = apiClientManager.clientOrThrow();

        const result = await tracer.startActiveSpan(
          options?.spanName ?? `sessions.open(${this.sessionId}).in.wait()`,
          async (span) => {
            const wake = await this.#suspendUntilWake(options);

            if (!wake.ok) {
              span.recordException(wake.error);
              span.setStatus({ code: SpanStatusCode.ERROR });
              return { ok: false as const, error: wake.error };
            }

            // The reader goes in before the hand-over is dispatched, as it does
            // before a tail's read, so a listener that consumes the record still
            // sees it but can't take it from this wait.
            const next = sessionStreams.onceRecordAfterWake(this.sessionId, "in", wake.handover);
            sessionStreams.reconnectStream(this.sessionId, "in");
            const record = await next;

            if (!record.ok) {
              const error = new WaitpointTimeoutError("Timed out");
              span.recordException(error);
              span.setStatus({ code: SpanStatusCode.ERROR });
              return { ok: false as const, error };
            }

            sessionStreams.setLastSeqNum(this.sessionId, "in", record.output.seqNum);

            const data = await conditionallyImportAndParsePacket(
              {
                data:
                  typeof record.output.data === "string"
                    ? record.output.data
                    : JSON.stringify(record.output.data),
                dataType: "application/json",
              },
              apiClient
            );

            return { ok: true as const, output: data as T };
          },
          {
            attributes: {
              [SemanticInternalAttributes.STYLE_ICON]: "sessions",
              session: this.sessionId,
              io: "in",
            },
          }
        );

        resolve(result);
      } catch (error) {
        reject(error);
      }
    });
  }

  /**
   * Wait for a record with an idle-then-suspend strategy. Keeps the run
   * active (using compute) for `idleTimeoutInSeconds`, then suspends via
   * {@link wait} if nothing arrives. If a record arrives during the idle
   * phase the run responds without suspending.
   */
  async waitWithIdleTimeout<T = unknown>(
    options: InputStreamWaitWithIdleTimeoutOptions
  ): Promise<{ ok: true; output: T } | { ok: false; error?: Error }> {
    this.#assertReservedChannelForWait("waitWithIdleTimeout()");
    // eslint-disable-next-line no-this-alias
    const self = this;
    const spanName =
      options.spanName ?? `sessions.open(${this.sessionId}).in.waitWithIdleTimeout()`;

    return tracer.startActiveSpan(
      spanName,
      async (span) => {
        if (options.idleTimeoutInSeconds > 0) {
          const warm = await traceSessionIdle(self.sessionId, options.idleTimeoutInSeconds, () =>
            sessionStreams.once(self.sessionId, "in", {
              timeoutMs: options.idleTimeoutInSeconds * 1000,
            })
          );
          if (warm.ok) {
            span.setAttribute("wait.resolved", "idle");
            return { ok: true as const, output: warm.output as T };
          }
        }

        if (options.skipSuspend) {
          // Match the cold-phase `self.wait()` result shape below so any
          // caller that does `throw result.error` gets a real error
          // instead of `undefined`.
          span.setAttribute("wait.resolved", "skipped");
          return {
            ok: false as const,
            error: new WaitpointTimeoutError("Idle timeout elapsed and skipSuspend is set"),
          };
        }

        if (options.onSuspend) {
          await options.onSuspend();
        }

        span.setAttribute("wait.resolved", "suspended");
        const waitResult = await self.wait<T>({
          timeout: options.timeout,
          spanName: "suspended",
        });

        if (waitResult.ok && options.onResume) {
          await options.onResume();
        }

        return waitResult;
      },
      {
        attributes: {
          [SemanticInternalAttributes.STYLE_ICON]: "sessions",
          session: self.sessionId,
          io: "in",
        },
      }
    );
  }
}

export type SessionSubscribeOptions<T = unknown> = {
  signal?: AbortSignal;
  lastEventId?: string | number;
  /** Timeout in seconds for the underlying long-poll (max 600). */
  timeoutInSeconds?: number;
  /** Called for each SSE event with the full event metadata (id, timestamp). */
  onPart?: (part: { id: string; chunk: T; timestamp: number }) => void;
  /**
   * Called when a `trigger-control` record arrives on the stream (e.g.
   * `turn-complete`, `upgrade-required`). Control records are filtered
   * out of the consumer chunk stream — handle them here. See
   * `docs/ai-chat/client-protocol.mdx` for the wire shape.
   */
  onControl?: (event: ControlEvent) => void;
  /** Called when the server signals end-of-stream. */
  onComplete?: () => void;
  /** Called on unrecoverable errors after the retry budget is exhausted. */
  onError?: (error: Error) => void;
};

// ─── helpers ────────────────────────────────────────────────────────

function sessionAttributes(id: string, extra?: Record<string, string | number | boolean>) {
  return {
    session: id,
    ...(extra ?? {}),
    ...accessoryAttributes({
      items: [{ text: id, variant: "normal" }],
      style: "codepath",
    }),
  };
}

function toAttr(value: string | string[]): string {
  return Array.isArray(value) ? value.join(",") : value;
}
