import { mockChatAgent } from "../src/v3/test/index.js";

import { getEventListeners } from "node:events";

import {
  ApiClient,
  apiClientManager,
  SESSION_CLOSED_HEADER,
  SESSION_CLOSED_REASON_HEADER,
  SESSION_IN_EVENT_ID_HEADER,
} from "@trigger.dev/core/v3";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { simulateReadableStream, streamText, type UIMessageChunk } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { chat } from "../src/v3/ai.js";
import { AgentChat } from "../src/v3/chat-client.js";
import {
  ChatSessionClient,
  startSession,
  type ChatSessionState,
  type SendTurnRequest,
} from "../src/v3/chat-session.js";
import { createChatSessionClient } from "../src/v3/chat-session-server.js";
import {
  TriggerChatTransport,
  type ChatFetchOverride,
  type ChatTransportEvent,
} from "../src/v3/chat.js";
import { __setSessionStartImplForTests } from "../src/v3/sessions.js";
import { chainRuns } from "./helpers/chained-runs.js";
import { lastUserText, USAGE } from "./helpers/mock-model.js";
import { loopback } from "./helpers/session-loopback.js";
import { threePartAgent } from "./helpers/three-part-agent.js";
import { toolGatedAgent } from "./helpers/tool-gated-agent.js";

/**
 * What a server client's `start`, `send` and `close` do, against the real `chat.agent`
 * runtime joined by the loopback (the replies, the request counts) and against a scripted
 * `fetch` override (the cases that need a record at a moment of the test's choosing: the
 * network boundary, not the code under test).
 */

const userMessage = (text: string) => ({
  id: `u-${text}`,
  role: "user" as const,
  parts: [{ type: "text" as const, text }],
});

const turn = (chatId: string, text: string, abortSignal?: AbortSignal): SendTurnRequest => {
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

const sessionResponse = (overrides: Record<string, unknown> = {}) =>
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

/** The request line with its host dropped and the chat id made a placeholder, so two chats compare. */
const requestLine = (chatId: string, request: { method: string; url: string }) =>
  `${request.method} ${new URL(request.url).pathname.replace(chatId, ":chat")}`;

const textDeltas = async (stream: ReadableStream<UIMessageChunk>) => {
  const deltas: string[] = [];
  const reader = stream.getReader();
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    if (r.value.type === "text-delta") deltas.push(r.value.delta);
  }
  return deltas;
};

/** Reads to the next text delta of a stream the test is stepping through. */
async function nextDelta(reader: ReadableStreamDefaultReader<UIMessageChunk>): Promise<string> {
  for (;;) {
    const r = await reader.read();
    if (r.done) throw new Error("the stream ended before another text delta");
    if (r.value.type === "text-delta") return r.value.delta;
  }
}

/** Reads until `isTarget` matches a chunk, returning every chunk read. */
async function readUntil(
  reader: ReadableStreamDefaultReader<UIMessageChunk>,
  isTarget: (chunk: UIMessageChunk) => boolean
): Promise<UIMessageChunk[]> {
  const seen: UIMessageChunk[] = [];
  for (;;) {
    const r = await reader.read();
    if (r.done) throw new Error("the stream ended before the chunk this test waits for");
    seen.push(r.value);
    if (isTarget(r.value)) return seen;
  }
}

const steerMessage = (text: string) => ({
  id: `steer-${text}`,
  role: "user" as const,
  parts: [{ type: "text" as const, text }],
});

/** The text deltas a stream a test has been stepping through still has, to its end. */
async function remainingDeltas(reader: ReadableStreamDefaultReader<UIMessageChunk>) {
  const deltas: string[] = [];
  for (let r = await reader.read(); !r.done; r = await reader.read()) {
    if (r.value.type === "text-delta") deltas.push(r.value.delta);
  }
  return deltas;
}

type WireRecord = {
  body: string;
  seq_num: number;
  timestamp: number;
  headers: Array<[string, string]>;
};

const deltaRecord = (seq: number, delta: string): WireRecord => ({
  body: JSON.stringify({ data: { type: "text-delta", id: "t1", delta }, id: `p-${seq}` }),
  seq_num: seq,
  timestamp: 1700000000000 + seq,
  headers: [],
});

const boundary = (seq: number, inSeq: number, extra: Array<[string, string]> = []): WireRecord => ({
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
const cursorlessBoundary = (seq: number): WireRecord => ({
  ...boundary(seq, 0),
  headers: [["trigger-control", "turn-complete"]],
});

/** A retained text delta, as the `.out/records` route serves it. */
const retainedDelta = (seq: number, delta: string) => ({
  data: { type: "text-delta", id: "t1", delta },
  id: String(seq),
  seqNum: seq,
});

/** A retained turn boundary as the records route serves it, with the `.in` cursor it carries, if any. */
const retainedBoundary = (seq: number, inSeq?: number) => ({
  data: "",
  id: String(seq),
  seqNum: seq,
  headers: [
    ["trigger-control", "turn-complete"],
    ...(inSeq === undefined ? [] : [[SESSION_IN_EVENT_ID_HEADER, String(inSeq)]]),
  ],
});

/**
 * Resolves once everything queued behind the current turn has run. The stop written for an
 * aborted send is fire-and-forget (nobody awaits it, and it emits no event), so this is how
 * a test lets its refusal be handled before it looks: it waits for no time, only for the
 * microtasks the refusal's handling is made of.
 */
const afterQueuedWork = () => new Promise<void>((resolve) => setImmediate(resolve));

type OutConnection = {
  headers: Headers;
  signal: AbortSignal | undefined;
  push(records: WireRecord[]): void;
  end(): void;
};

/**
 * A `fetch` override that plays the server: an append gets the next `.in` seq (or the
 * response `onAppend` gives), a records read is empty, and each `.out` subscription is a
 * stream the test pushes records into when it chooses.
 */
function scriptedServer(
  options: {
    onAppend?: (body: {
      kind: string;
      payload?: { trigger?: string };
    }) => Response | undefined | Promise<Response | undefined>;
    /** The `.in` seq the first append gets. */
    firstSeq?: number;
    /** What a `.out/records` read answers, in the wire form of the records route. */
    records?: unknown[];
    /** The status a `.out/records` read answers with instead of the records (a proxy that serves none). */
    recordsStatus?: number;
    /**
     * Each `.out` connection serves these records, by its index, and ends at once, instead of
     * waiting for the test to push.
     */
    script?: (index: number) => WireRecord[];
  } = {}
) {
  const connections: OutConnection[] = [];
  const arrivals: Array<(connection: OutConnection) => void> = [];
  const requests: Array<{ endpoint: string; url: string; authorization: string | null }> = [];
  let nextSeq = options.firstSeq ?? 1;
  const encoder = new TextEncoder();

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
    if (globalHandler && url.includes("/realtime/v1/sessions/")) {
      const endpoint = url.includes("/in/append") ? "in" : "out";
      return globalHandler(
        url,
        { method: input instanceof Request ? input.method : undefined, ...init },
        {
          endpoint,
          chatId: "",
        }
      );
    }
    return globalFetch(input, init);
  }) as typeof globalThis.fetch;
  onTestFinished(() => {
    global.fetch = globalFetch;
  });
  let outConnections = 0;

  const fetch: ChatFetchOverride = async (url, init, ctx) => {
    const headers = new Headers(init?.headers);
    requests.push({ endpoint: ctx.endpoint, url, authorization: headers.get("Authorization") });
    if (ctx.endpoint === "in") {
      const scripted = await options.onAppend?.(JSON.parse(String(init?.body)));
      return scripted ?? Response.json({ ok: true, seq: nextSeq++ });
    }
    if (url.includes("/out/records")) {
      if (options.recordsStatus !== undefined) {
        return new Response("Not found", { status: options.recordsStatus });
      }
      const after = Number(new URL(url).searchParams.get("afterEventId") ?? 0);
      const served = (options.records ?? []) as Array<{ seqNum: number }>;
      return Response.json({ records: served.filter((r) => r.seqNum > after) });
    }

    const scripted = options.script?.(outConnections++);
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        if (!scripted) return;
        if (scripted.length) {
          c.enqueue(
            encoder.encode(`event: batch\ndata: ${JSON.stringify({ records: scripted })}\n\n`)
          );
        }
        c.close();
      },
    });
    init?.signal?.addEventListener(
      "abort",
      () => {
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
      push: (records) =>
        controller.enqueue(
          encoder.encode(`event: batch\ndata: ${JSON.stringify({ records })}\n\n`)
        ),
      end: () => controller.close(),
    };
    connections.push(connection);
    arrivals.shift()?.(connection);
    return new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream", "X-Stream-Version": "v2" },
    });
  };

  return {
    fetch,
    requests,
    connections,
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

describe("a server client's start, send and close", () => {
  let restore: () => void = () => {};
  const harnesses: Array<{ close(): Promise<void> }> = [];

  afterEach(async () => {
    restore();
    restore = () => {};
    await Promise.all(harnesses.splice(0).map((h) => h.close()));
    vi.restoreAllMocks();
  });

  const serve = (agent: { id: string }, options: Parameters<typeof loopback>[1] = {}) => {
    restore();
    const harness = mockChatAgent(agent, { chatId: `chat-${agent.id}` });
    harnesses.push(harness);
    const served = loopback(harness, options);
    restore = served.restore;
    return { chatId: harness.chatId, state: served.state, harness };
  };

  /** The agent's first run, then the continuation run a new run picks the session up as. */
  const serveChained = (agent: { id: string }, options: Parameters<typeof loopback>[1] = {}) => {
    restore();
    const chatId = `chat-${agent.id}`;
    const first = mockChatAgent(agent, { chatId });
    let second: ReturnType<typeof mockChatAgent> | undefined;
    const chain = chainRuns(first, (unanswered) => {
      second = mockChatAgent(agent, {
        chatId,
        continuation: true,
        previousRunId: "run_1",
      });
      second.seedSessionInTail(unanswered as never);
      return second;
    });
    harnesses.push(chain);
    const served = loopback(chain, options);
    restore = served.restore;
    return {
      chatId,
      state: served.state,
      swapped: chain.swapped,
      /** The continuation run, once `swapped` has resolved. */
      secondRun: () => second!,
    };
  };

  const clientFor = (
    chatId: string,
    options: Partial<Parameters<typeof createChatSessionClient>[0]> = {}
  ) =>
    createChatSessionClient({
      chatId,
      task: "test-agent",
      accessToken: "tr_a",
      baseURL: "https://a.test",
      ...options,
    });

  /** Each `.in` record's trigger, a stop showing as "stop". */
  const appendKinds = (appends: Array<{ payload: { trigger?: string } }>) =>
    appends.map((a) => a.payload.trigger ?? "stop");

  describe("start", () => {
    // Catches: a start that doesn't reach the session create, or that installs the session
    // token it got on the client's state, where a saved `persisted` snapshot would carry it.
    it("creates the session and keeps no session token on the client's state", async () => {
      const { chatId, state } = serve(threePartAgent("srv-start").agent);
      const client = clientFor(chatId);

      const started = await client.start();

      expect(state.requests.map((r) => requestLine(chatId, r))).toEqual(["POST /api/v1/sessions"]);
      expect(started.publicAccessToken).toBe("");
      expect(client.state.publicAccessToken).toBe("");
      expect(client.getSnapshot().persisted.publicAccessToken).toBe("");
    });

    // Catches: concurrent callers each installing the start, or a later start telling
    // the subscribers again for a session that did not change. Built from a saved session
    // with a token, so the start (which keeps none) changes the snapshot once.
    it("tells the subscribers once however often, or however concurrently, it is asked", async () => {
      const { chatId } = serve(threePartAgent("srv-start-once").agent);
      const client = clientFor(chatId, { session: { publicAccessToken: "pat_saved" } });
      let changes = 0;
      client.subscribe(() => changes++);

      await Promise.all([client.start(), client.start()]);
      expect(changes).toBe(1);
      await client.start();

      expect(changes).toBe(1);
    });

    // Catches: a failed start kept as the answer to every later one.
    it("tries again after a start that failed, then reuses the one that worked", async () => {
      const { chatId, state } = serve(threePartAgent("srv-start-retry").agent, {
        // A 400 is not retried by the API client, so the first create fails outright.
        sessionCreate: (attempt) =>
          attempt === 1 ? Response.json({ error: "bad" }, { status: 400 }) : undefined,
      });
      const client = clientFor(chatId);

      await expect(client.start()).rejects.toMatchObject({ status: 400 });
      const started = await client.start();
      await client.start();

      expect(started).toBe(client.state);
      expect(state.requests).toHaveLength(2);
    });

    // Catches: the server's pending deployment dropped on a start.
    it("reports a pending deployment found by the start", async () => {
      const { chatId } = serve(threePartAgent("srv-start-pending").agent, {
        sessionCreate: () => sessionResponse({ pendingVersion: true }),
      });
      const events: ChatTransportEvent[] = [];
      const client = clientFor(chatId, { onEvent: (event) => events.push(event) });

      await client.start();

      expect(events.map((e) => (e.type === "run-pending-version" ? e.source : e.type))).toEqual([
        "start",
      ]);
    });
  });

  describe("send", () => {
    // Catches: a send that doesn't append, subscribe or read the agent's reply for this
    // turn, and a snapshot that doesn't follow the turn.
    it("appends the turn, streams the reply, and leaves the session at its boundary", async () => {
      const { agent } = threePartAgent("srv-send");
      const { chatId } = serve(agent);
      const client = clientFor(chatId);
      await client.start();

      const deltas = await textDeltas(await client.send(turn(chatId, "one")));

      expect(deltas).toEqual(["a:one", "b:one", "c:one"]);
      expect(client.state.isStreaming).toBe(false);
      expect(client.getSnapshot().persisted).toMatchObject({ isStreaming: false });
      expect(client.getSnapshot().persisted.lastEventId).toBeDefined();
    });

    // Catches: a send on a client restored from a closed session starting it first. The
    // create's own 409 isn't the closed-session error every other command gives, and it
    // reaches the network for a session the client knows is closed.
    it("refuses a send on a restored closed session locally, before any start", async () => {
      const { chatId, state } = serve(threePartAgent("srv-send-closed").agent, {
        // As the server answers a create for a closed session.
        sessionCreate: () =>
          Response.json(
            { error: "Session is closed; use a different externalId to create a new session" },
            { status: 409 }
          ),
      });
      const events: ChatTransportEvent[] = [];
      const client = clientFor(chatId, {
        session: { publicAccessToken: "", closed: true, closedReason: "done" },
        onEvent: (event) => events.push(event),
      });

      await expect(client.send(turn(chatId, "late"))).rejects.toMatchObject({
        status: 409,
        code: "session_closed",
        closedReason: "done",
      });
      expect(state.requests).toEqual([]);
      expect(events.filter((e) => e.type === "message-send-failed")).toMatchObject([
        { status: 409, error: { code: "session_closed" } },
      ]);
    });

    // Catches: a host ending in `/` reaching any request of a start, a send, a steer, a stop or
    // a close as `//…`. The webapp's realtime routes answer `//realtime/…` with a 404, so a
    // send's `.out` subscribe would fail after its turn landed and the caller would never see
    // the reply. The second send, made before any reply was read, looks for its turn's start
    // on `.out/records`.
    it.each([
      [
        "a string option",
        "option",
        (chatId: string) => clientFor(chatId, { baseURL: "https://a.test/" }),
      ],
      [
        "a resolver",
        "resolver",
        (chatId: string) => clientFor(chatId, { baseURL: () => "https://a.test/" }),
      ],
      [
        "TRIGGER_API_URL",
        "env",
        (chatId: string) => {
          // Read once, when the client is built.
          vi.stubEnv("TRIGGER_API_URL", "https://a.test/");
          try {
            return clientFor(chatId, { baseURL: undefined });
          } finally {
            vi.unstubAllEnvs();
          }
        },
      ],
    ] as const)(
      "drops a trailing slash from a host given by %s on every request of a start, send, steer, stop and close",
      async (_source, slug, build) => {
        const { chatId, state } = serve(threePartAgent(`srv-send-slash-${slug}`).agent);
        const client = build(chatId);

        await client.start();
        const first = await client.send(turn(chatId, "one"));
        const second = await client.send(turn(chatId, "two"));
        await first.cancel();
        const deltas = await textDeltas(second);
        const beforeSteer = state.requests.length;
        expect(await client.steer(steerMessage("three"))).toBe(true);
        await client.stop();
        const steerAndStop = state.requests.slice(beforeSteer).map((request) => request.url);
        await client.close();

        expect(deltas).toEqual(["a:two", "b:two", "c:two"]);
        // Each endpoint once, query dropped: how many records pages the lookup reads, and
        // whether the first send's subscribe comes before the second's append, are not this
        // case's.
        const endpoints = new Set(
          state.requests.map((request) => `${request.method} ${request.url.split("?")[0]}`)
        );
        const session = `https://a.test/realtime/v1/sessions/${chatId}`;
        expect(steerAndStop).toEqual([`${session}/in/append`, `${session}/in/append`]);
        expect([...endpoints].sort()).toEqual([
          `GET ${session}/out`,
          `GET ${session}/out/records`,
          "POST https://a.test/api/v1/sessions",
          `POST ${session}/in/append`,
        ]);
      }
    );

    // Catches: the events a send's reply carries losing which message they answer.
    it("attributes the reply's events to the message that was sent", async () => {
      const { chatId } = serve(threePartAgent("srv-attr").agent);
      const events: ChatTransportEvent[] = [];
      const client = clientFor(chatId, { onEvent: (event) => events.push(event) });

      await textDeltas(await client.send(turn(chatId, "one")));

      const firstChunk = events.find((e) => e.type === "first-chunk");
      const completed = events.find((e) => e.type === "turn-completed");
      expect(firstChunk).toMatchObject({ messageId: "u-one", sinceSendMs: expect.any(Number) });
      expect(completed).toMatchObject({ messageId: "u-one" });
    });

    // Catches: a send with no saved cursor that doesn't look for where its turn starts,
    // and one that reads an earlier turn's reply as its own.
    it("reads only its own turn's reply when it has no cursor, after looking for where it starts", async () => {
      const { chatId, state } = serve(threePartAgent("srv-lookup").agent);
      await textDeltas(await clientFor(chatId).send(turn(chatId, "one")));
      const readsBefore = state.recordReads;

      const deltas = await textDeltas(await clientFor(chatId).send(turn(chatId, "two")));

      expect(deltas).toEqual(["a:two", "b:two", "c:two"]);
      expect(state.recordReads - readsBefore).toBeGreaterThan(0);
    });

    // Catches: the turn-start lookup skipped for a session this client's start did not
    // create. The skip is only safe when the create said it made the session (`isCached:
    // false`): a cached answer means an earlier turn may be on `.out`, and a send that
    // reads from its start would hand back that turn's reply.
    it("looks for its turn's start after a start that found the session already there", async () => {
      const { chatId, state } = serve(threePartAgent("srv-start-cached").agent, {
        sessionCreate: () => sessionResponse({ isCached: true }),
      });
      await textDeltas(await clientFor(chatId).send(turn(chatId, "one")));
      const client = clientFor(chatId);
      await client.start();
      const readsBefore = state.recordReads;

      const deltas = await textDeltas(await client.send(turn(chatId, "two")));

      expect(deltas).toEqual(["a:two", "b:two", "c:two"]);
      expect(state.recordReads - readsBefore).toBeGreaterThan(0);
    });

    // Catches: a start that doesn't say whether it found the session counted as having
    // created it. The server's create always says (the API client rejects an answer
    // without `isCached`), so this is the host-supplied starter's case, pinned on
    // `startSession` itself: only an explicit `false` skips the lookup.
    it.each([
      [false, true],
      [true, false],
      [undefined, false],
    ])("takes a start answering isCached %s as created here: %s", async (isCached, createdHere) => {
      const installed: boolean[] = [];

      await startSession(
        {
          emitEvent: () => {},
          ports: { starter: { start: async () => ({ publicAccessToken: "pat", isCached }) } },
        },
        "chat-created",
        (_record, created) => {
          installed.push(created);
          return {} as ChatSessionState;
        }
      );

      expect(installed).toEqual([createdHere]);
    });

    // Catches: the turn start the lookup found not becoming the session's cursor and the
    // turn's resume point, which a reload mid-turn would otherwise resume from the window start.
    it("takes the cursor the lookup finds as the session's and the turn's resume point", async () => {
      scriptedServer({
        firstSeq: 2,
        records: [retainedDelta(1, "earlier"), retainedBoundary(2, 1)],
      }).serveGlobally();
      const client = clientFor("chat-found");

      const stream = await client.send(turn("chat-found", "two"));

      expect(client.state.lastEventId).toBe("2");
      expect(client.getSnapshot().persisted.lastEventId).toBe("2");
      await stream.cancel();
    });

    // Catches: the lookup reading a boundary with no `.in` cursor that ends the window as the
    // send's own turn (the transport's rule), so an agent that writes no cursor at all hands
    // back the previous turn's reply. `AgentChat` reads it as an earlier turn's, and the
    // documented contract is that a send's stream carries exactly that send's reply.
    it("reads only its own turn from an agent that writes no cursor at all", async () => {
      const server = scriptedServer({
        firstSeq: 1,
        records: [
          retainedDelta(1, "one"),
          retainedBoundary(2),
          retainedDelta(3, "prev"),
          retainedBoundary(4),
        ],
      });
      server.serveGlobally();
      const client = clientFor("chat-no-cursor");
      const connection = server.nextConnection();

      const stream = await client.send(turn("chat-no-cursor", "three"));
      const opened = await connection;
      // The agent answers after the send's lookup has run.
      opened.push(
        [
          deltaRecord(1, "one"),
          cursorlessBoundary(2),
          deltaRecord(3, "prev"),
          cursorlessBoundary(4),
          deltaRecord(5, "answer"),
          cursorlessBoundary(6),
        ].filter((record) => record.seq_num > Number(opened.headers.get("Last-Event-ID") ?? 0))
      );

      expect(await textDeltas(stream)).toEqual(["answer"]);
      expect(server.requests.some((r) => r.url.includes("/out/records"))).toBe(true);
    });

    // Catches: a send made while this client's earlier send is unread streaming that send's
    // reply. With nothing on `.out` yet, the lookup finds no cursor, and an agent that marks no
    // turn leaves the earlier reply unclaimed ahead of this one. `AgentChat` holds such a send,
    // and its documented contract keeps an earlier send's reply out of this one's stream.
    it("holds the earlier send's unmarked reply on a send made while that send is unread", async () => {
      const server = scriptedServer({ firstSeq: 1 });
      server.serveGlobally();
      const client = clientFor("chat-earlier-unread");
      const firstConnection = server.nextConnection();
      const secondConnection = server.nextConnection();

      const first = await client.send(turn("chat-earlier-unread", "one"));
      await firstConnection;
      const second = await client.send(turn("chat-earlier-unread", "two"));
      const opened = await secondConnection;
      await first.cancel();
      opened.push(
        [deltaRecord(1, "one"), boundary(2, 1), deltaRecord(3, "two"), boundary(4, 2)].filter(
          (record) => record.seq_num > Number(opened.headers.get("Last-Event-ID") ?? 0)
        )
      );

      expect(await textDeltas(second)).toEqual(["two"]);
    });

    // Catches: a send through the app's `fetch` override skipping the turn-start lookup and
    // reading `.out` from its oldest retained record. The boot turn answered the start payload,
    // so its boundary carries no `.in` cursor. Once the agent's per-turn trim has removed that
    // turn's `turn-start` marker, the boundary closed the send with an empty reply; from an
    // agent that writes no markers, the send returned the boot turn's answer untrimmed, and an
    // empty reply trimmed.
    // The lookup runs through the override, as the transport's does, with the captured key.
    describe("on a session whose first turn answered the start payload", () => {
      const isTurnBoundary = (record: { headers: ReadonlyArray<readonly [string, string]> }) =>
        record.headers.some(
          ([name, value]) => name === "trigger-control" && value === "turn-complete"
        );

      /** Resolves once the agent has written `count` turn boundaries to `.out`. */
      const boundariesWritten = (harness: ReturnType<typeof mockChatAgent>, count: number) =>
        new Promise<void>((resolve) => {
          const reached = () => harness.outRecords.filter(isTurnBoundary).length >= count;
          if (reached()) return resolve();
          const off = harness.onOutRecord(() => {
            if (!reached()) return;
            off();
            resolve();
          });
        });

      let bootedAgents = 0;
      /** Answers a message `x` as `answer:x`, and the start payload, which has none, as `answer:boot`. */
      const answeringAgent = () => {
        const model = new MockLanguageModelV3({
          doStream: async ({ prompt }) => ({
            stream: simulateReadableStream<LanguageModelV3StreamPart>({
              chunks: [
                { type: "text-start", id: "t1" },
                { type: "text-delta", id: "t1", delta: `answer:${lastUserText(prompt)}` },
                { type: "text-end", id: "t1" },
                { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: USAGE },
              ],
            }),
          }),
        });
        return chat.agent({
          id: `srv-boot-turn.${bootedAgents++}`,
          run: async ({ messages, signal }) =>
            messages.length > 0
              ? streamText({ model, messages, abortSignal: signal })
              : streamText({ model, prompt: "boot", abortSignal: signal }),
        });
      };

      it.each([
        ["with turn markers, trimmed, through a fetch override", true, true, true],
        ["with turn markers, untrimmed, through a fetch override", true, false, true],
        ["with no turn markers, trimmed, through a fetch override", false, true, true],
        ["with no turn markers, untrimmed, through a fetch override", false, false, true],
        ["with turn markers, trimmed, through the global fetch", true, true, false],
        ["with turn markers, untrimmed, through the global fetch", true, false, false],
        ["with no turn markers, trimmed, through the global fetch", false, true, false],
        ["with no turn markers, untrimmed, through the global fetch", false, false, false],
      ])(
        "returns the reply to its own message, from an agent %s",
        async (_row, markers, trimmed, throughOverride) => {
          restore();
          const harness = mockChatAgent(answeringAgent(), {
            chatId: `chat-srv-boot-turn-${bootedAgents}`,
            mode: "submit-message",
            omitTurnMarkers: !markers,
          });
          harnesses.push(harness);
          await boundariesWritten(harness, 1);
          await harness.deliverInput(
            {
              kind: "message",
              payload: {
                message: userMessage("one"),
                chatId: harness.chatId,
                trigger: "submit-message",
              },
            },
            1
          );
          await boundariesWritten(harness, 2);
          // Once a turn completes, the agent trims `.out` to the previous turn's boundary
          // (`writeTurnCompleteChunk`): after "one", to the first turn's, so its marker is gone.
          const firstBoundary = harness.outRecords.find(isTurnBoundary)!.seqNum;
          const served = loopback(harness, {
            firstSeq: 2,
            // The agent's run made the session: this client's start finds it.
            sessionCreate: () => sessionResponse({ isCached: true }),
            retainedFrom: () => (trimmed ? firstBoundary : 0),
          });
          restore = served.restore;
          const overridden: Array<{ url: string; authorization: string | null }> = [];
          const client = clientFor(
            harness.chatId,
            throughOverride
              ? {
                  fetch: (url, init) => {
                    overridden.push({
                      url,
                      authorization: new Headers(init?.headers).get("Authorization"),
                    });
                    return fetch(url, init);
                  },
                }
              : {}
          );

          const deltas = await textDeltas(await client.send(turn(harness.chatId, "two")));

          expect(deltas).toEqual(["answer:two"]);
          if (!throughOverride) return;
          const lookups = overridden.filter((o) => o.url.includes("/out/records"));
          expect(lookups.length).toBeGreaterThan(0);
          expect(new Set(lookups.map((o) => o.authorization))).toEqual(new Set(["Bearer tr_a"]));
          // Every `.out` request the server saw came through the override, none from the global `fetch`.
          const outRequests = (requests: Array<{ url: string }>) =>
            requests.map((r) => r.url).filter((url) => new URL(url).pathname.includes("/out"));
          expect(outRequests(served.state.requests)).toEqual(outRequests(overridden));
        }
      );
    });

    // Catches: a client restored at a saved cursor taking the unmarked records after it as
    // its own reply, when a replacement run answered another message there first. A saved
    // cursor says where a reader stopped, not whose turn comes next: as `AgentChat` does,
    // the send holds unclaimed chunks until a boundary says whose they are, unless the
    // client read its own last boundary at that cursor, closing the message before this one.
    it("holds an earlier message's unmarked reply when restored at a cursor it read no boundary at", async () => {
      const server = scriptedServer({ firstSeq: 3 });
      const client = clientFor("chat-restored-idle", {
        fetch: server.fetch,
        session: { publicAccessToken: "", lastEventId: "10", isStreaming: false },
      });
      const connection = server.nextConnection();
      const stream = await client.send(turn("chat-restored-idle", "three"));
      (await connection).push([
        deltaRecord(11, "older"),
        boundary(12, 2),
        deltaRecord(13, "mine"),
        boundary(14, 3),
      ]);

      expect(await textDeltas(stream)).toEqual(["mine"]);
    });

    // Catches: a held reply dropped when the run is gone mid-turn and the reconnect budget
    // runs out, so the caller gets the error with none of what the agent wrote. `AgentChat`
    // documents "you receive the part that was written, then the error", for a caller reading
    // as the chunks come and for one that reads only once the stream has failed.
    it.each([
      ["while it reads", false],
      ["when it reads only after the stream failed", true],
    ])(
      "delivers what it held, then the error, when the reconnect budget runs out %s",
      async (_when, readsLate) => {
        // Fake timers for the reconnect backoff only.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        onTestFinished(() => {
          vi.useRealTimers();
        });
        // The run writes part of its reply, then is gone: every later connection ends empty.
        const server = scriptedServer({
          firstSeq: 3,
          script: (index) => (index === 0 ? [deltaRecord(11, "part one")] : []),
        });
        let failed!: () => void;
        const streamFailed = new Promise<void>((resolve) => (failed = resolve));
        const client = clientFor("chat-budget-held", {
          fetch: server.fetch,
          session: { publicAccessToken: "", lastEventId: "10", isStreaming: false },
          onEvent: (event) => {
            if (event.type === "stream-error") failed();
          },
        });
        const reader = (await client.send(turn("chat-budget-held", "three"))).getReader();
        const readToEnd = async () => {
          const deltas: string[] = [];
          try {
            for (let r = await reader.read(); !r.done; r = await reader.read()) {
              if (r.value.type === "text-delta") deltas.push(r.value.delta);
            }
            return { deltas, error: undefined };
          } catch (error) {
            return { deltas, error: (error as Error).message };
          }
        };

        const reading = readsLate ? undefined : readToEnd();
        await vi.runAllTimersAsync();
        await streamFailed;
        const result = await (reading ?? readToEnd());

        expect(result).toEqual({
          deltas: ["part one"],
          error: expect.stringMatching(/reconnect budget exhausted/),
        });
        expect(client.state.lastEventId).toBe("11");
      }
    );

    // Catches: the budget's error raised on a stream whose caller aborted while the held
    // chunks were still unread. Nothing waits for that error: as `AgentChat` does, the
    // stream gives what it held and ends quietly.
    it("ends quietly, without the error, when the caller aborts while held chunks are unread", async () => {
      // Fake timers for the reconnect backoff only.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const server = scriptedServer({
        firstSeq: 3,
        script: (index) =>
          index === 0 ? [deltaRecord(11, "part one"), deltaRecord(12, " part two")] : [],
      });
      let failed!: () => void;
      const streamFailed = new Promise<void>((resolve) => (failed = resolve));
      const caller = new AbortController();
      const client = clientFor("chat-budget-abort", {
        fetch: server.fetch,
        session: { publicAccessToken: "", lastEventId: "10", isStreaming: false },
        onEvent: (event) => {
          if (event.type === "stream-error") failed();
        },
      });
      const reader = (
        await client.send(turn("chat-budget-abort", "three", caller.signal))
      ).getReader();

      // Nobody reads: the run's budget runs out with the held chunks queued.
      await vi.runAllTimersAsync();
      await streamFailed;
      const appends = () => server.requests.filter((r) => r.endpoint === "in").length;
      const appendsBeforeAbort = appends();
      caller.abort();
      const deltas: string[] = [];
      let error: string | undefined;
      try {
        for (let r = await reader.read(); !r.done; r = await reader.read()) {
          if (r.value.type === "text-delta") deltas.push(r.value.delta);
        }
      } catch (err) {
        error = (err as Error).message;
      }
      await vi.runAllTimersAsync();

      expect({ deltas, error }).toEqual({ deltas: ["part one", " part two"], error: undefined });
      // The turn is over: the abort has no turn to stop, so no stop reaches `.in`.
      expect(appends()).toBe(appendsBeforeAbort);
    });

    // characterization: streams live before the hold above too. Pins that the hold asks for
    // a missing boundary proof, not merely a saved cursor: a client whose own boundary
    // closed the message before this send reads the next reply as it is written.
    it("streams the next reply live once it read its own boundary at the cursor", async () => {
      const server = scriptedServer({ firstSeq: 3 });
      const client = clientFor("chat-proven", {
        fetch: server.fetch,
        session: { publicAccessToken: "", lastEventId: "10", isStreaming: false },
      });
      const firstConnection = server.nextConnection();
      const first = await client.send(turn("chat-proven", "three"));
      (await firstConnection).push([deltaRecord(11, "one"), boundary(12, 3)]);
      expect(await textDeltas(first)).toEqual(["one"]);

      const secondConnection = server.nextConnection();
      const reader = (await client.send(turn("chat-proven", "four"))).getReader();
      const second = await secondConnection;
      second.push([deltaRecord(13, "two")]);

      expect(await nextDelta(reader)).toBe("two");
      second.push([boundary(14, 4)]);
      expect(await remainingDeltas(reader)).toEqual([]);
    });

    // Catches: a boundary whose `.in` cursor is not all digits ("3abc") taken as proof of
    // where the agent stood, read as 3, when the stream settles no turn on such a cursor.
    it("holds the next reply when the boundary it read carries a cursor that is not all digits", async () => {
      const server = scriptedServer({ firstSeq: 3 });
      const client = clientFor("chat-unreadable-proof", {
        fetch: server.fetch,
        session: { publicAccessToken: "", lastEventId: "10", isStreaming: false },
      });
      const firstConnection = server.nextConnection();
      const first = await client.send(turn("chat-unreadable-proof", "three"));
      (await firstConnection).push([
        deltaRecord(11, "one"),
        {
          ...boundary(12, 3),
          headers: [
            ["trigger-control", "turn-complete"],
            [SESSION_IN_EVENT_ID_HEADER, "3abc"],
          ],
        },
      ]);
      expect(await textDeltas(first)).toEqual(["one"]);

      const secondConnection = server.nextConnection();
      const second = await client.send(turn("chat-unreadable-proof", "four"));
      (await secondConnection).push([
        deltaRecord(13, "older"),
        boundary(14, 3),
        deltaRecord(15, "mine"),
        boundary(16, 4),
      ]);

      expect(await textDeltas(second)).toEqual(["mine"]);
    });

    // Catches: the lookup's "unsupported" answer not warned, or warned per send.
    it("warns once that the server serves no records, and still reads its reply", async () => {
      const { chatId } = serve(threePartAgent("srv-warn").agent, {
        recordsStatus: 404,
        // A session another client made: this client's send looks for where its turn starts.
        sessionCreate: () => sessionResponse({ isCached: true }),
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      expect(await textDeltas(await clientFor(chatId).send(turn(chatId, "one")))).toEqual([
        "a:one",
        "b:one",
        "c:one",
      ]);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain("ChatSessionClient");
    });

    // Catches: a client built from a saved session sending on the deployment pin its session
    // was created with, for the whole conversation, or a create on every send. `AgentChat`
    // refreshes the pin with one `sessions.start` on its first send, restored or not.
    it("starts a session it was built from once, on its first send, and not on the next", async () => {
      const { chatId, state } = serve(threePartAgent("srv-restored").agent);
      const first = clientFor(chatId);
      await textDeltas(await first.send(turn(chatId, "one")));
      const saved = first.getSnapshot().persisted;
      state.requests.splice(0);

      const restored = clientFor(chatId, { session: saved });
      const two = await textDeltas(await restored.send(turn(chatId, "two")));
      const three = await textDeltas(await restored.send(turn(chatId, "three")));

      expect(two).toEqual(["a:two", "b:two", "c:two"]);
      expect(three).toEqual(["a:three", "b:three", "c:three"]);
      expect(state.requests.map((r) => requestLine(chatId, r))).toEqual([
        "POST /api/v1/sessions",
        "POST /realtime/v1/sessions/:chat/in/append",
        "GET /realtime/v1/sessions/:chat/out",
        "POST /realtime/v1/sessions/:chat/in/append",
        "GET /realtime/v1/sessions/:chat/out",
      ]);
    });

    // Catches: a failed start kept as the answer to every later send, so the client could
    // never send again, or a send that appends with no session behind it.
    it("fails a send whose start fails, appending nothing, and starts again on the next", async () => {
      const { chatId, state } = serve(threePartAgent("srv-send-start-retry").agent, {
        // A 400 is not retried by the API client, so the first create fails outright.
        sessionCreate: (attempt) =>
          attempt === 1 ? Response.json({ error: "bad" }, { status: 400 }) : undefined,
      });
      const client = clientFor(chatId);

      await expect(client.send(turn(chatId, "one"))).rejects.toMatchObject({ status: 400 });
      const two = await textDeltas(await client.send(turn(chatId, "two")));

      expect(two).toEqual(["a:two", "b:two", "c:two"]);
      expect(state.requests.map((r) => requestLine(chatId, r))).toEqual([
        "POST /api/v1/sessions",
        "POST /api/v1/sessions",
        "POST /realtime/v1/sessions/:chat/in/append",
        "GET /realtime/v1/sessions/:chat/out",
      ]);
    });

    // Catches: the configured `clientData` left out of a turn's record, so an agent whose
    // client-data schema requires it rejects the turn, or laid over the turn's own metadata.
    // The transport and `AgentChat` send `{ ...clientData, ...metadata }` with every turn.
    it.each([
      ["no metadata of its own", { userId: "u123" }, undefined, { userId: "u123" }],
      [
        "metadata that overrides a configured key",
        { userId: "u123", plan: "free" },
        { plan: "pro" },
        { userId: "u123", plan: "pro" },
      ],
      ["no clientData configured and no metadata", undefined, undefined, undefined],
    ])(
      "sends the configured clientData with a turn that carries %s",
      async (_case, clientData, metadata, expected) => {
        const { chatId, state } = serve(threePartAgent("srv-client-data").agent);
        const client = clientFor(chatId, { clientData });
        const request = turn(chatId, "one");
        const content = request.content();

        await textDeltas(
          await client.send({
            ...request,
            content: () => ({ ...content, wirePayload: { ...content.wirePayload, metadata } }),
          })
        );

        expect(state.appends[0]!.payload.metadata).toEqual(expected);
      }
    );

    // Catches: a caller's signal reused across sends keeping one abort listener (and the
    // turn's controller it closes over) per completed send until it aborts, which
    // `AgentChat` detaches when each stream ends; or the per-send link that frees it no
    // longer carrying the caller's abort to the send that is live.
    it("frees its listener on a caller's signal reused across completed sends, and an abort on it still stops the live send", async () => {
      const { agent, gate } = threePartAgent("srv-reused-signal");
      const { chatId, state } = serve(agent);
      const client = clientFor(chatId);
      const controller = new AbortController();

      for (const text of ["one", "two", "three"]) {
        await textDeltas(await client.send(turn(chatId, text, controller.signal)));
      }
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);

      gate("four");
      const reader = (await client.send(turn(chatId, "four", controller.signal))).getReader();
      expect(await nextDelta(reader)).toBe("a:four");
      controller.abort();
      await remainingDeltas(reader).catch(() => []);

      await vi.waitFor(() =>
        expect(appendKinds(state.appends)).toEqual([
          "submit-message",
          "submit-message",
          "submit-message",
          "submit-message",
          "stop",
        ])
      );
    });

    // Catches: the per-send link left on the caller's signal by a send that ends any other
    // way than its stream reaching its end: a cancel, a stream error, or a refused append.
    it.each([
      [
        "its caller cancels the stream",
        (_url: string) => undefined,
        async (sending: Promise<ReadableStream<UIMessageChunk>>) => (await sending).cancel(),
      ],
      [
        "its stream fails",
        (url: string) =>
          url.includes("/out") && !url.includes("/records")
            ? new Response("refused", { status: 403 })
            : undefined,
        async (sending: Promise<ReadableStream<UIMessageChunk>>) =>
          expect((await sending).getReader().read()).rejects.toMatchObject({ status: 403 }),
      ],
      [
        "its append is refused",
        (url: string) =>
          url.includes("/in/append") ? new Response("refused", { status: 403 }) : undefined,
        (sending: Promise<ReadableStream<UIMessageChunk>>) =>
          expect(sending).rejects.toMatchObject({ status: 403 }),
      ],
    ])("frees its listener on the caller's signal when %s", async (_case, refuse, settle) => {
      const server = scriptedServer();
      const client = clientFor("chat-listener-exit", {
        fetch: (url, init, ctx) => {
          const refused = refuse(url);
          return refused ? Promise.resolve(refused) : server.fetch(url, init, ctx);
        },
      });
      const controller = new AbortController();

      await settle(client.send(turn("chat-listener-exit", "one", controller.signal)));

      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    });

    describe("a close that lands while the send's append is in flight", () => {
      // Catches: the send going on to open `.out` and mark the session streaming once its
      // append returns. A close ends the streams open when it lands, and this send has none
      // yet.
      it("ends the send with a closed stream, opening nothing and leaving the session not streaming", async () => {
        let releaseAppend!: () => void;
        const appendHeld = new Promise<void>((resolve) => {
          releaseAppend = resolve;
        });
        let appendReached!: () => void;
        const reached = new Promise<void>((resolve) => {
          appendReached = resolve;
        });
        const server = scriptedServer({
          onAppend: async (body) => {
            if (body.payload?.trigger === "close") return undefined;
            appendReached();
            await appendHeld;
            return undefined;
          },
        });
        const client = clientFor("chat-close-inflight", { fetch: server.fetch });
        await client.start();

        const sending = client.send(turn("chat-close-inflight", "one"));
        await reached;
        expect(await client.close()).toBe(true);
        releaseAppend();
        const stream = await sending;

        await afterQueuedWork();
        expect(server.connections).toHaveLength(0);
        expect(client.state.isStreaming).toBeFalsy();
        expect(client.getSnapshot().persisted.isStreaming).toBeFalsy();
        expect(await textDeltas(stream)).toEqual([]);
      });

      // Catches: a send-end hook that throws as the send hands back its closed stream being
      // called a second time by the send's own failure path. The base `send` takes the
      // caller's hook as given (the server client's override puts its own link there).
      it("calls a send-end hook that throws on the closed-stream return once, and fails the send with its error", async () => {
        let releaseAppend!: () => void;
        const appendHeld = new Promise<void>((resolve) => {
          releaseAppend = resolve;
        });
        let appendReached!: () => void;
        const reached = new Promise<void>((resolve) => {
          appendReached = resolve;
        });
        const server = scriptedServer({
          onAppend: async (body) => {
            if (body.payload?.trigger === "close") return undefined;
            appendReached();
            await appendHeld;
            return undefined;
          },
        });
        const client = clientFor("chat-close-hook-throws", { fetch: server.fetch });
        await client.start();
        let hookCalls = 0;
        const hookError = new Error("send-end hook failed");

        const sending = ChatSessionClient.prototype.send.call(client, {
          ...turn("chat-close-hook-throws", "one"),
          onSendEnd: () => {
            hookCalls++;
            throw hookError;
          },
        });
        await reached;
        expect(await client.close()).toBe(true);
        releaseAppend();

        await expect(sending).rejects.toBe(hookError);
        expect(hookCalls).toBe(1);
      });

      // Catches: the same, when the close is made by the app's own `message-sent` handler:
      // the send's stream ends once the close lands, and leaves the session not streaming.
      it("ends the send's stream when the message-sent handler closes the session", async () => {
        const server = scriptedServer();
        let closing: Promise<boolean> | undefined;
        const client: ReturnType<typeof clientFor> = clientFor("chat-close-handler", {
          fetch: server.fetch,
          onEvent: (event) => {
            if (event.type === "message-sent") closing ??= client.close();
          },
        });
        await client.start();

        const stream = await client.send(turn("chat-close-handler", "one"));

        expect(await closing).toBe(true);
        expect(await textDeltas(stream)).toEqual([]);
        expect(server.connections.every((connection) => connection.signal?.aborted)).toBe(true);
        expect(client.state.isStreaming).toBeFalsy();
      });

      // Catches: a close the client only learned of (another send refused as closed while
      // this send's append was in flight) ending this send with an empty stream. The agent
      // already holds this send's record and answers it, as it does for a turn running when
      // the server decides the close, so the reply must be read.
      it("still reads the reply of a send whose append landed, when a refused append closed the session meanwhile", async () => {
        let releaseAppend!: () => void;
        const appendHeld = new Promise<void>((resolve) => {
          releaseAppend = resolve;
        });
        let appendReached!: () => void;
        const reached = new Promise<void>((resolve) => {
          appendReached = resolve;
        });
        const { chatId, state } = serve(threePartAgent("srv-learned-close").agent, {
          holdAppendResponse: (id) => {
            if (id !== "u-one") return undefined;
            appendReached();
            return appendHeld;
          },
          refuseAppend: (id) =>
            id === "u-two"
              ? Response.json({ code: "session_closed", closedReason: "x" }, { status: 409 })
              : undefined,
        });
        const client = clientFor(chatId);

        const sending = client.send(turn(chatId, "one"));
        await reached;
        await expect(client.send(turn(chatId, "two"))).rejects.toMatchObject({
          code: "session_closed",
        });
        expect(client.state.closed).toBe(true);
        releaseAppend();
        const stream = await sending;

        expect(await textDeltas(stream)).toEqual(["a:one", "b:one", "c:one"]);
        expect(state.appends.map((a) => a.payload.message?.id)).toEqual(["u-one"]);
      });
    });

    describe("requests, against what AgentChat makes", () => {
      /**
       * The operations the loopback saw, in order. Pages of the turn-start lookup are one
       * operation: how many it takes depends on how much the agent has written when it
       * runs, which is the same code for both clients and not a request of either's own.
       */
      const operations = (served: {
        chatId: string;
        state: { requests: Array<{ method: string; url: string }> };
      }) =>
        served.state.requests
          .map((r) => requestLine(served.chatId, r))
          .filter((line, i, lines) => !line.endsWith("/out/records") || lines[i - 1] !== line);

      // Catches: a send that makes a request AgentChat's `sendMessage` doesn't, or leaves
      // one out: the session create the first send makes (neither client is started first),
      // then the appends and subscriptions, with no turn-start lookup on a session the
      // client's own start created (nothing is on `.out` yet) or on a send that has a cursor.
      it("makes the requests AgentChat's sendMessage makes, for a first send and a second", async () => {
        const first = serve(threePartAgent("srv-parity-chat").agent);
        __setSessionStartImplForTests(undefined);
        await apiClientManager.runWithConfig(
          { accessToken: "tr_agent_chat", baseURL: "https://agent-chat.test" },
          async () => {
            const agentChat = new AgentChat({ agent: "test-agent", id: first.chatId });
            await (await agentChat.sendMessage("one")).text();
            await (await agentChat.sendMessage("two")).text();
          }
        );
        const agentChat = operations(first);

        const second = serve(threePartAgent("srv-parity-client").agent);
        const client = clientFor(second.chatId);
        await textDeltas(await client.send(turn(second.chatId, "one")));
        await textDeltas(await client.send(turn(second.chatId, "two")));

        expect(agentChat).toEqual([
          "POST /api/v1/sessions",
          "POST /realtime/v1/sessions/:chat/in/append",
          "GET /realtime/v1/sessions/:chat/out",
          "POST /realtime/v1/sessions/:chat/in/append",
          "GET /realtime/v1/sessions/:chat/out",
        ]);
        expect(operations(second)).toEqual(agentChat);
        expect(second.state.recordReads).toBe(0);
      });

      // Catches: the skip reaching a second send made before the first reply was read: that
      // send has no cursor either, and the first turn's unmarked reply may still be ahead of
      // its own, so it must look for where its turn starts.
      it("still looks for the turn's start on a second send made before any reply was read", async () => {
        const served = serve(threePartAgent("srv-parity-early").agent);
        const client = clientFor(served.chatId);
        await client.start();
        const first = await client.send(turn(served.chatId, "one"));
        expect(served.state.recordReads).toBe(0);

        const second = await client.send(turn(served.chatId, "two"));

        expect(served.state.recordReads).toBeGreaterThan(0);
        // The second send ended the first's stream, so only its own reply is read.
        await first.cancel();
        expect(await textDeltas(second)).toEqual(["a:two", "b:two", "c:two"]);
      });
    });
  });

  describe("a newer send", () => {
    // Catches: a newer send leaving the earlier send's stream open, which would have it
    // go on reading (and writing) the session beside the newer one, as the transport's
    // one stream per chat never does. Parallel streams are a separate change.
    it("ends the earlier send's stream, as the transport does, and the newer reads its own reply", async () => {
      const { agent, gate } = threePartAgent("srv-supersede");
      const openOne = gate("one");
      const openTwo = gate("two");
      const { chatId } = serve(agent);
      const client = clientFor(chatId);
      await client.start();

      const first = (await client.send(turn(chatId, "one"))).getReader();
      expect(await nextDelta(first)).toBe("a:one");
      const second = await client.send(turn(chatId, "two"));
      openOne();
      openTwo();

      expect((await first.read()).done).toBe(true);
      expect(await textDeltas(second)).toEqual(["a:two", "b:two", "c:two"]);
    });

    // Catches: a stop or a close leaving the open stream reading, which would hold its
    // connection open and write the session after the client was told to end.
    it.each([
      ["stop", (client: ReturnType<typeof clientFor>) => client.stop()],
      ["close", (client: ReturnType<typeof clientFor>) => client.close()],
    ])("aborts the open stream on %s", async (_name, end) => {
      const server = scriptedServer();
      const client = clientFor("chat-end", { fetch: server.fetch });
      const connection = server.nextConnection();
      const stream = await client.send(turn("chat-end", "one"));
      const one = await connection;
      one.push([deltaRecord(1, "a")]);
      expect(one.signal?.aborted).toBe(false);

      await end(client);

      expect(one.signal?.aborted).toBe(true);
      await textDeltas(stream);
    });

    // Catches: a stream's own end leaving it in the slot, to be aborted again after it
    // is gone, or to be treated as live by a later send.
    it("leaves no open connection once every turn has ended", async () => {
      const { agent } = threePartAgent("srv-ended");
      const { chatId, state } = serve(agent);
      const client = clientFor(chatId);

      await textDeltas(await client.send(turn(chatId, "one")));
      await textDeltas(await client.send(turn(chatId, "two")));

      expect(state.openOuts).toBe(0);
    });
  });

  describe("close", () => {
    // Catches: a close that writes nothing, so the agent stays in its loop until its idle
    // timeout, or that answers before its record landed. `AgentChat.close` appends the
    // `close` trigger, and the agent's run leaves its loop on it. The session stays open.
    it("appends the close record, ends the agent's run and resolves true", async () => {
      const { chatId, state, harness } = serve(threePartAgent("srv-close").agent);
      const client = clientFor(chatId);
      await textDeltas(await client.send(turn(chatId, "one")));

      expect(await client.close()).toBe(true);

      await harness.waitForExit();
      expect(state.appends.map((a) => a.payload.trigger)).toEqual(["submit-message", "close"]);
      expect(client.getSnapshot().persisted.closed).toBeUndefined();
    });

    // Catches: a session restored with `hydrate` left unclosable, where the same saved
    // session given to the constructor closes: both restore an existing run.
    it("closes the session a client built with none was hydrated with", async () => {
      const { chatId, state, harness } = serve(threePartAgent("srv-close-hydrated").agent);
      const first = clientFor(chatId);
      await textDeltas(await first.send(turn(chatId, "one")));
      const saved = first.getSnapshot().persisted;

      const fresh = clientFor(chatId);
      fresh.hydrate(saved);

      expect(await fresh.close()).toBe(true);
      await harness.waitForExit();
      expect(appendKinds(state.appends)).toEqual(["submit-message", "close"]);
    });

    // Catches: a close before the client has a session reaching the network, or leaving the
    // client closed. `AgentChat.close` answers false until it has started.
    it("resolves false before any start, sends nothing, and leaves the first send to start", async () => {
      const { chatId, state } = serve(threePartAgent("srv-close-unstarted").agent);
      const client = clientFor(chatId);

      expect(await client.close()).toBe(false);
      expect(state.requests).toEqual([]);

      expect(await textDeltas(await client.send(turn(chatId, "one")))).toEqual([
        "a:one",
        "b:one",
        "c:one",
      ]);
    });

    // Catches: a close whose append failed counted as done: the open stream ended, the
    // subscribers told of a change, or the next send starting the session again.
    it("resolves false and changes nothing when its append fails", async () => {
      const { agent, gate } = threePartAgent("srv-close-refused");
      const openOne = gate("one");
      const { chatId, state } = serve(agent, {
        // Only the close record carries no message id.
        refuseAppend: (messageId) =>
          messageId === undefined ? Response.json({ error: "bad" }, { status: 400 }) : undefined,
      });
      const client = clientFor(chatId);
      const reader = (await client.send(turn(chatId, "one"))).getReader();
      expect(await nextDelta(reader)).toBe("a:one");
      let changes = 0;
      client.subscribe(() => changes++);

      expect(await client.close()).toBe(false);

      expect(changes).toBe(0);
      openOne();
      expect(await remainingDeltas(reader)).toEqual(["b:one", "c:one"]);
      await textDeltas(await client.send(turn(chatId, "two")));
      expect(
        state.requests.filter((r) => requestLine(chatId, r) === "POST /api/v1/sessions")
      ).toHaveLength(1);
      expect(state.appends.map((a) => a.payload.trigger)).toEqual([
        "submit-message",
        "submit-message",
      ]);
    });

    // Catches: a client that stays closed after its own close (a send refused, or sent with
    // no start), or a send after a close that reads the ended run's tail as its reply.
    // `AgentChat` starts the session again on its next send, and a new run answers it.
    it("lets a later send start the session again and read the new run's reply", async () => {
      const { agent } = threePartAgent("srv-close-send");
      const { chatId, state, swapped } = serveChained(agent);
      const client = clientFor(chatId);
      const one = await textDeltas(await client.send(turn(chatId, "one")));

      expect(await client.close()).toBe(true);
      await swapped;
      const two = await textDeltas(await client.send(turn(chatId, "two")));

      expect(one).toEqual(["a:one", "b:one", "c:one"]);
      expect(two).toEqual(["a:two", "b:two", "c:two"]);
      expect(state.requests.map((r) => requestLine(chatId, r))).toEqual([
        "POST /api/v1/sessions",
        "POST /realtime/v1/sessions/:chat/in/append",
        "GET /realtime/v1/sessions/:chat/out",
        "POST /realtime/v1/sessions/:chat/in/append",
        "POST /api/v1/sessions",
        "POST /realtime/v1/sessions/:chat/in/append",
        "GET /realtime/v1/sessions/:chat/out",
      ]);
      expect(state.openOuts).toBe(0);
    });

    // Catches: a start that lands after a close not counting as started, so the turn its send
    // appends is answered by a new run that the next close leaves in its loop until its idle
    // timeout. `AgentChat`'s `ensureStarted` marks the chat started whenever a start succeeds.
    const lateStarts = [
      {
        name: "a send's",
        lateStart: async (client: ReturnType<typeof clientFor>, chatId: string) =>
          textDeltas(await client.send(turn(chatId, "two"))),
        answered: ["a:two", "b:two", "c:two"],
        appended: ["submit-message", "close", "submit-message", "close"],
      },
      {
        name: "a preload's",
        lateStart: async (client: ReturnType<typeof clientFor>) => {
          await client.start();
          return [];
        },
        answered: [],
        appended: ["submit-message", "close", "close"],
      },
    ];
    for (const { name, lateStart, answered, appended } of lateStarts) {
      it(`${name} start that lands after a close leaves the client closable: the next close appends its record and ends the new run`, async () => {
        const { agent } = threePartAgent("srv-close-late-start");
        let releaseCreate!: () => void;
        const createHeld = new Promise<void>((resolve) => (releaseCreate = resolve));
        const { chatId, state, swapped, secondRun } = serveChained(agent, {
          holdSessionCreate: (attempt) => (attempt === 2 ? createHeld : undefined),
        });
        const first = clientFor(chatId);
        await textDeltas(await first.send(turn(chatId, "one")));
        const restored = clientFor(chatId, { session: first.getSnapshot().persisted });

        const late = lateStart(restored, chatId);
        expect(await restored.close()).toBe(true);
        await swapped;
        releaseCreate();

        expect(await late).toEqual(answered);
        expect(await restored.close()).toBe(true);
        await secondRun().waitForExit();
        expect(state.appends.map((a) => a.payload.trigger)).toEqual(appended);
      });
    }
  });

  describe("a session that spans two runs", () => {
    // Catches: a send after the agent ended its run reading the ended run's boundary or reply as
    // its own, or opening more than the one subscription a send makes. The second send finds
    // the run gone: its append reaches the continuation run, which answers it on the same `.out`.
    it("starts a continuation run for the next send after the agent ends its run, and reads only its reply", async () => {
      const { agent } = threePartAgent("srv-endrun", { endRun: true });
      const { chatId, state, swapped } = serveChained(agent);
      const events: ChatTransportEvent[] = [];
      const client = clientFor(chatId, { onEvent: (event) => events.push(event) });
      await client.start();

      const one = await textDeltas(await client.send(turn(chatId, "one")));
      await swapped;
      const two = await textDeltas(await client.send(turn(chatId, "two")));

      expect(one).toEqual(["a:one", "b:one", "c:one"]);
      expect(two).toEqual(["a:two", "b:two", "c:two"]);
      expect(state.requests.map((r) => requestLine(chatId, r))).toEqual([
        "POST /api/v1/sessions",
        "POST /realtime/v1/sessions/:chat/in/append",
        "GET /realtime/v1/sessions/:chat/out",
        "POST /realtime/v1/sessions/:chat/in/append",
        "GET /realtime/v1/sessions/:chat/out",
      ]);
      expect(state.recordReads).toBe(0);
      expect(state.appends.map((a) => a.payload.message?.id)).toEqual(["u-one", "u-two"]);
      expect(events.filter((e) => e.type === "turn-completed")).toHaveLength(2);
      expect(events.map((e) => e.type)).not.toContain("stream-error");
      expect(state.openOuts).toBe(0);
      expect(client.state.isStreaming).toBe(false);
    });

    // Catches: the read loop treating the old run's `upgrade-required` as the end of the stream,
    // or as an error, so the caller never gets the answer the continuation run writes on the same
    // stream, or gets a part of it twice.
    it("reads the continuation run's answer to the same message on the same stream after an upgrade-required", async () => {
      const { agent } = threePartAgent("srv-upgrade", { upgradeOnFirstRun: true });
      const { chatId, state } = serveChained(agent);
      const events: ChatTransportEvent[] = [];
      const client = clientFor(chatId, { onEvent: (event) => events.push(event) });
      await client.start();

      const deltas = await textDeltas(await client.send(turn(chatId, "one")));

      expect(deltas).toEqual(["a:one", "b:one", "c:one"]);
      expect(state.requests.map((r) => requestLine(chatId, r))).toEqual([
        "POST /api/v1/sessions",
        "POST /realtime/v1/sessions/:chat/in/append",
        "GET /realtime/v1/sessions/:chat/out",
      ]);
      expect(state.appends).toHaveLength(1);
      expect(events.filter((e) => e.type === "turn-completed")).toHaveLength(1);
      expect(events.map((e) => e.type)).not.toContain("stream-error");
      expect(state.openOuts).toBe(0);
      expect(client.state.isStreaming).toBe(false);
    });

    // Catches: a steer sent after the agent ended its run staying listed for good. Nothing reads
    // `.out` when it is sent, and the continuation run answers it as a turn of its own, so only
    // the stream of the next send, which reads that turn's start on its way to its own reply,
    // can settle it.
    it("settles a steer sent after the agent ended its run on the stream of the next send", async () => {
      const { agent } = threePartAgent("srv-steer-endrun", { endRun: "first-run" });
      const { chatId, state, swapped } = serveChained(agent);
      const client = clientFor(chatId);
      await client.start();
      await textDeltas(await client.send(turn(chatId, "one")));
      await swapped;

      expect(await client.steer(steerMessage("two"))).toBe(true);
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-two"]);
      const three = await textDeltas(await client.send(turn(chatId, "three")));

      expect(three).toEqual(["a:three", "b:three", "c:three"]);
      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
      expect(state.appends.map((a) => a.payload.message?.id)).toEqual([
        "u-one",
        "steer-two",
        "u-three",
      ]);
      expect(state.openOuts).toBe(0);
    });
  });

  describe("a steer on a send that reads .out", () => {
    const release: Array<() => void> = [];
    afterEach(() => release.splice(0).forEach((open) => open()));

    const gatedAgent = (idPrefix: string) => {
      const gated = toolGatedAgent(idPrefix);
      release.push(gated.releaseAll);
      return gated;
    };

    const injected = (chunk: UIMessageChunk) => chunk.type === "data-pending-message-injected";
    const lines = (chatId: string, requests: Array<{ method: string; url: string }>) =>
      requests.map((r) => requestLine(chatId, r));

    // Catches: a steer the agent folded into the turn staying listed on a client that reads
    // `.out` (nothing clears it), or the client asking the server to find out (a records
    // read-back is for a head-start reply, whose route forwards no join).
    it("is listed once its append lands and gone once the agent's injection is read, with no request of its own", async () => {
      const { agent, nextToolCall } = gatedAgent("srv-steer-injected");
      const { chatId, state } = serve(agent);
      const client = clientFor(chatId);
      await client.start();
      const toolCall = nextToolCall();
      const reader = (await client.send(turn(chatId, "one"))).getReader();
      const openTool = await toolCall;

      expect(await client.steer(steerMessage("two"))).toBe(true);
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-two"]);
      openTool();
      await readUntil(reader, injected);

      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
      // The agent folded it into the running turn: one answer, to the steer.
      expect(await remainingDeltas(reader)).toEqual(["ANSWER(two)"]);
      expect(lines(chatId, state.requests)).toEqual([
        "POST /api/v1/sessions",
        "POST /realtime/v1/sessions/:chat/in/append",
        "GET /realtime/v1/sessions/:chat/out",
        "POST /realtime/v1/sessions/:chat/in/append",
      ]);
      expect(state.recordReads).toBe(0);
    });

    // Catches: a server client telling sessions apart by token, as the transport does. Every
    // state of a server client is the one server session (its chat id and credential are
    // fixed), but one built from a saved session holding a browser token keeps none after its
    // start, so a stream begun before the app restored that record would read its own steer's
    // marker as another session's and leave the steer listed for good.
    it("is gone once the agent's injection is read, after the app restores a saved session with a token mid-turn", async () => {
      const saved = { publicAccessToken: "pat_saved" };
      const { agent, nextToolCall } = gatedAgent("srv-steer-saved");
      const { chatId } = serve(agent);
      const client = clientFor(chatId, { session: saved });
      const toolCall = nextToolCall();
      const reader = (await client.send(turn(chatId, "one"))).getReader();
      const openTool = await toolCall;
      client.hydrate(saved);

      expect(await client.steer(steerMessage("two"))).toBe(true);
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-two"]);
      openTool();
      await readUntil(reader, injected);

      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
      expect(await remainingDeltas(reader)).toEqual(["ANSWER(two)"]);
    });

    // Catches: a steer left listed after the caller's close, which ends the stream that would
    // have settled it and the agent's loop, or a close telling the subscribers twice, so a
    // view shows a steer waiting on a turn that will not come.
    it("is dropped by the caller's close in the one change the close makes", async () => {
      const { agent, nextToolCall } = gatedAgent("srv-steer-close");
      const { chatId } = serve(agent);
      const client = clientFor(chatId);
      await client.start();
      const toolCall = nextToolCall();
      const reader = (await client.send(turn(chatId, "one"))).getReader();
      await toolCall;
      expect(await client.steer(steerMessage("two"))).toBe(true);
      const seen: Array<{ pending: readonly string[]; closed?: boolean; reason?: string }> = [];
      client.subscribe(() => {
        const { pendingSteerIds, persisted } = client.getSnapshot();
        seen.push({
          pending: pendingSteerIds,
          closed: persisted.closed,
          reason: persisted.closedReason,
        });
      });

      expect(await client.close()).toBe(true);
      // The stream the close ended, and whatever it does on the way out.
      await reader.read().catch(() => undefined);
      await afterQueuedWork();

      expect(seen).toEqual([{ pending: [], closed: undefined, reason: undefined }]);
    });

    // Catches: a steer of an earlier send left listed (or listing again) for a later one,
    // and a steer costing more than its one append or leaving a connection or a records read
    // behind. It checks the listed ids and the request counts, not the client's internals.
    // Each send takes one steer; every one is gone by the end of its own turn.
    it("lists no steer after each of many, at one append, no records read and no connection left each", async () => {
      const sends = 20;
      const { agent, nextToolCall } = gatedAgent("srv-steer-many");
      const { chatId, state } = serve(agent);
      const client = clientFor(chatId);
      await client.start();

      for (let n = 1; n <= sends; n++) {
        const toolCall = nextToolCall();
        const reader = (await client.send(turn(chatId, `m${n}`))).getReader();
        const openTool = await toolCall;
        expect(await client.steer(steerMessage(`s${n}`))).toBe(true);
        expect(client.getSnapshot().pendingSteerIds).toEqual([`steer-s${n}`]);
        openTool();
        await readUntil(reader, injected);
        expect(client.getSnapshot().pendingSteerIds).toEqual([]);
        expect(await remainingDeltas(reader)).toEqual([`ANSWER(s${n})`]);
      }

      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
      // A create, then per send its append, its `.out` and its steer's append: nothing else.
      expect(state.requests).toHaveLength(1 + sends * 3);
      expect(state.recordReads).toBe(0);
      expect(state.openOuts).toBe(0);
    });
  });

  describe("a stop written for an aborted send", () => {
    /** An append response the test holds (`hold` from `holdAppendResponse`) until `release`. */
    const heldAppend = () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let arrive!: () => void;
      const reached = new Promise<void>((resolve) => (arrive = resolve));
      return {
        reached,
        release,
        hold: () => {
          arrive();
          return held;
        },
      };
    };

    /** The reply's `first-chunk` and `turn-completed` events, each as `type:messageId`. */
    const replyAttribution = (events: ChatTransportEvent[]) =>
      events.flatMap((e) =>
        e.type === "first-chunk" || e.type === "turn-completed" ? [`${e.type}:${e.messageId}`] : []
      );

    // Catches: an abort that lands while the send's append is in flight leaving the agent
    // generating. The record is on `.in` by the time the stream listens, so the abort it
    // missed is acted on there, as `AgentChat` acts on any abort that came first.
    it("is written for a send its caller aborted before the append was acknowledged", async () => {
      const one = heldAppend();
      const { chatId, state } = serve(threePartAgent("srv-abort-append").agent, {
        holdAppendResponse: (id) => (id === "u-one" ? one.hold() : undefined),
      });
      const client = clientFor(chatId);
      const controller = new AbortController();

      const sending = client.send(turn(chatId, "one", controller.signal));
      await one.reached;
      controller.abort();
      one.release();
      await textDeltas(await sending).catch(() => []);

      await vi.waitFor(() =>
        expect(appendKinds(state.appends)).toEqual(["submit-message", "stop"])
      );
    });

    // characterization: an abort during the turn-start lookup wrote its stop before the fix
    // above too. Pinned beside it, since both now go through the same check.
    it("is written for a send its caller aborted during the turn-start lookup", async () => {
      const controller = new AbortController();
      const appended: string[] = [];
      const server = scriptedServer({
        onAppend: (body) => {
          appended.push(body.payload?.trigger ?? body.kind);
          return undefined;
        },
      });
      // The client has no override: its lookup reaches this wrapper through the global `fetch`.
      server.serveGlobally((url, init, ctx) => {
        if (url.includes("/out/records")) controller.abort();
        return server.fetch(url, init, ctx);
      });
      const client = clientFor("chat-abort-lookup");

      await textDeltas(
        await client.send(turn("chat-abort-lookup", "one", controller.signal))
      ).catch(() => []);

      await vi.waitFor(() => expect(appended).toEqual(["submit-message", "stop"]));
    });

    // Catches: a send aborted during its append writing its stop after a newer send took the
    // turn during its lookup. The agent's stop listener aborts whatever turn is running, so
    // that stop would end the newer send's reply; the superseded send owns nothing to stop.
    it("is not written for a send aborted during its append once a newer send superseded it during its lookup", async () => {
      const controller = new AbortController();
      const appended: string[] = [];
      let releaseAppend!: () => void;
      const appendHeld = new Promise<void>((resolve) => (releaseAppend = resolve));
      let appendReached!: () => void;
      const reachedAppend = new Promise<void>((resolve) => (appendReached = resolve));
      let releaseLookup!: () => void;
      const lookupHeld = new Promise<void>((resolve) => (releaseLookup = resolve));
      const lookups: Array<() => void> = [];
      const lookupReached = (n: number) => new Promise<void>((resolve) => (lookups[n] = resolve));
      const server = scriptedServer({
        onAppend: async (body) => {
          appended.push(body.payload?.trigger ?? body.kind);
          if (appended.length === 1) {
            appendReached();
            await appendHeld;
          }
          return undefined;
        },
      });
      let reads = 0;
      // The client has no override: its lookups reach this wrapper through the global `fetch`.
      server.serveGlobally(async (url, init, ctx) => {
        if (url.includes("/out/records")) {
          const read = reads++;
          lookups[read]?.();
          if (read === 0) await lookupHeld;
        }
        return server.fetch(url, init, ctx);
      });
      const client = clientFor("chat-superseded-stop");
      const firstLookup = lookupReached(0);
      const secondLookup = lookupReached(1);

      const first = client.send(turn("chat-superseded-stop", "one", controller.signal));
      await reachedAppend;
      controller.abort();
      releaseAppend();
      await firstLookup;
      const second = client.send(turn("chat-superseded-stop", "two"));
      await secondLookup;
      releaseLookup();

      expect(await textDeltas(await first)).toEqual([]);
      await afterQueuedWork();
      expect(appended).toEqual(["submit-message", "submit-message"]);
      await (await second).cancel();
    });

    // Catches: a send aborted during its append, acknowledged only after a newer send's
    // append was and that send's stream opened, taking the newer send's stream and writing
    // a stop. The agent's stop listener aborts whatever turn is running, so that stop would
    // cancel the newer send's reply. Also: the newer send's reply events carrying the aborted
    // send's message id, set when its append landed last.
    it("is not written for a send aborted during its append that a newer send overtook, whose stream reads its whole reply", async () => {
      const { agent, gate } = threePartAgent("srv-abort-overtaken");
      const openOne = gate("one");
      const openTwo = gate("two");
      const one = heldAppend();
      const { chatId, state } = serve(agent, {
        holdAppendResponse: (id) => (id === "u-one" ? one.hold() : undefined),
      });
      const events: ChatTransportEvent[] = [];
      const client = clientFor(chatId, { onEvent: (event) => events.push(event) });
      const controller = new AbortController();

      const sending = client.send(turn(chatId, "one", controller.signal));
      await one.reached;
      controller.abort();
      const second = await client.send(turn(chatId, "two"));
      one.release();
      const first = await sending;
      openOne();
      openTwo();

      expect(await textDeltas(first)).toEqual([]);
      expect(await textDeltas(second)).toEqual(["a:two", "b:two", "c:two"]);
      expect(replyAttribution(events)).toEqual(["first-chunk:u-two", "turn-completed:u-two"]);
      await afterQueuedWork();
      expect(appendKinds(state.appends)).toEqual(["submit-message", "submit-message"]);
    });

    // Catches: a send its caller aborts from its own `message-sent` handler, after a newer
    // send's stream opened, taking that stream and writing a stop that cuts the newer reply.
    // The abort lands after the append did, so a check made when the append landed missed it.
    it("is not written for a send aborted on its own message-sent once a newer send's stream opened", async () => {
      const { agent, gate } = threePartAgent("srv-abort-on-sent");
      const openOne = gate("one");
      const openTwo = gate("two");
      const one = heldAppend();
      const { chatId, state } = serve(agent, {
        holdAppendResponse: (id) => (id === "u-one" ? one.hold() : undefined),
      });
      const events: ChatTransportEvent[] = [];
      const controller = new AbortController();
      const client = clientFor(chatId, {
        onEvent: (event) => {
          events.push(event);
          if (event.type === "message-sent" && event.messageId === "u-one") controller.abort();
        },
      });

      const sending = client.send(turn(chatId, "one", controller.signal));
      await one.reached;
      const second = await client.send(turn(chatId, "two"));
      one.release();
      const first = await sending;
      openOne();
      openTwo();

      expect(await textDeltas(first)).toEqual([]);
      expect(await textDeltas(second)).toEqual(["a:two", "b:two", "c:two"]);
      expect(replyAttribution(events)).toEqual(["first-chunk:u-two", "turn-completed:u-two"]);
      await afterQueuedWork();
      expect(appendKinds(state.appends)).toEqual(["submit-message", "submit-message"]);
    });

    // Catches: a send aborted during its append writing no stop because a newer send had
    // started when it was acknowledged. The newer send's stream does not hold the chat's
    // stream yet, so the turn running is the aborted send's, and without its stop the agent
    // generates it to its end.
    it("is written for a send aborted during its append that is acknowledged before a newer send", async () => {
      const { agent, gate } = threePartAgent("srv-abort-before-newer");
      onTestFinished(gate("one"));
      const one = heldAppend();
      const two = heldAppend();
      const { chatId, state } = serve(agent, {
        holdAppendResponse: (id) =>
          id === "u-one" ? one.hold() : id === "u-two" ? two.hold() : undefined,
      });
      const client = clientFor(chatId);
      const controller = new AbortController();

      const sendingOne = client.send(turn(chatId, "one", controller.signal));
      await one.reached;
      controller.abort();
      const sendingTwo = client.send(turn(chatId, "two"));
      await two.reached;
      one.release();
      const first = await sendingOne;
      two.release();
      const second = await sendingTwo;

      await vi.waitFor(() =>
        expect(appendKinds(state.appends)).toEqual(["submit-message", "submit-message", "stop"])
      );
      await textDeltas(first).catch(() => []);
      expect(await textDeltas(second)).toEqual(["a:two", "b:two", "c:two"]);
    });

    // Catches: a send aborted during its append missing a newer send's stream after the
    // client was hydrated, then taking that stream and writing a stop that cancels its reply.
    // The chat's stream belongs to the client, not to the state the aborted send holds.
    it("is not written for a send aborted during its append once a newer send's stream opened after a hydrate", async () => {
      const { agent, gate } = threePartAgent("srv-abort-hydrated");
      const openOne = gate("one");
      onTestFinished(openOne);
      const openTwo = gate("two");
      const one = heldAppend();
      const { chatId, state } = serve(agent, {
        holdAppendResponse: (id) => (id === "u-one" ? one.hold() : undefined),
      });
      const events: ChatTransportEvent[] = [];
      const client = clientFor(chatId, { onEvent: (event) => events.push(event) });
      const controller = new AbortController();

      const sending = client.send(turn(chatId, "one", controller.signal));
      await one.reached;
      controller.abort();
      client.hydrate(client.getSnapshot().persisted);
      const second = await client.send(turn(chatId, "two"));
      one.release();
      const first = await sending;
      openOne();
      openTwo();

      expect(await textDeltas(first)).toEqual([]);
      expect(await textDeltas(second)).toEqual(["a:two", "b:two", "c:two"]);
      expect(replyAttribution(events)).toEqual(["first-chunk:u-two", "turn-completed:u-two"]);
      await afterQueuedWork();
      expect(appendKinds(state.appends)).toEqual(["submit-message", "submit-message"]);
    });

    // Catches: a newer send whose append failed passing for one that overtook a send aborted
    // during its append. It started no turn and holds no stream, so the aborted send's turn
    // is still the one running and its stop is still owed.
    it("is written for a send aborted during its append when the newer send's append failed", async () => {
      const { agent, gate } = threePartAgent("srv-abort-newer-failed");
      onTestFinished(gate("one"));
      const one = heldAppend();
      const { chatId, state } = serve(agent, {
        holdAppendResponse: (id) => (id === "u-one" ? one.hold() : undefined),
        refuseAppend: (id) =>
          id === "u-two" ? Response.json({ error: "bad request" }, { status: 400 }) : undefined,
      });
      const client = clientFor(chatId);
      const controller = new AbortController();

      const sending = client.send(turn(chatId, "one", controller.signal));
      await one.reached;
      controller.abort();
      await expect(client.send(turn(chatId, "two"))).rejects.toBeDefined();
      one.release();
      await textDeltas(await sending).catch(() => []);

      await vi.waitFor(() =>
        expect(appendKinds(state.appends)).toEqual(["submit-message", "stop"])
      );
    });

    // characterization: a send nobody aborted takes the chat's stream when its append is
    // acknowledged, even after a newer send's stream opened, and reads its reply with no
    // stop written. The guard for aborted sends leaves it as it was, and the reply's events
    // name the message whose append landed last, not the newer send's.
    it("is not written for a send not aborted, which takes the stream from a newer send that opened first", async () => {
      const { agent, gate } = threePartAgent("srv-not-aborted-late");
      const openOne = gate("one");
      onTestFinished(openOne);
      const one = heldAppend();
      const { chatId, state } = serve(agent, {
        holdAppendResponse: (id) => (id === "u-one" ? one.hold() : undefined),
      });
      const events: ChatTransportEvent[] = [];
      const client = clientFor(chatId, { onEvent: (event) => events.push(event) });

      const sending = client.send(turn(chatId, "one"));
      await one.reached;
      const second = await client.send(turn(chatId, "two"));
      one.release();
      const first = await sending;
      openOne();

      expect(await textDeltas(first)).toEqual(["a:one", "b:one", "c:one"]);
      expect(replyAttribution(events)).toEqual(["first-chunk:u-one", "turn-completed:u-one"]);
      await second.cancel();
      await afterQueuedWork();
      expect(appendKinds(state.appends)).toEqual(["submit-message", "submit-message"]);
    });

    // Catches: a steer sent while an aborted send's append is in flight passing for a newer
    // send, so the aborted send writes no stop. A steer starts no turn: the turn the caller
    // aborted is still the one running, and without its stop the agent keeps generating it.
    it("is written for a send aborted during its append when only a steer was sent since", async () => {
      const one = heldAppend();
      const { chatId, state } = serve(threePartAgent("srv-abort-steered").agent, {
        holdAppendResponse: (id) => (id === "u-one" ? one.hold() : undefined),
      });
      const client = clientFor(chatId);
      const controller = new AbortController();

      const sending = client.send(turn(chatId, "one", controller.signal));
      await one.reached;
      controller.abort();
      expect(await client.steer(steerMessage("two"))).toBe(true);
      one.release();
      await textDeltas(await sending).catch(() => []);

      await vi.waitFor(() =>
        expect(appendKinds(state.appends)).toEqual(["submit-message", "submit-message", "stop"])
      );
    });

    // Catches: a stale stop's 409 closing the session. The stop for an aborted send is
    // not current once a newer send begins, and its refusal says nothing about the
    // session now in place (`callWithAuthRetry`'s `abortStop.isCurrent`).
    it("does not close the session when it is refused as closed after a newer send began", async () => {
      let releaseStop!: () => void;
      const stopHeld = new Promise<void>((resolve) => {
        releaseStop = resolve;
      });
      const server = scriptedServer({
        onAppend: async (body) => {
          if (body.kind !== "stop") return undefined;
          await stopHeld;
          return Response.json({ code: "session_closed", closedReason: "x" }, { status: 409 });
        },
      });
      const events: ChatTransportEvent[] = [];
      const client = clientFor("chat-stale", {
        fetch: server.fetch,
        onEvent: (event) => events.push(event),
      });
      const abort = new AbortController();
      const firstConnection = server.nextConnection();
      const first = await client.send(turn("chat-stale", "one", abort.signal));
      (await firstConnection).push([deltaRecord(1, "a")]);

      abort.abort();
      const second = await client.send(turn("chat-stale", "two"));
      releaseStop();
      await afterQueuedWork();
      await textDeltas(first);

      expect(client.state.closed).toBeFalsy();
      expect(events.map((e) => e.type)).not.toContain("session-closed");
      await second.cancel();
    });

    // The same refusal while no newer send began is the session closing.
    it("closes the session when it is refused as closed and still current", async () => {
      const server = scriptedServer({
        onAppend: (body) =>
          body.kind === "stop"
            ? Response.json({ code: "session_closed", closedReason: "x" }, { status: 409 })
            : undefined,
      });
      const client = clientFor("chat-current", { fetch: server.fetch });
      const abort = new AbortController();
      const connection = server.nextConnection();
      const first = await client.send(turn("chat-current", "one", abort.signal));
      (await connection).push([deltaRecord(1, "a")]);

      abort.abort();
      await afterQueuedWork();
      await textDeltas(first);

      expect(client.state.closed).toBe(true);
    });
  });

  describe("a close the server decides while a turn is running", () => {
    // Catches: a refused append (a steer, or a second send) ending the open stream. The
    // server refuses appends once the session has a close, but the turn that was running
    // still writes on and carries the close on its own boundary, and its caller is owed it.
    it.each([
      [
        "a refused steer",
        async (client: ReturnType<typeof clientFor>) => {
          expect(await client.steer(userMessage("steer"))).toBe(false);
        },
      ],
      [
        "a refused second send",
        async (client: ReturnType<typeof clientFor>) => {
          await expect(client.send(turn("chat-decided", "two"))).rejects.toMatchObject({
            status: 409,
            code: "session_closed",
          });
        },
      ],
    ])("lets the running turn finish after %s", async (_name, refused) => {
      let appends = 0;
      const server = scriptedServer({
        onAppend: () =>
          ++appends === 1
            ? undefined
            : Response.json({ code: "session_closed", closedReason: "x" }, { status: 409 }),
      });
      // Through the global `fetch`, so the first send's lookup finds nothing earlier and its
      // reply streams live.
      server.serveGlobally();
      const client = clientFor("chat-decided");
      const connection = server.nextConnection();
      const reader = (await client.send(turn("chat-decided", "one"))).getReader();
      const one = await connection;
      one.push([deltaRecord(1, "a")]);
      expect(await nextDelta(reader)).toBe("a");

      await refused(client);
      expect(client.state).toMatchObject({ closed: true, closedReason: "x" });
      expect(one.signal?.aborted).toBe(false);
      one.push([
        deltaRecord(2, "b"),
        boundary(3, 1, [
          [SESSION_CLOSED_HEADER, "true"],
          [SESSION_CLOSED_REASON_HEADER, "x"],
        ]),
      ]);

      expect(await remainingDeltas(reader)).toEqual(["b"]);
      expect(client.state.isStreaming).toBe(false);
    });
  });

  describe("a session the stream announces closed", () => {
    // Catches: a stream-announced close not reaching the client, and one that ends the
    // streams before the turn that carries it has settled: the close rides out on the
    // turn's own boundary, and that turn still completes for its caller.
    it("closes the session once and still settles the turn that carried the close", async () => {
      const server = scriptedServer();
      const events: ChatTransportEvent[] = [];
      const client = clientFor("chat-announced", {
        fetch: server.fetch,
        onEvent: (event) => events.push(event),
      });
      const settled: unknown[] = [];
      const connection = server.nextConnection();
      const stream = await client.send({
        ...turn("chat-announced", "one"),
        onSettled: (info) => settled.push(info),
      });
      (await connection).push([
        deltaRecord(1, "a"),
        boundary(2, 1, [
          [SESSION_CLOSED_HEADER, "true"],
          [SESSION_CLOSED_REASON_HEADER, "done"],
        ]),
      ]);

      expect(await textDeltas(stream)).toEqual(["a"]);

      expect(client.state).toMatchObject({
        closed: true,
        closedReason: "done",
        isStreaming: false,
      });
      expect(events.filter((e) => e.type === "session-closed")).toMatchObject([
        { reason: "done", source: "stream" },
      ]);
      expect(settled).toMatchObject([{ inputSeq: 1 }]);
    });

    describe("on a stream whose state the app has replaced", () => {
      const release: Array<() => void> = [];
      afterEach(() => release.splice(0).forEach((open) => open()));

      // Catches: the stream and a refused append disagreeing on a replaced state's close. A
      // refused append applies it to the state it used only (`callWithAuthRetry`); a stream that
      // published it, or announced it, would show the app the record it replaced, closed, while
      // the live state stays open. Every state is the one server session, so the live state's
      // next command meets the close itself, in one request.
      it("closes the replaced state only, and the live state once, on its next command's refusal", async () => {
        const gated = toolGatedAgent("srv-replaced-close", {
          onBeforeTurnComplete: () => chat.close({ reason: "done" }),
        });
        release.push(gated.releaseAll);
        let closedOnServer = () => false;
        const { chatId, harness } = serve(gated.agent, {
          refuseAppend: () =>
            closedOnServer()
              ? Response.json({ code: "session_closed", closedReason: "done" }, { status: 409 })
              : undefined,
        });
        closedOnServer = () => harness.getCloseCalls().length > 0;
        const events: ChatTransportEvent[] = [];
        const client = clientFor(chatId, { onEvent: (event) => events.push(event) });
        await client.start();
        const toolCall = gated.nextToolCall();
        const reader = (await client.send(turn(chatId, "one"))).getReader();
        const openTool = await toolCall;
        const replaced = client.state;
        client.hydrate({ publicAccessToken: "" });
        const published: Array<{ closed?: boolean; reason?: string }> = [];
        client.subscribe(() => {
          const { persisted } = client.getSnapshot();
          published.push({ closed: persisted.closed, reason: persisted.closedReason });
        });

        openTool();
        // The replaced state's stream reads the close on its turn's boundary.
        expect(await remainingDeltas(reader)).toEqual(["ANSWER(one)"]);
        await harness.waitForExit();

        expect(replaced).toMatchObject({ closed: true, closedReason: "done" });
        expect(client.state.closed).toBeFalsy();
        expect(published.filter((p) => p.closed)).toEqual([]);
        expect(events.map((e) => e.type)).not.toContain("session-closed");

        expect(await client.steer(steerMessage("late"))).toBe(false);

        expect(client.state).toMatchObject({ closed: true, closedReason: "done" });
        expect(published.filter((p) => p.closed)).toEqual([{ closed: true, reason: "done" }]);
        expect(events.filter((e) => e.type === "session-closed")).toMatchObject([
          { reason: "done", source: "append" },
        ]);
      });
    });
  });

  describe("a turn whose state the app replaces mid-turn", () => {
    const release: Array<() => void> = [];
    afterEach(() => release.splice(0).forEach((open) => open()));

    // Catches: the stream holding back the turn-complete commit of every state the app has
    // replaced, not only a closed one. A replaced state that stays open still publishes its
    // turn's end, as the transport's `onSessionChange` does.
    it("still publishes the turn's end, once and open, when the session never closes", async () => {
      const gated = toolGatedAgent("srv-replaced-open");
      release.push(gated.releaseAll);
      const { chatId } = serve(gated.agent);
      const client = clientFor(chatId);
      await client.start();
      const toolCall = gated.nextToolCall();
      const reader = (await client.send(turn(chatId, "one"))).getReader();
      const openTool = await toolCall;
      const replaced = client.state;
      client.hydrate({ publicAccessToken: "" });
      const published: Array<{ closed?: boolean; lastEventId?: string }> = [];
      client.subscribe(() => {
        const { persisted } = client.getSnapshot();
        published.push({ closed: persisted.closed, lastEventId: persisted.lastEventId });
      });

      openTool();
      expect(await remainingDeltas(reader)).toEqual(["ANSWER(one)"]);

      expect(replaced.closed).toBeFalsy();
      expect(published).toHaveLength(1);
      expect(published[0]!.closed).toBeFalsy();
      // The hydrated state has no cursor: without one on the replaced state, the comparison
      // below would also pass when the hydrated state got published.
      expect(replaced.lastEventId).toBeDefined();
      expect(published[0]!.lastEventId).toBe(replaced.lastEventId);
    });
  });

  describe("credentials", () => {
    // (a) per-connection matrix, ported from publicTokenRunAuth.test.ts's AgentChat rows:
    // "explicit" (the key given is the key sent, on every endpoint) and "network" (a
    // dropped connection reconnects with it). "replacement" and "expiry" don't apply:
    // they pin AgentChat re-resolving a run's credential on each connection, and a
    // server client resolves nothing after it is built. Replacement shows as the
    // process-wide configuration changing under the client without moving it;
    // expiry is (b), where an expired credential's refusal is the caller's.

    // characterization: a send starts the session first, as `AgentChat.sendMessage` does, so it
    // needs a credential allowed to trigger the task. The webapp's create checks that, and a
    // session-scoped token (`read:sessions`/`write:sessions` for the chat) is refused there,
    // appending nothing, while the same token closes the restored session. A send that
    // attaches to an existing session without the create is not offered.
    it("refuses a restored send with a session-scoped token at the session create, as AgentChat does", async () => {
      const { chatId, state } = serve(threePartAgent("srv-session-token").agent, {
        sessionCreate: (_attempt, _body, authorization) =>
          authorization === "Bearer session_scoped"
            ? Response.json({ error: "Unauthorized" }, { status: 403 })
            : undefined,
      });
      const first = clientFor(chatId);
      await textDeltas(await first.send(turn(chatId, "one")));
      const saved = first.getSnapshot().persisted;

      const restored = clientFor(chatId, { accessToken: "session_scoped", session: saved });

      await expect(restored.send(turn(chatId, "two"))).rejects.toThrow("Unauthorized");
      expect(await restored.close()).toBe(true);
      expect(appendKinds(state.appends)).toEqual(["submit-message", "close"]);
    });

    // Catches: any endpoint of a send reached as another credential than the captured
    // one, the process-wide key, or the session token the start returned.
    it("sends the captured key on every request of a start and a send, never the session token", async () => {
      const { chatId, state } = serve(threePartAgent("srv-cred").agent);
      const overridden: Array<{ endpoint: string; authorization: string | null }> = [];
      const recording: Partial<Parameters<typeof clientFor>[1]> = {
        fetch: (url, init, ctx) => {
          overridden.push({
            endpoint: ctx.endpoint,
            authorization: new Headers(init?.headers).get("Authorization"),
          });
          return fetch(url, init);
        },
      };
      const client = clientFor(chatId, recording);
      // A client that did not create the session looks for where its turn starts first. This
      // one has no override, so the loopback's requests above hold its lookup's credential.
      const joined = clientFor(chatId);
      const readsBefore = state.recordReads;

      await apiClientManager.runWithConfig(
        { accessToken: "tr_rotated", baseURL: "https://global.test" },
        async () => {
          await client.start();
          await textDeltas(await client.send(turn(chatId, "one")));
          await textDeltas(await joined.send(turn(chatId, "two")));
        }
      );

      expect(new Set(state.requests.map((r) => r.headers.authorization))).toEqual(
        new Set(["Bearer tr_a"])
      );
      // The first send through the override: an append and its subscription. The second's
      // lookup read records, and the set above holds its credential.
      expect(overridden.map((o) => o.endpoint)).toEqual(["in", "out"]);
      expect(state.recordReads - readsBefore).toBeGreaterThan(0);
      expect(new Set(overridden.map((o) => o.authorization))).toEqual(new Set(["Bearer tr_a"]));
      expect(JSON.stringify(state.requests)).not.toContain("pat_loopback");
      expect(JSON.stringify(state.requests)).not.toContain("tr_rotated");
    });

    // Catches: a reconnection after a dropped connection that is not made as the
    // captured credential, or carries a label a first connection had.
    it("reconnects a dropped stream as the captured credential, with no telemetry label", async () => {
      const server = scriptedServer();
      const client = clientFor("chat-network", { fetch: server.fetch });
      const first = server.nextConnection();
      const stream = await client.send(turn("chat-network", "one"));
      const one = await first;
      one.push([deltaRecord(1, "a")]);
      const second = server.nextConnection();
      one.end();
      const two = await second;
      two.push([deltaRecord(2, "b"), boundary(3, 1)]);

      expect(await textDeltas(stream)).toEqual(["a", "b"]);

      for (const connection of [one, two]) {
        expect(connection.headers.get("Authorization")).toBe("Bearer tr_a");
        expect(connection.headers.get("x-trigger-sdk-operation")).toBeNull();
        expect(connection.headers.get("x-trigger-sdk-credential-reason")).toBeNull();
      }
      expect(two.headers.get("Last-Event-ID")).toBe("1");
    });

    // (b) No escalation: a refusal is the caller's, from one request, whichever status.
    it.each([401, 403])(
      "surfaces a %s on the append with its status and makes no other request",
      async (status) => {
        const server = scriptedServer({
          onAppend: () => new Response("refused", { status }),
        });
        const events: ChatTransportEvent[] = [];
        const client = clientFor("chat-refused", {
          fetch: server.fetch,
          onEvent: (event) => events.push(event),
        });

        await expect(client.send(turn("chat-refused", "one"))).rejects.toMatchObject({
          status,
          message: expect.stringContaining(String(status)),
        });

        expect(server.requests.map((r) => r.endpoint)).toEqual(["in"]);
        expect(events.flatMap((e) => (e.type === "message-send-failed" ? [e.status] : []))).toEqual(
          [status]
        );
      }
    );

    it.each([401, 403])(
      "surfaces a %s on .out as the stream's error and opens no other connection",
      async (status) => {
        const outRequests: string[] = [];
        const events: ChatTransportEvent[] = [];
        const base = scriptedServer();
        const client = clientFor("chat-out-refused", {
          onEvent: (event) => events.push(event),
          fetch: (url, init, ctx) => {
            if (ctx.endpoint === "out" && !url.includes("/records")) {
              outRequests.push(url);
              return Promise.resolve(new Response("refused", { status }));
            }
            return base.fetch(url, init, ctx);
          },
        });

        const stream = await client.send(turn("chat-out-refused", "one"));

        await expect(stream.getReader().read()).rejects.toMatchObject({ status });
        expect(outRequests).toHaveLength(1);
        expect(client.state.isStreaming).toBe(false);
        expect(events.flatMap((e) => (e.type === "stream-error" ? [e.status] : []))).toEqual([
          status,
        ]);
      }
    );

    // (e) What the stream carries is never a credential: the token header the server writes
    // on a turn-complete record reaches no caller and is not the credential of the next
    // send. The other header spellings and a token in the chunk's body are
    // turn-complete-record-headers.test.ts's and the core stream reader's.
    it("keeps a turn-complete record's token header from every event, saved session and state", async () => {
      const server = scriptedServer();
      const events: ChatTransportEvent[] = [];
      const client = clientFor("chat-token", {
        fetch: server.fetch,
        onEvent: (event) => events.push(event),
      });
      const persisted: Array<string | undefined> = [];
      client.subscribe(() => persisted.push(client.getSnapshot().persisted.publicAccessToken));
      const connection = server.nextConnection();
      const stream = await client.send(turn("chat-token", "one"));
      (await connection).push([
        deltaRecord(1, "a"),
        boundary(2, 1, [["public-access-token", "streamed-token"]]),
      ]);

      await textDeltas(stream);
      const next = server.nextConnection();
      const following = await client.send(turn("chat-token", "two"));
      (await next).push([deltaRecord(3, "b"), boundary(4, 2)]);
      await textDeltas(following);

      // The record was handled, so the checks below are not vacuous.
      expect(events.map((e) => e.type)).toContain("turn-completed");
      // The events, the saved session and the live state are where a streamed token would
      // land. (The requests' own Authorization is the captured key by construction, so
      // asserting it would pin nothing about the stream's token.)
      expect(JSON.stringify([events, persisted, client.state])).not.toContain("streamed-token");
    });
  });
});

describe("a transport's send, when a refused append closes the session while its own append is in flight", () => {
  let restore: () => void = () => {};
  let closeHarness: () => Promise<void> = async () => {};

  afterEach(async () => {
    restore();
    await closeHarness();
  });

  // characterization: the transport carries on after a close it only learned of, so the
  // server client's send does the same (the test above). Passes on origin/main.
  it("still reads the reply of the send whose append landed", async () => {
    const { agent } = threePartAgent("transport-learned-close");
    const harness = mockChatAgent(agent, { chatId: "chat-transport-learned-close" });
    closeHarness = () => harness.close();
    let releaseAppend!: () => void;
    const appendHeld = new Promise<void>((resolve) => {
      releaseAppend = resolve;
    });
    let appendReached!: () => void;
    const reached = new Promise<void>((resolve) => {
      appendReached = resolve;
    });
    const served = loopback(harness, {
      holdAppendResponse: (id) => {
        if (id !== "u-one") return undefined;
        appendReached();
        return appendHeld;
      },
      refuseAppend: (id) =>
        id === "u-two"
          ? Response.json({ code: "session_closed", closedReason: "x" }, { status: 409 })
          : undefined,
    });
    restore = served.restore;
    const chatId = harness.chatId;
    const transport = new TriggerChatTransport({
      task: "test-agent",
      accessToken: () => "pat_test",
      sessions: { [chatId]: { publicAccessToken: "pat_test" } },
    });
    const send = (text: string) =>
      transport.sendMessages({
        trigger: "submit-message",
        chatId,
        messageId: undefined,
        messages: [userMessage(text)],
        abortSignal: undefined,
      });

    const sending = send("one");
    await reached;
    await expect(send("two")).rejects.toMatchObject({ code: "session_closed" });
    releaseAppend();
    const stream = await sending;

    expect(await textDeltas(stream as ReadableStream<UIMessageChunk>)).toEqual([
      "a:one",
      "b:one",
      "c:one",
    ]);
  });
});

describe("the browser ports' credentials", () => {
  // (f) Catches: a browser transport reading the process-wide credential, which would
  // send a server's key from a page's request path, or a branch it was never given.
  // This pins browser-port code the PR did not touch, with observe-only spies (they call
  // through): it guards the ports' separation from the server's, not new behaviour.
  it("never read the process-wide client, its authentication headers or its branch", async () => {
    const clientOrThrow = vi.spyOn(apiClientManager, "clientOrThrow");
    const branchName = vi.spyOn(apiClientManager, "branchName", "get");
    const authHeaders = vi.spyOn(ApiClient.prototype, "getAuthenticationHeaders");
    const server = scriptedServer();
    const transport = new TriggerChatTransport({
      task: "test-agent",
      accessToken: () => "pat_page",
      sessions: { "chat-browser": { publicAccessToken: "pat_page" } },
      fetch: server.fetch,
    });
    const connection = server.nextConnection();
    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId: "chat-browser",
      messageId: undefined,
      messages: [userMessage("one")],
      abortSignal: undefined,
    });
    (await connection).push([deltaRecord(1, "a"), boundary(2, 1)]);

    await textDeltas(stream as ReadableStream<UIMessageChunk>);

    expect(server.requests.map((r) => r.endpoint)).toEqual(["in", "out", "out"]);
    expect(clientOrThrow).not.toHaveBeenCalled();
    expect(branchName).not.toHaveBeenCalled();
    expect(authHeaders).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
