// What a watch-mode TriggerChatTransport does when its watch token expires: it
// renews only through `accessToken`, never from a token on the stream, whether or
// not an older agent still writes one on turn-complete.
import { generateJWT } from "@trigger.dev/core/v3";
import { afterEach, describe, expect, it } from "vitest";
import { TriggerChatTransport } from "../src/v3/chat.js";

const API = "https://api.watch-expiry.local";
const SECRET = "tr_dev_watch_expiry_secret";
const CHAT = "chat_watch_expiry";

const claims = (t: string) =>
  JSON.parse(Buffer.from(t.split(".")[1]!, "base64url").toString()) as {
    exp: number;
    scopes: string[];
  };

const mint = (scopes: string[], expirationTime: string) =>
  generateJWT({
    secretKey: SECRET,
    payload: { sub: "env_watch_expiry", pub: true, scopes },
    expirationTime,
  });

type Rec = { body: string; seq_num: number; timestamp: number; headers: Array<[string, string]> };
const data = (seq: number, delta: string): Rec => ({
  body: JSON.stringify({ data: { type: "text-delta", id: "t", delta }, id: `p-${seq}` }),
  seq_num: seq,
  timestamp: 1,
  headers: [],
});
const turnComplete = (seq: number, token?: string): Rec => ({
  body: "",
  seq_num: seq,
  timestamp: 1,
  headers: [
    ["trigger-control", "turn-complete"],
    ...(token ? [["public-access-token", token] as [string, string]] : []),
  ],
});

/**
 * `/out` serves one scripted batch per connection and then closes (a long-poll
 * window ending), so a watch transport resubscribes. A connection whose bearer
 * token is expired gets 401, as the webapp's JWT check returns. Connection 2 is
 * held until the watch token has expired.
 */
function loopback(script: Rec[][], holdUntilMs: () => number) {
  const original = global.fetch;
  const connections: Array<{ token: string; status: number; scopes: string[] }> = [];
  let served = 0;
  global.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url.toString();
    const token = (new Headers(init?.headers).get("authorization") ?? "").replace(/^Bearer /, "");
    if (u.includes("/out/records")) return Response.json({ records: [] });
    if (u.endsWith("/out")) {
      if (served >= 1) {
        const wait = holdUntilMs() - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      }
      const c = claims(token);
      if (c.exp * 1000 <= Date.now()) {
        connections.push({ token, status: 401, scopes: c.scopes });
        return Response.json({ error: "Invalid or expired token" }, { status: 401 });
      }
      connections.push({ token, status: 200, scopes: c.scopes });
      const batch = script[served++] ?? [];
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          if (batch.length > 0) {
            controller.enqueue(
              new TextEncoder().encode(
                `event: batch\ndata: ${JSON.stringify({ records: batch })}\n\n`
              )
            );
          }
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
  return { connections, restore: () => (global.fetch = original) };
}

async function readUntil(
  stream: ReadableStream<unknown>,
  stop: (deltas: string[]) => boolean,
  ms: number
): Promise<{ deltas: string[]; error?: string }> {
  const reader = stream.getReader();
  const deltas: string[] = [];
  const deadline = Date.now() + ms;
  try {
    while (Date.now() < deadline && !stop(deltas)) {
      const next = await Promise.race([
        reader.read(),
        new Promise<"timeout">((r) => setTimeout(() => r("timeout"), deadline - Date.now())),
      ]);
      if (next === "timeout" || next.done) break;
      const chunk = next.value as { type?: string; delta?: string };
      if (chunk?.type === "text-delta" && chunk.delta) deltas.push(chunk.delta);
    }
    return { deltas };
  } catch (e) {
    return { deltas, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
  } finally {
    reader.releaseLock();
  }
}

describe("watch-mode transport and its token's expiry", () => {
  let restore = () => {};
  afterEach(() => {
    restore();
    restore = () => {};
  });

  async function run(opts: { header: boolean; refreshingCallback: boolean }) {
    const watch = await mint([`read:sessions:${CHAT}`], "2s");
    const turnToken = await mint(
      [
        `read:runs:run_x`,
        `read:sessions:${CHAT}`,
        `write:inputStreams:run_x`,
        `write:sessions:${CHAT}`,
      ],
      "1h"
    );
    const script: Rec[][] = [
      [data(1, "turn1"), turnComplete(2, opts.header ? turnToken : undefined)],
      [data(3, "turn2"), turnComplete(4)],
    ];
    const loop = loopback(script, () => claims(watch).exp * 1000 + 100);
    restore = loop.restore;
    let accessTokenCalls = 0;
    const transport = new TriggerChatTransport({
      task: "my-chat",
      baseURL: API,
      watch: true,
      // reference.mdx / Recall guide: a static token. The refreshing variant
      // re-mints a watch token, as a server action would.
      accessToken: async () => {
        accessTokenCalls++;
        return opts.refreshingCallback ? mint([`read:sessions:${CHAT}`], "1h") : watch;
      },
      sessions: { [CHAT]: { publicAccessToken: watch, lastEventId: "0" } },
    });
    const abort = new AbortController();
    const stream = await transport.reconnectToStream({ chatId: CHAT, abortSignal: abort.signal });
    expect(stream).not.toBeNull();
    const result = await readUntil(stream!, (d) => d.includes("turn2"), 8_000);
    abort.abort();
    return {
      ...result,
      accessTokenCalls,
      connections: loop.connections.map((c) => ({
        status: c.status,
        token: c.token === watch ? "watch" : c.token === turnToken ? "turnToken" : "other",
        writeScopes: c.scopes.filter((s) => s.startsWith("write:")),
      })),
      heldToken:
        transport.getSession(CHAT)?.publicAccessToken === turnToken ? "turnToken" : "other",
    };
  }

  it("a fixed accessToken stops at the watch token's expiry, with a token header on turn-complete", async () => {
    // Catches: the transport carrying on past the watch token's expiry on a token it
    // read from the stream, instead of renewing through `accessToken`. Also fails if
    // no reconnect is attempted at all, so the refusal below is really observed.
    const r = await run({ header: true, refreshingCallback: false });
    expect(r.deltas).toEqual(["turn1"]);
    expect(r.connections.some((c) => c.token === "turnToken")).toBe(false);
    // A reconnect was made, on the expired watch token, and was refused.
    const reconnects = r.connections.slice(1);
    expect(reconnects.length).toBeGreaterThan(0);
    expect(reconnects.every((c) => c.token === "watch" && c.status === 401)).toBe(true);
    expect(r.heldToken).not.toBe("turnToken");
  }, 20_000);

  it("a re-minting accessToken keeps the viewer going on a fresh token", async () => {
    // Catches: the renewal path breaking for a viewer whose callback mints a new token.
    const r = await run({ header: true, refreshingCallback: true });
    expect(r.deltas).toEqual(["turn1", "turn2"]);
    expect(r.accessTokenCalls).toBe(1);
    expect(r.connections.at(-1)).toMatchObject({ status: 200, writeScopes: [] });
    expect(r.connections.some((c) => c.token === "turnToken")).toBe(false);
  }, 20_000);
});
