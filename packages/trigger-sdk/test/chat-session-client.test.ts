import {
  mockChatAgent,
  type MockChatAgentHarness,
  type TestOutRecord,
} from "../src/v3/test/index.js";

import type { UIMessageChunk } from "ai";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { chat } from "../src/v3/ai.js";
import type { ChatSessionClient, SessionCommandHost } from "../src/v3/chat-session.js";
import {
  TriggerChatTransport,
  type ChatSessionPersistedState,
  type ChatTaskWirePayload,
  type ChatTransportEvent,
} from "../src/v3/chat.js";
import { threePartAgent } from "./helpers/three-part-agent.js";

/**
 * A real `TriggerChatTransport` against the real `chat.agent` runtime (the
 * in-process harness), joined by a loopback that serves `.in` / `.out` the way
 * the server does, as `chat-transport-agent.test.ts` does.
 */

const userMessage = (text: string, id: string) => ({
  id,
  role: "user" as const,
  parts: [{ type: "text" as const, text }],
});

let actionAgentSeq = 0;

const wireRecord = (record: TestOutRecord) =>
  record.headers.length > 0
    ? {
        body: "",
        seq_num: record.seqNum,
        timestamp: 1700000000000 + record.seqNum,
        headers: record.headers,
      }
    : {
        body: JSON.stringify({ data: record.chunk, id: `p-${record.seqNum}` }),
        seq_num: record.seqNum,
        timestamp: 1700000000000 + record.seqNum,
        headers: [],
      };

/** Serves the session endpoints the transport calls from the harness. */
function loopback(harness: MockChatAgentHarness) {
  let nextSeq = 1;
  const original = global.fetch;
  /** The `Authorization` header of each `.in` append, in order. */
  const appendAuthorizations: Array<string | null> = [];
  /** The parsed body of each `.in` append, in order. */
  const appendBodies: unknown[] = [];
  global.fetch = (async (url: string | URL, init?: RequestInit) => {
    const urlStr = typeof url === "string" ? url : url.toString();
    if (urlStr.endsWith("/in/append")) {
      appendAuthorizations.push(new Headers(init?.headers).get("Authorization"));
      appendBodies.push(JSON.parse(String(init?.body)));
      const seq = nextSeq++;
      await harness.deliverInput(JSON.parse(String(init?.body)), seq);
      return Response.json({ ok: true, seq });
    }
    if (urlStr.includes("/out/records")) {
      const after = Number(new URL(urlStr).searchParams.get("afterEventId") ?? 0);
      return Response.json({
        records: harness.outRecords
          .filter((r) => r.seqNum > after)
          .map((r) => ({
            data: r.headers.length > 0 ? "" : r.chunk,
            id: String(r.seqNum),
            seqNum: r.seqNum,
            ...(r.headers.length > 0 ? { headers: r.headers } : {}),
          })),
      });
    }
    if (urlStr.endsWith("/out")) {
      const after = Number(new Headers(init?.headers).get("Last-Event-ID") ?? 0);
      let sent = after;
      let off: (() => void) | undefined;
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const flush = () => {
            const fresh = harness.outRecords.filter((r) => r.seqNum > sent);
            if (fresh.length === 0) return;
            sent = fresh.at(-1)!.seqNum;
            controller.enqueue(
              encoder.encode(
                `event: batch\ndata: ${JSON.stringify({ records: fresh.map(wireRecord) })}\n\n`
              )
            );
          };
          flush();
          off = harness.onOutRecord(flush);
          init?.signal?.addEventListener(
            "abort",
            () => {
              off?.();
              const err = new Error("aborted");
              err.name = "AbortError";
              try {
                controller.error(err);
              } catch {
                /* already closed */
              }
            },
            { once: true }
          );
        },
        cancel: () => off?.(),
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream", "X-Stream-Version": "v2" },
      });
    }
    throw new Error(`Unexpected URL: ${urlStr}`);
  }) as typeof fetch;
  return { restore: () => (global.fetch = original), appendAuthorizations, appendBodies };
}

/** Reads text deltas until one starts with `prefix`, failing if none comes within `ms`. */
async function readUntilDelta(
  reader: ReadableStreamDefaultReader<UIMessageChunk>,
  prefix: string,
  ms = 2_000
): Promise<string[]> {
  const seen: string[] = [];
  while (!seen.some((d) => d.startsWith(prefix))) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = await Promise.race([
      reader.read(),
      new Promise<"idle">((r) => {
        timer = setTimeout(() => r("idle"), ms);
      }),
    ]).finally(() => clearTimeout(timer));
    if (next === "idle" || next.done)
      throw new Error(`no "${prefix}" output before the turn ended`);
    if (next.value.type === "text-delta") seen.push(next.value.delta);
  }
  return seen;
}

describe("TriggerChatTransport's session client", () => {
  let restore: () => void = () => {};
  let harness: MockChatAgentHarness | undefined;

  afterEach(async () => {
    restore();
    restore = () => {};
    await harness?.close();
    harness = undefined;
  });

  const start = (agent: { id: string }) => {
    harness = mockChatAgent(agent, { chatId: `chat-${agent.id}` });
    const served = loopback(harness);
    restore = served.restore;
    return {
      h: harness,
      appendAuthorizations: served.appendAuthorizations,
      appendBodies: served.appendBodies,
    };
  };

  const clientOf = (transport: TriggerChatTransport, chatId: string) =>
    (
      transport as unknown as {
        sessions: Map<string, ChatSessionClient<SessionCommandHost>>;
      }
    ).sessions.get(chatId)!;

  const textDeltas = async (stream: ReadableStream<UIMessageChunk>) => {
    const deltas: string[] = [];
    const reader = stream.getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      if (r.value.type === "text-delta") deltas.push(r.value.delta);
    }
    return deltas;
  };

  const transportFor = (chatId: string) =>
    new TriggerChatTransport({
      task: "test-agent",
      accessToken: () => "pat_test",
      sessions: { [chatId]: { publicAccessToken: "pat_test" } },
    });

  const send = (transport: TriggerChatTransport, chatId: string, text: string) =>
    transport.sendMessages({
      trigger: "submit-message",
      chatId,
      messageId: undefined,
      messages: [userMessage(text, `u-${text}`)],
      abortSignal: undefined,
    });

  // Catches: per-chunk re-renders. A session client that replaced its snapshot on
  // every record would make each view bound to it re-render once per chunk; the
  // snapshot changes only where the transport reports a session change.
  it("keeps a session client's snapshot across one turn's chunks and replaces it when the turn ends", async () => {
    const { agent, gate } = threePartAgent("chat-session-client");
    const open = gate("one");
    const { h } = start(agent);
    const transport = transportFor(h.chatId);
    const client = (
      transport as unknown as {
        sessions: Map<
          string,
          {
            getSnapshot(): { persisted: ChatSessionPersistedState };
            subscribe(cb: () => void): () => void;
          }
        >;
      }
    ).sessions.get(h.chatId)!;
    let changes = 0;
    client.subscribe(() => changes++);

    const stream = await send(transport, h.chatId, "one");
    const reader = stream.getReader();
    await readUntilDelta(reader, "a:");
    const midTurn = client.getSnapshot();
    const changesMidTurn = changes;
    expect(midTurn.persisted.isStreaming).toBe(true);

    open();
    expect(await readUntilDelta(reader, "c:")).toEqual(["b:one", "c:one"]);

    expect(client.getSnapshot()).toBe(midTurn);
    expect(changes).toBe(changesMidTurn);

    for (let r = await reader.read(); !r.done; r = await reader.read());
    expect(client.getSnapshot()).not.toBe(midTurn);
    expect(client.getSnapshot().persisted.isStreaming).toBe(false);
  });

  // Catches: the client's `send` and the transport's send drifting apart. Given the payload
  // the transport's send appended, with only the message swapped, the client's send makes the
  // same append (envelope and credential), emits the same events and streams its reply.
  it("client.send makes the append and events the transport's send makes for the same payload", async () => {
    const { agent } = threePartAgent("chat-session-client");
    const { h, appendBodies, appendAuthorizations } = start(agent);
    const events: ChatTransportEvent[] = [];
    const transport = new TriggerChatTransport({
      task: "test-agent",
      accessToken: () => "pat_test",
      sessions: { [h.chatId]: { publicAccessToken: "pat_test" } },
      onEvent: (event) => events.push(event),
    });

    const viaTransport = await textDeltas(await send(transport, h.chatId, "one"));
    const transportEvents = events.splice(0).map((event) => event.type);
    const [transportAppend] = appendBodies as Array<{ kind: string; payload: ChatTaskWirePayload }>;
    const second = userMessage("two", "u-two");
    const viaClient = await textDeltas(
      await clientOf(transport, h.chatId).send({
        source: "submit-message",
        content: () => ({
          wirePayload: { ...transportAppend!.payload, message: second },
          eventExtras: { messageId: second.id },
        }),
        abortSignal: undefined,
      })
    );

    expect(viaTransport).toEqual(["a:one", "b:one", "c:one"]);
    expect(viaClient).toEqual(["a:two", "b:two", "c:two"]);
    expect(appendBodies[1]).toEqual({
      ...transportAppend,
      payload: { ...transportAppend!.payload, message: second },
    });
    expect(appendAuthorizations).toEqual(["Bearer pat_test", "Bearer pat_test"]);
    expect(events.map((event) => event.type)).toEqual(transportEvents);
  });

  // Catches: a closed chat still holding this tab's claim, which leaves the chat read-only
  // in every other tab until this one is closed.
  it("a close releases this tab's claim on the chat", () => {
    const transport = new TriggerChatTransport({
      task: "test-agent",
      accessToken: () => "pat_test",
      sessions: { c1: { publicAccessToken: "pat_test" } },
      multiTab: true,
    });
    try {
      (transport as unknown as { coordinator: { claim(chatId: string): void } }).coordinator.claim(
        "c1"
      );
      expect(transport.hasClaim("c1")).toBe(true);

      clientOf(transport, "c1").markClosed("done", "append");

      expect(transport.hasClaim("c1")).toBe(false);
    } finally {
      transport.dispose();
    }
  });

  // An app that reconciles sessions in `onSessionChange` can call `setSession` from there.
  // Catches: install returning the live state after onSessionChange swapped it, so start()
  // and a first send used the app's replacement token. The replacement stays current.
  describe("when onSessionChange replaces the session as one is installed", () => {
    const REPLACEMENT: ChatSessionPersistedState = {
      publicAccessToken: "pat_replacement",
      lastEventId: "9",
    };

    const cases = [
      { name: "a new client started by startSession", viaStartSession: true, hydrated: false },
      { name: "a new client created from accessToken", viaStartSession: false, hydrated: false },
      { name: "a hydrated client started by startSession", viaStartSession: true, hydrated: true },
      {
        name: "a hydrated client created from accessToken",
        viaStartSession: false,
        hydrated: true,
      },
    ];

    const swappingTransport = (chatId: string, c: (typeof cases)[number]) => {
      let swapped = false;
      const transport: TriggerChatTransport = new TriggerChatTransport({
        task: "test-agent",
        accessToken: () => "pat_accessed",
        ...(c.viaStartSession
          ? { startSession: async () => ({ publicAccessToken: "pat_started" }) }
          : {}),
        // A hydrated client that holds no token yet, so installing hydrates it.
        ...(c.hydrated ? { sessions: { [chatId]: { publicAccessToken: "" } } } : {}),
        onSessionChange: (id) => {
          if (swapped) return;
          swapped = true;
          transport.setSession(id, REPLACEMENT);
        },
      });
      return transport;
    };

    const installedToken = (c: (typeof cases)[number]) =>
      c.viaStartSession ? "pat_started" : "pat_accessed";

    it.each(cases.filter((c) => c.viaStartSession))(
      "start() resolves to the session it installed, not the replacement ($name)",
      async (c) => {
        const { agent } = threePartAgent("chat-session-client");
        const { h } = start(agent);
        const transport = swappingTransport(h.chatId, c);

        const started = await transport.start(h.chatId);

        expect(started.publicAccessToken).toBe("pat_started");
        expect(transport.getSession(h.chatId)?.publicAccessToken).toBe("pat_replacement");
      }
    );

    it.each(cases.filter((c) => c.viaStartSession))(
      "a start that joins a preload in flight resolves to the session it installed ($name)",
      async (c) => {
        const { agent } = threePartAgent("chat-session-client");
        const { h } = start(agent);
        const transport = swappingTransport(h.chatId, c);

        const [, joined] = await Promise.all([
          transport.preload(h.chatId),
          transport.start(h.chatId),
        ]);

        expect(joined.publicAccessToken).toBe("pat_started");
        expect(transport.getSession(h.chatId)?.publicAccessToken).toBe("pat_replacement");
      }
    );

    it.each(cases)(
      "a first action appends with the token it installed, not the replacement's ($name)",
      async (c) => {
        const agent = chat.agent({
          id: `chat-session-client.action.${actionAgentSeq++}`,
          actionSchema: z.object({ type: z.literal("note") }),
          onAction: async () => {},
          run: async () => {},
        });
        const { h, appendAuthorizations } = start(agent);
        const transport = swappingTransport(h.chatId, c);

        const stream = await transport.sendAction(h.chatId, { type: "note" });
        await stream.cancel();

        expect(appendAuthorizations).toEqual([`Bearer ${installedToken(c)}`]);
        expect(transport.getSession(h.chatId)?.publicAccessToken).toBe("pat_replacement");
      }
    );

    it.each(cases)(
      "a first send appends with the token it installed, not the replacement's ($name)",
      async (c) => {
        const { agent } = threePartAgent("chat-session-client");
        const { h, appendAuthorizations } = start(agent);
        const transport = swappingTransport(h.chatId, c);

        const stream = await send(transport, h.chatId, "one");
        await stream.cancel();

        expect(appendAuthorizations).toEqual([`Bearer ${installedToken(c)}`]);
        expect(transport.getSession(h.chatId)?.publicAccessToken).toBe("pat_replacement");
      }
    );
  });
});
