import { mockChatAgent, type MockChatAgentHarness } from "../src/v3/test/index.js";

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { simulateReadableStream, stepCountIs, streamText, tool, type UIMessageChunk } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { chat } from "../src/v3/ai.js";
import { TriggerChatTransport } from "../src/v3/chat.js";
import { loopback } from "./helpers/session-loopback.js";

/**
 * A chat's steering messages (`sendPendingMessage`), through a real
 * `TriggerChatTransport` against the real `chat.agent` runtime, joined by a loopback
 * that serves `.in` / `.out` the way the server does (as `chat-session-client.test.ts`
 * does).
 */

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

  const send = (transport: TriggerChatTransport, chatId: string, text: string) =>
    transport.sendMessages({
      trigger: "submit-message",
      chatId,
      messageId: undefined,
      messages: [userMessage(text, `u-${text}`)],
      abortSignal: undefined,
    });

  const open = (agent: { id: string }, transportOptions: { watch?: boolean } = {}) => {
    harness = mockChatAgent(agent, { chatId: `chat-${agent.id}` });
    const served = loopback(harness);
    restore = served.restore;
    const chatId = harness.chatId;
    const transport = new TriggerChatTransport({
      task: "test-agent",
      accessToken: () => "pat_test",
      sessions: { [chatId]: { publicAccessToken: "pat_test" } },
      ...transportOptions,
    });
    return { chatId, transport, appends: served.state.appends };
  };

  /** A turn with two steps: a tool call that blocks until `openTool`, then an answer. */
  function twoStepAgent() {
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
      pendingMessages: { shouldInject: () => true },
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
    return { agent, toolEntered: toolEntered.promise };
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
  // with the serialisation error, or sending something anyway. Its append never runs.
  it(
    "rejects a steering message whose body cannot be serialised, and appends nothing",
    { timeout: 20_000 },
    async () => {
      const { agent, toolEntered } = twoStepAgent();
      const { chatId, transport, appends } = open(agent);

      await (await send(transport, chatId, "one")).getReader().read();
      await toolEntered;

      await expect(
        transport.sendPendingMessage(chatId, userMessage("big", "steer-big"), { n: 1n })
      ).rejects.toThrow(/BigInt/);
      expect(appends.map((a) => a.payload.message?.id)).toEqual(["u-one"]);
    }
  );
});
