import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { simulateReadableStream, stepCountIs, streamText, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { chat } from "../../src/v3/ai.js";
import { lastUserText, USAGE } from "./mock-model.js";

let agentSeq = 0;

/**
 * A `chat.agent` whose every turn is two steps: a tool call that blocks until the test lets
 * it through, then an answer, `ANSWER(<last user text>)`. A message that reaches the agent
 * while the tool blocks is folded in at the step boundary when `pendingMessages` injects
 * (the default), so the answer is to the last message. `nextToolCall()` must be called
 * before the send whose tool call it waits for; it resolves with the function that lets
 * that call through. `toolEntered` resolves when a tool call enters, whether it blocks
 * or comes after `releaseAll` and goes straight through.
 */
export function toolGatedAgent(
  idPrefix: string,
  options: {
    pendingMessages?: Parameters<typeof chat.agent>[0]["pendingMessages"];
    onBeforeTurnComplete?: Parameters<typeof chat.agent>[0]["onBeforeTurnComplete"];
  } = {}
) {
  const waiting: Array<(open: () => void) => void> = [];
  const held: Array<() => void> = [];
  let released = false;
  let enter!: () => void;
  const toolEntered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const nextToolCall = () =>
    new Promise<() => void>((resolve) => {
      waiting.push(resolve);
    });
  /**
   * Lets every blocked tool call through, and every later one: a test that ends with one
   * blocked cannot close its agent.
   */
  const releaseAll = () => {
    released = true;
    for (const open of held.splice(0)) open();
  };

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
    description: "blocks until the test lets it through",
    inputSchema: z.object({ q: z.string() }),
    execute: async () => {
      enter();
      if (released) return "ok";
      await new Promise<void>((open) => {
        held.push(open);
        waiting.shift()?.(open);
      });
      return "ok";
    },
  });
  const agent = chat.agent({
    id: `${idPrefix}.${agentSeq++}`,
    pendingMessages: options.pendingMessages ?? { shouldInject: () => true },
    onBeforeTurnComplete: options.onBeforeTurnComplete,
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
  return { agent, nextToolCall, toolEntered, releaseAll };
}
