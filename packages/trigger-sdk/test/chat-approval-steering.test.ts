import { mockChatAgent } from "../src/v3/test/index.js";

import { sessionStreams } from "@trigger.dev/core/v3";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { readUIMessageStream, simulateReadableStream, stepCountIs, streamText, tool } from "ai";
import type { UIMessage, UIMessageChunk } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { chat } from "../src/v3/ai.js";

/**
 * A steering message that arrives while an approved call runs sits after the assistant message in
 * the history once the turn ends. The next approval answer still merges onto that assistant
 * message, so the turn that carries it should continue it: its output should attach to the call and
 * the reply should keep the message id the browser holds. Neither backend does this yet, so the test
 * below is `it.fails` until they do.
 */

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

const toolCallStep = (toolCallId: string): LanguageModelV3StreamPart[] => [
  { type: "tool-call", toolCallId, toolName: "gated", input: JSON.stringify({ q: toolCallId }) },
  { type: "finish", finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage: USAGE },
];
const textStep = (text: string): LanguageModelV3StreamPart[] => [
  { type: "text-start", id: "t1" },
  { type: "text-delta", id: "t1", delta: text },
  { type: "text-end", id: "t1" },
  { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: USAGE },
];

const user = (id: string, text: string): UIMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text }],
});

type Chunk = { type: string; [key: string]: any };

async function fold(groups: Chunk[][]): Promise<UIMessage> {
  let message: UIMessage | undefined;
  for (const group of groups) {
    const chunks = group.filter((c) => !c.type.startsWith("trigger:"));
    const stream = new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk as unknown as UIMessageChunk);
        controller.close();
      },
    });
    for await (const next of readUIMessageStream({ stream, ...(message ? { message } : {}) })) {
      message = next;
    }
  }
  return message!;
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 8_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

/** The wire message the browser sends once it approved the call. */
const approve = (held: UIMessage, toolCallId: string) => {
  const part = held.parts.find(
    (p) => (p as { toolCallId?: string }).toolCallId === toolCallId
  ) as unknown as { type: string; approval: { id: string } };
  return {
    id: held.id,
    role: "assistant",
    parts: [
      {
        type: part.type,
        toolCallId,
        state: "approval-responded",
        approval: { id: part.approval.id, approved: true },
      },
    ],
  } as unknown as UIMessage;
};

type Backend = "chat.agent" | "chat.createSession";

function build(backend: Backend, id: string) {
  let modelCalls = 0;
  let blocked = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const executed: string[] = [];
  const model = new MockLanguageModelV3({
    doStream: async () => {
      const n = modelCalls++;
      const chunks =
        n === 0 ? toolCallStep("call-1") : n === 1 ? toolCallStep("call-2") : textStep("Done.");
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
  const tools = {
    gated: tool({
      description: "needs approval",
      inputSchema: z.object({ q: z.string() }),
      needsApproval: true,
      execute: async (input) => {
        executed.push(input.q);
        // The first approved call stays running until the test has sent its steering message.
        if (input.q === "call-1") {
          blocked = true;
          await gate;
        }
        return { ok: true };
      },
    }),
  };
  const pendingMessages = { shouldInject: () => true };
  const agent =
    backend === "chat.agent"
      ? chat.agent({
          id,
          pendingMessages,
          run: async ({ messages, signal }) =>
            streamText({
              ...chat.toStreamTextOptions(),
              model,
              messages,
              tools,
              stopWhen: stepCountIs(5),
              abortSignal: signal,
            }),
        })
      : chat.customAgent({
          id,
          run: async (payload, { signal }) => {
            const session = chat.createSession(payload, { signal, pendingMessages });
            for await (const turn of session) {
              await turn.complete(
                streamText({
                  model,
                  messages: turn.messages,
                  tools,
                  stopWhen: stepCountIs(5),
                  abortSignal: turn.signal,
                  prepareStep: turn.prepareStep(),
                })
              );
            }
          },
        });
  return { agent, executed, release, isBlocked: () => blocked };
}

describe.each(["chat.agent", "chat.createSession"] as const)(
  "%s: an approval answered after a steering message",
  (backend) => {
    // Catches: the turn that answers the second approval streaming into a fresh assistant message
    // because the steering message, not the assistant, is last in the history, so the approved
    // call's output cannot attach to the message that holds it.
    // Neither backend continues the answered message yet when a steering message follows it; this
    // becomes `it` once they do.
    it.fails("continues the message that holds the call", { timeout: 30_000 }, async () => {
      const chatId = `approval-steering-${backend}`;
      const built = build(backend, chatId);
      const harness = mockChatAgent(built.agent, { chatId });
      try {
        const first = await harness.sendMessage(user("u1", "go"));
        const held = await fold([first.chunks]);

        const second = harness.sendMessage(approve(held, "call-1"));
        await waitFor(built.isBlocked, "the approved call is running");
        const seqs = sessionStreams as unknown as {
          lastSeqNum: (chatId: string, dir: "in" | "out") => number | undefined;
        };
        const before = seqs.lastSeqNum(chatId, "in") ?? -1;
        void harness.sendMessage(user("u-steer", "steer"));
        await waitFor(() => (seqs.lastSeqNum(chatId, "in") ?? -1) > before, "the steer landed");
        built.release();
        const secondTurn = await second;

        const afterSecond = await fold([first.chunks, secondTurn.chunks]);
        expect(afterSecond.id).toBe(held.id);
        const third = await harness.sendMessage(approve(afterSecond, "call-2"));

        expect(built.executed).toEqual(["call-1", "call-2"]);
        expect(third.chunks.filter((c: Chunk) => c.type === "error")).toEqual([]);
        const start = third.chunks.find((c) => c.type === "start") as
          | { messageId?: string }
          | undefined;
        expect(start?.messageId).toBe(held.id);
        const folded = await fold([first.chunks, secondTurn.chunks, third.chunks]);
        expect(folded.id).toBe(held.id);
        const states = folded.parts
          .filter((p) => p.type === "tool-gated")
          .map((p) => (p as { state: string }).state);
        expect(states).toEqual(["output-available", "output-available"]);
      } finally {
        built.release();
        await harness.close();
      }
    });
  }
);
