import { mockChatAgent, type MockChatAgentHarness } from "../src/v3/test/index.js";

import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { resourceCatalog, TaskManifest, TaskResource } from "@trigger.dev/core/v3";
import { simulateReadableStream, streamText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";
import { machine } from "../src/v3/preview.js";
import { chat } from "../src/v3/ai.js";

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

function replyModel(text: string) {
  return new MockLanguageModelV3({
    doStream: async () => {
      const chunks: LanguageModelV3StreamPart[] = [
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: text },
        { type: "text-end", id: "t1" },
        { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: USAGE },
      ];
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
}

const userMessage = (text: string) => ({
  id: `u-${text}`,
  role: "user" as const,
  parts: [{ type: "text" as const, text }],
});

function indexed(id: string) {
  return TaskResource.parse(TaskManifest.parse(resourceCatalog.getTaskManifest(id)));
}

let seq = 0;
const harnesses: MockChatAgentHarness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close()));
});

describe("sandboxed chat agents", () => {
  it("index an agent's machine and sandbox, keeping it an agent", () => {
    const box = machine({ id: "agent-box", preset: "medium-1x", image: { pkgs: ["git"] } });
    const run = async () => undefined;
    chat.customAgent({ id: "boxed", machine: box, sandbox: { scopes: "basic" }, run });
    chat.agent({ id: "boxed-managed", sandbox: true, versionSkew: "hold", run });
    chat.customAgent({ id: "plain", run });

    expect(indexed("boxed")).toMatchObject({
      triggerSource: "sandbox",
      sandbox: { triggerSource: "agent" },
      machine: { name: "agent-box", preset: "medium-1x" },
    });
    expect(indexed("boxed").sandbox?.scopes).toContain("write:sessionHandoffs:$session");
    expect(indexed("boxed-managed")).toMatchObject({
      triggerSource: "sandbox",
      agentConfig: { versionSkew: "hold" },
      sandbox: { triggerSource: "agent", scopes: [] },
    });
    expect(indexed("plain").triggerSource).toBe("agent");
    expect(indexed("plain").sandbox).toBeUndefined();
  });

  it("reject following a version mid-turn in a sandbox", () => {
    expect(() =>
      chat.agent({
        id: "mid-turn",
        sandbox: { scopes: "basic" },
        versionSkew: "follow-mid-turn",
        run: async () => undefined,
      })
    ).toThrow(/follow-mid-turn/);
  });

  it("reject following a version mid-turn from a sandboxed custom agent's session", async () => {
    const errors: unknown[] = [];
    const agent = chat.customAgent({
      id: `sandboxed-mid-turn-custom-${++seq}`,
      sandbox: { scopes: "basic" },
      run: async (payload, { signal }) => {
        try {
          chat.createSession(payload, { signal, versionSkew: "follow-mid-turn" });
        } catch (error) {
          errors.push(error);
        }
      },
    });
    const harness = mockChatAgent(agent, { chatId: `mid-turn-custom-${seq}` });
    harnesses.push(harness);
    await harness.waitForExit();
    expect(errors).toEqual([
      expect.objectContaining({ message: expect.stringContaining("follow-mid-turn") }),
    ]);
  });

  it("refuse chat.close() in a sandboxed agent before ending the conversation", async () => {
    const closeErrors: unknown[] = [];
    const agent = (sandbox: boolean) =>
      chat.agent({
        id: `sandboxed-close-${sandbox}-${++seq}`,
        sandbox,
        onTurnComplete: () => {
          try {
            chat.close({ reason: "done" });
          } catch (error) {
            closeErrors.push(error);
          }
        },
        run: async ({ messages, signal }) =>
          streamText({ model: replyModel("hi"), messages, abortSignal: signal }),
      });

    const sandboxed = mockChatAgent(agent(true), { chatId: `sandboxed-${seq}` });
    harnesses.push(sandboxed);
    const turn = await sandboxed.sendMessage(userMessage("hello"));
    expect(turn.chunks).toContainEqual(expect.objectContaining({ delta: "hi" }));
    expect(closeErrors).toEqual([
      expect.objectContaining({ message: expect.stringContaining("sandboxed agent") }),
    ]);
    expect(sandboxed.getCloseCalls()).toEqual([]);
    expect(sandboxed.allRawChunks).not.toContainEqual(
      expect.objectContaining({ type: "trigger:session-closed" })
    );

    const standard = mockChatAgent(agent(false), { chatId: `standard-${seq}` });
    harnesses.push(standard);
    await standard.sendMessage(userMessage("hello"));
    await standard.waitForExit();
    expect(standard.getCloseCalls()).toEqual([{ sessionId: `standard-${seq}`, reason: "done" }]);
    expect(closeErrors).toHaveLength(1);
  });
});
