import {
  mockChatAgent,
  type MockChatAgentHarness,
  type TestOutRecord,
} from "../src/v3/test/index.js";

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { streamText, type UIMessageChunk } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { chat } from "../src/v3/ai.js";
import { TriggerChatTransport, type ChatSessionPersistedState } from "../src/v3/chat.js";

/**
 * A real `TriggerChatTransport` against the real `chat.agent` runtime (the
 * in-process harness), joined by a loopback that serves `.in` / `.out` the way
 * the server does, as `chat-transport-agent.test.ts` does.
 */

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

function lastUserText(prompt: unknown): string {
  const msgs = Array.isArray(prompt) ? prompt : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i] as { role?: string; content?: unknown };
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return (m.content as Array<{ text?: string }>).map((p) => p?.text ?? "").join("");
    }
  }
  return "";
}

const userMessage = (text: string, id: string) => ({
  id,
  role: "user" as const,
  parts: [{ type: "text" as const, text }],
});

let agentSeq = 0;

/**
 * An agent that answers `a:<message>` `b:<message>` `c:<message>` as three
 * deltas, holding back the last two until the message's gate opens.
 */
function threePartAgent() {
  const gates = new Map<string, Promise<void>>();
  const gate = (text: string) => {
    let open!: () => void;
    gates.set(
      text,
      new Promise<void>((resolve) => {
        open = resolve;
      })
    );
    return open;
  };
  const model = new MockLanguageModelV3({
    doStream: async ({ prompt }) => {
      const text = lastUserText(prompt);
      return {
        stream: new ReadableStream<LanguageModelV3StreamPart>({
          async start(controller) {
            controller.enqueue({ type: "text-start", id: "t1" });
            controller.enqueue({ type: "text-delta", id: "t1", delta: `a:${text}` });
            await gates.get(text);
            controller.enqueue({ type: "text-delta", id: "t1", delta: `b:${text}` });
            controller.enqueue({ type: "text-delta", id: "t1", delta: `c:${text}` });
            controller.enqueue({ type: "text-end", id: "t1" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: USAGE,
            });
            controller.close();
          },
        }),
      };
    },
  });
  const agent = chat.agent({
    id: `chat-session-client.${agentSeq++}`,
    run: async ({ messages, signal }) => streamText({ model, messages, abortSignal: signal }),
  });
  return { agent, gate };
}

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
  global.fetch = (async (url: string | URL, init?: RequestInit) => {
    const urlStr = typeof url === "string" ? url : url.toString();
    if (urlStr.endsWith("/in/append")) {
      appendAuthorizations.push(new Headers(init?.headers).get("Authorization"));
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
  return { restore: () => (global.fetch = original), appendAuthorizations };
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
    return { h: harness, appendAuthorizations: served.appendAuthorizations };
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
    const { agent, gate } = threePartAgent();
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
        const { agent } = threePartAgent();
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
        const { agent } = threePartAgent();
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
          id: `chat-session-client.action.${agentSeq++}`,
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
        const { agent } = threePartAgent();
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
