import type { MockChatAgentHarness, TestOutRecord } from "../../src/v3/test/index.js";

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

/** One `.in/append` the loopback served. */
type LoopbackAppend = {
  authorization: string | null;
  payload: {
    trigger?: string;
    action?: unknown;
    metadata?: unknown;
    message?: { id: string; parts: Array<{ text?: string }> };
  };
};

export type LoopbackOptions = {
  /** The next `.in` seq an append gets. */
  firstSeq?: number;
  /** Status the `.out/records` route answers with instead of the records (a proxy that doesn't serve it). */
  recordsStatus?: number;
  /** Holds every `.out` subscription until it settles. */
  outGate?: Promise<void>;
};

/**
 * Serves the session endpoints a `TriggerChatTransport` calls, from a
 * `mockChatAgent` harness, the way the server does: an append gets the next
 * `.in` seq and reaches the agent; a read serves the records the agent has
 * written, with their seqs and headers. Replaces `global.fetch` until
 * `restore()`.
 */
export function loopback(harness: MockChatAgentHarness, options: LoopbackOptions = {}) {
  let nextSeq = options.firstSeq ?? 1;
  const state = { recordReads: 0, appends: [] as LoopbackAppend[] };
  const original = global.fetch;
  global.fetch = (async (url: string | URL, init?: RequestInit) => {
    const urlStr = typeof url === "string" ? url : url.toString();
    if (urlStr.endsWith("/in/append")) {
      const seq = nextSeq++;
      const body = JSON.parse(String(init?.body));
      state.appends.push({
        authorization: new Headers(init?.headers).get("Authorization"),
        payload: body.payload ?? {},
      });
      await harness.deliverInput(body, seq);
      return Response.json({ ok: true, seq });
    }
    if (urlStr.includes("/out/records")) {
      state.recordReads++;
      if (options.recordsStatus !== undefined) {
        return new Response("Not found", { status: options.recordsStatus });
      }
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
      await options.outGate;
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
  return { state, restore: () => (global.fetch = original) };
}
