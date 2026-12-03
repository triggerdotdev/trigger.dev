// @vitest-environment jsdom
import { useChat } from "@ai-sdk/react";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { simulateReadableStream, stepCountIs, streamText, tool, type UIMessageChunk } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { createElement, act, StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { chat } from "../src/v3/ai.js";
import { TriggerChatTransport } from "../src/v3/chat.js";
import {
  useChatActions,
  useLoadTranscript,
  useMultiTabChat,
  usePendingMessages,
  useTriggerChatTransport,
  type LoadTranscriptResult,
  type UseTriggerChatTransportOptions,
} from "../src/v3/chat-react.js";
import { mockChatAgent, type MockChatAgentHarness } from "../src/v3/test/index.js";
import { loopback } from "./helpers/session-loopback.js";

/**
 * The chat React hooks, rendered in jsdom with real `useChat` (the AI SDK's
 * own `@ai-sdk/react`, aliased per AI SDK major in `vitest.config.ts`), over a
 * real `TriggerChatTransport` and the real `chat.agent` runtime in the
 * in-process harness, joined by a loopback that serves `.in` / `.out` the way
 * the server does (`helpers/session-loopback.ts`).
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};
const FINISH = {
  type: "finish",
  finishReason: { unified: "stop", raw: "stop" },
  usage: USAGE,
} as LanguageModelV3StreamPart;

function textStream(text: string) {
  return simulateReadableStream({
    chunks: [
      { type: "text-start", id: "t1" },
      { type: "text-delta", id: "t1", delta: text },
      { type: "text-end", id: "t1" },
      FINISH,
    ] as LanguageModelV3StreamPart[],
  });
}

function lastUserText(prompt: unknown): string {
  const msgs = Array.isArray(prompt) ? prompt : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i] as { role?: string; content?: unknown };
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return (m.content as Array<{ text?: string }>).map((p) => p?.text ?? "").join("");
    }
  }
  return "";
}

let agentSeq = 0;

/**
 * An agent that answers `a:<message>` `b:<message>` `c:<message>` as three
 * deltas, holding back the last two until the message's gate (if any) opens.
 */
function threePartAgent() {
  const gates = new Map<string, Promise<void>>();
  const gate = (text: string) => {
    let open!: () => void;
    gates.set(text, new Promise<void>((resolve) => (open = resolve)));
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
            controller.enqueue(FINISH);
            controller.close();
          },
        }),
      };
    },
  });
  const agent = chat.agent({
    id: `chat-react.${agentSeq++}`,
    run: async ({ messages, signal }) => streamText({ model, messages, abortSignal: signal }),
  });
  return { agent, gate };
}

/**
 * An agent whose first model step calls a slow tool and whose later steps
 * answer `steered` once `finish` is called, so the test can see the turn still
 * streaming after the tool returns, with `pendingMessages` on, so a message sent while the tool
 * runs is folded into the running turn at the step boundary.
 */
function steeringAgent() {
  let release!: () => void;
  const toolGate = new Promise<void>((resolve) => (release = resolve));
  let toolStarted!: () => void;
  const started = new Promise<void>((resolve) => (toolStarted = resolve));
  let finish!: () => void;
  const finishGate = new Promise<void>((resolve) => (finish = resolve));
  let calls = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => {
      calls++;
      if (calls === 1) {
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "text-start", id: "plan" },
              { type: "text-delta", id: "plan", delta: "plan" },
              { type: "text-end", id: "plan" },
              { type: "tool-call", toolCallId: "c1", toolName: "slow", input: "{}" },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool-calls" },
                usage: USAGE,
              },
            ] as LanguageModelV3StreamPart[],
          }),
        };
      }
      await finishGate;
      return { stream: textStream("steered") };
    },
  });
  const agent = chat.agent({
    id: `chat-react.${agentSeq++}`,
    pendingMessages: { shouldInject: () => true },
    run: async ({ messages, signal, streamText: managedStreamText }) =>
      managedStreamText({
        model,
        messages,
        abortSignal: signal,
        stopWhen: stepCountIs(5),
        tools: {
          slow: tool({
            description: "A slow tool",
            inputSchema: z.object({}),
            execute: async () => {
              toolStarted();
              await toolGate;
              return "done";
            },
          }),
        },
      }),
  });
  return { agent, release, finish, started };
}

/** An agent whose `regenerate` action drops the last reply and runs the turn again. */
function actionAgent() {
  const actions: unknown[] = [];
  let answers = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => ({ stream: textStream(`answer-${answers++}`) }),
  });
  const agent = chat.agent({
    id: `chat-react.${agentSeq++}`,
    actionSchema: z.discriminatedUnion("type", [z.object({ type: z.literal("regenerate") })]),
    onAction: async ({ action }) => {
      actions.push(action);
      chat.history.slice(0, -1);
      return chat.turn();
    },
    run: async ({ messages, signal }) => streamText({ model, messages, abortSignal: signal }),
  });
  return { agent, actions };
}

/** Polls inside `act`, so React flushes what the poll waits on. */
async function waitFor(check: () => boolean, label: string, timeoutMs = 5_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  throw new Error(`waitFor timed out: ${label}`);
}

/** Renders `useHook` in jsdom and keeps its latest result. */
function renderHook<P, R>(useHook: (props: P) => R, initialProps: P, options = { strict: false }) {
  const root = createRoot(document.createElement("div"));
  const result = { current: undefined as unknown as R };
  const Probe = ({ props }: { props: P }) => {
    result.current = useHook(props);
    return null;
  };
  const element = (props: P) => {
    const probe = createElement(Probe, { props });
    return options.strict ? createElement(StrictMode, null, probe) : probe;
  };
  act(() => root.render(element(initialProps)));
  let mounted = true;
  const unmount = () => {
    if (!mounted) return;
    mounted = false;
    act(() => root.unmount());
  };
  unmounts.push(unmount);
  return { result, rerender: (props: P) => act(() => root.render(element(props))), unmount };
}

const unmounts: Array<() => void> = [];
const transports = new Set<TriggerChatTransport>();
const cleanups: Array<() => void | Promise<void>> = [];

const textOf = (message: { parts?: unknown[] } | undefined) =>
  ((message?.parts ?? []) as Array<{ type: string; text?: string }>)
    .filter((p) => p.type === "text")
    .map((p) => p.text ?? "")
    .join("");

/** The text deltas of a stream, read to its end. */
async function deltas(stream: ReadableStream<UIMessageChunk>): Promise<string[]> {
  const out: string[] = [];
  for await (const chunk of stream) if (chunk.type === "text-delta") out.push(chunk.delta);
  return out;
}

const userMessage = (text: string) => ({
  id: `u-${text}`,
  role: "user" as const,
  parts: [{ type: "text" as const, text }],
});

const sendVia = (transport: TriggerChatTransport, chatId: string, text: string) =>
  transport.sendMessages({
    trigger: "submit-message",
    chatId,
    messageId: undefined,
    messages: [userMessage(text)],
    abortSignal: undefined,
  });

type HookOptions = UseTriggerChatTransportOptions;
type ChatProps = { chatId: string; options: HookOptions };

/**
 * The transport the hook returns, remembered during render so the test disposes
 * it. An effect would miss the transport of a StrictMode render React discards,
 * which still opened its BroadcastChannel and heartbeat timer.
 */
function useTransport(options: HookOptions) {
  const transport = useTriggerChatTransport(options);
  transports.add(transport);
  return transport;
}

function useChatOver({ chatId, options }: ChatProps) {
  const transport = useTransport(options);
  const conversation = useChat({ id: chatId, transport });
  return { transport, conversation };
}

describe("the chat React hooks", () => {
  let harness: MockChatAgentHarness | undefined;
  let server: ReturnType<typeof loopback> | undefined;

  afterEach(async () => {
    for (const unmount of unmounts.splice(0)) unmount();
    for (const transport of transports) transport.dispose();
    transports.clear();
    for (const cleanup of cleanups.splice(0)) await cleanup();
    server?.restore();
    server = undefined;
    await harness?.close();
    harness = undefined;
  });

  const start = (agent: { id: string }) => {
    harness = mockChatAgent(agent, { chatId: `chat-${agent.id}` });
    server = loopback(harness);
    return { h: harness, chatId: harness.chatId, appends: server.state.appends };
  };

  const baseOptions = (chatId: string, extra: Partial<HookOptions> = {}): HookOptions => ({
    task: "test-agent",
    accessToken: () => "pat_test",
    sessions: { [chatId]: { publicAccessToken: "pat_test" } },
    ...extra,
  });

  describe("useTriggerChatTransport", () => {
    it("returns one transport across re-renders and a StrictMode remount", () => {
      // Catches: the transport being rebuilt on a re-render or an effect re-run,
      // which drops its sessions, resume cursors and in-flight streams.
      const seen = new Set<TriggerChatTransport>();
      const hook = renderHook(
        (options: HookOptions) => {
          const transport = useTransport(options);
          useEffect(() => {
            seen.add(transport);
          });
          return transport;
        },
        baseOptions("chat-1"),
        { strict: true }
      );

      hook.rerender({ ...baseOptions("chat-1"), onEvent: () => {} });
      hook.rerender({ ...baseOptions("chat-1"), accessToken: () => "pat_other" });

      expect(seen.size).toBe(1);
      expect([...seen][0]).toBe(hook.result.current);
    });

    it("keeps a multi-tab transport alive through a StrictMode remount", async () => {
      // Catches: the effect cleanups disposing the transport, which closes its
      // BroadcastChannel for good, so a tab never learns another tab took the chat.
      const { agent, gate } = threePartAgent();
      const open = gate("one");
      const { chatId } = start(agent);
      const hook = renderHook(
        (options: HookOptions) => useTransport(options),
        baseOptions(chatId, { multiTab: true }),
        { strict: true }
      );
      const other = new TriggerChatTransport({ ...baseOptions(chatId), multiTab: true });
      transports.add(other);

      const stream = await sendVia(other, chatId, "one");

      await waitFor(() => hook.result.current.isReadOnly(chatId), "the claim to arrive");
      open();
      await deltas(stream);
    });

    it("keeps a multi-tab transport alive after the component unmounts", async () => {
      // Catches: unmount disposing the transport, which a host that keeps it
      // beyond one component (a layout's chat list) would find dead.
      const { agent, gate } = threePartAgent();
      const open = gate("one");
      const { chatId } = start(agent);
      const hook = renderHook(
        (options: HookOptions) => useTransport(options),
        baseOptions(chatId, { multiTab: true })
      );
      const transport = hook.result.current;
      hook.unmount();
      const other = new TriggerChatTransport({ ...baseOptions(chatId), multiTab: true });
      transports.add(other);

      const stream = await sendVia(other, chatId, "one");

      await waitFor(() => transport.isReadOnly(chatId), "the claim to arrive");
      open();
      await deltas(stream);
    });

    describe("a callback changed before the next request", () => {
      // The hook keeps the transport from the first render, so a changed callback
      // has to be written into it. Each test swaps it before the first request,
      // which is the request that reads it.
      it("sends the next request with the new accessToken", async () => {
        // Catches: a host's token function captured at first render, so the next
        // request is signed for the endpoint or tenant the host has left.
        const { agent } = threePartAgent();
        const { chatId, appends } = start(agent);
        const hook = renderHook((options: HookOptions) => useTransport(options), {
          task: "test-agent",
          accessToken: () => "pat_first",
        });
        hook.rerender({ task: "test-agent", accessToken: () => "pat_second" });

        await deltas(await sendVia(hook.result.current, chatId, "one"));

        expect(appends.map((a) => a.authorization)).toEqual(["Bearer pat_second"]);
      });

      it("starts the session with the new startSession", async () => {
        // Catches: a host's startSession captured at first render, so the session is
        // created through the server action of the page the host has left.
        const { agent } = threePartAgent();
        const { chatId, appends } = start(agent);
        const calls: string[] = [];
        const startSession = (name: string) => async (params: { chatId: string }) => {
          calls.push(`${name}:${params.chatId}`);
          return { publicAccessToken: `pat_${name}` };
        };
        const hook = renderHook((options: HookOptions) => useTransport(options), {
          task: "test-agent",
          accessToken: () => "pat_unused",
          startSession: startSession("first"),
        });
        hook.rerender({
          task: "test-agent",
          accessToken: () => "pat_unused",
          startSession: startSession("second"),
        });

        await deltas(await sendVia(hook.result.current, chatId, "one"));

        expect(calls).toEqual([`second:${chatId}`]);
        expect(appends.map((a) => a.authorization)).toEqual(["Bearer pat_second"]);
      });

      it("sends the next request through the new fetch", async () => {
        // Catches: a host's fetch override captured at first render, so requests keep
        // going to the endpoint the host has moved away from.
        const { agent } = threePartAgent();
        const { chatId } = start(agent);
        const through: string[] = [];
        const routed = (name: string) => (url: string, init: RequestInit) => {
          through.push(`${name}:${url.split("/").slice(-2).join("/")}`);
          return fetch(url, init);
        };
        const hook = renderHook((options: HookOptions) => useTransport(options), {
          ...baseOptions(chatId),
          fetch: routed("first"),
        });
        hook.rerender({ ...baseOptions(chatId), fetch: routed("second") });

        await deltas(await sendVia(hook.result.current, chatId, "one"));

        expect(through.length).toBeGreaterThan(0);
        expect(through.filter((entry) => entry.startsWith("first:"))).toEqual([]);
        expect(through).toContain("second:in/append");
      });

      it("sends the next request with the new clientData", async () => {
        // Catches: clientData captured at first render, so the agent receives the
        // model or settings the user has since changed.
        const { agent } = threePartAgent();
        const { chatId, appends } = start(agent);
        const hook = renderHook((options: HookOptions) => useTransport(options), {
          ...baseOptions(chatId),
          clientData: { model: "first" },
        });
        hook.rerender({ ...baseOptions(chatId), clientData: { model: "second" } });

        await deltas(await sendVia(hook.result.current, chatId, "one"));

        expect(appends[0]?.payload.metadata).toEqual({ model: "second" });
      });

      it("reports the session to the new onSessionChange", async () => {
        // Catches: onSessionChange captured at first render, so a host persisting
        // sessions writes them through a stale closure.
        const { agent } = threePartAgent();
        const { chatId } = start(agent);
        const calls: string[] = [];
        const handler = (name: string) => (id: string) => void calls.push(`${name}:${id}`);
        const hook = renderHook((options: HookOptions) => useTransport(options), {
          ...baseOptions(chatId),
          onSessionChange: handler("first"),
        });
        hook.rerender({ ...baseOptions(chatId), onSessionChange: handler("second") });

        await deltas(await sendVia(hook.result.current, chatId, "one"));

        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every((call) => call === `second:${chatId}`)).toBe(true);
      });

      it("emits the send events to the new onEvent", async () => {
        // Catches: onEvent captured at first render, so a host's telemetry listener
        // from an unmounted view keeps receiving events and the live one gets none.
        const { agent } = threePartAgent();
        const { chatId } = start(agent);
        const calls: string[] = [];
        const handler = (name: string) => () => void calls.push(name);
        const hook = renderHook((options: HookOptions) => useTransport(options), {
          ...baseOptions(chatId),
          onEvent: handler("first"),
        });
        hook.rerender({ ...baseOptions(chatId), onEvent: handler("second") });

        await deltas(await sendVia(hook.result.current, chatId, "one"));

        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every((call) => call === "second")).toBe(true);
      });
    });
  });

  describe("useMultiTabChat", () => {
    function useTab({ chatId, options }: ChatProps) {
      const { transport, conversation } = useChatOver({ chatId, options });
      const tab = useMultiTabChat(
        transport,
        chatId,
        conversation.messages,
        conversation.setMessages
      );
      return { transport, conversation, tab };
    }

    it("makes the second tab read-only while the first streams, mirrors its messages, and frees it at the turn's end", async () => {
      // Catches: a second tab left able to send into a chat another tab is streaming
      // (two writers on one session), a follower that never receives the leader's
      // messages, or a claim that is never released, so the follower stays locked out.
      // Not pinned: what the follower holds once the turn is done.
      const { agent, gate } = threePartAgent();
      const open = gate("one");
      const { chatId } = start(agent);
      const options = baseOptions(chatId, { multiTab: true });
      const leader = renderHook(useTab, { chatId, options });
      const follower = renderHook(useTab, { chatId, options });
      expect(follower.result.current.tab.isReadOnly).toBe(false);

      // `sendMessage` resolves only when the answer is complete, so it isn't awaited.
      await act(async () => {
        void leader.result.current.conversation.sendMessage({ text: "one" });
      });

      await waitFor(() => follower.result.current.tab.isReadOnly, "the follower to lock");
      await waitFor(
        () => textOf(follower.result.current.conversation.messages.at(-1)) === "a:one",
        "the follower to mirror the first delta"
      );
      expect(follower.result.current.conversation.messages.map((m) => m.role)).toEqual([
        "user",
        "assistant",
      ]);
      await expect(sendVia(follower.result.current.transport, chatId, "two")).rejects.toThrow(
        "This chat is active in another tab"
      );

      open();

      await waitFor(() => !follower.result.current.tab.isReadOnly, "the follower to be freed");
      expect(leader.result.current.tab.isReadOnly).toBe(false);
    });
  });

  describe("usePendingMessages", () => {
    function usePending({ chatId, options }: ChatProps) {
      const { transport, conversation } = useChatOver({ chatId, options });
      const pending = usePendingMessages({
        transport,
        chatId,
        status: conversation.status,
        messages: conversation.messages,
        setMessages: conversation.setMessages,
        sendMessage: conversation.sendMessage,
      });
      return { transport, conversation, pending };
    }

    const runTurnToTool = async (props: ChatProps, started: Promise<void>) => {
      const hook = renderHook(usePending, props);
      await act(async () => {
        void hook.result.current.conversation.sendMessage({ text: "go" });
        await started;
      });
      await waitFor(() => hook.result.current.conversation.status === "streaming", "streaming");
      return hook;
    };

    it("sends a steering message at once and drops it from the list once the agent injects it", async () => {
      // Catches: a steering message held back until the turn ends (it must reach the
      // agent mid-turn), or one that stays listed as pending after the agent took it
      // and is then sent a second time as the next turn.
      const { agent, release, finish, started } = steeringAgent();
      const { chatId, appends } = start(agent);
      const hook = await runTurnToTool({ chatId, options: baseOptions(chatId) }, started);

      await act(async () => hook.result.current.pending.steer("nudge"));

      await waitFor(() => appends.length === 2, "the steering append");
      expect(appends[1]?.payload.message?.parts[0]?.text).toBe("nudge");
      expect(hook.result.current.pending.pending).toMatchObject([
        { text: "nudge", mode: "steering", injected: false },
      ]);

      release();

      await waitFor(() => hook.result.current.pending.pending.length === 0, "the injection");
      finish();
      await waitFor(() => hook.result.current.conversation.status === "ready", "the turn's end");
      expect(appends).toHaveLength(2);
      expect(
        hook.result.current.conversation.messages
          .flatMap((m) => m.parts)
          .some((p) => hook.result.current.pending.isInjectionPoint(p))
      ).toBe(true);
    });

    it("holds a queued message until the turn ends, then sends it as the next turn", async () => {
      // Catches: a queued message sent into the running turn instead of after it, or
      // one dropped at the streaming-to-ready change so it is never sent.
      const { agent, release, finish, started } = steeringAgent();
      const { chatId, appends } = start(agent);
      const hook = await runTurnToTool({ chatId, options: baseOptions(chatId) }, started);

      await act(async () => hook.result.current.pending.queue("later"));

      expect(hook.result.current.pending.pending).toMatchObject([
        { text: "later", mode: "queued", injected: false },
      ]);
      expect(appends).toHaveLength(1);

      release();
      finish();

      await waitFor(() => appends.length === 2, "the next turn's append");
      expect(appends[1]?.payload.trigger).toBe("submit-message");
      expect(appends[1]?.payload.message?.parts[0]?.text).toBe("later");
      await waitFor(
        () =>
          hook.result.current.conversation.status === "ready" &&
          hook.result.current.conversation.messages.some((m) => textOf(m) === "later"),
        "the next turn to finish"
      );
      expect(hook.result.current.pending.pending).toEqual([]);
    });
  });

  describe("useChatActions", () => {
    function useActions({ chatId, options }: ChatProps) {
      const { transport, conversation } = useChatOver({ chatId, options });
      const { sendAction } = useChatActions({ sendMessage: conversation.sendMessage });
      return { transport, conversation, sendAction };
    }

    it("sends an action through useChat as body.action, and its turn renders as a reply", async () => {
      // Catches: an action sent as a user message (no `action` on the wire, so the
      // agent's onAction never runs), or its response never reaching useChat's messages.
      const { agent, actions } = actionAgent();
      const { chatId, appends } = start(agent);
      const hook = renderHook(useActions, { chatId, options: baseOptions(chatId) });
      await act(async () => {
        await hook.result.current.conversation.sendMessage({ text: "ask" });
      });
      await waitFor(() => hook.result.current.conversation.status === "ready", "the first turn");
      expect(textOf(hook.result.current.conversation.messages.at(-1))).toBe("answer-0");

      await act(async () => {
        await hook.result.current.sendAction({ type: "regenerate" });
      });

      expect(actions).toEqual([{ type: "regenerate" }]);
      expect(appends.at(-1)?.payload).toMatchObject({
        trigger: "action",
        action: { type: "regenerate" },
      });
      // The edit the action made to the server's history isn't mirrored into
      // useChat's list (documented), so only the reply's arrival is pinned.
      await waitFor(
        () => textOf(hook.result.current.conversation.messages.at(-1)).endsWith("answer-1"),
        "the action's turn to render"
      );
    });
  });

  describe("useLoadTranscript", () => {
    const transcript = (
      text: string,
      extra: Partial<LoadTranscriptResult> = {}
    ): LoadTranscriptResult => ({
      messages: [{ ...userMessage(text), id: `m-${text}` }],
      ...extra,
    });

    const newTransport = () => {
      const transport = new TriggerChatTransport({ task: "test-agent", accessToken: () => "pat" });
      transports.add(transport);
      return transport;
    };

    it("loads once per chat, passes the limit, and seeds the transport's cursor", async () => {
      // Catches: the load re-running on every render, the limit being dropped, or the
      // transcript's cursor not reaching the transport, so the live subscription
      // replays the history the page already shows.
      const transport = newTransport();
      const calls: Array<{ chatId: string; limit?: number }> = [];
      const load = async (params: { chatId: string; limit?: number }) => {
        calls.push(params);
        return transcript("hello", {
          cursors: { lastOutEventId: "42" },
          nextCursor: "older",
        });
      };
      const props = {
        chatId: "chat-1" as string | undefined,
        load,
        options: { transport, limit: 20 },
      };
      const hook = renderHook(
        (p: typeof props) => useLoadTranscript(p.chatId, p.load, p.options),
        props
      );
      expect(hook.result.current.isLoading).toBe(true);

      await waitFor(() => !hook.result.current.isLoading, "the transcript");
      hook.rerender({ ...props, load: async (params) => load(params) });
      hook.rerender({ ...props });

      expect(calls).toEqual([{ chatId: "chat-1", limit: 20 }]);
      expect(textOf(hook.result.current.messages[0])).toBe("hello");
      expect(hook.result.current.nextCursor).toBe("older");
      transport.setSession("chat-1", { publicAccessToken: "pat" });
      expect(transport.getSession("chat-1")?.lastEventId).toBe("42");
    });

    it("drops a load that resolves after the chat changed, and seeds nothing from it", async () => {
      // Catches: a slow load for the chat the user left landing on the chat now shown,
      // or moving the new chat's resume cursor to the old chat's position.
      const transport = newTransport();
      const pending = new Map<string, (result: LoadTranscriptResult) => void>();
      const load = ({ chatId }: { chatId: string }) =>
        new Promise<LoadTranscriptResult>((resolve) => pending.set(chatId, resolve));
      const props = { chatId: "chat-a" as string | undefined, load, options: { transport } };
      const hook = renderHook(
        (p: typeof props) => useLoadTranscript(p.chatId, p.load, p.options),
        props
      );
      hook.rerender({ ...props, chatId: "chat-b" });
      expect(hook.result.current.messages).toEqual([]);

      await act(async () => {
        pending.get("chat-b")!(transcript("b", { cursors: { lastOutEventId: "7" } }));
      });
      await act(async () => {
        pending.get("chat-a")!(transcript("a", { cursors: { lastOutEventId: "41" } }));
      });

      expect(textOf(hook.result.current.messages[0])).toBe("b");
      transport.setSession("chat-a", { publicAccessToken: "pat" });
      transport.setSession("chat-b", { publicAccessToken: "pat" });
      expect(transport.getSession("chat-a")?.lastEventId).toBeUndefined();
      expect(transport.getSession("chat-b")?.lastEventId).toBe("7");
    });

    it("reports a failed load as an error, and loads nothing without a chat id", async () => {
      // Catches: a rejected load leaving the page loading forever, or a load fired
      // before the page has a chat id.
      const calls: string[] = [];
      const load = async ({ chatId }: { chatId: string }) => {
        calls.push(chatId);
        throw new Error("no access");
      };
      const props = { chatId: undefined as string | undefined, load, options: undefined };
      const hook = renderHook(
        (p: typeof props) => useLoadTranscript(p.chatId, p.load, p.options),
        props
      );
      expect(hook.result.current).toMatchObject({ isLoading: false, messages: [] });
      expect(calls).toEqual([]);

      hook.rerender({ ...props, chatId: "chat-1" });

      await waitFor(() => !hook.result.current.isLoading, "the failure");
      expect(hook.result.current.error?.message).toBe("no access");
      expect(hook.result.current.messages).toEqual([]);
    });
  });
});
