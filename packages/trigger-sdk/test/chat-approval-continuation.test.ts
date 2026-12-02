import { mockChatAgent } from "../src/v3/test/index.js";

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { readUIMessageStream, simulateReadableStream, stepCountIs, streamText, tool } from "ai";
import type { UIMessage, UIMessageChunk } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { chat } from "../src/v3/ai.js";

/**
 * The turn that carries the user's answer to a pending tool call (an ordinary approval, or a tool
 * result from the client) continues the assistant message that holds the call, on both
 * `chat.agent` and `chat.createSession`: the output attaches to the call and the reply keeps the
 * message id the browser already has.
 */

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

const toolCallStep = (toolCallId: string, toolName: string): LanguageModelV3StreamPart[] => [
  { type: "tool-call", toolCallId, toolName, input: JSON.stringify({ q: "go" }) },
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

type Backend = "chat.agent" | "chat.createSession";
type Answer = "approval" | "client-tool-result";

function build(
  backend: Backend,
  id: string,
  answer: Answer,
  /** Prepends a summary message to the history after the answer arrives (compaction). */
  compactBeforeComplete = false
) {
  let modelCalls = 0;
  const executed: unknown[] = [];
  const saved: UIMessage[][] = [];
  const model = new MockLanguageModelV3({
    doStream: async () => {
      const n = modelCalls++;
      const chunks =
        n === 0
          ? toolCallStep("call-1", answer === "approval" ? "gated" : "askUser")
          : textStep("Done.");
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
  const tools = {
    gated: tool({
      description: "needs approval",
      inputSchema: z.object({ q: z.string() }),
      needsApproval: true,
      execute: async (input) => {
        executed.push(input);
        return { ok: true };
      },
    }),
    // No executor: the client answers it.
    askUser: tool({ description: "asks the user", inputSchema: z.object({ q: z.string() }) }),
  };
  const run = (messages: unknown, abortSignal: AbortSignal) =>
    streamText({
      model,
      messages,
      tools,
      stopWhen: stepCountIs(5),
      abortSignal,
    } as never);
  const agent =
    backend === "chat.agent"
      ? chat.agent({
          id,
          run: async ({ messages, signal }) => run(messages, signal),
          onTurnComplete: async ({ uiMessages }) => {
            saved.push([...(uiMessages as UIMessage[])]);
          },
        })
      : chat.customAgent({
          id,
          run: async (payload, { signal }) => {
            const session = chat.createSession(payload, { signal });
            for await (const turn of session) {
              if (compactBeforeComplete && turn.number > 0) {
                await turn.setMessages([
                  user("summary", "Earlier turns, summarised."),
                  ...turn.uiMessages,
                ]);
              }
              await turn.complete(run(turn.messages, turn.signal));
              saved.push([...turn.uiMessages]);
            }
          },
        });
  return { agent, executed, saved, modelCalls: () => modelCalls };
}

describe.each(["chat.agent", "chat.createSession"] as const)(
  "%s: the turn that answers a pending tool call",
  (backend) => {
    // Catches: the answering turn streaming into a fresh assistant message with no tool calls, so
    // the output cannot attach (AI SDK 6 throws "No tool invocation found") and the reply lands
    // under a new id rather than the message the browser holds.
    it.each(["approval", "client-tool-result"] as const)(
      "continues the held message for a %s",
      async (answer) => {
        const built = build(backend, `approval-continuation.${backend}.${answer}`, answer);
        const harness = mockChatAgent(built.agent, {
          chatId: `approval-continuation-${backend}-${answer}`,
        });
        try {
          const first = await harness.sendMessage(user("u1", "go"));
          const held = await fold([first.chunks]);
          const toolType = answer === "approval" ? "tool-gated" : "tool-askUser";
          const call = held.parts.find((p) => p.type === toolType) as { state: string };
          expect(call.state).toBe(answer === "approval" ? "approval-requested" : "input-available");

          const wire = {
            id: held.id,
            role: "assistant",
            parts: [
              answer === "approval"
                ? {
                    type: toolType,
                    toolCallId: "call-1",
                    state: "approval-responded",
                    approval: {
                      id: (call as unknown as { approval: { id: string } }).approval.id,
                      approved: true,
                    },
                  }
                : {
                    type: toolType,
                    toolCallId: "call-1",
                    state: "output-available",
                    output: { answer: "yes" },
                  },
            ],
          } as unknown as UIMessage;
          const second = await harness.sendMessage(wire);

          expect(second.chunks.filter((c: Chunk) => c.type === "error")).toEqual([]);
          const start = second.chunks.find((c) => c.type === "start") as
            | { messageId?: string }
            | undefined;
          expect(start?.messageId).toBe(held.id);
          // The browser applies a client's own result itself; an approval's output streams to it.
          const folded = await fold([first.chunks, second.chunks]);
          expect(folded.id).toBe(held.id);
          if (answer === "approval") {
            expect((folded.parts.find((p) => p.type === toolType) as { state: string }).state).toBe(
              "output-available"
            );
          }
          await vi.waitFor(() => expect(built.saved.length).toBeGreaterThanOrEqual(2));
          const savedReply = built.saved.at(-1)!;
          expect(savedReply.filter((m) => m.role === "assistant").map((m) => m.id)).toEqual([
            held.id,
          ]);
          expect(
            (savedReply.at(-1)!.parts.find((p) => p.type === toolType) as { state: string }).state
          ).toBe("output-available");
          expect(built.executed).toHaveLength(answer === "approval" ? 1 : 0);
        } finally {
          await harness.close();
        }
      }
    );
  }
);

describe("chat.createSession: an answer, then turn.setMessages before complete()", () => {
  // Catches: the continued message being picked by the position it had when the answer arrived, so a
  // setMessages that shifts the history (compaction) made the slice end on another message: the
  // reply then landed under a new id, with the output unable to attach to the call.
  it("still continues the answered message", async () => {
    const built = build("chat.createSession", "approval-continuation.compacted", "approval", true);
    const harness = mockChatAgent(built.agent, { chatId: "approval-continuation-compacted" });
    try {
      const first = await harness.sendMessage(user("u1", "go"));
      const held = await fold([first.chunks]);
      const call = held.parts.find((p) => p.type === "tool-gated") as unknown as {
        approval: { id: string };
      };
      const second = await harness.sendMessage({
        id: held.id,
        role: "assistant",
        parts: [
          {
            type: "tool-gated",
            toolCallId: "call-1",
            state: "approval-responded",
            approval: { id: call.approval.id, approved: true },
          },
        ],
      } as unknown as UIMessage);

      expect(second.chunks.filter((c) => c.type === "error")).toEqual([]);
      const start = second.chunks.find((c) => c.type === "start") as
        | { messageId?: string }
        | undefined;
      expect(start?.messageId).toBe(held.id);
      expect(second.chunks.some((c) => c.type === "tool-output-available")).toBe(true);
      await vi.waitFor(() => expect(built.saved.length).toBeGreaterThanOrEqual(2));
      expect(
        built.saved
          .at(-1)!
          .filter((m) => m.role === "assistant")
          .map((m) => m.id)
      ).toEqual([held.id]);
    } finally {
      await harness.close();
    }
  });
});
