import type { EventSourceMessage } from "eventsource-parser/stream";
import { EventSourceParserStream } from "eventsource-parser/stream";
import type { DeserializedJson } from "../../schemas/json.js";
import { createJsonErrorObject } from "../errors.js";
import type { RunStatus } from "../schemas/api.js";
import { SubscribeRunRawShape } from "../schemas/api.js";
import type { SerializedError } from "../schemas/common.js";
import type { AsyncIterableStream } from "../streams/asyncIterableStream.js";
import { createAsyncIterableReadable } from "../streams/asyncIterableStream.js";
import type { AnyRunTypes, AnyTask, InferRunTypes } from "../types/tasks.js";
import { getEnvVar } from "../utils/getEnv.js";
import type { IOPacket } from "../utils/ioSerialization.js";
import { conditionallyImportAndParsePacket, parsePacket } from "../utils/ioSerialization.js";
import { isPublicAccessTokenHeader } from "../sessionStreams/wireProtocol.js";
import { ApiError, isTriggerRealtimeAuthError } from "./errors.js";
import type { ApiClient } from "./index.js";
import { zodShapeStream } from "./stream.js";

/**
 * Request header carrying the start position for a fresh realtime-stream
 * subscription. Value `"latest"` asks the server to start at the current tail
 * (only records appended after connect). Only sent when there is no
 * `Last-Event-ID`. Read by the realtime streams route on the server.
 */
export const STREAM_START_HEADER = "X-Trigger-Stream-Start";

export type RunShape<TRunTypes extends AnyRunTypes> = TRunTypes extends AnyRunTypes
  ? {
      id: string;
      taskIdentifier: TRunTypes["taskIdentifier"];
      payload: TRunTypes["payload"];
      output?: TRunTypes["output"];
      createdAt: Date;
      updatedAt: Date;
      status: RunStatus;
      durationMs: number;
      costInCents: number;
      baseCostInCents: number;
      tags: string[];
      idempotencyKey?: string;
      expiredAt?: Date;
      ttl?: string;
      finishedAt?: Date;
      startedAt?: Date;
      delayedUntil?: Date;
      queuedAt?: Date;
      metadata?: Record<string, DeserializedJson>;
      error?: SerializedError;
      isTest: boolean;
      isQueued: boolean;
      isExecuting: boolean;
      isWaiting: boolean;
      isCompleted: boolean;
      isFailed: boolean;
      isSuccess: boolean;
      isCancelled: boolean;
      realtimeStreams: string[];
    }
  : never;

export type AnyRunShape = RunShape<AnyRunTypes>;

export type TaskRunShape<TTask extends AnyTask> = RunShape<InferRunTypes<TTask>>;
export type RealtimeRun<TTask extends AnyTask> = TaskRunShape<TTask>;
export type AnyRealtimeRun = RealtimeRun<AnyTask>;

export type RealtimeRunSkipColumns = Array<
  | "startedAt"
  | "delayUntil"
  | "queuedAt"
  | "expiredAt"
  | "completedAt"
  | "number"
  | "isTest"
  | "usageDurationMs"
  | "costInCents"
  | "baseCostInCents"
  | "ttl"
  | "payload"
  | "payloadType"
  | "metadata"
  | "output"
  | "outputType"
  | "runTags"
  | "error"
>;

export type RunStreamCallback<TRunTypes extends AnyRunTypes> = (
  run: RunShape<TRunTypes>
) => void | Promise<void>;

export type RunShapeStreamOptions = {
  headers?: Record<string, string>;
  resolveHeaders?: () => Promise<Record<string, string>>;
  fetchClient?: typeof fetch;
  closeOnComplete?: boolean;
  signal?: AbortSignal;
  client?: ApiClient;
  onFetchError?: (e: Error) => void;
};

type StreamPartResult<TRun, TStreams extends Record<string, any>> = {
  [K in keyof TStreams]: {
    type: K;
    chunk: TStreams[K];
    run: TRun;
  };
}[keyof TStreams];

export type RunWithStreamsResult<TRun, TStreams extends Record<string, any>> =
  | {
      type: "run";
      run: TRun;
    }
  | StreamPartResult<TRun, TStreams>;

export function runShapeStream<TRunTypes extends AnyRunTypes>(
  url: string,
  options?: RunShapeStreamOptions
): RunSubscription<TRunTypes> {
  const abortController = new AbortController();

  const streamFactory = new SSEStreamSubscriptionFactory(
    getEnvVar("TRIGGER_STREAM_URL", getEnvVar("TRIGGER_API_URL")) ?? "https://api.trigger.dev",
    {
      headers: options?.headers,
      resolveHeaders: options?.resolveHeaders,
      fetchClient: options?.fetchClient,
      signal: abortController.signal,
    }
  );

  // If the user supplied AbortSignal is aborted, we should abort the internal controller
  const onSignalAbort = () => {
    if (!abortController.signal.aborted) {
      abortController.abort();
    }
  };
  options?.signal?.addEventListener("abort", onSignalAbort, { once: true });

  // If the subscription ends first, don't leave the listener on a possibly long-lived signal
  abortController.signal.addEventListener(
    "abort",
    () => options?.signal?.removeEventListener("abort", onSignalAbort),
    { once: true }
  );

  const runStreamInstance = zodShapeStream(SubscribeRunRawShape, url, {
    ...options,
    signal: abortController.signal,
    onError: (e) => {
      options?.onFetchError?.(e);
    },
  });

  const $options: RunSubscriptionOptions = {
    runShapeStream: runStreamInstance.stream,
    stopRunShapeStream: (delay) => runStreamInstance.stop(delay),
    streamFactory: streamFactory,
    abortController,
    ...options,
  };

  return new RunSubscription<TRunTypes>($options);
}

// First, define interfaces for the stream handling
export interface StreamSubscription {
  subscribe(): Promise<ReadableStream<SSEStreamPart<unknown>>>;
}

export type CreateStreamSubscriptionOptions = {
  baseUrl?: string;
  onComplete?: () => void;
  onError?: (error: Error) => void;
  timeoutInSeconds?: number;
  lastEventId?: string;
  /**
   * Where a fresh subscription (no `lastEventId`) starts reading from.
   *
   * - `"beginning"` (default): replay the full stream history, then live-tail.
   * - `"latest"`: skip history and start at the current tail — the subscriber
   *   sees only records appended after it connects (a last-value / live view).
   *
   * Ignored once `lastEventId` is set: a reconnect always resumes from the last
   * seen record, so `"latest"` only governs the very first connect.
   */
  from?: "beginning" | "latest";
};

export interface StreamSubscriptionFactory {
  createSubscription(
    runId: string,
    streamKey: string,
    options?: CreateStreamSubscriptionOptions
  ): StreamSubscription;
}

/**
 * Record headers as consumers see them. A token header written by an older
 * agent is dropped here, so no consumer (`onControl`, `lastControl`, a
 * transport) is handed one: clients renew their token from their own server.
 */
export function withoutCredentialHeaders(
  headers: Array<[string, string]> | undefined
): Array<[string, string]> {
  if (!headers) return [];
  return headers.some(([name]) => isPublicAccessTokenHeader(name))
    ? headers.filter(([name]) => !isPublicAccessTokenHeader(name))
    : headers;
}

export type SSEStreamPart<TChunk = unknown> = {
  /** Stable logical record id from the S2 data envelope (`X-Part-Id` on append). */
  recordId?: string;
  /** S2 sequence number in decimal-string form. */
  id: string;
  chunk: TChunk;
  timestamp: number;
  /**
   * S2 record headers, when the underlying transport is the v2 batch shape
   * (Session streams). Undefined for v1 streams. Empty array when the record
   * had no headers. Trigger control records carry a `trigger-control` named
   * header (see `trigger-control` records on `session.out`) and may reach
   * this struct. S2 command records (trim/fence) are identified by an
   * empty-name first header and are filtered out before enqueue.
   */
  headers?: Array<[string, string]>;
};

type PartItem = { type: "part"; part: SSEStreamPart };

/**
 * Internal item flowing from the decode transform to the consumer-facing
 * stream. A `skipped` record is not delivered, but still moves the resume cursor.
 */
type PumpItem = PartItem | { type: "skipped"; id: string };

// Real implementation for production
export class SSEStreamSubscription implements StreamSubscription {
  private lastEventId: string | undefined;
  private from: "beginning" | "latest";
  private retryCount = 0;
  private stallCount = 0;
  private maxRetries: number;
  private maxStallRetries: number;
  private retryDelayMs: number;
  private maxRetryDelayMs: number;
  private retryJitter: number;
  private fetchTimeoutMs: number;
  private stallTimeoutMs: number;
  private nonRetryableStatuses: ReadonlySet<number>;
  private retryNowController: AbortController | null = null;
  private internalAbort: AbortController | null = null;
  private cancelledByConsumer = false;
  private completeNotified = false;
  /** Headers for the next attempt. Replaced by `resolveHeaders` after an auth failure. */
  private currentHeaders: Record<string, string> | undefined;
  /** A refresh has already been tried on this connection; a second auth failure is terminal. */
  private authRefreshed = false;
  /** Headers were just refreshed for the auth error now unwinding; retry once instead of failing. */
  private retryAfterAuthRefresh = false;

  /**
   * True when the most recent response carried `X-Session-Settled: true` —
   * the server has no more records coming, so a clean end of the body is
   * terminal rather than the end of a long-poll window.
   */
  sessionSettled = false;

  constructor(
    private url: string,
    private options: {
      headers?: Record<string, string>;
      signal?: AbortSignal;
      onComplete?: () => void;
      onError?: (error: Error) => void;
      timeoutInSeconds?: number;
      lastEventId?: string;
      from?: "beginning" | "latest";
      // Record ids the reader already holds from outside this stream (a
      // record a wake handed over): each connection's dedupe starts with
      // them, so a copy of one at a later seq is skipped like a replay.
      seenRecordIds?: readonly string[];
      // Retry knobs. Defaults: retry forever, 100ms initial backoff,
      // capped at 5s with 50% jitter. Keeps mobile clients reconnecting
      // through transient drops without giving up after a fixed window
      // and prevents thundering-herd when many clients reconnect after
      // a brief server blip.
      maxRetries?: number;
      retryDelayMs?: number;
      maxRetryDelayMs?: number;
      retryJitter?: number;
      // Per-attempt fetch timeout — aborts the connect attempt if
      // response headers don't arrive in time. Catches stuck TCP
      // sockets where `fetch()` blocks forever waiting on a dead
      // server. Cleared once headers arrive; long-lived chunk reads
      // are governed by `stallTimeoutMs` instead.
      fetchTimeoutMs?: number;
      // Stall detector — if no chunks arrive within this window after
      // the connection is established, force a reconnect. Catches
      // silent-dead-socket cases (mobile OS killed the TCP socket but
      // the read just blocks). Disabled (`0`) by default; opt in
      // explicitly. Only decoded records reset the timer.
      stallTimeoutMs?: number;
      // Reconnects after stall timeouts before the stream errors.
      // Only decoded records restore this budget. Defaults to Infinity.
      maxStallRetries?: number;
      // HTTP statuses that should NOT be retried — fail the stream
      // permanently. Defaults cover the permanent client-error set:
      // `400` (bad request), `404` (stream gone), `409` (conflict),
      // `410` (session closed), `422` (unprocessable). Tune per-caller
      // for other 4xx.
      nonRetryableStatuses?: readonly number[];
      // Optional fetch override. Used by transports that need to route
      // the SSE connect through a custom path (proxy, custom headers,
      // tracing). Defaults to global `fetch`.
      fetchClient?: typeof fetch;
      resolveHeaders?: () => Promise<Record<string, string>>;
    }
  ) {
    this.currentHeaders = options.headers;
    this.lastEventId = options.lastEventId;
    this.from = options.from ?? "beginning";
    this.maxRetries = options.maxRetries ?? Infinity;
    this.maxStallRetries = options.maxStallRetries ?? Infinity;
    this.retryDelayMs = options.retryDelayMs ?? 100;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? 5000;
    this.retryJitter = options.retryJitter ?? 0.5;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 30_000;
    this.stallTimeoutMs = options.stallTimeoutMs ?? 0;
    this.nonRetryableStatuses = new Set(options.nonRetryableStatuses ?? [400, 404, 409, 410, 422]);
  }

  /**
   * Wake an in-flight retry backoff and reconnect immediately.
   *
   * No-op if no retry is currently waiting (i.e. we're already
   * connected and reading). Use this for cheap "hint" wakeups like
   * the `online` event or a short-hidden visibility return —
   * `forceReconnect()` is the heavier hammer.
   */
  retryNow(): void {
    this.retryNowController?.abort();
  }

  /**
   * Drop the current connection (or wake a pending backoff) and
   * reconnect.
   *
   * Use when the existing TCP socket is suspected dead but the reader
   * hasn't noticed yet — common after a mobile tab background-kill or
   * a Safari bfcache restore. Aborts the in-flight fetch / read so
   * the catch path takes us through `retryConnection` and re-fetches
   * with `Last-Event-ID`.
   */
  forceReconnect(): void {
    this.internalAbort?.abort();
    this.retryNowController?.abort();
  }

  /** Fire `onComplete` at most once, even if both the drain and cancel paths reach it. */
  private notifyComplete(): void {
    if (this.completeNotified) return;
    this.completeNotified = true;
    this.options.onComplete?.();
  }

  /**
   * The transport pumps decoded records into an internal stream; the returned
   * stream drains it on demand.
   */
  async subscribe(): Promise<ReadableStream<SSEStreamPart>> {
    // eslint-disable-next-line no-this-alias
    const self = this;

    const internal = new ReadableStream<PartItem>({
      async start(controller) {
        await self.connectStream(controller);
      },
      cancel() {
        self.cancelledByConsumer = true;
        self.internalAbort?.abort();
        self.retryNowController?.abort();
      },
    });
    const internalReader = internal.getReader();

    return new ReadableStream<SSEStreamPart>(
      {
        async pull(controller) {
          let result: ReadableStreamReadResult<PartItem>;
          try {
            result = await internalReader.read();
          } catch (err) {
            controller.error(err);
            return;
          }
          if (result.done) {
            self.notifyComplete();
            try {
              controller.close();
            } catch {}
            return;
          }
          controller.enqueue(result.value.part);
        },
        cancel(reason) {
          self.cancelledByConsumer = true;
          self.notifyComplete();
          internalReader.cancel(reason).catch(() => {});
        },
      },
      { highWaterMark: 0 }
    );
  }

  private async connectStream(
    controller: ReadableStreamDefaultController<PartItem>
  ): Promise<void> {
    // Two abort sources flow through `internalAbort.signal`:
    //   - this.options.signal: caller cancel — bypass retry, exit cleanly.
    //   - this.internalAbort: per-attempt force-reconnect / fetch-timeout
    //     / stall-timeout — treated as a transient error, retry path runs.
    // Use `this.options.signal?.aborted` in the catch to distinguish.
    this.internalAbort = new AbortController();
    const unlinkUserAbort = linkAbort(this.options.signal, this.internalAbort);

    // Per-attempt fetch timeout. Cleared once response headers arrive;
    // chunk-read latency is governed by `stallTimeoutMs` instead.
    const fetchTimer = setTimeout(() => this.internalAbort?.abort(), this.fetchTimeoutMs);

    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const armStall = () => {
      if (this.stallTimeoutMs <= 0) return;
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        if (!this.internalAbort || this.internalAbort.signal.aborted) return;
        this.stallCount++;
        this.internalAbort.abort();
      }, this.stallTimeoutMs);
    };

    // Idempotent — both the catch (before recursion) and the finally
    // call this. Without the catch-side call, every retry leaks an
    // abort listener on `this.options.signal` because the finally
    // doesn't run until the entire recursion unwinds.
    const cleanupAttempt = () => {
      clearTimeout(fetchTimer);
      clearTimeout(stallTimer);
      unlinkUserAbort();
      this.internalAbort = null;
    };

    try {
      const headers: Record<string, string> = {
        Accept: "text/event-stream",
        ...this.currentHeaders,
      };
      if (this.lastEventId) headers["Last-Event-ID"] = this.lastEventId;
      else if (this.from === "latest") headers[STREAM_START_HEADER] = "latest";
      if (this.options.timeoutInSeconds) {
        headers["Timeout-Seconds"] = this.options.timeoutInSeconds.toString();
      }

      const fetchClient = this.options.fetchClient ?? fetch;
      const response = await fetchClient(this.url, {
        headers,
        signal: this.internalAbort.signal,
      });
      clearTimeout(fetchTimer);

      if (!response.ok) {
        const error = ApiError.generate(
          response.status,
          {},
          "Could not subscribe to stream",
          Object.fromEntries(response.headers)
        );
        if (this.nonRetryableStatuses.has(response.status)) {
          this.options.onError?.(error);
          controller.error(error);
          return;
        }
        if (!(await this.refreshHeadersForAuthError(response.status))) {
          this.options.onError?.(error);
        }
        throw error;
      }

      if (!response.body) {
        const error = new Error("No response body");
        this.options.onError?.(error);
        throw error;
      }

      // An accepted connection ends the run of consecutive auth rejections, even
      // if it delivers nothing before it drops, so a quiet long-lived watch can
      // renew its token again on a later expiry. Reconnect pacing is the backoff
      // cap's: the retry counter only resets when a record is decoded.
      this.authRefreshed = false;

      const streamVersion = response.headers.get("X-Stream-Version") ?? "v1";
      this.sessionSettled = response.headers.get("X-Session-Settled") === "true";
      armStall();

      // Dedup window for record ids. Bounded with FIFO eviction so a
      // long-lived `watch: true` subscription (one connection across many
      // turns) doesn't grow this set without bound. The window only needs
      // to cover the overlap a reconnect/replay can re-deliver, so a few
      // thousand ids is ample.
      const SEEN_IDS_CAP = 5000;
      const seenIds = new Set<string>();
      const rememberSeen = (id: string) => {
        seenIds.add(id);
        if (seenIds.size > SEEN_IDS_CAP) {
          const oldest = seenIds.values().next().value;
          if (oldest !== undefined) seenIds.delete(oldest);
        }
      };
      for (const id of this.options.seenRecordIds ?? []) rememberSeen(id);

      const stream = response.body
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(new EventSourceParserStream())
        .pipeThrough(
          new TransformStream<EventSourceMessage, PumpItem>({
            transform: (chunk, chunkController) => {
              if (streamVersion === "v1") {
                const timestamp = parseRedisStreamIdTimestamp(chunk.id);
                chunkController.enqueue({
                  type: "part",
                  part: {
                    id: chunk.id ?? "unknown",
                    chunk: safeParseJSON(chunk.data),
                    timestamp,
                  },
                });
              } else {
                if (chunk.event === "error") {
                  throw new Error(`Stream read failed: ${chunk.data}`);
                }
                if (chunk.event === "batch") {
                  const data = safeParseJSON(chunk.data) as {
                    records: Array<{
                      body: string;
                      seq_num: number;
                      timestamp: number;
                      headers?: Array<[string, string]>;
                    }>;
                    tail?: { seq_num: number; timestamp: number };
                  };
                  if (!data || !Array.isArray(data.records)) return;

                  for (const record of data.records) {
                    const id = record.seq_num.toString();

                    // S2 command records (trim, fence) have a single header
                    // with an empty name. They are S2-interpreted directives
                    // that consume a seq_num but are not application data.
                    // Consumers shouldn't see them, but a reconnect must land
                    // past them.
                    if (record.headers?.[0]?.[0] === "") {
                      chunkController.enqueue({ type: "skipped", id });
                      continue;
                    }

                    // Data record (and Trigger control records — see
                    // `trigger-control` header in `client-protocol.mdx`).
                    // Control records have an empty body; data records have a
                    // JSON envelope. `safeParseJSON("")` returns undefined,
                    // which is what we want for control records — downstream
                    // consumers route by `headers` and ignore `chunk`.
                    const parsedBody = safeParseJSON(record.body) as
                      | { data: unknown; id: string }
                      | undefined;
                    if (parsedBody?.id) {
                      if (seenIds.has(parsedBody.id)) {
                        chunkController.enqueue({ type: "skipped", id });
                        continue;
                      }
                      rememberSeen(parsedBody.id);
                    }
                    chunkController.enqueue({
                      type: "part",
                      part: {
                        recordId: parsedBody?.id,
                        id,
                        chunk: parsedBody?.data,
                        timestamp: record.timestamp,
                        headers: withoutCredentialHeaders(record.headers),
                      },
                    });
                  }
                }
              }
            },
          })
        );

      const reader = stream.getReader();

      try {
        while (true) {
          const { done, value } = await reader.read();

          if (done) {
            reader.releaseLock();
            this.notifyComplete();
            controller.close();
            return;
          }

          if (this.options.signal?.aborted) {
            reader.cancel();
            reader.releaseLock();
            this.notifyComplete();
            controller.close();
            return;
          }

          // The resume cursor moves only here, where a record enters the consumer's queue. That
          // queue survives a reconnect. Records still in the decode transform do not, so a cursor
          // moved at decode time would skip them when the connection drops mid-batch.
          if (value.type === "skipped") {
            this.lastEventId = value.id;
            continue;
          }
          if (value.part.id && value.part.id !== "unknown") {
            this.lastEventId = value.part.id;
          }

          armStall(); // Each decoded record resets the silence timer.
          // Headers alone do not establish stream recovery.
          this.retryCount = 0;
          this.stallCount = 0;
          controller.enqueue(value);
        }
      } catch (error) {
        reader.releaseLock();
        throw error;
      }
    } catch (error) {
      if (this.options.signal?.aborted || this.cancelledByConsumer) {
        // User cancel — exit cleanly, don't retry.
        this.notifyComplete();
        controller.close();
        return;
      }

      if (isTriggerRealtimeAuthError(error)) {
        if (this.retryAfterAuthRefresh) {
          this.retryAfterAuthRefresh = false;
        } else {
          // `onError` was already invoked in the `!response.ok` branch above
          // (where the auth ApiError was originally constructed and thrown).
          // Auth errors are non-retryable: terminate the stream cleanly.
          controller.error(error as Error);
          return;
        }
      }

      cleanupAttempt();
      await this.retryConnection(controller, error as Error);
    } finally {
      cleanupAttempt();
    }
  }

  /**
   * Re-resolve the headers after a 401/403 so the retry carries a fresh token.
   * At most once per run of consecutive rejections (an accepted connection
   * resets it): if the refreshed token is rejected too, the auth error stays
   * terminal. A refresher that can't mint leaves the
   * rejected token in place so the auth error stays terminal too. Returns true
   * when a retry should follow.
   */
  private async refreshHeadersForAuthError(status: number): Promise<boolean> {
    if (status !== 401 && status !== 403) return false;
    if (!this.options.resolveHeaders || this.authRefreshed) return false;

    this.authRefreshed = true;

    try {
      this.currentHeaders = await this.options.resolveHeaders();
    } catch {
      return false;
    }

    this.retryAfterAuthRefresh = true;
    return true;
  }

  private async retryConnection(
    controller: ReadableStreamDefaultController,
    error?: Error
  ): Promise<void> {
    if (this.options.signal?.aborted || this.cancelledByConsumer) {
      this.notifyComplete();
      controller.close();
      return;
    }

    const stallsExhausted = this.stallCount > this.maxStallRetries;
    if (this.retryCount >= this.maxRetries || stallsExhausted) {
      // Internal timeouts are failures, not caller cancellation.
      const finalError = stallsExhausted
        ? new Error("Stream stalled: no records received")
        : error?.name === "AbortError"
          ? new Error("Stream connection retries exhausted")
          : error || new Error("Max retries reached");
      controller.error(finalError);
      this.options.onError?.(finalError);
      return;
    }

    this.retryCount++;
    const baseDelay = Math.min(
      this.retryDelayMs * Math.pow(2, this.retryCount - 1),
      this.maxRetryDelayMs
    );
    // Jitter scales the delay into [(1 - retryJitter) * base, base].
    // E.g. retryJitter=0.5 → final delay is in [50%, 100%] of base.
    // Spreads simultaneous reconnect attempts so many clients don't
    // dogpile on the server right after a brief outage.
    const delay = baseDelay * (1 - this.retryJitter * Math.random());

    // Wait before retrying. The wait is wakeable: `retryNow()` aborts
    // `retryNowController` so the timer resolves immediately and the
    // next connect attempt starts now (e.g. on tab focus / `online`
    // event from the browser layer).
    this.retryNowController = new AbortController();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.retryNowController?.signal.removeEventListener("abort", onAbort);
        resolve();
      }, delay);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      this.retryNowController!.signal.addEventListener("abort", onAbort, { once: true });
    });
    this.retryNowController = null;

    if (this.options.signal?.aborted || this.cancelledByConsumer) {
      controller.close();
      return;
    }

    // Reconnect
    await this.connectStream(controller);
  }
}

/**
 * One-way abort link: when `parent` aborts, abort `child` too. Returns
 * a cleanup that removes the listener so `parent` doesn't accumulate
 * subscriptions across many connect attempts.
 */
function linkAbort(parent: AbortSignal | undefined, child: AbortController): () => void {
  if (!parent) return () => {};
  if (parent.aborted) {
    child.abort();
    return () => {};
  }
  const onAbort = () => child.abort();
  parent.addEventListener("abort", onAbort, { once: true });
  return () => parent.removeEventListener("abort", onAbort);
}

export class SSEStreamSubscriptionFactory implements StreamSubscriptionFactory {
  constructor(
    private baseUrl: string,
    private options: {
      headers?: Record<string, string>;
      signal?: AbortSignal;
      fetchClient?: typeof fetch;
      resolveHeaders?: () => Promise<Record<string, string>>;
    }
  ) {}

  createSubscription(
    runId: string,
    streamKey: string,
    options?: CreateStreamSubscriptionOptions
  ): StreamSubscription {
    if (!runId || !streamKey) {
      throw new Error("runId and streamKey are required");
    }

    const url = `${options?.baseUrl ?? this.baseUrl}/realtime/v1/streams/${runId}/${streamKey}`;

    return new SSEStreamSubscription(url, {
      ...this.options,
      ...options,
    });
  }
}

export type RunSubscriptionOptions = RunShapeStreamOptions & {
  runShapeStream: ReadableStream<SubscribeRunRawShape>;
  stopRunShapeStream: (delay?: number) => void;
  streamFactory: StreamSubscriptionFactory;
  abortController: AbortController;
};

export class RunSubscription<TRunTypes extends AnyRunTypes> {
  private stream: AsyncIterableStream<RunShape<TRunTypes>>;
  private packetCache = new Map<
    string,
    { data: string | undefined; dataType: string; value: any }
  >();
  private _closeOnComplete: boolean;
  private _isRunComplete = false;
  private _withStreams = false;

  constructor(private options: RunSubscriptionOptions) {
    this._closeOnComplete =
      typeof options.closeOnComplete === "undefined" ? true : options.closeOnComplete;

    this.stream = createAsyncIterableReadable(
      this.options.runShapeStream,
      {
        transform: async (chunk, controller) => {
          const run = await this.transformRunShape(chunk);

          controller.enqueue(run);

          // only set the run to complete when finishedAt is set
          this._isRunComplete = !!run.finishedAt;

          if (
            this._closeOnComplete &&
            this._isRunComplete &&
            !this.options.abortController.signal.aborted
          ) {
            if (this._withStreams) {
              this.options.stopRunShapeStream(30 * 1000);
            } else {
              this.options.stopRunShapeStream();
              controller.terminate();
            }
          }
        },
      },
      this.options.abortController.signal,
      // A consumer `break` cancels the stream; unsubscribe so the shape stream stops polling
      () => this.unsubscribe(),
      () => this.unsubscribe()
    );
  }

  unsubscribe(): void {
    if (!this.options.abortController.signal.aborted) {
      this.options.abortController.abort();
    }
    this.options.stopRunShapeStream();
  }

  [Symbol.asyncIterator](): AsyncIterator<RunShape<TRunTypes>> {
    return this.stream[Symbol.asyncIterator]();
  }

  getReader(): ReadableStreamDefaultReader<RunShape<TRunTypes>> {
    return this.stream.getReader();
  }

  withStreams<TStreams extends Record<string, any>>(): AsyncIterableStream<
    RunWithStreamsResult<RunShape<TRunTypes>, TStreams>
  > {
    this._withStreams = true;

    // Keep track of which streams we've already subscribed to
    const activeStreams = new Set<string>();

    return createAsyncIterableReadable(
      this.stream,
      {
        transform: async (run, controller) => {
          controller.enqueue({
            type: "run",
            run,
          });

          const streams = getStreamsFromRunShape(run);

          // Check for stream metadata
          if (streams.length > 0) {
            for (const streamKey of streams) {
              if (typeof streamKey !== "string") {
                continue;
              }

              if (!activeStreams.has(streamKey)) {
                activeStreams.add(streamKey);

                const subscription = this.options.streamFactory.createSubscription(
                  run.id,
                  streamKey,
                  {
                    baseUrl: this.options.client?.baseUrl,
                  }
                );

                const signal = this.options.abortController.signal;

                // Start stream processing in the background
                subscription
                  .subscribe()
                  .then((stream) =>
                    stream
                      .pipeThrough(
                        new TransformStream({
                          transform(chunk, controller) {
                            controller.enqueue({
                              type: streamKey,
                              chunk: chunk.chunk as TStreams[typeof streamKey],
                              run,
                            });
                          },
                        })
                      )
                      .pipeTo(
                        new WritableStream({
                          write(chunk) {
                            try {
                              controller.enqueue(chunk);
                            } catch {
                              // The output already closed (consumer broke out or the run ended)
                            }
                          },
                        }),
                        { signal }
                      )
                  )
                  .catch((error) => {
                    // Rejections from tearing down the subscription are expected
                    if (!signal.aborted) throw error;
                  });
              }
            }
          }
        },
      },
      this.options.abortController.signal,
      () => this.unsubscribe()
    );
  }

  private async transformRunShape(row: SubscribeRunRawShape): Promise<RunShape<TRunTypes>> {
    const payloadPacket = row.payloadType
      ? ({ data: row.payload ?? undefined, dataType: row.payloadType } satisfies IOPacket)
      : undefined;

    const outputPacket = row.outputType
      ? ({ data: row.output ?? undefined, dataType: row.outputType } satisfies IOPacket)
      : undefined;

    const [payload, output] = await Promise.all(
      [
        { packet: payloadPacket, key: "payload" },
        { packet: outputPacket, key: "output" },
      ].map(async ({ packet, key }) => {
        if (!packet) {
          return;
        }

        const cacheKey = `${row.friendlyId}/${key}`;
        const cachedResult = this.packetCache.get(cacheKey);

        if (
          cachedResult &&
          cachedResult.data === packet.data &&
          cachedResult.dataType === packet.dataType
        ) {
          return cachedResult.value;
        }

        const field = key as "payload" | "output";
        const result = await conditionallyImportAndParsePacket(packet, this.options.client, {
          runId: row.friendlyId,
          field,
        });
        this.packetCache.set(cacheKey, {
          data: packet.data,
          dataType: packet.dataType,
          value: result,
        });

        return result;
      })
    );

    const metadata =
      row.metadata && row.metadataType
        ? await parsePacket({ data: row.metadata, dataType: row.metadataType })
        : undefined;

    const status = apiStatusFromRunStatus(row.status);

    return {
      id: row.friendlyId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      taskIdentifier: row.taskIdentifier,
      status,
      payload,
      output,
      durationMs: row.usageDurationMs ?? 0,
      costInCents: row.costInCents ?? 0,
      baseCostInCents: row.baseCostInCents ?? 0,
      tags: row.runTags ?? [],
      idempotencyKey: row.idempotencyKey ?? undefined,
      expiredAt: row.expiredAt ?? undefined,
      finishedAt: row.completedAt ?? undefined,
      startedAt: row.startedAt ?? undefined,
      delayedUntil: row.delayUntil ?? undefined,
      queuedAt: row.queuedAt ?? undefined,
      error: row.error ? createJsonErrorObject(row.error) : undefined,
      isTest: row.isTest ?? false,
      metadata,
      realtimeStreams: row.realtimeStreams ?? [],
      ...booleanHelpersFromRunStatus(status),
    } as RunShape<TRunTypes>;
  }
}

const queuedStatuses = ["PENDING_VERSION", "QUEUED", "PENDING", "DELAYED"];
const waitingStatuses = ["WAITING"];
const executingStatuses = ["DEQUEUED", "EXECUTING"];
const failedStatuses = ["FAILED", "CRASHED", "SYSTEM_FAILURE", "EXPIRED", "TIMED_OUT"];
const successfulStatuses = ["COMPLETED"];

function booleanHelpersFromRunStatus(status: RunStatus) {
  return {
    isQueued: queuedStatuses.includes(status),
    isWaiting: waitingStatuses.includes(status),
    isExecuting: executingStatuses.includes(status),
    isCompleted: successfulStatuses.includes(status) || failedStatuses.includes(status),
    isFailed: failedStatuses.includes(status),
    isSuccess: successfulStatuses.includes(status),
    isCancelled: status === "CANCELED",
  };
}

function apiStatusFromRunStatus(status: string): RunStatus {
  switch (status) {
    case "DELAYED": {
      return "DELAYED";
    }
    case "WAITING_FOR_DEPLOY":
    case "PENDING_VERSION": {
      return "PENDING_VERSION";
    }
    case "PENDING": {
      return "QUEUED";
    }
    case "PAUSED":
    case "WAITING_TO_RESUME": {
      return "WAITING";
    }
    case "DEQUEUED": {
      return "DEQUEUED";
    }
    case "RETRYING_AFTER_FAILURE":
    case "EXECUTING": {
      return "EXECUTING";
    }
    case "CANCELED": {
      return "CANCELED";
    }
    case "COMPLETED_SUCCESSFULLY": {
      return "COMPLETED";
    }
    case "SYSTEM_FAILURE": {
      return "SYSTEM_FAILURE";
    }
    case "CRASHED": {
      return "CRASHED";
    }
    case "INTERRUPTED":
    case "COMPLETED_WITH_ERRORS": {
      return "FAILED";
    }
    case "EXPIRED": {
      return "EXPIRED";
    }
    case "TIMED_OUT": {
      return "TIMED_OUT";
    }
    default: {
      return "QUEUED";
    }
  }
}

function safeParseJSON(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch (_error) {
    return data;
  }
}

const isSafari = () => {
  // Check if we're in a browser environment
  if (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.userAgent === "string"
  ) {
    return (
      /^((?!chrome|android).)*safari/i.test(navigator.userAgent) ||
      /iPad|iPhone|iPod/.test(navigator.userAgent)
    );
  }
  // If we're not in a browser environment, return false
  return false;
};

/**
 * A polyfill for `ReadableStream.protototype[Symbol.asyncIterator]`,
 * aligning as closely as possible to the specification.
 *
 * @see https://streams.spec.whatwg.org/#rs-asynciterator
 * @see https://developer.mozilla.org/en-US/docs/Web/API/ReadableStream#async_iteration
 *
 * This is needed for Safari: https://bugs.webkit.org/show_bug.cgi?id=194379
 *
 * From https://gist.github.com/MattiasBuelens/496fc1d37adb50a733edd43853f2f60e
 *
 */

if (isSafari()) {
  // @ts-ignore-error
  ReadableStream.prototype.values ??= function ({ preventCancel = false } = {}) {
    const reader = this.getReader();
    return {
      async next(): Promise<IteratorResult<any>> {
        try {
          const result = await reader.read();
          if (result.done) {
            reader.releaseLock();
          }
          return {
            done: result.done,
            value: result.value,
          };
        } catch (e) {
          reader.releaseLock();
          throw e;
        }
      },
      async return(value: any): Promise<IteratorResult<any>> {
        if (!preventCancel) {
          const cancelPromise = reader.cancel(value);
          reader.releaseLock();
          await cancelPromise;
        } else {
          reader.releaseLock();
        }
        return { done: true, value };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
  };

  // @ts-ignore-error
  ReadableStream.prototype[Symbol.asyncIterator] ??= ReadableStream.prototype.values;
}

function getStreamsFromRunShape(run: AnyRunShape): string[] {
  const metadataStreams =
    run.metadata &&
    "$$streams" in run.metadata &&
    Array.isArray(run.metadata.$$streams) &&
    run.metadata.$$streams.length > 0 &&
    run.metadata.$$streams.every((stream) => typeof stream === "string")
      ? run.metadata.$$streams
      : undefined;

  if (metadataStreams) {
    return metadataStreams;
  }

  return run.realtimeStreams;
}

// Redis stream IDs are in the format: <timestamp>-<sequence>
function parseRedisStreamIdTimestamp(id?: string): number {
  if (!id) {
    return Date.now();
  }

  const timestamp = parseInt(id.split("-")[0] as string, 10);
  if (isNaN(timestamp)) {
    return Date.now();
  }

  return timestamp;
}
