// An owning transport renews its session token through `accessToken` when the
// token expires while a turn is streaming and the subscription reconnects on its own.
import { afterEach, describe, expect, it } from "vitest";
import { TriggerChatTransport } from "../src/v3/chat.js";

const API = "https://api.reconnect-refresh.local";
const CHAT = "chat_reconnect_refresh";

type Rec = { body: string; seq_num: number; timestamp: number; headers: Array<[string, string]> };
const data = (seq: number, delta: string): Rec => ({
  body: JSON.stringify({ data: { type: "text-delta", id: "t", delta }, id: `p-${seq}` }),
  seq_num: seq,
  timestamp: 1,
  headers: [],
});
const turnComplete = (seq: number): Rec => ({
  body: "",
  seq_num: seq,
  timestamp: 1,
  headers: [["trigger-control", "turn-complete"]],
});

const batch = (records: Rec[]) =>
  new TextEncoder().encode(`event: batch\ndata: ${JSON.stringify({ records })}\n\n`);

describe("owning transport, session token expiring mid-turn", () => {
  const original = global.fetch;
  afterEach(() => {
    global.fetch = original;
  });

  it("refreshes through accessToken once when the stream reconnects on its own after the token expired", async () => {
    // Catches: a reconnect that the stream makes by itself (a dropped connection)
    // failing the turn on an expired token, instead of renewing through `accessToken`.
    const valid = new Set(["tok-1"]);
    const outAttempts: Array<{ token: string; status: number }> = [];
    let accessTokenCalls = 0;

    global.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      const token = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
      if (u.endsWith("/in/append")) return Response.json({ ok: true, seq: 1 });
      if (u.includes("/out/records")) return Response.json({ records: [] });
      if (u.endsWith("/out")) {
        if (!valid.has(token)) {
          outAttempts.push({ token, status: 401 });
          return Response.json({ error: "Invalid or expired token" }, { status: 401 });
        }
        outAttempts.push({ token, status: 200 });
        const first = outAttempts.length === 1;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            if (first) {
              controller.enqueue(batch([data(1, "part1 ")]));
              // The connection drops and the first token expires with it.
              valid.delete("tok-1");
              setTimeout(() => controller.error(new TypeError("network error")), 20);
            } else {
              controller.enqueue(batch([data(2, "part2"), turnComplete(3)]));
              controller.close();
            }
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream", "X-Stream-Version": "v2" },
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    }) as typeof fetch;

    const transport = new TriggerChatTransport({
      task: "my-chat",
      baseURL: API,
      accessToken: async () => {
        accessTokenCalls++;
        valid.add("tok-2");
        return "tok-2";
      },
      sessions: { [CHAT]: { publicAccessToken: "tok-1" } },
    });

    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId: CHAT,
      messageId: undefined,
      messages: [{ id: "u-1", role: "user", parts: [{ type: "text", text: "hi" }] }],
      abortSignal: undefined,
    });

    const deltas: string[] = [];
    for await (const chunk of stream as unknown as AsyncIterable<{
      type: string;
      delta?: string;
    }>) {
      if (chunk.type === "text-delta" && chunk.delta) deltas.push(chunk.delta);
    }

    expect(deltas.join("")).toBe("part1 part2");
    expect(accessTokenCalls).toBe(1);
    expect(outAttempts.at(-1)).toEqual({ token: "tok-2", status: 200 });
    expect(transport.getSession(CHAT)?.publicAccessToken).toBe("tok-2");
  }, 20_000);
});
