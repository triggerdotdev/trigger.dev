import { createServer } from "node:http";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { StandardSessionStreamManager } from "./manager.js";
import { ApiClient } from "../apiClient/index.js";
import type { SSEStreamPart } from "../apiClient/runStream.js";
import { InputStreamTimeoutError } from "../inputStreams/types.js";
import {
  decodeSessionRecordOutput,
  encodeSessionRecordOutput,
  SESSION_RECORD_OUTPUT_TYPE,
} from "./recordOutput.js";
import type { SessionStreamRecord } from "./types.js";

// Single-shot mock that mimics S2's long-poll: delivers `records` once via
// `onPart` on the first subscribe call, then keeps the returned async
// iterable OPEN until the abort signal fires. Real S2 keeps the SSE
// connection alive on a long-poll; the manager's `runTail` finally /
// reconnect path only fires when the connection actually closes. Returning
// an empty stream synchronously triggers a tight reconnect loop, so the
// mock parks indefinitely instead.
function singleShotApiClient(
  records: Array<{ id: string; recordId?: string; chunk: unknown; timestamp: number }>
): ApiClient {
  let delivered = false;
  return {
    async subscribeToSessionStream<T>(
      _sessionIdOrExternalId: string,
      _io: "out" | "in",
      options?: { onPart?: (part: SSEStreamPart<T>) => void; signal?: AbortSignal }
    ) {
      if (!delivered) {
        delivered = true;
        for (const record of records) {
          options?.onPart?.(record as SSEStreamPart<T>);
        }
      }
      const signal = options?.signal;
      // eslint-disable-next-line require-yield
      return (async function* () {
        if (signal?.aborted) return;
        await new Promise<void>((resolve) => {
          if (!signal) {
            // No signal — block the stream forever; tests must
            // explicitly call `disconnectStream` / `disconnect` to
            // unblock.
            return;
          }
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      })() as unknown as Awaited<ReturnType<ApiClient["subscribeToSessionStream"]>>;
    },
  } as unknown as ApiClient;
}

function repeatingApiClient(record: {
  id: string;
  recordId?: string;
  chunk: unknown;
  timestamp: number;
}): ApiClient {
  return {
    async subscribeToSessionStream<T>(
      _sessionIdOrExternalId: string,
      _io: "out" | "in",
      options?: { onPart?: (part: SSEStreamPart<T>) => void; signal?: AbortSignal }
    ) {
      options?.onPart?.(record as SSEStreamPart<T>);
      const signal = options?.signal;
      // eslint-disable-next-line require-yield
      return (async function* () {
        if (signal?.aborted) return;
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      })() as unknown as Awaited<ReturnType<ApiClient["subscribeToSessionStream"]>>;
    },
  } as unknown as ApiClient;
}

function channelAwareApiClient(
  byChannel: Record<string, Array<{ id: string; chunk: unknown; timestamp: number }>>
): ApiClient {
  const delivered = new Set<string>();
  return {
    async subscribeToSessionStream<T>(
      _sessionIdOrExternalId: string,
      _io: "out" | "in",
      options?: {
        onPart?: (part: SSEStreamPart<T>) => void;
        signal?: AbortSignal;
        channel?: string;
      }
    ) {
      const channelKey = options?.channel ?? "";
      if (!delivered.has(channelKey)) {
        delivered.add(channelKey);
        for (const record of byChannel[channelKey] ?? []) {
          options?.onPart?.(record as SSEStreamPart<T>);
        }
      }
      const signal = options?.signal;
      // eslint-disable-next-line require-yield
      return (async function* () {
        if (signal?.aborted) return;
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      })() as unknown as Awaited<ReturnType<ApiClient["subscribeToSessionStream"]>>;
    },
  } as unknown as ApiClient;
}

// A session's `.in` channel served over the realtime SSE route, read through a
// real `ApiClient`, so the subscription's own record-id dedupe applies. Each
// request gets one v2 batch of the records after its `Last-Event-ID`, in the
// envelope the append route writes (`{ data, id }`), then stays open until the
// client aborts. `cursors` lists the `Last-Event-ID` of each request.
async function sseInChannel() {
  const records: Array<{ seqNum: number; partId: string; part: string }> = [];
  const cursors: Array<string | undefined> = [];
  const server = createServer((request, response) => {
    const cursor = request.headers["last-event-id"] as string | undefined;
    cursors.push(cursor);
    const after = cursor === undefined ? -1 : Number(cursor);
    const batch = records
      .filter((record) => record.seqNum > after)
      .map((record) => ({
        body: JSON.stringify({ data: record.part, id: record.partId }),
        seq_num: record.seqNum,
        timestamp: record.seqNum * 1000,
        headers: [],
      }));
    response.writeHead(200, { "Content-Type": "text/event-stream", "X-Stream-Version": "v2" });
    response.write(`event: batch\ndata: ${JSON.stringify({ records: batch })}\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");
  const url = `http://127.0.0.1:${address.port}`;

  return {
    url,
    apiClient: new ApiClient(url, "tr_test_key"),
    cursors,
    append(seqNum: number, partId: string, part: string) {
      records.push({ seqNum, partId, part });
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    },
  };
}

// S2 resumes a read after the `lastEventId` it is given. This fake does the
// same: every subscribe delivers the records after that cursor, then parks
// like the helpers above. `cursors` lists the cursor each subscribe sent.
function resumableApiClient(
  records: Array<{ id: string; recordId?: string; chunk: unknown; timestamp: number }>
): { apiClient: ApiClient; cursors: Array<string | undefined> } {
  const cursors: Array<string | undefined> = [];
  const apiClient = {
    async subscribeToSessionStream<T>(
      _sessionIdOrExternalId: string,
      _io: "out" | "in",
      options?: {
        onPart?: (part: SSEStreamPart<T>) => void;
        signal?: AbortSignal;
        lastEventId?: string;
      }
    ) {
      cursors.push(options?.lastEventId);
      const after = options?.lastEventId === undefined ? -1 : Number(options.lastEventId);
      for (const record of records) {
        if (Number(record.id) > after) options?.onPart?.(record as SSEStreamPart<T>);
      }
      const signal = options?.signal;
      // eslint-disable-next-line require-yield
      return (async function* () {
        if (signal?.aborted) return;
        await new Promise<void>((resolve) => {
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      })() as unknown as Awaited<ReturnType<ApiClient["subscribeToSessionStream"]>>;
    },
  } as unknown as ApiClient;
  return { apiClient, cursors };
}

describe("StandardSessionStreamManager — named channels", () => {
  const sessionId = "session-1";
  const io = "in" as const;

  it("routes records to the addressed channel and never across channels", async () => {
    const manager = new StandardSessionStreamManager(
      channelAwareApiClient({
        a: [{ id: "0", chunk: { v: "a-record" }, timestamp: 1000 }],
        b: [{ id: "0", chunk: { v: "b-record" }, timestamp: 1000 }],
      }),
      "http://localhost"
    );

    const fromA = await manager.once(sessionId, io, { timeoutMs: 500 }, "a");
    const fromB = await manager.once(sessionId, io, { timeoutMs: 500 }, "b");

    expect(fromA).toEqual({ ok: true, output: { v: "a-record" } });
    expect(fromB).toEqual({ ok: true, output: { v: "b-record" } });

    manager.disconnectStream(sessionId, io, "a");
    manager.disconnectStream(sessionId, io, "b");
    manager.disconnect();
  });

  it("keeps the reserved channel isolated from a named channel", async () => {
    const manager = new StandardSessionStreamManager(
      channelAwareApiClient({
        "": [{ id: "0", chunk: { v: "reserved" }, timestamp: 1000 }],
        screenshots: [{ id: "0", chunk: { v: "named" }, timestamp: 1000 }],
      }),
      "http://localhost"
    );

    const reserved = await manager.once(sessionId, io, { timeoutMs: 500 });
    const named = await manager.once(sessionId, io, { timeoutMs: 500 }, "screenshots");

    expect(reserved).toEqual({ ok: true, output: { v: "reserved" } });
    expect(named).toEqual({ ok: true, output: { v: "named" } });

    expect(manager.peek(sessionId, io)).toBeUndefined();
    expect(manager.peek(sessionId, io, "screenshots")).toBeUndefined();

    manager.disconnectStream(sessionId, io);
    manager.disconnectStream(sessionId, io, "screenshots");
    manager.disconnect();
  });
});

describe("StandardSessionStreamManager — minTimestamp filter", () => {
  const sessionId = "session-1";
  const io = "in" as const;

  it("dispatches records when no filter is set", async () => {
    const records = [
      { id: "0", chunk: { kind: "message", payload: { id: "u1" } }, timestamp: 1000 },
      { id: "1", chunk: { kind: "message", payload: { id: "u2" } }, timestamp: 2000 },
    ];
    const manager = new StandardSessionStreamManager(
      singleShotApiClient(records),
      "http://localhost"
    );

    const first = await manager.once(sessionId, io);
    expect(first).toEqual({ ok: true, output: { kind: "message", payload: { id: "u1" } } });

    const second = await manager.once(sessionId, io);
    expect(second).toEqual({ ok: true, output: { kind: "message", payload: { id: "u2" } } });

    manager.disconnectStream(sessionId, io); // stop reconnect loop
    manager.disconnect();
  });

  it("drops records whose timestamp is <= minTimestamp", async () => {
    const records = [
      { id: "0", chunk: { kind: "message", payload: { id: "u1" } }, timestamp: 1000 },
      { id: "1", chunk: { kind: "message", payload: { id: "u2" } }, timestamp: 2000 },
      { id: "2", chunk: { kind: "message", payload: { id: "u3" } }, timestamp: 3000 },
    ];
    const manager = new StandardSessionStreamManager(
      singleShotApiClient(records),
      "http://localhost"
    );

    // Cutoff at 2000 (inclusive: `<=` is dropped). Only u3 should pass.
    manager.setMinTimestamp(sessionId, io, 2000);

    const passed = await manager.once(sessionId, io, { timeoutMs: 200 });
    expect(passed).toEqual({ ok: true, output: { kind: "message", payload: { id: "u3" } } });

    manager.disconnectStream(sessionId, io);
    manager.disconnect();
  });

  it("clears the filter when set to undefined", async () => {
    const records = [
      { id: "0", chunk: { kind: "message", payload: { id: "u1" } }, timestamp: 1000 },
    ];
    const manager = new StandardSessionStreamManager(
      singleShotApiClient(records),
      "http://localhost"
    );

    manager.setMinTimestamp(sessionId, io, 5000);
    manager.setMinTimestamp(sessionId, io, undefined);

    const passed = await manager.once(sessionId, io, { timeoutMs: 200 });
    expect(passed).toEqual({ ok: true, output: { kind: "message", payload: { id: "u1" } } });

    manager.disconnectStream(sessionId, io);
    manager.disconnect();
  });

  it("filter is per-(sessionId, io) and doesn't bleed across streams", async () => {
    const inApi = singleShotApiClient([{ id: "0", chunk: { kind: "in-record" }, timestamp: 1000 }]);
    const manager = new StandardSessionStreamManager(inApi, "http://localhost");

    manager.setMinTimestamp(sessionId, "in", 5000);

    // The "out" stream uses the same singleShotApiClient instance — its
    // single-shot delivers the same fixture, but the filter doesn't apply
    // to "out" so the record passes.
    const outResult = await manager.once(sessionId, "out", { timeoutMs: 200 });
    expect(outResult).toEqual({ ok: true, output: { kind: "in-record" } });

    // The "in" stream is filtered (minTimestamp=5000, record ts=1000): the
    // once() call should idle-timeout instead of resolving with the record.
    // But the singleShot instance has already delivered to the "out" tail,
    // so the "in" tail will get nothing on first connect anyway. Use a
    // separate manager+api to keep the assertion crisp.
    const inApi2 = singleShotApiClient([
      { id: "0", chunk: { kind: "in-record-2" }, timestamp: 1000 },
    ]);
    const manager2 = new StandardSessionStreamManager(inApi2, "http://localhost");
    manager2.setMinTimestamp(sessionId, "in", 5000);

    const inResult = await manager2.once(sessionId, "in", { timeoutMs: 100 });
    expect(inResult.ok).toBe(false); // filter-dropped → idle timeout

    manager.disconnectStream(sessionId, "in");
    manager.disconnectStream(sessionId, "out");
    manager.disconnect();
    manager2.disconnectStream(sessionId, "in");
    manager2.disconnect();
  });

  it("reset() clears all per-stream timestamp filters", async () => {
    const records = [
      { id: "0", chunk: { kind: "message", payload: { id: "u1" } }, timestamp: 1000 },
    ];
    const manager = new StandardSessionStreamManager(
      singleShotApiClient(records),
      "http://localhost"
    );

    manager.setMinTimestamp(sessionId, io, 5000);
    manager.reset();

    const passed = await manager.once(sessionId, io, { timeoutMs: 200 });
    expect(passed).toEqual({ ok: true, output: { kind: "message", payload: { id: "u1" } } });

    manager.disconnectStream(sessionId, io);
    manager.disconnect();
  });
});

describe("StandardSessionStreamManager — record metadata", () => {
  const sessionId = "session-records";
  const io = "in" as const;
  const records = [
    {
      id: "41",
      recordId: "part-stable-1",
      chunk: { kind: "message", payload: { id: "u1" } },
      timestamp: 1000,
    },
    {
      id: "42",
      recordId: "part-stable-2",
      chunk: { kind: "message", payload: { id: "u2" } },
      timestamp: 2000,
    },
  ];

  it("consumes one record at a time with stable id and sequence metadata", async () => {
    const manager = new StandardSessionStreamManager(
      singleShotApiClient(records),
      "http://localhost"
    );

    const first = await manager.onceRecord(sessionId, io);
    expect(first).toEqual({
      ok: true,
      output: {
        id: "part-stable-1",
        seqNum: 41,
        data: { kind: "message", payload: { id: "u1" } },
      },
    });
    expect(manager.peekRecord(sessionId, io)).toEqual({
      id: "part-stable-2",
      seqNum: 42,
      data: { kind: "message", payload: { id: "u2" } },
    });
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(41);

    const second = await manager.onceRecord(sessionId, io);
    expect(second.ok && second.output.id).toBe("part-stable-2");
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(42);

    manager.disconnectStream(sessionId, io);
    manager.disconnect();
  });

  it("returns the same envelope when a record is redelivered", async () => {
    const manager = new StandardSessionStreamManager(
      repeatingApiClient(records[0]!),
      "http://localhost"
    );

    const first = await manager.onceRecord(sessionId, io);
    manager.disconnectStream(sessionId, io);
    const replayed = await manager.onceRecord(sessionId, io);

    expect(first).toEqual(replayed);

    manager.disconnectStream(sessionId, io);
    manager.disconnect();
  });

  it("returns immediately when the timeout is zero", async () => {
    const manager = new StandardSessionStreamManager(
      {
        subscribeToSessionStream: () => {
          throw new Error("zero-timeout reads must not subscribe");
        },
      } as unknown as ApiClient,
      "http://localhost"
    );

    const result = await manager.onceRecord(sessionId, io, { timeoutMs: 0 });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(InputStreamTimeoutError);
    }

    manager.disconnect();
  });

  it("does not consume a matching record past an earlier unmatched record", async () => {
    const manager = new StandardSessionStreamManager(
      singleShotApiClient([
        {
          id: "50",
          recordId: "handover-1",
          chunk: { kind: "handover" },
          timestamp: 1000,
        },
        {
          id: "51",
          recordId: "message-1",
          chunk: { kind: "message", payload: { id: "u1" } },
          timestamp: 2000,
        },
      ]),
      "http://localhost"
    );

    const pendingMessage = manager.onceRecordWhere(
      sessionId,
      io,
      (record) => (record.data as { kind?: string }).kind === "message",
      { timeoutMs: 200 }
    );

    expect(manager.peekRecord(sessionId, io)).toEqual({
      id: "handover-1",
      seqNum: 50,
      data: { kind: "handover" },
    });
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBeUndefined();

    const handover = await manager.onceRecord(sessionId, io);
    expect(handover).toEqual({
      ok: true,
      output: { id: "handover-1", seqNum: 50, data: { kind: "handover" } },
    });
    await expect(pendingMessage).resolves.toEqual({
      ok: true,
      output: {
        id: "message-1",
        seqNum: 51,
        data: { kind: "message", payload: { id: "u1" } },
      },
    });
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(51);

    manager.disconnectStream(sessionId, io);
    manager.disconnect();
  });

  it("keeps the persisted cursor behind each earlier buffered record", async () => {
    const manager = new StandardSessionStreamManager(
      singleShotApiClient([
        {
          id: "50",
          recordId: "message-1",
          chunk: { kind: "message", payload: { id: "u1" } },
          timestamp: 1000,
        },
        {
          id: "51",
          recordId: "stop-1",
          chunk: { kind: "stop" },
          timestamp: 2000,
        },
        {
          id: "52",
          recordId: "message-2",
          chunk: { kind: "message", payload: { id: "u2" } },
          timestamp: 3000,
        },
        {
          id: "53",
          recordId: "stop-2",
          chunk: { kind: "stop" },
          timestamp: 4000,
        },
      ]),
      "http://localhost"
    );
    let resolveStop!: () => void;
    let remainingStops = 2;
    const stopConsumed = new Promise<void>((resolve) => {
      resolveStop = resolve;
    });

    manager.on(sessionId, io, (data) => {
      if ((data as { kind?: string }).kind !== "stop") return;
      remainingStops--;
      if (remainingStops === 0) resolveStop();
      return true;
    });
    await stopConsumed;

    expect(manager.peekRecord(sessionId, io)).toEqual({
      id: "message-1",
      seqNum: 50,
      data: { kind: "message", payload: { id: "u1" } },
    });
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(49);

    const firstMessage = await manager.onceRecord(sessionId, io);
    expect(firstMessage.ok && firstMessage.output.id).toBe("message-1");
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(51);

    const secondMessage = await manager.onceRecord(sessionId, io);
    expect(secondMessage.ok && secondMessage.output.id).toBe("message-2");
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(53);

    manager.disconnectStream(sessionId, io);
    manager.disconnect();
  });

  it("preserves buffered records across disconnect and consumes only the exact sequence", async () => {
    const manager = new StandardSessionStreamManager(
      singleShotApiClient([
        {
          id: "50",
          recordId: "message-1",
          chunk: { kind: "message", payload: { id: "u1" } },
          timestamp: 1000,
        },
        {
          id: "51",
          recordId: "stop-1",
          chunk: { kind: "stop" },
          timestamp: 2000,
        },
        {
          id: "52",
          recordId: "message-2",
          chunk: { kind: "message", payload: { id: "u2" } },
          timestamp: 3000,
        },
      ]),
      "http://localhost"
    );
    let resolveStop!: () => void;
    const stopConsumed = new Promise<void>((resolve) => {
      resolveStop = resolve;
    });

    manager.on(sessionId, io, (data) => {
      if ((data as { kind?: string }).kind !== "stop") return;
      resolveStop();
      return true;
    });
    await stopConsumed;

    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(49);
    manager.disconnectStream(sessionId, io);
    expect(manager.peekRecord(sessionId, io)?.seqNum).toBe(50);
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(49);

    manager.consumeRecord(sessionId, io, 50);
    expect(manager.peekRecord(sessionId, io)?.seqNum).toBe(52);
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(51);

    manager.consumeRecord(sessionId, io, 52);
    expect(manager.peekRecord(sessionId, io)).toBeUndefined();
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(52);

    manager.reset();
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBeUndefined();
  });

  it("does not expose a negative cursor when sequence zero is buffered", async () => {
    const manager = new StandardSessionStreamManager(
      singleShotApiClient([
        {
          id: "0",
          recordId: "message-0",
          chunk: { kind: "message", payload: { id: "u0" } },
          timestamp: 1000,
        },
        {
          id: "1",
          recordId: "stop-1",
          chunk: { kind: "stop" },
          timestamp: 2000,
        },
      ]),
      "http://localhost"
    );
    let resolveStop!: () => void;
    const stopConsumed = new Promise<void>((resolve) => {
      resolveStop = resolve;
    });

    manager.on(sessionId, io, (data) => {
      if ((data as { kind?: string }).kind !== "stop") return;
      resolveStop();
      return true;
    });
    await stopConsumed;

    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBeUndefined();

    const message = await manager.onceRecord(sessionId, io);
    expect(message.ok && message.output.id).toBe("message-0");
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(1);

    manager.disconnectStream(sessionId, io);
    manager.disconnect();
  });
});

describe("StandardSessionStreamManager — ingest (a record handed over by a wake)", () => {
  const sessionId = "session-ingest";
  const io = "in" as const;

  // `.in` record bodies are the appended part string, which the tail parses
  // as JSON (`onPart`). A hand-over carries the same string.
  const messageBody = (seqNum: number) =>
    JSON.stringify({ kind: "message", payload: { id: `u${seqNum}` } });
  const stopBody = JSON.stringify({ kind: "stop" });

  const handover = (seqNum: number, body = messageBody(seqNum)) => ({
    id: `part-${seqNum}`,
    seqNum,
    body,
  });
  const tailed = (seqNum: number, body = messageBody(seqNum)) => ({
    id: String(seqNum),
    recordId: `part-${seqNum}`,
    chunk: body,
    timestamp: seqNum * 1000,
  });
  const delivered = (seqNum: number): SessionStreamRecord => ({
    id: `part-${seqNum}`,
    seqNum,
    data: { kind: "message", payload: { id: `u${seqNum}` } },
  });

  it("hands the record to a pending once() waiter", async () => {
    const { apiClient } = resumableApiClient([]);
    const manager = new StandardSessionStreamManager(apiClient, "http://localhost");
    manager.setLastSeqNum(sessionId, io, 41);
    const pending = manager.onceRecord(sessionId, io);
    manager.disconnectStream(sessionId, io);

    expect(manager.ingest(sessionId, io, handover(42))).toBe(true);

    await expect(pending).resolves.toEqual({ ok: true, output: delivered(42) });
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(42);
    manager.disconnect();
  });

  it("hands the record to a registered handler, which can consume it", () => {
    const { apiClient } = resumableApiClient([]);
    const manager = new StandardSessionStreamManager(apiClient, "http://localhost");
    manager.setLastSeqNum(sessionId, io, 41);
    const seen: SessionStreamRecord[] = [];
    manager.onRecord(sessionId, io, (record) => {
      seen.push(record);
      return true;
    });
    manager.disconnectStream(sessionId, io);

    expect(manager.ingest(sessionId, io, handover(42))).toBe(true);

    expect(seen).toEqual([delivered(42)]);
    expect(manager.peekRecord(sessionId, io)).toBeUndefined();
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(42);
    manager.disconnect();
  });

  it("buffers the record when nothing consumes it, for the next once()", async () => {
    const { apiClient } = resumableApiClient([]);
    const manager = new StandardSessionStreamManager(apiClient, "http://localhost");
    manager.setLastSeqNum(sessionId, io, 41);

    expect(manager.ingest(sessionId, io, handover(42))).toBe(true);
    expect(manager.peekRecord(sessionId, io)).toEqual(delivered(42));

    await expect(manager.onceRecord(sessionId, io)).resolves.toEqual({
      ok: true,
      output: delivered(42),
    });
    manager.disconnectStream(sessionId, io);
    manager.disconnect();
  });

  it("moves the high-water, so the reconnected tail starts after the record", async () => {
    const channelRecords: Array<ReturnType<typeof tailed>> = [];
    const { apiClient, cursors } = resumableApiClient(channelRecords);
    const manager = new StandardSessionStreamManager(apiClient, "http://localhost");
    manager.setLastSeqNum(sessionId, io, 41);
    const seen: number[] = [];
    let resolveNext!: () => void;
    const nextArrived = new Promise<void>((resolve) => {
      resolveNext = resolve;
    });
    manager.onRecord(sessionId, io, (record) => {
      seen.push(record.seqNum);
      if (record.seqNum === 43) resolveNext();
      return true;
    });
    manager.disconnectStream(sessionId, io);
    // Both land while the run is suspended. S2 keeps 42, so a tail that
    // resumed from 41 would deliver it a second time.
    channelRecords.push(tailed(42), tailed(43));

    expect(manager.ingest(sessionId, io, handover(42))).toBe(true);
    expect(manager.lastSeqNum(sessionId, io)).toBe(42);

    manager.reconnectStream(sessionId, io);
    await nextArrived;

    expect(cursors.at(-1)).toBe("42");
    expect(seen).toEqual([42, 43]);
    manager.disconnectStream(sessionId, io);
    manager.disconnect();
  });

  it("delivers a later tailed record once, after the ingested one", async () => {
    const { apiClient } = resumableApiClient([tailed(42), tailed(43)]);
    const manager = new StandardSessionStreamManager(apiClient, "http://localhost");
    manager.setLastSeqNum(sessionId, io, 41);

    expect(manager.ingest(sessionId, io, handover(42))).toBe(true);

    const first = await manager.onceRecord(sessionId, io);
    const second = await manager.onceRecord(sessionId, io);
    expect([first, second]).toEqual([
      { ok: true, output: delivered(42) },
      { ok: true, output: delivered(43) },
    ]);
    expect(manager.peekRecord(sessionId, io)).toBeUndefined();
    manager.disconnectStream(sessionId, io);
    manager.disconnect();
  });

  // A declined hand-over is the caller's cue to read the record from the
  // tail, which is always correct; accepting one the tail would also deliver
  // is a duplicate.
  it.each([
    {
      name: "at the high-water",
      seqNum: 41,
      arrange: (_manager: StandardSessionStreamManager) => {},
    },
    {
      name: "below the high-water",
      seqNum: 40,
      arrange: (_manager: StandardSessionStreamManager) => {},
    },
    {
      // A hand-over has no S2 timestamp, so the filter can't be applied to it.
      name: "while a min-timestamp filter is set",
      seqNum: 42,
      arrange: (manager: StandardSessionStreamManager) =>
        manager.setMinTimestamp(sessionId, io, 1000),
    },
    {
      // The live tail's read started before the hand-over moved the cursor.
      name: "while a tail is live on the channel",
      seqNum: 42,
      arrange: (manager: StandardSessionStreamManager) => manager.reconnectStream(sessionId, io),
    },
  ])("declines a record $name and changes nothing", ({ seqNum, arrange }) => {
    const { apiClient } = resumableApiClient([]);
    const manager = new StandardSessionStreamManager(apiClient, "http://localhost");
    manager.setLastSeqNum(sessionId, io, 41);
    manager.setLastDispatchedSeqNum(sessionId, io, 41);
    const seen: SessionStreamRecord[] = [];
    manager.onRecord(sessionId, io, (record) => {
      seen.push(record);
      return true;
    });
    manager.disconnectStream(sessionId, io);
    arrange(manager);

    expect(manager.ingest(sessionId, io, handover(seqNum))).toBe(false);

    expect(seen).toEqual([]);
    expect(manager.peekRecord(sessionId, io)).toBeUndefined();
    expect(manager.lastSeqNum(sessionId, io)).toBe(41);
    expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(41);
    manager.disconnectStream(sessionId, io);
    manager.disconnect();
  });

  // characterization: the tailed case passes on the base by design; it is the
  // reference the ingested case must match.
  it.each(["tailed", "ingested"] as const)(
    "keeps the unconsumed and committed cursors the same for a %s record",
    async (path) => {
      const { apiClient } = resumableApiClient(
        path === "tailed" ? [tailed(41), tailed(42, stopBody)] : []
      );
      const manager = new StandardSessionStreamManager(apiClient, "http://localhost");
      // The boot cursor, as chat.agent seeds it from the last turn-complete.
      manager.setLastDispatchedSeqNum(sessionId, io, 40);
      let resolveStop!: () => void;
      const stopConsumed = new Promise<void>((resolve) => {
        resolveStop = resolve;
      });
      manager.on(sessionId, io, (data) => {
        if ((data as { kind?: string }).kind !== "stop") return;
        resolveStop();
        return true;
      });

      if (path === "ingested") {
        manager.disconnectStream(sessionId, io);
        expect(manager.ingest(sessionId, io, handover(41))).toBe(true);
        expect(manager.ingest(sessionId, io, handover(42, stopBody))).toBe(true);
      }
      await stopConsumed;
      manager.disconnectStream(sessionId, io);

      // The stop at 42 was consumed, the message at 41 is still waiting.
      expect(manager.lastSeqNum(sessionId, io)).toBe(42);
      expect(manager.peekRecord(sessionId, io)).toEqual(delivered(41));
      expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(40);

      manager.consumeRecord(sessionId, io, 41);
      expect(manager.peekRecord(sessionId, io)).toBeUndefined();
      expect(manager.lastDispatchedSeqNum(sessionId, io)).toBe(42);
      manager.disconnect();
    }
  );

  // Catches: the wake's reader registered after the hand-over is dispatched, so a handler that
  // consumes the record takes it from the reader, or the reader opening the tail before the
  // hand-over, which makes `ingest` decline it. A tail delivers to a registered reader first and
  // still shows the record to every handler; a declined hand-over reaches the reader from the tail.
  it.each([
    { name: "handed over", seqNum: 42, reconnectFrom: "42" },
    { name: "declined", seqNum: 41, reconnectFrom: "41" },
  ])("onceRecordAfterWake gives the reader a $name record first", async (row) => {
    const channelRecords: Array<ReturnType<typeof tailed>> = [];
    const { apiClient, cursors } = resumableApiClient(channelRecords);
    const manager = new StandardSessionStreamManager(apiClient, "http://localhost");
    manager.setLastSeqNum(sessionId, io, 41);
    const seen: number[] = [];
    manager.onRecord(sessionId, io, (record) => {
      seen.push(record.seqNum);
      return true;
    });
    manager.disconnectStream(sessionId, io);
    // Appended while the run is suspended.
    channelRecords.push(tailed(42));
    const cursorsBeforeWake = cursors.length;

    const read = manager.onceRecordAfterWake(sessionId, io, handover(row.seqNum));
    expect(cursors.length).toBe(cursorsBeforeWake);
    manager.reconnectStream(sessionId, io);

    await expect(read).resolves.toEqual({ ok: true, output: delivered(42) });
    expect(seen).toEqual([42]);
    expect(cursors.at(-1)).toBe(row.reconnectFrom);
    manager.disconnectStream(sessionId, io);
    manager.disconnect();
  });

  // Catches: a second append of the waking part (a retry whose claim failed open, so the part sits
  // at two consecutive seqs) reaching handlers as a new record after a hand-over. A re-read sees
  // both copies on one connection, whose part-id dedupe drops the second; the tail reconnected
  // after a hand-over starts past the first copy, so it must already count that part as seen.
  // characterization: the re-read row passes on the base by design.
  it.each([
    { path: "the re-read", handOver: false, reconnectFrom: "40" },
    { path: "the hand-over", handOver: true, reconnectFrom: "41" },
  ])(
    "skips a second copy of the waking part at the next seq on $path",
    async ({ handOver, reconnectFrom }) => {
      const channel = await sseInChannel();
      const manager = new StandardSessionStreamManager(channel.apiClient, channel.url);
      try {
        manager.setLastSeqNum(sessionId, io, 40);
        const seen: SessionStreamRecord[] = [];
        let resolveLater!: () => void;
        const laterArrived = new Promise<void>((resolve) => {
          resolveLater = resolve;
        });
        manager.onRecord(sessionId, io, (record) => {
          seen.push(record);
          if (record.seqNum === 43) resolveLater();
          return true;
        });
        manager.disconnectStream(sessionId, io);
        // Appended while the run is suspended: the waking part, its retried copy, a later part.
        channel.append(41, "part-41", messageBody(41));
        channel.append(42, "part-41", messageBody(41));
        channel.append(43, "part-43", messageBody(43));

        if (handOver) expect(manager.ingest(sessionId, io, handover(41))).toBe(true);
        manager.reconnectStream(sessionId, io);
        await laterArrived;

        expect(seen).toEqual([delivered(41), delivered(43)]);
        expect(channel.cursors.at(-1)).toBe(reconnectFrom);
      } finally {
        manager.disconnectStream(sessionId, io);
        await channel.close();
      }
    }
  );

  // Catches: the resumed tail dropping the handed-over id as it opens, so a tail closed before
  // its first record (a suspend straight after the wake, an error reconnect) leaves the next tail
  // unseeded and the retried copy right after the hand-over reaches handlers as a new record.
  // Once a tail has read past the hand-over the next one resumes after that record, so the id is
  // no longer needed and a later record carrying it is delivered.
  // characterization: the read-past row passes on the base by design.
  it.each([
    { path: "a resumed tail closed before its first record", readPast: false },
    { path: "a resumed tail that read past the hand-over", readPast: true },
  ])("seeds the next tail with the handed-over part id after $path", async ({ readPast }) => {
    const channel = await sseInChannel();
    const manager = new StandardSessionStreamManager(channel.apiClient, channel.url);
    try {
      manager.setLastSeqNum(sessionId, io, 40);
      const seen: SessionStreamRecord[] = [];
      manager.onRecord(sessionId, io, (record) => {
        seen.push(record);
        return true;
      });
      const waitForSeq = (seqNum: number) =>
        vi.waitFor(() => expect(seen.at(-1)?.seqNum).toBe(seqNum));
      manager.disconnectStream(sessionId, io);
      channel.append(41, "part-41", messageBody(41));
      if (readPast) channel.append(42, "part-42", messageBody(42));
      expect(manager.ingest(sessionId, io, handover(41))).toBe(true);

      manager.reconnectStream(sessionId, io);
      if (readPast) await waitForSeq(42);
      else await vi.waitFor(() => expect(channel.cursors.at(-1)).toBe("41"));
      manager.disconnectStream(sessionId, io);

      // Appended while suspended again: a copy of the handed-over part, then a later part.
      const copySeq = readPast ? 43 : 42;
      channel.append(copySeq, "part-41", messageBody(41));
      channel.append(copySeq + 1, `part-${copySeq + 1}`, messageBody(copySeq + 1));
      manager.reconnectStream(sessionId, io);
      await waitForSeq(copySeq + 1);

      const later = delivered(copySeq + 1);
      const copy = { ...delivered(41), seqNum: copySeq };
      expect(seen).toEqual(
        readPast ? [delivered(41), delivered(42), copy, later] : [delivered(41), later]
      );
    } finally {
      manager.disconnectStream(sessionId, io);
      await channel.close();
    }
  });

  // Catches: the hand-over handing user code anything other than what a re-read of the same
  // record would, for a body the record output codec could mangle (a newline in it, leading or
  // trailing whitespace, a lone surrogate, an empty or very large body) or one the manager's JSON
  // parse turns into a primitive. The append stores the part once; a re-read takes it from the S2
  // envelope (`{ data, id }`), a hand-over from the waitpoint's record output.
  // characterization: both paths deliver the same record on the base by construction.
  const bigText = 'aé😀\n"\\ '.repeat(44_000);
  it.each([
    {
      name: "non-ASCII text and emoji with surrogate pairs",
      part: JSON.stringify({ kind: "message", text: "héllo wörld 日本語 😀 👩‍👩‍👧 𝄞" }),
    },
    { name: "a lone surrogate", part: "before \uD83D after" },
    {
      name: "a JSON object with escaped newlines, tabs, quotes and backslashes",
      part: JSON.stringify({ text: 'a\nb\r\nc\td "quoted" back\\slash' }),
    },
    { name: "pretty-printed JSON with literal newlines", part: '{\n  "a": 1\n}\n' },
    { name: "multi-line text that isn't JSON", part: "line one\nline two\r\n\tline three\n" },
    { name: "a body starting with { that isn't JSON", part: '{"kind": "message",\n  oops' },
    { name: 'top-level JSON "string"', part: '"string"' },
    { name: "top-level JSON 123", part: "123" },
    { name: "top-level JSON 1e400", part: "1e400" },
    { name: "top-level JSON 12345678901234567890", part: "12345678901234567890" },
    { name: "top-level JSON null", part: "null" },
    { name: "top-level JSON []", part: "[]" },
    { name: 'top-level JSON [1,{"a":[null]}]', part: '[1,{"a":[null]}]' },
    { name: "an empty object", part: "{}" },
    { name: "the empty string", part: "" },
    {
      name: "a ~600 KiB JSON body",
      part: JSON.stringify({ kind: "message", text: bigText }),
    },
  ])(
    "delivers the same record, code unit for code unit, on the hand-over and the re-read path for $name",
    async ({ part }) => {
      const seqNum = 42;
      const partId = "part-42";

      const reRead = await deliveredOnReRead(seqNum, partId, part);
      const handedOver = deliveredOnHandOver(seqNum, partId, part);

      expect(reRead).toMatchObject({ id: partId, seqNum });
      expect(handedOver).toStrictEqual(reRead);
    },
    // Longer than the 5 s delivery poll, so a stalled read fails on its assertion and still cleans up.
    15_000
  );

  // The record a handler receives when a resumed tail reads `part`, stored at `seqNum` the way the
  // append route stores it.
  async function deliveredOnReRead(
    seqNum: number,
    partId: string,
    part: string
  ): Promise<SessionStreamRecord> {
    const channel = await sseInChannel();
    const manager = new StandardSessionStreamManager(channel.apiClient, channel.url);
    try {
      manager.setLastSeqNum(sessionId, io, seqNum - 1);
      const seen: SessionStreamRecord[] = [];
      manager.onRecord(sessionId, io, (record) => {
        seen.push(record);
        return true;
      });
      manager.disconnectStream(sessionId, io);
      channel.append(seqNum, partId, part);
      manager.reconnectStream(sessionId, io);
      await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5_000 });
      return seen[0]!;
    } finally {
      manager.disconnectStream(sessionId, io);
      await channel.close();
    }
  }

  // The record a handler receives when a wake hands `part` over in its waitpoint's record output.
  function deliveredOnHandOver(seqNum: number, partId: string, part: string): SessionStreamRecord {
    const output = encodeSessionRecordOutput({ seqNum, id: partId }, part);
    const record = decodeSessionRecordOutput(output, SESSION_RECORD_OUTPUT_TYPE);
    if (!record) throw new Error("The record output did not decode");
    const { apiClient } = resumableApiClient([]);
    const manager = new StandardSessionStreamManager(apiClient, "http://localhost");
    try {
      manager.setLastSeqNum(sessionId, io, seqNum - 1);
      const seen: SessionStreamRecord[] = [];
      manager.onRecord(sessionId, io, (received) => {
        seen.push(received);
        return true;
      });
      manager.disconnectStream(sessionId, io);
      expect(manager.ingest(sessionId, io, record)).toBe(true);
      expect(seen).toHaveLength(1);
      return seen[0]!;
    } finally {
      manager.disconnect();
    }
  }
});
