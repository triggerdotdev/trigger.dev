import {
  mockChatAgent,
  type MockChatAgentHarness,
  type TestOutRecord,
} from "../src/v3/test/index.js";

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { simulateReadableStream, stepCountIs, streamText, tool, type UIMessageChunk } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { chat } from "../src/v3/ai.js";
import { TriggerChatTransport, type ChatSessionPersistedState } from "../src/v3/chat.js";
import { loopback, type LoopbackOptions } from "./helpers/session-loopback.js";

/**
 * A chat's steering messages (`sendPendingMessage`), through a real
 * `TriggerChatTransport` against the real `chat.agent` runtime, joined by a loopback
 * that serves `.in` / `.out` the way the server does (as `chat-session-client.test.ts`
 * does). The ids of the steers not yet taken by the agent are the session snapshot's
 * `pendingSteerIds`.
 */

type SessionClientView = {
  getSnapshot(): { pendingSteerIds: readonly string[]; persisted: ChatSessionPersistedState };
  subscribe(cb: () => void): () => void;
};

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

type PromptMessage = { role: string; content: unknown };

function lastUserText(prompt: unknown): string {
  const msgs = (Array.isArray(prompt) ? prompt : []) as PromptMessage[];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role !== "user") continue;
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

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

let agentSeq = 0;

/** Reads chunks until `isTarget` matches one, returning every chunk read. */
async function readUntil(
  reader: ReadableStreamDefaultReader<UIMessageChunk>,
  isTarget: (chunk: UIMessageChunk) => boolean
): Promise<UIMessageChunk[]> {
  const seen: UIMessageChunk[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) throw new Error("the stream ended before the chunk this test waits for");
    seen.push(next.value);
    if (isTarget(next.value)) return seen;
  }
}

const deltaStartingWith = (prefix: string) => (chunk: UIMessageChunk) =>
  chunk.type === "text-delta" && chunk.delta.startsWith(prefix);

const recordHeader = (record: TestOutRecord, name: string) =>
  record.headers.find(([key]) => key === name)?.[1];

/**
 * A control record of this subtype; for a turn start, `inSeq` is the `.in` seq it answers
 * (for a `turn-join` with a single seq, the one it folds in).
 */
const isControl = (record: TestOutRecord, subtype: string, inSeq?: string) =>
  recordHeader(record, "trigger-control") === subtype &&
  (inSeq === undefined || recordHeader(record, "turn-start-in-seq") === inSeq);

/** A turn's boundary that committed `.in` through `seq` or later. */
const boundaryThrough = (seq: number) => (record: TestOutRecord) =>
  isControl(record, "turn-complete") &&
  Number(recordHeader(record, "session-in-event-id") ?? -1) >= seq;

describe("a chat session's steering messages", () => {
  let restore: () => void = () => {};
  let harness: MockChatAgentHarness | undefined;
  let release: Array<() => void> = [];

  afterEach(async () => {
    for (const open of release) open();
    release = [];
    restore();
    restore = () => {};
    await harness?.close();
    harness = undefined;
  });

  const send = (
    transport: TriggerChatTransport,
    chatId: string,
    text: string,
    abortSignal?: AbortSignal
  ) =>
    transport.sendMessages({
      trigger: "submit-message",
      chatId,
      messageId: undefined,
      messages: [userMessage(text, `u-${text}`)],
      abortSignal,
    });

  /** Resolves once the agent has written a `.out` record `isTarget` matches. */
  const outRecordWritten = (isTarget: (record: TestOutRecord) => boolean) =>
    new Promise<void>((resolve) => {
      if (harness!.outRecords.some(isTarget)) return resolve();
      const off = harness!.onOutRecord((record) => {
        if (!isTarget(record)) return;
        off();
        resolve();
      });
    });

  /** The stop the app sends when it aborts a send's stream: refused, so the agent never sees it. */
  const loseTheStop: LoopbackOptions = {
    refuseAppend: (messageId) =>
      messageId === undefined
        ? Response.json({ error: "refused by the test" }, { status: 400 })
        : undefined,
  };

  /** Reads a stream to its end, returning every chunk. */
  async function drain(stream: ReadableStream<UIMessageChunk>): Promise<UIMessageChunk[]> {
    const reader = stream.getReader();
    const chunks: UIMessageChunk[] = [];
    for (let r = await reader.read(); !r.done; r = await reader.read()) chunks.push(r.value);
    return chunks;
  }

  const open = (
    agent: { id: string },
    transportOptions: { watch?: boolean } = {},
    loopbackOptions: LoopbackOptions = {}
  ) => {
    harness = mockChatAgent(agent, { chatId: `chat-${agent.id}` });
    const served = loopback(harness, loopbackOptions);
    restore = served.restore;
    const chatId = harness.chatId;
    const transport = new TriggerChatTransport({
      task: "test-agent",
      accessToken: () => "pat_test",
      sessions: { [chatId]: { publicAccessToken: "pat_test" } },
      ...transportOptions,
    });
    const client = (
      transport as unknown as { sessions: Map<string, SessionClientView> }
    ).sessions.get(chatId)!;
    return { chatId, transport, client, appends: served.state.appends };
  };

  /** A turn with two steps: a tool call that blocks until `openTool`, then an answer. */
  function twoStepAgent(
    pendingMessages: Parameters<typeof chat.agent>[0]["pendingMessages"] = {
      shouldInject: () => true,
    }
  ) {
    const toolEntered = deferred();
    const toolGate = deferred();
    release.push(toolGate.resolve);
    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        const isToolStep = step++ % 2 === 0;
        const chunks: LanguageModelV3StreamPart[] = isToolStep
          ? [
              { type: "tool-input-start", id: "tc", toolName: "gate" },
              { type: "tool-input-delta", id: "tc", delta: JSON.stringify({ q: "x" }) },
              { type: "tool-input-end", id: "tc" },
              {
                type: "tool-call",
                toolCallId: "tc",
                toolName: "gate",
                input: JSON.stringify({ q: "x" }),
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: USAGE,
              },
            ]
          : [
              { type: "text-start", id: "t1" },
              { type: "text-delta", id: "t1", delta: `ANSWER(${lastUserText(prompt)})` },
              { type: "text-end", id: "t1" },
              { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: USAGE },
            ];
        return {
          stream: simulateReadableStream({ chunks, initialDelayInMs: null, chunkDelayInMs: null }),
        };
      },
    });
    const gateTool = tool({
      description: "blocks until the test opens it",
      inputSchema: z.object({ q: z.string() }),
      execute: async () => {
        toolEntered.resolve();
        await toolGate.promise;
        return "ok";
      },
    });
    const agent = chat.agent({
      id: `chat-session-steer.two-step.${agentSeq++}`,
      pendingMessages,
      run: async ({ messages, signal }) =>
        streamText({
          model,
          messages,
          abortSignal: signal,
          ...chat.toStreamTextOptions(),
          tools: { gate: gateTool },
          stopWhen: stepCountIs(5),
        }),
    });
    return { agent, toolEntered: toolEntered.promise, openTool: toolGate.resolve };
  }

  /**
   * A turn of one step, so it has no boundary to inject at: it answers `a:` `b:` `c:`
   * deltas, holding the last two back until the message's gate opens. The agent
   * accepts injection, which a one-step turn never reaches.
   */
  function oneStepAgent() {
    const gates = new Map<string, Promise<void>>();
    const gate = (text: string) => {
      const held = deferred();
      release.push(held.resolve);
      gates.set(text, held.promise);
      return held.resolve;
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
      id: `chat-session-steer.one-step.${agentSeq++}`,
      pendingMessages: { shouldInject: () => true },
      run: async ({ messages, signal }) => streamText({ model, messages, abortSignal: signal }),
    });
    return { agent, model, gate };
  }

  // Catches: a steer the agent cannot inject (a turn with no step boundary left, here
  // one step) being sent a second time as a new message, which the agent then answers
  // twice. That was the chat hooks' behaviour (the steer re-sent when the turn ended);
  // the session client must send it once and let the agent answer it from `.in`. Held
  // in a watching transport, whose stream follows the turn the agent opens for it.
  it(
    "sends a steering message the agent does not inject once, and the agent answers it once",
    { timeout: 20_000 },
    async () => {
      const { agent, model, gate } = oneStepAgent();
      const openFirst = gate("one");
      const { chatId, transport, appends } = open(agent, { watch: true });

      const reader = (await send(transport, chatId, "one")).getReader();
      await readUntil(reader, deltaStartingWith("a:"));
      expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(true);

      openFirst();
      await readUntil(reader, deltaStartingWith("c:two"));

      expect(appends.map((a) => a.payload.message?.id)).toEqual(["u-one", "steer-1"]);
      expect(model.doStreamCalls.map((call) => lastUserText(call.prompt))).toEqual(["one", "two"]);
    }
  );

  // Catches: a steer whose body cannot be serialised (BigInt metadata) no longer rejecting
  // with the serialisation error, sending something anyway, or being listed before the
  // throw and never removed (its append never ran, so no turn answers it). Nothing is
  // tracked, and a later steer works.
  it(
    "rejects a steering message whose body cannot be serialised, appends nothing and lists nothing",
    { timeout: 20_000 },
    async () => {
      const { agent, toolEntered, openTool } = twoStepAgent();
      const { chatId, transport, client, appends } = open(agent);
      let snapshotChanges = 0;
      client.subscribe(() => snapshotChanges++);

      const reader = (await send(transport, chatId, "one")).getReader();
      await toolEntered;
      const changesBeforeSteer = snapshotChanges;

      await expect(
        transport.sendPendingMessage(chatId, userMessage("big", "steer-big"), { n: 1n })
      ).rejects.toThrow(/BigInt/);
      expect(appends.map((a) => a.payload.message?.id)).toEqual(["u-one"]);
      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
      expect(snapshotChanges).toBe(changesBeforeSteer);

      expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(true);
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-1"]);

      openTool();
      await readUntil(reader, (chunk) => chunk.type === "data-pending-message-injected");
      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
    }
  );

  // Catches: a steer's id left out of the snapshot (a view cannot tell a steer still
  // waiting from one the agent took), or never cleared once the agent injects it. And the
  // new state reaching `onSessionChange`, which fires only where the session record is
  // committed: a steer is not part of it.
  it(
    "lists a steering message from its send until the agent injects it, without calling onSessionChange",
    { timeout: 20_000 },
    async () => {
      const { agent, toolEntered, openTool } = twoStepAgent();
      const saved: Array<ChatSessionPersistedState | null> = [];
      const { chatId, transport, client } = open(agent);
      transport.setOnSessionChange((_id, session) => saved.push(session));
      let snapshotChanges = 0;
      client.subscribe(() => snapshotChanges++);

      const reader = (await send(transport, chatId, "one")).getReader();
      await toolEntered;
      const savedBeforeSteer = saved.length;
      const changesBeforeSteer = snapshotChanges;
      expect(client.getSnapshot().pendingSteerIds).toEqual([]);

      expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(true);

      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-1"]);
      expect(snapshotChanges).toBe(changesBeforeSteer + 1);
      expect(saved).toHaveLength(savedBeforeSteer);

      openTool();
      await readUntil(reader, (chunk) => chunk.type === "data-pending-message-injected");

      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
      expect(snapshotChanges).toBe(changesBeforeSteer + 2);
      expect(saved).toHaveLength(savedBeforeSteer);

      // The record is still saved where it always was: at the turn's end.
      for (let r = await reader.read(); !r.done; r = await reader.read());
      expect(saved.length).toBeGreaterThan(savedBeforeSteer);
      expect(saved.at(-1)?.isStreaming).toBe(false);
    }
  );

  // Catches: a steer whose append failed staying listed (it was never made), or a failed
  // second send of an id dropping the id although the first landed: each send is its own
  // entry, so the id stays listed until the first one's turn starts.
  it(
    "drops a steering message whose append fails, and keeps an id listed when only a second send of it fails",
    { timeout: 20_000 },
    async () => {
      const { agent, gate } = oneStepAgent();
      const openFirst = gate("one");
      const { chatId, transport, client } = open(
        agent,
        { watch: true },
        {
          refuseAppend: (messageId, attempt) =>
            messageId === "steer-0" || (messageId === "steer-1" && attempt === 2)
              ? Response.json({ error: "refused by the test" }, { status: 400 })
              : undefined,
        }
      );

      const reader = (await send(transport, chatId, "one")).getReader();
      await readUntil(reader, deltaStartingWith("a:"));
      expect(await transport.sendPendingMessage(chatId, userMessage("zero", "steer-0"))).toBe(
        false
      );
      expect(client.getSnapshot().pendingSteerIds).toEqual([]);

      expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(true);
      expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(false);
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-1"]);

      openFirst();
      await readUntil(reader, deltaStartingWith("c:one"));
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-1"]);

      await readUntil(reader, deltaStartingWith("a:two"));
      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
    }
  );

  // Catches: a steer's id staying listed after the agent opened its own turn (the steer
  // was not injected: its turn is the next one), which would show a steer waiting on a
  // reply that is already streaming. The marker that starts a turn names the `.in` seq it
  // answers, which is the steer's append, not its message id. A watching stream reads on
  // into that turn; the next case covers a send's stream, which does not.
  it(
    "drops a steering message's id when the agent's turn for it starts",
    { timeout: 20_000 },
    async () => {
      const { agent, gate } = oneStepAgent();
      const openFirst = gate("one");
      const { chatId, transport, client } = open(agent, { watch: true });

      const reader = (await send(transport, chatId, "one")).getReader();
      await readUntil(reader, deltaStartingWith("a:"));
      expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(true);
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-1"]);

      // The first turn ends without injecting it: still waiting.
      openFirst();
      await readUntil(reader, deltaStartingWith("c:one"));
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-1"]);

      // Its own turn starts, ahead of the first chunk of its reply.
      await readUntil(reader, deltaStartingWith("a:two"));
      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
    }
  );

  // Catches: the case above passing only because a watching stream reads on. A send's
  // stream ends at its own turn's boundary, so nothing reads the steer's turn while it
  // runs: the id stays listed then (a known limit), and the next read past that turn's
  // start must drop it.
  it(
    "drops a steering message's id when the next send reads its turn's start, after a send's stream ended",
    { timeout: 20_000 },
    async () => {
      const { agent, gate } = oneStepAgent();
      const openFirst = gate("one");
      const openSecond = gate("two");
      const { chatId, transport, client } = open(agent);

      const reader = (await send(transport, chatId, "one")).getReader();
      await readUntil(reader, deltaStartingWith("a:"));
      expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(true);
      openFirst();
      for (let r = await reader.read(); !r.done; r = await reader.read());

      // The steer's own turn is answering, and no stream reads it.
      await outRecordWritten(
        (record) =>
          typeof record.chunk === "object" &&
          (record.chunk as { delta?: unknown }).delta === "a:two"
      );
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-1"]);

      openSecond();
      await outRecordWritten(boundaryThrough(2));
      const answer = await drain(await send(transport, chatId, "three"));
      expect(answer).toContainEqual(expect.objectContaining({ delta: "c:three" }));
      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
    }
  );

  // Catches: a steer marker skipped by the stop gate. A stopped turn's stream ends before
  // it reads the turn's tail, so the next send reads that tail gated, delivering nothing
  // up to the stopped turn's boundary. The markers in that tail still say the agent took
  // the steer: it was consumed whatever the gate drops. The stop is lost here so the agent
  // goes on to take the steer, as it does when the stop lands after it did.
  it.each<{
    marker: string;
    pendingMessages: Parameters<typeof twoStepAgent>[0];
    sign: (record: TestOutRecord) => boolean;
  }>([
    {
      marker: "injects it",
      pendingMessages: { shouldInject: () => true },
      sign: (record: TestOutRecord) =>
        (record.chunk as { type?: unknown } | undefined)?.type === "data-pending-message-injected",
    },
    {
      marker: "folds it in with a turn-join",
      pendingMessages: { shouldInject: () => true, prepare: () => [] },
      sign: (record: TestOutRecord) => isControl(record, "turn-join"),
    },
  ])(
    "drops a steering message's id when the agent $marker during a stopped turn the next send skips",
    { timeout: 20_000 },
    async ({ pendingMessages, sign }) => {
      const { agent, toolEntered, openTool } = twoStepAgent(pendingMessages);
      const { chatId, transport, client } = open(agent, {}, loseTheStop);

      const stop = new AbortController();
      await send(transport, chatId, "one", stop.signal);
      await toolEntered;
      expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(true);
      stop.abort();
      openTool();
      await outRecordWritten(boundaryThrough(1));
      expect(harness!.outRecords.some(sign)).toBe(true);

      const answer = await drain(await send(transport, chatId, "three"));

      // The gate dropped the stopped turn's tail, the marker with it.
      expect(answer.some((chunk) => chunk.type === "data-pending-message-injected")).toBe(false);
      expect(answer).toContainEqual(expect.objectContaining({ delta: "ANSWER(three)" }));
      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
    }
  );

  // Catches: the same for a turn start. A later send stopped before the agent reached
  // it gates every turn up to its own boundary, the steer's own turn among them.
  it(
    "drops a steering message's id when its turn starts ahead of a stopped send the next send skips",
    { timeout: 20_000 },
    async () => {
      const { agent, gate } = oneStepAgent();
      const openFirst = gate("one");
      const { chatId, transport, client } = open(agent, {}, loseTheStop);

      const reader = (await send(transport, chatId, "one")).getReader();
      await readUntil(reader, deltaStartingWith("a:"));
      expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(true);
      const stop = new AbortController();
      await send(transport, chatId, "three", stop.signal);
      stop.abort();
      openFirst();
      await outRecordWritten(boundaryThrough(3));
      expect(harness!.outRecords.some((record) => isControl(record, "turn-start", "2"))).toBe(true);

      const answer = await drain(await send(transport, chatId, "four"));

      expect(answer.some((chunk) => chunk.type === "text-delta" && /two/.test(chunk.delta))).toBe(
        false
      );
      expect(answer).toContainEqual(expect.objectContaining({ delta: "c:four" }));
      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
    }
  );

  // Catches: a steer the agent consumed through a `turn-join` that injected nothing
  // (`prepare` returned no model messages) staying listed for good: it never gets a turn
  // of its own, and nothing else clears it.
  it(
    "drops a steering message's id when the agent folds it into the running turn without injecting it",
    { timeout: 20_000 },
    async () => {
      const { agent, toolEntered, openTool } = twoStepAgent({
        shouldInject: () => true,
        prepare: () => [],
      });
      const { chatId, transport, client } = open(agent);

      const reader = (await send(transport, chatId, "one")).getReader();
      await toolEntered;
      expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(true);
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-1"]);

      openTool();
      for (let r = await reader.read(); !r.done; r = await reader.read());

      // The scenario: the steer was folded in by a `turn-join`, with no injection chunk.
      const records = harness!.outRecords;
      expect(
        records.some((r) =>
          r.headers.some(([k, v]) => k === "trigger-control" && v === "turn-join")
        )
      ).toBe(true);
      expect(JSON.stringify(records.map((r) => r.chunk))).not.toContain(
        "data-pending-message-injected"
      );
      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
    }
  );

  // Catches: the same join read before the append's response is back. The `turn-join`
  // names a seq no entry has yet, so it must be kept for the acknowledgement, as a turn
  // start's is, or the id stays listed once the response lands.
  it(
    "drops a steering message's id when its turn-join was read before the append was acknowledged",
    { timeout: 20_000 },
    async () => {
      const { agent, toolEntered, openTool } = twoStepAgent({
        shouldInject: () => true,
        prepare: () => [],
      });
      const heldAck = deferred();
      release.push(heldAck.resolve);
      const { chatId, transport, client } = open(
        agent,
        {},
        { holdAppendResponse: (id) => (id === "steer-1" ? heldAck.promise : undefined) }
      );

      const reader = (await send(transport, chatId, "one")).getReader();
      await toolEntered;
      const steered = transport.sendPendingMessage(chatId, userMessage("two", "steer-1"));
      openTool();
      for (let r = await reader.read(); !r.done; r = await reader.read());
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-1"]);

      heldAck.resolve();
      expect(await steered).toBe(true);
      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
    }
  );

  // Catches: a steer sent while the agent is idle, whose turn-start marker is read before
  // the append's response comes back. The marker then matched no entry (its seq was not
  // known yet) and was never looked at again, so the id stayed listed for good.
  it(
    "drops a steering message's id when its turn started before the append was acknowledged",
    { timeout: 20_000 },
    async () => {
      const { agent, gate } = oneStepAgent();
      const openFirst = gate("one");
      const heldAck = deferred();
      release.push(heldAck.resolve);
      const { chatId, transport, client } = open(
        agent,
        { watch: true },
        { holdAppendResponse: (id) => (id === "steer-1" ? heldAck.promise : undefined) }
      );

      const reader = (await send(transport, chatId, "one")).getReader();
      await readUntil(reader, deltaStartingWith("a:"));
      openFirst();
      await readUntil(reader, (chunk) => chunk.type === "finish");

      // The agent is idle. Its reply to the steer streams while the append is still unanswered.
      const steered = transport.sendPendingMessage(chatId, userMessage("two", "steer-1"));
      await readUntil(reader, deltaStartingWith("a:two"));
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-1"]);

      heldAck.resolve();
      expect(await steered).toBe(true);
      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
    }
  );

  // Catches: the published list keeping its old order when the oldest send of an id that
  // was sent twice leaves. The distinct count did not change, so the snapshot was not
  // republished and kept ["A", "B"] while the pending sends read B then A, against "oldest
  // first".
  it(
    "lists the pending steering ids oldest first when the first of two sends of an id leaves",
    { timeout: 20_000 },
    async () => {
      const { agent, gate } = oneStepAgent();
      const openFirst = gate("one");
      const { chatId, transport, client, appends } = open(agent, { watch: true });

      const reader = (await send(transport, chatId, "one")).getReader();
      await readUntil(reader, deltaStartingWith("a:"));
      for (const [id, text] of [
        ["A", "first"],
        ["B", "second"],
        ["A", "third"],
      ] as const) {
        expect(await transport.sendPendingMessage(chatId, userMessage(text, id))).toBe(true);
      }
      expect(appends.map((a) => a.payload.message?.id)).toEqual(["u-one", "A", "B", "A"]);
      expect(client.getSnapshot().pendingSteerIds).toEqual(["A", "B"]);

      openFirst();
      await readUntil(reader, deltaStartingWith("c:one"));
      await readUntil(reader, deltaStartingWith("a:first"));

      expect(client.getSnapshot().pendingSteerIds).toEqual(["B", "A"]);
    }
  );

  // Catches: an injection hidden by the turn-join read before it. The join and its
  // injection chunk reach the client while the steer's append is unanswered, so the join
  // settled nothing for the steer yet. The append's answer then names no seq (an older
  // webapp, or a lost idempotency claim), so nothing else would ever clear the steer: the
  // chunk, which does name it, must.
  it(
    "clears a steering message the agent injected before its append was answered, when the answer names no seq",
    { timeout: 20_000 },
    async () => {
      const { agent, toolEntered, openTool } = twoStepAgent();
      const appendReached = deferred();
      const appendAnswer = deferred();
      release.push(appendAnswer.resolve);
      const { chatId, transport, client } = open(
        agent,
        {},
        {
          omitAppendSeq: (id) => id === "steer-1",
          holdAppendResponse: (id) => {
            if (id !== "steer-1") return undefined;
            appendReached.resolve();
            return appendAnswer.promise;
          },
        }
      );

      const reader = (await send(transport, chatId, "one")).getReader();
      await toolEntered;
      const steered = transport.sendPendingMessage(chatId, userMessage("two", "steer-1"));
      await appendReached.promise;
      openTool();
      await readUntil(reader, (chunk) => chunk.type === "data-pending-message-injected");
      appendAnswer.resolve();
      expect(await steered).toBe(true);

      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
    }
  );

  // Catches: a session replaced through `setSession` (a reload does the same)
  // keeping the replaced session's steers listed: they belong to a stream this client no
  // longer follows, and no marker for them will arrive. One change reaches the snapshot's
  // subscribers and `onSessionChange`, as before.
  it(
    "drops every pending steering message when setSession replaces the session",
    { timeout: 20_000 },
    async () => {
      const { agent, toolEntered } = twoStepAgent();
      const saved: Array<ChatSessionPersistedState | null> = [];
      const { chatId, transport, client } = open(agent);
      transport.setOnSessionChange((_id, session) => saved.push(session));

      await (await send(transport, chatId, "one")).getReader().read();
      await toolEntered;
      expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(true);
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-1"]);
      let snapshotChanges = 0;
      client.subscribe(() => snapshotChanges++);
      const savedBefore = saved.length;

      transport.setSession(chatId, { publicAccessToken: "pat_test" });

      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
      expect(snapshotChanges).toBe(1);
      expect(saved).toHaveLength(savedBefore + 1);
    }
  );

  // Catches: a stream of the replaced session clearing the replacement's steer.
  // `setSession` leaves the old stream reading, and its markers name the old session's
  // `.in` seqs, which the replacement numbers on its own. Here the old session's steer
  // and the replacement's both get seq 2, and the old stream reads the turn the agent
  // starts for its own: the replacement's steer is still unread on its `.in`.
  it(
    "keeps the replacement session's steer listed when the replaced session's stream reads a turn start naming its seq",
    { timeout: 20_000 },
    async () => {
      const { agent, gate } = oneStepAgent();
      const openFirst = gate("one");
      const { chatId, transport, client } = open(
        agent,
        { watch: true },
        { replacementSession: { token: "pat_s2", firstSeq: 2 } }
      );

      const reader = (await send(transport, chatId, "one")).getReader();
      await readUntil(reader, deltaStartingWith("a:"));
      expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(true);
      transport.setSession(chatId, { publicAccessToken: "pat_s2" });
      expect(await transport.sendPendingMessage(chatId, userMessage("elsewhere", "steer-s2"))).toBe(
        true
      );
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-s2"]);

      openFirst();
      await readUntil(reader, deltaStartingWith("a:two"));

      expect(harness!.outRecords.some((record) => isControl(record, "turn-start", "2"))).toBe(true);
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-s2"]);
    }
  );

  // Catches: the same for the other two markers. A `turn-join` names the old session's
  // seq; an injection chunk names a message id, which the app can send again to the
  // replacement (the steer it still shows, re-sent after a reload), so the old session's
  // injection of it must not clear the replacement's send.
  it.each<{
    marker: string;
    pendingMessages: Parameters<typeof twoStepAgent>[0];
    replacementSteerId: string;
    replacementFirstSeq: number;
    sign: (record: TestOutRecord) => boolean;
  }>([
    {
      marker: "a turn-join naming its seq",
      pendingMessages: { shouldInject: () => true, prepare: () => [] },
      replacementSteerId: "steer-s2",
      replacementFirstSeq: 2,
      sign: (record: TestOutRecord) => isControl(record, "turn-join", "2"),
    },
    {
      marker: "an injection naming its message id",
      pendingMessages: { shouldInject: () => true },
      replacementSteerId: "steer-1",
      replacementFirstSeq: 7,
      sign: (record: TestOutRecord) =>
        (record.chunk as { type?: unknown } | undefined)?.type === "data-pending-message-injected",
    },
  ])(
    "keeps the replacement session's steer listed when the replaced session's stream reads $marker",
    { timeout: 20_000 },
    async ({ pendingMessages, replacementSteerId, replacementFirstSeq, sign }) => {
      const { agent, toolEntered, openTool } = twoStepAgent(pendingMessages);
      const { chatId, transport, client } = open(
        agent,
        {},
        { replacementSession: { token: "pat_s2", firstSeq: replacementFirstSeq } }
      );

      const reader = (await send(transport, chatId, "one")).getReader();
      await toolEntered;
      expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(true);
      transport.setSession(chatId, { publicAccessToken: "pat_s2" });
      expect(
        await transport.sendPendingMessage(chatId, userMessage("two", replacementSteerId))
      ).toBe(true);
      expect(client.getSnapshot().pendingSteerIds).toEqual([replacementSteerId]);

      openTool();
      for (let r = await reader.read(); !r.done; r = await reader.read());

      expect(harness!.outRecords.some(sign)).toBe(true);
      expect(client.getSnapshot().pendingSteerIds).toEqual([replacementSteerId]);
    }
  );

  /** The two markers a stream reads for a steer sent to its own session mid-turn (seq 2). */
  const markersForTheSteer = [
    {
      marker: "a turn-join",
      pendingMessages: { shouldInject: () => true, prepare: () => [] },
      sign: (record: TestOutRecord) => isControl(record, "turn-join", "2"),
    },
    {
      marker: "an injection",
      pendingMessages: { shouldInject: () => true },
      sign: (record: TestOutRecord) =>
        (record.chunk as { type?: unknown } | undefined)?.type === "data-pending-message-injected",
    },
  ] satisfies Array<{
    marker: string;
    pendingMessages: Parameters<typeof twoStepAgent>[0];
    sign: (record: TestOutRecord) => boolean;
  }>;

  /**
   * A turn running, `setSession` with `token` for the same session, then a steer, which
   * the agent takes at the tool boundary. The turn's stream, which began before the
   * `setSession` and keeps reading, reads the marker. Returns the steers still listed.
   */
  async function steerAfterSetSession(
    token: string,
    { pendingMessages, sign }: (typeof markersForTheSteer)[number]
  ) {
    const { agent, toolEntered, openTool } = twoStepAgent(pendingMessages);
    const { chatId, transport, client } = open(agent);

    const reader = (await send(transport, chatId, "one")).getReader();
    await toolEntered;
    transport.setSession(chatId, { publicAccessToken: token });
    expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(true);
    expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-1"]);

    openTool();
    for (let r = await reader.read(); !r.done; r = await reader.read());

    expect(harness!.outRecords.some(sign)).toBe(true);
    return client.getSnapshot().pendingSteerIds;
  }

  // Catches: the replaced-session guard ignoring the markers of the same session
  // installed again. `setSession` with the session's own token builds a new state, and
  // the turn's stream, which keeps the slot, reads the markers for the steer sent after it.
  it.each(markersForTheSteer)(
    "clears a steer sent after setSession re-installs the same session when the turn's stream reads $marker",
    { timeout: 20_000 },
    async (markers) => {
      expect(await steerAfterSetSession("pat_test", markers)).toEqual([]);
    }
  );

  // characterization: known limit. The state holds no session id, so the guard compares
  // tokens: after `setSession` with a renewed token for the same session, the turn's
  // stream still holds the old token, and its marker for the steer is ignored. The steer
  // stays listed until the next stream's read of it, or the session's close.
  it(
    "characterization: known limit, keeps a steer listed when the turn's stream reads its injection after setSession renewed the same session's token",
    { timeout: 20_000 },
    async () => {
      expect(await steerAfterSetSession("pat_renewed", markersForTheSteer[1]!)).toEqual([
        "steer-1",
      ]);
    }
  );

  // Catches: a session closed by the server keeping steers listed: a
  // closed session takes no more records, so nothing would clear them. The close is
  // reached the way the app reaches it, an append refused as closed. One `onSessionChange`.
  it(
    "drops every pending steering message when the session is closed",
    { timeout: 20_000 },
    async () => {
      const { agent, toolEntered } = twoStepAgent();
      const saved: Array<ChatSessionPersistedState | null> = [];
      const { chatId, transport, client } = open(
        agent,
        {},
        {
          refuseAppend: (id) =>
            id === "steer-2"
              ? Response.json(
                  { ok: false, error: "closed", code: "session_closed", closedReason: "done" },
                  { status: 409 }
                )
              : undefined,
        }
      );
      transport.setOnSessionChange((_id, session) => saved.push(session));

      await (await send(transport, chatId, "one")).getReader().read();
      await toolEntered;
      expect(await transport.sendPendingMessage(chatId, userMessage("two", "steer-1"))).toBe(true);
      expect(client.getSnapshot().pendingSteerIds).toEqual(["steer-1"]);
      const savedBefore = saved.length;

      expect(await transport.sendPendingMessage(chatId, userMessage("three", "steer-2"))).toBe(
        false
      );

      expect(transport.sessionStatus(chatId)).toBe("closed");
      expect(client.getSnapshot().pendingSteerIds).toEqual([]);
      expect(saved).toHaveLength(savedBefore + 1);
      expect(saved.at(-1)?.closed).toBe(true);
    }
  );
});
