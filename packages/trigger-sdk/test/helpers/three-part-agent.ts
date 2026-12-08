import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { streamText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { chat } from "../../src/v3/ai.js";
import { lastUserText, USAGE } from "./mock-model.js";

let agentSeq = 0;

/**
 * A `chat.agent` that answers a message `x` as three deltas, `a:x` `b:x` `c:x`, holding
 * back the last two until `gate(x)`'s opener is called.
 */
export function threePartAgent(
  idPrefix: string,
  options: {
    /** Ends the run after each turn (`chat.endRun()`), or after the first run's turns only. */
    endRun?: boolean | "first-run";
    /** Asks to hand the turn to a new run as it starts, on the first run only (`chat.requestUpgrade()`). */
    upgradeOnFirstRun?: boolean;
  } = {}
) {
  const gates = new Map<string, Promise<void>>();
  /** Holds back the reply to `text` after its first delta; returns what lets it through. */
  const gate = (text: string) => {
    let open!: () => void;
    gates.set(
      text,
      new Promise<void>((resolve) => {
        open = resolve;
      })
    );
    return open;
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
            controller.enqueue({ type: "text-delta", id: "t1", delta: `b:${text}` });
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
    id: `${idPrefix}.${agentSeq++}`,
    ...(options.upgradeOnFirstRun
      ? {
          onTurnStart: async ({ continuation }: { continuation: boolean }) => {
            if (!continuation) chat.requestUpgrade();
          },
        }
      : {}),
    run: async ({ messages, signal, continuation }) => {
      if (options.endRun === true || (options.endRun === "first-run" && !continuation)) {
        chat.endRun();
      }
      return streamText({ model, messages, abortSignal: signal });
    },
  });
  return { agent, gate };
}
