/**
 * `AgentChat`'s session mechanics (part ids, steer, close, handover records,
 * clientData, an idle stop, the persisted cursor), driven against the real
 * webapp + Postgres + Redis + s2-lite:
 *
 * - the records an `AgentChat` appends are read back from `.in` through the API
 * - a refused append is the webapp's real 409 for a closed session
 * - `.out` turns are written with the environment's S2 writer, as an agent run would
 * - what `.in` can't show (how many attempts a failing client made, how many
 *   sessions it started) is read off a pass-through `WireTap`
 *
 * Requires a pre-built webapp: pnpm run build --filter webapp
 */
import type { UIMessage } from "ai";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentChat } from "@trigger.dev/sdk/chat";
import type { SessionStreamTestServer } from "@internal/testcontainers/webapp";
import { startSessionStreamTestServer } from "@internal/testcontainers/webapp";
import {
  createSession,
  outProducer,
  readIn,
  seedChatEnv,
  uniqueChatId,
  withApiClient,
  writeReply,
} from "./helpers/sdkChat";
import { WireTap } from "./helpers/wireTap";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

let server: SessionStreamTestServer;
const taps: WireTap[] = [];

beforeAll(async () => {
  server = await startSessionStreamTestServer();
}, 180_000);

afterEach(async () => {
  await Promise.all(taps.splice(0).map((tap) => tap.stop()));
});

afterAll(async () => {
  await server?.stop();
}, 120_000);

const userMessage = (id: string, text: string): UIMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text }],
});

async function drain<T>(stream: ReadableStream<T>): Promise<T[]> {
  const out: T[] = [];
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return out;
}

/** A seeded environment, a tap in front of its webapp, and a chat id. */
async function setup() {
  const env = await seedChatEnv(server);
  const tap = await WireTap.start(env.baseUrl);
  taps.push(tap);
  const chatId = uniqueChatId();
  const producer = outProducer(env, chatId);
  /** Runs `fn` as a caller whose SDK client talks to the webapp through the tap. */
  const run = <T>(fn: () => Promise<T>) => withApiClient(env, tap.url, fn);
  return { env, tap, chatId, producer, run };
}

/** Sends one message on a chat whose agent answers it, resolving to the reply text. */
async function sendAndAnswer(
  chat: AgentChat,
  producer: ReturnType<typeof outProducer>,
  text: string,
  answer = `answer to ${text}`
) {
  const stream = chat.sendMessage(text);
  const sent = await stream;
  await writeReply(producer, answer);
  expect(await sent.text()).toBe(answer);
}

const closeSession = (chatId: string) =>
  server.prisma.session.updateMany({
    where: { externalId: chatId },
    data: { closedAt: new Date(), closedReason: "ended by the test" },
  });

describe("part ids", () => {
  it("gives every append its own X-Part-Id", async () => {
    // Catches: the part id becoming per-client or per-chat, so the server's
    // idempotency check drops every append after the first as a duplicate.
    const { env, tap, chatId, producer, run } = await setup();
    await createSession(env, chatId);

    await run(async () => {
      const chat = new AgentChat({ agent: "test-agent", id: chatId, session: {} });
      const sent = await chat.sendRaw([userMessage("u1", "one")]);
      await writeReply(producer, "one");
      await drain(sent);
      expect(await chat.steer("nudge")).toBe(true);
      const action = await chat.sendAction({ type: "undo" });
      await writeReply(producer, "undone");
      await action.text();
      await chat.stop();
    });

    const records = await readIn(env, chatId);
    expect(records.map((r) => r.body.kind)).toEqual(["message", "message", "message", "stop"]);
    expect(records.every((r) => r.id)).toBe(true);
    expect(new Set(records.map((r) => r.id)).size).toBe(4);
    expect(tap.appends().map((a) => a.status)).toEqual([200, 200, 200, 200]);
  });

  describe("does not retry a failed append", () => {
    // Catches: a retry wrapper added around the append in a refactor, or AgentChat
    // inheriting TriggerChatTransport's recovery (a token refresh on a 401, a
    // replacement session on a 404), which would turn one failed send into several
    // and change what steer and sendAction report. Each status is a real answer
    // from the webapp, and each failing call makes exactly one attempt.
    it("on a closed session (409)", async () => {
      const { env, tap, chatId, run } = await setup();

      await run(async () => {
        const chat = new AgentChat({ agent: "test-agent", id: chatId });
        // Started, so the sends below reach their append; then the conversation ends.
        await chat.preload();
        await closeSession(chatId);
        expect(await chat.steer("nudge")).toBe(false);
        expect(tap.appends().map((a) => a.status)).toEqual([409]);
        await expect(chat.sendAction({ type: "undo" })).rejects.toBeInstanceOf(Error);
        expect(tap.appends().map((a) => a.status)).toEqual([409, 409]);
      });

      expect(await readIn(env, chatId)).toEqual([]);
    });

    it("on a session that does not exist (404), starting no replacement", async () => {
      const { tap, chatId, run } = await setup();
      let startsBefore = 0;

      await run(async () => {
        const chat = new AgentChat({ agent: "test-agent", id: chatId });
        // Started, so the sends below reach their append; then the session is gone.
        await chat.preload();
        await server.prisma.session.updateMany({
          where: { externalId: chatId },
          data: { externalId: `${chatId}-gone` },
        });
        startsBefore = tap.sessionStarts().length;
        expect(await chat.steer("nudge")).toBe(false);
        expect(tap.appends().map((a) => a.status)).toEqual([404]);
        await expect(chat.sendAction({ type: "undo" })).rejects.toBeInstanceOf(Error);
        expect(tap.appends().map((a) => a.status)).toEqual([404, 404]);
      });

      expect(tap.sessionStarts()).toHaveLength(startsBefore);
      expect(await server.prisma.session.count({ where: { externalId: chatId } })).toBe(0);
    });

    // Catches: AgentChat refreshing an append's credentials on a 401 (calling the
    // configured refreshAccessToken and retrying), which today only realtime stream
    // subscriptions do. The callback is configured and would return a valid key, so a
    // refresh would turn the one failed attempt into a successful second one.
    it("on a refused credential (401), refreshing nothing", async () => {
      const { env, tap, chatId, run } = await setup();
      const chat = new AgentChat({ agent: "test-agent", id: chatId });
      await run(() => chat.preload());
      const startsBefore = tap.sessionStarts().length;
      let refreshes = 0;
      const refreshAccessToken = async () => {
        refreshes++;
        return env.apiKey;
      };

      // The same chat, now holding a key the webapp does not know. No stream is open.
      await withApiClient(
        { apiKey: "tr_dev_not_a_real_key" },
        tap.url,
        async () => {
          expect(await chat.steer("nudge")).toBe(false);
          expect(tap.appends().map((a) => a.status)).toEqual([401]);
          await expect(chat.sendAction({ type: "undo" })).rejects.toBeInstanceOf(Error);
          expect(tap.appends().map((a) => a.status)).toEqual([401, 401]);
        },
        { refreshAccessToken }
      );

      expect(refreshes).toBe(0);
      expect(tap.sessionStarts()).toHaveLength(startsBefore);
      expect(await readIn(env, chatId)).toEqual([]);
    });
  });
});

describe("steer", () => {
  it("returns false and appends nothing before the session has started", async () => {
    // Catches: steer starting a session of its own, or appending to one that
    // does not exist yet.
    const { tap, chatId, run } = await setup();

    await run(async () => {
      const chat = new AgentChat({ agent: "test-agent", id: chatId });
      expect(await chat.steer("nudge")).toBe(false);
    });

    expect(tap.appends()).toEqual([]);
    expect(tap.sessionStarts()).toEqual([]);
  });

  it("appends one submit-message carrying the clientData, and returns true", async () => {
    // Catches: a change to the steer payload (trigger, metadata, message
    // parts) that the agent reads.
    const { env, chatId, run } = await setup();
    await createSession(env, chatId);

    await run(async () => {
      const chat = new AgentChat({
        agent: "test-agent",
        id: chatId,
        session: {},
        clientData: { tenant: "t1" },
      });
      expect(await chat.steer("nudge")).toBe(true);
    });

    const records = await readIn(env, chatId);
    expect(records).toHaveLength(1);
    const { kind, payload } = records[0]!.body;
    expect(kind).toBe("message");
    expect(payload).toMatchObject({
      chatId,
      trigger: "submit-message",
      metadata: { tenant: "t1" },
      message: { role: "user", parts: [{ type: "text", text: "nudge" }] },
    });
  });

  it("returns false when the append fails", async () => {
    // Catches: steer letting the append error escape, or reporting true for a
    // message that never reached `.in`.
    const { env, chatId, run } = await setup();
    await createSession(env, chatId);
    await closeSession(chatId);

    await run(async () => {
      const chat = new AgentChat({ agent: "test-agent", id: chatId, session: {} });
      expect(await chat.steer("nudge")).toBe(false);
    });

    expect(await readIn(env, chatId)).toEqual([]);
  });
});

describe("close", () => {
  it("returns false and appends nothing before the session has started", async () => {
    // Catches: close appending a record to a session that was never started.
    const { tap, chatId, run } = await setup();

    await run(async () => {
      const chat = new AgentChat({ agent: "test-agent", id: chatId });
      expect(await chat.close()).toBe(false);
    });

    expect(tap.appends()).toEqual([]);
  });

  it("appends a close message, and the next send starts the session again", async () => {
    // Catches: a change to the close record, or close leaving the client
    // marked started, so the next send no longer calls `sessions.start` before
    // its append. The restart doesn't keep that send off the exiting run:
    // `sessions.start` reuses any run that hasn't finished, as the append does,
    // and the server's recheck after the append is what replaces a run that has
    // ended. The restart is today's behaviour, pinned so a change to it is
    // deliberate.
    const { env, tap, chatId, producer, run } = await setup();

    await run(async () => {
      const chat = new AgentChat({
        agent: "test-agent",
        id: chatId,
        session: {},
        clientData: { tenant: "t1" },
      });
      const first = await chat.sendRaw([userMessage("u1", "one")]);
      await writeReply(producer, "one");
      await drain(first);
      expect(tap.sessionStarts()).toHaveLength(1);

      expect(await chat.close()).toBe(true);
      const records = await readIn(env, chatId);
      expect(records.at(-1)!.body).toEqual({
        kind: "message",
        payload: { chatId, trigger: "close" },
      });

      const second = await chat.sendRaw([userMessage("u2", "two")]);
      await writeReply(producer, "two");
      await drain(second);
      expect(tap.sessionStarts()).toHaveLength(2);
    });
  });
});

describe("handover records", () => {
  it("sendHandover appends a handover record to .in", async () => {
    // Catches: a change to the record sendHandover appends (kind or fields), which
    // a caller dispatching the handover signal by hand depends on.
    const { env, chatId, run } = await setup();
    await createSession(env, chatId);
    const partialAssistantMessage = [{ role: "assistant" as const, content: "partial" }];

    await run(async () => {
      const chat = new AgentChat({ agent: "test-agent", id: chatId, session: {} });
      await chat.sendHandover({ partialAssistantMessage, messageId: "msg-1", isFinal: false });
    });

    expect((await readIn(env, chatId)).map((r) => r.body)).toEqual([
      { kind: "handover", partialAssistantMessage, messageId: "msg-1", isFinal: false },
    ]);
  });

  it("sendHandoverSkip appends a handover-skip record to .in", async () => {
    // Catches: a change to the record sendHandoverSkip appends, which would leave a
    // parked handover-prepare run waiting for a signal that never comes.
    const { env, chatId, run } = await setup();
    await createSession(env, chatId);

    await run(async () => {
      const chat = new AgentChat({ agent: "test-agent", id: chatId, session: {} });
      await chat.sendHandoverSkip();
    });

    expect((await readIn(env, chatId)).map((r) => r.body)).toEqual([{ kind: "handover-skip" }]);
  });
});

describe("clientData", () => {
  it("goes out as metadata on sendRaw, steer and sendAction", async () => {
    // Catches: a send path dropping the configured clientData, so the agent's
    // clientDataSchema sees nothing on that path.
    const { env, chatId, producer, run } = await setup();
    await createSession(env, chatId);

    await run(async () => {
      const chat = new AgentChat({
        agent: "test-agent",
        id: chatId,
        session: {},
        clientData: { tenant: "t1" },
      });
      const sent = await chat.sendRaw([userMessage("u1", "one")]);
      await writeReply(producer, "one");
      await drain(sent);
      await chat.steer("nudge");
      const action = await chat.sendAction({ type: "undo" });
      await writeReply(producer, "undone");
      await action.text();
    });

    const records = await readIn(env, chatId);
    expect(records.map((r) => r.body.payload.trigger)).toEqual([
      "submit-message",
      "submit-message",
      "action",
    ]);
    expect(records.map((r) => r.body.payload.metadata)).toEqual([
      { tenant: "t1" },
      { tenant: "t1" },
      { tenant: "t1" },
    ]);
  });
});

describe("stop() while idle", () => {
  it("answers the first send, appends the stop, then accepts the next send", async () => {
    // Catches: a change to the steps the known failure below starts from, which
    // would let its `it.fails` pass on an earlier throw instead of on the reply.
    const { env, chatId, producer, run } = await setup();
    await createSession(env, chatId);
    let kinds: string[] = [];

    await run(async () => {
      const chat = new AgentChat({ agent: "test-agent", id: chatId, session: {} });
      await sendAndAnswer(chat, producer, "one", "answer 1");
      await chat.stop();
      // The send itself must not throw; only its reply is the known failure. The abort
      // ends a read that would never finish, so no loop outlives the test.
      const controller = new AbortController();
      await chat.sendMessage("two", { abortSignal: controller.signal });
      // Read before aborting: the abort sends its own fire-and-forget stop, which
      // would otherwise land as a fourth record before this read.
      try {
        await vi.waitFor(async () => {
          kinds = (await readIn(env, chatId)).map((r) => r.body.kind);
          expect(kinds).toHaveLength(3);
        });
      } finally {
        controller.abort();
      }
    });

    expect(kinds).toEqual(["message", "stop", "message"]);
  });

  // Catches: a stop() with no turn outstanding leaving the next send unable to
  // finish. It arms the stop gate, so the next turn's own boundary is taken for
  // the stopped turn's and swallowed: nothing is delivered, the turn never
  // completes, and the stream keeps re-reading from the same cursor. The send
  // should complete with its reply; this becomes `it` once it does.
  it.fails("completes the next send with its reply", async () => {
    const { env, chatId, producer, run } = await setup();
    await createSession(env, chatId);

    await run(async () => {
      const chat = new AgentChat({ agent: "test-agent", id: chatId, session: {} });
      await sendAndAnswer(chat, producer, "one", "answer 1");
      await chat.stop();
      // The abort only ends a read that never would, so no loop outlives the test.
      const controller = new AbortController();
      const sent = await chat.sendMessage("two", { abortSignal: controller.signal });
      await writeReply(producer, "answer 2");
      let reply: string | undefined;
      const settled = sent.text().then(
        (text) => (reply = text),
        () => undefined
      );
      try {
        await vi.waitFor(() => expect(reply).toBe("answer 2"), { timeout: 3_000 });
      } finally {
        controller.abort();
        await settled;
      }
    });
  });
});

describe("session.lastEventId mid-turn", () => {
  it("moves to each delivered record's seq, and holds nothing back at the turn's start", async () => {
    // Catches: a change to what the persisted cursor holds mid-turn:
    // today it follows the last delivered chunk, so a reload resumes after it,
    // unlike the transport, which keeps the turn's starting cursor.
    const { env, chatId, producer, run } = await setup();
    await createSession(env, chatId);
    // An earlier turn already on `.out`: the cursor the chat resumes from.
    const earlier = await producer.appendTurnComplete();

    await run(async () => {
      const chat = new AgentChat({
        agent: "test-agent",
        id: chatId,
        session: { lastEventId: String(earlier) },
      });
      const stream = await chat.sendRaw([userMessage("u1", "go")]);
      const reader = stream.getReader();
      try {
        expect(chat.session.lastEventId).toBe(String(earlier));
        // The agent marks where the turn answering the message it just read begins.
        const [sent] = await readIn(env, chatId);
        await producer.appendTurnStart(sent!.seqNum);
        const start = await producer.appendData({ type: "text-start", id: "t" }, "t-s");
        expect((await reader.read()).value?.type).toBe("text-start");
        expect(chat.session.lastEventId).toBe(String(start));
        const delta = await producer.appendData({ type: "text-delta", id: "t", delta: "a" }, "t-d");
        expect((await reader.read()).value?.type).toBe("text-delta");
        expect(chat.session.lastEventId).toBe(String(delta));
      } finally {
        await reader.cancel();
      }
    });
  });
});
