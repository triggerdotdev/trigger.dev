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

/** Every request the loopback saw, served or refused, with its headers by lowercase name. */
type LoopbackRequest = { method: string; url: string; headers: Record<string, string> };

/** One `.in/append` the loopback served. */
type LoopbackAppend = {
  url: string;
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
  /** Answers 401 to a request whose `Authorization` this refuses, as the server does for a key it doesn't know. */
  authorize?: (authorization: string | null) => boolean;
  /**
   * Answers a `POST /api/v1/sessions` in place of the default session. `attempt` counts the
   * creates from 1, `body` is the parsed create payload; returning `undefined` keeps the default.
   */
  sessionCreate?: (attempt: number, body: unknown) => Response | undefined;
  /**
   * Holds an append's response (the record is already delivered) until the promise settles;
   * `attempt` counts this message id's appends from 1.
   */
  holdAppendResponse?: (
    messageId: string | undefined,
    attempt: number
  ) => Promise<void> | undefined;
  /** Answers the append of a message id without the `seq` an older webapp or a lost idempotency claim leaves out. */
  omitAppendSeq?: (messageId: string | undefined) => boolean;
  /** Answers an append with this response instead, delivering nothing; `attempt` counts this message id's appends from 1. */
  refuseAppend?: (messageId: string | undefined, attempt: number) => Response | undefined;
  /**
   * Another session, the one an app's `setSession` installs: an append that carries its
   * token goes to that session's own `.in`, numbered from `firstSeq`, which no agent reads.
   * Reads still serve the harness's session.
   */
  replacementSession?: { token: string; firstSeq: number };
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
  let nextReplacementSeq = options.replacementSession?.firstSeq ?? 1;
  let creates = 0;
  const state = {
    recordReads: 0,
    appends: [] as LoopbackAppend[],
    requests: [] as LoopbackRequest[],
  };
  const attempts = new Map<string | undefined, number>();
  const original = global.fetch;
  global.fetch = (async (url: string | URL, init?: RequestInit) => {
    const urlStr = typeof url === "string" ? url : url.toString();
    const headers = new Headers(init?.headers);
    state.requests.push({
      method: init?.method ?? "GET",
      url: urlStr,
      headers: Object.fromEntries(headers.entries()),
    });
    if (options.authorize && !options.authorize(headers.get("Authorization"))) {
      return Response.json({ error: "Invalid or Missing API key" }, { status: 401 });
    }
    if (urlStr.endsWith("/api/v1/sessions") && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      const scripted = options.sessionCreate?.(++creates, body);
      if (scripted) return scripted;
      const now = new Date(1700000000000).toISOString();
      return Response.json({
        id: "session_loopback",
        externalId: body.externalId ?? null,
        type: body.type,
        taskIdentifier: body.taskIdentifier,
        tags: [],
        metadata: null,
        closedAt: null,
        closedReason: null,
        expiresAt: null,
        createdAt: now,
        updatedAt: now,
        runId: "run_loopback",
        publicAccessToken: "pat_loopback",
        isCached: false,
      });
    }
    if (urlStr.endsWith("/in/append")) {
      const body = JSON.parse(String(init?.body));
      const messageId: string | undefined = body?.payload?.message?.id;
      const attempt = (attempts.get(messageId) ?? 0) + 1;
      attempts.set(messageId, attempt);
      const refused = options.refuseAppend?.(messageId, attempt);
      if (refused) return refused;
      const authorization = headers.get("Authorization");
      state.appends.push({ url: urlStr, authorization, payload: body.payload ?? {} });
      if (
        options.replacementSession &&
        authorization === `Bearer ${options.replacementSession.token}`
      ) {
        return Response.json({ ok: true, seq: nextReplacementSeq++ });
      }
      const seq = nextSeq++;
      await harness.deliverInput(body, seq);
      await options.holdAppendResponse?.(messageId, attempt);
      return Response.json(options.omitAppendSeq?.(messageId) ? { ok: true } : { ok: true, seq });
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
