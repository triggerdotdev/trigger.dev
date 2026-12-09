import {
  SESSION_CLOSED_REASON_HEADER,
  SESSION_IN_EVENT_ID_HEADER,
  TRIGGER_CONTROL_SUBTYPE,
  TRIGGER_TURN_MARKER_SUBTYPE,
  TURN_START_IN_SEQ_HEADER,
} from "@trigger.dev/core/v3";
import type { UIMessageChunk } from "ai";
import { onTestFinished } from "vitest";
import type { SendTurnRequest } from "../../src/v3/chat-session.js";
import type { ChatFetchOverride } from "../../src/v3/chat.js";

/**
 * A `fetch` override that plays the server for a server client's tests, and the records,
 * sends and readers they run through it: for the cases that need a record at a moment of
 * the test's choosing (the network boundary, not the code under test).
 */

/** A session create's response, as the sessions route answers it. */
export const sessionResponse = (overrides: Record<string, unknown> = {}) =>
  Response.json({
    id: "session_scripted",
    externalId: null,
    type: "chat.agent",
    taskIdentifier: "test-agent",
    tags: [],
    metadata: null,
    closedAt: null,
    closedReason: null,
    expiresAt: null,
    createdAt: new Date(1700000000000).toISOString(),
    updatedAt: new Date(1700000000000).toISOString(),
    runId: "run_scripted",
    publicAccessToken: "pat_scripted",
    isCached: false,
    ...overrides,
  });

export const userMessage = (text: string) => ({
  id: `u-${text}`,
  role: "user" as const,
  parts: [{ type: "text" as const, text }],
});

export const turn = (chatId: string, text: string, abortSignal?: AbortSignal): SendTurnRequest => {
  const message = userMessage(text);
  return {
    source: "submit-message",
    content: () => ({
      wirePayload: {
        message,
        chatId,
        trigger: "submit-message",
        messageId: undefined,
        metadata: undefined,
      },
      eventExtras: { messageId: message.id },
    }),
    abortSignal,
  };
};

export const textDeltas = async (stream: ReadableStream<UIMessageChunk>) => {
  const deltas: string[] = [];
  const reader = stream.getReader();
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    if (r.value.type === "text-delta") deltas.push(r.value.delta);
  }
  return deltas;
};

/** Reads to the next text delta of a stream the test is stepping through. */
export async function nextDelta(
  reader: ReadableStreamDefaultReader<UIMessageChunk>
): Promise<string> {
  for (;;) {
    const r = await reader.read();
    if (r.done) throw new Error("the stream ended before another text delta");
    if (r.value.type === "text-delta") return r.value.delta;
  }
}

export type WireRecord = {
  body: string;
  seq_num: number;
  timestamp: number;
  headers: Array<[string, string]>;
};

export const deltaRecord = (seq: number, delta: string): WireRecord => ({
  body: JSON.stringify({ data: { type: "text-delta", id: "t1", delta }, id: `p-${seq}` }),
  seq_num: seq,
  timestamp: 1700000000000 + seq,
  headers: [],
});

/** The agent's marker that the turn after it answers `.in` message `inSeq`. */
export const turnStartMarker = (seq: number, inSeq: number): WireRecord => ({
  body: "",
  seq_num: seq,
  timestamp: 1700000000000 + seq,
  headers: [
    ["trigger-control", TRIGGER_TURN_MARKER_SUBTYPE.TURN_START],
    [TURN_START_IN_SEQ_HEADER, String(inSeq)],
  ],
});

export const boundary = (
  seq: number,
  inSeq: number,
  extra: Array<[string, string]> = []
): WireRecord => ({
  body: "",
  seq_num: seq,
  timestamp: 1700000000000 + seq,
  headers: [
    ["trigger-control", "turn-complete"],
    [SESSION_IN_EVENT_ID_HEADER, String(inSeq)],
    ...extra,
  ],
});

/** A turn boundary from an agent that writes no `.in` cursor on its boundaries. */
export const cursorlessBoundary = (seq: number): WireRecord => ({
  ...boundary(seq, 0),
  headers: [["trigger-control", "turn-complete"]],
});

/** The server's record that the session closed, on its own (no turn's boundary carries it). */
export const sessionClosedRecord = (seq: number, reason = "x"): WireRecord => ({
  body: "",
  seq_num: seq,
  timestamp: 1700000000000 + seq,
  headers: [
    ["trigger-control", TRIGGER_CONTROL_SUBTYPE.SESSION_CLOSED],
    [SESSION_CLOSED_REASON_HEADER, reason],
  ],
});

/**
 * Resolves once everything queued behind the current turn has run. The stop written for an
 * aborted send is fire-and-forget (nobody awaits it, and it emits no event), so this is how
 * a test lets its refusal be handled before it looks: it waits for no time, only for the
 * microtasks the refusal's handling is made of.
 */
export const afterQueuedWork = () => new Promise<void>((resolve) => setImmediate(resolve));

export type OutConnection = {
  headers: Headers;
  signal: AbortSignal | undefined;
  /**
   * The connection falls behind: the log goes on growing, and this reader gets none of it
   * until `catchUp`, which delivers everything it has not read, in order.
   */
  lag(): void;
  catchUp(): void;
  /** While behind: delivers what it has not read up to `seq` (a slow connection mid-way), and stays behind. */
  readThrough(seq: number): void;
  /** Called as the connection opens: its response says the session is settled, as a closed session's does. */
  settled(): void;
  /** The server's side of the connection ends: what a dropped connection looks like to the client. */
  end(): void;
};

/** The `.out/records` route's wire form of a record the log holds. */
const recordsRouteForm = (record: WireRecord) => {
  const envelope = record.body === "" ? undefined : JSON.parse(record.body);
  return {
    data: envelope === undefined ? "" : envelope.data,
    id: String(record.seq_num),
    seqNum: record.seq_num,
    headers: record.headers,
  };
};

/**
 * A `fetch` override that plays the server: an append gets the next `.in` seq (or the
 * response `onAppend` gives), and a chat's `.out` is one append-only log, as on the real
 * stream. The test appends records to that log (`append`), never to a connection: every
 * subscription reads it in order from its `Last-Event-ID` (from the start when it has none)
 * and then gets what is appended after, so two readers of one chat never see different
 * records. The `.out/records` route serves the same log.
 */
export function scriptedServer(
  options: {
    onAppend?: (body: {
      kind: string;
      payload?: { trigger?: string };
    }) => Response | undefined | Promise<Response | undefined>;
    /** The `.in` seq the first append gets. */
    firstSeq?: number;
    /** The status a `.out/records` read answers with instead of the log's records (a proxy that serves none). */
    recordsStatus?: number;
    /** Runs as a connection opens, before it reads the log: a connection that is behind from the start can `lag()` here. */
    onConnect?: (connection: OutConnection) => void;
    /** Holds a `.out/records` read (`call` counts them from 1) until the promise settles: the read is in flight meanwhile. */
    onRecordsRead?: (call: number) => Promise<void> | undefined;
  } = {}
) {
  type Reader = { cursor: number; lagging: boolean; deliver: (records: WireRecord[]) => void };
  const connections: OutConnection[] = [];
  const arrivals: Array<(connection: OutConnection) => void> = [];
  const requests: Array<{ endpoint: string; url: string; authorization: string | null }> = [];
  const logs = new Map<string, WireRecord[]>();
  const readers = new Map<string, Set<Reader>>();
  let nextSeq = options.firstSeq ?? 1;
  let recordsReads = 0;
  const encoder = new TextEncoder();

  const logOf = (chatId: string) => {
    let log = logs.get(chatId);
    if (!log) logs.set(chatId, (log = []));
    return log;
  };

  /** Adds records to the end of the chat's log, and hands them to every connection reading it. */
  const append = (chatId: string, records: WireRecord[]) => {
    const log = logOf(chatId);
    for (const record of records) {
      const last = log[log.length - 1]?.seq_num ?? 0;
      if (record.seq_num <= last) {
        throw new Error(`out log of ${chatId}: seq ${record.seq_num} is not after ${last}`);
      }
      log.push(record);
    }
    for (const reader of readers.get(chatId) ?? []) reader.deliver(records);
  };

  // A server client starts its session on its first send, through `ApiClient` and the global
  // `fetch` (never the override), so the create is answered there, for this test only. The
  // session was there already, as for a client that joins a chat: its sends look for where
  // their turn starts, as they do on any session this client did not create.
  // What answers the session's requests that reach the global `fetch` (`serveGlobally`).
  let globalHandler: ChatFetchOverride | undefined;
  const globalFetch = global.fetch;
  global.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.endsWith("/api/v1/sessions") && init?.method === "POST") {
      return sessionResponse({ isCached: true });
    }
    const session = /\/realtime\/v1\/sessions\/([^/?]+)\/(in|out)/.exec(url);
    if (globalHandler && session) {
      return globalHandler(
        url,
        { method: input instanceof Request ? input.method : undefined, ...init },
        { endpoint: session[2] as "in" | "out", chatId: decodeURIComponent(session[1]!) }
      );
    }
    return globalFetch(input, init);
  }) as typeof globalThis.fetch;
  onTestFinished(() => {
    global.fetch = globalFetch;
  });

  const fetch: ChatFetchOverride = async (url, init, ctx) => {
    const headers = new Headers(init?.headers);
    requests.push({ endpoint: ctx.endpoint, url, authorization: headers.get("Authorization") });
    if (ctx.endpoint === "in") {
      const scripted = await options.onAppend?.(JSON.parse(String(init?.body)));
      return scripted ?? Response.json({ ok: true, seq: nextSeq++ });
    }
    if (url.includes("/out/records")) {
      await options.onRecordsRead?.(++recordsReads);
      if (options.recordsStatus !== undefined) {
        return new Response("Not found", { status: options.recordsStatus });
      }
      const after = Number(new URL(url).searchParams.get("afterEventId") ?? 0);
      const served = logOf(ctx.chatId).filter((r) => r.seq_num > after);
      return Response.json({ records: served.map(recordsRouteForm) });
    }

    let sessionSettled = false;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const chatReaders = readers.get(ctx.chatId) ?? new Set<Reader>();
    readers.set(ctx.chatId, chatReaders);
    const reader: Reader = {
      cursor: Number(headers.get("Last-Event-ID") ?? 0),
      lagging: false,
      deliver: (records) => {
        if (reader.lagging) return;
        const unread = records.filter((r) => r.seq_num > reader.cursor);
        if (unread.length === 0) return;
        reader.cursor = unread[unread.length - 1]!.seq_num;
        try {
          controller.enqueue(
            encoder.encode(`event: batch\ndata: ${JSON.stringify({ records: unread })}\n\n`)
          );
        } catch {
          /* the client cancelled its read */
          chatReaders.delete(reader);
        }
      },
    };
    init?.signal?.addEventListener(
      "abort",
      () => {
        chatReaders.delete(reader);
        const error = new Error("aborted");
        error.name = "AbortError";
        try {
          controller.error(error);
        } catch {
          /* already closed */
        }
      },
      { once: true }
    );
    const connection: OutConnection = {
      headers,
      signal: init?.signal ?? undefined,
      lag: () => {
        reader.lagging = true;
      },
      catchUp: () => {
        reader.lagging = false;
        reader.deliver(logOf(ctx.chatId));
      },
      readThrough: (seq) => {
        reader.lagging = false;
        reader.deliver(logOf(ctx.chatId).filter((r) => r.seq_num <= seq));
        reader.lagging = true;
      },
      settled: () => {
        sessionSettled = true;
      },
      end: () => {
        chatReaders.delete(reader);
        controller.close();
      },
    };
    connections.push(connection);
    chatReaders.add(reader);
    options.onConnect?.(connection);
    reader.deliver(logOf(ctx.chatId));
    arrivals.shift()?.(connection);
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "X-Stream-Version": "v2",
        ...(sessionSettled ? { "X-Session-Settled": "true" } : {}),
      },
    });
  };

  return {
    fetch,
    requests,
    connections,
    append,
    /**
     * Plays the server behind the global `fetch` too, through `handler` (this server, or a
     * test's wrapper of it), for a client built with no override: its turn-start lookup and
     * its subscriptions reach this server there.
     */
    serveGlobally: (handler: ChatFetchOverride = fetch) => {
      globalHandler = handler;
    },
    /** The next `.out` connection the client opens, as soon as it does. */
    nextConnection: () =>
      new Promise<OutConnection>((resolve) => {
        arrivals.push(resolve);
      }),
  };
}
