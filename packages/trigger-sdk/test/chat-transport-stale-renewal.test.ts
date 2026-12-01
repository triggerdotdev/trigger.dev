// A token renewal that resolves after its stream was cancelled, or after a newer
// send took over the chat, must not overwrite the session's token or be published.
import { afterEach, describe, expect, it, vi } from "vitest";
import { TriggerChatTransport } from "../src/v3/chat.js";

const API = "https://api.stale-renewal.local";
const CHAT = "chat_stale_renewal";

type Rec = { body: string; seq_num: number; timestamp: number; headers: Array<[string, string]> };
const data = (seq: number, delta: string): Rec => ({
  body: JSON.stringify({ data: { type: "text-delta", id: "t", delta }, id: `p-${seq}` }),
  seq_num: seq,
  timestamp: 1,
  headers: [],
});
const batch = (records: Rec[]) =>
  new TextEncoder().encode(`event: batch\ndata: ${JSON.stringify({ records })}\n\n`);

const userMessage = (id: string) => ({
  id,
  role: "user" as const,
  parts: [{ type: "text" as const, text: "hi" }],
});

/**
 * `/out` accepts only tokens in `valid`. With `firstConnection: "data-then-drop"`
 * the first accepted connection delivers one record, expires the first token and
 * drops, so the stream's own reconnect meets a 401. Every other accepted
 * connection stays open until its request is aborted.
 */
function loopback(opts: { firstConnection: "unauthorized" | "data-then-drop" }) {
  const valid = new Set<string>(opts.firstConnection === "data-then-drop" ? ["tok-1"] : []);
  let accepted = 0;
  global.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url.toString();
    const token = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
    if (u.endsWith("/in/append")) return Response.json({ ok: true, seq: 1 });
    if (u.includes("/out/records")) return Response.json({ records: [] });
    if (u.endsWith("/out")) {
      if (!valid.has(token)) {
        return Response.json({ error: "Invalid or expired token" }, { status: 401 });
      }
      const first = accepted++ === 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => {
            try {
              controller.error(new DOMException("aborted", "AbortError"));
            } catch {}
          });
          if (first && opts.firstConnection === "data-then-drop") {
            controller.enqueue(batch([data(1, "part1")]));
            valid.delete("tok-1");
            setTimeout(() => controller.error(new TypeError("network error")), 20);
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
  return { valid };
}

describe("a token renewal that resolves after its stream is no longer current", () => {
  const original = global.fetch;
  afterEach(() => {
    global.fetch = original;
  });

  const paths = [
    // The connection is refused up front, so the initial auth retry renews.
    { path: "initial connect", firstConnection: "unauthorized" as const },
    // The connection drops after a record and its token expires, so the stream's
    // own reconnect renews.
    { path: "internal reconnect", firstConnection: "data-then-drop" as const },
  ];
  const takeovers = ["cancel", "newer send"] as const;

  for (const { path, firstConnection } of paths) {
    for (const takeover of takeovers) {
      it(`${path}: does not write or publish it after a ${takeover}`, async () => {
        // Catches: a late `accessToken` result replacing the session's token and calling
        // `onSessionChange` after the stream was cancelled or a newer send took over.
        const { valid } = loopback({ firstConnection });
        valid.add("tok-new");

        let calls = 0;
        let resolveStale!: (token: string) => void;
        const published: Array<string | undefined> = [];
        const transport = new TriggerChatTransport({
          task: "my-chat",
          baseURL: API,
          accessToken: () => {
            // The first renewal is held; any later one answers at once.
            if (++calls === 1) {
              return new Promise<string>((resolve) => (resolveStale = resolve));
            }
            return Promise.resolve("tok-new");
          },
          onSessionChange: (_chatId, session) => {
            published.push(session?.publicAccessToken);
          },
          sessions: {
            [CHAT]: {
              publicAccessToken: firstConnection === "data-then-drop" ? "tok-1" : "tok-old",
            },
          },
        });

        const abort = new AbortController();
        const first = await transport.sendMessages({
          trigger: "submit-message",
          chatId: CHAT,
          messageId: undefined,
          messages: [userMessage("u-1")],
          abortSignal: abort.signal,
        });
        const drain = async (stream: ReadableStream<unknown>) => {
          const reader = stream.getReader();
          try {
            while (!(await reader.read()).done) {}
          } catch {}
        };
        const firstDrained = drain(first);

        await vi.waitFor(() => expect(calls).toBe(1), { timeout: 5_000 });

        let secondDrained: Promise<void> | undefined;
        let secondAbort: AbortController | undefined;
        if (takeover === "cancel") {
          abort.abort();
        } else {
          secondAbort = new AbortController();
          const second = await transport.sendMessages({
            trigger: "submit-message",
            chatId: CHAT,
            messageId: undefined,
            messages: [userMessage("u-2")],
            abortSignal: secondAbort.signal,
          });
          secondDrained = drain(second);
          await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
        }

        const before = transport.getSession(CHAT)?.publicAccessToken;
        const publishedBefore = published.length;
        // The held renewal now resolves with a token from a stream that is gone.
        valid.add("tok-stale");
        resolveStale("tok-stale");
        await new Promise((r) => setTimeout(r, 100));

        expect(transport.getSession(CHAT)?.publicAccessToken).toBe(before);
        expect(before).not.toBe("tok-stale");
        expect(published.slice(publishedBefore)).not.toContain("tok-stale");
        expect(published).not.toContain("tok-stale");

        abort.abort();
        secondAbort?.abort();
        await firstDrained;
        await secondDrained;
      }, 20_000);
    }
  }

  for (const { path, firstConnection } of paths) {
    it(`${path}: a watch stream whose session was replaced ends instead of reconnecting`, async () => {
      // Catches: the ownership checks on the session itself (an abort-only check passes
      // because `setSession` does not abort the stream), and a watch stream that is no
      // longer current reconnecting forever on an expired token.
      const { valid } = loopback({ firstConnection });
      valid.add("tok-stale");

      let calls = 0;
      let resolveStale!: (token: string) => void;
      const published: Array<string | undefined> = [];
      const transport = new TriggerChatTransport({
        task: "my-chat",
        baseURL: API,
        watch: true,
        accessToken: () => {
          if (++calls === 1) {
            return new Promise<string>((resolve) => (resolveStale = resolve));
          }
          return Promise.resolve("tok-stale");
        },
        onSessionChange: (_chatId, session) => {
          published.push(session?.publicAccessToken);
        },
        sessions: {
          [CHAT]: {
            publicAccessToken: firstConnection === "data-then-drop" ? "tok-1" : "tok-old",
            lastEventId: "0",
          },
        },
      });

      const abort = new AbortController();
      const stream = await transport.reconnectToStream({
        chatId: CHAT,
        abortSignal: abort.signal,
      });
      expect(stream).not.toBeNull();
      const reader = stream!.getReader();
      let ended: "done" | "error" | undefined;
      const reading = (async () => {
        try {
          while (!(await reader.read()).done) {}
          ended = "done";
        } catch {
          ended = "error";
        }
      })();

      await vi.waitFor(() => expect(calls).toBe(1), { timeout: 5_000 });

      // The app replaces the session while the renewal is pending.
      transport.setSession(CHAT, { publicAccessToken: "tok-set", lastEventId: "0" });
      resolveStale("tok-stale");

      await vi.waitFor(() => expect(ended).toBe("done"), { timeout: 5_000 });
      await reading;
      expect(calls).toBe(1);
      expect(transport.getSession(CHAT)?.publicAccessToken).toBe("tok-set");
      expect(published).not.toContain("tok-stale");
      abort.abort();
    }, 20_000);
  }

  it("a send whose session was replaced ends without publishing its old state", async () => {
    // Catches: a stream that lost its session to `setSession` still owning the chat's slot and
    // publishing its old token and cursor (not streaming) through `onSessionChange` as it ends.
    loopback({ firstConnection: "unauthorized" });
    let calls = 0;
    let resolveStale!: (token: string) => void;
    const published: Array<{ token?: string; isStreaming?: boolean }> = [];
    const transport = new TriggerChatTransport({
      task: "my-chat",
      baseURL: API,
      accessToken: () => {
        if (++calls === 1) return new Promise<string>((resolve) => (resolveStale = resolve));
        return Promise.resolve("tok-stale");
      },
      onSessionChange: (_chatId, session) => {
        published.push({ token: session?.publicAccessToken, isStreaming: session?.isStreaming });
      },
      sessions: { [CHAT]: { publicAccessToken: "tok-old", lastEventId: "5" } },
    });

    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId: CHAT,
      messageId: undefined,
      messages: [userMessage("u-1")],
      abortSignal: undefined,
    });
    let ended = false;
    const reader = stream.getReader();
    const reading = (async () => {
      try {
        while (!(await reader.read()).done) {}
      } catch {}
      ended = true;
    })();

    await vi.waitFor(() => expect(calls).toBe(1), { timeout: 5_000 });
    transport.setSession(CHAT, {
      publicAccessToken: "tok-set",
      lastEventId: "9",
      isStreaming: true,
    });
    resolveStale("tok-stale");

    await vi.waitFor(() => expect(ended).toBe(true), { timeout: 5_000 });
    await reading;
    expect(published.at(-1)).toEqual({ token: "tok-set", isStreaming: true });
    expect(transport.getSession(CHAT)).toMatchObject({
      publicAccessToken: "tok-set",
      lastEventId: "9",
      isStreaming: true,
    });
  }, 20_000);

  it("a send whose session was replaced does not publish its old state when its stream fails", async () => {
    // Catches: the stream's error path publishing the old, not-streaming state after
    // `setSession` replaced the cached session.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    global.fetch = (async (url: string | URL) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u.endsWith("/in/append")) return Response.json({ ok: true, seq: 1 });
      if (u.includes("/out/records")) return Response.json({ records: [] });
      if (u.endsWith("/out")) {
        await gate;
        return Response.json({ error: "gone" }, { status: 410 });
      }
      throw new Error(`Unexpected URL: ${u}`);
    }) as typeof fetch;

    const published: Array<{ token?: string; isStreaming?: boolean }> = [];
    const transport = new TriggerChatTransport({
      task: "my-chat",
      baseURL: API,
      accessToken: async () => "tok-old",
      onSessionChange: (_chatId, session) => {
        published.push({ token: session?.publicAccessToken, isStreaming: session?.isStreaming });
      },
      sessions: { [CHAT]: { publicAccessToken: "tok-old", lastEventId: "5" } },
    });

    const stream = await transport.sendMessages({
      trigger: "submit-message",
      chatId: CHAT,
      messageId: undefined,
      messages: [userMessage("u-1")],
      abortSignal: undefined,
    });
    let ended = false;
    const reader = stream.getReader();
    const reading = (async () => {
      try {
        while (!(await reader.read()).done) {}
      } catch {}
      ended = true;
    })();

    transport.setSession(CHAT, {
      publicAccessToken: "tok-set",
      lastEventId: "9",
      isStreaming: true,
    });
    release();

    await vi.waitFor(() => expect(ended).toBe(true), { timeout: 5_000 });
    await reading;
    expect(published.at(-1)).toEqual({ token: "tok-set", isStreaming: true });
    expect(transport.getSession(CHAT)?.publicAccessToken).toBe("tok-set");
  }, 20_000);
});
