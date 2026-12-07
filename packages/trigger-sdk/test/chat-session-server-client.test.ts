import { mockChatAgent, type MockChatAgentHarness } from "../src/v3/test/index.js";

import {
  apiClientManager,
  SDK_CREDENTIAL_OPERATION_HEADER,
  SDK_CREDENTIAL_REASON_HEADER,
} from "@trigger.dev/core/v3";
import { simulateReadableStream, streamText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { chat } from "../src/v3/ai.js";
import { AgentChat } from "../src/v3/chat-client.js";
import { createChatSessionClient, serverSessionPorts } from "../src/v3/chat-session-server.js";
import { __setSessionStartImplForTests } from "../src/v3/sessions.js";
import type { ChatTransportEvent } from "../src/v3/chat.js";
import { loopback } from "./helpers/session-loopback.js";

/**
 * A server-side session client with credentials of its own, against the real
 * `chat.agent` runtime joined by the loopback that serves `.in` / `.out` the way the
 * server does (as `chat-session-client.test.ts` does). The process-wide SDK
 * configuration is set to a third key and host in the cases that read it: no request
 * may carry it.
 */

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

let agentSeq = 0;

function replyingAgent() {
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "ok" },
          { type: "text-end", id: "t1" },
          { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: USAGE },
        ] as never[],
      }),
    }),
  });
  return chat.agent({
    id: `chat-session-server-client.${agentSeq++}`,
    run: async ({ messages, signal }) => streamText({ model, messages, abortSignal: signal }),
  });
}

const steerMessage = (text: string) => ({
  id: `steer-${text}`,
  role: "user" as const,
  parts: [{ type: "text" as const, text }],
});

/** What the server answers a session create with, for a scripted `fetch`. */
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

/** Sets (or, with `undefined`, clears) `name` for one call, and restores it whatever the call does. */
const withEnv = async <T>(name: string, value: string | undefined, fn: () => Promise<T>) => {
  const before = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  }
};

/** The request line, with its host dropped: what a caller's account of "which requests" compares. */
const requestLine = (request: { method: string; url: string }) =>
  `${request.method} ${new URL(request.url).pathname}`;

describe("createChatSessionClient", () => {
  let restore: () => void = () => {};
  let harness: MockChatAgentHarness | undefined;

  afterEach(async () => {
    restore();
    restore = () => {};
    await harness?.close();
    harness = undefined;
  });

  const serve = (options: Parameters<typeof loopback>[1] = {}) => {
    const agent = replyingAgent();
    harness = mockChatAgent(agent, { chatId: `chat-${agent.id}` });
    const served = loopback(harness, options);
    restore = served.restore;
    return { chatId: harness.chatId, state: served.state };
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

  // Catches: a server client that reads the process-wide configuration, or shares
  // one instance's key or host with another. Two clients sending at once must each
  // reach their own host with their own credential, and never the global one.
  it("keeps each concurrent client's own key and host, whatever the process is configured with", async () => {
    const { chatId, state } = serve();
    const a = clientFor(chatId, { accessToken: "tr_a", baseURL: "https://a.test" });
    const b = clientFor(chatId, { accessToken: "pat_b", baseURL: "https://b.test" });

    const sent = await apiClientManager.runWithConfig(
      { accessToken: "tr_global", baseURL: "https://global.test" },
      () => Promise.all([a.steer(steerMessage("from a")), b.steer(steerMessage("from b"))])
    );

    expect(sent).toEqual([true, true]);
    const byHost = Object.fromEntries(
      state.appends.map((append) => [new URL(append.url).host, append.authorization])
    );
    expect(byHost).toEqual({ "a.test": "Bearer tr_a", "b.test": "Bearer pat_b" });
    expect(JSON.stringify(state.requests)).not.toContain("global");
  });

  // Catches: reading the credential from the options object on each request. A
  // caller that reuses or edits that object after building the client must not move
  // the client onto another key.
  it("captures the credential when the client is built", async () => {
    const { chatId, state } = serve();
    const options = {
      chatId,
      task: "test-agent",
      accessToken: "tr_a",
      baseURL: "https://a.test",
    };
    const client = createChatSessionClient(options);

    options.accessToken = "tr_changed";
    await client.steer(steerMessage("one"));

    expect(state.appends.map((append) => append.authorization)).toEqual(["Bearer tr_a"]);
  });

  // Catches: a branch taken from the process (`TRIGGER_PREVIEW_BRANCH`, as core's
  // `clientOrThrow` falls back to) when the client was given none.
  it("sends the branch header on appends, and none when the client has no branch", async () => {
    const { chatId, state } = serve();
    await clientFor(chatId, { previewBranch: "feature-x" }).steer(steerMessage("with"));
    await withEnv("TRIGGER_PREVIEW_BRANCH", "process-branch", () =>
      clientFor(chatId).steer(steerMessage("without"))
    );

    expect(state.requests.map((request) => request.headers["x-trigger-branch"])).toEqual([
      "feature-x",
      undefined,
    ]);
  });

  // Catches: a default host other than the cloud's, or a `baseURL` function that is
  // never called (or called without the endpoint it is resolving for).
  it("reaches the cloud host by default, and asks a baseURL function per endpoint", async () => {
    const { chatId, state } = serve();
    await withEnv("TRIGGER_API_URL", undefined, () =>
      clientFor(chatId, { baseURL: undefined }).steer(steerMessage("default"))
    );

    const asked: string[] = [];
    await clientFor(chatId, {
      baseURL: (ctx) => {
        asked.push(`${ctx.endpoint}:${ctx.chatId}`);
        return "https://resolved.test";
      },
    }).steer(steerMessage("resolved"));

    expect(state.appends.map((append) => new URL(append.url).host)).toEqual([
      "api.trigger.dev",
      "resolved.test",
    ]);
    expect(asked).toEqual([`in:${chatId}`]);
  });

  // Catches: a default host that ignores `TRIGGER_API_URL`. A self-hosted caller who gives
  // only a key would send it to the cloud, where `AgentChat` and the core client send it to
  // their own host.
  it("reaches the host in TRIGGER_API_URL when no baseURL is given, as AgentChat does", async () => {
    const { chatId, state } = serve();

    await withEnv("TRIGGER_API_URL", "https://self-hosted.test", () =>
      clientFor(chatId, { baseURL: undefined }).steer(steerMessage("self-hosted"))
    );

    expect(state.appends.map((append) => new URL(append.url).host)).toEqual(["self-hosted.test"]);
  });

  // Catches: a host ending in `/` used as is. A steer or a stop would reach `//realtime/…`,
  // which the webapp's realtime routes answer with a 404; `AgentChat` trims it.
  it.each([
    ["a string option", (chatId: string) => clientFor(chatId, { baseURL: "https://a.test/" })],
    ["a resolver", (chatId: string) => clientFor(chatId, { baseURL: () => "https://a.test/" })],
    [
      "TRIGGER_API_URL",
      (chatId: string) =>
        withEnv("TRIGGER_API_URL", "https://a.test/", async () =>
          clientFor(chatId, { baseURL: undefined })
        ),
    ],
  ])("drops a trailing slash from a host given by %s", async (_source, build) => {
    const { chatId, state } = serve();
    const client = await build(chatId);

    await client.steer(steerMessage("one"));
    await client.stop();

    const append = `https://a.test/realtime/v1/sessions/${chatId}/in/append`;
    expect(state.requests.map((request) => request.url)).toEqual([append, append]);
  });

  // Catches: a default host read per request. The key is fixed when the client is built, so
  // a scope entered later with another host would get that key on its first call and the
  // cloud on the next, splitting a create and its appends across two hosts.
  it("resolves the default host when the client is built, not on each request", async () => {
    const { chatId, state } = serve();
    const client = await withEnv("TRIGGER_API_URL", undefined, async () =>
      clientFor(chatId, { baseURL: undefined })
    );

    await apiClientManager.runWithConfig(
      { accessToken: "tr_global", baseURL: "https://scope.test" },
      () => client.steer(steerMessage("in-scope"))
    );
    await withEnv("TRIGGER_API_URL", undefined, () => client.steer(steerMessage("outside")));

    expect(state.appends.map((append) => new URL(append.url).host)).toEqual([
      "api.trigger.dev",
      "api.trigger.dev",
    ]);
  });

  // Catches: an append that drops what the server reads off it: the content type, the
  // `sdk` source label the audit context reads, and the idempotency key a retry
  // reuses (the one the send event reports); or an override not told which endpoint.
  it("labels each append with its source and its own idempotency key, and tells an override the endpoint", async () => {
    const seen: { headers: Headers; ctx: unknown }[] = [];
    const events: ChatTransportEvent[] = [];
    const client = clientFor("chat-wire", {
      onEvent: (event) => events.push(event),
      fetch: async (_url, init, ctx) => {
        seen.push({ headers: new Headers(init.headers), ctx });
        return Response.json({ ok: true, seq: 1 });
      },
    });

    await client.steer(steerMessage("one"));
    await client.steer(steerMessage("two"));

    const partIds = events.flatMap((event) =>
      event.type === "message-sent" ? [event.partId] : []
    );
    expect(new Set(partIds).size).toBe(2);
    expect({
      partIds: seen.map((request) => request.headers.get("x-part-id")),
      contentType: seen[0]!.headers.get("content-type"),
      source: seen[0]!.headers.get("x-trigger-source"),
      ctx: seen[0]!.ctx,
    }).toEqual({
      partIds,
      contentType: "application/json",
      source: "sdk",
      ctx: { endpoint: "in", chatId: "chat-wire" },
    });
  });

  // Catches: the append's own events not reaching the caller: a pending deployment the
  // server reports on the append is told through the client's `onEvent`.
  it("reports a pending deployment found by an append", async () => {
    const events: ChatTransportEvent[] = [];
    const client = clientFor("chat-pending", {
      onEvent: (event) => events.push(event),
      fetch: async () => Response.json({ ok: true, seq: 1, pendingVersion: true }),
    });

    expect(await client.steer(steerMessage("one"))).toBe(true);

    expect(events.filter((event) => event.type === "run-pending-version")).toMatchObject([
      { chatId: "chat-pending", source: "send" },
    ]);
  });

  // Catches: a throwing `onEvent` breaking the chat: its error would fail the send.
  it("keeps sending when the caller's onEvent throws", async () => {
    const client = clientFor("chat-throwing-listener", {
      onEvent: () => {
        throw new Error("listener");
      },
      fetch: async () => Response.json({ ok: true, seq: 1 }),
    });

    expect(await client.steer(steerMessage("one"))).toBe(true);
  });

  // Catches: the client's data not reaching the agent on a steer.
  it("merges the client's data into the metadata of a steer", async () => {
    const { chatId, state } = serve();
    await clientFor(chatId, { clientData: { plan: "pro" } }).steer(steerMessage("one"));

    expect(state.appends.map((append) => append.payload.metadata)).toEqual([{ plan: "pro" }]);
  });

  // characterization: pins a boundary that holds today. The webapp refuses the server-only
  // `.in` kinds (`handover`, `handover-skip`) only from a token that isn't a secret key, so
  // a client holding one is the boundary itself: when a server relays end-user input, nothing
  // a caller passes may become the record's `kind`. Catches: a later command that takes a
  // record, or a `kind`, from its caller, or that spreads caller input over the record.
  describe("what a caller's input can make of an .in record", () => {
    const SERVER_ONLY_KINDS = ["handover", "handover-skip"];

    /** Every record the client appends, parsed off the wire body. */
    const recordsAppended = async (
      run: (client: ReturnType<typeof createChatSessionClient>) => Promise<unknown>,
      options: Partial<Parameters<typeof createChatSessionClient>[0]> = {}
    ) => {
      const bodies: string[] = [];
      const client = clientFor("handover", {
        fetch: async (_url, init) => {
          bodies.push(String(init.body));
          return Response.json({ ok: true, seq: 1 });
        },
        ...options,
      });
      await run(client);
      return bodies.map((body) => JSON.parse(body) as { kind: unknown; payload?: object });
    };

    it("is always a message or a stop, whatever the message, metadata and client data say", async () => {
      const forged = { kind: "handover", type: "handover-skip", trigger: "handover" };
      const records = await recordsAppended(
        async (client) => {
          await client.steer({ ...steerMessage("forged"), ...forged } as never, {
            ...forged,
            "handover-skip": true,
          });
          await client.stop();
        },
        { clientData: forged }
      );

      expect(records.map((record) => record.kind)).toEqual(["message", "stop"]);
      for (const record of records) expect(SERVER_ONLY_KINDS).not.toContain(record.kind);
      // The forged fields stay inside the message's own payload, where the agent reads
      // them as client data; none is lifted to the record.
      expect(Object.keys(records[0]!).sort()).toEqual(["kind", "payload"]);
      expect(records[0]!.payload).toMatchObject({ trigger: "submit-message", chatId: "handover" });
    });
  });

  // Catches: two appends refused at once each closing the session: one close is one
  // event, and a server that gave no reason leaves none on the event or the state.
  it("closes the session once when concurrent appends are refused, with no reason when none was sent", async () => {
    const events: ChatTransportEvent[] = [];
    const client = clientFor("chat-closed-twice", {
      onEvent: (event) => events.push(event),
      fetch: async () => Response.json({ code: "session_closed" }, { status: 409 }),
    });

    expect(
      await Promise.all([client.steer(steerMessage("a")), client.steer(steerMessage("b"))])
    ).toEqual([false, false]);

    const closed = events.filter((event) => event.type === "session-closed");
    expect(closed).toHaveLength(1);
    expect(closed[0]).not.toHaveProperty("reason");
    expect(client.getSnapshot().persisted).toMatchObject({ closed: true });
    expect(client.getSnapshot().persisted.closedReason).toBeUndefined();
  });

  // Catches: renewing on a refusal. The credential is fixed for the client's life:
  // a 401 is the answer, with nothing retried, recreated or re-minted.
  it("surfaces a 401 as a failed send and makes no further request", async () => {
    const { chatId, state } = serve({
      authorize: (authorization) => authorization === "Bearer ok",
    });
    const events: ChatTransportEvent[] = [];
    const client = clientFor(chatId, {
      accessToken: "tr_wrong",
      onEvent: (event) => events.push(event),
    });

    expect(await client.steer(steerMessage("one"))).toBe(false);
    expect(await client.stop()).toBe(false);

    expect(state.requests.map(requestLine)).toEqual([
      `POST /realtime/v1/sessions/${chatId}/in/append`,
      `POST /realtime/v1/sessions/${chatId}/in/append`,
    ]);
    const failures = events.flatMap((event) =>
      event.type === "message-send-failed" ? [event.status] : []
    );
    expect(failures).toEqual([401, 401]);
  });

  it("refuses a command on a closed session locally", async () => {
    const { chatId, state } = serve();
    const events: ChatTransportEvent[] = [];
    const client = clientFor(chatId, {
      session: { publicAccessToken: "", closed: true, closedReason: "done" },
      onEvent: (event) => events.push(event),
    });

    expect(await client.steer(steerMessage("late"))).toBe(false);

    expect(state.requests).toEqual([]);
    const failure = events.find((event) => event.type === "message-send-failed");
    expect(failure).toMatchObject({ status: 409, error: { code: "session_closed" } });
  });

  // Catches: a server-sent `session_closed` on an append that doesn't close the
  // client's session: the next command would reach the network again, and a caller
  // listening for `session-closed` would never hear it.
  it("closes the session once when the server answers an append 409 session_closed", async () => {
    const requests: string[] = [];
    const events: ChatTransportEvent[] = [];
    const client = clientFor("chat-closed-by-server", {
      onEvent: (event) => events.push(event),
      fetch: async (url) => {
        requests.push(String(url));
        return Response.json({ code: "session_closed", closedReason: "x" }, { status: 409 });
      },
    });

    expect(await client.steer(steerMessage("first"))).toBe(false);
    expect(await client.steer(steerMessage("second"))).toBe(false);

    expect(events.filter((event) => event.type === "session-closed")).toMatchObject([
      { chatId: "chat-closed-by-server", reason: "x", source: "append" },
    ]);
    expect(client.getSnapshot().persisted).toMatchObject({ closed: true, closedReason: "x" });
    // The second steer is refused locally: only the first reached the network.
    expect(requests).toHaveLength(1);
    // The local refusal carries the reason the server gave.
    const failures = events.flatMap((event) =>
      event.type === "message-send-failed" ? [event.error.message] : []
    );
    expect(failures[1]).toBe("Chat session chat-closed-by-server is closed: x");
  });

  // Catches: a close that reaches a session the caller has since replaced being applied to
  // the client. The replaced session's 409 says nothing about the live one: the snapshot,
  // the subscribers, the events and the next command must all keep the replacement.
  it("ignores a close the server sends for a session replaced while its append was in flight", async () => {
    let answerFirst!: (response: Response) => void;
    let firstReached!: () => void;
    const reached = new Promise<void>((resolve) => (firstReached = resolve));
    const appends: string[] = [];
    const events: ChatTransportEvent[] = [];
    const client = clientFor("chat-late-close", {
      onEvent: (event) => events.push(event),
      fetch: async (url) => {
        appends.push(String(url));
        if (appends.length > 1) return Response.json({ ok: true, seq: 2 });
        firstReached();
        return new Promise<Response>((resolve) => (answerFirst = resolve));
      },
    });

    const lateSteer = client.steer(steerMessage("before"));
    await reached;
    client.hydrate({ publicAccessToken: "", lastEventId: "replacement" });
    const published: Array<{ closed?: boolean; lastEventId?: string }> = [];
    client.subscribe(() => published.push(client.getSnapshot().persisted));
    answerFirst(Response.json({ code: "session_closed", closedReason: "old" }, { status: 409 }));

    expect(await lateSteer).toBe(false);
    expect(published).toEqual([]);
    expect(client.getSnapshot().persisted).toMatchObject({ lastEventId: "replacement" });
    expect(client.getSnapshot().persisted.closed).toBeUndefined();
    expect(events.filter((event) => event.type === "session-closed")).toEqual([]);
    expect(await client.steer(steerMessage("after"))).toBe(true);
    expect(appends).toHaveLength(2);
  });

  // Catches: a steer listed for good on a client that reads no `.out`. Nothing settles it
  // there, so only a close or a replaced session may drop it, in the commit that says so.
  describe("a steer on a client with no .out reader", () => {
    const answeringAppends = (second: () => Response) => {
      let appends = 0;
      return async () => (++appends === 1 ? Response.json({ ok: true, seq: 1 }) : second());
    };

    it("stays listed once the append lands", async () => {
      const client = clientFor("chat-steer-listed", {
        fetch: answeringAppends(() => Response.json({ ok: true, seq: 2 })),
      });

      expect(await client.steer(steerMessage("one"))).toBe(true);
      expect(await client.steer(steerMessage("two"))).toBe(true);

      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-one", "steer-two"]);
    });

    it("is dropped, in the commit that says so, when the server closes the session", async () => {
      const client = clientFor("chat-steer-closed", {
        fetch: answeringAppends(() => Response.json({ code: "session_closed" }, { status: 409 })),
      });
      expect(await client.steer(steerMessage("one"))).toBe(true);
      const seen: Array<{ pending: readonly string[]; closed: boolean | undefined }> = [];
      client.subscribe(() => {
        const { pendingSteerIds, persisted } = client.getSnapshot();
        seen.push({ pending: pendingSteerIds, closed: persisted.closed });
      });

      expect(await client.steer(steerMessage("two"))).toBe(false);

      // Listed from the send (the second too), then both dropped with the close, once.
      expect(seen).toEqual([
        { pending: ["steer-one", "steer-two"], closed: undefined },
        { pending: [], closed: true },
      ]);
    });

    it("is dropped when the session is replaced", async () => {
      const client = clientFor("chat-steer-replaced", {
        fetch: answeringAppends(() => Response.json({ ok: true, seq: 2 })),
      });
      expect(await client.steer(steerMessage("one"))).toBe(true);

      client.hydrate({ publicAccessToken: "pat_new" });

      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
    });
  });

  describe("requests per operation, against what AgentChat makes", () => {
    const agentChatFor = (chatId: string) =>
      new AgentChat({ agent: "test-agent", id: chatId, session: {} });
    const asAgentChat = <T>(fn: () => Promise<T>) =>
      apiClientManager.runWithConfig(
        { accessToken: "tr_agent_chat", baseURL: "https://agent-chat.test" },
        fn
      );

    it("makes one append for a steer, as AgentChat does", async () => {
      const { chatId, state } = serve();
      await asAgentChat(() => agentChatFor(chatId).steer("hi"));
      const agentChat = state.requests.splice(0).map(requestLine);

      await clientFor(chatId).steer(steerMessage("hi"));

      expect(agentChat).toEqual([`POST /realtime/v1/sessions/${chatId}/in/append`]);
      expect(state.requests.map(requestLine)).toEqual(agentChat);
    });

    it("makes one append for a stop, as AgentChat does", async () => {
      const { chatId, state } = serve();
      await asAgentChat(() => agentChatFor(chatId).stop());
      const agentChat = state.requests.splice(0).map(requestLine);

      await clientFor(chatId).stop();

      expect(agentChat).toEqual([`POST /realtime/v1/sessions/${chatId}/in/append`]);
      expect(state.requests.map(requestLine)).toEqual(agentChat);
    });

    // Catches: a pin refresh per send or per call. `sessions.start` is the one
    // request that refreshes the stored deployment pin; it goes out on the first
    // start, and a second start (or a concurrent one) reuses it.
    it("starts through one session create however often it is asked, as AgentChat does", async () => {
      const { chatId, state } = serve();
      // The harness answers `sessions.start` in-process; AgentChat's real start goes out.
      __setSessionStartImplForTests(undefined);
      await asAgentChat(async () => {
        const fresh = new AgentChat({ agent: "test-agent", id: chatId });
        await fresh.preload();
        await fresh.preload();
      });
      const agentChatStarts = state.requests.splice(0).map(requestLine);

      const ports = serverSessionPorts({
        taskId: "test-agent",
        accessToken: "tr_a",
        previewBranch: undefined,
        resolveBaseURL: () => "https://a.test",
        fetchOverride: undefined,
        clientData: () => undefined,
        emitEvent: () => {},
      });
      const started = await Promise.all([ports.starter.start(chatId), ports.starter.start(chatId)]);
      await ports.starter.start(chatId);

      expect(agentChatStarts).toEqual(["POST /api/v1/sessions"]);
      expect(state.requests.map(requestLine)).toEqual(agentChatStarts);
      expect(started[0]).toEqual({ publicAccessToken: "", pendingVersion: undefined });
    });

    /** A session create as the network sees it, answered by `sessionResponse`. */
    const scriptCreates = (overrides: Record<string, unknown> = {}) => {
      const bodies: unknown[] = [];
      const { state } = serve({
        sessionCreate: (_attempt, body) => {
          bodies.push(body);
          return sessionResponse(overrides);
        },
      });
      return {
        requests: state.requests,
        bodies,
        /** The create the loopback served, as the network saw it. */
        created: () => ({ ...state.requests[0]!, body: bodies[0] }),
      };
    };

    const startPorts = (options: Partial<Parameters<typeof serverSessionPorts>[0]> = {}) =>
      serverSessionPorts({
        taskId: "test-agent",
        accessToken: "tr_a",
        previewBranch: undefined,
        resolveBaseURL: (ctx) => `https://${ctx.endpoint}.test`,
        fetchOverride: undefined,
        clientData: () => undefined,
        emitEvent: () => {},
        ...options,
      });

    // Catches: a session create that isn't the agent's preload as the captured
    // credential: the wrong task, chat, trigger, tags or client data, another host's
    // endpoint, the key or branch left off, or the server's pending deployment dropped. And the
    // session token the create returns handed on: the client never sends it, and a start
    // installs what this returns, so it would sit in every `persisted` snapshot an app saves.
    it("creates the session as the captured credential, with the agent's preload payload", async () => {
      const creates = scriptCreates({ publicAccessToken: "pat_create", pendingVersion: true });
      const ports = startPorts({ previewBranch: "feature-x", clientData: () => ({ plan: "pro" }) });

      const started = await ports.starter.start("chat-create");

      expect(creates.requests).toHaveLength(1);
      const created = creates.created();
      // One object, so a failure lists every field that is wrong, not the first.
      expect({
        started,
        url: created.url,
        authorization: created.headers.authorization,
        branch: created.headers["x-trigger-branch"],
        body: created.body,
      }).toMatchObject({
        started: { publicAccessToken: "", pendingVersion: true },
        url: "https://in.test/api/v1/sessions",
        authorization: "Bearer tr_a",
        branch: "feature-x",
        body: {
          type: "chat.agent",
          externalId: "chat-create",
          taskIdentifier: "test-agent",
          triggerConfig: {
            basePayload: { trigger: "preload", chatId: "chat-create", metadata: { plan: "pro" } },
            tags: ["chat:chat-create"],
          },
        },
      });
    });

    it("creates the session with no metadata and no branch header when the client has neither", async () => {
      const creates = scriptCreates();

      await startPorts().starter.start("chat-bare");

      expect(creates.created().headers).not.toHaveProperty("x-trigger-branch");
      const body = creates.created().body as { triggerConfig: { basePayload: object } };
      expect(body.triggerConfig.basePayload).toEqual({ trigger: "preload", chatId: "chat-bare" });
    });

    // Catches: a create that leaves out the caller's trigger config. The webapp replaces a
    // session's whole stored config with each create's, so a create without the machine,
    // max duration or idle timeout wipes what the browser's create stored.
    it("sends the caller's trigger config in the create, as AgentChat's start does", async () => {
      const creates = scriptCreates();
      const triggerConfig = {
        basePayload: { trigger: "submit-message" as const, custom: "kept" },
        machine: "large-1x" as const,
        queue: "chat-queue",
        concurrencyKey: "tenant-1",
        tags: ["tenant:1"],
        maxAttempts: 2,
        maxDuration: 600,
        region: "eu-central-1",
        lockToVersion: "20260101.1",
        ttl: "1h",
        idleTimeoutInSeconds: 90,
      };

      await startPorts({ triggerConfig, clientData: () => ({ plan: "pro" }) }).starter.start(
        "chat-config"
      );

      const body = creates.created().body as { triggerConfig: Record<string, unknown> };
      expect(body.triggerConfig).toEqual({
        // The chat's own id, the client data and `preload` win over the caller's payload.
        basePayload: {
          trigger: "submit-message",
          custom: "kept",
          chatId: "chat-config",
          metadata: { plan: "pro" },
        },
        machine: "large-1x",
        queue: "chat-queue",
        concurrencyKey: "tenant-1",
        tags: ["chat:chat-config", "tenant:1"],
        maxAttempts: 2,
        maxDuration: 600,
        region: "eu-central-1",
        lockToVersion: "20260101.1",
        ttl: "1h",
        idleTimeoutInSeconds: 90,
      });
    });

    // Catches: a create without the deployment pin. Skew protection reads it from the
    // stored config, and the create is the one request that refreshes it; every create
    // leaving the SDK resolves it from the caller's environment (`withResolvedExternalDeploymentId`).
    describe("the deployment pin", () => {
      const pinSentBy = async (
        options: Partial<Parameters<typeof serverSessionPorts>[0]>,
        chatId: string
      ) => {
        const creates = scriptCreates();
        await startPorts(options).starter.start(chatId);
        const body = creates.created().body as { triggerConfig: { externalDeploymentId?: string } };
        return body.triggerConfig;
      };

      it("sends an explicit pin", async () => {
        expect(
          await pinSentBy(
            { triggerConfig: { basePayload: {}, externalDeploymentId: "release-7" } },
            "chat-pin"
          )
        ).toMatchObject({ externalDeploymentId: "release-7" });
      });

      it("resolves the pin from the environment when none is given, as AgentChat does", async () => {
        const sent = await withEnv("TRIGGER_EXTERNAL_DEPLOYMENT_ID", "env-release", () =>
          pinSentBy({}, "chat-pin-env")
        );
        expect(sent).toMatchObject({ externalDeploymentId: "env-release" });
      });

      it("sends no pin when the caller opted out with null, whatever the environment says", async () => {
        const sent = await withEnv("TRIGGER_EXTERNAL_DEPLOYMENT_ID", "env-release", () =>
          pinSentBy(
            { triggerConfig: { basePayload: {}, externalDeploymentId: null } },
            "chat-pin-null"
          )
        );
        expect(sent).not.toHaveProperty("externalDeploymentId");
      });
    });

    // Catches: a failed start kept in the memo: every later start would replay the
    // same rejection and the session could never be started by this client.
    it("retries a start that failed, then reuses the one that worked", async () => {
      const { state } = serve({
        // A 400 is not retried by the API client, so the first create fails outright.
        sessionCreate: (attempt) =>
          attempt === 1
            ? Response.json({ error: "bad" }, { status: 400 })
            : sessionResponse({ publicAccessToken: "pat_retry" }),
      });
      const ports = startPorts();

      await expect(ports.starter.start("chat-start-retry")).rejects.toThrow();
      const second = await ports.starter.start("chat-start-retry");
      await ports.starter.start("chat-start-retry");

      expect(second).toEqual({ publicAccessToken: "", pendingVersion: undefined });
      expect(state.requests.map(requestLine)).toEqual([
        "POST /api/v1/sessions",
        "POST /api/v1/sessions",
      ]);
    });
  });

  // Catches: a timer, listener or open connection left by the client's commands.
  // The server host has no wake or tab listeners, and a command ends with its request.
  // No agent runs behind the append: a harness boots timers of its own at times of its own.
  it("leaves no open handle behind its commands", async () => {
    const client = clientFor("chat-handles", {
      fetch: async () => Response.json({ ok: true, seq: 1 }),
    });
    const before = process.getActiveResourcesInfo().sort();

    expect(await client.steer(steerMessage("one"))).toBe(true);
    expect(await client.stop()).toBe(true);

    expect(process.getActiveResourcesInfo().sort()).toEqual(before);
  });
});

/**
 * What the server ports send on `.out`, checked at the port: the `fetch` a read goes
 * through and the records reader, against a scripted `fetch` (the network boundary)
 * or the shared loopback. A caller's headers, a `Request`'s own, and the session
 * token a stream carried in must never decide who a `.out` request is made as.
 */
describe("server ports on .out", () => {
  const ctx = { endpoint: "out" as const, chatId: "chat-out" };
  const FOREIGN = "Bearer tr_foreign";

  const portsFor = (options: Partial<Parameters<typeof serverSessionPorts>[0]> = {}) =>
    serverSessionPorts({
      taskId: "test-agent",
      accessToken: "tr_a",
      previewBranch: "feature-x",
      resolveBaseURL: () => "https://a.test",
      fetchOverride: undefined,
      clientData: () => undefined,
      emitEvent: () => {},
      ...options,
    });

  /** What a `fetch` was called with, as the request the network would see. */
  type Seen = { url: string; headers: Headers };
  const seen = (input: string | URL | Request, init?: RequestInit): Seen => {
    const effective = new Request(input, init);
    return { url: effective.url, headers: effective.headers };
  };

  let restoreFetch: () => void = () => {};
  // Not the loopback: it reads `init.headers` and a string url only, and this case is a
  // `Request` input whose own headers and url are what the global `fetch` must see.
  const scriptGlobalFetch = () => {
    const calls: Seen[] = [];
    const original = global.fetch;
    global.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push(seen(input, init));
      return new Response("ok");
    }) as typeof fetch;
    restoreFetch = () => {
      global.fetch = original;
    };
    return calls;
  };

  afterEach(() => {
    restoreFetch();
    restoreFetch = () => {};
  });

  // Catches: a caller's `Authorization` or a run's own credential labels reaching the
  // server through the app's `fetch` override: the override must see the captured
  // credential and branch only.
  it("hands an app fetch override the captured credential and branch, and no label, for a string input", async () => {
    const calls: { url: string; headers: Headers }[] = [];
    const ports = portsFor({
      fetchOverride: async (url, init) => {
        calls.push({ url, headers: new Headers(init.headers) });
        return new Response("ok");
      },
    });

    await ports.fetchClient(ctx)("https://a.test/out", {
      headers: {
        Authorization: FOREIGN,
        "x-trigger-branch": "foreign-branch",
        [SDK_CREDENTIAL_OPERATION_HEADER]: "stream.read",
        [SDK_CREDENTIAL_REASON_HEADER]: "refreshed",
        "Last-Event-ID": "7",
      },
    });

    expect(calls).toHaveLength(1);
    const { headers } = calls[0]!;
    expect(headers.get("Authorization")).toBe("Bearer tr_a");
    expect(headers.get("x-trigger-branch")).toBe("feature-x");
    expect(headers.has(SDK_CREDENTIAL_OPERATION_HEADER)).toBe(false);
    expect(headers.has(SDK_CREDENTIAL_REASON_HEADER)).toBe(false);
    // What the caller asked for besides the credential is kept.
    expect(headers.get("Last-Event-ID")).toBe("7");
  });

  // Catches: a `Request` input keeping the headers it was built with: another
  // client's `Authorization` must be replaced, and its url and method carried over.
  it("replaces another client's Authorization on a Request input through an override", async () => {
    const calls: { url: string; method: string | undefined; headers: Headers }[] = [];
    const ports = portsFor({
      fetchOverride: async (url, init) => {
        calls.push({ url, method: init.method, headers: new Headers(init.headers) });
        return new Response("ok");
      },
    });

    await ports.fetchClient(ctx)(
      new Request("https://a.test/out", {
        headers: { Authorization: FOREIGN, [SDK_CREDENTIAL_OPERATION_HEADER]: "stream.read" },
      })
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://a.test/out");
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers.get("Authorization")).toBe("Bearer tr_a");
    expect(calls[0]!.headers.get("x-trigger-branch")).toBe("feature-x");
    expect(calls[0]!.headers.has(SDK_CREDENTIAL_OPERATION_HEADER)).toBe(false);
  });

  it("replaces another client's Authorization on a Request input through the global fetch", async () => {
    const calls = scriptGlobalFetch();

    await portsFor().fetchClient(ctx)(
      new Request("https://a.test/out", {
        headers: { Authorization: FOREIGN, [SDK_CREDENTIAL_REASON_HEADER]: "refreshed" },
      })
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://a.test/out");
    expect(calls[0]!.headers.get("Authorization")).toBe("Bearer tr_a");
    expect(calls[0]!.headers.get("x-trigger-branch")).toBe("feature-x");
    expect(calls[0]!.headers.has(SDK_CREDENTIAL_REASON_HEADER)).toBe(false);
  });

  // Catches: the override losing what a read is made with besides the credential: the
  // method and abort signal of a string or URL input, and the endpoint it is told.
  it("keeps the caller's method and signal on a string and a URL input, and tells the override the endpoint", async () => {
    const calls: { url: string; init: RequestInit; ctx: unknown }[] = [];
    const ports = portsFor({
      fetchOverride: async (url, init, ctxSeen) => {
        calls.push({ url, init, ctx: ctxSeen });
        return new Response("ok");
      },
    });
    const controller = new AbortController();
    const through = ports.fetchClient(ctx);

    await through("https://a.test/string", { method: "POST", signal: controller.signal });
    await through(new URL("https://a.test/url"), { method: "POST", signal: controller.signal });

    expect(calls.map((call) => [call.url, call.init.method, call.init.signal, call.ctx])).toEqual([
      ["https://a.test/string", "POST", controller.signal, ctx],
      ["https://a.test/url", "POST", controller.signal, ctx],
    ]);
  });

  // Catches: a Request's own headers and signal dropped, or its headers winning over
  // the init the caller laid over it.
  it("keeps a Request's headers and signal, and lets the init laid over it win", async () => {
    const calls: RequestInit[] = [];
    const ports = portsFor({
      fetchOverride: async (_url, init) => {
        calls.push(init);
        return new Response("ok");
      },
    });
    const controller = new AbortController();
    const request = () =>
      new Request("https://a.test/out", {
        headers: { "Last-Event-ID": "7" },
        signal: controller.signal,
      });

    await ports.fetchClient(ctx)(request());
    await ports.fetchClient(ctx)(request(), { headers: { "Last-Event-ID": "9" } });

    expect(calls.map((init) => new Headers(init.headers).get("Last-Event-ID"))).toEqual(["7", "9"]);
    expect(calls[0]!.signal?.aborted).toBe(false);
    controller.abort();
    expect(calls[0]!.signal?.aborted).toBe(true);
  });

  describe("records pages", () => {
    let harness: MockChatAgentHarness | undefined;

    // Awaited, so a harness never outlives its case.
    afterEach(async () => {
      restoreFetch();
      restoreFetch = () => {};
      await harness?.close();
      harness = undefined;
    });

    const serveRecords = (options: Parameters<typeof loopback>[1] = {}) => {
      const agent = replyingAgent();
      harness = mockChatAgent(agent, { chatId: `chat-${agent.id}` });
      const served = loopback(harness, options);
      restoreFetch = served.restore;
      return served.state;
    };

    const readPage = (
      ports: ReturnType<typeof portsFor>,
      renewals: { count: number } = { count: 0 }
    ) =>
      ports.endpoint.outRecordsReader(ctx.chatId)({
        afterEventId: undefined,
        token: "pat_session",
        signal: new AbortController().signal,
        renewToken: async () => {
          renewals.count++;
          return "pat_renewed";
        },
      });

    // Catches: the session token the caller's state carries (or a renewed one) being
    // sent on a page: only the captured credential may be.
    it("sends the captured credential on a page, never the session token", async () => {
      const state = serveRecords();
      const renewals = { count: 0 };

      await readPage(portsFor(), renewals);

      expect(state.requests.map(requestLine)).toEqual([
        `GET /realtime/v1/sessions/${ctx.chatId}/out/records`,
      ]);
      expect(state.requests[0]!.headers.authorization).toBe("Bearer tr_a");
      // The audit context reads it, as for the browser reader and `AgentChat`.
      expect(state.requests[0]!.headers["x-trigger-source"]).toBe("sdk");
      expect(JSON.stringify(state.requests)).not.toContain("pat_");
      expect(renewals.count).toBe(0);
    });

    // Catches: a page read around the app's `fetch` override, from the wrong cursor, or
    // from a host resolved for another endpoint.
    it("reads a page through the app's override, from the cursor it was given", async () => {
      const state = serveRecords();
      const overridden: unknown[] = [];
      const asked: string[] = [];
      const ports = portsFor({
        resolveBaseURL: (ctxAsked) => {
          asked.push(ctxAsked.endpoint);
          return "https://a.test";
        },
        fetchOverride: (url, init, ctxSeen) => {
          overridden.push(ctxSeen);
          return fetch(url, init);
        },
      });

      await ports.endpoint.outRecordsReader(ctx.chatId)({
        afterEventId: "5",
        token: "pat_session",
        signal: new AbortController().signal,
        renewToken: async () => undefined,
      });

      expect(state.requests.map((request) => request.url)).toEqual([
        `https://a.test/realtime/v1/sessions/${ctx.chatId}/out/records?afterEventId=5`,
      ]);
      expect(overridden).toEqual([ctx]);
      expect(asked).toEqual(["out"]);
    });

    // Catches: a host ending in `/` reaching a page as `//realtime/…` (a 404 on the webapp's
    // realtime routes). The create is trimmed by `ApiClient` already; it is listed so a
    // change of who builds that URL keeps it single-slash too.
    it("reads a page and creates the session on single-slash paths from a host ending in /", async () => {
      const state = serveRecords();
      const ports = portsFor({ resolveBaseURL: () => "https://a.test/" });

      await ports.starter.start(ctx.chatId);
      await readPage(ports);

      expect(state.requests.map((request) => request.url)).toEqual([
        "https://a.test/api/v1/sessions",
        `https://a.test/realtime/v1/sessions/${ctx.chatId}/out/records`,
      ]);
    });

    // Catches: a refused page renewing and retrying, with a token the client was
    // never given: the credential is fixed, so the refusal is the answer.
    it.each([401, 403])(
      "makes one request for a page refused with %i, and no renewal",
      async (status) => {
        const state = serveRecords({ recordsStatus: status });
        const renewals = { count: 0 };

        await expect(readPage(portsFor(), renewals)).rejects.toThrow();

        expect(state.requests.map(requestLine)).toEqual([
          `GET /realtime/v1/sessions/${ctx.chatId}/out/records`,
        ]);
        expect(renewals.count).toBe(0);
      }
    );
  });
});

/**
 * What an append resolves to, checked at the port against a scripted `fetch`: the
 * append the browser and server ports share.
 */
describe("server ports on .in", () => {
  const appendWith = async (answer: () => Response, keys: (string | null)[] = []) => {
    const ports = serverSessionPorts({
      taskId: "test-agent",
      accessToken: "tr_a",
      previewBranch: undefined,
      resolveBaseURL: () => "https://a.test",
      fetchOverride: async (_url, init) => {
        keys.push(new Headers(init.headers).get("x-part-id"));
        return answer();
      },
      clientData: () => undefined,
      emitEvent: () => {},
    });
    return ports.endpoint.appendInput({ chatId: "chat-in", token: "", body: "{}" });
  };

  // Catches: an append with no key of its own sharing one with the next: a retry would
  // be taken for a repeat and the record dropped.
  it("gives an append a key of its own when the caller gave none", async () => {
    const keys: (string | null)[] = [];
    await appendWith(() => Response.json({ ok: true }), keys);
    await appendWith(() => Response.json({ ok: true }), keys);

    expect(keys.every((key) => typeof key === "string" && key.length > 0)).toBe(true);
    expect(new Set(keys).size).toBe(2);
  });

  // Catches: the seq the server gave lost, or a body that isn't JSON (an older webapp)
  // failing an append that landed.
  it("resolves to the seq the server gave, or to none when the body is not JSON", async () => {
    expect(await appendWith(() => Response.json({ ok: true, seq: 7 }))).toBe(7);
    expect(await appendWith(() => new Response("ok"))).toBeUndefined();
  });

  // Catches: a refusal whose body can't be read losing its status: the caller
  // classifies a refusal by it.
  it("rejects with the status of a refusal whose body cannot be read", async () => {
    const unreadable = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("body lost"));
          },
        }),
        { status: 503 }
      );

    await expect(appendWith(unreadable)).rejects.toMatchObject({
      name: "TriggerApiError",
      status: 503,
    });
  });
});
