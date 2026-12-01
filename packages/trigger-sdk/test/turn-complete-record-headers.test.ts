// What the turn-complete record on `.out` carries, and what a transport does
// with a token it finds on the stream (it never takes one).
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { generateJWT } from "@trigger.dev/core/v3";
import { simulateReadableStream, streamText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chat } from "../src/v3/ai.js";
import { TriggerChatTransport } from "../src/v3/chat.js";
import { mockChatAgent, type MockChatAgentHarness } from "../src/v3/test/index.js";

const API = "https://api.turn-records.local";
const PROXY =
  "https://dashboard.turn-records.local/resources/orgs/o/projects/p/env/dev/dashboard-agent/in";
const ENV_SECRET = "tr_dev_turn_records_secret";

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
    if (Array.isArray(m.content))
      return (m.content as Array<{ text?: string }>).map((p) => p?.text ?? "").join("");
  }
  return "";
}

let seq = 0;
function echoAgent() {
  const model = new MockLanguageModelV3({
    doStream: async ({ prompt }) => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: `answer:${lastUserText(prompt)}` },
          { type: "text-end", id: "t1" },
          { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: USAGE },
        ] as LanguageModelV3StreamPart[],
      }),
    }),
  });
  return chat.agent({
    id: `turn-records.${seq++}`,
    run: async ({ messages, signal }) => streamText({ model, messages, abortSignal: signal }),
  });
}

const userMessage = (text: string, id: string) => ({
  id,
  role: "user" as const,
  parts: [{ type: "text" as const, text }],
});

function claims(token: string): { scopes: string[]; iat: number; exp: number; pub: boolean } {
  return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString());
}

const header = (headers: ReadonlyArray<readonly [string, string]>, name: string) =>
  headers.find(([k]) => k === name)?.[1];

const isTurnComplete = (headers: ReadonlyArray<readonly [string, string]>) =>
  header(headers, "trigger-control") === "turn-complete";

/**
 * Serves the endpoints the agent and the transport call. `/api/v1/auth/public-tokens`
 * signs exactly what was asked for, as `handlePublicTokenRequest` does for an
 * environment secret key (scopes passed through, `pub: true`).
 */
function loopback(
  harness: MockChatAgentHarness,
  extraBoundaryHeaders: Array<[string, string]> = []
) {
  let nextSeq = 1;
  const mintRequests: Array<{ scopes: string[]; expirationTime?: string }> = [];
  const original = global.fetch;
  global.fetch = (async (url: string | URL, init?: RequestInit) => {
    const urlStr = typeof url === "string" ? url : url.toString();
    if (urlStr === `${API}/api/v1/auth/public-tokens`) {
      const body = JSON.parse(String(init?.body));
      mintRequests.push(body);
      const token = await generateJWT({
        secretKey: ENV_SECRET,
        payload: { sub: "env_turn_records", pub: true, scopes: body.scopes },
        expirationTime: body.expirationTime ?? "15m",
      });
      return Response.json({ token });
    }
    if (urlStr.endsWith("/in/append")) {
      const s = nextSeq++;
      await harness.deliverInput(JSON.parse(String(init?.body)), s);
      return Response.json({ ok: true, seq: s });
    }
    if (urlStr.includes("/out/records")) {
      return Response.json({ records: [] });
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
            const records = fresh.map((r) =>
              r.headers.length > 0
                ? {
                    body: "",
                    seq_num: r.seqNum,
                    timestamp: 1,
                    headers: isTurnComplete(r.headers)
                      ? [...r.headers, ...extraBoundaryHeaders]
                      : r.headers,
                  }
                : {
                    body: JSON.stringify({ data: r.chunk, id: `p-${r.seqNum}` }),
                    seq_num: r.seqNum,
                    timestamp: 1,
                    headers: [],
                  }
            );
            controller.enqueue(
              encoder.encode(`event: batch\ndata: ${JSON.stringify({ records })}\n\n`)
            );
          };
          flush();
          off = harness.onOutRecord(flush);
          init?.signal?.addEventListener(
            "abort",
            () => {
              off?.();
              try {
                controller.close();
              } catch {
                /* closed */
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
  return { mintRequests, restore: () => (global.fetch = original) };
}

async function drain(stream: ReadableStream<unknown>) {
  for await (const _ of stream as unknown as AsyncIterable<unknown>) {
    /* read to the end */
  }
}

describe("turn-complete public-access-token", () => {
  let restore = () => {};
  let harness: MockChatAgentHarness | undefined;

  beforeEach(() => {
    vi.stubEnv("TRIGGER_API_URL", API);
    vi.stubEnv("TRIGGER_SECRET_KEY", ENV_SECRET);
  });

  afterEach(async () => {
    restore();
    restore = () => {};
    await harness?.close();
    harness = undefined;
    vi.unstubAllEnvs();
  });

  it("chat.agent writes turn-complete records without a token header, and hooks still get a chat token", async () => {
    // Catches: the per-turn session token being written to `.out` again; clients
    // renew through `accessToken` instead.
    const hookTokens: string[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: "ok" },
            { type: "text-end", id: "t1" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: USAGE },
          ] as LanguageModelV3StreamPart[],
        }),
      }),
    });
    const agent = chat.agent({
      id: `turn-records.hooks.${seq++}`,
      onTurnComplete: async ({ chatAccessToken }) => {
        hookTokens.push(chatAccessToken);
      },
      run: async ({ messages, signal }) => streamText({ model, messages, abortSignal: signal }),
    });
    harness = mockChatAgent(agent, { chatId: "chat_turn_records1" });
    const loop = loopback(harness);
    restore = loop.restore;

    await harness.sendMessage(userMessage("one", "u-1") as never);
    await harness.sendMessage(userMessage("two", "u-2") as never);

    const boundaries = harness.outRecords.filter((r) => isTurnComplete(r.headers));
    expect(boundaries).toHaveLength(2);
    for (const record of boundaries) {
      expect(header(record.headers, "public-access-token")).toBeUndefined();
    }
    expect(JSON.stringify(harness.outRecords)).not.toContain("public-access-token");

    // The hooks keep their token: the app persists it and renews through `accessToken`.
    expect(hookTokens).toHaveLength(2);
    expect(claims(hookTokens[0]!).scopes).toContain("write:sessions:chat_turn_records1");
  });

  it("chat.writeTurnComplete ignores a publicAccessToken option", async () => {
    // Catches: the deprecated option writing a caller's token onto the stream.
    harness = mockChatAgent(
      chat.customAgent({
        id: `turn-records.custom.${seq++}`,
        run: async () => {
          await chat.writeTurnComplete({ publicAccessToken: "caller-supplied-token" });
        },
      }),
      { chatId: "chat_turn_records3" }
    );
    const loop = loopback(harness);
    restore = loop.restore;

    await harness.sendMessage(userMessage("one", "u-1") as never);

    const boundaries = harness.outRecords.filter((r) => isTurnComplete(r.headers));
    expect(boundaries.length).toBeGreaterThan(0);
    expect(JSON.stringify(harness.outRecords)).not.toContain("caller-supplied-token");
  });

  it("a transport keeps the token it was given and renews only through accessToken", async () => {
    // Catches: a token header on a turn-complete record reaching the transport. Core's
    // header filter drops it before the transport reads the record, so this guards that
    // layer; the transport's own guard is pinned by the chunk-form test below.
    const chatId = "chat_turn_records2";
    harness = mockChatAgent(echoAgent(), { chatId });
    // Installed before anything awaits, so the agent's boot reaches the loopback.
    const recordHeaders: Array<[string, string]> = [];
    const loop = loopback(harness, recordHeaders);
    restore = loop.restore;

    const givenToken = await generateJWT({
      secretKey: ENV_SECRET,
      payload: { sub: "env_turn_records", pub: true, scopes: [`read:sessions:${chatId}`] },
      expirationTime: "1h",
    });
    // A turn-complete record that still carries a token header, as older agents wrote.
    const recordToken = await generateJWT({
      secretKey: ENV_SECRET,
      payload: {
        sub: "env_turn_records",
        pub: true,
        scopes: [`read:sessions:${chatId}`],
      },
      expirationTime: "2h",
    });
    recordHeaders.push(["public-access-token", recordToken]);

    const inCalls: Array<{ url: string; authorization: string | null }> = [];
    const persisted: Array<string | undefined> = [];
    const transport = new TriggerChatTransport({
      task: "dashboard-agent",
      baseURL: API,
      accessToken: () => givenToken,
      sessions: { [chatId]: { publicAccessToken: givenToken } },
      onSessionChange: (_id, s) => persisted.push(s?.publicAccessToken),
      fetch: async (url, init, ctx) => {
        if (ctx.endpoint !== "in") return globalThis.fetch(url, init);
        const { pathname, search } = new URL(url);
        const proxied = `${PROXY}${pathname}${search}`;
        inCalls.push({
          url: proxied,
          authorization: new Headers(init?.headers).get("authorization"),
        });
        return globalThis.fetch(proxied, init);
      },
    });

    const send = (text: string) =>
      transport.sendMessages({
        trigger: "submit-message",
        chatId,
        messageId: undefined,
        messages: [userMessage(text, `u-${text}`)],
        abortSignal: undefined,
      });

    await drain(await send("one"));
    await drain(await send("two"));

    expect(inCalls).toHaveLength(2);
    expect(inCalls[0]!.authorization).toBe(`Bearer ${givenToken}`);
    expect(inCalls[1]!.authorization).toBe(`Bearer ${givenToken}`);
    expect(persisted).not.toContain(recordToken);
    expect(transport.getSession(chatId)?.publicAccessToken).toBe(givenToken);
  });
});

describe("a turn-complete chunk that carries a token in its body", () => {
  const original = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = original;
  });

  type Rec = {
    body: string;
    seq_num: number;
    timestamp: number;
    headers: Array<[string, string]>;
  };
  const dataRecord = (seqNum: number, chunk: unknown): Rec => ({
    body: JSON.stringify({ data: chunk, id: `p-${seqNum}` }),
    seq_num: seqNum,
    timestamp: 1,
    headers: [],
  });

  it("the transport keeps the token it was given and persists no streamed one", async () => {
    // Catches: the transport's own guard. A `trigger:turn-complete` data chunk with a
    // `publicAccessToken` in its body (the older record form) is not a header, so core's
    // filter does not cover it; only the transport ignoring it keeps the given token.
    const chatId = "chat_turn_records_chunk";
    globalThis.fetch = (async (url: string | URL) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u.endsWith("/in/append")) return Response.json({ ok: true, seq: 1 });
      if (u.includes("/out/records")) return Response.json({ records: [] });
      if (u.endsWith("/out")) {
        const records = [
          dataRecord(1, { type: "text-delta", id: "t", delta: "hi" }),
          dataRecord(2, { type: "trigger:turn-complete", publicAccessToken: "streamed-token" }),
        ];
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(`event: batch\ndata: ${JSON.stringify({ records })}\n\n`)
            );
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream", "X-Stream-Version": "v2" },
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    }) as typeof fetch;

    const persisted: Array<string | undefined> = [];
    const events: string[] = [];
    const transport = new TriggerChatTransport({
      task: "my-chat",
      baseURL: API,
      accessToken: async () => "renewed-by-accessToken",
      sessions: { [chatId]: { publicAccessToken: "given-token" } },
      onSessionChange: (_id, s) => persisted.push(s?.publicAccessToken),
      onEvent: (event) => events.push(event.type),
    });

    await drain(
      await transport.sendMessages({
        trigger: "submit-message",
        chatId,
        messageId: undefined,
        messages: [userMessage("hi", "u-1")],
        abortSignal: undefined,
      })
    );

    // The turn-complete chunk was handled, so the assertions below are not vacuous.
    expect(events).toContain("turn-completed");
    expect(persisted).not.toContain("streamed-token");
    expect(transport.getSession(chatId)?.publicAccessToken).toBe("given-token");
  });
});
