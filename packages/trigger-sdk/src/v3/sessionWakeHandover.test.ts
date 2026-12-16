import { createServer } from "node:http";
import { once } from "node:events";
import {
  apiClientManager,
  encodeSessionRecordOutput,
  SESSION_RECORD_OUTPUT_TYPE,
  SessionChannelRouter,
  type ApiClient,
  type WaitpointTokenResult,
} from "@trigger.dev/core/v3";
import {
  runInMockTaskContext,
  StandardSessionStreamManager,
  type MockTaskContextOptions,
} from "@trigger.dev/core/v3/test";
import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import { slimSubmitMessageForWire } from "./ai-shared.js";
import { waitForChatRouteAfterIdle } from "./chatRouteWait.js";
import { sessions } from "./sessions.js";

const SESSION = "session_handover";

type ChannelRecord = { seqNum: number; id: string; body: string };
type WaitRequest = { lastSeqNum?: number; outputFormat?: string; idempotencyKey?: string };

/**
 * The session's `.in` channel as S2 holds it. A subscribe delivers every record after the
 * `lastEventId` it sends, the way S2 resumes a read, then parks until aborted. `cursors` lists the
 * `lastEventId` of each subscribe, so a test can see where each read started. Its first record
 * takes `firstSeq`, as on a channel whose earlier records were trimmed or read by earlier turns.
 * With `networkDelay`, the records arrive on a later turn of the event loop than the subscribe, as
 * a real read's do; without it they arrive during the subscribe call.
 */
function inChannel({
  firstSeq = 0,
  networkDelay = false,
}: { firstSeq?: number; networkDelay?: boolean } = {}) {
  const records: ChannelRecord[] = [];
  const cursors: Array<string | undefined> = [];
  const apiClient = {
    async subscribeToSessionStream(
      _session: string,
      _io: "in" | "out",
      options?: {
        lastEventId?: string;
        signal?: AbortSignal;
        onPart?: (part: { id: string; recordId: string; chunk: string; timestamp: number }) => void;
      }
    ) {
      cursors.push(options?.lastEventId);
      const after = options?.lastEventId === undefined ? -1 : Number(options.lastEventId);
      if (networkDelay) await new Promise<void>((resolve) => setImmediate(resolve));
      for (const record of records) {
        if (record.seqNum <= after) continue;
        options?.onPart?.({
          id: String(record.seqNum),
          recordId: record.id,
          chunk: record.body,
          timestamp: record.seqNum,
        });
      }
      const signal = options?.signal;
      // eslint-disable-next-line require-yield
      return (async function* () {
        if (!signal || signal.aborted) return;
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        );
      })();
    },
  } as unknown as ApiClient;

  return {
    apiClient,
    cursors,
    append(data: unknown): ChannelRecord {
      return this.appendBody(JSON.stringify(data));
    },
    /** Append `body` as the record's text, the way a raw HTTP append stores it. */
    appendBody(body: string): ChannelRecord {
      const seqNum = firstSeq + records.length;
      const record = { seqNum, id: `part-${seqNum}`, body };
      records.push(record);
      return record;
    },
  };
}

type InChannel = ReturnType<typeof inChannel>;

/** What the webapp completes a waiter that asked for the record format with. */
const recordOutput = (record: ChannelRecord): WaitpointTokenResult => ({
  ok: true,
  output: encodeSessionRecordOutput(record, record.body),
  outputType: SESSION_RECORD_OUTPUT_TYPE,
});
/** What a webapp without the record format completes every waiter with: the raw body. */
const rawOutput = (record: ChannelRecord): WaitpointTokenResult => ({
  ok: true,
  output: record.body,
  outputType: "application/json",
});

/**
 * Run `fn` as task code whose `.in` channel is `channel`, read through a real
 * `StandardSessionStreamManager`. The wait route is a local HTTP server that blocks the run and
 * records each request body; the run resumes from `wake`, which plays the send that lands while
 * the run is suspended and returns what the webapp would complete the waitpoint with.
 */
async function runSuspendingTask<T>(
  channel: InChannel,
  wake: (request: WaitRequest, wakeIndex: number) => WaitpointTokenResult,
  fn: (manager: StandardSessionStreamManager) => Promise<T>
): Promise<{ result: T; requests: WaitRequest[] }> {
  const requests: WaitRequest[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (!request.url?.endsWith("/session-streams/wait")) {
        response.writeHead(404).end();
        return;
      }
      requests.push(JSON.parse(body) as WaitRequest);
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          waitpointId: `waitpoint_${requests.length}`,
          isCached: false,
          isBlocked: true,
        })
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing server address");

  let wakes = 0;
  const runtimeManager: NonNullable<MockTaskContextOptions["runtimeManager"]> = {
    disable() {},
    waitForWaitpoint: async () => wake(requests.at(-1)!, wakes++),
    waitForTask: () => Promise.reject(new Error("not used")),
    waitForBatch: () => Promise.reject(new Error("not used")),
  };
  const manager = new StandardSessionStreamManager(channel.apiClient, "http://s2.invalid");

  try {
    const result = await apiClientManager.runWithConfig(
      { baseURL: `http://127.0.0.1:${address.port}`, accessToken: "test-credential" },
      () =>
        runInMockTaskContext(() => fn(manager), {
          sessionStreamManager: manager,
          runtimeManager,
        })
    );
    return { result, requests };
  } finally {
    manager.disconnectStream(SESSION, "in");
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
}

const message = (text: string) => ({ kind: "message", text });
// A bound so a lost record fails the case instead of hanging it; it never elapses on a pass.
const NEXT_RECORD_TIMEOUT_MS = 2_000;

describe("session.in.wait() resumed by a wake that hands the record over", () => {
  // Catches: a resumed wait reading the waking record back from the channel (a second read on
  // the critical path), the hand-over skipping or repeating the record after it, or the wait
  // request not asking the webapp for the record format.
  it("returns the waking record and resumes the channel after it", async () => {
    const channel = inChannel();
    channel.append(message("read before the wait"));

    const { result, requests } = await runSuspendingTask(
      channel,
      () => {
        const woke = channel.append(message("woke the run"));
        channel.append(message("sent while resuming"));
        return recordOutput(woke);
      },
      async () => {
        const input = sessions.open(SESSION).in;
        const before = await input.once();
        const woke = await input.wait();
        const next = await input.once({ timeoutMs: NEXT_RECORD_TIMEOUT_MS });
        return { before, woke, next, left: input.peek() };
      }
    );

    expect(requests).toEqual([expect.objectContaining({ lastSeqNum: 0, outputFormat: "record" })]);
    expect(result).toEqual({
      before: { ok: true, output: message("read before the wait") },
      woke: { ok: true, output: message("woke the run") },
      next: { ok: true, output: message("sent while resuming") },
      left: undefined,
    });
    // The first read, then the reconnect after the wake: it starts after the handed-over record.
    expect(channel.cursors).toEqual([undefined, "1"]);
  });

  // Catches: taking a hand-over that is not exactly the next record (a record lost or delivered
  // out of order), or acting on an output that is not a well-formed record. Each falls back to
  // reading from the wait's cursor, which delivers every record once, in order.
  // characterization: the base always re-reads, so these pass there by design.
  it.each([
    {
      name: "a record past the next one (an earlier record still unread)",
      readFirst: true,
      wake: (channel: InChannel) => {
        channel.append(message("first unread"));
        return recordOutput(channel.append(message("second unread")));
      },
      reconnectFrom: "0",
    },
    {
      name: "an unknown cursor (nothing read before the wait)",
      readFirst: false,
      wake: (channel: InChannel) => {
        channel.append(message("second unread"));
        return recordOutput({ seqNum: 1, id: "part-1", body: JSON.stringify(message("x")) });
      },
      reconnectFrom: undefined,
    },
    {
      name: "a raw body from a webapp without the record format",
      readFirst: true,
      wake: (channel: InChannel) => {
        const woke = channel.append(message("first unread"));
        channel.append(message("second unread"));
        return rawOutput(woke);
      },
      reconnectFrom: "0",
    },
    {
      name: "an offloaded output",
      readFirst: true,
      wake: (channel: InChannel) => {
        channel.append(message("first unread"));
        channel.append(message("second unread"));
        return {
          ok: true,
          output: "packets/run_test/waitpoint_1.json",
          outputType: "application/store",
        };
      },
      reconnectFrom: "0",
    },
    {
      name: "a malformed header",
      readFirst: true,
      wake: (channel: InChannel) => {
        const woke = channel.append(message("first unread"));
        channel.append(message("second unread"));
        return {
          ok: true,
          output: `{"seqNum":1}\n${woke.body}`,
          outputType: SESSION_RECORD_OUTPUT_TYPE,
        };
      },
      reconnectFrom: "0",
    },
  ])("falls back to re-reading on $name", async ({ readFirst, wake, reconnectFrom }) => {
    const channel = inChannel();
    channel.append(readFirst ? message("read before the wait") : message("first unread"));

    const { result } = await runSuspendingTask(
      channel,
      () => wake(channel),
      async () => {
        const input = sessions.open(SESSION).in;
        if (readFirst) await input.once();
        const woke = await input.wait();
        const next = await input.once({ timeoutMs: NEXT_RECORD_TIMEOUT_MS });
        return { woke, next, left: input.peek() };
      }
    );

    expect(result).toEqual({
      woke: { ok: true, output: message("first unread") },
      next: { ok: true, output: message("second unread") },
      left: undefined,
    });
    expect(channel.cursors.at(-1)).toBe(reconnectFrom);
  });

  // Catches: the SDK delivering a hand-over the stream manager declined, which repeats a record
  // the run already received but had not consumed when it suspended.
  // characterization: the base always re-reads, so this passes there by design.
  it("falls back when the run already received the handed-over record", async () => {
    const channel = inChannel();
    channel.append(message("read before the wait"));
    // Received with the first read, but nothing consumes it before the wait.
    const received = channel.append(message("received, unconsumed"));

    const { result, requests } = await runSuspendingTask(
      channel,
      () => {
        channel.append(message("sent while suspended"));
        // The wait route completes at once with the first record after the cursor.
        return recordOutput(received);
      },
      async () => {
        const input = sessions.open(SESSION).in;
        await input.once();
        const woke = await input.wait();
        const next = await input.once({ timeoutMs: NEXT_RECORD_TIMEOUT_MS });
        return { woke, next, left: input.peek() };
      }
    );

    expect(requests).toEqual([expect.objectContaining({ lastSeqNum: 0 })]);
    expect(result).toEqual({
      woke: { ok: true, output: message("received, unconsumed") },
      next: { ok: true, output: message("sent while suspended") },
      left: undefined,
    });
    expect(channel.cursors).toEqual([undefined, "1"]);
  });

  // Catches: a delayed drain completing the run's next wait with a record the run already
  // consumed (the append of seq 42 drains the wait registered with cursor 42) and the SDK
  // delivering that record a second time instead of reading 43 from the cursor. Two layers each
  // refuse this on their own: the SDK's next-record guard and the stream manager's high-water
  // refusal, so these rows fail only if both go. Each layer alone is pinned elsewhere: the guard
  // by "a record past the next one" and "an unknown cursor", the high-water by "falls back when
  // the run already received the handed-over record".
  // characterization: the base always re-reads, so this passes there by design.
  it.each([
    { name: "at the cursor", handedOverSeq: 42 },
    { name: "below the cursor", handedOverSeq: 40 },
  ])("a handed-over record $name falls back to re-reading", async ({ handedOverSeq }) => {
    const channel = inChannel({ firstSeq: 40 });
    const consumed = [40, 41, 42].map((seq) => channel.append(message(`consumed ${seq}`)));

    const { result, requests } = await runSuspendingTask(
      channel,
      () => {
        channel.append(message("43"));
        channel.append(message("44"));
        return recordOutput(consumed.find((record) => record.seqNum === handedOverSeq)!);
      },
      async () => {
        const input = sessions.open(SESSION).in;
        for (const _record of consumed) await input.once();
        const woke = await input.wait();
        const next = await input.once({ timeoutMs: NEXT_RECORD_TIMEOUT_MS });
        return { woke, next, left: input.peek() };
      }
    );

    expect(requests).toEqual([expect.objectContaining({ lastSeqNum: 42 })]);
    expect(result).toEqual({
      woke: { ok: true, output: message("43") },
      next: { ok: true, output: message("44") },
      left: undefined,
    });
    expect(channel.cursors).toEqual([undefined, "42"]);
  });

  // Catches: a wait with an idempotency key asking for the record format, or taking a record
  // output as a hand-over. A waitpoint shared through the key can be completed for another
  // waiter: an older SDK's raw waiter reusing the key, or a wait on another channel through an
  // environment-wide key. Such a wait stays raw and re-reads from its cursor. The wait without
  // a key asking for the record format is pinned by the first case.
  it.each([
    { name: "a raw body", wake: (woke: ChannelRecord) => rawOutput(woke) },
    {
      name: "another channel's record completed in the record format",
      wake: (_woke: ChannelRecord) =>
        recordOutput({ seqNum: 1, id: "other-1", body: JSON.stringify(message("other channel")) }),
    },
  ])("a wait with an idempotency key stays raw and re-reads on $name", async ({ wake }) => {
    const channel = inChannel();
    channel.append(message("read before the wait"));

    const { result, requests } = await runSuspendingTask(
      channel,
      () => {
        const woke = channel.append(message("first unread"));
        channel.append(message("second unread"));
        return wake(woke);
      },
      async () => {
        const input = sessions.open(SESSION).in;
        await input.once();
        const woke = await input.wait({ idempotencyKey: "shared-key" });
        const next = await input.once({ timeoutMs: NEXT_RECORD_TIMEOUT_MS });
        return { woke, next, left: input.peek() };
      }
    );

    expect(requests).toEqual([
      expect.objectContaining({ lastSeqNum: 0, idempotencyKey: "shared-key" }),
    ]);
    expect(requests[0]).not.toHaveProperty("outputFormat");
    expect(result).toEqual({
      woke: { ok: true, output: message("first unread") },
      next: { ok: true, output: message("second unread") },
      left: undefined,
    });
    expect(channel.cursors).toEqual([undefined, "0"]);
  });

  // Catches: the handed-over record dispatched before wait()'s reader is registered, so a `.on()`
  // listener that consumes its kind takes it and wait() returns a later record or hangs. A wait
  // that re-reads registers its reader before the tail delivers: the reader gets the record and
  // every listener still sees it. Both paths must behave the same, consuming listener or not.
  // characterization: the re-read rows, and the hand-over row whose listener leaves the record,
  // pass on the base by design.
  it.each(
    [
      { path: "the hand-over", wake: recordOutput, reconnectFrom: "1" },
      { path: "the re-read", wake: rawOutput, reconnectFrom: "0" },
    ].flatMap((row) => [
      { ...row, listener: "consumes", consumes: true },
      { ...row, listener: "leaves", consumes: false },
    ])
  )(
    "wait() returns the waking record a listener $listener, on $path",
    async ({ wake, reconnectFrom, consumes }) => {
      // A real read is never delivered during the subscribe, so the re-read reaches the reader the
      // wait registers after its wake, as it does in production.
      const channel = inChannel({ networkDelay: true });
      channel.append(message("read before the wait"));
      const seen: unknown[] = [];
      let sawBoth!: () => void;
      const listenerSawBoth = new Promise<void>((resolve) => (sawBoth = resolve));

      const { result } = await runSuspendingTask(
        channel,
        () => {
          const woke = channel.append(message("woke the run"));
          channel.append(message("sent while resuming"));
          return wake(woke);
        },
        async () => {
          const input = sessions.open(SESSION).in;
          await input.once();
          const listener = input.on((data) => {
            seen.push(data);
            if (seen.length === 2) sawBoth();
            return consumes;
          });
          try {
            const woke = await within(input.wait(), NEXT_RECORD_TIMEOUT_MS);
            const listenerDone = await within(listenerSawBoth, NEXT_RECORD_TIMEOUT_MS);
            return { woke, listenerDone, left: input.peek() };
          } finally {
            listener.off();
          }
        }
      );

      expect(result).toEqual({
        woke: { ok: true, output: message("woke the run") },
        listenerDone: undefined,
        left: consumes ? undefined : message("sent while resuming"),
      });
      expect(seen).toEqual([message("woke the run"), message("sent while resuming")]);
      expect(channel.cursors.at(-1)).toBe(reconnectFrom);
    }
  );
});

/** `promise`'s value, or "timed out" once `ms` pass, so a lost record fails a case instead of hanging it. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | "timed out"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timed out">((resolve) => {
    timer = setTimeout(() => resolve("timed out"), ms);
  });
  try {
    return await Promise.race([promise, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

describe("session.in.wait() record data", () => {
  const bodies = [
    { name: 'top-level JSON "hello"', body: '"hello"' },
    { name: "text that isn't JSON", body: "hello" },
    { name: "a JSON-encoded string that looks like JSON", body: JSON.stringify('{"a":1}') },
    { name: 'top-level JSON "123"', body: '"123"' },
    { name: "top-level JSON 123", body: "123" },
    { name: "top-level JSON 1e400", body: "1e400" },
    { name: "JSON [1e400]", body: "[1e400]" },
    { name: "top-level JSON 12345678901234567890", body: "12345678901234567890" },
    { name: "top-level JSON null", body: "null" },
    { name: "top-level JSON []", body: "[]" },
    { name: 'JSON [1,{"a":[null]}]', body: '[1,{"a":[null]}]' },
    { name: "an empty object", body: "{}" },
    { name: "the empty string", body: "" },
    { name: "a lone surrogate", body: "before \uD83D after" },
    { name: "multi-line text that isn't JSON", body: "line one\nline two\r\n\tline three\n" },
    { name: "a body starting with { that isn't JSON", body: '{"kind": "message",\n  oops' },
  ];

  const readers = [
    {
      reader: "wait()",
      read: (input: ReturnType<typeof sessions.open>["in"]) => input.wait(),
    },
    {
      reader: "waitWithIdleTimeout() suspend phase",
      read: (input: ReturnType<typeof sessions.open>["in"]) =>
        input.waitWithIdleTimeout({ idleTimeoutInSeconds: 0 }),
    },
  ];

  // Catches: a resumed wait parsing the record's data a second time, which fails the run on a
  // string that isn't JSON on its own and changes the type of one that is. The value must match
  // what once() returns for the same body read live.
  it.each(
    bodies.flatMap((row) =>
      readers.flatMap((reader) => [
        { ...row, ...reader, path: "hand-over", output: recordOutput },
        { ...row, ...reader, path: "re-read", output: rawOutput },
      ])
    )
  )("$reader returns $name as once() does ($path)", async ({ body, read, output }) => {
    const channel = inChannel();
    channel.appendBody(body);

    const { result } = await runSuspendingTask(
      channel,
      () => output(channel.appendBody(body)),
      async () => {
        const input = sessions.open(SESSION).in;
        const live = await input.once();
        const woke = await read(input);
        return { live, woke };
      }
    );

    expect(result.live.ok).toBe(true);
    expect(result.woke).toStrictEqual(result.live);
  });
});

describe("chat.agent's suspended route wait with a hand-over", () => {
  const chatMessage = (text: string) => ({
    kind: "message",
    payload: { chatId: SESSION, trigger: "submit-message", messages: [{ id: text, role: "user" }] },
  });
  const stop = { kind: "stop" };
  // A tool approval as the transport writes it (`chat.ts`, `sendMessages`): the assistant message
  // `addToolApprovalResponse` leaves, slimmed by `slimSubmitMessageForWire`, in a `message` record.
  const toolApproval = (approved: boolean) => ({
    kind: "message",
    payload: {
      message: slimSubmitMessageForWire({
        id: "assistant-1",
        role: "assistant",
        parts: [
          { type: "step-start" },
          { type: "text", text: "I need your approval to search." },
          {
            type: "tool-search",
            toolCallId: "call-1",
            state: "approval-responded",
            input: { q: "invoices" },
            approval: { id: "approval-1", approved, ...(approved ? {} : { reason: "not now" }) },
          },
        ],
      } as unknown as UIMessage),
      chatId: SESSION,
      trigger: "submit-message",
    },
  });

  // The same route table and `.in` wiring chat.agent installs (`ai.ts`, `CHAT_INPUT_ROUTES` and
  // `attachChatInputRouter`), so the router sees each record as chat.agent's would.
  function chatRouter(manager: StandardSessionStreamManager) {
    const router = new SessionChannelRouter({
      kindOf: (data) => (data as { kind?: string } | undefined)?.kind,
      routes: [
        { name: "messages", delivery: "queue", replayable: true, kinds: ["message"] },
        { name: "stop", delivery: "at-arrival", replayable: false, kinds: ["stop"] },
      ],
    });
    manager.onRecord(SESSION, "in", (record) => {
      router.ingest(record);
      return true;
    });
    return router;
  }

  // Each send lands while the run is suspended, in order; `wakes[i]` lists the sends that land
  // before wake i, and the first of them is the record that wakes the run.
  const scenarios = [
    {
      name: "a message wakes the run",
      wakes: [[chatMessage("m1")]],
      expected: { record: chatMessage("m1"), stops: 0, queued: [], cursors: [0] },
    },
    {
      name: "a stop wakes the run",
      wakes: [[stop], [chatMessage("m1")]],
      expected: { record: chatMessage("m1"), stops: 1, queued: [], cursors: [0, 1] },
    },
    {
      name: "a stop right after a message while suspended",
      wakes: [[chatMessage("m1"), stop]],
      expected: { record: chatMessage("m1"), stops: 1, queued: [], cursors: [0] },
    },
    {
      name: "two messages while suspended",
      wakes: [[chatMessage("m1"), chatMessage("m2")]],
      expected: { record: chatMessage("m1"), stops: 0, queued: [chatMessage("m2")], cursors: [0] },
    },
    {
      // A steer sent while the run is suspended is a message record like any other send.
      name: "a steer while suspended",
      wakes: [[chatMessage("steer")]],
      expected: { record: chatMessage("steer"), stops: 0, queued: [], cursors: [0] },
    },
    {
      // A Head Start approval answer is the same record, sent once the user approves.
      name: "a tool approval wakes the run",
      wakes: [[toolApproval(true)]],
      expected: { record: toolApproval(true), stops: 0, queued: [], cursors: [0] },
    },
    {
      name: "a tool denial wakes the run",
      wakes: [[toolApproval(false)]],
      expected: { record: toolApproval(false), stops: 0, queued: [], cursors: [0] },
    },
    {
      name: "a message right after a tool approval while suspended",
      wakes: [[toolApproval(true), chatMessage("m2")]],
      expected: {
        record: toolApproval(true),
        stops: 0,
        queued: [chatMessage("m2")],
        cursors: [0],
      },
    },
  ];

  // Catches: the hand-over changing what chat.agent's route wait returns, what reaches the stop
  // route, what stays queued, or which cursor each re-registered wait sends. The re-read path is
  // main's behaviour (main ignores the output), and both must match the same expectation.
  // characterization: main ignores the output, so both paths pass there by design.
  it.each(
    scenarios.flatMap((scenario) => [
      { ...scenario, path: "hand-over", output: recordOutput },
      { ...scenario, path: "re-read", output: rawOutput },
    ])
  )("$name ($path)", async ({ wakes, expected, output }) => {
    const channel = inChannel();
    channel.append(chatMessage("answered before the wait"));

    const { result, requests } = await runSuspendingTask(
      channel,
      (_request, wakeIndex) => {
        const [first] = wakes[wakeIndex]!.map((data) => channel.append(data));
        return output(first!);
      },
      async (manager) => {
        const router = chatRouter(manager);
        let stops = 0;
        router.on("stop", () => {
          stops++;
        });
        const answered = await router.next("messages", { timeoutMs: NEXT_RECORD_TIMEOUT_MS });
        expect(answered?.data).toEqual(chatMessage("answered before the wait"));

        const waited = await waitForChatRouteAfterIdle(router, "messages", {
          postWakeTimeoutMs: 0,
          wake: (timeout, lastSeqNum) =>
            sessions.open(SESSION).in.awaitWake({ timeout, lastSeqNum }),
        });
        const queued: unknown[] = [];
        for (let record = router.peek("messages"); record; record = router.peek("messages")) {
          queued.push((await router.next("messages", { timeoutMs: 0 }))?.data);
        }
        return { waited, stops, queued };
      }
    );

    expect(result.waited).toMatchObject({ ok: true, record: { data: expected.record } });
    expect(result.stops).toBe(expected.stops);
    expect(result.queued).toEqual(expected.queued);
    expect(requests.map((request) => request.lastSeqNum)).toEqual(expected.cursors);
  });
});
